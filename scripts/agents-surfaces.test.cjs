"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createPinPolicy, patchStore, patchTabs } = require("./agents-surfaces.cjs");
const { createSurfaceState, createSurfaces, pinLayout, observePinLayout } = require("../src/agents/surfaces.cjs");

const file = { id: "files", kind: "files" };
const opened = { isOpen: true, surfaces: [file], activeSurfaceId: "files" };
const closed = { isOpen: false, surfaces: [], activeSurfaceId: null };

test("closing the last native surface leaves an Agent dock open, never forces a hidden dock open", () => {
  const p = createPinPolicy();
  p.keys.add("one:chat");
  const maximized = { ...closed, maximized: true };
  assert.deepEqual(p.keepOpen("one:chat", opened, maximized), { ...maximized, isOpen: true });
  assert.equal(p.keepOpen("two:chat", opened, closed), closed);
  assert.equal(p.keepOpen("one:chat", { ...opened, isOpen: false }, closed), closed);
  assert.equal(p.keepOpen("one:chat", { ...closed, isOpen: true }, closed), closed);
  const collapse = { ...opened, isOpen: false };
  assert.equal(p.keepOpen("one:chat", opened, collapse), collapse);
});

test("background tab reconciliation preserves the pin without suppressing real changes", () => {
  const p = createPinPolicy();
  p.keys.add("one:chat");
  const pinned = { ...opened, activeSurfaceId: null };
  const fallback = () => opened;
  assert.equal(p.reconcile("one:chat", fallback)(pinned), pinned);
  assert.equal(p.reconcile("one:chat", fallback)(opened), opened);
  assert.equal(p.reconcile("two:chat", fallback), fallback);
  const browser = { id: "browser:5", kind: "preview" };
  const update = () => ({ isOpen: true, surfaces: [browser], activeSurfaceId: browser.id });
  assert.deepEqual(p.reconcile("one:chat", update)(pinned), {
    isOpen: true, surfaces: [browser], activeSurfaceId: null,
  });
});

test("layout reserves space for the native strip, window controls and document reader", () => {
  assert.equal(pinLayout(540 - 160 - 96 - 8, 0, false), "labels");
  assert.equal(pinLayout(360 - 160 - 96 - 8, 1, false), "stack");
  assert.equal(pinLayout(320 - 140 - 20, 0, false), "icons");
  assert.equal(pinLayout(320 - 140 - 20, 1, true), "stack");
  assert.equal(pinLayout(540 - 120, 4, false), "labels");
});

test("fit the native tabs and plus before keeping labels or icons on the first row", () => {
  const layout = (room, tabs, reader = false) => pinLayout(room, 1, reader,
    mode => (mode === "labels" ? 160 : 56) + (reader ? 50 : 0) + 4 + tabs <= room);
  assert.equal(layout(324, 160), "labels");
  assert.equal(layout(323, 160), "icons");
  assert.equal(layout(220, 160), "icons");
  assert.equal(layout(219, 160), "stack");
  assert.equal(layout(250, 160, true), "stack");
  assert.equal(layout(550, 700), "stack");
});

test("the native row reflows on a rename or resize without measuring its own scroll arrows", () => {
  const observed = new Set();
  let resize, frame, inset;
  const view = {
    getComputedStyle: node => node.style,
    ResizeObserver: class {
      constructor(fn) { resize = fn; }
      observe(node) { observed.add(node); }
      disconnect() { observed.clear(); }
    },
    requestAnimationFrame(fn) { assert(!frame); frame = fn; return 1; },
    cancelAnimationFrame() { frame = null; },
  };
  const tick = () => { resize(); resize(); frame(); frame = null; };
  const tabs = { width: 105, getBoundingClientRect() { return this; } };
  const strip = {
    querySelector: () => ({ firstElementChild: tabs }),
    style: {
      setProperty(key, value) { inset = value; },
      removeProperty() { inset = null; },
    },
  };
  const buttons = { style: { marginLeft: "0px", marginRight: "1px" }, getBoundingClientRect: () => ({ width: 95 }) };
  const bar = { clientWidth: 420, style: { paddingLeft: "8px", paddingRight: "150px", columnGap: "4px" } };
  const row = {
    ownerDocument: { defaultView: view, documentElement: { style: { fontSize: "16px" } } },
    parentElement: bar, nextElementSibling: strip, dataset: {},
    getBoundingClientRect() { return { width: this.dataset.layout === "labels" ? 160 : 56 }; },
  };
  bar.children = [row, strip, buttons, { style: { position: "fixed" } }, { style: { display: "none" } }];
  const stop = observePinLayout(row, 1, false);
  assert(observed.has(tabs));
  assert.equal(row.dataset.layout, "stack");
  assert.equal(inset, "150px");
  strip.clientWidth = 400;
  tick();
  assert.equal(row.dataset.layout, "stack");
  bar.clientWidth = 423;
  tick();
  assert.equal(row.dataset.layout, "icons");
  tabs.width = 134;
  tick();
  assert.equal(row.dataset.layout, "stack");
  bar.clientWidth = 600;
  tick();
  assert.equal(row.dataset.layout, "labels");
  resize();
  stop();
  assert.equal(observed.size, 0);
  assert.equal(frame, null);
  assert.equal(inset, null);
});

function setup() {
  const pins = createPinPolicy();
  const actions = [];
  const rows = {};
  let revisions = {};
  function update(ref, patch, user = true) {
    const key = ref.environmentId + ":" + ref.threadId;
    const next = { ...(rows[key] ?? closed), ...patch };
    if (!next.isOpen && !next.surfaces.length) delete rows[key];
    else rows[key] = next;
    if (user) revisions = { ...revisions, [key]: (revisions[key] ?? 0) + 1 };
  }
  const right = {
    getState: () => ({
      byThreadKey: rows, userActionRevisionByThreadKey: revisions,
      show(ref, pin, open = true) {
        actions.push(["show", ref, pin]);
        update(ref, { isOpen: open, ...(pin && { activeSurfaceId: null }) });
      },
      close(ref) {
        actions.push(["close", ref]);
        update(ref, { isOpen: false });
      },
      setMaximized(ref, maximized) { update(ref, { maximized }, false); },
    }),
  };
  let ctx;
  const api = { current: () => ctx, locale: () => "en" };
  const panels = { count: () => 0, observe: () => false };
  for (const key of ["suspend", "destroy", "render", "track"])
    panels[key] = (...args) => actions.push([key, ...args]);
  const state = createSurfaceState(api, { pins, right }, panels);
  const first = { environmentId: "env", id: "a" }, second = { environmentId: "env", id: "b" };
  const draft = { id: "blank", draftId: "123" };
  const groups = [[first, [{ id: "1" }, draft, { id: "3" }]], [second, [{ id: "2" }]]];
  function visit(id, rows = groups) {
    const pair = rows.find(([, chats]) => chats.some((t) => t.id === id));
    ctx = pair ? {
      agent: pair[0], thread: pair[1].find((t) => t.id === id), environmentId: pair[0].environmentId,
    } : null;
    state.sync(ctx, rows);
  }
  const mount = (obscuresChat = false) => state.mount({
    ...state.get(), node: "host", obscuresChat,
  });
  visit("1");
  return { actions, pins, state, mount, visit, panels, rows, update, groups };
}

test("a task update can wake the pin without any Inbox count or unread memory", () => {
  const { state, panels, visit } = setup();
  let updates = false;
  panels.taskUnread = () => updates;
  visit("1");
  const before = state.get();
  updates = true;
  visit("1");
  assert.notEqual(state.get(), before);
  assert.equal(state.get().count, 0);
  assert.equal(state.get().taskUnread, true);
  assert.equal(state.get().unread, false);
  updates = false;
  visit("1");
  assert.equal(state.get().taskUnread, false);
});

function pinFixture() {
  const props = { open: false, selectionScope: "env:chat", activeSurfaceId: null, surfaces: [] };
  const React = {
    createContext: () => ({}), useContext: () => props, useSyncExternalStore: (_, get) => get(),
    useLayoutEffect() {}, useRef: () => ({}), createElement: (tag, props, ...children) => ({ tag, props, children }),
  };
  const ctx = { environmentId: "env", agent: { id: "a" }, thread: { id: "chat" } };
  const values = { count: 0, signal: false };
  const surface = createSurfaces({ current: () => ctx, translate: s => s, locale: () => "en" }, { React },
    { observe: () => values.signal, count: () => values.count, taskUnread: () => true }, {});
  function tab(index = 0) {
    surface.sync(ctx);
    return surface.Tabs({}).children[index].props.render;
  }
  return { props, values, tab };
}

test("the collapsed Tasks pin keeps the Inbox number ahead of its unread dot", () => {
  const { props, values, tab } = pinFixture();
  assert.match(tab().props["aria-description"], /Unread/);
  props.open = true;
  assert.equal(tab().props["aria-description"], undefined);
  props.open = false;
  values.count = 2;
  assert.equal(tab().props["aria-description"], "Tasks (2)");
  assert(!tab().children.some(n => n?.tag === "i"));
});

test("the compact Memory pin changes from new to updated without changing Tasks", () => {
  const { values, tab } = pinFixture();
  for (const signal of ["new", "updated", false]) {
    values.signal = signal;
    const tasks = tab(), memory = tab(1);
    assert.equal(tasks.children.at(-1).props["data-change"], undefined);
    assert.equal(memory.children.at(-1)?.props["data-change"], signal || undefined);
    assert.equal(memory.props["aria-description"], signal === "new" ? "Memory · New memories" :
      signal === "updated" ? "Memory · Unread updates" : undefined);
  }
});

test("task counts and unread memory indicators update independently while another surface is active", () => {
  const { state, panels, visit } = setup();
  const changes = [];
  state.subscribe(() => changes.push(state.get()));
  let unread = true;
  panels.count = () => 3;
  panels.observe = (ctx) => !!ctx && ctx.agent.id === "a" && unread;
  visit("1");
  assert.equal(state.get().count, 3);
  assert.equal(state.get().unread, true);
  visit("1");
  assert.equal(changes.length, 1);
  unread = false;
  visit("1");
  assert.equal(changes.length, 2);
  assert.equal(state.get().count, 3);
  assert.equal(state.get().unread, false);
  unread = true;
  visit("2");
  assert.equal(state.get().unread, false);
  visit("ordinary");
  assert.equal(state.get(), null);
});

test("a pin belongs to one Agent including drafts, never to ordinary chats or a removed Agent", () => {
  const { actions, pins, state, visit } = setup();
  assert.equal(state.get().kind, "tasks");
  state.show("memory");
  assert.deepEqual(actions.pop(), ["show", { environmentId: "env", threadId: "1" }, true]);
  visit("blank");
  assert.equal(state.get().kind, "memory");
  assert.ok(pins.keys.has("env:blank"));
  state.show("tasks", null, "env:1");
  assert.equal(state.get().kind, "memory");
  visit("2");
  assert.equal(state.get().kind, "tasks");
  visit("ordinary");
  assert.equal(state.get(), null);
  assert.equal(actions.at(-1)[0], "destroy");
  visit("1");
  assert.equal(state.get().kind, "memory");
  visit("1", []);
  assert.equal(pins.keys.size, 0);
  visit("1");
  assert.equal(state.get().kind, "tasks");
});

const ref = (threadId, environmentId = "env") => ({ environmentId, threadId });

test("pin visibility follows only the visited chat, retaining native tabs and their local data", () => {
  const { state, actions, visit, rows, mount, update } = setup();
  const tabs = ["terminal", "file", "diff", "sideChat", "browser", "thread"].map(kind => ({ kind, id: kind }));
  rows["env:3"] = { isOpen: true, activeSurfaceId: "terminal", surfaces: tabs, maximized: true };
  rows["env:ordinary"] = opened;
  rows["env:2"] = opened;
  state.show("memory");
  const stale = mount();
  visit("3");
  assert.equal(state.get().kind, "memory");
  assert.deepEqual(rows["env:3"], { isOpen: true, activeSurfaceId: null, surfaces: tabs, maximized: false });
  assert.equal(rows["env:3"].surfaces, tabs);
  assert.deepEqual(rows["env:1"].surfaces, []);
  const cleanup = mount();
  stale();
  assert.equal(actions.at(-1)[0], "render");
  cleanup();
  update(ref("3"), { activeSurfaceId: "diff" });
  visit("3");
  visit("blank");
  assert.equal(rows["env:blank"], undefined);
  assert.equal(rows["env:3"].activeSurfaceId, "diff");
  visit("2");
  visit("ordinary");
  assert.equal(rows["env:ordinary"], opened);
  assert.equal(rows["env:2"], opened);
});

test("closing a pin propagates through empty chats even if T3 drops the source row", () => {
  const { state, rows, visit, update } = setup();
  state.show("tasks");
  update(ref("1"), { isOpen: false });
  assert(!rows["env:1"]);
  rows["env:3"] = opened;
  visit("blank");
  visit("3");
  assert.deepEqual(rows["env:3"], { ...opened, isOpen: false, activeSurfaceId: null });
  state.show("tasks");
  for (let i = 0; i < 6; i++) {
    visit("blank");
    visit("1");
    visit("3");
    assert.equal(rows["env:1"].isOpen, true);
    assert.equal(rows["env:blank"].isOpen, true);
  }
});

test("an explicit native action during navigation wins, and sync never replays a pin", () => {
  const { state, rows, visit, update, actions } = setup();
  state.show("memory");
  actions.length = 0;
  update(ref("3"), opened);
  visit("3");
  visit("3");
  assert.deepEqual(rows["env:3"], opened);
  assert(!actions.some(([key]) => key === "show" || key === "close"));
  visit("blank");
  assert(!rows["env:blank"]);
  state.show("tasks");
  update(ref("1"), { isOpen: false });
  visit("1");
  assert(!rows["env:1"]);
});

test("only Agent pins travel, and an obscuring sheet or maximized pin yields to the chat", () => {
  const { state, visit, rows, mount, groups } = setup();
  state.show("memory");
  mount(true)();
  rows["env:blank"] = opened;
  visit("blank");
  assert.deepEqual(rows["env:blank"], { ...opened, isOpen: false, activeSurfaceId: null });
  assert.equal(state.get().kind, "memory");
  state.show("memory");
  mount()();
  rows["env:blank"].maximized = true;
  visit("3");
  assert(!rows["env:3"]);
  state.show("instructions");
  visit("blank");
  assert.equal(state.get().kind, "memory");
  assert.equal(rows["env:blank"].maximized, true);
  const other = { ...groups[0][0], environmentId: "other" };
  visit("blank", [[other, groups[0][1]]]);
  assert.equal(state.get().kind, "tasks");
  assert(!rows["other:blank"]);
});

test("switching the native surface suspends the page without destroying it", () => {
  const { state, mount, actions, visit } = setup();
  let renders = 0;
  const stop = state.subscribe(() => renders++);
  const cleanup = mount();
  visit("1");
  assert.equal(renders, 0);
  cleanup();
  assert.deepEqual(actions.pop(), ["suspend"]);
  state.show("memory");
  mount();
  assert.deepEqual(actions.pop(), ["render", "host", "memory", {}]);
  stop();
  visit("2");
  assert.equal(renders, 1);
});

test("a bookmark waits for the dock, is consumed once and cannot leak into another chat", () => {
  const { state, mount, actions, visit } = setup();
  const message = { id: "reply" };
  state.show("tasks", message);
  const cleanup = mount();
  assert.deepEqual(actions.at(-1), ["track", message]);
  cleanup();
  mount()();
  state.show("tasks", { id: "late" });
  visit("2");
  mount();
  assert.deepEqual(actions.filter(([key]) => key === "track"), [["track", message]]);
});

test("editing hands off to Files without hiding it. References only dismiss an obscuring sheet", () => {
  const { state, actions, mount } = setup();
  state.show("memory");
  state.show("instructions");
  const cleanup = mount();
  assert.equal(state.get().kind, "instructions");
  actions.length = 0;
  state.close("edit");
  assert.equal(state.get().kind, "memory");
  assert.deepEqual(actions, []);
  cleanup();
  const inline = mount();
  state.close("chat");
  inline();
  mount(true);
  state.close("chat");
  assert.deepEqual(actions.filter(([key]) => key === "close"),
    [["close", { environmentId: "env", threadId: "1" }]]);
});

test("panel build hooks fail closed on unrecognized or already patched assets", () => {
  assert.throws(() => patchTabs("no app import"), /panel entry/);
  assert.throws(() => patchTabs('import{a}from"./main-a.js";'), /panel tooltip/);
  assert.throws(() => patchStore("missing"), /panel state transition/);
  assert.throws(() => patchStore("myT3Pins"), /Already patched/);
  assert.throws(() => patchTabs("myT3Agents"), /Already patched/);
});
