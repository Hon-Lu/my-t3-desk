"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {createHomeMemory}=require("../src/theo/memory.cjs");

// Exercise the real Home adapter, including the provider account resolver
// and native file_change subscription, with no access to personal notes.
function fixture(t) {
  const previous={window:global.window,document:global.document,localStorage:global.localStorage};
  global.window=new EventTarget();
  global.document=Object.assign(new EventTarget(),{visibilityState:"visible",documentElement:{lang:"en"}});
  const storage=new Map();
  global.localStorage={getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)};
  t.mock.timers.enable({apis:["setTimeout","setInterval","Date"],now:1800000000000});
  const instanceId="work";
  const ctx={home:{id:"h",path:"D:/A",name:"A",folders:[]},environmentId:"local",
    thread:{id:"home:h",modelSelection:{instanceId},latestRun:{runId:"r1",status:"running"}},
    memoryRuns:[]};
  const provider={instanceId,enabled:true,driver:"claudeAgent"};
  const atoms={providers:new Map([["local",[provider]]]),config:new Map([["local",{}]]),detail:{projection:{turnItems:[]}}};
  const listeners=new Set();
  const native={
    registry:{get:k=>atoms[k],subscribe:(k,cb)=>{assert.equal(k,"detail"); listeners.add(cb);return ()=>listeners.delete(cb);}},
    files:{readFile:"read",listEntries:"list"},
    present:{serverConfigsAtom:"config",providersByEnvironmentAtom:"providers"},
    drafts:{getState:()=>({getComposerDraft:()=>null})},
    detail:{quietThreadAtom:ref=>{assert.deepEqual(ref,{environmentId:"local",threadId:"home:h"});return "detail";}},
  };
  let current=ctx, blocking;
  const calls=[];
  const reader=createHomeMemory(native,{schedule(){},async run(op,input,read){
    assert.ok(read);
    calls.push(op==="list"?"list":input.relativePath.split("/").at(-1));
    if (blocking) await blocking.promise;
    if (op==="list") return {entries:["first.md","second.md"].map(path=>({kind:"file",path}))};
    return {exists:true,contents:"---\nname: Note\n---\nExample "+input.relativePath};
  }},()=>current);
  const tick=async ms=>{ t.mock.timers.tick(ms); await new Promise(resolve=>setImmediate(resolve)); };
  const observe=()=>reader.observe();
  const write=(id,file="first.md",changes={})=>{
    const entry={id,runId:"r1",type:"file_change",status:"completed",
      fileName:"C:\\User\\.claude\\projects\\D--A\\memory\\"+file,...changes};
    atoms.detail.projection.turnItems.push(entry);
    atoms.detail.projection.turnItems=atoms.detail.projection.turnItems.slice();
    for (const fn of listeners) fn();
  };
  t.after(()=>{ current=null;observe();Object.assign(global,previous); });
  return {ctx,provider,calls,observe,write,tick,listeners,hold:()=>blocking=Promise.withResolvers()};
}

test("one Home observer coalesces completed writes and reuses only unchanged notes",async t=>{
  const {ctx,calls,observe,write,tick,listeners}=fixture(t);
  observe();
  await tick(0);
  assert.deepEqual(calls,["list","first.md","second.md"]);
  write("other-run","second.md",{runId:"wrong"});
  write("in-progress","second.md",{status:"running"});
  write("outside","../file.md");
  await tick(1000);
  assert.equal(calls.length,3);
  write("first");write("first");write("again");
  await tick(800);
  assert.deepEqual(calls.slice(3),["list","first.md"]);
  ctx.thread.latestRun.status="completed";
  observe();
  assert.equal(listeners.size,0);
  await tick(2100);
  assert.deepEqual(calls.slice(5),["list"]);
});

test("only matching background completions refresh the pin, without reading background chats",async t=>{
  const {ctx,observe,tick,calls,listeners}=fixture(t);
  ctx.thread.latestRun.status="completed";
  observe();
  await tick(0);
  ctx.memoryRuns.push({instanceId:"private",latestRun:{runId:"p",status:"completed"}});
  observe();
  await tick(1000);
  assert.equal(calls.length,3);
  ctx.memoryRuns.push({instanceId:"work",latestRun:{runId:"a",status:"completed"}});
  for (let i=0;i<10;i++) observe();
  await tick(1000);
  assert.deepEqual(calls.slice(3),["list"]);
  assert.equal(listeners.size,0);
  await tick(13000); await tick(15000);
  assert.deepEqual(calls.slice(4),["list","first.md","second.md"]);
});

test("late writes during a read survive, hidden windows defer reads, account change cancels stale hints",async t=>{
  const {provider,observe,tick,write,hold,calls}=fixture(t);
  observe(); await tick(0);
  const gate=hold();
  write("first");await tick(900);
  write("second","second.md");
  gate.resolve();await tick(0);await tick(2100);
  assert.deepEqual(calls.slice(3),["list","first.md","list","second.md"]);
  document.visibilityState="hidden";
  write("hidden");await tick(5000);
  assert.equal(calls.length,7);
  document.visibilityState="visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(0);
  assert.deepEqual(calls.slice(7),["list","first.md"]);
  write("stale");
  provider.auth={profileId:"other"};
  observe();await tick(0);await tick(3000);
  assert.deepEqual(calls.slice(9),["list","first.md","second.md"]);
});

test("shared indexes coalesce quiet turns but a native index write can refresh immediately",async t=>{
  const {provider,ctx,observe,tick,write,calls}=fixture(t);
  provider.driver="codex";
  observe(); await tick(0);
  const initial=calls.length;
  assert.ok(initial>0);
  ctx.memoryRuns.push({instanceId:"work",latestRun:{runId:"worker",status:"completed"}});
  observe(); await tick(1000);
  assert.equal(calls.length,initial);
  write("note","first.md");
  await tick(1000);
  assert.equal(calls.length,initial);
  write("index","",{fileName:"~/.codex/memories/MEMORY.md"});
  await tick(2000);
  assert.equal(calls.length,2*initial);
});
