"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createBridge } = require("../src/agents/bridge.cjs");
const journal = require("../src/agents/journal.cjs");
const { referenceInput } = require("../src/agents/memory.cjs");
const { createHash } = require("node:crypto");

function harness() {
  const runtime = { environment: "local", entry: "/private/runtime/tools/server.cjs", command: "/bin/node" };
  const a = { environmentId: "local", id: "agent", projectId: "demo", path: "/workspace", chats: ["t", "new"] };
  const row = { id: "t", projectId: "demo", instanceId: "codex",
    toolOverrides: { skills: { demo: false }, mcpServers: { keep: true } } };
  const config = { settings: { projectSettingsOverrides: { demo: {
    defaultModelSelection: { instanceId: "claudeAgent" }, mcpServers: { keep: { enabled: false } },
  } } } };
  const changes = [], errors = [], files = new Map(), local = new Map();
  const native = { defaults: { runtime }, files: { writeFile: "write", readFile: "read", listEntries: "list" },
    threadCommands: { snapshotAtom: () => "state", setToolOverrides: "switch" },
    canOperate: () => true, server: { updateSettings: "settings" }, registry: { get: () => ({ threads: [row] }) } };
  const identity = { provider: "codex", identified: true, memoryBase: "~/.codex", memoryAccount: "private-profile" };
  const api = {
    locale: () => "en", serverConfig: () => config, environmentId: "local",
    agents: () => [a], threads: () => [row], current: () => null, providerScope: () => identity,
    toast: message => errors.push(message), changed: () => {},
    store(k, value) {
      if (arguments.length > 1) local.set(k, structuredClone(value));
      return structuredClone(local.get(k));
    },
    async run(op, data, env) {
      assert.equal(env, a.environmentId);
      changes.push(op);
      if (op === "write") {
        if (api.offline) throw Error("offline");
        assert.equal(data.cwd, a.path);
        assert.match(data.relativePath, /^\.my-t3-agents\//);
        files.set(data.relativePath, data.contents);
      } else if (op === "read") {
        return files.has(data.relativePath) ? { contents: files.get(data.relativePath) } : { exists: false };
      } else if (op === "list") {
        const entries = [...files.keys()].filter(k => k.includes("/events/"))
          .map(k => ({ kind: "file", path: k.split("/").at(-1) }));
        return { entries };
      } else if (op === "switch") {
        row.toolOverrides = structuredClone(data.toolOverrides);
      } else if (op === "settings") {
        const settings = config.settings.projectSettingsOverrides;
        if (data.patch.removeProjectMcpServer) {
          const { projectId, name } = data.patch.removeProjectMcpServer;
          delete settings[projectId].mcpServers[name];
        } else Object.assign(settings, data.patch.projectSettingsOverrides);
      } else throw Error("Unexpected operation " + op);
    },
  };
  const bridge = createBridge(api, native, { ...journal, referenceInput });
  const request = { environmentId: "local", input: { threadId: "t", modelSelection: { instanceId: "codex" } } };
  const draft = { environmentId: "local", input: { ...request.input, threadId: "new",
    bootstrap: { createThread: { projectId: a.projectId } } } };
  return { a, api, native, row, identity, bridge, config, changes, errors, files, request, draft };
}

test("draft promotion does not need the current route, does not modify a prompt or unregistered chat", async () => {
  const { api, bridge, request, draft, config, files, changes } = harness();
  const other = { ...request, input: { threadId: "another" } };
  assert.equal(await bridge.prepareTurn(other), other);
  const remote = { ...request, environmentId: "remote" };
  assert.equal(await bridge.prepareTurn(remote), remote);
  assert.deepEqual(changes, []);
  assert.equal(api.current(), null);
  const result = await bridge.prepareTurn(draft);
  assert.deepEqual(result.input, { ...draft.input, myT3AgentTools: true });
  const entry = config.settings.projectSettingsOverrides.demo;
  assert.equal(entry.mcpServers.my_t3_agents.enabled, false);
  assert.deepEqual(entry.mcpServers.keep, { enabled: false });
  assert.deepEqual(entry.defaultModelSelection, { instanceId: "claudeAgent" });
  assert.deepEqual(entry.mcpServers.my_t3_agents.transport.args, ["/private/runtime/tools/server.cjs", "local", "agent", "demo"]);
  assert(![...files.values()].join("").includes("private-profile"));
  assert.equal(files.get(".my-t3-agents/.gitignore").trim(), "*");
  assert.equal(JSON.parse(files.get(".my-t3-agents/local/agent/chats/new.json")).account.length, 64);
  assert(![...files.keys()].some(k => k.endsWith("AGENTS.md")));
});

test("legacy agent settings cannot disable Tasks or native memory for Claude and Codex", async () => {
  for (const provider of ["claude", "codex"]) {
    const { a, api, bridge, draft, request, row, identity, files, changes } = harness();
    a.tools = false;
    a.excludedFolders = ["/workspace/secret"];
    identity.provider = provider;
    identity.memoryBase = provider === "claude" ? "~/.claude" : "~/.codex";
    const instanceId = provider === "claude" ? "claudeAgent" : "codex";
    request.input.modelSelection = { instanceId };
    draft.input.modelSelection = { instanceId };
    const original = structuredClone(request);
    const file = ".my-t3-agents/local/agent/chats/t.json";
    files.set(file, JSON.stringify({ disabled: true }));
    await bridge.prepareTurn(request);
    const grant = JSON.parse(files.get(file));
    assert.equal(grant.provider, provider);
    assert.deepEqual(grant.excludedFolders, a.excludedFolders);
    assert.equal(row.toolOverrides.mcpServers.my_t3_agents, true);
    assert.deepEqual(request, original);
    const ctx = { agent: a, environmentId: api.environmentId, ...identity, thread: { id: "t", instanceId, provider } };
    const fileName = provider === "claude" ? "/projects/-workspace/memory/entry.md" : "/memories/MEMORY.md";
    const note = { group: { path: a.path }, path: identity.memoryBase + fileName, body: "An entry" };
    assert.match(await bridge.referenceId(ctx, note), /^[a-f0-9]{20}$/);
    assert.equal((await bridge.prepareTurn(draft)).input.myT3AgentTools, true);
    assert.equal(changes.filter(k => k === "settings").length, 1);
    row.latestRun = { status: "running" };
    a.excludedFolders = [];
    await bridge.syncFolders(a);
    assert.deepEqual(JSON.parse(files.get(file)).excludedFolders, []);
  }
});

test("memory opt-outs follow new and active turns without prompt edits or reviving disabled grants", async () => {
  const { a, row, bridge, request, draft, files, changes } = harness();
  const grant = ".my-t3-agents/local/agent/chats/t.json";
  const next = ".my-t3-agents/local/agent/chats/new.json";
  const original = structuredClone(request);
  await bridge.prepareTurn(request);
  const first = JSON.parse(files.get(grant));
  a.excludedFolders = ["/workspace/frontend"];
  row.latestRun = { status: "running" };
  changes.length = 0;
  await bridge.syncFolders(a);
  assert.deepEqual(changes, ["read", "write"]);
  assert.deepEqual(JSON.parse(files.get(grant)), { ...first, excludedFolders: a.excludedFolders });
  await bridge.prepareTurn(draft);
  assert.deepEqual(JSON.parse(files.get(next)).excludedFolders, a.excludedFolders);
  row.latestRun.status = "waiting";
  a.excludedFolders = [];
  await bridge.syncFolders(a);
  assert.deepEqual(JSON.parse(files.get(grant)).excludedFolders, []);
  files.set(grant, '{"disabled":true}');
  await bridge.syncFolders(a);
  assert.deepEqual(JSON.parse(files.get(grant)), { disabled: true });
  assert.deepEqual(request, original);
});

test("a failed live refresh warns once and the next turn gets the saved selection", async () => {
  const { a, api, row, bridge, request, files, errors } = harness();
  await bridge.prepareTurn(request);
  a.excludedFolders = ["/workspace/private"];
  row.latestRun = { status: "running" };
  api.offline = true;
  await bridge.syncFolders(a);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /next turn/);
  api.offline = false;
  row.latestRun.status = "completed";
  await bridge.prepareTurn(request);
  const grant = JSON.parse(files.get(".my-t3-agents/local/agent/chats/t.json"));
  assert.deepEqual(grant.excludedFolders, a.excludedFolders);
});

test("busy chats are untouched and removing an agent revokes only owned switches and registration", async () => {
  const { a, bridge, row, request, changes, config, files } = harness();
  row.running = true;
  await bridge.prepareTurn(request);
  assert.deepEqual(changes, []);
  row.running = false;
  await bridge.prepareTurn(request);
  await bridge.prepareTurn(request);
  assert.equal(changes.filter(k => k === "settings").length, 1);
  assert.equal(changes.filter(k => k === "switch").length, 1);
  assert.equal(row.toolOverrides.mcpServers.my_t3_agents, true);
  await bridge.disable(a);
  assert.deepEqual(row.toolOverrides, { skills: { demo: false }, mcpServers: { keep: true } });
  assert.deepEqual(config.settings.projectSettingsOverrides.demo.mcpServers, { keep: { enabled: false } });
  assert.equal(JSON.parse(files.get(".my-t3-agents/local/agent/chats/t.json")).disabled, true);
  await bridge.prepareTurn(request);
  assert.equal(row.toolOverrides.mcpServers.my_t3_agents, true);
});

test("a conflicting service, read-only project or unavailable environment falls back to manual chat", async () => {
  for (const reason of ["collision", "offline", "read-only", "missing"]) {
    const d = harness();
    if (reason === "collision") d.config.settings.mcpServers = { my_t3_agents: { enabled: true } };
    if (reason === "offline") d.api.offline = true;
    if (reason === "read-only") d.native.canOperate = () => false;
    if (reason === "missing") d.a.unavailable = true;
    assert.equal(await d.bridge.prepareTurn(d.draft), d.draft);
    assert(!d.changes.includes("switch") && !d.changes.includes("settings"));
    assert(d.errors.length <= 1);
  }
});

test("migrates old cards once, survives offline user edits, then receives a delivery after a reload", async () => {
  const d = harness();
  const k = journal.taskKey("agent", "local");
  const first = { id: "a", threadId: "t", threadTitle: "Test", title: "Original", versions: [], state: "ask", updatedAt: 100 };
  d.api.store(k, [first]);
  await d.bridge.prepareTurn(d.request);
  assert.deepEqual(d.api.store(k), [first]);
  const active = { ...first, state: "active", updatedAt: 200 };
  d.api.store(k, [active]);
  d.api.offline = true;
  d.bridge.record({ agent: d.a }, first, active);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(d.api.store(k), [active]);
  assert.equal(d.errors.length, 1);
  d.api.offline = false;
  const delivery = { ...active, state: "check", updatedAt: 300, versions: [{ id: "ok", rev: "v", at: 256, acceptedAt: null }] };
  const event = journal.taskEvent("delivery", active, delivery, "agent");
  d.files.set(".my-t3-agents/local/agent/events/delivery.json", JSON.stringify(event));
  const restart = createBridge(d.api, d.native, journal);
  await restart.prepareTurn(d.request);
  assert.deepEqual(d.api.store(k), [delivery]);
  assert.equal([...d.files.keys()].filter(k => k.includes("/events/")).length, 3);
  d.api.store(k, []);
  restart.record({ agent: d.a }, delivery, null);
  await restart.prepareTurn(d.request);
  assert.deepEqual(d.api.store(k), []);
});

test("local stops survive enrolling the agent, without importing them into the visible list", async () => {
  const { api, a, bridge, request, files } = harness();
  const ctx = { agent: a, environmentId: "local", thread: { id: "t" } };
  api.current = () => ctx;
  const card = { id: "manual", threadId: "t", threadTitle: "Test", title: "A", versions: [], state: "ask", updatedAt: 33 };
  bridge.record(ctx, card, null);
  const [before] = await bridge.stopped(ctx);
  await bridge.prepareTurn(request);
  const restart = createBridge(api, { defaults: { runtime: { environment: "local" } },
    files: { writeFile: "write", readFile: "read", listEntries: "list" } }, journal);
  assert.deepEqual(await restart.stopped(ctx), [before]);
  assert.deepEqual(api.store(journal.taskKey("agent", "local")), []);
  assert.equal([...files.keys()].filter(k => k.includes("/events/")).length, 2);
  const restored = await restart.resume(ctx, before);
  assert.deepEqual(restored, { ...card, updatedAt: restored.updatedAt });
});

test("task replay rejects agent self-acceptance, erasure, version rewrite and stale or duplicate events", () => {
  const base = { id: "one", threadId: "t", threadTitle: "Chat", title: "Task", state: "check",
    updatedAt: 100, versions: [{ id: "msg1", rev: "a", at: 77, acceptedAt: null }] };
  const create = journal.taskEvent("create", null, base, "agent");
  const accept = journal.taskEvent("accept", base, { ...base, updatedAt: 110, state: "done" }, "agent");
  const change = journal.taskEvent("change", base, { ...base, updatedAt: 120, versions: [] }, "agent");
  const erase = journal.taskEvent("erase", base, null, "agent");
  const first = journal.replayTasks([create, erase, accept, change, create]);
  assert.deepEqual(first.items, [base]);
  assert.equal(first.conflicts.length, 3);
  const update = journal.taskEvent("update", base, { ...base, updatedAt: 125, state: "active" }, "agent");
  const remove = journal.taskEvent("remove", base, null);
  assert.deepEqual(journal.replayTasks([update, remove, create]).items, []);
});

test("a draft reference and runtime agree on the same source across path aliases and reject account changes", async () => {
  const { a, identity, bridge, request, files } = harness();
  await bridge.prepareTurn(request);
  const grant = JSON.parse(files.get(".my-t3-agents/local/agent/chats/t.json"));
  const ctx = { agent: a, environmentId: "local", ...identity, thread: { id: "t", instanceId: "codex", provider: "codex" } };
  const row = { group: { path: "C:/Demo" }, path: "~/.codex/memories/MEMORY.md#L11", body: "Only this", title: "Only this" };
  const id = await bridge.referenceId(ctx, row);
  const data = referenceInput(grant, "c:\\Demo", { ...row, path: "C:/user/.codex/memories/MEMORY.md#L11" });
  assert.equal(id, createHash("sha256").update(data).digest("hex").slice(0, 20));
  assert.notEqual(id, await bridge.referenceId({ ...ctx, memoryAccount: "other" }, row));
  assert.notEqual(id, await bridge.referenceId(ctx, { ...row, body: "Edited" }));
  assert.notEqual(id, await bridge.referenceId(ctx, { ...row, group: { path: "C:/Peer" } }));
  assert.equal(await bridge.referenceId({ ...ctx, identified: false }, row), null);
});

test("native T3 opt-outs, archived, moved and delegated chats do not receive a grant", async () => {
  for (const patch of [{ toolOverrides: { mcpServers: { my_t3_agents: false } } }, { archivedAt: 1 },
    { projectId: "elsewhere" }, { delegatedFrom: "other" }, { latestRun: { status: "waiting" } }]) {
    const d = harness();
    Object.assign(d.row, patch);
    assert.equal(await d.bridge.prepareTurn(d.request), d.request);
    assert.deepEqual(d.changes, []);
  }
});

test("turn setup skips long legacy journals and indexed pages but still registers the chat", async () => {
  for (const indexed of [false, true]) {
    const d = harness(), prefix = ".my-t3-agents/local/agent/";
    const read = [], run = d.api.run;
    d.api.run = async (op, data, env) => {
      if (op === "read") read.push(data.relativePath);
      return run(op, data, env);
    };
    if (indexed) d.files.set(prefix + "tasks.json", JSON.stringify({ format: 1, live: ["bad"] }));
    else for (let n = 0; n < 100; n++) d.files.set(prefix + "events/card" + n + ".json", "never read");
    await d.bridge.prepareTurn(d.request);
    assert.equal(d.errors.length, 0);
    assert.ok(d.files.has(prefix + "chats/t.json"));
    assert.ok(read.every(f => !f.includes("/views/") && !f.includes("/events/")));
  }
});
