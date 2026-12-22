"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { DatabaseSync } = require("node:sqlite");
const { createSession, SERVER } = require("../src/tools/session.cjs");
const { lookup, profile, folderRoot } = require("../src/tools/lookup.cjs");
const { taskService } = require("../src/tools/tasks.cjs");
const { serve, tools, instructions, validate } = require("../src/tools/server.cjs");
const { replayTasks, revision, taskEvent } = require("../src/agents/journal.cjs");

function put(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
}

// Synthetic projections, never a connection to the running desktop instance.
function demo(t, provider = "codex", { builtin = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mta-test-")));
  const data = path.join(home, "userdata");
  const agent = "demo", environment = "local", project = "p", thread = "t";
  const base = path.join(home, "workspace"), peer = path.join(home, "peer"), native = path.join(home, builtin ? "." + provider : provider);
  const driver = provider === "codex" ? "codex" : "claudeAgent";
  const instance = builtin ? driver : provider + "-profile";
  if (builtin) {
    t.mock.method(os, "homedir", () => home);
    const key = provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
    const original = process.env[key];
    delete process.env[key];
    t.after(() => { if (original !== undefined) process.env[key] = original; });
  }
  const options = { home, agent, environment, project, thread };
  const root = path.join(base, ".my-t3-agents", environment, agent);
  const grant = { environment, agent, thread, project, root: base, provider, instance, home: native, account: "profile-a" };
  const active = { title: "Demo", providerInstanceId: instance, toolOverrides: { mcpServers: { [SERVER]: true } } };
  const folders = [{ name: "Peer", path: peer }, { name: "Ignored", path: home, discovered: true }];
  const registration = path.join(root, "chats", "t.json");
  const settings = builtin ? {} : { providerInstances: { [instance]: { driver, config: { homePath: native } } } };
  fs.mkdirSync(peer);
  fs.mkdirSync(native);
  put(registration, grant);
  put(path.join(data, "environment-id"), environment);
  put(path.join(data, "settings.json"), settings);
  if (provider === "codex") put(path.join(native, "config.toml"), "[features]\nmemories = true\n");
  const db = new DatabaseSync(path.join(data, "statev2.sqlite"));
  const prefix = "orchestration_v2_projection_";
  db.exec([
    "projects(project_id, workspace_root, tracked_folders_json, archived_at, deleted_at)",
    "threads(thread_id, project_id, payload_json, archived_at, deleted_at)",
    "runs(run_id PRIMARY KEY, thread_id, provider_instance_id, provider, status, payload_json)",
    "subagents(thread_id, run_id, child_thread_id, completed_at, subagent_id, parent_node_id, status, started_at, updated_at)",
    "nodes(thread_id, run_id, node_id, parent_node_id)",
    "turn_items(thread_id, run_id, node_id PRIMARY KEY, provider_thread_id, parent_item_id, ordinal, status, type, payload_json)",
    "messages(thread_id, run_id, message_id, role, streaming, payload_json)",
  ].map(s => "CREATE TABLE " + (s.startsWith("projects") ? "projection_" : prefix) + s).join(";\n"));
  db.prepare("INSERT INTO projection_projects VALUES (?,?,?,NULL,NULL)").run(project, base, JSON.stringify(folders));
  db.prepare("INSERT INTO " + prefix + "threads VALUES (?,?,?,NULL,NULL)").run(thread, project, JSON.stringify(active));
  let run;
  function turn(id = "one", status = "running", providerThreadId = "upstream") {
    run = { id, status, providerThreadId, providerInstanceId: instance,
      rootNodeId: "root", modelSelection: { instanceId: instance } };
    db.prepare("INSERT OR REPLACE INTO " + prefix + "runs VALUES (?,?,?,?,?,?)")
      .run(id, thread, instance, driver, status, JSON.stringify(run));
  }
  turn();
  function item(ordinal, type, v, parent = "root", status = "completed") {
    const nodeId = run.id + "-" + ordinal;
    const payload = { type, nodeId, ordinal, status, ...v };
    db.prepare("INSERT INTO " + prefix + "nodes VALUES (?,?,?,?)").run(thread, run.id, nodeId, parent);
    db.prepare("INSERT INTO " + prefix + "turn_items VALUES (?,?,?,?,NULL,?,?,?,?)")
      .run(thread, run.id, nodeId, v.providerThreadId ?? run.providerThreadId, ordinal, status, type, JSON.stringify(payload));
    return nodeId;
  }
  function call(output, input, ordinal = 1, parent = "root", name = "task_update") {
    const toolName = provider === "codex" ? SERVER + "." + name : "mcp__" + SERVER + "__" + name;
    item(ordinal, "dynamic_tool", { toolName, toolSource: { key: "mcp:" + SERVER }, input,
      output: [{ type: "text", text: JSON.stringify(output) }] }, parent, output ? "completed" : "running");
  }
  function answer(text, ordinal = 2, extra = {}, parent) {
    const id = "message-" + run.id + "-" + ordinal;
    const nodeId = item(ordinal, "assistant_message", { messageId: id,
      ...(provider === "codex" && { phase: "final_answer" }), ...extra }, parent);
    db.prepare("INSERT INTO " + prefix + "messages VALUES (?,?,?,'assistant',0,?)")
      .run(thread, run.id, id, JSON.stringify({ id, text, nodeId, createdAt: new Date().toISOString() }));
  }
  const session = createSession(options);
  const service = taskService(session);
  function cards() {
    const dir = path.join(root, "events");
    if (!fs.existsSync(dir)) return [];
    return replayTasks(fs.readdirSync(dir).map(f => JSON.parse(fs.readFileSync(path.join(dir, f))))).items;
  }
  function update(args) { return service.update(args, session.current()); }
  t.after(() => {
    session.close();
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { session, service, cards, update, options, root, base, peer, data, native, grant, registration, settings,
    folders, active, turn, item, call, answer, db, prefix };
}

for (const provider of ["codex", "claude"]) {
  test(provider + " uses the returned revision to deliver one round and ask for a decision", t => {
    const d = demo(t, provider);
    const start = { title: "Preview", state: "active" };
    const opened = d.update(start);
    d.call(opened, start);
    const { id, revision } = opened;
    const mixed = { id, revision, state: "deliver", question: "Ship A or B?" };
    const receipt = d.update(mixed);
    d.call(receipt, mixed, 2);
    assert.equal(d.service.reconcile(), true);
    assert.deepEqual(d.cards()[0].versions, []);
    assert.deepEqual(d.update(mixed), { id, revision: receipt.revision, pending: true });
    assert.throws(() => d.update({ id, revision, state: "deliver", note: mixed.question }), /awaiting/);
    d.answer("First milestone", 3);
    d.turn("one", "completed");
    taskService(d.session).reconcile();
    const [card] = d.cards();
    assert.equal(card.state, "ask");
    assert.equal(card.note, mixed.question);
    assert.deepEqual(card.runs.map(r => r.version), [1]);
    assert.deepEqual(card.versions.map(v => v.id), ["message-one-3"]);
    assert.equal(d.service.list({ id }).tasks[0].state, "decision");

    d.turn("two");
    assert.throws(() => d.update(mixed), /revision/);
    const next = { id, revision: receipt.revision, state: "deliver", note: "Shipped A" };
    d.call(d.update(next), next);
    d.answer("New milestone");
    d.turn("two", "completed");
    const [updated] = d.service.list({ id }).tasks;
    assert.equal(updated.state, "replied");
    assert.equal(updated.note, next.note);
    assert.equal(updated.versions, 2);
  });

  test(provider + " publishes only a verified delivery and discards a late revision after task closure", async t => {
    const d = demo(t, provider);
    const args = { title: "Preview", state: "deliver" };
    const out = d.update(args);
    assert.equal(d.update(args).id, out.id);
    assert.deepEqual(d.service.list({}).tasks, []);
    d.call(out, args);
    d.answer("progress", 2, { phase: "commentary" });
    assert.equal(d.service.reconcile(), true);
    d.answer("first", 3);
    d.turn("one", "completed");
    // The original browser and provider are gone. A new stdio process catches up.
    const reopened = createSession(d.options);
    assert.equal(taskService(reopened).reconcile(), false);
    reopened.close();
    const [first] = d.cards();
    assert.equal(first.state, "active");
    assert.equal(d.service.list({}).tasks[0].state, "replied");
    assert.equal(first.runId, "one");
    assert.equal(first.versions[0].rev, revision("first"));
    d.turn("two");
    const edit = { id: out.id, state: "deliver", revision: first.updatedAt };
    const second = d.update(edit);
    d.call(second, edit);
    const done = structuredClone(first);
    done.state = "done";
    done.versions[0].acceptedAt = Date.now();
    done.updatedAt++;
    put(path.join(d.root, "events", "accept.json"), taskEvent("accept", first, done));
    assert.equal(d.service.list({}).total, 0);
    d.answer("second");
    d.turn("two", "completed");
    assert.equal(d.service.reconcile(), false);
    const [current] = d.cards();
    assert.equal(current.id, out.id);
    assert.deepEqual(current, done);
    d.turn("three");
    assert.throws(() => d.update(edit), /closed/);
    assert.equal(d.cards().length, 1);
  });

  test(provider + " requires a matching live root invocation, even with a correct chat id", async t => {
    const d = demo(t, provider);
    d.call(null, { source: "agent" }, 1, "root", "memory_lookup");
    assert.equal((await d.session.authorize("memory_lookup", { source: "agent" })).grant.agent, "demo");
    const mismatch = d.session.authorize("memory_lookup", { source: "Peer" });
    await assert.rejects(mismatch, /verified call/);
  });
}

test("wrong owner, revoked registration, archive, native child and delegated thread are rejected", t => {
  const d = demo(t);
  assert.throws(() => createSession({ ...d.options, thread: "../bad" }), /active/);
  assert.throws(() => createSession({ ...d.options, environment: "dev" }), /environment/);
  d.db.exec("UPDATE " + d.prefix + "threads SET archived_at=1");
  assert.throws(() => d.session.current(), /enrolled/);
  d.db.exec("UPDATE " + d.prefix + "threads SET archived_at=NULL");
  assert.equal(d.session.current().folders.length, 1);
  d.db.exec("INSERT INTO " + d.prefix + "subagents(thread_id, run_id, child_thread_id, completed_at) VALUES ('t','one',NULL,NULL)");
  assert.throws(() => d.session.current(), /subagent/);
  d.db.exec("UPDATE " + d.prefix + "subagents SET completed_at=1");
  put(d.registration, { ...d.grant, instance: "unrelated" });
  assert.throws(() => d.session.current(), /enrolled/);
  put(d.registration, { disabled: true });
  assert.throws(() => d.session.current(), /enrolled/);
  put(d.registration, d.grant);
  for (const override of [{ delegatedFrom: "x" }, { lineage: { parentThreadId: "x" } }, { toolOverrides: {} }]) {
    d.db.prepare("UPDATE " + d.prefix + "threads SET payload_json=?").run(JSON.stringify({ ...d.active, ...override }));
    assert.throws(() => d.session.current(), /enrolled/);
  }
});

for (const status of ["cancelled", "failed", "interrupted", "rolled_back", "child", "no receipt"]) {
  test(status + " cannot publish a delivery", t => {
    const d = demo(t);
    const args = { title: "Broken", state: "deliver" };
    const out = d.update(args);
    if (status !== "no receipt") d.call(out, args, 1, status === "child" ? "nested" : "root");
    d.answer("Not a delivery");
    d.turn("one", ["child", "no receipt"].includes(status) ? "completed" : status);
    assert.equal(d.service.reconcile(), false);
    assert.deepEqual(d.cards(), []);
  });
}

test("a pre-upgrade pending receipt can finish once without restoring a review state", t => {
  const d = demo(t);
  const args = { title: "Upgrade", state: "deliver" };
  const out = d.update(args);
  const file = path.join(d.root, "pending", "t", out.receipt + ".json");
  const pending = JSON.parse(fs.readFileSync(file, "utf8"));
  put(file, { ...pending, state: "review", review: true });
  d.call(out, { ...args, state: "review" });
  d.answer("Existing work");
  d.turn("one", "completed");
  for (let i = 0; i < 2; i++) {
    const [task] = taskService(d.session).list({}).tasks;
    assert.equal(task.state, "replied");
    assert.equal(task.versions, 1);
  }
  assert.equal(d.cards()[0].versions[0].rev, revision("Existing work"));
});

for (const state of ["review", "deliver"]) {
  test("stdio verifies the original " + state + " call and links its reply once", async t => {
    const d = demo(t);
    const input = new PassThrough(), output = new PassThrough();
    serve(d.options, input, output);
    const request = (method, params) => new Promise(resolve => {
      output.once("data", chunk => resolve(JSON.parse(chunk).result));
      input.write(JSON.stringify({ id: method, method, params }) + "\n");
    });
    await request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "codex-mcp-client" } });
    const args = { title: "Report", state };
    d.call(null, args);
    const result = await request("tools/call", { name: "task_update", arguments: args });
    assert(!result.isError);
    const receipt = JSON.parse(result.content[0].text);
    assert(receipt.pending && receipt.receipt);
    d.call(receipt, args, 2);
    d.answer("Report", 3);
    d.turn("one", "completed");
    input.end();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(d.cards()[0].versions[0].rev, revision("Report"));
    assert.equal(d.service.list({}).tasks[0].state, "replied");
  });
}

test("one delivery on the same card links only the last explicit final answer after continuation", t => {
  const d = demo(t);
  const start = { title: "Build", state: "active" };
  const first = d.update(start);
  d.call(first, start);
  d.service.reconcile();
  const args = { id: first.id, revision: first.revision, state: "deliver" };
  const out = d.update(args);
  d.call(out, args, 3);
  d.answer("Earlier reply", 2);
  d.answer("Initial delivery", 4, { providerTurnId: "initial" });
  assert.equal(d.service.reconcile(), true);
  assert.deepEqual(d.cards()[0].versions, []);
  d.answer("Latest delivery", 7, { providerTurnId: "continued" });
  d.answer("Intermediate progress", 6, { phase: "commentary" });
  d.answer("Later progress", 8, { phase: "commentary" });
  d.answer("Child delivery", 9, {}, "child");
  d.answer("Notification", 10, { delivery: "async" });
  d.answer("Different provider", 11, { providerThreadId: "another" });
  d.turn("one", "completed");
  d.turn("another");
  d.answer("Later turn");
  d.turn("another", "completed");
  for (let i = 0; i < 2; i++) {
    const [task] = taskService(d.session).list({}).tasks;
    assert.equal(task.state, "replied");
    assert.equal(task.needsLink, undefined);
    assert.equal(task.versions, 1);
  }
  const [card] = d.cards();
  assert.equal(card.versions[0].id, "message-one-7");
  assert.equal(card.versions[0].rev, revision("Latest delivery"));
  assert.equal(card.runs.length, 1);
  assert.equal(card.runs[0].version, 1);
});

test("multiple answers remain manual for a shared run, unclear phases or invalid final message", t => {
  for (const reason of ["other task", "new request", "no phase", "mixed", "missing message", "notification", "linked"]) {
    const d = demo(t, reason === "no phase" ? "claude" : "codex");
    if (reason === "other task") {
      const start = { title: "Also in this run", state: "active" };
      d.call(d.update(start), start, 1);
      d.service.reconcile();
    }
    const args = { title: "Delivery", state: "deliver" };
    const out = d.update(args);
    d.call(out, args, 2);
    d.answer("First", 3);
    if (reason === "new request") d.item(4, "user_message", { createdBy: "user", text: "Something else" });
    d.answer("Last", reason === "new request" ? 5 : 4, reason === "mixed" ? { phase: null } : {});
    const table = d.prefix + "messages";
    if (reason === "missing message") d.db.exec("DELETE FROM " + table + " WHERE message_id='message-one-4'");
    if (reason === "notification") d.db.exec("UPDATE " + table +
      " SET payload_json=json_set(payload_json,'$.notification',1) WHERE message_id='message-one-4'");
    if (reason === "linked") {
      const other = { id: "other", state: "active", title: "Existing", threadId: "t", threadTitle: "Demo",
        updatedAt: 100, versions: [{ id: "message-one-4", rev: revision("Last"), at: 50, acceptedAt: null }] };
      put(path.join(d.root, "events", "other.json"), taskEvent("other", null, other));
    }
    d.turn("one", "completed");
    d.service.reconcile();
    d.service.maintain();
    const [task] = d.service.list({ id: out.id }).tasks;
    assert.equal(task.needsLink, true, reason);
    assert.equal(task.versions, 0, reason);
  }
});

test("discovery resolves a previously unlinked continuation once, without replacing its earlier delivery", t => {
  const d = demo(t);
  const first = { title: "Build", state: "deliver" };
  d.call(d.update(first), first);
  d.answer("Previously linked");
  d.turn("one", "completed");
  d.service.reconcile();
  const [prior] = d.cards();
  d.turn("continued");
  const next = { id: prior.id, revision: prior.updatedAt, state: "deliver" };
  const out = d.update(next);
  d.call(out, next);
  d.answer("First result");
  d.answer("Final result", 3);
  d.turn("continued", "completed");
  // The prior release saved the receipt without identifying the final reply.
  taskService({ ...d.session, verify: () => ({ manual: true }) }).reconcile();
  assert.ok(d.cards()[0].manualLink);
  d.service.maintain();
  taskService(d.session).maintain();
  const [after] = d.cards();
  assert.equal(after.manualLink, undefined);
  assert.deepEqual(after.versions[0], prior.versions[0]);
  assert.deepEqual(after.versions.map(v => v.id), ["message-one-2", "message-continued-3"]);
  assert.deepEqual(after.runs.map(r => r.version), [1, 2]);
  assert.equal(d.service.list({}).tasks[0].state, "replied");
});

test("a manual delivery keeps its own question through retry without reviving a previous decision", t => {
  for (const question of ["Choose an edition?", undefined]) {
    const d = demo(t);
    const first = { title: "Package", state: "decision", question: "Old question?" };
    const prior = d.update(first);
    d.call(prior, first);
    d.turn("one", "completed");
    d.turn("continued");
    const mixed = { id: prior.id, revision: prior.revision, state: "deliver", question };
    d.call(d.update(mixed), mixed);
    d.answer("Draft");
    d.answer("Final", 3);
    d.turn("continued", "completed");
    taskService({ ...d.session, verify: () => ({ manual: true }) }).reconcile();
    const [pending] = d.cards();
    assert.equal(pending.manualLink, true);
    assert.equal(pending.state, question ? "ask" : "active");
    assert.equal(pending.note, question);
    d.service.maintain();
    d.service.maintain();
    const [linked] = d.service.list({}).tasks;
    assert.equal(linked.needsLink, undefined);
    assert.equal(linked.versions, 1);
    assert.equal(linked.state, question ? "decision" : "replied");
    assert.equal(linked.note, question);
  }
});

test("an older unresolved delivery cannot override later edits, closure, pending work or a manual link", t => {
  for (const reason of ["changed", "accepted", "new work", "chosen", "ordinary"]) {
    const d = demo(t);
    const args = { title: "Delivery", state: "deliver" };
    d.call(d.update(args), args);
    d.answer("First");
    if (reason !== "ordinary") d.answer("Second", 3);
    d.turn("one", "completed");
    taskService({ ...d.session, verify: () => ({ manual: true }) }).reconcile();
    const [old] = d.cards();
    if (reason === "new work") {
      d.turn("next");
      d.update({ id: old.id, revision: old.updatedAt, state: "active" });
    } else if (reason !== "ordinary") {
      const user = { ...old, updatedAt: old.updatedAt + 1 };
      if (reason === "chosen" || reason === "accepted") {
        user.versions = [{ id: "message-one-2", rev: revision("First"), at: old.updatedAt,
          acceptedAt: reason === "accepted" ? user.updatedAt : null }];
        delete user.manualLink;
        if (reason === "accepted") {
          user.state = "done";
          user.closedAt = user.updatedAt;
        }
      }
      put(path.join(d.root, "events", "user.json"), taskEvent("user", old, user));
    }
    const before = d.cards();
    d.service.maintain();
    assert.deepEqual(d.cards(), before, reason);
  }
});

test("multiple deliveries, missing answers and async replies stay unlinked", t => {
  const d = demo(t);
  for (const [index, title] of ["one", "two"].entries()) {
    const args = { title, state: "deliver" };
    d.call(d.update(args), args, index + 1);
  }
  d.answer("combined", 3);
  d.turn("one", "completed");
  d.service.reconcile();
  d.turn("two");
  const args = { title: "three", state: "deliver" };
  d.call(d.update(args), args);
  d.answer("notification", 2, { delivery: "async" });
  d.turn("two", "completed");
  d.service.reconcile();
  assert.equal(d.cards().length, 3);
  assert(d.cards().every(t => t.manualLink && !t.versions.length && t.state === "active"));
});

test("a verified delivery backfills only recent, same-chat execution facts without saving prompts", t => {
  const d = demo(t);
  const updateRun = d.db.prepare("UPDATE " + d.prefix + "runs SET payload_json=json_patch(payload_json,?) WHERE run_id=?");
  d.turn("one", "completed");
  let prior;
  for (let i = 1; i <= 11; i++) {
    const id = "turn" + i;
    d.turn(id);
    const input = { state: "deliver", ...(prior ? { id: prior.id, revision: prior.updatedAt } : { title: "Bounded" }) };
    const receipt = d.update(input);
    d.call(receipt, input);
    d.answer("Answer " + i);
    d.turn(id, "completed");
    if (i === 11) {
      for (let n = 1; n <= 11; n++) updateRun.run(JSON.stringify({
        threadId: n === 3 ? "other" : "t", userMessageId: "u" + n, title: "Private prompt",
        startedAt: "2026-12-01T05:00:00Z", completedAt: "2026-12-01T05:10:00Z",
        ...(n === 4 ? { delegatedTaskId: "child" } : n === 5 ? { status: "rolled_back" } : {}),
      }), "turn" + n);
    }
    d.service.reconcile();
    prior = d.cards()[0];
  }
  const expected = id => ({ start: Date.parse("2026-12-01T05:00:00Z"), end: Date.parse("2026-12-01T05:10:00Z"),
    status: "completed", userMessageId: "u" + id });
  for (const i of [1, 3, 4, 5]) assert.equal(prior.runs[i - 1].history, undefined);
  assert.deepEqual(prior.runs[1].history, expected(2));
  assert.deepEqual(prior.runs[10].history, expected(11));
  assert.equal(prior.versions.length, 11);
  assert.doesNotMatch(JSON.stringify(prior), /Private prompt|Answer /);
});

test("verified repeat assignments, main-only delivery and continued work stay on one open card", t => {
  const d = demo(t);
  const add = d.db.prepare("INSERT INTO " + d.prefix + "subagents VALUES ('t',?,?,1,?,?,'completed',?,?)");
  const at = new Date(Date.now() - 1000).toISOString();
  function publish(args, ordinal = 1, finalRun) {
    const out = d.update(args);
    d.call(out, args, ordinal);
    if (args.state === "deliver") {
      d.answer("delivery", ordinal + 1);
      d.turn(finalRun, "completed");
    }
    d.service.reconcile();
    const [card] = d.cards();
    assert.equal(d.cards().length, 1);
    return card;
  }
  add.run("one", "rtl", "rtl-1", "main", at, at);
  add.run("one", "ocr", "ocr-1", "main", at, at);
  const start = publish({ title: "Regression", state: "active" });
  const id = start.id;
  const first = publish({ id, revision: start.updatedAt, state: "deliver" }, 2, "one");
  assert.deepEqual(first.runs.map(r => [r.id, r.version]), [["one", 1]]);
  d.turn("two");
  const second = publish({ id, revision: first.updatedAt, state: "active" });
  add.run("two", "rtl", "rtl-2", "main", at, at);
  // The reused child still names its first launcher in its thread. Only
  // its follow-up run establishes which assignment owns this grandchild.
  d.db.prepare("INSERT INTO " + d.prefix + "threads VALUES ('rtl','p',?,NULL,NULL)")
    .run(JSON.stringify({ forkedFrom: { type: "node", nodeId: "rtl-1" } }));
  d.db.prepare("INSERT INTO " + d.prefix + "runs VALUES ('nested','rtl','codex-profile','codex','completed',?)")
    .run(JSON.stringify({ delegatedTaskId: "rtl-2" }));
  d.db.prepare("INSERT INTO " + d.prefix + "subagents VALUES ('rtl','nested','mix',1,'mix-2','root','completed',?,?)")
    .run(at, at);
  d.turn("two", "completed");
  d.turn("three");
  const delivery = publish({ id, revision: second.updatedAt, state: "deliver" }, 1, "three");
  assert.deepEqual(delivery.runs.map(r => [r.id, r.version, r.nodes?.length]), [
    ["one", 1, 2], ["two", 2, 2], ["three", 2, undefined],
  ]);
  assert.equal(delivery.runs[1].nodes.find(n => n.child === "mix").parent, "rtl-2");
  assert.deepEqual(delivery.runs[0], first.runs[0]);
  d.turn("four");
  const continued = publish({ id, revision: delivery.updatedAt, state: "active" });
  d.turn("four", "completed");
  d.turn("five");
  const next = publish({ id, revision: continued.updatedAt, state: "active" });
  assert.deepEqual(next.runs.map(r => r.version), [1, 2, 2, undefined, undefined]);
  assert.deepEqual(next.runs.slice(0, 3), delivery.runs);
  assert.deepEqual(next.versions, delivery.versions);
  assert.deepEqual(d.service.list({ id }).tasks, [
    { id, title: "Regression", versions: 2, state: "active", revision: next.updatedAt },
  ]);
});

test("only complete open task rows can skip a detail lookup", t => {
  const d = demo(t);
  assert.equal(d.service.list({}).next, undefined);
  const start = { title: "Build", state: "active", note: "x".repeat(140) };
  d.call(d.update(start), start);
  const page = d.service.list({});
  assert.match(page.next, /id.*revision/);
  const [{ id, revision }] = page.tasks;
  assert.equal(d.service.list({ id }).next, undefined);
  assert.equal(d.service.list({ scope: "agent" }).next, undefined);
  const update = { id, revision, state: "active", note: "y".repeat(141) };
  d.call(d.update(update), update, 2);
  assert.equal(d.service.list({}).next, undefined);
  assert.equal(d.service.list({ id }).tasks[0].note, update.note);
  for (let i = 0; i < 8; i++) {
    const other = { title: "Build " + i, state: "active" };
    d.call(d.update(other), other, i + 3);
  }
  const partial = d.service.list({});
  assert.equal(partial.total, 9);
  assert.equal(partial.tasks.length, 8);
  assert.equal(partial.next, undefined);
});

test("retries do not duplicate decisions, agent scope lists other chats read-only", t => {
  const d = demo(t);
  assert.throws(() => d.update({ title: "Missing", state: "decision" }), /decision/);
  assert.throws(() => d.update({ title: "Bad", state: "active", question: "Approve?" }), /question/);
  const args = { title: "Color", state: "decision", question: "Blue or green?" };
  const change = d.update(args);
  d.call(change, args);
  assert.equal(d.update(args).unchanged, true);
  const [first] = d.cards();
  assert.equal(first.state, "ask");
  const other = { ...first, id: "other", threadId: "second", title: "Other" };
  put(path.join(d.root, "events", "other.json"), taskEvent("other", null, other));
  assert.equal(d.service.list({}).total, 1);
  assert.equal(d.service.list({ scope: "agent" }).total, 2);
  assert.throws(() => d.update({ id: "other", revision: other.updatedAt, state: "active" }), /unique/);
  assert.throws(() => d.update({ id: first.id, revision: 1, state: "active" }), /revision/);
  const edit = { id: first.id, revision: first.updatedAt, state: "active", note: "Waiting on office network." };
  d.call(d.update(edit), edit, 2);
  assert.equal(d.service.list({}).tasks[0].state, "active");
});

test("the protocol exposes exactly three tools, cannot accept, schedule, pass paths or select an account", () => {
  assert.deepEqual(tools.map(t => t.name), ["task_list","task_update","memory_lookup"]);
  assert(instructions.length <= 400);
  assert.match(instructions, /before work or delegation.*memory_lookup per project unless checked/i);
  assert.match(instructions, /'agent' for shared preferences/i);
  assert.match(instructions, /subagents.*path.*key notes.*read and follow.*CLAUDE\.md and AGENTS\.md/i);
  const memory = tools.find(tool => tool.name === "memory_lookup");
  assert.equal(memory.annotations.readOnlyHint, true);
  assert.match(memory.description, /linked folder.*preferences and facts.*'agent'.*shared preferences/);
  assert.match(memory.description, /explicit request.*generated indexes.*subagent reports/i);
  const update = tools.find(tool => tool.name === "task_update");
  assert.deepEqual(update.inputSchema.properties.state.enum, ["active", "decision", "deliver"]);
  assert.doesNotMatch(instructions + update.description, /\breview\b/);
  assert.match(instructions, /Only users accept.*Don't schedule unless asked/);
  validate("task_update", { state: "deliver", title: "Report" });
  for (const args of [{ state: "done" }, { state: "delete" }, { state: "active", title: "x".repeat(101) },
      { state: "deliver", accepted: true }, { state: "deliver", revision: -1 }])
    assert.throws(() => validate("task_update", args));
  assert.throws(() => validate("memory_lookup", { source: "agent", path: "/private" }));
  assert.throws(() => validate("memory_lookup", { source: "Peer", account: "work" }));
  assert.throws(() => validate("schedule", {}));
});

test("task guidance tracks user goals, reuses open cards and skips routine steps", () => {
  const { description } = tools.find(tool => tool.name === "task_update");
  assert.doesNotMatch(instructions + description, /multi-step/i);
  assert.match(instructions, /before work or delegation.*task_update\(active\).*Reuse open goals.*milestones/i);
  assert.match(instructions, /blocked.*task_update before asking/i);
  assert.match(tools.find(tool => tool.name === "task_list").description, /id and revision.*full notes/);
  assert.match(instructions, /Skip chat.*trivial edits.*routine Git.*PR.*install/);
  assert.match(description, /prototypes.*reports.*explicit tracking.*blockers/);
  assert.match(description, /active \+ title.*Reuse returned id \+ revision.*task_list only if missing or stale/);
  assert.match(description, /Never reopen accepted tasks/);
  assert.match(description, /Before sharing.*new or changed result.*deliver once.*one round/);
  assert.match(description, /Add question if blocked.*Blocked without a new result.*decision \+ question/);
});

test("stdio exposes no instructions or tools to an unrelated client and handles discovery and a real list", async t => {
  const d = demo(t);
  d.call(null, {}, 1, "root", "task_list");
  for (const name of ["terminal", "codex-mcp-client"]) {
    const input = new PassThrough(), output = new PassThrough();
    let response = "";
    output.on("data", chunk => { response += chunk; });
    const done = new Promise(resolve => output.on("data", () => {
      if (response.trim().split("\n").length === 3) resolve();
    }));
    serve(d.options, input, output);
    for (const [method, params] of [["initialize", { protocolVersion: "2025-06-18", clientInfo: { name } }],
        ["tools/list", {}], ["tools/call", { name: "task_list", arguments: {} }]]) {
      input.write(JSON.stringify({ id: method, method, params }) + "\n");
    }
    input.end();
    await done;
    await new Promise(resolve => setImmediate(resolve));
    const [init, list, result] = response.trim().split("\n").map(s => JSON.parse(s).result);
    const ok = name !== "terminal";
    assert.equal(init.instructions, ok ? instructions : undefined);
    assert.deepEqual(list.tools, ok ? tools : []);
    assert.equal(!!result.isError, !ok);
    if (ok) assert.deepEqual(JSON.parse(result.content[0].text).tasks, []);
  }
});

function startClient(d) {
  const input = new PassThrough(), output = new PassThrough();
  serve(d.options, input, output);
  async function request(method, params) {
    const result = new Promise(resolve => output.once("data", chunk => resolve(JSON.parse(chunk.toString()).result)));
    input.write(JSON.stringify({ id: method, method, params }) + "\n");
    return result;
  }
  return { input, request };
}

function memory(d, args) { return lookup(d.session, d.session.current(), args); }
function index(source, titles) {
  return "# Task Group: Demo\napplies_to: cwd=" + source + "\n## User preferences\n" +
    titles.map(text => "- " + text).join("\n") + "\n";
}

for (const provider of ["claude", "codex"]) {
  test(provider + " looks up a linked project's native memory through T3's implicit default instance", async t => {
    const d = demo(t, provider, { builtin: true });
    const file = path.join(d.data, "settings.json");
    put(d.registration, { ...d.grant, home: "~/." + provider });
    const args = { source: "Peer" };
    if (provider === "claude") {
      const dir = path.join(d.native, "projects", d.peer.replace(/[^a-z0-9]/gi, "-"), "memory");
      put(path.join(dir, "release.md"), "# Test channel");
    } else {
      put(path.join(d.native, "memories", "MEMORY.md"), index(d.peer, ["Test channel"]));
    }
    d.call(null, args, 1, "root", "memory_lookup");
    const { input, request } = startClient(d);
    try {
      await request("initialize", { protocolVersion: "2025-06-18",
        clientInfo: { name: provider === "claude" ? "claude-code" : "codex-mcp-client" } });
      for (const settings of [{}, { providerInstances: {} },
        { providerInstances: { other: { driver: d.grant.instance, config: { homePath: d.peer } } } }]) {
        put(file, settings);
        const result = await request("tools/call", { name: "memory_lookup", arguments: args });
        assert(!result.isError, result.content[0].text);
        const data = JSON.parse(result.content[0].text);
        assert.equal(data.provider, provider);
        assert.deepEqual(data.entries.map(e => e.summary), ["Test channel"]);
        assert.deepEqual(JSON.parse(fs.readFileSync(file)), settings);
      }
      fs.unlinkSync(file);
      assert.equal((await memory(d, args)).entries[0].summary, "Test channel");
      assert.equal(fs.existsSync(file), false);
      assert.deepEqual((await memory(d, { source: "agent" })).entries, []);
      if (provider === "claude") put(path.join(d.peer, ".claude", "settings.json"), { autoMemoryEnabled: false });
      else put(path.join(d.native, "config.toml"), "[features]\nmemories = false\n");
      await assert.rejects(memory(d, args), /off/);
    } finally {
      input.end();
      await new Promise(resolve => setImmediate(resolve));
    }
  });

  test(provider + " never defaults a missing custom instance, disabled provider or unverified profile", async t => {
    const d = demo(t, provider, { builtin: true });
    const { instance: driver, project } = d.grant;
    const file = path.join(d.data, "settings.json");
    put(file, {});
    for (const changes of [{ instance: "work" }, { home: d.peer }, { account: null }])
      assert.throws(() => profile(d.session, { ...d.grant, ...changes }), /cannot be verified/);
    for (const entry of [null, {}, { driver: "other" }, { driver, config: [] }, { driver, enabled: false },
      { driver, config: { enabled: false } }, { driver, config: { homePath: d.peer } },
      { driver, environment: [{ name: provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME", valueRedacted: true }] }]) {
      put(file, { providerInstances: { [driver]: entry } });
      await assert.rejects(memory(d, { source: "Peer" }), /cannot be verified|disabled/);
    }
    for (const settings of [null, [], { providerInstances: null }, { providerInstances: [] },
      { projectSettingsOverrides: { [project]: { providerInstances: { [driver]: { enabled: false } } } } }]) {
      put(file, settings);
      await assert.rejects(memory(d, { source: "Peer" }), /cannot be verified|disabled/);
    }
    // T3 can enable a provider for one project. That does not enable native memory.
    put(file, { providerInstances: { [driver]: { driver, enabled: false } },
      projectSettingsOverrides: { [project]: { providerInstances: { [driver]: { enabled: true } } } } });
    assert.deepEqual((await memory(d, { source: "Peer" })).entries, []);
    if (provider === "claude") put(path.join(d.native, "settings.json"), { autoMemoryEnabled: false });
    else put(path.join(d.native, "config.toml"), "[features]\nmemories = false\n");
    await assert.rejects(memory(d, { source: "Peer" }), /off/);
  });
}

for (const version of ["v1", "v2"]) {
  test("Codex " + version + " scoped summaries, versioned detail, pending and consolidation without writes", async t => {
    const d = demo(t);
    const dir = path.join(d.native, version === "v2" ? "memories_v2" : "memories");
    const file = path.join(dir, "MEMORY.md");
    const config = "[features]\nmemories = true\n[memories]\nversion = '" + version + "'\n";
    put(path.join(d.native, "config.toml"), config);
    const original = index(d.base, ["Home preference"]) + index(d.peer, ["Office testing", "Second", "Third", "Fourth"]);
    put(file, original);
    const pending = path.join(dir, "extensions", "ad_hoc", "notes", "20261218-190000-update.md");
    put(pending, "cwd: " + d.peer + "\n- Test on site.");
    assert.deepEqual((await memory(d, { source: "agent" })).entries.map(x => x.summary), ["Home preference"]);
    const top = await memory(d, { source: "peer" });
    assert.equal(top.entries.length, 3);
    assert(!JSON.stringify(top).includes("Home preference"));
    assert(top.entries.every(e => !e.text && e.id.length === 20));
    assert.equal(top.entries[0].pending, true);
    const [match] = (await memory(d, { source: "Peer", query: "office" })).entries;
    const detail = await memory(d, { source: "Peer", id: match.id });
    assert.equal(detail.entries[0].text, "Office testing");
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.equal(fs.readFileSync(pending, "utf8"), "cwd: " + d.peer + "\n- Test on site.");
    await assert.rejects(memory(d, { source: "agent", id: match.id }), /changed/);
    await assert.rejects(memory(d, { source: "Ignored" }), /exact/);
    await assert.rejects(memory(d, { source: d.peer }), /exact/);
    put(d.registration, { ...d.grant, account: "other" });
    await assert.rejects(memory(d, { source: "Peer", id: match.id }), /changed/);
    put(d.registration, d.grant);
    put(file, index(d.peer, ["Updated", "Test on site."]));
    await assert.rejects(memory(d, { source: "Peer", id: match.id }), /changed/);
    const after = await memory(d, { source: "Peer" });
    assert.equal(after.entries.length, 2);
    assert(after.entries.every(e => !e.pending));
    put(path.join(d.native, "config.toml"), config + "use_memories = false\n");
    await assert.rejects(memory(d, { source: "agent" }), /off/);
  });
}

for (const provider of ["codex", "claude"]) {
  test(provider + " lookup follows discoveries and exclusions in an existing MCP session", async t => {
    const d = demo(t, provider);
    const child = { name: "OneID", path: path.join(d.base, "OneID"), discovered: true };
    const next = { name: "Backend", path: path.join(d.base, "services", "Backend"), discovered: true };
    const publish = (...rows) => d.db.prepare("UPDATE projection_projects SET tracked_folders_json=?")
      .run(JSON.stringify([...rows, ...d.folders]));
    for (const f of [child, next]) {
      fs.mkdirSync(path.join(f.path, ".git"), { recursive: true });
      if (provider === "claude") put(path.join(d.native, "projects", f.path.replace(/[^a-z0-9]/gi, "-"),
        "memory", "topic.md"), "# " + f.name + " note");
    }
    if (provider === "codex") put(path.join(d.native, "memories", "MEMORY.md"),
      index(child.path, ["OneID note"]) + index(next.path, ["Backend note"]));
    await assert.rejects(memory(d, { source: child.name }), /exact/);
    publish(child);
    const [note] = (await memory(d, { source: child.name })).entries;
    assert.equal(note.summary, "OneID note");
    put(d.registration, { ...d.grant, excludedFolders: [child.path] });
    await assert.rejects(memory(d, { source: child.name, id: note.id }), /exact/);
    publish(child, next);
    assert.equal((await memory(d, { source: next.name })).entries[0].summary, "Backend note");
    await assert.rejects(memory(d, { source: child.name }), /exact/);
    assert.deepEqual((await memory(d, { source: "Peer" })).entries, []);
    put(d.registration, d.grant);
    assert.equal((await memory(d, { source: child.name, id: note.id })).entries[0].id, note.id);
    publish(next);
    await assert.rejects(memory(d, { source: child.name }), /exact/);
  });
}

test("Claude lookup also refuses a hidden sibling with the same native memory path", async t => {
  const d = demo(t, "claude");
  const children = ["a_b", "a-b"].map(name => ({ name, path: path.join(d.base, name), discovered: true }));
  for (const child of children) fs.mkdirSync(path.join(child.path, ".git"), { recursive: true });
  d.db.prepare("UPDATE projection_projects SET tracked_folders_json=?").run(JSON.stringify(children));
  put(d.registration, { ...d.grant, excludedFolders: [children[1].path] });
  await assert.rejects(memory(d, { source: "a_b" }), /cannot be verified/);
  await assert.rejects(memory(d, { source: "a-b" }), /exact/);
});

test("unknown accounts, ambiguous folder names, changed profiles and memory paths fail closed", async t => {
  const d = demo(t);
  assert.throws(() => profile(d.session, { ...d.grant, account: null }), /cannot be verified/);
  assert.throws(() => profile(d.session, { ...d.grant, home: d.peer }), /cannot be verified/);
  d.db.prepare("UPDATE projection_projects SET tracked_folders_json=?")
    .run(JSON.stringify([...d.folders, { name: "PEER", path: d.base }]));
  await assert.rejects(memory(d, { source: "Peer" }), /exact/);
  const config = d.settings.providerInstances[d.grant.instance].config;
  config.launchArgs = "-c memories.use_memories=false";
  put(path.join(d.data, "settings.json"), d.settings);
  await assert.rejects(memory(d, { source: "agent" }), /off/);
  config.launchArgs = "";
  config.shadowHomePath = d.peer;
  put(path.join(d.data, "settings.json"), d.settings);
  await assert.rejects(memory(d, { source: "agent" }), /cannot be verified/);
});

test("Claude resolves a linked worktree and reads only the requested note from the native project", async t => {
  const d = demo(t, "claude", { builtin: true });
  const main = path.join(d.options.home, "main");
  const admin = path.join(main, ".git", "worktrees", "peer");
  put(path.join(d.peer, ".git"), "gitdir: " + admin);
  put(path.join(admin, "commondir"), "../..");
  put(path.join(admin, "gitdir"), path.join(d.peer, ".git"));
  assert.equal(folderRoot(d.peer), main);
  const dir = path.join(d.native, "projects", main.replace(/[^a-z0-9]/gi, "-"), "memory");
  const body = "---\nname: Approval\ndescription: Wait for confirmation\n---\nDo not publish without approval.";
  put(path.join(dir, "release.md"), body);
  put(path.join(dir, "MEMORY.md"), "[topic](release.md)\n[private](../../private.md)");
  const target = await memory(d, { source: "Peer" });
  const [entry] = target.entries;
  assert(entry && !entry.text);
  assert.equal(target.projectRoot, main);
  assert.equal(target.workFolder, d.peer);
  assert.equal(target.memoryDir, dir);
  assert.match(target.guidance, /workFolder.*delegation.*native Claude.*memoryDir.*Verify/);
  const miss = await memory(d, { source: "Peer", query: "unrelated" });
  assert.deepEqual(miss.entries, []);
  assert.match(miss.guidance, /Read MEMORY\.md first.*preserving existing links/);
  const [detail] = (await memory(d, { source: "Peer", id: entry.id })).entries;
  assert.match(detail.text, /Do not publish/);
  assert.equal((await memory(d, { source: "agent" })).entries.length, 0);
  assert.equal(fs.readFileSync(path.join(dir, "release.md"), "utf8"), body);
  put(path.join(d.native, "settings.json"), { autoMemoryEnabled: false });
  await assert.rejects(memory(d, { source: "agent" }), /off/);
  put(path.join(d.native, "settings.json"), { autoMemoryDirectory: d.peer });
  await assert.rejects(memory(d, { source: "Peer" }), /cannot be verified/);
  put(path.join(admin, "gitdir"), path.join(d.base, ".git"));
  assert.throws(() => folderRoot(d.peer), /cannot be verified/);
});

test("Claude discovers the correct native scope even before the first note, without writing it", async t => {
  const d = demo(t, "claude");
  const args = { source: "Peer" };
  d.call(null, args, 1, "root", "memory_lookup");
  const { input, request } = startClient(d);
  try {
    const init = await request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "claude-code" } });
    assert.equal(init.instructions, instructions);
    assert(!init.instructions.includes(d.peer));
    assert.deepEqual((await request("tools/list", {})).tools, tools);
    const result = await request("tools/call", { name: "memory_lookup", arguments: args });
    assert(!result.isError);
    const answer = JSON.parse(result.content[0].text);
    assert.deepEqual(answer.entries, []);
    assert.equal(answer.memoryDir, path.join(d.native, "projects", d.peer.replace(/[^a-z0-9]/gi, "-"), "memory"));
    assert.equal(fs.existsSync(answer.memoryDir), false);
    assert.match(answer.guidance, /Check for MEMORY\.md/);
    const agent = await memory(d, { source: "agent" });
    assert.equal(agent.memoryDir, path.join(d.native, "projects", d.base.replace(/[^a-z0-9]/gi, "-"), "memory"));
    assert.notEqual(agent.memoryDir, answer.memoryDir);
  } finally {
    input.end();
    await new Promise(resolve => setImmediate(resolve));
  }
});

test("Claude never suggests a native target through a redirected parent or incomplete data", async t => {
  const d = demo(t, "claude");
  const projects = path.join(d.native, "projects");
  fs.symlinkSync(d.base, projects, "junction");
  const redirected = await memory(d, { source: "Peer" });
  assert(redirected.warning);
  assert.equal(redirected.memoryDir, undefined);
  assert.match(redirected.guidance, /unavailable/i);
  fs.unlinkSync(projects);
  const dir = path.join(projects, d.peer.replace(/[^a-z0-9]/gi, "-"), "memory");
  put(path.join(dir, "bad.md"), "x".repeat(4 * 1024 * 1024 + 1));
  const partial = await memory(d, { source: "Peer" });
  assert(partial.warning);
  assert.equal(partial.memoryDir, undefined);
});

test("targeted Claude lookup covers large linked projects and rejects redirected indexes", async t => {
  const d = demo(t, "claude");
  const dir = (await memory(d, { source: "Peer" })).memoryDir;
  for (let i = 0; i < 134; i++) put(path.join(dir, i + ".md"), "Memory " + i);
  put(path.join(dir, "zz.md"), "Special release check");
  const hit = await memory(d, { source: "Peer", query: "Special" });
  assert.equal(hit.entries[0].summary, "Special release check");
  assert.equal(hit.memoryDir, dir);
  assert.equal(hit.warning, undefined);
  fs.symlinkSync(d.base, path.join(dir, "MEMORY.md"), "junction");
  const invalid = await memory(d, { source: "Peer" });
  assert(invalid.warning);
  assert.equal(invalid.memoryDir, undefined);
});

test("native directory links cannot redirect a read or a task write", async t => {
  const d = demo(t);
  put(path.join(d.peer, "MEMORY.md"), index(d.base, ["private"]));
  fs.symlinkSync(d.peer, path.join(d.native, "memories"), "junction");
  const result = await memory(d, { source: "agent" });
  assert(result.warning && !result.entries.length);
  fs.symlinkSync(d.peer, path.join(d.root, "events"), "junction");
  assert.throws(() => d.session.current(), /Untrusted/);
});

test("unknown v2 data stays unavailable, a v2 Markdown index is found without mixing stores", async () => {
  const { readMemories } = require("../src/agents/memory.cjs");
  const sources = [{ path: "/peer", name: "Peer" }];
  const scan = value => readMemories({ provider: "codex", sources, codexVersion: "auto",
    readFile: ({ relativePath }) => relativePath === "~/.codex/memories_v2/MEMORY.md"
      ? { contents: value } : { exists: false } });
  assert((await scan("# Unrecognized format\n..."))[0].error);
  const [row] = await scan(index("/peer", ["v2 only"]));
  assert.equal(row.entries[0].title, "v2 only");
  assert.match(row.entries[0].path, /memories_v2/);
});

test("memory details require the same live scope even when a lookup overlaps a login or folder change", async t => {
  const d = demo(t);
  put(path.join(d.native, "memories", "MEMORY.md"), index(d.base, ["restricted"]));
  const reading = memory(d, { source: "agent" });
  put(d.registration, { ...d.grant, account: "another" });
  await assert.rejects(reading, /cannot be verified/);
  put(d.registration, d.grant);
  const next = memory(d, { source: "agent" });
  d.db.exec("UPDATE projection_projects SET tracked_folders_json='[]'");
  await assert.rejects(next, /cannot be verified/);
});

test("a fresh provider context can resume a card without attaching compaction text or another provider's call", t => {
  const d = demo(t);
  const args = { title: "Review", state: "deliver" };
  d.call(d.update(args), args);
  d.answer("Context summary");
  const table = d.prefix + "messages";
  d.db.exec("UPDATE " + table + " SET payload_json=json_set(payload_json,'$.idleCompaction',1)");
  d.turn("one", "completed");
  d.service.reconcile();
  const [first] = d.cards();
  assert(first.manualLink && !first.versions.length);
  d.turn("resumed", "running", "new-context");
  const again = createSession(d.options);
  try {
    const service = taskService(again);
    const [card] = service.list({}).tasks;
    assert.equal(card.id, first.id);
    assert.equal(card.needsLink, true);
    const retry = { id: card.id, revision: card.revision, state: "deliver" };
    d.call(service.update(retry, again.current()), retry);
    d.answer("Ready");
    d.turn("resumed", "completed", "new-context");
    service.reconcile();
    assert.equal(d.cards()[0].versions[0].rev, revision("Ready"));
    d.turn("other");
    d.db.exec("UPDATE " + d.prefix + "runs SET provider='claudeAgent' WHERE run_id='other'");
    assert.throws(() => again.current(), /verified/);
  } finally { again.close(); }
});

test("the MCP result returns scoped summaries and a changed login invalidates the initialized client", async t => {
  const d = demo(t);
  put(path.join(d.native, "memories", "MEMORY.md"), index(d.base, ["Keep private"]) + index(d.peer, ["Office"]));
  d.call(null, { source: "Peer" }, 1, "root", "memory_lookup");
  const { input, request } = startClient(d);
  await request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "codex-mcp-client" } });
  const call = { name: "memory_lookup", arguments: { source: "Peer" } };
  const result = await request("tools/call", call);
  const answer = JSON.parse(result.content[0].text);
  assert.equal(answer.entries[0].summary, "Office");
  assert.equal(answer.projectRoot, d.peer);
  assert.equal(answer.memoryDir, undefined);
  assert.match(answer.guidance, /native Codex.*cwd.*projectRoot.*pending/i);
  assert(!result.content[0].text.includes("Keep private"));
  put(d.registration, { ...d.grant, account: "changed" });
  const denied = await request("tools/call", call);
  assert(denied.isError);
  assert.match(denied.content[0].text, /account changed/);
  input.end();
  await new Promise(resolve => setImmediate(resolve));
});
