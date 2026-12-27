"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { createWork } = require("../src/theo/work.cjs");
const { invoke, providerArgs, classify } = require("../src/theo/work-runner.cjs");

const { openStore, execute } = require("../src/tools/home-store.cjs");
const fs=require("node:fs"), path=require("node:path");
const root=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"home-work-"));
process.on("exit",()=>fs.rmSync(root,{recursive:true,force:true}));
let sequence=0;
const home = "home:alpha";
const selected = { provider:"codex", model:"gpt-6-luna" };
const empty = { updates:[], additions:[] };
const sample = { title:"修復翻譯", status:"review", quote:"U1", summary:["A1"], pending:[] };
function storage() {
  const values = new Map();
  return {dir:path.join(root,String(++sequence)),getItem:k=>values.get(k) || null, setItem:(k,v)=>values.set(k,v)};
}
function setup(options = {}) {
  const sent = [], warnings = [];
  const legacy=options.storage || storage();
  fs.mkdirSync(legacy.dir,{recursive:true});
  const store=async req=>{
    const db=openStore({t3:legacy.dir,env:options.env||"local",homeId:options.homeId||"A"});
    try { return execute(db,req); } finally { db.close(); }
  };
  const work = createWork({env:"local",homeId:"A",threadId:home,selection:()=>selected,
    storage:legacy, store, warn:e=>warnings.push(e.message),
    classify:async body=>{ sent.push(body); return {...empty,additions:[sample]}; },
    ...options,
  });
  return {work,sent,warnings};
}
function turn(ordinal, user="請修復翻譯。", reply="已交付翻譯修正。", threadId=home) {
  const id = "run-" + ordinal, userMessageId = "u-" + ordinal, messageId = "a-" + ordinal;
  const ref = {threadId,runId:id};
  return {
    thread:{id:threadId},
    runs:[{threadId,id,ordinal,status:"completed",userMessageId,completedAt:{epochMilliseconds:ordinal*1000}}],
    messages:[
      {...ref,id:userMessageId,role:"user",createdBy:"user",creationSource:"web",text:user},
      {...ref,id:messageId,role:"assistant",createdBy:"agent",text:reply},
    ],
    turnItems:[{...ref,messageId,type:"assistant_message",status:"completed",phase:"final_answer"}],
  };
}
const start = () => ({thread:{id:home},runs:[],messages:[],turnItems:[]});

test("Home observer ignores startup history, older pages and duplicates, including concurrent windows", async () => {
  const db = storage(), a = setup({storage:db}), b = setup({storage:db});
  for (const {work} of [a,b]) {
    await work.observe(turn(7));
    await work.observe(turn(3));
  }
  const current = turn(8);
  await Promise.all([a.work.observe(current),a.work.observe(structuredClone(current)),b.work.observe(current)]);
  assert.equal(a.sent.length + b.sent.length,1);
  assert.equal(a.work.list()[0].status,"review");
  assert.equal(a.work.list()[0].history[0].runId,"run-8");
  assert.equal(a.work.list()[0].at,8000);
  const fresh = setup({storage:db,threadId:"home:new"});
  await fresh.work.load();
  assert.equal(fresh.work.list()[0].title,sample.title);
  for (const opts of [{env:"remote"},{homeId:"B"}]) {
    const other=setup({storage:db,...opts});
    await other.work.load();
    assert.deepEqual(other.work.list(),[]);
  }
});

test("following a Home uses one lightweight request per new turn and never backfills after a pause", async () => {
  const { taskModels } = require("../src/theo/task-model.cjs");
  const catalog = taskModels(["codex","claudeAgent"].map(driver=>({instanceId:driver,driver,enabled:true,
    models:[{slug:driver==="codex"?"gpt-6-luna":"claude-haiku-5-5"}]})),true);
  let mode="follow", instance="codex";
  const {work,sent} = setup({selection:()=>catalog.resolve(mode,instance)});
  await work.observe(turn(1));
  await work.observe(turn(2));
  instance="claudeAgent";
  await work.observe(turn(2));
  await work.observe(turn(3));
  mode="off";
  await work.observe(turn(4));
  mode="follow";
  instance="missing";
  await work.observe(turn(5));
  instance="codex";
  await work.observe(turn(5));
  await work.observe(turn(6));
  assert.deepEqual(sent.map(({provider,model})=>[provider,model]),[
    ["codex","gpt-6-luna"],["claude","claude-haiku-5-5"],["codex","gpt-6-luna"],
  ]);
});

test("a run in progress on first paint may finish later, even with a delayed reply", async () => {
  const {work,sent} = setup();
  const running = turn(10);
  running.runs[0].status = "running";
  await work.observe(running);
  const streaming = turn(10);
  streaming.messages[1].streaming = true;
  await work.observe(streaming);
  assert.equal(sent.length,0);
  await work.observe(turn(10));
  assert.equal(sent.length,1);
});

test("skips other chats, reports, agent messages, automatic runs, commentary and trivial exchanges", async () => {
  const {work,sent} = setup();
  await work.observe(start());
  await work.observe(turn(1,undefined,undefined,"home:other"));
  let n = 2;
  for (const alter of [
    t=>{t.messages[0].id=t.runs[0].userMessageId="home-report:generated";},
    t=>t.messages[0].createdBy="agent",
    t=>t.messages[0].senderThreadId="other",
    t=>t.messages[0].scheduledTaskId="schedule",
    t=>t.messages[1].delegatedCompletion={},
    t=>t.runs[0].delegatedTaskId="child",
    t=>t.runs[0].status="failed",
    t=>t.turnItems[0].phase="commentary",
    t=>t.turnItems[0].delivery="async",
    t=>t.turnItems[0].parentItemId="other",
  ]) {
    const source = turn(n++);
    alter(source);
    await work.observe(source);
  }
  await work.observe(turn(n,"謝謝！","不客氣。"));
  assert.equal(sent.length,0);
});

test("manual fallback tracks the last human turn without requests and never reopens accepted cards", async () => {
  let model = null;
  const {work,sent} = setup({selection:()=>model});
  assert.equal((await work.track()),null);
  await work.observe(turn(4));
  const card = (await work.track());
  assert.equal(card.title,"請修復翻譯。");
  assert.equal((await work.track()).number,1);
  assert.equal((await work.pause(card.id)).status,"paused");
  assert.equal((await work.resume(card.id)).status,"discussion");
  assert.equal((await work.accept(card.id)).status,"done");
  assert.equal((await work.resume(card.id)),null);
  model = selected;
  await work.observe(turn(4));
  assert.equal(sent.length,0);
  await work.observe(turn(5));
  assert.equal(sent.length,1);
  assert.equal(work.list().length,1);
  assert.equal(work.list()[0].status,"done");
});

test("same goal updates by id, cites exact questions and evidence and retains bounded history", async () => {
  let result = {...empty,additions:[sample]};
  const {work} = setup({classify:async()=>result});
  await work.observe(start());
  await work.observe(turn(1));
  const {id} = work.list()[0];
  const change = {id,status:"decision",quote:"U1",summary:["A1"],pending:["A2"]};
  result = {...empty,updates:[change]};
  await work.observe(turn(2,"調整 UI","已有兩個方案。要 A 還是 B？"));
  const first = work.list()[0];
  assert.equal(first.pending,"要 A 還是 B？");
  assert.equal(first.status,"decision");
  result = {...empty,updates:[{...change,status:"review",pending:["resolved"]}]};
  for (let i=3;i<=14;i++) await work.observe(turn(i,"接受 A","已交付第 "+i+" 版。"));
  const next = work.list()[0];
  assert.equal(next.number,1);
  assert.equal(next.status,"review");
  assert.equal(next.pending,"");
  assert.equal(next.summary,"已交付第 14 版。");
  assert.equal(next.history.length,10);
  assert.equal(next.origin,"請修復翻譯。");
});

test("multiple independent goals, false deliveries and duplicate evidence", async () => {
  const {work} = setup({classify:async()=>({...empty,additions:[
    sample,{...sample,title:"翻譯第二份"},
    {...sample,title:"補文案",quote:"U2",summary:["U2"]},
    {...sample,title:"準備",quote:"U3",summary:["A2"]},
    {...sample,title:"虛構問題",quote:"U4",status:"decision",summary:[],pending:[]},
    {...sample,title:"無效",quote:"U19"},
  ]})});
  await work.observe(start());
  await work.observe(turn(1,"翻譯。補文案。準備。排程。","第一項已交付。我會做第三項。"));
  const rows = work.list().reverse();
  assert.deepEqual(rows.map(c=>c.status),["review","discussion","discussion","discussion"]);
  assert.deepEqual(rows.map(c=>c.number),[1,2,3,4]);
});

test("partial data stays local, no implicit retry or provider fallback after malformed output", async () => {
  const db = storage();
  let prompt, calls = 0;
  const {work,warnings} = setup({storage:db,selection:()=>({provider:"claude",model:"claude-haiku-5-5"}),
    classify:async body=>{ calls++; assert.equal(body.provider,"claude"); prompt = body.prompt; return {text:"not valid"}; }});
  await work.observe(start());
  const event = turn(1,"製作測試。\n<t3_context>private-context</t3_context>\ntoken=123456789",
    "成果在此。\n[Attached file stored on secret path]\nBearer abcdefg");
  event.turnItems.push({type:"command_execution",output:"secret-log"});
  await work.observe(event);
  await work.observe(structuredClone(event));
  assert.equal(calls,1);
  assert.equal(warnings.length,1);
  assert.ok(work.error());
  assert.doesNotMatch(prompt,/private-context|secret|123456789|abcdefg/);
  assert.doesNotMatch(JSON.stringify((await work.track())),/private-context|secret|123456789|abcdefg/);
});

test("accept, pause, disable, model changes and disposal invalidate outstanding work", async () => {
  for (const operation of ["accept","pause","disable","switch","dispose"]) {
    let finish, entered, model = selected;
    const pending = new Promise(resolve=>entered=resolve);
    const {work} = setup({selection:()=>model, classify:()=>new Promise(resolve=>{ finish=resolve; entered(); })});
    await work.observe(start());
    const card = (await work.track("改版"));
    const settling = work.observe(turn(1));
    await pending;
    if (operation === "disable") model=null;
    else if (operation === "switch") model={provider:"claude",model:"claude-haiku-5-5"};
    else await work[operation](card.id);
    finish({...empty,updates:[{id:card.id,status:"review",quote:"U1",summary:["A1"],pending:[]}]});
    await settling;
    assert.equal(work.list()[0].history.length,0);
  }
});

function cli() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = ()=>{child.stopped=true;};
  child.event = message=>child.stdout.write(JSON.stringify(message)+"\n");
  return child;
}
const body = {model:"gpt-6-luna",provider:"codex",prompt:"not shell text",schema:{type:"object"}};
test("Claude uses structured print with no tools, persistence or inherited customization", async () => {
  const request = {...body,provider:"claude",model:"claude-haiku-5-5"};
  const args = providerArgs(request);
  assert.equal(args[args.indexOf("--model")+1],"claude-haiku-5-5");
  assert.equal(args[args.indexOf("--effort")+1],"low");
  assert.ok(!providerArgs({...request,model:"claude-haiku-4-5"}).includes("--effort"));
  for (const flag of ["--safe-mode","--restricted","--no-session-persistence","--strict-mcp-config"])
    assert.ok(args.includes(flag));
  assert.equal(args[args.indexOf("--tools")+1],"");
  assert.equal(args.includes(body.prompt),false);
  assert.equal(args[args.indexOf("--max-turns")+1],"1");
  const child = cli(), output = invoke(request,child);
  const result = Buffer.from(JSON.stringify({subtype:"success",structured_output:{...empty,additions:[sample]}}));
  child.stdout.write(result.subarray(0,95));
  child.stdout.write(result.subarray(95));
  child.emit("close",0);
  assert.equal((await output).additions[0].title,sample.title);
  assert.ok(child.stopped);
});

test("Codex explicit isolation handshake precedes one tool-free request, fails closed otherwise", async () => {
  for (const mode of ["ok","old","other","unsafe","request","failed"]) {
    const child=cli(), sent=[];
    child.stdin.on("data",line=>sent.push(JSON.parse(line)));
    const output=invoke(body,child);
    child.event({id:1,result:{userAgent:"T3 Code/0."+(mode==="old"?172:180)+".0"}});
    {
      const {params} = sent[2];
      assert.equal(params.model,"gpt-6-luna");
      assert.equal(params.allowProviderModelFallback,false);
      assert.ok(params.isolatedDynamicTools && params.ephemeral);
      assert.deepEqual(params.environments,[]);
      assert.deepEqual(params.dynamicTools,[]);
      child.event({id:2,result:{isolatedDynamicTools:mode!=="old",thread:{id:"a",ephemeral:true,environments:[]},model:mode==="other"?"different":body.model,
        sandbox:{type:mode==="unsafe"?"dangerFullAccess":"readOnly"},approvalPolicy:"never"}});
    }
    if (["ok","request","failed"].includes(mode)) {
      assert.equal(sent[3].params.effort,"low");
      assert.equal(sent[3].params.input[0].text,body.prompt);
      child.event({id:3,result:{turn:{id:"turn"}}});
      const ref = {threadId:"a",turnId:"turn"};
      if (mode==="request") child.event({id:55,method:"item/commandExecution/requestApproval",params:ref});
      child.event({method:"item/completed",params:{...ref,item:{type:"agentMessage",text:JSON.stringify(empty)}}});
      child.event({method:"turn/completed",params:{...ref,turn:{id:"turn",status:mode==="failed"?"failed":"completed"}}});
    } else assert.doesNotMatch(JSON.stringify(sent),/not shell text/);
    if (mode==="ok") assert.deepEqual(await output,empty);
    else await assert.rejects(output);
    assert.ok(child.stopped);
  }
});

test("invalid provider or model selection fails before any CLI dispatch", async () => {
  for (const invalid of [{provider:"other"},{model:"--arg"},{model:"custom; cmd"},{schema:null},
    {model:"gpt-6.3-astra"},{provider:"claude",model:"claude-opus-5-6"},{model:"claude-haiku-5-5"}])
    await assert.rejects(classify({...body,...invalid}));
});

test("empty startup shells that hydrate older history do not dispatch", async () => {
  const {work,sent} = setup();
  await work.observe(start());
  const loaded = turn(40);
  loaded.runs[0].requestedAt = "2026-01-01T01:00:00Z";
  await work.observe(loaded);
  assert.equal(sent.length,0);
  assert.ok((await work.track()));
  const next = turn(41);
  next.runs[0].requestedAt = {epochMilliseconds:Date.now()};
  await work.observe(next);
  assert.equal(sent.length,1);
});

test("named manual tasks do not silently attach a prior unrelated exchange", async () => {
  const {work} = setup();
  await work.observe(turn(1));
  assert.deepEqual((await work.track("全新專案")).history,[]);
  assert.equal((await work.track()).history[0].user,"請修復翻譯。");
});
