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

test("only the user can resume the exact stop, without attaching a reply or resurrecting a closed task", () => {
  const first = { ...card("stopped", 55, "ask"), note: "Keep this", runId: "r",
    runs: [{ id: "r", at: 22, version: 1, nodes: [{ id: "child", status: "completed" }] }] };
  const create = taskEvent("create", null, first);
  const remove = taskEvent("stop", first, null);
  const snapshot = journal.replayTasks([remove, create]).stopped[0];
  const resume = journal.resumeEvent("resume", snapshot);
  const { stoppedAt, ...original } = snapshot;
  assert.deepEqual(original, first);
  for (const edit of [{ by: "agent" }, { by: "import" }, { before: 1 }, { threadId: "other" },
      { task: { ...first, updatedAt: resume.at, title: "different" } }, { at: stoppedAt }]) {
    const bad = journal.replayTasks([{ ...resume, ...edit }], [], [snapshot]);
    assert.deepEqual(bad.conflicts, ["resume"]);
    assert.deepEqual(bad.items, []);
  }
  const restored = journal.replayTasks([create, remove, resume, { ...resume, token: "duplicate", at: resume.at + 1 }]);
  assert.deepEqual(restored.items, [{ ...first, updatedAt: resume.at }]);
  assert.deepEqual(restored.stopped, []);
  assert.deepEqual(restored.conflicts, ["duplicate"]);
  const closed = { ...first, state: "done", updatedAt: 100, closedAt: 100,
    versions: first.versions.map(v => ({ ...v, acceptedAt: 100 })) };
  const rejected = journal.replayTasks([taskEvent("closed", null, closed), taskEvent("remove", closed, null), resume]);
  assert.deepEqual(rejected.items, [closed]);
  assert.deepEqual(rejected.stopped, []);
  assert.equal(journal.validStop({ ...closed, stoppedAt: 101 }), false);
});

for (const mode of ["browser", "journal", "indexed"]) {
  test(mode + " Track restores one chat's card across reloads, retaining every version and assignment", async t => {
    const d = fixture(t), b = browser(d, mode !== "browser"), { ctx, api, model } = b;
    const old = card("old", 200, "active");
    const target = { ...card("target", 600, "ask"), title: old.title, note: "check",
      versions: Array.from({ length: 12 }, (_, i) => card("v" + i, i + 60, "active").versions[0]),
      runId: "run", runs: [{ id: "run", at: 250, version: 12, nodes: [{ id: "child", status: "done" }] }] };
    const other = card("elsewhere", 800, "active", "second");
    const work = [old, target, other];
    if (mode === "browser") api.store(b.key, work);
    else {
      work.forEach(item => d.put(item));
      if (mode === "indexed") d.put(card("closed", 100));
      d.store.maintain();
      await b.bridge.stopped(ctx);
    }
    for (const item of work) model.change(ctx, item, "remove");
    await new Promise(resolve => setImmediate(resolve));
    d.store.maintain();
    assert.deepEqual(model.tasks(ctx), []);
    assert.equal(d.store.select({ mode: "all", id: target.id }).total, 0);
    const reopened = b.connect();
    const stops = await reopened.stopped(ctx);
    assert.deepEqual(new Set(stops.map(s => s.id)), new Set([old.id, target.id]));
    const snapshot = stops.find(s => s.id === target.id);
    ctx.thread.id = "second";
    assert.deepEqual((await reopened.stopped(ctx)).map(s => s.id), [other.id]);
    await assert.rejects(reopened.resume(ctx, snapshot));
    ctx.thread.id = "chat";
    b.messages.push({ id: "unrelated", role: "assistant", createdAt: 800, text: "ignore" });
    const restored = await reopened.resume(ctx, snapshot);
    assert.ok(restored.updatedAt > snapshot.stoppedAt);
    assert.deepEqual(restored, { ...target, updatedAt: restored.updatedAt });
    assert.deepEqual(model.tasks(ctx), [restored]);
    await assert.rejects(reopened.resume(ctx, snapshot));
    d.store.maintain();
    assert.deepEqual((await b.connect().stopped(ctx)).map(s => s.id), [old.id]);
    if (mode !== "browser") {
      assert.deepEqual(taskStore(d.root).select({ thread: "chat", reply: "v11-message" }).tasks, [restored]);
      assert.equal(taskStore(d.root).select({ thread: "chat", reply: "unrelated" }).total, 0);
    }
    model.change(ctx, restored, "remove");
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(b.connect().resume(ctx, snapshot));
    assert.equal(model.tasks(ctx).length, 0);
  });
}

function legacyCheckpoint(d, events) {
  // The old server acknowledges events in packs but leaves a null card.
  const data = require("node:zlib").gzipSync(JSON.stringify(events));
  const db = d.db(), head = d.read();
  try {
    head.seq = db.prepare("INSERT INTO packs(hash,data) VALUES (?,?)")
      .run(createHash("sha256").update(data).digest("hex"), data).lastInsertRowid;
    for (const event of events) db.prepare("INSERT INTO receipts VALUES(?,?)").run(event.token, head.seq);
    delete head.stopped;
    fs.writeFileSync(path.join(d.root, "tasks.json"), JSON.stringify(head));
  } finally { db.close(); }
}

for (const mode of ["batch", "split", "archived"]) {
  test("a legacy checkpoint preserves acceptance after resuming a card, " + mode, async t => {
    const d = fixture(t);
    const task = card("restored", 100, "check");
    d.put(task);
    const stop = d.put(null, task);
    fs.writeFileSync(d.file(stop.token), JSON.stringify({ ...stop, at: 200 }));
    d.put(card("done", 300));
    d.store.maintain();
    const b = browser(d, true);
    const [snapshot] = await b.bridge.stopped(b.ctx);
    const at = Date.now() - (mode === "archived" ? retention : 0) - 50;
    const resume = { ...journal.resumeEvent("resume", snapshot), at: at - 1 };
    const closed = { ...task, state: "done", updatedAt: at, closedAt: at,
      versions: task.versions.map(v => ({ ...v, acceptedAt: at })) };
    const accept = taskEvent("accept", { ...task, updatedAt: resume.at }, closed);
    if (mode === "split") {
      legacyCheckpoint(d, [resume]);
      fs.writeFileSync(d.file(accept.token), JSON.stringify({ ...accept, spool: 2 }));
    } else legacyCheckpoint(d, [resume, accept]);
    const store = taskStore(d.root);
    const list = mode === "archived" ? "archived" : "accepted";
    assert.deepEqual(store.select({ mode: list, thread: "chat", reply: task.versions[0].id }).tasks, [closed]);
    assert.deepEqual(store.select({}).tasks, []);
    const reopened = b.connect();
    assert.deepEqual(await reopened.stopped(b.ctx), []);
    const archived = await reopened.history(b.ctx);
    assert.equal(archived.some(t => t.id === task.id), mode === "archived");
    await assert.rejects(reopened.resume(b.ctx, snapshot));
  });
}

test("a legacy publisher cannot lose an explicit resume or turn another stopped card into a live one", async t => {
  const d = fixture(t);
  const task = card("original", 12, "active");
  const hidden = card("hidden", 30, "ask");
  for (const entry of [task, hidden]) {
    d.put(entry);
    d.put(null, entry);
  }
  d.put(card("done", 100));
  d.store.maintain();
  const b = browser(d, true);
  const snapshot = (await b.bridge.stopped(b.ctx)).find(t => t.id === task.id);
  const event = journal.resumeEvent("resume", snapshot);
  legacyCheckpoint(d, [event]);
  const restored = taskStore(d.root).select({ thread: "chat", reply: task.versions[0].id });
  assert.deepEqual(restored.tasks, [{ ...task, updatedAt: event.at }]);
  assert.deepEqual((await b.connect().stopped(b.ctx)).map(t => t.id), [hidden.id]);
  assert.equal(d.store.select({mode: "archived"}).total, 1);
  const index = d.read();
  taskStore(d.root).maintain();
  assert.deepEqual(d.read(), index);
});

test("a pending delivery cannot add a version after stop and resume, even across a checkpoint", async t => {
  const d = fixture(t), original = card("deliver", 123, "active");
  d.put(original);
  d.put(card("done", 300));
  d.store.maintain();
  let ready = false;
  const service = taskService({ root: d.root, thread: "chat", context() {},
    verify() { return ready && { reply: { id: "late", rev: "late", at: Date.now(), acceptedAt: null } }; } });
  service.update({ id: original.id, revision: original.updatedAt, state: "deliver" },
    { run: { id: "late-run" }, active: { title: "Demo" } });
  const b = browser(d, true);
  await b.bridge.stopped(b.ctx);
  b.model.change(b.ctx, original, "remove");
  await new Promise(resolve => setImmediate(resolve));
  d.store.maintain();
  const [snapshot] = await b.bridge.stopped(b.ctx);
  const restored = await b.bridge.resume(b.ctx, snapshot);
  ready = true;
  const result = service.list({});
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].revision, restored.updatedAt);
  assert.equal(result.tasks[0].versions, 1);
  assert.equal(d.store.select({ thread: "chat", reply: "late" }).total, 0);
});

for (const timing of ["journal", "indexed", "single checkpoint"]) {
  test(timing + " resuming the fourth stop does not bring back a card pushed out of the menu", async t => {
    const d = fixture(t), b = browser(d, true);
    if (timing !== "journal") {
      d.put(card("closed", 100));
      d.store.maintain();
    }
    for (let i = 1; i <= 4; i++) {
      const item = card("stop" + i, i, "active");
      d.put(item);
      const stop = d.put(null, item);
      fs.writeFileSync(d.file(stop.token), JSON.stringify({ ...stop, at: 1000 + i }));
      if (timing === "indexed") d.store.maintain();
    }
    const choices = await b.bridge.stopped(b.ctx);
    assert.deepEqual(choices.map(t => t.id), ["stop4", "stop3", "stop2"]);
    const restored = await b.bridge.resume(b.ctx, choices[0]);
    const remaining = async () => (await b.connect().stopped(b.ctx)).map(t => t.id);
    assert.deepEqual(await remaining(), ["stop3", "stop2"]);
    if (timing === "journal") d.put(card("closed", 100));
    d.store.maintain();
    assert.deepEqual(await remaining(), ["stop3", "stop2"]);
    // Force a legacy checkpoint rebuild after the latest card is already live.
    const head = d.read();
    delete head.stopped;
    fs.writeFileSync(path.join(d.root, "tasks.json"), JSON.stringify(head));
    taskStore(d.root).maintain();
    assert.deepEqual(await remaining(), ["stop3", "stop2"]);
    assert.deepEqual(d.store.select({}).tasks, [restored]);
  });
}

test("indexed stops migrate once, use a bounded per-chat page and never appear in normal reads", async t => {
  const d = fixture(t);
  for (let i = 0; i < 100; i++) {
    const task = card("id" + i, 200 - i, "active", i === 99 ? "second" : "chat");
    d.put(task);
    const remove = d.put(null, task);
    fs.writeFileSync(d.file(remove.token), JSON.stringify({ ...remove, at: 1000 + i }));
  }
  d.put(card("active", 300, "active"));
  d.store.maintain();
  // Recreate a checkpoint from the version which only retained tombstones.
  const db = d.db();
  try { db.exec("DROP TABLE stopped"); } finally { db.close(); }
  const previous = d.read();
  delete previous.stopped;
  fs.writeFileSync(path.join(d.root, "tasks.json"), JSON.stringify(previous));
  taskStore(d.root).maintain();
  const head = d.read();
  assert.deepEqual(Object.keys(head.stopped).sort(), ["chat", "second"]);
  assert.equal(head.stopped.chat.length, 1);
  const { bridge, reads, ctx } = browser(d, true);
  await bridge.history(ctx);
  assert.ok(!reads.includes(head.stopped.chat[0] + ".json"));
  const choices = await bridge.stopped(ctx);
  assert.deepEqual(choices.map(t => t.id), ["id98", "id97", "id96"]);
  assert.ok(!reads.includes(head.stopped.second[0] + ".json"));
  assert.ok(reads.includes(head.stopped.chat[0] + ".json"));
  assert.equal(d.store.select({}).total, 1);
  const task = card("active", 300, "active");
  d.put({ ...task, updatedAt: 1700 }, task, "agent");
  taskStore(d.root).maintain();
  assert.deepEqual(d.read().stopped, head.stopped);
  const data = path.join(d.root, "views", head.stopped.chat[0] + ".json");
  fs.writeFileSync(data, "{}");
  await assert.rejects(bridge.stopped(ctx), /unavailable/);
  assert.equal(d.store.select({}).total, 1);
  assert.deepEqual(await bridge.history(ctx), []);
});

test("browser archive is lazy, releases history, keeps closed cards read-only and allows new tasks", async t => {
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
  assert.throws(() => model.change(ctx, old, "link", msg), /closed/);
  bridge.release(ctx);
  assert.equal(bridge.archivedTask(ctx, old.id), undefined);
  await bridge.history(ctx);
  reads.length = 0;
  for (const action of ["undo", "reopen", "remove", "review", "active", "accept"]) {
    assert.throws(() => model.change(ctx, old, action), /closed/);
  }
  const cold = Object.values(head.cold).flat().map(id => id + ".json");
  assert.deepEqual(reads.filter(k => cold.includes(k)), []);
  assert.equal(model.bucket(old), "archive");
  const updated = { id: "new", text: "updated", createdAt: Date.now() };
  b.messages.push(updated);
  const linked = model.change(ctx, { title: old.title, state: "check" }, "create", updated);
  assert.notEqual(linked.id, old.id);
  assert.equal(model.count(), 0);
  const accepted = model.change(ctx, linked, "accept", model.confirmation(linked));
  assert.equal(model.count(), 0);
  await new Promise(resolve => setImmediate(resolve));
  d.store.maintain();
  assert.deepEqual(taskStore(d.root).select({ mode: "accepted" }).tasks, [accepted]);
  const next = b.connect();
  assert.equal((await next.history(ctx)).length, 80);
  assert.deepEqual(next.archivedTask(ctx, old.id), old);
  next.release(ctx);
  const original = d.read().cold[Object.keys(d.read().cold)[0]][0] + ".json";
  fs.writeFileSync(path.join(d.root, "views", original), '{"gzip":"bad"}');
  await assert.rejects(next.history(ctx), /unavailable/);
  assert.equal(taskStore(d.root).select({ id: old.id }).tasks.length, 1);
});

test("manual browser mode archives locally, survives reloading and retains all versions without allowing undo", async t => {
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
  assert.throws(() => b.model.change(b.ctx, archived, "undo"), /closed/);
  assert.equal(b.model.count(), 1);
  assert.deepEqual(await b.connect().history(b.ctx), [old]);
  assert.deepEqual(fs.readdirSync(d.events), []);
});

test("an agent can reuse a title but never change a closed task, even by exact id", t => {
  const d = fixture(t), task = card("example", 200);
  d.put(task);
  const session = { root: d.root, thread: "chat", context() {},
    verify() { return { reply: { id: "v2", at: Date.now(), rev: "2", acceptedAt: null } }; } };
  const ctx = { run: { id: "test" }, active: { title: "App" } };
  const service = taskService(session);
  for (const revision of [1, 200]) {
    assert.throws(() => service.update({ id: task.id, state: "deliver", revision }, ctx), /closed/);
  }
  const receipt = service.update({ title: task.title, state: "deliver" }, ctx);
  assert.ok(receipt.pending);
  const v2 = taskService(session).list({}).tasks[0];
  assert.notEqual(v2.id, task.id);
  assert.equal(v2.state, "replied");
  assert.equal(v2.versions, 1);
  assert.equal(service.list({ archived: true }).total, 1);
  assert.deepEqual(d.store.select({ id: task.id }).tasks[0], task);
  const current = d.store.select({ id: v2.id }).tasks[0];
  d.put({ ...current, state: "done", updatedAt: current.updatedAt + 10 }, current, "agent");
  assert.equal(service.list({}).tasks[0].state, "replied");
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

test("archive retries when another chat closes a task during a page read", async t => {
  const d = fixture(t), old = card("race", 200);
  d.put(old);
  d.put(card("keep", 190));
  d.store.maintain();
  const b = browser(d, true), run = b.api.run;
  let changed = false;
  b.api.run = async (op, data) => {
    if (!changed && data.relativePath?.includes("/views/")) {
      changed = true;
      d.put(card("new", 300));
      taskStore(d.root).maintain();
    }
    return run(op, data);
  };
  assert.deepEqual((await b.bridge.history(b.ctx)).map(t => t.id), ["new", "race", "keep"]);
  assert.deepEqual(b.model.tasks(b.ctx), []);
});
