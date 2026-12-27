"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {DatabaseSync}=require("node:sqlite");
const {randomBytes}=require("node:crypto");
const {spawn}=require("node:child_process");
const {once}=require("node:events");
const {openStore,execute,importLegacy}=require("../src/tools/home-store.cjs");
const {createTaskStore}=require("../src/theo/store-bridge.cjs");
const {createWork,request}=require("../src/theo/work.cjs");
const threadId="home:current";
const now=Date.now(), day=86400000;
function temp(t) {
  const t3=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"home-sql-"));
  t.stores=[];
  t.after(()=>{
    for (const db of t.stores) db.close();
    fs.rmSync(t3,{recursive:true,force:true});
  });
  return {t3,homeId:"abc",env:"local"};
}
function task(n,status="done",at=now-31*day) {
  return {id:"legacy:"+n,threadId,status,at,origin:"historic",title:"Title "+n,legacy:{versions:1},
    history:[{user:"v1",summary:"工作 "+n,at}],summary:"excerpt",pending:""};
}
function open(t,scope) {
  const db=openStore(scope);
  t.stores.push(db);
  return (r,at=now)=>execute(db,r,at);
}

test("30-day archive cutoff, stable paging, multi-field search and isolation from the model",t=>{
  const scope=temp(t);
  const cards=Array.from({length:64},(_,i)=>task(i));
  cards.push(task(65,"done",now-30*day),task(66,"done",now-30*day+1),task(67,"paused"));
  importLegacy({...scope,cards,apply:true});
  const op=open(t,scope);
  const recent=op({op:"list"});
  assert.equal(recent.archived,65);
  assert.equal(recent.expires,now+1);
  assert.deepEqual(recent.cards.map(c=>c.id),["legacy:66","legacy:67"]);
  const turn={user:"new",summary:"reply"};
  assert.doesNotMatch(request(recent.cards,turn).prompt,/historic|excerpt|Title/);
  assert.equal(op({op:"list"},now+1).archived,66);
  const pages=[0,30,60].map(offset=>op({op:"archive",offset}));
  assert.deepEqual(pages.map(p=>p.cards.length),[30,30,5]);
  assert.equal(new Set(pages.flatMap(p=>p.cards.map(c=>c.id))).size,65);
  assert.equal(op({op:"archive",query:"工作 65"}).cards[0].id,"legacy:65");
  assert.equal(op({op:"archive",query:"tItLe"}).total,65);
  assert.equal(op({op:"archive",query:"%' OR 1=1"}).total,0);
  assert.equal(op({op:"archive",query:"#1"}).cards.some(c=>c.number===1),true);
  assert.throws(()=>op({op:"archive",offset:-1}));
  assert.equal(op({op:"resume",id:"legacy:65",rev:1}).id,null);
  assert.equal(op({op:"resume",id:"legacy:67",rev:1}).cards[0].status,"discussion");
});

test("manual decisions win over late classifiers or stale windows, receipts survive restart",t=>{
  const scope=temp(t), first=open(t,scope), second=open(t,scope);
  const {cards:[card]}=first({op:"track",threadId,title:"測試"});
  const ref={threadId,runId:"r1"};
  assert.equal(first({op:"claim",...ref}).claimed,true);
  assert.equal(second({op:"claim",...ref}).claimed,false);
  second({op:"pause",id:card.id,rev:1});
  second({op:"resume",id:card.id,rev:2});
  assert.equal(first({op:"accept",id:card.id,rev:1}).id,null);
  const change={id:card.id,rev:1,status:"review",user:"edit",summary:"done",pending:""};
  const stale=first({op:"apply",...ref,at:now,rows:[change]});
  assert.equal(stale.cards[0].status,"discussion");
  assert.equal(stale.cards[0].rev,3);
  assert.throws(()=>first({op:"apply",...ref,at:now,rows:[{...change,rev:3},{...change,status:"done"}]}));
  assert.equal(second({op:"list"}).cards[0].rev,3);
  second({op:"accept",id:card.id,rev:3});
  const other=open(t,scope);
  assert.equal(other({op:"claim",...ref}).claimed,false);
  assert.equal(other({op:"apply",...ref,at:now,rows:[{...change,rev:4}]}).cards[0].status,"done");
  assert.equal(open(t,{...scope,homeId:"other"})({op:"list"}).cards.length,0);
  assert.throws(()=>openStore({...scope,homeId:"../a"}));
});

test("v1 interrupted transfer replays by identity once, preserving receipts, tasks and original data",async t=>{
  const scope=temp(t), run=open(t,scope);
  const cards=Array.from({length:28},(_,n)=>({...task(n,"discussion",now),id:"orig-"+n,number:n+1,summary:"測".repeat(1800)}));
  const receipts=[JSON.stringify([threadId,"old"])];
  const raw=JSON.stringify({cards,receipts});
  let calls=0, reads=0, broken=true;
  const opt={...scope,threadId,storage:{getItem(){reads++;return raw;}},store:async req=>{
    calls++;
    if (broken && req.op==="seed" && req.last) throw Error("disconnected");
    return run(req);
  }};
  const work=createWork(opt);
  assert.equal(await work.load(),false);
  assert.ok(work.error());
  assert.equal(work.list().length,0);
  assert.equal(run({op:"list"}).seeded,false);
  assert.ok(run({op:"list"}).cards.length>0);
  broken=false;
  await work.retry();
  assert.equal(work.list().length,28);
  assert.equal(work.list()[0].number,28);
  assert.equal(work.error(),"");
  assert.equal(run({op:"claim",threadId,runId:"old"}).claimed,false);
  const count=calls;
  for (let i=0;i<100;i++) await work.load();
  assert.equal(calls,count);
  await work.accept(cards[0].id);
  const next=createWork(opt);
  await next.load();
  assert.equal(reads,2);
  assert.equal(next.list().find(c=>c.number===1).status,"done");
  assert.equal(JSON.parse(raw).cards[0].status,"discussion");
  work.dispose();next.dispose();
});

test("CLI-first import never takes over a v1 Home task number",t=>{
  const scope=temp(t);
  importLegacy({...scope,cards:[task(1),task(2)],apply:true});
  const send=open(t,scope);
  const cards=[1,2].map(n=>({...task(n,"discussion"),id:"local"+n,number:n}));
  send({op:"seed",cards,receipts:[],last:true});
  assert.equal(send({op:"list"}).cards.find(c=>c.id==="local1").number,1);
  assert.equal(send({op:"list"}).cards.find(c=>c.id==="local2").number,2);
  assert.equal(send({op:"archive"}).total,2);
});

test("storage retry survives model changes and archive failures stay in their own view",async t=>{
  const send=open(t,temp(t));
  let connected=false;
  const work=createWork({env:"local",homeId:"abc",threadId,storage:{getItem:()=>null},store:r=>{
    if (!connected) throw Error("offline");
    return send(r);
  }});
  assert.equal(await work.load(),false);
  await work.observe({thread:{id:threadId},runs:[],messages:[]});
  assert.ok(work.error());
  assert.ok(work.canRetry());
  connected=true;
  assert.equal(await work.retry(),true);
  await assert.rejects(work.archive("",-1));
  assert.equal(work.error(),"");
  assert.deepEqual(await work.archive("",0),{cards:[],total:0});
  work.dispose();
});

test("renderer round-trips a multi-part response through the installed Node helper, checking ownership and cleanup",async t=>{
  const scope=temp(t);
  const dir=path.join(scope.t3,"my-t3-frontend","runtime","tools");
  const nativeDir=path.join(scope.t3,"userdata");
  fs.mkdirSync(dir,{recursive:true});
  fs.mkdirSync(nativeDir);
  fs.writeFileSync(path.join(nativeDir,"environment-id"),scope.env);
  const script=path.join(dir,"home-store.cjs");
  fs.copyFileSync(path.join(__dirname,"../src/tools/home-store.cjs"),script);
  const meta=new DatabaseSync(path.join(nativeDir,"statev2.sqlite"));
  meta.exec("CREATE TABLE orchestration_v2_projection_threads(project_id,thread_id,deleted_at,archived_at)");
  meta.prepare("INSERT INTO orchestration_v2_projection_threads VALUES(?,?,NULL,NULL)").run(scope.homeId,threadId);
  meta.close();
  const cards=Array.from({length:100},(_,n)=>({...task(n,"paused"),summary:randomBytes(470).toString("base64")}));
  importLegacy({...scope,cards,apply:true});
  const native={runtime:{dir,environment:scope.env},canOperate:()=>true,
    skillTerminal:{open:"open",write:"write",close:"close"},files:{readFile:"read"}};
  let input,child,done,parts=0,opened=0;
  async function run(op,arg) {
    if (op==="open") { input=arg.env; opened++; return; }
    if (op==="read") {
      const f=path.join(dir,arg.relativePath);
      if (!fs.existsSync(f)) return {exists:false};
      parts++;
      return {exists:true,contents:fs.readFileSync(f,"utf8")};
    }
    if (op==="close") {
      assert.equal(arg.deleteHistory,true);
      assert.equal((await done)[0],0);
      return;
    }
    if (arg.data==="\r") return child.stdin.write(arg.data);
    assert.equal(arg.data,'node "' + script.replaceAll("\\","/") + '" '+arg.terminalId+"\r");
    child=spawn(process.execPath,[script,arg.terminalId],{env:{...process.env,...input},windowsHide:true,stdio:["pipe","ignore","ignore"]});
    done=once(child,"exit");
  }
  const make=(env=scope.env,id=threadId)=>createTaskStore(native,run,env,scope.homeId,id);
  await assert.rejects(make("remote")({op:"list"}));
  native.canOperate=()=>false;
  await assert.rejects(make()({op:"list"}));
  assert.equal(opened,0);
  native.canOperate=()=>true;
  await assert.rejects(make(scope.env,"home:other")({op:"list"}));
  const store=make();
  const title='中文 🧪 "$env:USERNAME" && exit';
  const result=await store({op:"track",threadId,title});
  assert.equal(result.cards.length,101);
  assert.equal(result.cards[0].title,title);
  assert.equal(result.cards[1].summary,cards.at(-1).summary);
  assert.ok(parts>=3);
  assert.deepEqual(fs.readdirSync(dir),["home-store.cjs"]);
});

test("reimport skips manually accepted cards and leaves the original database byte-for-byte unchanged",t=>{
  const scope=temp(t), cards=[task(1,"paused"),task(2)];
  const {file}=importLegacy({...scope,cards,apply:true});
  const send=open(t,scope);
  send({op:"accept",id:cards[0].id,rev:1});
  const before=fs.readFileSync(file);
  const second=importLegacy({...scope,cards,apply:true});
  assert.equal(second.skipped,2);
  assert.equal(second.added,0);
  assert.equal(second.backup,undefined);
  assert.deepEqual(fs.readFileSync(file),before);
  assert.equal(send({op:"list"}).cards[0].status,"done");
});
