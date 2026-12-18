"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { gunzipSync } = require("node:zlib");
const { randomUUID, createHash } = require("node:crypto");
const { taskStore } = require("../src/tools/task-store.cjs");
const { taskService } = require("../src/tools/tasks.cjs");
const { createPanelModel } = require("../src/agents/panels.cjs");
const { createBridge } = require("../src/agents/bridge.cjs");
const journal = require("../src/agents/journal.cjs");
const { taskEvent, retention, archived, revision } = journal;

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mta-archive-"));
  const root = path.join(home, ".my-t3-agents", "env", "a");
  const events = path.join(root, "events");
  fs.mkdirSync(events, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = token => path.join(events, token + ".json");
  function put(task, previous = null, by = "user", spool = true) {
    const entry = taskEvent(randomUUID(), previous, task, by);
    if (spool) entry.spool = 2;
    fs.writeFileSync(file(entry.token), JSON.stringify(entry));
    return entry;
  }
  const read = () => JSON.parse(fs.readFileSync(path.join(root, "tasks.json"), "utf8"));
  const db = () => new DatabaseSync(path.join(root, "tasks.sqlite"));
  return { home, root, file, events, put, read, db, store: taskStore(root) };
}

function card(id, at, state = "done", threadId = "chat") {
  return { id, state, title: "Deliver " + id, threadId, threadTitle: "App",
    updatedAt: at, versions: [{ id: id + "-message", rev: revision(id), at: at - 1,
      acceptedAt: state === "done" ? at : null }] };
}

test("archive starts exactly 30 days from accepting the latest version, never from an old delivery", t => {
  const d = fixture(t), now = Date.now(), at = now - retention;
  const task = card("boundary", at);
  d.put({ ...task, updatedAt: now - 1 });
  for (const state of ["active", "ask", "check"]) {
    const pending = card(state, at - 100, state);
    pending.versions.unshift(task.versions[0]);
    assert.equal(archived(pending, now), false);
    d.put(pending);
  }
  assert.equal(d.store.select({ mode: "accepted" }, now - 1).total, 1);
  assert.equal(fs.existsSync(path.join(d.root, "tasks.sqlite")), false);
  assert.equal(d.store.select({ mode: "archived" }, now).total, 1);
  assert.equal(d.store.select({}, now).total, 3);
  assert.equal(d.read().total, 1);
  assert.equal(archived({ ...task, versions: [] }, now), true);
  assert.equal(archived({ ...task, versions: [...task.versions, card("new", now).versions[0]] }, now), false);
  d.put(card("second", at + 1000));
  d.store.maintain(now);
  const before = d.read();
  assert.equal(before.next, now + 1000);
  d.store.maintain(now + 999);
  assert.deepEqual(d.read(), before);
  taskStore(d.root).maintain(now + 1000);
  assert.equal(d.read().total, 2);
  assert.equal(d.read().seq, before.seq);
  assert.equal(d.read().next, null);
  assert.equal(d.store.select({ mode: "accepted" }, now - 1).total, 2);
  assert.equal(d.read().total, 0);
});

test("list defaults to open tasks in this chat, limits summaries and only searches history on request", t => {
  const d = fixture(t), now = Date.now(), then = now - retention - 10;
  const s = taskService({ root: d.root, thread: "chat" });
  for (let i = 0; i < 26; i++) d.put(card("vpn" + i, then - i));
  d.put({ ...card("TII", then), note: "VPN smoke test" });
  d.put(card("secret", then, "done", "other"));
  d.put(card("recent", now));
  d.put({ ...card("open", now, "active"), note: "x".repeat(350) });
  const regular = s.list({});
  assert.equal(regular.total, 1);
  assert.equal(regular.tasks[0].note.length, 140);
  assert.equal(s.list({ id: "open" }).tasks[0].note.length, 350);
  assert.deepEqual(s.list({ accepted: true }).tasks.map(t => t.id), ["recent"]);
  assert.equal(s.list({ archived: true }).tasks.length, 8);
  assert.equal(s.list({ archived: true, offset: 24 }).tasks.length, 3);
  assert.equal(s.list({ archived: true, query: "smoke  VpN" }).tasks[0].id, "TII");
  assert.equal(s.list({ archived: true, scope: "agent" }).total, 28);
  assert.equal(s.list({ id: "secret" }).total, 0);
  assert.equal(s.list({ id: "secret", scope: "agent" }).tasks[0].otherChat, "App");
  assert.equal(s.list({ id: "TII" }).tasks[0].state, "accepted");
  assert.throws(() => s.list({ accepted: true, archived: true }), /Choose/);
  assert.throws(() => s.update({ id: "secret", revision: then, state: "active" },
    { run: { id: "run" }, active: {} }), /unique/);
  assert.equal(d.store.select({ thread: "chat", mode: "all", reply: "vpn1-message" }).total, 1);
  assert.equal(d.store.select({ thread: "other", mode: "all", reply: "vpn1-message" }).total, 0);
});

test("interrupted acknowledgment retains exact old originals and one complete copy of every event on retry", t => {
  const d = fixture(t), then = Date.now() - retention - 1000;
  const past = [];
  for (let i = 0; i < 72; i++) {
    const a = card(String(i), then, "check");
    const b = card(a.id, then + 1);
    past.push(d.put(a, null, "agent", i > 1), d.put(b, a, "user", i > 1));
  }
  const unlink = fs.unlinkSync;
  let cut = true;
  const mock = t.mock.method(fs, "unlinkSync", function (file) {
    if (cut && path.dirname(file) === d.events) { cut = false; throw Error("Simulated crash"); }
    return unlink(file);
  });
  try { assert.throws(() => d.store.maintain(), /Simulated crash/); }
  finally { mock.mock.restore(); }
  const generation = d.read();
  const retry = taskStore(d.root);
  retry.maintain();
  assert.deepEqual(d.read(), generation);
  assert.equal(fs.readdirSync(d.events).length, 0);
  for (const e of past.slice(0, 4)) {
    assert.equal(fs.readFileSync(path.join(d.root, "originals", e.token + ".json"), "utf8"), JSON.stringify(e));
  }
  const db = d.db();
  try {
    const rows = db.prepare("SELECT hash,data FROM packs").all();
    const receipts = rows.flatMap(row => {
      assert.equal(createHash("sha256").update(row.data).digest("hex"), row.hash);
      return JSON.parse(gunzipSync(row.data));
    });
    const byToken = list => list.sort((a, b) => a.token.localeCompare(b.token));
    assert.deepEqual(byToken(receipts), byToken(past));
  } finally { db.close(); }
  assert.equal(retry.select({ mode: "archived" }).total, 72);
  const conflict = past.find(e => e.spool === 2);
  fs.writeFileSync(d.file(conflict.token), JSON.stringify({ ...conflict, task: { ...conflict.task, title: "Changed" } }));
  assert.throws(() => retry.maintain(), /Conflicting/);
  assert.ok(fs.existsSync(d.file(conflict.token)));
});

test("archive rejects incomplete events, missing databases and corrupt packs without acknowledging input", t => {
  const d = fixture(t);
  const e = d.put(card("a", 1));
  fs.writeFileSync(d.file(e.token), JSON.stringify({ ...e, id: "wrong" }));
  assert.throws(() => d.store.maintain(), /Incomplete task/);
  fs.writeFileSync(d.file(e.token), JSON.stringify(e));
  d.store.maintain();
  const db = d.db();
  try { db.exec("UPDATE packs SET hash='corrupt'"); } finally { db.close(); }
  fs.writeFileSync(d.file(e.token), JSON.stringify(e));
  assert.throws(() => d.store.maintain(), /checksum/);
  assert.ok(fs.existsSync(d.file(e.token)));
  fs.renameSync(path.join(d.root, "tasks.sqlite"), path.join(d.root, "backup.sqlite"));
  assert.throws(() => d.store.maintain(), /Missing task/);
  assert.ok(fs.existsSync(d.file(e.token)));
});

test("a stopped task cannot be re-imported after initial indexing or a restart", t => {
  const d = fixture(t);
  const stopped = card("stop", 5);
  d.put(stopped);
  d.put(null, stopped);
  d.put(card("keep", 4));
  d.store.maintain();
  d.put(stopped, null, "import");
  assert.equal(taskStore(d.root).select({ id: stopped.id }).total, 0);
  assert.equal(d.store.select({ mode: "archived" }).total, 1);
});

function browser(d, managed) {
  const local = new Map(), reads = [], messages = [];
  const agent = { id: "a", environmentId: "env", path: d.home, projectId: "p" };
  const ctx = { agent, environmentId: "env", thread: { id: "chat" }, threads: [] };
  const key = journal.taskKey(agent.id, "env");
  const sync = JSON.stringify(["task-sync-v1", "env", agent.id]);
  const api = {
    environmentId: "env", current: () => ctx, locale: () => "en", changed() {}, toast() {},
    messages: () => messages, taskRules: journal,
    store(k, value) {
      if (arguments.length > 1) local.set(k, structuredClone(value));
      return structuredClone(local.get(k));
    },
    async run(op, data) {
      const f = path.join(data.cwd, data.relativePath || "");
      assert.ok(f.startsWith(d.root));
      if (op === "list") return { entries: fs.readdirSync(f).map(name => ({ kind: "file", path: name })) };
      if (op === "write") return fs.writeFileSync(f, data.contents);
      assert.equal(op, "read");
      reads.push(path.basename(f));
      return fs.existsSync(f) ? { contents: fs.readFileSync(f, "utf8") } : { exists: false };
    },
  };
  const native = { defaults: { runtime: managed && { environment: "env" } },
    files: { readFile: "read", writeFile: "write", listEntries: "list" } };
  if (managed) api.store(sync, { pending: [] });
  const connect = () => {
    const bridge = createBridge(api, native, journal);
    api.taskChanged = bridge.record;
    api.taskHistory = bridge;
    return bridge;
  };
  return { ctx, api, key, messages, reads, model: createPanelModel(api), connect, bridge: connect() };
}

test("browser archive is lazy, releases history, prevents duplicate links and reloads a reopened card by its shard", async t => {
  const d = fixture(t);
  for (let i = 0; i < 80; i++) d.put(card("card" + i, 1000 + i));
  const current = card("work", Date.now(), "active");
  d.put(current);
  d.store.maintain();
  const head = d.read();
  const b = browser(d, true), { ctx, bridge, model, reads } = b;
  const old = (await bridge.history(ctx)).find(t => t.id === "card50");
  assert.deepEqual(model.tasks(ctx), [current]);
  assert.equal(bridge.archivedTask(ctx, old.id), old);
  const msg = { id: old.versions[0].id, text: old.id, createdAt: 1049 };
  b.messages.push(msg);
  assert.equal(model.alreadyLinked(ctx, msg).id, old.id);
  assert.throws(() => model.change(ctx, old, "link", msg), /already tracked/);
  bridge.release(ctx);
  assert.equal(bridge.archivedTask(ctx, old.id), undefined);
  await bridge.history(ctx);
  reads.length = 0;
  const active = model.change(ctx, old, "reopen");
  assert.throws(() => model.change(ctx, old, "undo"), /changed/);
  await new Promise(resolve => setImmediate(resolve));
  const cold = Object.values(head.cold).flat().map(id => id + ".json");
  assert.deepEqual(reads.filter(k => cold.includes(k)), head.cold[journal.shard(old.id)].map(id => id + ".json"));
  assert.equal(model.bucket(active), "active");
  assert.equal(active.versions.at(-1).acceptedAt, 1050);
  assert.throws(() => model.change(ctx, active, "review"), /unavailable/);
  assert.throws(() => model.change(ctx, active, "accept"), /source/);
  assert.equal(model.count(), 0);
  d.store.maintain();
  const next = b.connect();
  assert.equal((await next.history(ctx)).length, 79);
  assert.deepEqual(model.tasks(ctx).find(t => t.id === old.id), active);
  const updated = { id: "new", text: "updated", createdAt: Date.now() };
  b.messages.push(updated);
  const linked = model.change(ctx, active, "link", updated);
  assert.equal(model.count(), 1);
  assert.equal(linked.versions[1].acceptedAt, null);
  const accepted = model.change(ctx, linked, "accept");
  assert.equal(model.count(), 0);
  assert.equal(accepted.versions[0].acceptedAt, 1050);
  assert.ok(accepted.versions[1].acceptedAt > 1050);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(taskStore(d.root).select({ mode: "accepted" }).tasks, [accepted]);
  const original = d.read().cold[Object.keys(d.read().cold)[0]][0] + ".json";
  fs.writeFileSync(path.join(d.root, "views", original), '{"gzip":"bad"}');
  await assert.rejects(next.history(ctx), /unavailable/);
  assert.equal(taskStore(d.root).select({ id: old.id }).tasks.length, 1);
});

test("manual browser mode archives locally, survives reloading and allows undo without losing v1", async t => {
  const d = fixture(t), b = browser(d, false);
  const old = card("legacy", 400);
  old.versions.unshift(card("older", 300).versions[0]);
  const current = card("open", Date.now(), "ask");
  b.api.store(b.key, [old, current]);
  b.bridge.observe(b.ctx);
  assert.deepEqual(b.api.store(b.key), [current]);
  const fresh = b.connect();
  const [archived] = await fresh.history(b.ctx);
  assert.deepEqual(archived, old);
  const changed = b.model.change(b.ctx, archived, "undo");
  assert.equal(changed.state, "check");
  assert.equal(changed.versions[0].acceptedAt, 300);
  assert.equal(changed.versions[1].acceptedAt, null);
  assert.equal(b.model.count(), 2);
  assert.deepEqual(await b.connect().history(b.ctx), []);
  assert.deepEqual(fs.readdirSync(d.events), []);
});

test("reopening via a verified delivery retains v1, rejects stale revisions and waits for user acceptance of v2", t => {
  const d = fixture(t), task = card("example", 200);
  d.put(task);
  const session = { root: d.root, thread: "chat", context() {},
    verify() { return { reply: { id: "v2", at: Date.now(), rev: "2", acceptedAt: null } }; } };
  const ctx = { run: { id: "test" }, active: { title: "App" } };
  const service = taskService(session);
  assert.throws(() => service.update({ id: task.id, state: "review", revision: 1 }, ctx), /revision/);
  const receipt = service.update({ id: task.id, state: "review", revision: 200 }, ctx);
  assert.ok(receipt.pending);
  const v2 = taskService(session).list({}).tasks[0];
  assert.equal(v2.id, task.id);
  assert.equal(v2.state, "review");
  assert.equal(v2.versions, 2);
  assert.equal(service.list({ archived: true }).total, 0);
  const current = d.store.select({ id: task.id }).tasks[0];
  assert.deepEqual(current.versions.map(v => v.acceptedAt), [200, null]);
  d.put({ ...current, state: "done", updatedAt: current.updatedAt + 10 }, current, "agent");
  assert.equal(service.list({}).tasks[0].state, "review");
});

test("ordinary repeated queries do not reread history or regenerate the web index", t => {
  const d = fixture(t);
  for (let i = 0; i < 100; i++) d.put(card(String(i), i + 1000));
  d.put(card("active", 99, "active"));
  d.store.maintain();
  const reads = [], writes = [], read = fs.readFileSync, write = fs.writeFileSync;
  const spy = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (String(file).startsWith(d.root)) reads.push(path.basename(file));
    return read(file, ...args);
  });
  const spy2 = t.mock.method(fs, "writeFileSync", (file, ...args) => {
    writes.push(file);
    return write(file, ...args);
  });
  try {
    for (let i = 0; i < 3; i++) assert.equal(taskStore(d.root).select({}).total, 1);
  } finally { spy.mock.restore(); spy2.mock.restore(); }
  assert.deepEqual(reads, ["tasks.json", "tasks.json", "tasks.json"]);
  assert.deepEqual(writes, []);
});

test("a visible browser ages out a card without starting an agent or rewriting the journal", async t => {
  const d = fixture(t);
  const now = Date.now(), realNow = Date.now;
  d.put(card("rollover", now - retention + 10000));
  d.put(card("past", 40));
  d.store.maintain(now);
  const b = browser(d, true);
  const before = d.read().revision;
  t.mock.method(Date, "now", () => now);
  assert.equal((await b.bridge.history(b.ctx)).length, 1);
  assert.equal(b.model.tasks(b.ctx).length, 1);
  Date.now.mock.mockImplementation(() => now + 10000);
  assert.equal((await b.bridge.history(b.ctx)).length, 2);
  assert.equal(b.model.tasks(b.ctx).length, 0);
  Date.now.mock.restore();
  assert.equal(Date.now, realNow);
  assert.equal(d.read().revision, before);
  assert.equal(fs.readdirSync(d.events).length, 0);
});

test("archive retries when another chat reopens a task during a page read", async t => {
  const d = fixture(t), old = card("race", 200);
  d.put(old);
  d.put(card("keep", 190));
  d.store.maintain();
  const b = browser(d, true), run = b.api.run;
  let changed = false;
  b.api.run = async (op, data) => {
    if (!changed && data.relativePath?.includes("/views/")) {
      changed = true;
      d.put({ ...old, state: "active", updatedAt: Date.now() }, old);
      taskStore(d.root).maintain();
    }
    return run(op, data);
  };
  assert.deepEqual((await b.bridge.history(b.ctx)).map(t => t.id), ["keep"]);
  assert.deepEqual(b.model.tasks(b.ctx).map(t => t.id), ["race"]);
});
