"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { bindSidebar } = require("./agents-sidebar.cjs");
const { groupedChatKeys, homeShortcut } = require("../src/agents/app.cjs");
const {
  chatSignal, signalCounts, chatShortcuts, startChatDrag, startTaskDrag,
} = require("../src/agents/sidebar.cjs");
const { translate } = require("../src/agents/locale.cjs");

test("Home shortcuts avoid T3's composer host binding, AltGr, terminal, menu and IME events", () => {
  const event = { ctrlKey: true, altKey: true, key: "h" };
  assert.equal(homeShortcut(event), "main");
  assert.equal(homeShortcut({ ...event, key: "H", shiftKey: true }), "topic");
  for (const change of [{ altKey: false, shiftKey: true }, { ctrlKey: false }, { key: "n" },
    { metaKey: true }, { defaultPrevented: true }, { repeat: true }, { isComposing: true },
    { getModifierState: key => key === "AltGraph" }]) {
    assert.equal(homeShortcut({ ...event, ...change }), null);
  }
  for (const selector of ["dialog", "[role=dialog]", "[role=menu]", "[data-terminal-owner]", "[data-side-chat-pane]"])
    assert.equal(homeShortcut({ ...event, target: { closest: s => s.includes(selector) } }), null);
  assert.equal(translate("Home activity", "zh"), "Home 活动");
  assert.equal(translate("Go to Home Agent", "zh"), "前往 Home Agent");
  assert.equal(translate("New topic", "zh"), "另开话题");
});

test("sidebar bindings take native selectors and the reference sensor, failing closed on drift", () => {
  const js = [
    "{routeReveal:n}=e,r=gt(),i=mode(),{projects:a,serverConfigs:o,projectGroups:s}",
    "status(s,visited(s.lastVisitedAt,u),wake(s,{now:i.now}),c)",
    "store.getState().threadLastVisitedAtById[k]",
    "orderedThreadKeys:rows.map(key),threadByKey:new Map(rows)",
    "return new Sensor({event:e,active:key,options:{distance:6,onAttach:()=>{},onFinish:finish," +
      "onDrop:p=>drop(p,[{...t,title:n}])},onStart:()=>hide(),onMove:p=>move(p,{title:n,count:1})})",
  ].join(";");
  function one(source, re, name) {
    const matches = [...source.matchAll(re)];
    assert.equal(matches.length, 1, name);
    return matches[0];
  }
  const { gt, code } = bindSidebar(js, one);
  assert.equal(gt, "r");
  const beta = js.replace("{projects:a", "a=read(ids),o;t[0]===a?o=t[1]:(o=new Set(a),t[0]=a,t[1]=o);" +
    "let picked=o,{environments:env,projects:a");
  assert.deepEqual(bindSidebar(beta, one), { gt, code });
  assert.equal(code, "{status:status,visited:visited,woke:wake,visits:store,key:key,sensor:Sensor," +
    "distance:6,finish:finish,drop:drop,move:move}");
  assert.throws(() => bindSidebar(js.replace("onFinish", "cleanup"), one), /thread reference drag/);
  assert.throws(() => bindSidebar(js.replace("lastVisitedAt", "when"), one), /sidebar status/);
});

test("signals use the scoped native read watermark, native precedence and translated labels", () => {
  const row = { environmentId: "b", id: "same", pendingSubagentRequest: "approval" };
  const gt = () => {};
  const local = { "a:same": "unrelated", "b:same": "seen" };
  let resolved, watermark;
  const native = {
    visits: { getState: () => ({ threadLastVisitedAtById: local }) },
    key: r => r.environmentId + ":" + r.id,
    visited: (server, fallback) => server === undefined ? fallback : server,
    woke(r, { now }) {
      assert.ok(Number.isFinite(Date.parse(now)));
      return "wake";
    },
    status(r, visited, wake, translate) {
      assert.equal(r, row);
      assert.equal(translate, gt);
      assert.equal(wake, "wake");
      watermark = visited;
      return resolved;
    },
  };
  function render(status, icon, label) {
    resolved = { status, topStatus: icon ? { icon, label, className: "native" } : null };
    return chatSignal(native, row, gt, s => translate(s, "zh"));
  }
  assert.equal(render("ready"), null);
  assert.equal(watermark, "seen");
  row.lastVisitedAt = "server rewind";
  assert.deepEqual(render("ready", "done", "Done"),
    { kind: "done", label: "已完成 · 未读", className: "native" });
  assert.equal(watermark, "server rewind");
  assert.equal(render("ready", "woke", "Reminder").label, "Reminder");
  assert.equal(render("approval", "approval", "授权").label, "子智能体 · 授权");
  row.hasPendingApprovals = true;
  assert.equal(render("approval", "approval", "授权").label, "授权");
  row.pendingSubagentRequest = "user_input";
  assert.equal(render("input", "input", "提问").label, "子智能体 · 提问");
  assert.equal(render("limited", "failed", "Limited").kind, "limited");
  assert.equal(render("offline", "connection", "Offline").kind, "offline");
});

test("collapsed counts include a chat once and attention never loses its native entry", () => {
  const rows = ["working", "preparing", "waiting", "connecting", "reconnecting", "approval",
    "input", "action", "request", "failed", "limited", "woke", "offline", "done"]
    .map(kind => ({ id: kind, signal: { kind } }));
  rows.push(rows[0], rows.at(-1), { id: "quiet" }, { id: "draft", draftId: "d" });
  assert.deepEqual(signalCounts(rows), { attention: 8, working: 5, done: 1 });
  for (const fold of [true, false]) {
    assert.deepEqual([...groupedChatKeys([[{ fold, environmentId: "local" }, rows]])],
      ["local:done", "local:quiet", "draft:d"]);
  }
});

function source() {
  const agent = { environmentId: "local" };
  const row = { id: "thread", title: "Title", secret: "excluded" };
  const api = { environmentId: "local", activeId: () => "destination", threads: () => [row] };
  return { api, agent, row };
}

test("pin and unread actions recheck the live chat, its permissions and the run seen at menu open", () => {
  const { api, agent, row } = source();
  const latestRun = { status: "completed", runId: "v1", completedAt: "then" };
  const shell = { environmentId: "local", id: row.id, latestRun };
  const other = { ...shell, environmentId: "peer", pinnedAt: "then" };
  const native = {
    registry: { get: () => [other, shell] }, shells: {},
    canOperate: () => true, canArchive: runtime => !runtime,
    canMarkUnread: (run, source) => !!run?.completedAt && !source?.latestRunQuiet,
  };
  api.serverConfig = () => ({});
  row.latestRun = latestRun;
  const items = () => chatShortcuts(native, api, agent, row);
  const ids = () => items().map(item => item.id);
  assert.deepEqual(ids(), ["pin", "unread"]);
  shell.pinnedAt = "now";
  assert.deepEqual(ids(), ["unpin", "unread"]);
  shell.latestRun = { ...latestRun, runId: "v2" };
  assert.deepEqual(ids(), ["unpin"]);
  shell.latestRun = latestRun;
  native.canOperate = () => false;
  assert.equal(items()[0].disabled, true);
  assert.deepEqual(ids(), ["unpin", "unread"]);
  api.serverConfig = () => null;
  assert.deepEqual(ids(), ["unread"]);
  shell.runtime = { status: "running" };
  assert.deepEqual(ids(), []);
  shell.runtime = null;
  shell.source = { latestRunQuiet: true };
  assert.deepEqual(ids(), []);
  shell.source = null;
  row.signal = { kind: "done" };
  assert.deepEqual(ids(), []);
  row.signal = null;
  api.activeId = () => row.id;
  assert.deepEqual(ids(), []);
  shell.archivedAt = "now";
  api.serverConfig = () => ({});
  assert.deepEqual(ids(), []);
});

test("only a plain primary drag of a saved chat uses the native reference sensor", () => {
  const { api, agent, row } = source();
  const event = { isPrimary: true, button: 0, pointerType: "mouse" };
  const calls = [];
  const native = {
    distance: 6,
    sensor: class { constructor(props) { this.props = props; } },
    move: (p, label) => calls.push([p, label]),
    finish: () => calls.push("finish"),
    drop: (p, refs) => (calls.push([p, refs]), true),
  };
  for (const change of [{ isPrimary: false }, { button: 2 }, { pointerType: "touch" },
    { metaKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true }]) {
    assert.equal(startChatDrag(native, { ...event, ...change }, api, agent, row), undefined);
  }
  assert.equal(startChatDrag(native, event, api, agent, { ...row, draftId: "d" }), undefined);
  const { props } = startChatDrag(native, event, api, agent, row);
  assert.equal(props.options.distance, 6);
  assert.equal(props.event, event);
  const point = { x: 12, y: 34 };
  props.onMove(point);
  row.title = "Renamed";
  assert.equal(props.options.onDrop(point), true);
  props.options.onFinish();
  assert.deepEqual(calls, [
    [point, { title: "Title", count: 1 }],
    [point, [{ environmentId: "local", threadId: "thread", title: "Renamed" }]],
    "finish",
  ]);
  api.activeId = () => "changed";
  assert.equal(props.options.onDrop(point), false);
  assert.equal(calls.length, 3);
});

test("task drags share the native gesture but only drop into the main composer", () => {
  const calls = [];
  const native = {
    sensor: class { constructor(props) { this.props = props; } },
    distance: 6,
    move: (p, label) => calls.push([p, label]),
    finish: () => calls.push("finish"),
    drop: () => assert.fail("a task is not a thread attachment"),
  };
  let over;
  const doc = { elementFromPoint: (x, y) => x === 42 && y === 18 ? over : null };
  const event = { isPrimary: true, button: 0, pointerType: "mouse", target: { ownerDocument: doc } };
  const card = { id: "t", title: "Task" };
  const insert = () => { calls.push("insert"); return true; };
  for (const patch of [{ pointerType: "touch" }, { button: 2 }, { shiftKey: true }, { isPrimary: false }])
    assert.equal(startTaskDrag(native, { ...event, ...patch }, card, insert), undefined);
  const { props } = startTaskDrag(native, event, card, insert);
  const point = { x: 42, y: 18 };
  assert.equal(props.options.distance, 6);
  props.onMove(point);
  assert(!props.options.onDrop(point));
  over = { closest: () => null };
  assert(!props.options.onDrop(point));
  let side = true;
  over = { closest: selector => selector === "[data-thread-context-drop][data-chat-composer-form]"
    ? { closest: key => key === "[data-side-chat-pane]" && side } : null };
  assert(!props.options.onDrop(point));
  side = false;
  assert(props.options.onDrop(point));
  props.options.onFinish();
  assert.deepEqual(calls, [[point, { title: "Task", count: 1 }], "insert", "finish"]);
});

test("a drag cannot reference a source that disappeared or changed environments", () => {
  const { api, agent, row } = source();
  const native = {
    sensor: class { constructor(props) { this.drop = props.options.onDrop; } },
    drop: () => assert.fail("stale reference"),
  };
  const event = { isPrimary: true, button: 0, pointerType: "mouse" };
  const drag = startChatDrag(native, event, api, agent, row);
  api.environmentId = "other";
  assert.equal(drag.drop({ x: 1, y: 2 }), false);
  api.environmentId = "local";
  api.threads = () => [];
  assert.equal(drag.drop({ x: 1, y: 2 }), false);
});
