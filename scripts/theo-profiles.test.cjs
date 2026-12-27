"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {folder,readHomes}=require("../src/theo/home.cjs");
const {rulesFor}=require("../src/theo/rules.cjs");
const {ordered}=require("../src/theo/tasks.cjs");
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

test("task list orders approval before live work, completed chats remain navigable, title search includes links",()=>{
  const links=[{threadId:"w",environmentId:"peer",title:"Test import",status:shellStatus({hasPendingApprovals:true})},
    {threadId:"x",environmentId:"peer",title:"Finished",status:shellStatus({runtime:null})}];
  const cards=[{title:"A",number:1,status:"paused"},{title:"B",number:2,status:"discussion"}];
  assert.deepEqual(ordered(cards,links).map(x=>x.status),["approval","discussion","paused","ready"]);
  assert.equal(ordered(cards,links,"#2")[0].title,"B");
  assert.equal(ordered(cards,links,"import")[0].environmentId,"peer");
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
