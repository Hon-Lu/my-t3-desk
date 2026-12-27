"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {newHomeModel} = require("../src/theo/home.cjs");
const {instructions}=require("../src/theo/rules.cjs");
const {showReport} = require("./theo.cjs");
const tools = require("../src/theo/watch.cjs");
const {createReporter,fromHome} = require("../src/theo/reporter.cjs");

test("Home owns just its section, never unmanaged instructions or a damaged file", () => {
  const base = instructions(null);
  assert.match(base,/t3_thread_launch/);
  assert.equal(instructions(base),base);
  assert.equal(instructions("my own notes"),"my own notes");
  for (const nl of ["\n","\r\n"]) {
    const existing = "\uFEFFnotes" + nl + base.replaceAll("\r\n",nl) + "my rule" + nl;
    assert.equal(instructions(existing.replace("t3_thread_launch","old")),existing);
  }
  assert.throws(()=>instructions(base + base));
  assert.throws(()=>instructions("<!-- t3-home:start -->"));
});

test("T3 project and global defaults beat a sticky lightweight model and keep their options", () => {
  const saved={instanceId:"codex",model:"luna"};
  const astra={instanceId:"codex",model:"astra",options:[{id:"reasoningEffort",value:"max"}]};
  const opus={instanceId:"work",model:"opus"};
  const providers=[{instanceId:"codex",models:[{slug:"luna",isDefault:true},{slug:"astra"}]},
    {instanceId:"work",models:[{slug:"opus"}]}];
  const settings={defaultModelSelection:astra,fallbackModelSelection:opus};
  const project={id:"office",defaultModelSelection:opus};
  const native={
    providerEnabled:()=>true,
    drafts:{getState:()=>({stickyActiveProvider:"codex",stickyModelSelectionByProvider:{codex:saved}})},
    projectSettings:(s,id,p)=>({settings:p ?? s}),
    threadModel:({defaultSelection})=>({selection:defaultSelection}),
    providerModel:()=>{throw Error("unexpected provider default");}
  };
  assert.equal(newHomeModel(native,settings,providers,undefined,saved),astra);
  assert.equal(newHomeModel(native,settings,providers,project,saved),opus);
  assert.equal(newHomeModel(native,{},providers,undefined,opus),opus);
  assert.equal(newHomeModel(native,{},providers),saved);
  native.threadModel=input=>{
    assert.equal(input.providers,providers);
    assert.equal(input.defaultSelection,astra);
    assert.equal(input.settings,settings);
    assert.equal(input.projectId,"lab");
    return {selection:input.fallbackSelection,fallback:{}};
  };
  assert.equal(newHomeModel(native,settings,providers,{id:"lab",...settings}),opus);
});

test("provider defaults require an available model and access in the destination project",()=>{
  const model={instanceId:"p",model:"standard"};
  const p={enabled:true,instanceId:"p",models:[{slug:"first"},{slug:"standard"}]};
  const native={
    drafts:{getState:()=>({})},providerEnabled:(_,id,p)=>id!=="blocked" && p.enabled,
    projectSettings:settings=>({settings}),providerModel:()=>model,
    threadModel:({defaultSelection})=>({selection:defaultSelection})
  };
  assert.equal(newHomeModel(native,{},[p]),model);
  assert.equal(newHomeModel(native,{},[p],{id:"blocked"}),null);
  assert.equal(newHomeModel(native,null,[p]),null);
  for (const patch of [{enabled:false},{status:"unavailable"},{installed:false},{auth:{status:"unauthenticated"}},
    {modelsRetained:true},{supportedRuntimeModes:["plan"]},{models:[{slug:"standard",disabled:true}]}])
    assert.equal(newHomeModel(native,{},[{...p,...patch}]),null);
});

test("only a report id plus the correct envelope changes the rendered author", () => {
  const event = {kind:"completed",threadId:"a",environmentId:"env",title:"Work"};
  const view = {text:tools.formatWatchReport([event]),attribution:null};
  const report = {id:"home-report:abc"};
  assert.equal(showReport({id:"user"},view),view);
  assert.equal(showReport(report,{...view,text:"hi"}).homeReport,undefined);
  const output = showReport(report,view);
  assert.equal(output.attribution,"t3code");
  assert.equal(output.text,"- Completed: [Work](t3-thread://v2/env/a) on env");
  assert.match(view.text,/threadId a/);
});

const owner = "home:123";
const source = {createdBy:"agent",creationSource:"mcp"};
const first = {...source,role:"user",senderThreadId:owner};
test("launch attribution requires the first actual agent message and the right environment",()=>{
  const match = (m,where="a") => fromHome({messages:[m,first]},"a",owner,where);
  assert.equal(match(first),true);
  assert.equal(match({...first,createdBy:"user"}),false);
  assert.equal(match({...first,creationSource:"web"}),false);
  assert.equal(match({...first,senderThreadId:"other"}),false);
  assert.equal(match(first,"b"),false);
  const remote = {...first,senderThreadId:undefined,linkedSender:{environmentId:"a",threadId:owner}};
  assert.equal(match(remote,"b"),true);
  assert.equal(match(remote,"a"),false);
  assert.equal(match({...remote,linkedSender:{environmentId:"b",threadId:owner}},"b"),false);
});

function shell(id,extra={}) {
  return {id,environmentId:"env",title:id,source,createdAt:new Date().toISOString(),
    latestRun:{status:"completed",runId:"run",completedAt:new Date().toISOString()},...extra};
}
const tick = () => new Promise(resolve=>setImmediate(resolve));
async function setup(initial = []) {
  const calls=[],errors=[],handles=new Set(),probes=[];
  let home = {threadId:owner,since:new Date().toISOString(),watchAll:false,watches:[]};
  const thread = {id:owner,runtimeMode:"full-access",interactionMode:"default"};
  const data = {connected:["env"],threads:initial,snapshot:{}};
  const stub = {
    env:"env",locks:null,current:()=>home,load:()=>home,paused:()=>false,tools,
    active:()=>thread,
    native:{summaries:{connectedEnvironmentIdsAtom:"connected"},shells:{threadShellsAtom:"threads"},
      detail:{quietThreadAtom:({threadId})=>threadId},threadCommands:{snapshotAtom:()=>"snapshot",startTurn:"start"}},
    registry:{get:k=>data[k],subscribe:(k,cb)=>{probes.push(k);data[k+"Callback"]=cb;return ()=>delete data[k+"Callback"];}},
    timer:(f,ms)=>{const h={f,ms}; handles.add(h);return h;},cancel:h=>handles.delete(h),
    save:value=>{home=value;reporter.update();},warn:e=>errors.push(e),
    run:async(op,msg)=>{assert.equal(op,"start"); calls.push(msg); if(data.fail) throw Error("failed");}
  };
  const reporter=createReporter(stub);
  await tick();
  return {data,probes,errors,calls,handles,stub,...reporter,
    async change(threads){data.threads=threads; reporter.update();await tick();},
    async fire(ms=1500){
      const h = [...handles].find(x=>x.ms===ms);
      assert.ok(h,"expected a pending timer for "+ms);
      handles.delete(h);
      await h.f();
      await tick();
    }};
}

test("skip historical chats, route fast launches once, batch and retry with stable ids",async()=>{
  const old = shell("old");
  const s=await setup([old]);
  for(const id of ["A","B"]) s.data[id]={projection:{messages:[first]}};
  const rows=[old,shell("A"),shell("B"),shell("human",{source:{createdBy:"user"}})];
  await s.change(rows);
  assert.deepEqual(s.probes,["A","B"]);
  assert.equal(s.stub.current().watches.length,2);
  s.data.fail=true;
  await s.fire();
  s.data.fail=false;
  await s.fire(5000);
  assert.equal(s.calls.length,2);
  assert.deepEqual(s.calls[0],s.calls[1]);
  assert.equal(s.calls[0].threadId,owner);
  assert.match(s.calls[0].message.messageId,/^home-report:/);
  assert.equal(s.calls[0].message.text.match(/Completed:/g).length,2);
  await s.change([...rows]);
  assert.equal(s.handles.size,0);
  assert.deepEqual(s.errors,[]);
  s.dispose();
});

test("release short-lived probes, ignore other senders, never send for a removed watch",async()=>{
  const s=await setup();
  s.data.other={projection:{messages:[{...first,senderThreadId:"stranger"}]}};
  await s.change([shell("mine"),shell("other"),shell("empty")]);
  s.data.mine={projection:{messages:[first]}};
  s.data.mineCallback();
  await tick();
  assert.deepEqual(s.stub.current().watches.map(w=>w.threadId),["mine"]);
  await s.fire(12000);
  assert.equal(s.data.emptyCallback,undefined);
  s.stub.save({...s.stub.current(),watches:[]});
  await tick();
  await s.fire();
  assert.equal(s.calls.length,0);
  s.dispose();
});

test("pause for Home's own question and drop batches when Home changes",async()=>{
  const s=await setup();
  s.data.A={projection:{messages:[first]}};
  const row=shell("A");
  await s.change([row]);
  s.stub.active().hasPendingUserInput=true;
  await s.fire();
  assert.equal(s.calls.length,0);
  s.stub.active().hasPendingUserInput=false;
  await s.change([row]);
  s.stub.save({...s.stub.current(),threadId:"home:replacement"});
  await s.fire();
  assert.equal(s.calls.length,0);
  s.dispose();
});

test("disposal cancels new work and queued reports",async()=>{
  const s=await setup();
  s.data.A={projection:{messages:[first]}};
  await s.change([shell("A"),shell("B")]);
  assert.equal(s.handles.size,2);
  s.dispose();
  assert.equal(s.handles.size,0);
  assert.equal(s.data.BCallback,undefined);
  assert.equal(s.calls.length,0);
});