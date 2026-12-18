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
function demo(t, provider = "codex") {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mta-test-")));
  const data = path.join(home, "userdata");
  const agent = "demo", environment = "local", project = "p", thread = "t";
  const base = path.join(home, "workspace"), peer = path.join(home, "peer"), native = path.join(home, provider);
  const instance = provider + "-profile";
  const options = { home, agent, environment, project, thread };
  const root = path.join(base, ".my-t3-agents", environment, agent);
  const grant = { environment, agent, thread, project, root: base, provider, instance, home: native, account: "profile-a" };
  const driver = provider === "codex" ? "codex" : "claudeAgent";
  const active = { title: "Demo", providerInstanceId: instance, toolOverrides: { mcpServers: { [SERVER]: true } } };
  const folders = [{ name: "Peer", path: peer }, { name: "Ignored", path: home, discovered: true }];
  const registration = path.join(root, "chats", "t.json");
  const settings = { providerInstances: { [instance]: { driver, config: { homePath: native } } } };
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
    "subagents(thread_id, run_id, child_thread_id, completed_at)",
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
      .run(thread, run.id, nodeId, run.providerThreadId, ordinal, status, type, JSON.stringify(payload));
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
  test(provider + " publishes only a confirmed final delivery, resumes the same card and keeps v1 acceptance", async t => {
    const d = demo(t, provider);
    const args = { title: "Preview", state: "review" };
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
    assert.equal(first.state, "check");
    assert.equal(first.versions[0].rev, revision("first"));
    d.turn("two");
    const edit = { id: out.id, state: "review", revision: first.updatedAt };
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
    assert.equal(current.state, "check");
    assert.deepEqual(current.versions.map(v => v.acceptedAt), [done.versions[0].acceptedAt, null]);
    assert.deepEqual(current.versions.map(v => v.rev), [revision("first"), revision("second")]);
    d.turn("three");
    assert.throws(() => d.update(edit), /revision/);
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
  d.db.exec("INSERT INTO " + d.prefix + "subagents VALUES ('t','one',NULL,NULL)");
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
  test(status + " cannot publish a review", t => {
    const d = demo(t);
    const args = { title: "Broken", state: "review" };
    const out = d.update(args);
    if (status !== "no receipt") d.call(out, args, 1, status === "child" ? "nested" : "root");
    d.answer("Not a delivery");
    d.turn("one", ["child", "no receipt"].includes(status) ? "completed" : status);
    assert.equal(d.service.reconcile(), false);
    assert.deepEqual(d.cards(), []);
  });
}

test("multiple deliveries, missing answers and async replies stay unlinked", t => {
  const d = demo(t);
  for (const [index, title] of ["one", "two"].entries()) {
    const args = { title, state: "review" };
    d.call(d.update(args), args, index + 1);
  }
  d.answer("combined", 3);
  d.turn("one", "completed");
  d.service.reconcile();
  d.turn("two");
  const args = { title: "three", state: "review" };
  d.call(d.update(args), args);
  d.answer("notification", 2, { delivery: "async" });
  d.turn("two", "completed");
  d.service.reconcile();
  assert.equal(d.cards().length, 3);
  assert(d.cards().every(t => t.manualLink && !t.versions.length && t.state === "active"));
});

test("retries do not duplicate decisions, agent scope lists other chats read-only", t => {
  const d = demo(t);
  assert.throws(() => d.update({ title: "Missing", state: "decision" }), /decision/);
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
  for (const args of [{ state: "done" }, { state: "delete" }, { state: "active", title: "x".repeat(101) },
      { state: "review", accepted: true }, { state: "review", revision: -1 }])
    assert.throws(() => validate("task_update", args));
  assert.throws(() => validate("memory_lookup", { source: "agent", path: "/private" }));
  assert.throws(() => validate("memory_lookup", { source: "Peer", account: "work" }));
  assert.throws(() => validate("schedule", {}));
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
    assert.equal(list.tools.length, ok ? 3 : 0);
    assert.equal(!!result.isError, !ok);
    if (ok) assert.deepEqual(JSON.parse(result.content[0].text).tasks, []);
  }
});

function memory(d, args) { return lookup(d.session, d.session.current(), args); }
function index(source, titles) {
  return "# Task Group: Demo\napplies_to: cwd=" + source + "\n## User preferences\n" +
    titles.map(text => "- " + text).join("\n") + "\n";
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

test("unknown accounts, ambiguous folder names, changed profiles and memory paths fail closed", async t => {
  const d = demo(t);
  assert.throws(() => profile(d.session, { ...d.grant, account: null }), /off/);
  assert.throws(() => profile(d.session, { ...d.grant, home: d.peer }), /off/);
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
  await assert.rejects(memory(d, { source: "agent" }), /off/);
});

test("Claude resolves a linked worktree and reads only the requested note from the native project", async t => {
  const d = demo(t, "claude");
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
  const [entry] = (await memory(d, { source: "Peer" })).entries;
  assert(entry && !entry.text);
  const [detail] = (await memory(d, { source: "Peer", id: entry.id })).entries;
  assert.match(detail.text, /Do not publish/);
  assert.equal((await memory(d, { source: "agent" })).entries.length, 0);
  assert.equal(fs.readFileSync(path.join(dir, "release.md"), "utf8"), body);
  put(path.join(d.native, "settings.json"), { autoMemoryEnabled: false });
  await assert.rejects(memory(d, { source: "agent" }), /off/);
  put(path.join(d.native, "settings.json"), { autoMemoryDirectory: d.peer });
  await assert.rejects(memory(d, { source: "Peer" }), /off/);
  put(path.join(admin, "gitdir"), path.join(d.base, ".git"));
  assert.throws(() => folderRoot(d.peer), /off/);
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
  await assert.rejects(reading, /off/);
  put(d.registration, d.grant);
  const next = memory(d, { source: "agent" });
  d.db.exec("UPDATE projection_projects SET tracked_folders_json='[]'");
  await assert.rejects(next, /off/);
});

test("a fresh provider context can resume a card without attaching compaction text or another provider's call", t => {
  const d = demo(t);
  const args = { title: "Review", state: "review" };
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
    const retry = { id: card.id, revision: card.revision, state: "review" };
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
  const input = new PassThrough(), output = new PassThrough();
  serve(d.options, input, output);
  async function request(method, params) {
    const result = new Promise(resolve => output.once("data", chunk => resolve(JSON.parse(chunk.toString()).result)));
    input.write(JSON.stringify({ id: method, method, params }) + "\n");
    return result;
  }
  await request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "codex-mcp-client" } });
  const call = { name: "memory_lookup", arguments: { source: "Peer" } };
  const result = await request("tools/call", call);
  const answer = JSON.parse(result.content[0].text);
  assert.equal(answer.entries[0].summary, "Office");
  assert(!result.content[0].text.includes("Keep private"));
  put(d.registration, { ...d.grant, account: "changed" });
  const denied = await request("tools/call", call);
  assert(denied.isError);
  assert.match(denied.content[0].text, /account changed/);
  input.end();
  await new Promise(resolve => setImmediate(resolve));
});
