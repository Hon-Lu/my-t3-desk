"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { install } = require("../src/agents/app.cjs");
const { createNavigation } = require("./agents-navigation.cjs");
const { createData } = require("../src/agents/data.cjs");
const { memoryFolders } = require("../src/agents/memory.cjs");
const locale = require("../src/agents/locale.cjs");

const flush = () => new Promise(resolve => setImmediate(resolve));

// Run the installed renderer with in-memory native stores. Events travel
// through the production sidebar handlers, context menu and T3 routes.
class Element extends EventTarget {
  children = [];
  dataset = {};
  className = "";
  scrollTop = 0;
  classList = { add: (...keys) => { this.className += " " + keys.join(" "); } };
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this[key] = value; }
  getAttribute(key) { return this[key]; }
  closest() { return null; }
  contains() { return false; }
  getBoundingClientRect() { return { left: 8, bottom: 64 }; }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(child.className.split(" ").includes(selector.slice(1)) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
}

async function workspace(t, count = 1) {
  const data = new Map();
  const document = Object.assign(new EventTarget(), {
    documentElement: { lang: "en" }, body: {}, createElement: () => new Element(),
    createElementNS: () => new Element(), querySelectorAll: () => [],
    querySelector: () => null,
  });
  const globals = {
    document, window: new EventTarget(),
    localStorage: { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) },
    MutationObserver: class { observe() {} },
    requestAnimationFrame: fn => { queueMicrotask(fn); return 1; },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  t.mock.method(globalThis, "setInterval", () => 0);
  const env = "local";
  const homes = ["Personal", "Work"].slice(0, count).map((name, i) => ({
    name, id: "home-" + i, projectId: "project-" + i, path: "C:/" + name, provider: "default",
    main: "main-" + i, chats: ["main-" + i], avatar: i,
  }));
  data.set("my-t3:agents:v1:index:local", JSON.stringify(homes));
  const projects = homes.map(a => ({
    id: a.projectId, environmentId: env, title: a.name, workspaceRoot: a.path, trackedFolders: [],
  }));
  const rows = homes.map(a => ({
    id: a.main, environmentId: env, projectId: a.projectId, title: a.name + " chat", itemCount: 1,
  }));
  rows.push({ id: "source", projectId: "repo", environmentId: env, title: "Ordinary T3 thread" });
  const sessions = { ordinary: { threadId: "unrelated", environmentId: env, projectId: "repo" } };
  const ordinary = Object.freeze({ prompt: "Draft only for my project", files: ["a.txt"], threadContexts: ["source"] });
  const draftState = {
    draftThreadsByThreadKey: sessions, getDraftSession: key => sessions[key],
    getDraftIdByRef: ref => Object.keys(sessions).find(key =>
      sessions[key].threadId === ref.threadId && sessions[key].environmentId === ref.environmentId),
    getComposerDraft: key => key === "ordinary" ? ordinary : {},
    setPrompt() { assert.fail("navigation must not edit the composer"); },
  };
  const routes = [], starts = [], events = [], notices = [];
  const state = { homes, rows, projects, sessions, events, starts, routes, document, data, notices, ordinary, draftState };
  const ui = state.ui = {
    environmentId: env, target: { kind: "draft", draftId: "ordinary" }, mobile() {},
    start: async (ref, options) => {
      starts.push({ ref, options });
      const draftId = "draft-" + starts.length, threadId = "topic-" + starts.length;
      sessions[draftId] = { ...ref, threadId };
      ui.target = { kind: "draft", draftId };
      return { draftId, threadId };
    },
    router: { navigate: async route => {
      routes.push(route);
      if (route.params) ui.target = route.params.draftId
        ? { kind: "draft", draftId: route.params.draftId }
        : { kind: "server", threadRef: route.params };
    } },
  };
  const atoms = { projects, shells: rows, providers: new Map(), configs: new Map() };
  state.offscreen = [];
  state.hidden = atoms.hidden = new Set();
  atoms.family = { _tag: "Success" };
  const native = {
    families: {
      familyAtom: () => "family",
      readWithFamily: async (_, environmentId, threadId, read) => {
        const visible = state.offscreen.filter(r => r.environmentId === environmentId && r.id === threadId);
        atoms.shells = rows.concat(visible);
        atoms.family.waiting = state.waiting;
        try { return read(); } finally { atoms.shells = rows; }
      },
    },
    registry: { get: key => atoms[key], subscribe(key, fn) { if (key === "projects") state.refresh = fn; } },
    projectAtoms: { projectsAtom: "projects" }, shells: { threadShellsAtom: "shells", hiddenThreadKeysAtom: "hidden" },
    present: { providersByEnvironmentAtom: "providers", serverConfigsAtom: "configs" },
    sidebar: { visits: { subscribe() {} } }, drafts: { subscribe() {}, getState: () => draftState },
    pins: { keys: new Set() }, defaults: {}, navigation: createNavigation(),
    toastManager: { add: message => notices.push(message) },
    canOperate: () => !state.locked, canArchive: () => true,
    readLocalApi: () => ({
      dialogs: { confirm: async () => true },
      contextMenu: { show: async (menu, anchor, source) => {
        state.popup = { menu, anchor, source };
        assert.ok(menu.every(item => !("run" in item) && !("literal" in item)));
        return state.choose?.(menu);
      } },
    }),
  };
  const renderer = install(native, {
    ...locale, createData, memoryFolders, chatSignal: () => null, chatShortcuts: () => [], signalSummary: () => null,
    createProjectSkills: () => ({ available: () => false, remove: a => events.push("skills " + a.id) }),
    createBridge: () => ({
      observe() {}, disable: a => events.push("bridge " + a.id),
      syncFolders: a => events.push(["sync", a.excludedFolders]),
    }),
    createPanels() {}, createTaskActivity() {}, createTaskTrial() {}, createTaskReplies() {},
    createSurfaces: () => ({ get() {}, sync() {}, show: (...args) => events.push(args) }),
    createSetup: () => ({ avatar: () => "", open: a => events.push(a?.id ?? "create"), refresh() {} }),
    createHome: api => {
      state.api = api;
      return {
        sync(ctx, groups, rail) { Object.assign(state, { ctx, groups, rail }); },
        open: a => events.push("open " + a.id),
        disable: async a => {
          assert.ok(api.agents().some(saved => saved.id === a.id));
          events.push("disable " + a.id);
        },
      };
    },
  });
  state.key = async shiftKey => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "h", ctrlKey: true, altKey: true, shiftKey });
    document.dispatchEvent(event);
    await flush();
    return event.defaultPrevented;
  };
  state.click = async (selector, choice, i = 0) => {
    const button = state.rail.querySelectorAll(selector)[i];
    assert.ok(button && !button.disabled, selector);
    state.choose = () => choice;
    button.dispatchEvent(new Event("click"));
    await flush();
  };
  renderer.connect(ui);
  await flush();
  assert.ok(state.rail);
  return state;
}

test("Home shortcuts and back preserve the exact ordinary draft and open isolated new topics", async t => {
  const s = await workspace(t);
  assert.equal(s.rail.getAttribute("aria-label"), "Home Agent");
  assert.equal(s.rail.querySelector(".mta-home")["aria-keyshortcuts"], "Control+Alt+H");
  assert.equal(s.rail.querySelector(".mta-topic")["aria-keyshortcuts"], "Control+Alt+Shift+H");
  assert.equal(await s.key(false), true);
  assert.equal(s.ctx.agent.id, "home-0");
  assert.equal(s.ctx.thread.id, "main-0");
  assert.deepEqual(s.routes, [{ to: "/$environmentId/$threadId", params: { environmentId: "local", threadId: "main-0" },
    resetScroll: false, replace: false }]);
  await s.click(".mta-back");
  assert.equal(s.api.current(), null);
  assert.deepEqual(s.routes.at(-1), { to: "/draft/$draftId", params: { draftId: "ordinary" },
    resetScroll: false, replace: false });
  assert.equal(await s.key(true), true);
  await s.click(".mta-topic");
  assert.equal(s.starts.length, 2);
  assert.notEqual(s.starts[0].options.myT3AgentKey, s.starts[1].options.myT3AgentKey);
  for (const { ref, options } of s.starts) {
    assert.deepEqual(ref, { environmentId: "local", projectId: "project-0" });
    assert.deepEqual(Object.keys(options).sort(), ["envMode", "myT3AgentKey", "worktreePath"]);
    assert.equal(options.worktreePath, null);
    assert.equal(options.envMode, "local");
  }
  assert.equal(s.ctx.agent.main, "main-0");
  assert.equal(s.ctx.thread.id, "topic-2");
  await s.click(".mta-back");
  assert.equal(s.ui.target.draftId, "ordinary");
  assert.equal(s.draftState.getComposerDraft("ordinary"), s.ordinary);
  assert.deepEqual(s.notices, []);
});

test("multiple Homes require a choice from a project, then target only the selected Home", async t => {
  const s = await workspace(t, 2);
  await s.key(false);
  assert.deepEqual(s.popup.menu.map(item => item.label), ["Personal", "Work"]);
  assert.equal(s.popup.source, "keyboard");
  assert.deepEqual(s.routes, []);
  s.choose = () => "home-1";
  await s.key(true);
  assert.equal(s.ctx.agent.id, "home-1");
  assert.equal(s.starts[0].ref.projectId, "project-1");
  assert.deepEqual(s.api.agents()[0].chats, ["main-0"]);
  await s.key(false);
  assert.equal(s.ctx.thread.id, "main-1");
  await s.click(".mta-agent");
  assert.equal(s.ctx.thread.id, "main-0");
  await s.click(".mta-back");
  assert.equal(s.ui.target.draftId, "ordinary");
  await s.click(".mta-toggle");
  assert.equal(s.rail.querySelector(".mta-agent"), undefined);
  await s.click(".mta-home", "home-1");
  assert.equal(s.ctx.thread.id, "main-1");
  assert.deepEqual(s.notices, []);
});

test("notifications route to the correct Tasks pin without creating an activity menu or replacing a topic", async t => {
  const s = await workspace(t, 2);
  await s.click(".mta-home-options");
  assert.ok(!s.popup.menu.some(item => item.id === "activity" || item.label === "Tasks"));
  const owner = s.api.agents()[1], target = { tab: "jobs", id: "job" };
  await s.api.openTasks(owner, target);
  await flush();
  assert.equal(s.ctx.agent.id, owner.id);
  assert.deepEqual(s.events.at(-1), ["tasks", null, "local:main-1", target]);
  await s.key(true);
  await s.api.openTasks(owner, target);
  assert.deepEqual(s.events.at(-1), ["tasks", null, "local:topic-1", target]);
  assert.equal(s.starts.length, 1);
  await assert.rejects(s.api.openTasks({ ...owner, projectId: "reused" }, target), /removed/);
  await assert.rejects(s.api.openTasks({ ...owner, environmentId: "other" }, target), /removed/);
  await s.click(".mta-back");
  assert.equal(s.ui.target.draftId, "ordinary");
  assert.equal(s.draftState.getComposerDraft("ordinary"), s.ordinary);
});

test("removal uses the original agent ID and disables Home before removal", async t => {
  const s = await workspace(t);
  await s.click(".mta-home-options", "remove");
  assert.deepEqual(s.events, ["disable home-0", "skills home-0", "bridge home-0"]);
  assert.deepEqual(s.api.agents(), []);
  assert.equal(s.ui.target.draftId, "ordinary");
  await s.click(".mta-home");
  assert.deepEqual(s.events.at(-1), "create");
});

test("closing and reopening main uses native menus while all chats stay available to Home activity", async t => {
  const s = await workspace(t);
  await s.click(".mta-home");
  await s.click(".mta-chat-options", "close");
  assert.deepEqual(s.popup.menu.map(item => item.id), ["close", "archive"]);
  assert.equal(s.ctx.agent.main, "topic-1");
  assert.deepEqual(s.groups[0][1].map(row => row.id), ["topic-1", "main-0"]);
  assert.equal(s.rail.querySelectorAll(".mta-chat").length, 1);
  await s.click(".mta-history", "main-0");
  assert.equal(s.ctx.thread.id, "main-0");
  assert.equal(s.ctx.agent.main, "topic-1");
  assert.equal(s.rail.querySelectorAll(".mta-chat").length, 2);
  await s.click(".mta-chat-options", "main", 1);
  assert.equal(s.ctx.agent.main, "main-0");
  assert.deepEqual(s.notices, []);
});

test("ordinary source links use only live scoped routes and do not relax composer or membership checks", async t => {
  const s = await workspace(t);
  const { api } = s;
  await s.key(false);
  const before = s.data.get("my-t3:agents:v1:index:local");
  await assert.rejects(api.openThread("source"), /available/);
  await assert.rejects(api.reference("private", "source"), /available/);
  await api.openSource("source");
  assert.equal(api.current(), null);
  assert.equal(s.routes.at(-1).params.threadId, "source");
  assert.equal(s.routes.at(-1).resetScroll, false);
  assert.deepEqual(api.messages("source"), []);
  assert.equal(s.data.get("my-t3:agents:v1:index:local"), before);
  s.rows.push({ id: "source", projectId: "repo", environmentId: "remote", title: "Other" });
  s.rows[1].archivedAt = "now";
  await assert.rejects(api.openSource("source"), /available/);
  await assert.rejects(api.openSource("missing"), /available/);
  assert.equal(s.routes.length, 2);
  await api.openSource("source", "remote");
  await s.key(false);
  await s.click(".mta-back");
  assert.deepEqual(s.ui.target.threadRef, { threadId: "source", environmentId: "remote" });
});

test("unlisted T3 threads return through a settled scoped lookup without replacing a main on timeout", async t => {
  const s = await workspace(t);
  const { api } = s;
  s.offscreen.push(...s.rows.splice(0));
  s.waiting = true;
  await assert.rejects(api.openAgent("home-0"), /available/);
  await assert.rejects(api.openSource("source"), /available/);
  assert.equal(s.starts.length, 0);
  assert.equal(s.routes.length, 0);
  s.waiting = false;
  await api.openAgent("home-0");
  assert.equal(s.routes.at(-1).params.threadId, "main-0");
  assert.equal(api.agents()[0].main, "main-0");
  assert.equal(s.starts.length, 0);
  s.hidden.add("local\0source");
  await assert.rejects(api.openSource("source"), /available/);
  s.hidden.clear();
  await api.openSource("source");
  assert.deepEqual(s.routes.at(-1).params, { environmentId: "local", threadId: "source" });
  assert.equal(s.routes.at(-1).resetScroll, false);
  s.offscreen[0].projectId = "repo";
  await assert.rejects(api.openAgent("home-0"), /available/);
  assert.equal(s.starts.length, 0);
  assert.deepEqual(api.agents()[0].chats, ["main-0"]);
});

test("new T3 discoveries update live grant exclusions and leave legacy Homes untouched", async t => {
  const s = await workspace(t, 2);
  s.api.patch("home-0", { includedFolders: [] });
  await flush();
  for (const p of s.projects)
    p.trackedFolders.push({ name: "New", path: p.workspaceRoot + "/New", discovered: true });
  s.refresh();
  await flush();
  assert.deepEqual(s.events, [["sync", ["c:/personal/new"]]]);
  assert.deepEqual(s.api.agents()[0].folders, []);
  assert.equal(s.api.agents()[1].folders[0].name, "New");
  s.refresh();
  await flush();
  assert.equal(s.events.length, 1);
});

test("key handling respects native dialogs and permissions, with setup for a first Home", async t => {
  const s = await workspace(t, 0);
  s.document.querySelector = selector => selector.includes("aria-modal") ? {} : null;
  assert.equal(await s.key(), false);
  assert.deepEqual(s.events, []);
  s.document.querySelector = () => null;
  await s.key(false);
  assert.deepEqual(s.events, ["create"]);
  s.locked = true;
  assert.equal(await s.key(true), false);
  assert.deepEqual(s.starts, []);
});
