"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {DatabaseSync}=require("node:sqlite");
const {execFile}=require("node:child_process");
const invoke=require("node:util").promisify(execFile);
const {openStore,execute}=require("../src/tools/home-store.cjs");
const {createWork}=require("../src/theo/work.cjs");
const {ruleFiles}=require("../src/theo/rules.cjs");

const threadId="home:current", homeId="project", env="local";
const selected={provider:"codex",model:"gpt-6-luna"};
const request="請替範例程式開一張待驗收卡，等我下週試用。";
const action=["review","範例程式試用",request];
const output={updates:[],additions:[]};
const proposal={quote:"U1",summary:["A1"],needsUser:false,pending:[]};

// Same installed command, current folder, T3 projections, renderer and
// separate SQLite connections as Desktop. Only the external model is stubbed.
async function lab(t) {
  const t3=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"desk-task-"));
  const cwd=path.join(t3,"工作 目錄"), dir=path.join(t3,"my-t3-frontend","runtime","tools");
  const data=path.join(t3,"userdata");
  for (const file of [cwd,dir,data]) fs.mkdirSync(file,{recursive:true});
  fs.writeFileSync(path.join(data,"environment-id"),env);
  for (const file of ["tools/home-store.cjs","tools/home-task.cjs","theo/work.cjs"])
    fs.copyFileSync(path.join(__dirname,"../src",file),path.join(dir,path.basename(file)));
  let agents="<!-- t3-home:start -->\r\nold\r\n<!-- t3-home:end -->\r\n## My notes\r\n";
  const rules=ruleFiles({dir,cwd,validate(){},overlay(){},files:{readFile:"read",writeFile:"write"},
    run:async(op,file)=>op==="read" ? {contents:agents} : agents=file.contents});
  await rules.refresh();
  assert.ok(agents.endsWith("\r\n## My notes\r\n"));
  const file=agents.match(/node "([^"]+\/home-task\.cjs)"/)[1];
  assert.equal(path.resolve(file),path.resolve(dir,"home-task.cjs"));
  const native=new DatabaseSync(path.join(data,"statev2.sqlite"));
  const db=openStore({t3,env,homeId});
  const windows=[];
  t.after(()=>{
    for (const w of windows) w.dispose();
    db.close();native.close();
    fs.rmSync(t3,{recursive:true,force:true,maxRetries:6});
  });
  const thread={id:threadId,projectId:homeId};
  native.exec("CREATE TABLE projection_projects(project_id,workspace_root,deleted_at,archived_at);"+
    "CREATE TABLE orchestration_v2_projection_threads(thread_id,project_id,payload_json,archived_at,deleted_at,interaction_mode,runtime_mode,active_provider_thread_id);"+
    "CREATE TABLE orchestration_v2_projection_runs(thread_id,run_id,status,completed_at,provider_thread_id,payload_json);"+
    "CREATE TABLE orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,payload_json)");
  native.prepare("INSERT INTO projection_projects VALUES(?,?,null,null)").run(homeId,cwd);
  native.prepare("INSERT INTO orchestration_v2_projection_threads VALUES(?,?,?,null,null,'default','full-access','p')")
    .run(threadId,homeId,JSON.stringify(thread));
  const modelCalls=[],reads=[];
  let mode=selected, ordinal=0, run, messages, answer=output;
  const store=input=>{reads.push(input.op);return execute(db,input);};
  async function panel() {
    const work=createWork({env,homeId,threadId,store,storage:{getItem:()=>null},selection:()=>mode,
      classify:async input=>{modelCalls.push(JSON.parse(input.prompt.split("\n").at(-1)));return answer;}});
    windows.push(work);
    assert.equal(await work.load(),true);
    await work.observe({thread,runs:[],messages:[]});
    return work;
  }
  function add(text,extra={}) {
    const m={id:"u"+ordinal+"-"+messages.length,runId:run.id,threadId,role:"user",text,
      createdBy:"user",creationSource:"web",...extra};
    native.prepare("INSERT INTO orchestration_v2_projection_messages VALUES(?,?,?,?,0,?)")
      .run(m.id,threadId,run.id,m.role,JSON.stringify(m));
    messages.push(m);
  }
  const view=()=>structuredClone({thread,runs:[run],messages});
  async function step(text=request,extra) {
    messages=[];
    ordinal++;
    run={id:"run-"+ordinal,ordinal,threadId,status:"running",userMessageId:"u"+ordinal+"-0"};
    native.prepare("INSERT INTO orchestration_v2_projection_runs VALUES(?,?,'running',null,'p',?)")
      .run(threadId,run.id,JSON.stringify(run));
    add(text,extra);
    await Promise.all(windows.map(w=>w.observe(view())));
  }
  async function end(text="已補開工單，等待驗收。",status="completed") {
    run.status=status;
    run.completedAt=Date.now();
    native.prepare("UPDATE orchestration_v2_projection_runs SET status=?,completed_at=? WHERE run_id=?").run(status,run.completedAt,run.id);
    if (text) messages.push({id:"a"+ordinal,threadId,runId:run.id,role:"assistant",text});
    await Promise.all(windows.map(w=>w.observe(view())));
  }
  async function cli(args=action,id=threadId,folder=cwd) {
    const {stdout}=await invoke(process.execPath,[file,...args],{
      cwd:folder,windowsHide:true,env:{...process.env,T3CODE_THREAD_ID:id,T3CODE_MCP_SERVER:""}});
    return JSON.parse(stdout);
  }
  const work=await panel();
  return {work,panel,step,end,view,cli,store,native,db,add,t3,modelCalls,reads,
    mode:v=>mode=v,answer:v=>answer=v};
}

test("installed Home command and two open windows converge without any classifier call",async t=>{
  const s=await lab(t), other=await s.panel();
  await s.step();
  const results=await Promise.all([s.cli(),s.cli()]);
  assert.deepEqual(results.map(r=>r.number),[1,1]);
  assert.equal(results.filter(r=>r.replay).length,1);
  assert.ok(results.every(r=>r.title===action[1]));
  await assert.rejects(s.cli(["discussion",action[1],request]));
  await assert.rejects(s.cli([...action,"changed"]));
  await assert.rejects(s.cli(["review","Other title",request]));
  await s.end();
  for (const win of [s.work,other]) {
    assert.equal(win.list().length,1);
    const [card]=win.list();
    assert.equal(card.status,"review");
    assert.equal(card.title,action[1]);
    assert.equal(card.history.length,1);
    assert.equal(card.history[0].user,request);
    await win.observe(s.view());
  }
  assert.equal(s.modelCalls.length,0);
  assert.equal(s.work.error(),"");
  await assert.rejects(s.cli());
});

test("multiple clauses cover a whole request without consuming other user messages",async t=>{
  const s=await lab(t);
  await s.step("補開甲單，另開乙單。");
  await s.cli(["review","甲","補開甲單"]);
  await assert.rejects(s.cli(["review","丙","甲單，另"]));
  await s.cli(["decision","乙","另開乙單","請選版本"]);
  await s.end();
  assert.equal(s.modelCalls.length,0);
  assert.equal(s.work.list().length,2);
  const [a,b]=s.work.list().sort((x,y)=>x.number-y.number);
  assert.equal(b.pending,"請選版本");
  await s.step("把乙改為待驗收，調整匯出。");
  assert.equal((await s.cli(["review","#2","把乙改為待驗收"])).title,"乙");
  s.add("同步修正預覽。",{creationSource:"mobile"});
  s.answer({updates:[{id:b.id,...proposal}],additions:[
    {...proposal,title:"調整匯出"},{...proposal,title:"同步修正預覽",quote:"U2",summary:["A2"]}]});
  await s.end("匯出已交付。預覽已交付。");
  assert.equal(s.modelCalls.length,1);
  const [body]=s.modelCalls;
  assert.deepEqual(body.cards.map(c=>c.id),[a.id]);
  assert.deepEqual(body.excluded,["乙"]);
  assert.deepEqual(Object.values(body.user),["調整匯出。","同步修正預覽。"]);
  assert.equal(s.work.list().length,4);
  const edited=s.work.list().find(c=>c.id===b.id);
  assert.equal(edited.status,"review");
  assert.equal(edited.pending,"");
  assert.equal(edited.history.length,2);
  // Defense in depth, even a forged update with the newest revision.
  const data=s.store({op:"apply",runId:"run-2",threadId,ordinal:2,at:Date.now(),rows:[
    {id:b.id,rev:edited.rev,user:"調整匯出",summary:"x",pending:"",status:"discussion"},
    {title:"另一個標題",user:"把乙改為待驗收",summary:"x",pending:"",status:"discussion"}]});
  assert.equal(data.cards.find(c=>c.id===b.id).status,"review");
  assert.equal(data.cards.length,4);
});

test("a card confirmation cannot be reused under a different title in a mixed reply",async t=>{
  const s=await lab(t);
  await s.step("補一張範例驗收卡。請修正匯出。");
  await s.cli(["review","範例驗收","補一張範例驗收卡。"]);
  s.answer({...output,additions:[
    {...proposal,title:"換個名稱的驗收"},
    {...proposal,title:"匯出修正",summary:["A2"]},
  ]});
  await s.end("已補開 #1「範例驗收」。範例驗收的匯出 #10 修正完成。");
  assert.deepEqual(s.modelCalls[0].assistant,{A2:"範例驗收的匯出 #10 修正完成。"});
  assert.deepEqual(s.work.list().map(c=>c.title).sort(),["範例驗收","匯出修正"].sort());
  assert.equal(s.work.error(),"");
});

test("a late message in the same run is still classified once across windows",async t=>{
  const s=await lab(t);
  await s.panel();await s.step();
  await s.cli();
  s.add("另修正預覽。");
  s.answer({...output,additions:[{...proposal,title:"修正預覽"}]});
  await s.end("已交付預覽。");
  assert.equal(s.modelCalls.length,1);
  assert.deepEqual(s.modelCalls[0].user,{U1:"另修正預覽。"});
  assert.equal(s.store({op:"list"}).cards.length,2);
});

test("manual mode and interrupted runs refresh a cached panel without classifying or polling",async t=>{
  const s=await lab(t);
  s.mode(null);
  await s.step();
  await s.cli();
  await s.end();
  const [card]=s.work.list();
  assert.equal(card.status,"review");
  const n=s.reads.length;
  for (let i=0;i<10;i++) await s.work.observe(s.view());
  assert.equal(s.reads.length,n);
  s.mode(selected);
  await s.step("先討論");
  await s.cli(["discussion","#1","先討論","還有兩點"]);
  await s.end("","interrupted");
  assert.equal(s.work.list()[0].status,"discussion");
  assert.equal(s.work.list()[0].summary,"還有兩點");
  assert.equal(s.modelCalls.length,0);
});

test("failed or conflicting operations leave normal organization intact and paused/accepted cards untouched",async t=>{
  const s=await lab(t);
  await s.step();
  for (const args of [["done",...action.slice(1)],["decision",...action.slice(1)],
      ["review","#99",request],["review","new","not in this turn"],[...action,"token=something"]])
    await assert.rejects(s.cli(args));
  s.db.exec("CREATE TRIGGER fail BEFORE INSERT ON handled BEGIN SELECT RAISE(ABORT,'simulated disk error'); END");
  await assert.rejects(s.cli());
  s.db.exec("DROP TRIGGER fail");
  assert.equal(s.store({op:"list"}).cards.length,0);
  s.answer({...output,additions:[{...proposal,title:action[1]}]});
  await s.end();
  assert.equal(s.modelCalls.length,1);
  const [one]=s.work.list();
  for (const op of ["pause","accept"]) {
    await s.step();
    const editing=["discussion","#1",request];
    if(op==="pause") await s.cli(editing);
    const c=s.store({op:"list"}).cards[0];
    s.store({op,id:c.id,rev:c.rev});
    await assert.rejects(s.cli(editing));
    await assert.rejects(s.cli());
    await s.end();
    assert.equal(s.work.list()[0].status,op==="pause"?"paused":"done");
    assert.equal(s.work.list()[0].id,one.id);
  }
  assert.equal(s.modelCalls.length,2);
});

test("a failed second card keeps its request eligible and replays cannot undo manual changes",async t=>{
  const s=await lab(t);
  const rest="另一件工作需要更新索引。";
  await s.step(request+rest);
  await s.cli();
  await assert.rejects(s.cli(["discussion","#999",rest]));
  const [first]=s.store({op:"list"}).cards;
  s.store({op:"accept",id:first.id,rev:first.rev});
  await assert.rejects(s.cli());
  s.answer({updates:[{...proposal,id:first.id}],additions:[{...proposal,title:"更新索引"}]});
  await s.end("索引已更新。");
  assert.deepEqual(s.modelCalls.map(c=>c.user),[{U1:rest}]);
  assert.deepEqual(s.work.list().map(c=>c.status).sort(),["discussion","done"]);
  assert.equal(s.work.error(),"");
});

test("reject non-Home, wrong folder, stale session, non-human root, unrelated run and retired window",async t=>{
  const s=await lab(t);
  await s.step();
  await assert.rejects(s.cli(action,"some-thread"));
  await assert.rejects(s.cli(action,"home:other"));
  await assert.rejects(s.cli(action,threadId,s.t3));
  const db=s.native;
  for (const sql of [
    "UPDATE projection_projects SET archived_at=123",
    "UPDATE orchestration_v2_projection_threads SET interaction_mode='plan'",
    "UPDATE orchestration_v2_projection_threads SET active_provider_thread_id='other'",
    "UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.lineage.parentThreadId','parent')",
    "UPDATE orchestration_v2_projection_runs SET status='completed'",
    "UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.delegatedTaskId','child')",
    "UPDATE orchestration_v2_projection_messages SET run_id='elsewhere'",
    "UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.senderThreadId','peer')",
    "UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','agent')",
    "UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.scheduledTaskId','automatic')",
    "UPDATE orchestration_v2_projection_messages SET streaming=1",
  ]) {
    db.exec(sql);
    await assert.rejects(s.cli(),sql);
    db.exec("UPDATE projection_projects SET archived_at=NULL; "+
      "UPDATE orchestration_v2_projection_threads SET interaction_mode='default',active_provider_thread_id='p',payload_json=json_remove(payload_json,'$.lineage'); "+
      "UPDATE orchestration_v2_projection_runs SET status='running',payload_json=json_remove(payload_json,'$.delegatedTaskId'); "+
      "UPDATE orchestration_v2_projection_messages SET run_id='run-1',streaming=0,payload_json=json_remove(json_set(payload_json,'$.createdBy','user'),'$.scheduledTaskId','$.senderThreadId')");
  }
  await s.end();
  await s.step("別的事情");
  await assert.rejects(s.cli());
  await s.end();
  await s.step();
  s.store({op:"retire",threadId});
  assert.throws(()=>s.store({op:"list",threadId}),/Retired/);
  await assert.rejects(s.cli());
  assert.deepEqual(s.store({op:"list"}).cards,[]);
});

test("a queued old turn cannot downgrade a later explicit edit even when it claims the new revision",async t=>{
  const s=await lab(t);
  const card=await s.work.track(action[1]);
  const change={...output,updates:[{...proposal,id:card.id}]};
  const {promise,resolve}=Promise.withResolvers();
  s.answer(promise);
  await s.step("做第一件事");
  const first=s.end();
  await new Promise(done=>setImmediate(done));
  assert.equal(s.modelCalls.length,1);
  const second=s.step("舊的修改");
  const queued=s.end("已修改");
  const third=s.step();
  await s.cli();
  const receipt=s.end();
  s.answer(change);
  resolve(change);
  await Promise.all([first,second,queued,third,receipt]);
  assert.equal(s.modelCalls.length,2);
  assert.equal(s.work.list()[0].status,"review");
  assert.equal(s.work.list()[0].history.length,1);
  await s.step("再調整");
  await s.end("正在調整");
  assert.equal(s.modelCalls.length,3);
  assert.equal(s.work.list()[0].status,"discussion");
  assert.equal(s.work.list()[0].history[0].runId,"run-4");
});

test("the current words and the ones a running Home may still use both work, only a question needs the user",async t=>{
  const s=await lab(t);
  await s.step("記下匯出結果，另記版本選擇，再記舊寫法。");
  await s.cli(["update","匯出","記下匯出結果","已匯出三份範例。"]);
  await assert.rejects(s.cli(["needs-user","版本","另記版本選擇"]));
  await s.cli(["needs-user","版本","另記版本選擇","要用甲版還是乙版？"]);
  await s.cli(["discussion","舊寫法","再記舊寫法","仍可使用"]);
  await assert.rejects(s.cli(["constructor","其他","記舊"]));
  await s.end();
  const rows=Object.fromEntries(s.work.list().map(c=>[c.title,c]));
  assert.equal(rows["匯出"].status,"discussion");
  assert.equal(rows["匯出"].summary,"已匯出三份範例。");
  assert.equal(rows["版本"].status,"decision");
  assert.equal(rows["版本"].pending,"要用甲版還是乙版？");
  assert.equal(rows["舊寫法"].status,"discussion");
  assert.equal(s.modelCalls.length,0);
  assert.equal(s.work.outcome().detail,"explicit");
});
