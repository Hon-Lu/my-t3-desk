"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createPinPolicy, patchStore, patchTabs } = require("./panel.cjs");
const { createPanelState, pinLayout, observePinLayout } = require("../src/theo/panel.cjs");

const file = { id: "files", kind: "files" };
const opened = { isOpen: true, surfaces: [file], activeSurfaceId: "files" };
const closed = { isOpen: false, surfaces: [], activeSurfaceId: null };

test("closing the last native surface leaves a Home dock open, never forces a hidden dock open", () => {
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

test("right-panel controls reflow before overflow arrows obscure native tabs", () => {
  const layout = (room, tabs) => pinLayout(room, 1, mode => (mode === "labels" ? 160 : 56) + 4 + tabs <= room);
  assert.equal(layout(324, 160), "labels");
  assert.equal(layout(323, 160), "icons");
  assert.equal(layout(220, 160), "icons");
  assert.equal(layout(219, 160), "stack");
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
  const stop = observePinLayout(row, 1);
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

test("panel build hooks fail closed on unrecognized or already patched assets", () => {
  assert.throws(() => patchTabs("no app import"), /panel entry/);
  assert.throws(() => patchTabs('import{a}from"./main-a.js";'), /panel tooltip/);
  assert.throws(() => patchStore("missing"), /panel state transition/);
  assert.throws(() => patchStore("myT3HomePins"), /Already patched/);
  assert.throws(() => patchTabs("myT3Home"), /Already patched/);
});

function setup(t) {
  const previous = global.document, frame = global.requestAnimationFrame;
  global.document = { documentElement:{lang:"en"},querySelector:()=>null };
  global.requestAnimationFrame = fn=>fn();
  t.after(()=>{global.document=previous;global.requestAnimationFrame=frame;});
  const actions = [], refs = [], shells = [];
  const draft = { prompt:"pending draft", attachments:["a"] };
  const native = {
    pins:createPinPolicy(),
    right:{getState:()=>({
      show:(...args)=>actions.push(["show",...args]),
      close:ref=>actions.push(["close",ref]),
    })},
    registry:{get:()=>shells}, shells:{threadShellsAtom:"threads"},
    drafts:{getState:()=>({getComposerDraft:()=>draft,setPrompt(ref,text){draft.prompt=text;refs.push(ref);}})}
  };
  const memory = { observe:()=>false, suspend:()=>actions.push(["suspend"]),
    render:()=>actions.push(["memory"]) };
  let ref, context, last;
  const options = {
    currentRef:()=>ref,
    renderTasks(node,ctx,reading) {
      last=ctx;
      actions.push(["mount",ctx.home.id,reading]);
      return { sync:()=>actions.push(["sync"]), dispose:()=>actions.push(["dispose"]) };
    },
  };
  const state=createPanelState(native,{createHomeMemory:()=>memory},options);
  function visit(home,threadId="home:"+home,environmentId="env") {
    ref={environmentId,threadId};
    const thread={id:threadId,environmentId};
    shells.push(thread);
    context=home ? {home:{id:home,path:"D:/"+home},environmentId,thread} : null;
    state.sync(context);
  }
  const mount = obscuresChat=>state.mount({...state.get(),obscuresChat,node:{replaceChildren(){}}});
  return { state,native,actions,draft,refs,visit,mount,context:()=>context,last:()=>last,setRef:v=>ref=v };
}

test("only registered foreground Homes own pins and prior callbacks cannot leak to native chats",t=>{
  const s=setup(t);
  s.visit("A");
  s.mount();
  const stale=s.last();
  assert.deepEqual([...s.native.pins.keys],["env:home:A"]);
  s.visit(null,"chat");
  assert.equal(s.state.get(),null);
  assert.equal(s.native.pins.keys.size,0);
  s.state.show("tasks");
  assert.throws(()=>stale.reference("other"));
  assert.deepEqual(s.actions.map(a=>a[0]),["mount","dispose"]);
  s.visit("A","ordinary-child");
  assert.equal(s.state.get(),null);
  s.visit("A");
  s.setRef({environmentId:"remote",threadId:"home:A"});
  s.state.sync(s.context());
  assert.equal(s.state.get(),null);
  s.visit("B");
  assert.throws(()=>stale.reference("other"));
  s.state.sync({...s.context(),thread:{...s.context().thread,archivedAt:"yesterday"}});
  assert.equal(s.native.pins.keys.size,0);
});

test("each Home holds independent tab and reading state without remounts on normal updates",t=>{
  const s=setup(t);
  s.visit("A");
  const stale=s.mount();
  s.actions[0][2].scroll=24;
  s.state.sync(s.context());
  assert.deepEqual(s.actions.map(a=>a[0]),["mount","sync"]);
  s.state.show("memory");
  s.mount();
  stale();
  assert.equal(s.actions.at(-1)[0],"memory");
  s.visit("B");
  assert.equal(s.state.get().kind,"tasks");
  s.mount();
  assert.deepEqual(s.actions.at(-1)[2],{});
  s.visit("A");
  assert.equal(s.state.get().kind,"memory");
  s.state.show("tasks");
  s.mount();
  assert.equal(s.actions.at(-1)[2].scroll,24);
});

test("a reference preserves text and attachments, deduplicates and dismisses only an obscuring panel",t=>{
  const s=setup(t);
  s.visit("A");
  s.mount(false);
  s.last().reference("#42");
  s.last().reference("#42");
  assert.deepEqual(s.draft,{prompt:"pending draft\n#42\n",attachments:["a"]});
  assert.deepEqual(s.refs,[{environmentId:"env",threadId:"home:A"}]);
  assert.equal(s.actions.at(-1)[0],"mount");
  s.context().thread.hasPendingUserInput=true;
  assert.throws(()=>s.last().reference("new"));
  s.context().thread.hasPendingUserInput=false;
  s.setRef({environmentId:"env",threadId:"B"});
  assert.throws(()=>s.last().reference("wrong chat"));
  s.visit("B");
  s.mount(true);
  s.last().reference("#5");
  assert.deepEqual(s.actions.at(-1),["close",{environmentId:"env",threadId:"home:B"}]);
});

const {createMemoryIndex,createHomeMemory,memoryHome} = require("../src/theo/memory.cjs");
const createIndexModel=api=>({memoryIndex:createMemoryIndex(api)});
function fixture() {
  const ctx = {
    environmentId: "local",
    agent: { id: "review", name: "Review" },
    thread: { id: "chat", title: "Friday checks", provider: "claude" },
  };
  const messages = [];
  const storage = new Map();
  const api = {
    current: () => ctx,
    messages: (id) => id === "chat" ? messages : [],
    store(key, value) {
      if (arguments.length === 2) storage.set(key, structuredClone(value));
      return structuredClone(storage.get(key));
    },
  };
  return { ctx, messages, storage, api, model: createIndexModel(api) };
}

function entry(id, updatedAt, extra) {
  return { id, title: "Test " + id, body: "private body", path: "private/path/" + id, updatedAt, ...extra };
}
const sources = [
  { path: "D:/Home", name: "Home", entries: [entry("guide", 1234), entry("undated", 0)] },
  { path: "D:/App", name: "App", entries: [entry("guide", 2345), entry("changed", 3100, { createdAt: 400 })] },
  { path: "D:/Lib", name: "Lib", entries: [entry("recent", 3456)], error: "Partial" },
  { path: "D:/Offline", name: "Offline", entries: [], error: "Unavailable" },
];

test("combine recent memories across projects, retain partial sources and never invent dates", () => {
  const { model, ctx, storage } = fixture();
  const index = model.memoryIndex(ctx, sources);
  assert.deepEqual(index.groups.map((s) => s.name), ["Review", "Lib", "App", "Offline"]);
  assert.deepEqual(index.list({}).map((r) => r.at), [3456, 2345, 1234]);
  assert.deepEqual(index.list({ modified: true }).map((r) => r.at), [3100]);
  assert.equal(index.list({ group: "D:/Home" })[1].at, 0);
  assert.equal(index.list({ search: "UNdated" }).length, 1);
  assert.equal(index.list({ search: "app", group: "D:/App" }).length, 2);
  assert.equal(index.list({ search: "app", group: "D:/Home" }).length, 0);
  assert.equal(index.list({ group: "D:/Offline" }).length, 0);
  assert.doesNotMatch(JSON.stringify([...storage]), /private|D:|Test guide/);
});

test("first scan baselines history even on upgrade, then detects additions and edits across restarts", () => {
  const { model, ctx, api } = fixture();
  const data = structuredClone(sources);
  const index = model.memoryIndex(ctx, data);
  assert.ok(index.rows.every((r) => !r.unread));
  data[0].entries.push(entry("later", 4000));
  data[1].entries[0].body = "Edited";
  const restarted = createIndexModel(api);
  const updated = restarted.memoryIndex(ctx, data);
  assert.deepEqual(updated.rows.filter((r) => r.unread).map((r) => [r.title, r.modified]),
    [["Test later", false], ["Test guide", true]]);
  updated.markRead(updated.rows[0]);
  assert.equal(createIndexModel(api).memoryIndex(ctx, data).rows.filter((r) => r.unread).length, 1);
  // An incomplete initial directory listing cannot baseline missing history.
  delete data[2].error;
  data[2].entries.push(entry("previously inaccessible", 100));
  assert.ok(restarted.memoryIndex(ctx, data).groups.find((g) => g.name === "Lib").rows.every((r) => !r.unread));
});

test("read receipts stay local to the provider instance, account, agent, source and environment", () => {
  const { model, ctx } = fixture();
  const different = [
    { ...ctx, thread: { ...ctx.thread, instanceId: "other" } },
    { ...ctx, thread: { ...ctx.thread, provider: "codex" } },
    { ...ctx, memoryAccount: "second" },
    { ...ctx, environmentId: "remote" },
    { ...ctx, agent: { ...ctx.agent, id: "other" } },
  ];
  for (const view of [ctx, ...different]) {
    model.memoryIndex(view, sources.slice(0, 2).map((s) => ({ ...s, entries: [] })));
    model.memoryIndex(view, sources);
  }
  const first = model.memoryIndex(ctx, sources);
  first.markRead(first.list({ group: "D:/App" }).find((r) => r.title === "Test guide"));
  const read = (view) => model.memoryIndex(view, sources).rows.filter((r) => r.title === "Test guide" && !r.unread);
  assert.deepEqual(read({ ...ctx, thread: { ...ctx.thread, id: "another-chat" } }).map((r) => r.group.name), ["App"]);
  for (const other of different) assert.equal(read(other).length, 0);
});

test("distinguish later undated additions and changes from an initial folder scan", () => {
  const { ctx, model } = fixture();
  const data = structuredClone(sources);
  delete data[2].error;
  const first = model.memoryIndex(ctx, data);
  data[0].entries.push(entry("new", 0));
  data[0].entries[1].body = "Modified native content";
  const old = first.list({})[0];
  data[2].entries[0].body = "Another revision";
  const next = model.memoryIndex(ctx, data);
  assert.equal(next.list({})[0].title, "Test new");
  assert.equal(next.list({})[0].detected, true);
  assert.equal(next.list({ modified: true })[0].title, "Test undated");
  first.markRead(old);
  const refreshed = model.memoryIndex(ctx, data);
  assert.equal(refreshed.rows.find((r) => r.id === old.id).unread, true);
  assert.equal(refreshed.list({})[0].at, next.list({})[0].at);
});

test("unknown, managed and redacted native homes cannot leak the default account",()=>{
  assert.equal(memoryHome("other"),null);
  assert.equal(memoryHome("codex",{config:{setupMode:"managed"}}),null);
  assert.equal(memoryHome("codex",{environment:[{name:"CODEX_HOME",value:"***"}]}),null);
  assert.equal(memoryHome("claude",undefined,"D:\\native\\account"),"D:/native/account");
});

test("leaving Home aborts a late native read and releases memory observers",async t=>{
  const previous={document:global.document,window:global.window,localStorage:global.localStorage};
  const changes=[];
  global.window=new EventTarget();
  global.document=Object.assign(new EventTarget(),{documentElement:{lang:"en"},visibilityState:"visible"});
  global.localStorage={getItem(){return null;},setItem(...args){changes.push(args);}};
  t.after(()=>Object.assign(global,previous));
  const deferred=Promise.withResolvers();
  const ctx={home:{id:"A",path:"D:/A",name:"Home"},environmentId:"env",thread:{id:"home:A",modelSelection:{instanceId:"codex"}}};
  const atoms={providers:new Map([["env",[{instanceId:"codex",enabled:true}]]]),config:new Map([["env",{}]])};
  const native={registry:{get:key=>atoms[key]},files:{readFile:"read",listEntries:"list"},
    present:{providersByEnvironmentAtom:"providers",serverConfigsAtom:"config"},drafts:{getState:()=>({getComposerDraft:()=>null})}};
  let current=ctx, calls=0;
  const reader=createHomeMemory(native,{schedule(){},run(op,input,read){
    calls++;
    assert.equal(read,true);
    assert.equal(input.cwd,"D:/A");
    return deferred.promise;
  }},()=>current);
  reader.observe();
  assert.equal(calls,1);
  current=null;
  reader.observe();
  deferred.resolve({contents:"private",exists:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  assert.deepEqual(changes,[]);
});

test("native panels retain their body and empty launcher in every non-Home selection", t=>{
  const previous=global.document;
  global.document={documentElement:{lang:"en"}};
  t.after(()=>{global.document=previous;});
  const ref={environmentId:"env",threadId:"home:A"};
  const ctx={environmentId:"env",home:{id:"A",path:"D:/A"},thread:{environmentId:"env",id:"home:A"}};
  const props={selectionScope:"env:home:A",activeSurfaceId:null,surfaces:[]};
  const React={
    createElement:(tag,props,...children)=>({tag,props,children}),
    createContext:()=>({}), useContext:()=>props, useSyncExternalStore:(_,get)=>get(),
    useRef:()=>({}),useLayoutEffect:()=>{},
  };
  let unread="new";
  const {createHomePanels}=require("../src/theo/panel.cjs");
  const surface=createHomePanels({React,pins:createPinPolicy()},{
    createHomeMemory:()=>({observe:()=>unread})
  },{currentRef:()=>ref});
  const body=()=>surface.Body({children:"native"});
  assert.equal(surface.Tabs({}),null);
  assert.equal(body(),"native");
  surface.sync(ctx);
  assert.equal(body().props.className,"mta-host");
  const memoryHint=()=>surface.Tabs({}).children[1].props.render.props["aria-description"];
  assert.equal(memoryHint(),"Memory · New memories");
  unread="updated";
  surface.sync(ctx);
  assert.equal(memoryHint(),"Memory · Unread updates");
  props.activeSurfaceId="files";
  assert.equal(body(),"native");
  props.activeSurfaceId=null;
  for(const scope of ["env:child","else:home:A","env:home:B","env:historical"]) {
    props.selectionScope=scope;
    assert.equal(surface.Tabs({}),null);
    assert.equal(body(),"native");
  }
});
