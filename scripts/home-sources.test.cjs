"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {memoryCatalog,chooseSource,rememberLaunches}=require("../src/theo/sources.cjs");
const {readMemories,createMemoryIndex}=require("../src/theo/memory.cjs");

const project=(id,workspaceRoot,extra={})=>({id,title:id,workspaceRoot,environmentId:"local",...extra});
const makeHome=(id,path)=>({id,name:id,threadId:"home:"+id,projectId:id,path,watches:[]});
function fixture() {
  const a=makeHome("work","D:/Project"), b=makeHome("private","D:/Private");
  const trackedFolders=[
    {name:"App alias",path:"C:/Repo/App"},
    {name:"Child",path:"D:/Project/Child",discovered:true},
    {name:"Not a child",path:"D:/Projects/Other",discovered:true},
    {path:"D:/Private"}, {path:"D:/scratch"}, {path:"D:/Project"},
  ];
  const projects=[project(a.id,a.path,{trackedFolders}),project(b.id,b.path),
    project("App","c:\\repo\\APP\\"),project("Lib","D:/Lib"),
    project("Temp","D:/scratch"),project("Scratch","D:/tmp",{isScratch:true}),
    project("Guest","C:/User/.t3/scratch"),project("Default","C:/User/.t3/home"),
    project("Remote","D:/Else",{environmentId:"remote"}),project("Old","D:/Old",{archivedAt:1}),
    project("Deleted","D:/Gone",{deletedAt:1}),project("Invalid","../relative")];
  const config={homeDirectory:"C:\\User",scratchWorkspaceRoot:"D:/scratch"};
  const catalog=(home=a)=>memoryCatalog(home,[a,b],projects,"local",config);
  const row=(home,name)=>catalog(home).rows.find(r=>r.name===name);
  return {a,b,projects,catalog,row};
}
const names=catalog=>catalog.folders.map(f=>f.name);
const launch=(projectId,extra={})=>({environmentId:"local",id:"child",projectId,
  source:{createdBy:"agent",creationSource:"mcp"},...extra});
const watch=()=>({reason:"launched",threadId:"child",environmentId:"local"});

test("Home deduplicates native links, excludes other Homes, scratch and nonlocal entries",()=>{
  const {a,b,catalog}=fixture();
  assert.deepEqual(catalog().rows.map(r=>[r.name,r.kind,r.enabled]),[
    ["App alias","tracked",true],["Child","discovered",true],["Lib","available",false]]);
  assert.deepEqual(names(catalog(b)),[]);
  assert.deepEqual(names(catalog({...a,path:"D:/moved"})),[]);
  assert.deepEqual(names(catalog({...a,projectId:"not-a-project"})),[]);
});

test("source selection survives a restart, stays scoped to one Home and fails closed after a project moves",()=>{
  const {a,b,projects,catalog,row}=fixture();
  const app=row(a,"App alias"), lib=row(a,"Lib");
  assert.equal(chooseSource(a,catalog(),app,false),true);
  assert.equal(chooseSource(a,catalog(),lib,true),true);
  const restart=JSON.parse(JSON.stringify(a));
  assert.deepEqual(names(catalog(restart)),["Child","Lib"]);
  assert.equal(row(restart,"Lib").kind,"manual");
  assert.deepEqual(names(catalog(b)),[]);
  assert.equal(row(b,"App").enabled,false);
  assert.equal(chooseSource(b,catalog(b),row(b,"App"),true),true);
  assert.deepEqual(names(catalog(b)),["App"]);
  assert.deepEqual(names(catalog()),["Child","Lib"]);
  projects.find(p=>p.id==="Lib").workspaceRoot="D:/new-lib";
  assert.deepEqual(names(catalog()),["Child"]);
  assert.equal(chooseSource(a,catalog(),lib,true),false);
  projects.push(project("Replacement","D:/Lib"));
  assert.deepEqual(names(catalog()),["Child"]);
});

test("a local launch survives unwatching, but hiding it overrides future launches and linked folders",()=>{
  const {a,projects,catalog,row}=fixture();
  const check=()=>rememberLaunches(a,catalog(),"local",()=>launch("Lib"));
  a.watches.push(watch());
  assert.equal(check(),true);
  assert.equal(check(),false);
  a.watches=[];
  assert.equal(row(a,"Lib").kind,"launched");
  assert.deepEqual(names(catalog()),["App alias","Child","Lib"]);
  chooseSource(a,catalog(),row(a,"Lib"),false);
  a.watches.push(watch());
  assert.equal(check(),true);
  assert.equal(a.memoryProjects.length,1);
  projects[0].trackedFolders.push({path:"d:\\LIB\\",name:"Linked library"});
  assert.deepEqual(names(catalog()),["App alias","Child"]);
  chooseSource(a,catalog(),row(a,"Linked library"),true);
  assert.equal(row(a,"Linked library").enabled,true);
  projects[0].trackedFolders.pop();
  assert.equal(row(a,"Lib").enabled,true);
});

test("watch-all, manual watches and unrelated, invalid or child shells never opt a project in",()=>{
  const {a,catalog}=fixture();
  a.watchAll=true;
  const check=t=>rememberLaunches(a,catalog(),"local",()=>t);
  assert.equal(check(launch("Lib")),false);
  for (const extra of [{reason:"requested"},{environmentId:"remote"},{reason:undefined}]) {
    a.watches=[{...watch(),...extra}];
    assert.equal(check(launch("Lib")),false);
  }
  for (const extra of [{environmentId:"remote"},{id:"home:other"},{archivedAt:"now"},{deletedAt:1},
    {lineage:{relationshipToParent:"subagent"}},{source:{createdBy:"user"}},{source:null},
    {projectId:"private"},{projectId:"Temp"},{projectId:"Remote"}]) {
    a.watches=[watch()];
    check(launch("Lib",extra));
    assert.equal(a.memoryProjects,undefined);
  }
});

test("Claude reads only selected native sources, guarding collisions even for unchecked projects",async()=>{
  const {a,catalog,row,projects}=fixture();
  chooseSource(a,catalog(),row(a,"Child"),false);
  const reads=[];
  async function load() {
    const {folders,excludedFolders}=catalog();
    return readMemories({provider:"claude",sources:[a,...folders],excludedFolders,
      listEntries:async({cwd})=>{reads.push(cwd);return {entries:[]};}});
  }
  await load();
  assert.deepEqual(reads.sort(),["~/.claude/projects/C--Repo-App/memory","~/.claude/projects/D--Project/memory"]);
  projects.push(project("Collision","C:/Repo-App"));
  reads.length=0;
  const result=await load();
  assert.match(result[1].error,/Multiple project paths/);
  assert.deepEqual(reads,["~/.claude/projects/D--Project/memory"]);
});

test("hiding a source keeps unread receipts without copying note bodies",()=>{
  const {a,catalog,row}=fixture(), seen=new Map();
  const index=createMemoryIndex({store(k,v){if (v) seen.set(k,v); return seen.get(k);}});
  const entries=[];
  function read() {
    const {hiddenFolders,folders}=catalog();
    return index({environmentId:"local",agent:{...a,hiddenFolders},thread:{provider:"codex"}},
      [a,...folders].map(f=>({...f,entries:f.name==="App alias"?entries:[]})));
  }
  read();
  entries.push({id:"new",path:"one.md",title:"Invisible text",body:"private content"});
  assert.equal(read().rows[0].unread,true);
  chooseSource(a,catalog(),row(a,"App alias"),false);
  assert.equal(read().rows.length,0);
  assert.doesNotMatch(JSON.stringify([...seen]),/Invisible text|private content/);
  chooseSource(a,catalog(),row(a,"App alias"),true);
  assert.equal(read().rows[0].unread,true);
});

test("hiding a linked project follows its native id when it moves and its original folder through aliases",()=>{
  const {a,catalog,row,projects}=fixture();
  assert.equal(chooseSource(a,catalog(),row(a,"App alias"),false),true);
  projects.find(p=>p.id==="App").workspaceRoot="D:/App-moved";
  a.watches.push(watch());
  assert.equal(rememberLaunches(a,catalog(),"local",()=>launch("App")),true);
  assert.deepEqual(names(catalog()),["Child"]);
  assert.equal(row(a,"App").enabled,false);
  assert.equal(chooseSource(a,catalog(),row(a,"App"),true),true);
  assert.deepEqual(names(catalog()),["Child","App"]);
  assert.equal(row(a,"App alias").enabled,false);
});
