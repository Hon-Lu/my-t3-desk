"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {folder,readHomes}=require("../src/theo/home.cjs");
const {rulesFor}=require("../src/theo/rules.cjs");
const {ordered,needsCount}=require("../src/theo/tasks.cjs");
const {shellStatus}=require("../src/theo/watch.cjs");
const {classifyLocal}=require("../src/theo/classify.cjs");

test("v1 Home adopts its existing session, launches and project without enabling classification",()=>{
  const previous={threadId:"home:1",projectId:"a",watches:[{threadId:"work"}],watchAll:true};
  const map=new Map([["my-t3:theo-home:v1:env",JSON.stringify(previous)]]);
  const load=env=>readHomes({getItem:k=>map.get(k)??null},env,"D:/Home");
  assert.deepEqual(load("env"),{selected:"a",homes:[{...previous,id:"a",name:"Home",path:"D:/Home"}]});
  assert.equal(load("other").homes.length,0);
  map.set("my-t3:homes:v2:env",JSON.stringify({selected:null,homes:[]}));
  assert.equal(load("env").homes.length,0);
  map.set("my-t3:homes:v2:env",JSON.stringify({homes:[{...previous,threadId:"project:work"}]}));
  assert.throws(()=>load("env"));
});

test("managed Home rules coexist with both personal files and keep line endings and BOM",()=>{
  const a="\uFEFF# User\r\nMy notes";
  const c="# Local\n@other.md\n";
  const next=rulesFor(a,c);
  assert.deepEqual(next.confirm,["AGENTS.md","CLAUDE.md"]);
  assert.ok(next.agents.startsWith(a+"\r\n"));
  assert.ok(!next.agents.replaceAll("\r\n","").includes("\n"));
  assert.equal(next.claude,c+"@AGENTS.md\n");
  assert.deepEqual(rulesFor(next.agents,next.claude),{...next,confirm:[]});
  assert.equal(rulesFor(null,"@./AGENTS.md\r\n").claude,"@./AGENTS.md\r\n");
  assert.throws(()=>rulesFor("<!-- t3-home:start -->",null));
});

test("drive-local folders accept spaces and Unicode, reject ambiguous or root paths",()=>{
  assert.equal(folder(" D:\\工作 專案\\ "), "D:/工作 專案");
  for (const value of ["","..","/","C:/","D:here","\\\\server\\share","D:/x/../home","C:/x./home","C:/x:y"]) {
    assert.throws(()=>folder(value),value);
  }
});

test("task list orders approval, idle, later and working, finished chats stay idle, title search includes links",()=>{
  const links=[{threadId:"w",environmentId:"peer",title:"Test import",at:3,status:shellStatus({hasPendingApprovals:true})},
    {threadId:"x",environmentId:"peer",title:"Finished",at:1,status:shellStatus({runtime:null})}];
  const cards=[{title:"A",number:1,status:"paused"},{title:"B",number:2,at:2,status:"discussion"}];
  assert.deepEqual(ordered(cards,links).map(x=>x.status),["approval","discussion","ready","paused"]);
  assert.deepEqual(ordered(cards,[...links,{threadId:"y",environmentId:"peer",title:"Live",status:"working"}]).map(x=>x.state),
    ["approval","discussion","ready","paused","working"]);
  assert.equal(ordered(cards,links,"#2")[0].title,"B");
  assert.equal(ordered(cards,links,"import")[0].environmentId,"peer");
});

test("a merged chat stays visible once it needs the user, whatever the user decided about its card",()=>{
  const chat=(threadId,status,at=1)=>({environmentId:"local",threadId,title:threadId,status,at});
  const card=(id,status,...ids)=>({id,title:id,number:1,status,at:5,threads:ids.map(threadId=>({environmentId:"local",threadId}))});
  const view=(cards,links,info)=>ordered(cards,links,"",{threads:c=>c.threads,info}).map(r=>[r.id.startsWith("[") ? r.threadId : r.id,r.state]);
  assert.deepEqual(view([card("a","discussion","x")],[chat("x","working")]),[["a","working"]]);
  assert.deepEqual(view([card("a","review","x")],[chat("x","ready")]),[["a","discussion"]]);
  assert.deepEqual(view([card("a","decision","x")],[chat("x","working")]),[["a","decision"]]);
  for (const status of ["approval","input","action","failed","limited","request"]) {
    assert.deepEqual(view([card("a","discussion","x")],[chat("x",status)]),[["a",status]]);
    for (const kept of ["paused","done"])
      assert.deepEqual(view([card("a",kept,"x")],[chat("x",status)]),[["x",status],["a",kept]]);
    // The count never drops below cards and chats counted separately.
    assert.equal(needsCount([card("a","decision","x")],[chat("x",status)],{threads:c=>c.threads}),2);
    assert.equal(needsCount([card("a","done","x")],[chat("x",status)],{threads:c=>c.threads}),1);
  }
  assert.deepEqual(view([card("a","paused","x")],[chat("x","working")]),[["a","paused"]]);
  // Quiet chats of a completed card stay away until they continue.
  assert.deepEqual(view([card("a","done","x")],[chat("x","ready",4)]),[["a","done"]]);
  assert.deepEqual(view([card("a","done","x")],[chat("x","ready",6)]),[["x","ready"],["a","done"]]);
  // An unwatched subagent is known only through the card.
  assert.deepEqual(view([card("a","done","child")],[],()=>({title:"Child",status:"failed",at:9})),[["child","failed"],["a","done"]]);
  assert.equal(needsCount([card("a","review")],[],{threads:c=>c.threads}),0);
  // Home itself being busy does not say which card it works on.
  assert.deepEqual(view([card("a","discussion","home:one")],[],()=>({status:"working"})),[["a","discussion"]]);
});

test("local classification does not execute on a remote environment or interpolate task text into a terminal",async()=>{
  const ops=[];
  const native={runtime:{environment:"local",dir:"D:/test/tools"},canOperate:()=>true,
    skillTerminal:{open:1,write:2,close:3},files:{readFile:4}};
  let id, seen=false;
  const run=async(op,input)=>{
    ops.push(op);
    if(op===1) {
      const data=JSON.parse(Object.values(input.env).join(""));
      assert.equal(data.request.prompt,"untrusted input");
      id=data.id;
    } else if(op===2) assert.doesNotMatch(input.data,/untrusted/);
    else if(op===4) {
      if (seen) return {exists:false};
      seen=true;
      return {exists:true,contents:JSON.stringify({id,value:{updates:[],additions:[]}})};
    }
  };
  await assert.rejects(classifyLocal(native,run,"other",{}));
  assert.deepEqual(ops,[]);
  assert.deepEqual(await classifyLocal(native,run,"local",{prompt:"untrusted input"}),{updates:[],additions:[]});
  assert.deepEqual(ops,[1,2,4,2,4,3]);
});
