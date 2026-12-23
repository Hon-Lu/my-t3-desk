const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { groupedChatKeys, railGroups } = require("../src/agents/app.cjs");
const { createNavigation, patchNavigation } = require("./agents-navigation.cjs");

const group = (chats, fold = false) => [{ environmentId: "local", fold }, chats];
function publish(nav, groups, collapsed = false, rail) {
  nav.publish(groups, collapsed, groupedChatKeys(groups), rail);
}

test("visible Agent chats lead, native drafts and threads follow in T3 order without duplicates", () => {
  const nav = createNavigation();
  const groups = [
    group([{ id: "b" }, { id: "x", draftId: "new" }]),
    group([{ id: "a" }, { id: "blank", draftId: "empty" }]),
  ];
  publish(nav, groups);
  const drafts = new Map([["draft:other", "other"], ["draft:new", "new"]]);
  const threads = ["remote:b", "local:a", "local:other", "local:b"];
  const result = nav.project(nav.snapshot(), true, new Map(), drafts, threads, "draft:empty", null);
  assert.deepEqual(result.keys, [
    "local:b", "draft:new", "local:a", "draft:empty", "draft:other", "remote:b", "local:other",
  ]);
  assert.equal(result.current, "draft:empty");
  assert.equal(result.targets.get("draft:empty").id, "blank");
  assert.equal(result.traversal, result.keys);
  assert.deepEqual(threads, ["remote:b", "local:a", "local:other", "local:b"]);
  assert.equal(drafts.size, 2);
});

test("folding skips hidden rows and keeps an origin for traversal out of the folded group", () => {
  const nav = createNavigation();
  const groups = [
    group([{ id: "first" }]),
    group([{ id: "hidden" }, { id: "d", draftId: "dd" }], true),
    group([{ id: "last" }]),
  ];
  const drafts = new Map([["draft:dd", "dd"]]);
  const threads = ["local:hidden", "local:last", "local:first", "local:other"];
  const sections = new Map(threads.map((key) => [key, "active"]));
  const project = (draft, thread) =>
    nav.project(nav.snapshot(), true, sections, drafts, threads, draft, thread);
  publish(nav, groups);
  assert.deepEqual(project(null, "local:first").traversal, ["local:first", "local:last", "local:other"]);
  const active = project(null, "local:hidden");
  assert.deepEqual(active.keys, ["local:first", "local:last", "local:other"]);
  assert.deepEqual(active.traversal, ["local:first", "local:hidden", "local:last", "local:other"]);
  assert.equal(active.targets.has("local:hidden"), false);
  assert.deepEqual(project("draft:dd", null).traversal, [
    "local:first", "draft:dd", "local:last", "local:other",
  ]);
  publish(nav, groups, true);
  assert.deepEqual(project(null, "local:hidden").keys, ["local:other"]);
  assert.deepEqual(project(null, "local:hidden").traversal, ["local:hidden", "local:other"]);
  assert.deepEqual(project(null, "local:other").traversal, ["local:other"]);
});

test("folded Agents keep native shelves, pending and running rows reachable", () => {
  const nav = createNavigation();
  const chats = [
    { id: "normal" }, { id: "pending", pending: true }, { id: "running", running: true },
    { id: "pin" }, { id: "work" }, { id: "snooze" }, { id: "settled" },
  ];
  const sections = new Map([
    ["local:pin", "pinned"], ["local:normal", "active"], ["local:running", "active"],
    ["local:pending", "active"], ["local:work", "working"], ["local:snooze", "snoozed"],
    ["local:settled", "settled"],
  ]);
  const native = [...sections.keys()];
  const project = () => nav.project(nav.snapshot(), true, sections, new Map(), native, null, "local:pin");
  publish(nav, [group(chats)], true);
  const folded = project();
  assert.deepEqual(folded.keys, native.filter((key) => key !== "local:normal"));
  assert.equal(folded.keys, folded.traversal);
  publish(nav, [group(chats)]);
  assert.deepEqual(project().keys, chats.map((chat) => "local:" + chat.id));
});

test("closed history is omitted from shortcuts without losing drafts, pending input or native search", () => {
  const nav = createNavigation();
  const agent = { id: "a", environmentId: "local", main: "main",
    closedChats: ["old", "draft", "attention", "running", "unread"] };
  const rows = [{ id: "main" }, { id: "old" }, { id: "draft", draftId: "dd" },
    { id: "attention", pending: true }, { id: "running", running: true }, { id: "unread", signal: { kind: "done" } }];
  const groups = [[agent, rows]];
  const { visible, navigation } = railGroups(groups, "main");
  assert.deepEqual(visible[0][1].map(t => t.id), ["main", "attention", "running", "unread"]);
  assert.deepEqual(visible[0][2].map(t => t.id), ["old", "draft"]);
  assert.equal(rows.length, 6);
  nav.publish(navigation, false, groupedChatKeys(groups));
  const drafts = new Map([["draft:dd", "dd"], ["draft:other", "other"]]);
  const threads = ["local:old", "local:main", "local:ordinary"];
  const scope = new Map([["local:old", "active"]]);
  const project = show => nav.project(nav.snapshot(), show, scope, drafts, threads, null, "local:main");
  assert.deepEqual(project(true).keys, ["local:main", "local:attention", "local:running", "local:unread",
    "draft:other", "local:ordinary"]);
  assert.deepEqual(project(false).keys, [...drafts.keys(), ...threads]);
  scope.set("local:old", "pinned");
  assert.ok(project(true).keys.includes("local:old"));
  assert.ok(railGroups(groups, "old").visible[0][1].some(row => row.id === "old"));
});

test("recent searches, search results and an empty Agents list preserve the native route and keys", () => {
  const nav = createNavigation();
  const project = (visible) =>
    nav.project(nav.snapshot(), visible, new Map(), new Map(), ["other:b"], "draft:d", "other:b");
  const original = project(true);
  publish(nav, [group([{ id: "blank", draftId: "d" }, { id: "b" }])]);
  nav.sync(false, null);
  assert.equal(nav.listVisible(), false);
  assert.deepEqual(project(false), original);
  assert.deepEqual(project(false).keys, ["other:b"]);
  assert.equal(project(false).current, "other:b");
  nav.sync(true, null);
  assert.equal(nav.listVisible(), true);
  assert.equal(project(true).current, "draft:d");
  publish(nav, []);
  assert.deepEqual(project(true), original);
});

test("re-rendering the rail does not cause a React subscription loop or retain old draft keys", () => {
  const nav = createNavigation();
  let updates = 0;
  const unsubscribe = nav.subscribe(() => updates++);
  const draft = { id: "new", draftId: "dd" };
  publish(nav, [group([draft])]);
  const before = nav.snapshot();
  publish(nav, [group([{ ...draft, title: "Changed", time: 123 }])]);
  assert.equal(nav.snapshot(), before);
  assert.equal(updates, 1);
  publish(nav, [group([{ id: "new" }])]);
  assert.equal(nav.snapshot()[0].key, "local:new");
  publish(nav, [group([{ id: "new", pending: true }])]);
  publish(nav, [group([{ id: "new", pending: true }], true)]);
  assert.equal(updates, 4);
  unsubscribe();
  publish(nav, []);
  assert.equal(updates, 4);
});

function makeRail(id) {
  const when = { hidden: false };
  let badge;
  const chat = {
    dataset: { thread: id },
    ownerDocument: {
      createElement: (tag) => ({
        tag, dataset: {}, setAttribute() {}, remove() { badge = null; },
      }),
    },
    append: (node) => { badge = node; },
    querySelector: (selector) => selector === ".mta-when" ? when : badge,
  };
  return { querySelectorAll: () => [chat], badge: () => badge, when };
}

test("jump hints use T3 labels, survive a rail repaint and disappear in search", () => {
  const nav = createNavigation();
  const groups = [group([{ id: "blank", draftId: "unsent" }])];
  let rail = makeRail("blank");
  publish(nav, groups, false, rail);
  nav.sync(true, new Map([["draft:unsent", "Alt+2"]]));
  assert.equal(rail.badge().tag, "kbd");
  assert.equal(rail.badge().textContent, "Alt+2");
  assert.equal(rail.when.hidden, true);
  rail = makeRail("blank");
  publish(nav, groups, false, rail);
  assert.equal(rail.badge().textContent, "Alt+2");
  nav.sync(true, new Map([["draft:unsent", "Ctrl+7"]]));
  assert.equal(rail.badge().textContent, "Ctrl+7");
  nav.sync(false, null);
  assert.equal(rail.when.hidden, false);
  assert.equal(rail.badge(), null);
});

test("jump hints follow the shown scoped rows even when IDs repeat across environments", () => {
  const nav = createNavigation();
  const local = makeRail("common");
  const remote = makeRail("common");
  const rail = { querySelectorAll: () => [...local.querySelectorAll(), ...remote.querySelectorAll()] };
  publish(nav, [
    group([{ id: "folded" }], true),
    group([{ id: "common" }]),
    [{ environmentId: "remote" }, [{ id: "common" }]],
  ], false, rail);
  nav.sync(true, new Map([["local:common", "Alt+1"], ["remote:common", "Alt+2"]]));
  assert.equal(local.badge().textContent, "Alt+1");
  assert.equal(remote.badge().textContent, "Alt+2");
});

// Exercise the build adapter with aliases different from the installed nightly.
const fixture = [
  'function sidebar(input){let {threadByKey:map,settledThreadKeys:s,snoozedThreadKeys:z,sectionByThreadKey:sec,pinnedKeys:p}=input,',
  'show=input.list,order=[...map.keys()],active=input.active,route=input.draft,',
  'a=(0,R.useRef)(order),b=(0,R.useRef)(map),c=(0,R.useRef)(s),d=(0,R.useRef)(z),',
  '{draftIds:ds,routeDraftComposer:dc}=drafts(input),ids=show?ds:empty,dm=new Map(ids.map(pair)),',
  'ks=[...dm.keys(),...order],dk=`draft:${route}`,cur=dm.has(dk)?dk:active,labels=new Map;',
  'for(let[i,k]of ks.entries()){labels.set(k,"Alt+"+(i+1))}',
  'let go=k=>{let dd=dm.get(k),row=map.get(k);return dd===void 0&&!row?!1:(e.preventDefault(),e.stopPropagation(),',
  'dd===void 0?open(row.environmentId,row.id):open(dd))},',
  'move=(i,dir)=>dir===null?go(ks[i]??null):go(adjacent({threadIds:ks,currentThreadId:cur,direction:dir}));',
  'let hint=held(input,active),badges=hint?new Map(ids.flatMap(x=>{let t=labels.get(`draft:${x}`);return t?[[x,t]]:[]})):null;',
  'return move}',
].join("");

test("patched T3 routes visible Agent rows, empty drafts and regular threads through native handlers", () => {
  const calls = [];
  const { sidebar, nav } = vm.runInNewContext(
    patchNavigation(fixture) + "\n({sidebar,nav:myT3Navigation})",
    {
      R: { useRef() {}, useSyncExternalStore: (_, read) => read(), useLayoutEffect: (fn) => fn() },
      drafts: (input) => input, pair: (id) => ["draft:" + id, id], empty: [], held: () => true,
      e: { preventDefault() {}, stopPropagation() {} },
      open: (...args) => calls.push(args),
      adjacent: ({ threadIds, currentThreadId, direction }) =>
        threadIds[threadIds.indexOf(currentThreadId) + direction],
    }
  );
  const input = {
    list: true, draft: "blank", active: null, draftIds: ["other"],
    threadByKey: new Map([["remote:x", { environmentId: "remote", id: "x" }]]),
    sectionByThreadKey: new Map(),
  };
  publish(nav, [group([{ id: "x", draftId: null }, { id: "y", draftId: "blank" }])]);
  const move = sidebar(input);
  move(0, null);
  move(1, null);
  move(null, 1);
  move(null, -1);
  move(3, null);
  assert.equal(move(4, null), false);
  assert.deepEqual(calls, [["local", "x"], ["blank"], ["other"], ["local", "x"], ["remote", "x"]]);
  sidebar({ ...input, list: false })(0, null);
  assert.equal(nav.listVisible(), false);
  assert.deepEqual(calls.at(-1), ["remote", "x"]);
});

test("reject incomplete, ambiguous, mismatched or previously patched navigation bindings", () => {
  assert.throws(() => patchNavigation(""), /sections/);
  assert.throws(() => patchNavigation(fixture + fixture), /sections/);
  assert.throws(() => patchNavigation(fixture.replace("ks[i]", "changed[i]")), /do not match/);
  assert.throws(() => patchNavigation(fixture.replace("map.get(k)", "other.get(k)")), /do not match/);
  assert.throws(() => patchNavigation(fixture.replace("ids.flatMap", "ids.map")), /jump hints/);
  assert.throws(() => patchNavigation(patchNavigation(fixture)), /Already patched/);
});
