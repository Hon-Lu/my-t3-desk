const test = require("node:test");
const assert = require("node:assert/strict");
const { createData, sameFolders, selectedModel, memoryHome } = require("../src/agents/data.cjs");
const { chatMenuItems, groupedChatKeys } = require("../src/agents/app.cjs");
const { taskKey } = require("../src/agents/journal.cjs");
const { language, translate } = require("../src/agents/locale.cjs");
const { patchDraft, patchMain, sidebarActions } = require("./agents.cjs");

const providers = [
  {
    instanceId: "work",
    driver: "codex",
    enabled: true,
    status: "ready",
    models: [{ slug: "gpt-work", isDefault: true }],
  },
  {
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    enabled: true,
    status: "ready",
    models: [{ slug: "opus" }],
  },
];

function fixture(t) {
  const environmentId = "local";
  const project = { id: "p", title: "App", workspaceRoot: "C:\\app", environmentId, trackedFolders: [] };
  const rows = [],
    opened = [],
    writes = [],
    drafts = {},
    models = {},
    filesOpened = [];
  const state = {
    project,
    rows,
    opened,
    writes,
    drafts,
    models,
    filesOpened,
    contents: "original",
    projects: [project],
    actions: [],
    confirms: [],
  };
  const cache = new Map();
  const browser = {
    localStorage: { getItem: (k) => cache.get(k) ?? null, setItem: (k, v) => cache.set(k, v) },
    window: {},
    document: { querySelector: () => null },
    requestAnimationFrame: (f) => f(),
  };
  for (const [key, value] of Object.entries(browser)) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => delete globalThis[key]);
  }
  const catalog = {
    environment: { platform: { os: "windows" } },
    settings: {},
    homeDirectory: "C:\\demo",
  };
  const registry = {
    get: (atom) =>
      ({
        config: new Map([[environmentId, catalog]]),
        providers: new Map([[environmentId, providers]]),
        shells: rows,
        projects: state.projects,
        optimistic: state.optimistic,
        thread: { projection: { messages: [{ id: "r", role: "assistant", text: "OK" }] } },
      }[atom]),
    refresh: () => {},
  };
  const idOf = (dest) => (typeof dest === "string" ? dest : dest.threadId);
  const composer = {
    stickyActiveProvider: "work",
    sendingDraftsByThreadKey: {},
    getDraftIdByRef: ({ threadId }) => Object.keys(drafts).find((k) => drafts[k].threadId === threadId),
    getDraftSession: (k) => drafts[k],
    getComposerDraft: (dest) => models[idOf(dest)] ?? {},
    setModelSelection: (dest, s) => {
      models[dest] = { activeProvider: s.instanceId, model: s.model };
    },
    setPrompt: (dest, text) => {
      models[idOf(dest)] = { ...models[idOf(dest)], prompt: text };
    },
  };
  const mutate = async (name, ref) => {
    state.actions.push([name, ref]);
    if (state.failure) return { _tag: "Failure", cause: state.failure };
    const row = rows.find((t) => t.id === ref.threadId && ref.environmentId === t.environmentId);
    row[name === "archive" ? "archivedAt" : "deletedAt"] = "today";
    return { _tag: "Success" };
  };
  const ui = {
    environmentId,
    confirmArchive: false,
    confirmDelete: true,
    archiveThread: (ref) => mutate("archive", ref),
    deleteThread: (ref) => mutate("delete", ref),
    mobile: () => {},
    start: async (ref, options) => {
      opened.push({ ref, options });
      const draftId = "d" + opened.length,
        threadId = "t" + opened.length;
      drafts[draftId] = { ...ref, threadId };
      ui.target = { kind: "draft", draftId };
      return { draftId, threadId };
    },
    router: {
      navigate: async ({ params }) => {
        ui.target = params.draftId
          ? { kind: "draft", draftId: params.draftId }
          : { kind: "server", threadRef: params };
      },
    },
  };
  const native = {
    registry,
    canArchive: (runtime) => runtime?.status !== "running",
    canOperate: (id) => id === environmentId && !state.readOnly,
    readLocalApi: () => ({
      dialogs: {
        confirm: async (msg, opts) => {
          state.confirms.push([msg, opts]);
          return state.onConfirm ? state.onConfirm() : true;
        },
      },
    }),
    discardDraft: (id) => {
      state.actions.push(["discard", id]);
      delete drafts[id];
    },
    files: {
      readFile: (req) => req,
      optimisticFile: () => "optimistic",
      writeFile: "write",
      create: "create",
      update: "update",
    },
    right: { getState: () => ({ openFile: (...args) => filesOpened.push(args) }) },
    shells: { threadShellsAtom: "shells" },
    detail: { quietThreadAtom: () => "thread" },
    projectAtoms: { projectsAtom: "projects" },
    present: { serverConfigsAtom: "config", providersByEnvironmentAtom: "providers" },
    drafts: { getState: () => composer },
    defaults: {},
    query: async (_, req) => {
      const value = {
        contents: state.contents,
        exists: state.contents !== null,
        readOnly: state.fileReadOnly,
      };
      state.afterRead?.(req);
      return { _tag: "Success", value };
    },
    command: async (_, op, { input }) => {
      writes.push({ op, input });
      if (op === "write") state.contents = input.contents;
      if (op === "update") {
        state.projects.find((p) => p.id === input.projectId).trackedFolders = input.trackedFolders;
        state.afterUpdate?.();
      }
      if (op === "create") {
        if (input.trackedFolders?.some((folder) => folder.name === state.missingFolder))
          return { _tag: "Failure", cause: new Error("Not a folder") };
        state.projects.push({ ...input, id: input.projectId, environmentId });
      }
      return { _tag: "Success" };
    },
  };
  const connect = () => createData(
    native,
    () => ui,
    () => {},
    () => {},
    {
      memoryFolders: require("../src/agents/memory.cjs").memoryFolders,
      async readMemories(options) {
        state.readOptions = options;
        return options.sources.map((s) => ({ ...s, entries: [] }));
      },
    }
  );
  const api = connect();
  const input = {
    name: "Release",
    path: "C:/app",
    projectId: "p",
    folders: [],
    environmentId,
    original: "original",
    originalFolders: [],
    instructions: "original",
    provider: "claude",
    avatar: 1,
  };
  return {
    ...{ api, input, ui, catalog, composer, connect, registry },
    state,
    register: (data = {}) => api.save({ ...input, ...data }),
  };
}

test("memory refresh hints are scoped to completed file changes in the active provider run", t => {
  const { api, ui, registry } = fixture(t);
  const observed = [];
  let signal, items = [];
  registry.get = atom => {
    assert.equal(atom, "thread");
    return { projection: { turnItems: items } };
  };
  registry.subscribe = (atom, fn) => {
    assert.equal(atom, "thread");
    signal = fn;
    return () => { signal = null; };
  };
  const start = provider => api.watchMemoryWrites({ id: "chat", provider, latestRun: { runId: "current" } },
    keys => observed.push(keys));
  const stop = start("claude");
  const write = { id: "note", type: "file_change", status: "completed", runId: "current",
    fileName: "D:\\Agent\\.claude\\projects\\C--Example\\memory\\One.md" };
  const patch = { ...write, fileName: "README.md", id: "patch",
    changes: [{ path: "/custom/memories_v2/extensions/ad_hoc/notes/two.md" }] };
  items = [patch, { ...write, runId: "old" }, { ...write, status: "failed" }, { ...write, status: "running" },
    { ...write, id: "repo", fileName: "D:/Home/memory.md" }];
  signal();
  assert.equal(observed.length, 0);
  items = [...items, write];
  signal();
  items = [...items, { type: "assistant_message", text: write.fileName }];
  signal();
  assert.deepEqual(observed, [["projects/c--example/memory/one.md"]]);
  stop();
  assert.equal(signal, null);
  items = [write, patch];
  const detach = start("codex");
  assert.deepEqual(observed.at(-1), ["memories_v2/extensions/ad_hoc/notes/two.md"]);
  ui.environmentId = "peer";
  items = [{ ...write, fileName: "~/.codex/memories/MEMORY.md" }];
  signal();
  assert.equal(observed.length, 2);
  detach();
});

test("Claude refreshes reuse only notes still listed and invalidate edited path aliases", async t => {
  const { api, state, register } = fixture(t);
  const { readMemories } = require("../src/agents/memory.cjs");
  await register();
  const files = new Map([["a.md", "One"], ["b.md", "Two"], ["c.md", "Three"]]);
  const reads = [];
  const scan = async probe => {
    await api.memories(undefined, api.current(), probe);
    return readMemories({
      ...state.readOptions,
      listEntries: async () => ({ entries: [...files.keys()].map(path => ({ path, kind: "file" })) }),
      readFile: async ({ relativePath }) => {
        assert.ok(relativePath.startsWith("~/.claude/projects/C--app/memory/"));
        const name = relativePath.split("/").at(-1);
        reads.push(name);
        return { contents: files.get(name) };
      },
    });
  };
  const previous = await scan();
  assert.equal(reads.length, 3);
  reads.length = 0;
  const reused = await scan({ previous, changed: new Set() });
  assert.deepEqual(reads, []);
  assert.deepEqual(reused, previous);
  files.delete("c.md");
  files.set("d.md", "Four");
  files.set("a.md", "Edited");
  const result = await scan({ previous, changed: new Set(["projects/c--app/memory/a.md"]) });
  assert.deepEqual(reads.sort(), ["a.md", "d.md"]);
  assert.deepEqual(result[0].entries.map(e => e.body).sort(), ["Edited", "Four", "Two"]);
  files.set("b.md", "Silent edit");
  reads.length = 0;
  assert.ok((await scan())[0].entries.some(entry => entry.body === "Silent edit"));
  assert.equal(reads.length, 3);
});

test("T3 catalogs select only English or Simplified Chinese and keep external text intact", () => {
  for (const tag of ["zh", "zh-CN", "zh-Hans", "zh-Hans-SG"]) assert.equal(language(tag), "zh");
  for (const tag of ["zh-TW", "zh-Hant", "ja", "de", "en", ""]) assert.equal(language(tag), "en");
  assert.equal(translate("New agent", "zh"), "新建智能体");
  assert.equal(translate("New agent", "en"), "New agent");
  assert.equal(translate("workspace.cpp", "zh"), "workspace.cpp");
});

test("new workspaces use the normal project, folder and file APIs and open a blank chat", async (t) => {
  const { state, register, api } = fixture(t);
  state.contents = null;
  await register({
    projectId: null,
    path: "C:/new",
    folders: [{ path: "C:/app", name: "app" }],
    original: null,
    instructions: "# Release\r\n",
  });
  assert.deepEqual(
    state.writes.map((w) => w.op),
    ["create", "write"]
  );
  assert.equal(state.writes[0].input.trackedFolders[0].path, "C:\\app");
  assert.equal(state.contents, "# Release\r\n");
  assert.equal(state.opened.length, 1);
  assert.equal(state.models.d1.prompt, undefined);
  assert.equal(api.current().thread.provider, "claude");
  assert.equal(api.current().agent.main, "t1");
  assert.equal(api.current().agent.folders.length, 1);
});

test("agent saves retire the former tools setting and preserve existing chats and folder exclusions", async t => {
  const { api, register, state, connect } = fixture(t);
  const key = "index:local";
  await register({ tools: false, excludedFolders: ["C:/app/private"] });
  const [saved] = api.store(key);
  assert.equal(Object.hasOwn(saved, "tools"), false);
  api.store(key, [{ ...saved, tools: false }]);
  const next = connect();
  await next.save({ ...saved, name: "Updated", instructions: "original", original: "original",
    environmentId: "local", folders: [], originalFolders: [] });
  const [updated] = next.store(key);
  assert.deepEqual(updated, { ...saved, name: "Updated" });
  assert.deepEqual(state.writes, []);
});

test("legacy agents keep live discovery, opt-outs and native links across reconnects", async t => {
  const { state, register, api, catalog, connect } = fixture(t);
  const one = { name: "OneId", path: "C:\\app\\OneID", discovered: true };
  const two = { name: "Backend", path: "C:/app/services/backend", discovered: true };
  const external = { name: "Alias", path: "D:\\Projects\\external" };
  const manual = { originalFolders: [external], folders: [external] };
  state.project.trackedFolders = [one, external];
  await register(manual);
  // The old index only has an exclusion list. No startup migration or new identity.
  const [{ includedFolders, ...legacy }] = api.store("index:local");
  api.store("index:local", [legacy]);
  const { id } = api.agents()[0];
  catalog.settings.providerInstances = { claudeAgent: { config: { homePath: "C:\\Claude Work" } } };
  const sources = async client => {
    await client.memories();
    return state.readOptions.sources.map(f => f.name);
  };
  assert.deepEqual(await sources(api), ["Release", "OneId", "Alias"]);
  await register({ ...manual, id, excludedFolders: ["c:/APP/oneid/"], originalExcludedFolders: [] });
  state.project.trackedFolders = [two, external];
  const other = connect();
  assert.deepEqual(await sources(other), ["Release", "Backend", "Alias"]);
  state.project.trackedFolders = [{ ...one, name: "Renamed" }, two, external];
  assert.deepEqual(await sources(other), ["Release", "Backend", "Alias"]);
  assert.deepEqual(other.projects()[0].folders, state.project.trackedFolders);
  assert.deepEqual(state.readOptions.excludedFolders, ["c:/app/oneid"]);
  await assert.rejects(register({ ...manual, id, originalExcludedFolders: [] }), /Linked folders/);
  await register({ ...manual, id, excludedFolders: [], originalExcludedFolders: ["c:/app/oneid"] });
  assert.deepEqual(await sources(api), ["Release", "Renamed", "Backend", "Alias"]);
  assert.deepEqual(state.writes, []);
  await register({ ...manual, id, folders: [one, external, { name: "Next", path: "D:/next" }] });
  assert.deepEqual(state.writes.map(w => w.op), ["update"]);
  assert.deepEqual(state.writes[0].input.trackedFolders, [external, { name: "Next", path: "D:\\next" }]);
});

test("legacy Auto projects switch to explicit dispatch consent only after a reviewed save", async t => {
  const { api, state, register } = fixture(t);
  const a = { name: "Team", path: "C:/app/team", discovered: true };
  const b = { name: "Other", path: "C:/app/other", discovered: true };
  state.project.trackedFolders = [a];
  await register();
  const [{ includedFolders, ...legacy }] = api.store("index:local");
  api.store("index:local", [legacy]);
  const { id, chats } = api.agents()[0];
  await register({ id, originalExcludedFolders: [] });
  assert.equal(api.agents()[0].includedFolders, undefined);
  const approved = { id, originalExcludedFolders: [], originalIncludedFolders: null, includedFolders: [a.path] };
  await register(approved);
  state.project.trackedFolders.push(b);
  const [updated] = api.agents();
  assert.equal(updated.id, id);
  assert.deepEqual(updated.chats, chats);
  assert.deepEqual(updated.includedFolders, ["c:/app/team"]);
  assert.deepEqual(updated.excludedFolders, ["c:/app/other"]);
  await assert.rejects(register(approved), /Linked folders/);
});

test("new Homes opt in by path, including discoveries added during and after setup", async t => {
  const { api, state, register, connect } = fixture(t);
  const a = { name: "Personal", path: "C:\\app\\Personal", discovered: true };
  const b = { name: "Work", path: "C:\\app\\Work", discovered: true };
  state.project.trackedFolders = [a];
  await register();
  const [home] = api.agents();
  assert.deepEqual(home.includedFolders, []);
  assert.deepEqual(home.folders, []);
  assert.deepEqual(home.excludedFolders, ["c:/app/personal"]);
  state.project.trackedFolders.push(b);
  const fresh = connect();
  await fresh.memories();
  assert.deepEqual(state.readOptions.sources.map(s => s.name), ["Release"]);
  assert.deepEqual(state.readOptions.excludedFolders, ["c:/app/personal", "c:/app/work"]);
  assert.deepEqual(fresh.projects()[0].folders, [a, b]);

  const edit = { id: home.id, originalIncludedFolders: [], includedFolders: ["C:/APP/personal/"],
    excludedFolders: ["c:/app/work"] };
  await register(edit);
  assert.deepEqual(fresh.current().agent.folders, [a]);
  assert.equal(fresh.current().agent.id, home.id);
  assert.deepEqual(fresh.current().agent.chats, home.chats);
  await assert.rejects(register({ ...edit, includedFolders: [] }), /Linked folders/);
  await register({ ...edit, originalIncludedFolders: ["c:/app/personal"], includedFolders: [],
    excludedFolders: ["c:/app/personal", "c:/app/work"] });
  assert.deepEqual(fresh.current().agent.folders, []);
  assert.deepEqual(state.writes, []);
});

test("T3 can discover a requested child while creating a new home", async t => {
  const { state, register, api } = fixture(t);
  state.contents = null;
  state.afterRead = () => {
    const added = state.projects.find(p => p.workspaceRoot === "C:\\new");
    if (added) added.trackedFolders = [
      { name: "API", path: "C:\\new\\api", discovered: true },
      { name: "Docs", path: "C:\\new\\docs", discovered: true },
    ];
  };
  await register({ projectId: null, path: "C:/new", original: null, instructions: "# Release",
    folders: [{ name: "API alias", path: "C:/new/api" }] });
  assert.deepEqual(api.current().agent.folders.map(f => f.name), ["API"]);
  assert.deepEqual(api.current().agent.excludedFolders, ["c:/new/docs"]);
  assert.deepEqual(state.writes.map(w => w.op), ["create", "write"]);
});

test("a missing link leaves the home available for an immediate retry", async (t) => {
  const { state, register, api } = fixture(t);
  state.contents = null;
  state.missingFolder = "missing";
  const fresh = { projectId: null, path: "C:/new", original: null, instructions: "# Release" };
  const initial = state.projects.length;
  await assert.rejects(
    register({ ...fresh, folders: [{ name: "missing", path: "C:/missing" }] }),
    /Not a folder/
  );
  assert.equal(state.projects.length, initial);
  assert.equal(state.contents, null);
  assert.deepEqual(api.agents(), []);
  await register(fresh);
  assert.equal(state.projects.length, initial + 1);
  assert.equal(state.contents, "# Release");
  assert.equal(api.current().agent.path, "C:\\new");
});

test("a pre-existing instructions file blocks folder creation before it touches T3", async (t) => {
  const { state, register } = fixture(t);
  await assert.rejects(
    register({ projectId: null, path: "C:/other", original: null }),
    /already has AGENTS/
  );
  assert.deepEqual(state.writes, []);
});

test("a concurrent save, dirty native editor, or read-only link prevents side effects", async (t) => {
  const { state, register } = fixture(t);
  await assert.rejects(register({ original: "old" }), /changed/);
  state.optimistic = { saved: false };
  await assert.rejects(register(), /pending edits/);
  state.optimistic = null;
  state.fileReadOnly = true;
  await assert.rejects(register(), /safely loaded/);
  state.fileReadOnly = false;
  state.readOnly = true;
  await assert.rejects(register(), /unavailable/);
  assert.deepEqual(state.writes, []);
});

test("a moved project, new folder link or different environment cannot be overwritten", async (t) => {
  const { state, register } = fixture(t);
  await assert.rejects(register({ environmentId: "other" }), /Environment/);
  state.project.trackedFolders = [{ path: "C:\\new", name: "new" }];
  await assert.rejects(register(), /Linked folders/);
  state.afterRead = () => {
    state.projects.length = 0;
  };
  await assert.rejects(register(), /unavailable/);
  assert.deepEqual(state.writes, []);
  assert.equal(sameFolders([{ name: "A", path: "/src/A" }], [{ name: "A", path: "/src/a" }]), false);
  assert.equal(sameFolders([{ name: "A", path: "C:\\App" }], [{ name: "A", path: "c:/app/" }]), true);
});

test("re-check disk between a tracked-folder update and a file write", async (t) => {
  const { state, register } = fixture(t);
  state.afterUpdate = () => {
    state.contents = "new edit";
  };
  await assert.rejects(
    register({ folders: [{ path: "C:/lib", name: "Lib" }], instructions: "replacement" }),
    /Folders updated/
  );
  assert.equal(state.contents, "new edit");
  assert.deepEqual(
    state.writes.map((w) => w.op),
    ["update"]
  );
});

test("a reused ordinary draft or a draft from a different project never joins the Home", async t => {
  const { api, state, ui, composer, register } = fixture(t);
  await register();
  const { agent } = api.current();
  state.drafts.ordinary = { threadId: "ordinary", environmentId: "local", projectId: agent.projectId };
  state.models.ordinary = { prompt: "Keep this text", activeProvider: "work" };
  composer.draftThreadsByThreadKey = state.drafts;
  ui.start = async () => ({ threadId: "ordinary", draftId: "ordinary" });
  await assert.rejects(api.newChat(agent.id), /new draft/);
  ui.start = async () => {
    state.drafts.another = { threadId: "another", environmentId: "local", projectId: "other" };
    return { threadId: "another", draftId: "another" };
  };
  await assert.rejects(api.newChat(agent.id), /new draft/);
  assert.deepEqual(api.current().agent.chats, ["t1"]);
  assert.deepEqual(state.models.ordinary, { prompt: "Keep this text", activeProvider: "work" });
});

test("separate drafts keep their provider and prompt. Main never transfers existing work", async (t) => {
  const { api, state, register } = fixture(t);
  await register();
  const { agent } = api.current();
  await api.reference("@memory test");
  await api.reference("@memory test");
  api.patch(agent.id, { provider: "codex" });
  await api.newChat(agent.id);
  assert.notEqual(state.opened[0].options.myT3AgentKey, state.opened[1].options.myT3AgentKey);
  assert.equal(state.models.d2.prompt, undefined);
  assert.equal(state.models.d1.prompt, "@memory test\n");
  assert.equal(api.current().thread.provider, "codex");
  api.makeMain(api.current().agent, "t2");
  await api.openThread("t1");
  assert.equal(api.current().agent.main, "t2");
  assert.equal(api.current().thread.provider, "claude");
  await api.openAgent(agent.id);
  assert.equal(api.activeId(), "t2");
  state.drafts.d2.promotedTo = "t2";
  await api.newChat(agent.id);
  assert.equal(api.current().agent.main, "t2");
  api.remove(agent.id);
  assert.equal(api.current(), null);
  assert.equal(state.writes.length, 0);
  assert.equal(state.models.d1.prompt, "@memory test\n");
});

async function chatPair(t, send = true) {
  const f = fixture(t);
  const { api, state, register, ui } = f;
  await register();
  const { agent } = api.current();
  await api.newChat(agent.id);
  const row = { environmentId: "local", projectId: "p", id: "t2", title: "Release", itemCount: 2 };
  const promote = () => {
    state.drafts.d2.promotedTo = "t2";
    state.rows.push(row);
    ui.target = { kind: "server", threadRef: { environmentId: "local", threadId: "t2" } };
  };
  if (send) promote();
  return { ...f, ...api.current(), row, promote };
}

test("original reply navigation reactivates a native citation and leaves foreign or missing text unquoted", async t => {
  const { api, ui } = await chatPair(t);
  const routes = [];
  ui.router.navigate = async route => routes.push(route);
  const message = { id: "m/3", threadId: "t2", role: "assistant", text: "**已完成測試**\nKeep this out of the link" };
  await api.openThread("t2", false, message);
  await api.openThread("t2", false, message);
  await api.openThread("t2", false, { ...message, threadId: "t1" });
  await api.openThread("t2", false, { ...message, textOmitted: true });
  await api.openThread("t2");
  assert.equal(routes.length, 2);
  assert.notEqual(routes[0].state.assistantCitationActivation, routes[1].state.assistantCitationActivation);
  assert.equal(routes[0].resetScroll, false);
  assert.match(routes[0].hash, /^assistant-citation=/);
  const link = new URL(Buffer.from(routes[0].hash.split("=")[1], "base64url").toString());
  assert.equal(link.protocol, "t3-citation:");
  assert.equal(link.host, "v1");
  assert.equal(link.pathname, "/local/t2/m%2F3");
  assert.equal(link.searchParams.get("text"), "已完成測試");
  assert.equal(link.searchParams.get("start"), "2");
  assert.equal(link.searchParams.get("end"), "7");
});

test("only sidebar consumers resolve status, and only for saved chats", async t => {
  const { api, agent, row, promote } = await chatPair(t, false);
  const signal = { kind: "approval" };
  const select = shell => {
    assert.equal(shell, row);
    return signal;
  };
  assert.equal(api.threads(agent, select).find(r => r.id === row.id).signal, null);
  promote();
  row.pendingSubagentRequest = "approval";
  const saved = api.threads(agent, select).find(r => r.id === row.id);
  assert.equal(saved.signal, signal);
  assert.equal(saved.running, false);
  assert.equal(api.current().thread.signal, null);
});

test("chat menus match T3 actions, language and the delete confirmation setting", () => {
  const draft = chatMenuItems({ draftId: "d1", canDelete: true }, true);
  const saved = chatMenuItems({ canDelete: true, canArchive: true }, true);
  assert.deepEqual(draft.map((i) => i.label), ["Make main", "Delete…"]);
  assert.deepEqual(saved.map((i) => i.label), ["Make main", "Archive", "Delete…"]);
  assert.deepEqual(saved.map((i) => translate(i.label, "zh")), ["设为主对话", "归档", "删除…"]);
  const shortcuts = [{ id: "pin" }, { id: "unread" }];
  assert.deepEqual(chatMenuItems({}, true, true, shortcuts).map(i => i.id), ["pin", "unread", "close", "archive"]);
  assert.deepEqual(chatMenuItems({}, true, false, shortcuts).map(i => i.id),
    ["pin", "unread", "main", "archive", "delete"]);
  assert.deepEqual(chatMenuItems({ canClose: false, canArchive: false }, true, true)
    .filter(i => i.disabled).map(i => i.id), ["close", "archive"]);
  assert.deepEqual(chatMenuItems({ draftId: "d1", canClose: true }, true, true)
    .map(i => translate(i.label, "zh")), ["关闭主对话"]);
  assert.equal(draft.at(-1).destructive, true);
  assert.equal(saved.at(-1).destructive, true);
  const locked = chatMenuItems({ canArchive: false, canDelete: false }, false);
  assert.equal(locked.at(-1).label, "Delete");
  assert.deepEqual(locked.filter((i) => i.disabled).map((i) => i.id), ["archive", "delete"]);
});

test("collapsing a group never sends its chats to the ordinary list, even for legacy hidden chats", () => {
  const rows = [
    { id: "t1" },
    { id: "t2", draftId: "d2" },
    { id: "t3", running: true },
    { id: "t4", pending: true },
  ];
  for (const fold of [false, true]) {
    const keys = groupedChatKeys([[{ fold, hidden: ["t1"], environmentId: "local" }, rows]]);
    assert.deepEqual([...keys], ["local:t1", "draft:d2"]);
  }
});

test("double clicks do not dispatch two actions while a confirmation is open", async (t) => {
  const { api, agent, thread, state } = await chatPair(t);
  const pending = Promise.withResolvers();
  state.onConfirm = () => pending.promise;
  const first = api.closeChat(agent, thread, "delete");
  await api.closeChat(agent, thread, "archive");
  assert.throws(() => api.makeMain(agent, thread.id), /unavailable/);
  assert.equal(state.actions.length, 0);
  pending.resolve(true);
  await first;
  assert.deepEqual(state.actions.map((a) => a[0]), ["delete"]);
});

test("archive keeps membership across unloaded shells, reload, unarchive and main replacement", async (t) => {
  const { api, agent, thread, row, state, connect } = await chatPair(t);
  await api.closeChat(agent, thread, "archive");
  assert.deepEqual(state.actions, [["archive", { environmentId: "local", threadId: "t2" }]]);
  assert.equal(api.activeId(), "t1");
  assert.deepEqual(api.current().threads.map((r) => r.id), ["t1"]);
  state.rows.length = 0;
  const fresh = connect();
  assert.deepEqual(fresh.agents()[0].chats, ["t1", "t2"]);
  assert.equal(fresh.current().threads.length, 1);
  await fresh.newChat(agent.id);
  fresh.makeMain(agent, "t3");
  row.archivedAt = null;
  state.rows.push(row);
  assert.deepEqual(fresh.current().threads.map((r) => r.id), ["t3", "t1", "t2"]);
  await fresh.openThread("t2");
  assert.equal(fresh.current().agent.id, agent.id);
  assert.equal(fresh.current().agent.main, "t3");
  assert.equal(fresh.current().thread.draftId, null);
  assert.equal(state.opened.length, 3);
});

test("closing the main draft preserves its composer, tasks and identity across reopen", async t => {
  const { api, agent, state, connect } = await chatPair(t, false);
  await api.openThread("t1");
  await api.reference("Keep this draft");
  const before = api.current();
  const record = { threadId: "t1", reply: "Keep this report" };
  const tasks = taskKey(agent.id, agent.environmentId);
  api.store(tasks, [record]);
  await api.closeChat(agent, before.thread, "close");
  const fresh = connect();
  assert.equal(fresh.activeId(), "t3");
  assert.equal(fresh.current().agent.main, "t3");
  assert.deepEqual(fresh.current().agent.chats, ["t1", "t2", "t3"]);
  assert.deepEqual(fresh.current().agent.closedChats, ["t1"]);
  assert.equal(state.opened[2].options.replace, true);
  assert.equal(state.models.d3.prompt, undefined);
  assert.deepEqual(state.actions, []);
  await fresh.openThread("t1");
  assert.equal(fresh.current().agent.main, "t3");
  assert.equal(fresh.current().thread.title, "Keep this draft");
  assert.deepEqual(fresh.current().agent.closedChats, []);
  assert.deepEqual(fresh.store(tasks), [record]);
  fresh.makeMain(fresh.current().agent, "t1");
  await fresh.openAgent(agent.id);
  assert.equal(fresh.activeId(), "t1");
});

test("archiving main rechecks confirmation, creates a fresh main and leaves history recoverable", async t => {
  const { api, state, agent, row, ui, connect } = await chatPair(t);
  api.makeMain(agent, row.id);
  const ctx = api.current();
  const tasks = taskKey(agent.id, agent.environmentId);
  const original = [{ id: "task", threadId: row.id, reply: "Keep this report" }];
  api.store(tasks, original);
  ui.confirmArchive = true;
  state.onConfirm = () => false;
  await api.closeChat(ctx.agent, ctx.thread, "archive");
  assert.equal(api.activeId(), "t2");
  assert.equal(state.opened.length, 2);
  state.onConfirm = () => { state.readOnly = true; return true; };
  await assert.rejects(api.closeChat(ctx.agent, ctx.thread, "archive"), /unavailable/);
  assert.deepEqual(state.actions, []);
  state.readOnly = false;
  state.onConfirm = () => true;
  await api.closeChat(ctx.agent, ctx.thread, "archive");
  assert.deepEqual(state.actions, [["archive", { environmentId: "local", threadId: "t2" }]]);
  assert.equal(api.activeId(), "t3");
  assert.equal(api.current().agent.main, "t3");
  assert.deepEqual(api.current().threads.map(r => r.id), ["t3", "t1"]);
  row.archivedAt = null;
  const fresh = connect();
  await fresh.openThread("t2");
  assert.equal(fresh.current().agent.id, agent.id);
  assert.equal(fresh.current().agent.main, "t3");
  assert.equal(fresh.current().thread.title, "Release");
  assert.deepEqual(fresh.store(tasks), original);
  const routes = [];
  ui.router.navigate = async route => routes.push(route);
  await fresh.openArchive();
  assert.deepEqual(routes, [{ to: "/settings/archived" }]);
});

test("closing a background main never changes focus or adopts an unrelated topic", async t => {
  const { api, agent, thread, state } = await chatPair(t);
  const main = api.current().threads[0];
  await api.closeChat(agent, main, "close");
  assert.equal(api.activeId(), thread.id);
  assert.equal(api.current().agent.main, null);
  assert.equal(state.opened.length, 2);
  await api.openAgent(agent.id);
  assert.equal(api.activeId(), "t3");
  assert.equal(api.current().agent.main, "t3");
  state.drafts.d3.promotedTo = "t3";
  await assert.rejects(api.openAgent(agent.id), /changed/);
  assert.equal(state.opened.length, 3);
  delete state.drafts.d3;
  await api.openAgent(agent.id);
  assert.equal(api.current().agent.main, "t4");
});

test("busy or read-only Homes cannot lose their main or dispatch any side effects", async t => {
  const { api, agent, row, state } = await chatPair(t);
  api.makeMain(agent, row.id);
  const ctx = api.current();
  for (const patch of [{ runtime: { status: "running" } }, { latestRun: { status: "running" } },
    { hasPendingApprovals: true }, { hasPendingUserInput: true }, { pendingSubagentRequest: "approval" }]) {
    Object.assign(row, patch);
    await assert.rejects(api.closeChat(ctx.agent, ctx.thread, "close"), /unavailable/);
    await assert.rejects(api.closeChat(ctx.agent, ctx.thread, "archive"), /unavailable/);
    delete row[Object.keys(patch)[0]];
  }
  state.readOnly = true;
  await assert.rejects(api.newChat(agent.id), /unavailable/);
  await assert.rejects(api.closeChat(ctx.agent, ctx.thread, "close"), /unavailable/);
  assert.throws(() => api.makeMain(agent, "t1"), /unavailable/);
  await api.openThread("t1");
  await api.openAgent(agent.id);
  assert.equal(api.activeId(), "t2");
  assert.equal(state.opened.length, 2);
  assert.deepEqual(state.actions, []);
});

test("a failed archive or failed draft creation keeps the old main and its route", async t => {
  const { api, state, agent, row, ui } = await chatPair(t);
  api.makeMain(agent, row.id);
  const ctx = api.current(), start = ui.start;
  ui.start = async () => null;
  await assert.rejects(api.closeChat(ctx.agent, ctx.thread, "archive"), /new draft/);
  assert.equal(api.activeId(), row.id);
  assert.deepEqual(state.actions, []);
  ui.start = start;
  state.failure = new Error("server offline");
  await assert.rejects(api.closeChat(ctx.agent, ctx.thread, "archive"), /server offline/);
  assert.equal(api.activeId(), row.id);
  assert.equal(api.current().agent.main, row.id);
  assert.ok(api.current().agent.chats.includes(row.id));
  assert.equal(api.current().agent.closedChats, undefined);
});

test("Delete discards only the selected unsent draft and native Undo restores that draft", async (t) => {
  const { api, agent, thread, state } = await chatPair(t, false);
  await api.reference("Pending changes");
  const draft = state.drafts.d2;
  assert.equal(thread.canArchive, false);
  await assert.rejects(api.closeChat(agent, thread, "archive"), /unavailable/);
  await api.closeChat(agent, thread, "delete");
  assert.deepEqual(state.actions, [["discard", "d2"]]);
  assert.match(state.confirms[0][0], /Delete draft/);
  assert.equal(api.activeId(), "t1");
  assert.equal(api.current().threads.length, 1);
  state.drafts.d2 = draft;
  await api.openThread("t2");
  assert.equal(api.current().agent.id, agent.id);
  assert.equal(api.current().thread.title, "Pending changes");
});

test("closing a background chat preserves focus, honors T3 confirmation and removes only confirmed deletes", async (t) => {
  const { api, agent, thread, state, ui } = await chatPair(t);
  await api.openThread("t1");
  ui.confirmArchive = true;
  state.onConfirm = () => false;
  await api.closeChat(agent, thread, "archive");
  await api.closeChat(agent, thread, "delete");
  assert.match(state.confirms[0][0], /Archive/);
  assert.match(state.confirms[1][0], /permanently/);
  assert.equal(state.confirms[1][1].variant, "destructive");
  assert.equal(api.activeId(), "t1");
  assert.equal(state.actions.length, 0);
  ui.confirmDelete = false;
  await api.closeChat(agent, thread, "delete");
  assert.deepEqual(state.actions, [["delete", { environmentId: "local", threadId: "t2" }]]);
  assert.equal(state.confirms.length, 2);
  assert.deepEqual(api.current().agent.chats, ["t1"]);
  assert.equal(api.activeId(), "t1");
});

test("the current main and any chat that changed identity during confirmation are protected", async (t) => {
  const { api, agent, thread, state, promote, ui } = await chatPair(t, false);
  await assert.rejects(api.closeChat(agent, api.current().threads[0], "delete"), /changed/);
  state.onConfirm = () => {
    promote();
    return true;
  };
  await assert.rejects(api.closeChat(agent, thread, "delete"), /changed/);
  const sent = api.current().thread;
  state.onConfirm = () => {
    api.patch(agent.id, { main: sent.id });
    return true;
  };
  await assert.rejects(api.closeChat(agent, sent, "delete"), /changed/);
  ui.environmentId = "elsewhere";
  await assert.rejects(api.closeChat(agent, sent, "delete"), /Environment/);
  assert.deepEqual(state.actions, []);
});

test("delivery in progress, runtime archive restrictions and permissions are checked live", async (t) => {
  const { api, agent, thread, state, composer, row, promote } = await chatPair(t, false);
  composer.sendingDraftsByThreadKey.d2 = {};
  await assert.rejects(api.closeChat(agent, thread, "delete"), /unavailable/);
  promote();
  const sent = api.current().thread;
  row.runtime = { status: "running" };
  assert.equal(api.current().thread.canArchive, false);
  await assert.rejects(api.closeChat(agent, sent, "archive"), /unavailable/);
  row.runtime = null;
  state.readOnly = true;
  await assert.rejects(api.closeChat(agent, sent, "delete"), /unavailable/);
  await assert.rejects(api.closeChat(agent, sent, "archive"), /unavailable/);
  row.projectId = "foreign";
  state.readOnly = false;
  await assert.rejects(api.closeChat(agent, sent, "delete"), /no longer/);
  assert.deepEqual(state.actions, []);
  assert.deepEqual(state.confirms, []);
});

test("native errors preserve membership and return to the original chat", async (t) => {
  const { api, agent, thread, state } = await chatPair(t);
  state.failure = new Error("server offline");
  for (const op of ["archive", "delete"]) {
    await assert.rejects(api.closeChat(agent, thread, op), /server offline/);
    assert.equal(api.activeId(), thread.id);
    assert.deepEqual(api.current().agent.chats, agent.chats);
  }
});

test("started threads use their own provider, not a stale draft, and worktrees cannot open the wrong file", async (t) => {
  const { api, state, ui, register } = fixture(t);
  await register();
  const row = {
    id: "t1",
    projectId: "p",
    environmentId: "local",
    modelSelection: { instanceId: "work" },
    itemCount: 3,
    worktreePath: "C:\\branch",
  };
  state.rows.push(row);
  state.models.t1 = { activeProvider: "claudeAgent" };
  ui.target = { kind: "server", threadRef: { environmentId: "local", threadId: "t1" } };
  assert.equal(api.current().thread.provider, "codex");
  assert.equal(api.messages("t1")[0].text, "OK");
  assert.deepEqual(api.messages("foreign"), []);
  await assert.rejects(api.edit(api.current().agent), /main folder/);
  row.worktreePath = null;
  await api.edit(api.current().agent);
  assert.equal(state.filesOpened[0][1], "AGENTS.md");
  state.models.t1.modelSelectionExplicit = true;
  assert.equal(api.current().thread.provider, "claude");
  row.hasPendingUserInput = true;
  await assert.rejects(api.reference("@test"), /normal composer/);
  row.lineage = { parentThreadId: "foreign" };
  assert.equal(api.current(), null);
  row.lineage = null;
  row.projectId = "moved";
  assert.equal(api.current(), null);
});

test("memory discovery ignores other instances and never guesses a redacted or managed home", async (t) => {
  const { api, state, catalog, register } = fixture(t);
  await register();
  catalog.settings.providerInstances = { claudeAgent: { config: { homePath: "C:\\Claude Work" } } };
  await api.memories();
  assert.equal(state.readOptions.home, "C:/Claude Work");
  assert.equal(memoryHome("codex", { config: { setupMode: "managed" } }), null);
  assert.equal(memoryHome("codex", { config: { setupMode: "managed" } }, "C:/managed"), "C:/managed");
  assert.equal(
    memoryHome("codex", { environment: [{ name: "CODEX_HOME", value: "", valueRedacted: true }] }),
    null
  );
  assert.equal(memoryHome("other", {}), null);
  assert.equal(memoryHome("claude", {}), "~/.claude");
  assert.equal(memoryHome("codex", { config: { homePath: "/tmp/../account" } }), null);
});

test("browsing the other native memory uses its instance, account and folder without changing chat", async (t) => {
  const { api, state, catalog, register, composer } = fixture(t);
  await register();
  catalog.settings.providerInstances = {
    work: { config: { homePath: "C:\\demo\\Codex Work" } },
    claudeAgent: { config: { homePath: "D:\\Claude Work" } },
  };
  const chat = api.current(), sticky = composer.stickyActiveProvider;
  const alt = api.alternateMemory(chat);
  assert.equal(alt.thread.provider, "codex");
  assert.equal(alt.thread.instanceId, "work");
  assert.notEqual(alt.memoryAccount, chat.memoryAccount);
  await api.memories(undefined, alt);
  assert.equal(state.readOptions.home, "~/Codex Work");
  assert.equal(state.readOptions.provider, "codex");
  assert.equal(api.alternateMemory(alt).memoryBase, "D:/Claude Work");
  assert.equal(chat.thread.provider, "claude");
  assert.deepEqual(api.current().thread, chat.thread);
  assert.equal(composer.stickyActiveProvider, sticky);
  await api.memories();
  assert.equal(state.readOptions.home, "D:/Claude Work");
  catalog.settings.providerInstances.work.config = { setupMode: "managed" };
  state.readOptions = null;
  const rows = await api.memories(undefined, api.alternateMemory(chat));
  assert.ok(rows[0].error);
  assert.equal(state.readOptions, null);
});

test("the alternate provider must be enabled and unambiguous", async (t) => {
  const { api, register } = fixture(t);
  await register();
  const chat = api.current();
  const saved = providers.slice();
  t.after(() => providers.splice(0, providers.length, ...saved));
  providers[0] = { ...providers[0], enabled: false };
  assert.equal(api.alternateMemory(chat), null);
  providers[0] = saved[0];
  providers.push({ ...providers[0], instanceId: "other" });
  assert.equal(api.alternateMemory(chat), null);
  providers.push({ ...providers[0], instanceId: "codex" });
  assert.equal(api.alternateMemory(chat).thread.instanceId, "codex");
});

test("switching profiles or memory directories on the same provider changes the read scope", async (t) => {
  const { api, catalog, register } = fixture(t);
  await register();
  const account = () => api.current().memoryAccount;
  const initial = account();
  catalog.settings.providerInstances = { claudeAgent: { config: { homePath: "D:/Other" } } };
  assert.notEqual(account(), initial);
  const instance = providers.find((p) => p.instanceId === "claudeAgent");
  const saved = instance.auth;
  t.after(() => { instance.auth = saved; });
  instance.auth = { profileId: "one", email: "work@example.invalid" };
  const first = account();
  instance.auth = { profileId: "two", email: "work@example.invalid" };
  assert.notEqual(account(), first);
});

test("new chats use only enabled providers and models in their catalog", () => {
  const sticky = {
    stickyActiveProvider: "work",
    stickyModelSelectionByProvider: { work: { instanceId: "work", model: "stale" } },
  };
  assert.equal(selectedModel("codex", providers, sticky, {}).model, "gpt-work");
  assert.equal(selectedModel("default", providers, sticky, {}), null);
  assert.equal(selectedModel("claude", [], sticky, {}), null);
});

test("action bindings reject ambiguous handlers, mismatched stores and swapped operations", () => {
  const sample = [
    "reorderActiveThread:x,markThreadUnread:y,archiveThread:arc,deleteThread:del}=actions()",
    "let a=api(),d=store.getState().getDraftSession(k);if(!d||d.promotedTo)return;",
    "case`discard`:{let t=store.getState().getDraftSession(k);t&&!t.promotedTo&&discard(k);return}",
    "canOperate:access(t.environmentId,scope),canTriage:ok(),isRunning:!idle(t.runtime),hasCompletedRun:r(t.latestRun,t.source)",
    "case`pin`:pin(t);return;case`unpin`:unpin(t);return;case`turn-into-project`:",
    "case`archive`:{if(ask){let e=await a.dialogs.confirm(title)}let x=await arc(t,{onArchived:f});}",
    "case`delete`:{if(warn){let e=await a.dialogs.confirm(title)}let x=await del(t);}",
  ].join(";");
  const actions = sidebarActions(sample, "store");
  assert.deepEqual(actions.deps, {
    readLocalApi: "api",
    discardDraft: "discard",
    canOperate: "env=>access(env,scope)",
    canArchive: "idle",
    canMarkUnread: "r",
  });
  assert.equal(actions.bindings, "pin:pin,unpin:unpin,unread:y,archiveThread:arc,deleteThread:del,confirmArchive:ask,confirmDelete:warn");
  assert.throws(() => sidebarActions(sample + sample, "store"), /thread actions/);
  assert.throws(() => sidebarActions(sample, "different"), /store mismatch/);
  assert.throws(() => sidebarActions(sample.replace("await arc", "await del"), "store"), /action mismatch/);
  assert.throws(() => sidebarActions(sample.replace("!t.promotedTo", "t.ready"), "store"), /draft actions/);
});

test("draft patch preserves normal keys and refuses incompatible or ambiguous bundles", () => {
  const sample =
    "let a=0,d=x?foo(a,b):bar(a),y=z?.branch!==void 0,w=z?.worktreePath!==void 0,o=z?.envMode!==void 0";
  assert.match(patchDraft(sample), /z\?\.myT3AgentKey\?\?\(x\?foo\(a,b\):bar\(a\)\)/);
  assert.throws(() => patchDraft(sample + sample), /new draft key/);
  assert.throws(() => patchMain("missing anchors", ""), /file query/);
  assert.throws(() => patchMain("myT3Agents", ""), /Already patched/);
});
