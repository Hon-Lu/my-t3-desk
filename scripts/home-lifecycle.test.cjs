"use strict";

// Exercise the same controller used by the packaged renderer. No real
// profile, terminals, provider requests, navigation or model calls.
const test=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");
const fs=require("node:fs");
const path=require("node:path");
const source=fs.readFileSync(path.join(__dirname,"../src/theo/home.cjs"),"utf8");
const storageKey="my-t3:homes:v2:local";
const turn=()=>new Promise(done=>setImmediate(done));

function lab() {
  const entries=new Map(), calls=[], sessions=[], warnings=[];
  const model={enabled:true,instanceId:"codex",models:[{slug:"default",isDefault:true}]};
  const data={local:"local",connected:["local"],snapshot:{},projects:[],threads:[],
    config:new Map([["local",{homeDirectory:"D:/User",settings:{}}]]),providers:new Map([["local",[model]]])};
  let chain=Promise.resolve();
  const locks={request(key,fn){
    assert.equal(key,storageKey+":change");
    const action=chain.then(fn);
    chain=action.catch(()=>{});
    return action;
  }};
  const localStorage={getItem:k=>entries.get(k)??null,setItem:(k,v)=>entries.set(k,v)};
  function windowView(liveReporter=false,transfer) {
    const module={exports:{}}, frames=[], element=()=>({append(){},insertBefore(){},remove(){}});
    const state={};
    vm.runInNewContext(source,{module,crypto,Event,localStorage,navigator:{locks},console,setTimeout,
      window:new EventTarget(),MutationObserver:class {observe(){}},
      document:{documentElement:{lang:"en"},createElement:element,querySelector:s=>!transfer?null:s.startsWith("head > meta")?{content:transfer.id}:s.startsWith("head > script")?{dataset:{deskBuild:transfer.id}}:null},
      requestAnimationFrame:fn=>frames.push(fn)});
    const native={
      providerEnabled:(_,__,p)=>p.enabled,projectSettings:settings=>({settings}),
      providerModel:([p])=>({instanceId:p.instanceId,model:p.models[0].slug}),
      threadModel:({defaultSelection})=>({selection:defaultSelection}),
      runtime:{environment:"local"},canOperate:()=>true,primary:"local",summaries:{connectedEnvironmentIdsAtom:"connected"},
      present:{serverConfigsAtom:"config",providersByEnvironmentAtom:"providers"},drafts:{getState:()=>({})},
      shells:{threadShellsAtom:"threads"},projectAtoms:{projectsAtom:"projects"},
      files:{create:"project"},threadCommands:{create:"thread",snapshotAtom:()=>"snapshot",interruptTurn:"stop"},
      detail:{quietThreadAtom:({threadId})=>({get projection() { return {thread:{id:threadId},runs:[],subagents:data.subagents?.[threadId],messages:data.messages?.[threadId] || []}; }})},React:{useRef:()=>({current:{isConnected:true}}),
        useLayoutEffect:fn=>fn(),createElement(){}},toastManager:{add:v=>warnings.push(v.title)},
      registry:{get:k=>typeof k==="string" ? data[k] : k,subscribe:atom=>{
        const held=atom?.projection && data.held;
        if (held) held.push(atom);
        return ()=>{ if (held) held.splice(held.indexOf(atom),1); };
      }},
      command:async(registry,op,{input})=>{
        calls.push(op);
        const row={...input,environmentId:"local"};
        if(op==="project") data.projects.push({...row,id:input.projectId});
        if(op==="thread") data.threads.push({...row,id:input.threadId});
        return {_tag:"Success"};
      }
    };
    if (transfer) {
      native.runtime.dir="D:/T3/tools";
      native.files.readFile=arg=>arg.input;
      native.query=async(_,file)=>({_tag:"Success",value:transfer.files.get(file.relativePath) || {exists:false}});
    }
    const controller=module.exports.installHome(native,{
      ...require("../src/theo/adopt.cjs"),
      ...require("../src/theo/sources.cjs"),...require("../src/theo/watch.cjs"),
      ...require("../src/theo/tasks.cjs"),...require("../src/theo/work.cjs"),
      createEditors:()=>({prune(){},checkDraft(){}}),createHomeSkills:()=>({load:async h=>{state.loaded=h.projectId;}}),createHomePanels:()=>({sync:ctx=>{state.panel=ctx;}}),
      taskModels:()=>({resolve:()=>({mode:"off"})}),
      createReporter:liveReporter ? options=>require("../src/theo/reporter.cjs").createReporter({
        ...options,locks:null,timer:()=>0,cancel(){},
      }) : ()=>({update(){},dispose(){}}),
      ruleFiles:()=>({setup:async merge=>({confirm:data.conflict&&!merge?["AGENTS.md"]:[]}),refresh:async()=>"rules"}),
      createTaskStore:(_,run,env,id,tid)=>async ({op,threadId,receipt})=>{
        if (op==="retire") {
          assert.equal(tid,threadId);
          (state.retired??=[]).push([env,id,threadId]);
          return {};
        }
        transfer.files.set("adopted-"+receipt.id+".json",{exists:true,contents:JSON.stringify(receipt)});
      },createWork:()=>({list:()=>data.cards || [],load:async()=>true,observe(){},dispose(){}}),renderSettings:(_,opts)=>{state.settings=opts;}
    });
    const ui={mobile(){},router:{navigate:ref=>sessions.push(ref)}};
    controller.settings();
    controller.connect(ui);
    const paint=()=>{controller.connect(ui);frames.shift()?.();};
    return {native,paint,state,frames,ui};
  }
  async function settle(...windows) {
    for(let i=0;i<5;i++) {
      await turn();
      for(const win of windows) if (win.frames.length) win.frames.shift()();
    }
    for(const win of windows) assert.equal(win.frames.length,0,"unexpected render loop");
  }
  return {data,model,entries,calls,sessions,warnings,windowView,settle,read:()=>JSON.parse(entries.get(storageKey))};
}

test("automatic Home waits for a local writable snapshot and a provider, without forcing navigation",async()=>{
  const s=lab(), win=s.windowView();
  win.native.runtime.environment="other";
  await s.settle(win);
  win.native.runtime.environment="local";
  win.native.canOperate=()=>false; win.paint(); await s.settle(win);
  win.native.canOperate=()=>true; s.data.snapshot=null; win.paint(); await s.settle(win);
  s.data.snapshot={}; s.model.installed=false; win.paint(); await s.settle(win);
  assert.deepEqual(s.calls,[]);
  s.model.installed=true; win.paint(); await s.settle(win);
  const [home]=s.read().homes;
  assert.equal(home.path,"D:/User/.t3/home");
  assert.equal(home.classifier,"follow");
  assert.equal(home.watchAll,false);
  assert.deepEqual(s.calls,["project","thread"]);
  assert.deepEqual(s.sessions,[]);
  assert.deepEqual(s.warnings,[]);
});

test("adding an existing workspace resolves the live project setting and reloads shared skills in place",async()=>{
  const s=lab(), win=s.windowView();
  await s.settle(win);
  const settings=s.data.config.get("local").settings;
  const original=s.data.threads[0];
  const project={id:"existing",environmentId:"local",workspaceRoot:"D:\\Projects\\Agent",
    trackedFolders:[{path:"D:/one"}]};
  s.data.projects.push(project);
  s.model.models.push({slug:"astra"});
  const choice={instanceId:"codex",model:"astra",options:[{id:"reasoningEffort",value:"max"}]};
  win.native.projectSettings=(config,id,p)=>{
    assert.equal(config,settings);
    assert.equal(id,project.id);
    assert.equal(p,project);
    return {settings:{defaultModelSelection:choice}};
  };
  s.data.conflict=true;
  const request={name:"Agent",path:"d:/Projects/Agent/",classifier:"follow",model:"stale"};
  await assert.rejects(win.state.settings.create(request),/AGENTS.md/);
  await win.state.settings.create({...request,merge:true});
  assert.deepEqual(s.calls,["project","thread","thread"]);
  assert.equal(s.data.threads[1].modelSelection,choice);
  assert.equal(original.modelSelection.model,"default");
  assert.equal(win.state.loaded,"existing");
  assert.equal(s.read().selected,"existing");
  assert.equal(s.read().homes.length,2);
  assert.equal(s.read().homes[1].watchAll,false);
  assert.equal(s.read().homes[1].classifier,"follow");
  assert.equal(project.trackedFolders.length,1);
  await assert.rejects(win.state.settings.create({...request,name:"Again",merge:true}),/own name and folder/);
  assert.deepEqual(s.calls,["project","thread","thread"]);
});

test("an unavailable default fails before writing project files or starting the wrong provider",async()=>{
  const s=lab(), win=s.windowView();
  await s.settle(win);
  s.data.config.get("local").settings.defaultModelSelection={instanceId:"not-installed",model:"wrong"};
  await assert.rejects(win.state.settings.create({name:"Example",path:"D:/Example"}),/default model/);
  assert.deepEqual(s.calls,["project","thread"]);
  assert.equal(s.read().homes.length,1);
});

test("two windows initialize once and cannot interrupt or remove the last custom Home",async()=>{
  const s=lab(), first=s.windowView(), second=s.windowView();
  await s.settle(first,second);
  assert.deepEqual(s.calls,["project","thread"]);
  const [original]=s.read().homes;
  const {create}=first.state.settings;
  await create({name:"Studio",path:"D:/Studio"});
  const studio=s.read().homes[1];
  s.data.threads.find(t=>t.id===studio.threadId).runtime={activeRunId:"running"};
  first.native.runtime.dir="D:/T3/tools";
  await first.state.settings.remove(original);
  assert.deepEqual(first.state.retired,[["local",original.id,original.threadId]]);
  await assert.rejects(second.state.settings.remove(studio),/at least one/);
  assert.deepEqual(s.read(),{homes:[studio],selected:studio.id});
  await s.settle(s.windowView());
  assert.deepEqual(s.calls,["project","thread","project","thread"]);
  assert.equal(s.sessions.length,1);
});

test("protected instructions stop automatic setup without retries and malformed preferences stay intact",async()=>{
  const s=lab(), win=s.windowView();
  s.data.conflict=true;
  await s.settle(win);
  assert.match(win.state.settings.setupError,/AGENTS.md/);
  s.data.conflict=false;
  win.paint(); await s.settle(win);
  assert.deepEqual(s.calls,["project"]);
  s.entries.set(storageKey,"{bad");
  await s.settle(s.windowView());
  assert.deepEqual(s.calls,["project"]);
  assert.equal(s.entries.get(storageKey),"{bad");
  assert.equal(s.warnings.length,1);
});

test("only a completely unused, unpinned Home can move to Settled on removal",()=>{
  const {unusedChat}=require("../src/theo/home.cjs");
  const thread={id:"home:test"}, view={thread,messages:[],runs:[]};
  assert.equal(unusedChat(thread,view,null),true);
  assert.equal(unusedChat(thread,view,{prompt:"",files:[],images:[],activeProvider:"codex"}),true);
  for (const patch of [{pinnedAt:1},{snoozedUntil:1},{settledOverride:"active"},{worktreePath:"D:/App"},
    {latestRun:{}},{runtime:{activeRunId:"busy"}},{hasPendingUserInput:true},{hasPendingApprovals:true}])
    assert.equal(unusedChat({...thread,...patch},view,null),false);
  for (const projection of [undefined,{thread},{...view,thread:{id:"other"}},{...view,messages:[{}]},{...view,runs:[{}]}])
    assert.equal(unusedChat(thread,projection,null),false);
  for (const draft of [{prompt:"Pending"},{images:[{}]},{replyTo:{}},{terminalContexts:[{}]}])
    assert.equal(unusedChat(thread,view,draft),false);
});

test("verified launches add a project only to their Home, with sticky exclusions across restarts",async()=>{
  const s=lab(), win=s.windowView(true);
  await s.settle(win);
  const [home]=s.read().homes;
  win.ui.target={threadRef:{environmentId:"local",threadId:home.threadId}};
  const repo=id=>({environmentId:"local",id,title:id,workspaceRoot:"D:/repos/"+id});
  s.data.projects=[...s.data.projects,repo("app"),repo("other")];
  win.paint(); await s.settle(win);
  const names=()=>win.state.panel.home.folders.map(f=>f.name);
  assert.deepEqual(names(),[]);
  await win.state.panel.manageSources();
  win.paint();
  assert.equal(win.state.settings.openMemorySources,true);
  assert.equal(win.state.settings.selected.id,home.id);
  win.paint();
  assert.equal(win.state.settings.openMemorySources,false);

  const source={createdBy:"agent",creationSource:"mcp"};
  s.data.messages={};
  function launch(id,projectId,senderThreadId) {
    s.data.messages[id]=[{role:"user",...source,senderThreadId}];
    s.data.threads=[...s.data.threads,{id,projectId,environmentId:"local",source,
      modelSelection:{instanceId:"codex"},latestRun:{runId:"run-"+id,status:"running"},
      worktreePath:"D:/branches/"+id,createdAt:new Date().toISOString()}];
  }
  launch("one","app",home.threadId);
  launch("two","other","another-owner");
  win.paint(); await s.settle(win);
  assert.deepEqual(names(),["app"]);
  assert.equal(win.state.panel.home.folders[0].path,"D:/repos/app");
  assert.deepEqual(Array.from(win.state.panel.memoryRuns,r=>r.latestRun.runId),["run-one"]);
  const {memorySources,setMemorySource,selected}=win.state.settings;
  const [app]=memorySources(selected);
  assert.equal(app.kind,"launched");
  setMemorySource(selected,app,false);
  await s.settle(win);
  launch("again","app",home.threadId);
  launch("late","arriving",home.threadId);
  win.paint(); await s.settle(win);
  assert.deepEqual(names(),[]);
  s.data.projects=[...s.data.projects,repo("arriving")];
  win.paint(); await s.settle(win);
  assert.deepEqual(names(),["arriving"]);
  assert.deepEqual(Array.from(win.state.panel.memoryRuns,r=>r.latestRun.runId),["run-late"]);
  assert.deepEqual(s.read().homes[0].memoryProjects.map(p=>p.projectId),["app","arriving"]);
  const next=s.windowView();
  next.ui.target=win.ui.target;
  await s.settle(next);
  assert.deepEqual(next.state.panel.home.folders.map(f=>f.name),["arriving"]);
  assert.deepEqual(s.warnings,[]);
  assert.deepEqual(s.calls,["project","thread"]);
});

test("concurrent Home source choices merge per path and stale project clicks fail",async()=>{
  const s=lab(), a=s.windowView();
  await s.settle(a);
  s.data.projects=[...s.data.projects,...["A","B","C"].map(id=>({environmentId:"local",id,title:id,workspaceRoot:"D:/"+id}))];
  const b=s.windowView();
  a.paint();await s.settle(a,b);
  const first=a.state.settings, second=b.state.settings;
  const [left,right,stale]=first.memorySources(first.selected);
  first.setMemorySource(first.selected,left,true);
  second.setMemorySource(second.selected,right,true);
  await s.settle(a,b);
  assert.deepEqual(s.read().homes[0].memoryProjects.map(p=>p.projectId),["A","B"]);
  s.data.projects=s.data.projects.filter(p=>p.id!=="C");
  assert.throws(()=>first.setMemorySource(first.selected,stale,true),/changed/);
  a.native.runtime.dir="D:/T3/tools";
  await first.startFresh(first.selected);
  assert.deepEqual(a.state.retired,[["local",first.selected.id,first.selected.threadId]]);
  await s.settle(a);
  assert.notEqual(s.read().homes[0].threadId,first.selected.threadId);
  assert.deepEqual(s.read().homes[0].memoryProjects.map(p=>p.projectId),["A","B"]);
  assert.throws(()=>second.setMemorySource(second.selected,right,false),/changed/);
  assert.deepEqual(s.warnings,[]);
});

test("explicit move reuses native project, exclusions and skills while keeping original chats and user settings",async()=>{
  const s=lab(), win=s.windowView();
  await s.settle(win);
  const selected=s.read().selected;
  const path="C:\\Project", homeId="old-project", agentId="legacy";
  const req={homeId,agentId,path,env:"local",at:Date.now()};
  s.data.projects.push({id:homeId,environmentId:"local",workspaceRoot:path,
    trackedFolders:[{path:"C:/Project/one",discovered:true},{path:"C:/Project/two"}]});
  const prefix="my-t3:agents:v1:";
  const raw=JSON.stringify([{projectId:homeId,id:agentId,path:"C:/Project",name:"Company",main:"old",chats:["old"],
    excludedFolders:["c:/project/one","C:/Project/two"]}]);
  s.entries.set(prefix+"index:local",raw);
  s.entries.set(prefix+JSON.stringify(["task-sync-v1","local",agentId]),JSON.stringify({pending:[]}));
  async function move(override={}) {
    const id=crypto.randomUUID(), files=new Map();
    files.set("adopt-"+id+".json",{contents:JSON.stringify({...req,id,...override})});
    const w=s.windowView(false,{files,id});
    // No requestAnimationFrame callbacks run while the app is hidden.
    await turn();
    if (override.at!==1 && !override.env) assert.ok(files.has("adopted-"+id+".json"));
    await s.settle(w);
    return {result:JSON.parse(files.get("adopted-"+id+".json")?.contents||"null"),w};
  }
  assert.equal((await move({at:1})).result,null);
  assert.equal((await move({env:"wrong"})).result,null);
  assert.equal((await move({agentId:"wrong"})).result.reason,"legacy-mismatch");
  assert.equal(s.read().homes.length,1);
  const {result,w}=await move();
  assert.ok(result?.ok);
  assert.equal(result.created,true);
  assert.equal(result.skills,true);
  assert.equal(w.state.loaded,homeId);
  assert.equal(result.excluded,1);
  const h=s.read().homes[1];
  assert.equal(h.id,homeId);
  assert.deepEqual(h.excludedFolders,["c:/project/one"]);
  assert.deepEqual(h.watches,[]);
  assert.equal(s.read().selected,selected);
  assert.equal(s.entries.get(prefix+"index:local"),raw);
  assert.match(h.threadId,/^home:/);
  assert.equal(s.sessions.length,0);
  await w.state.settings.patch(h,{name:"Renamed",classifier:"off"});
  assert.equal((await move()).result.created,false);
  assert.equal(s.read().homes[1].name,"Renamed");
  assert.equal(s.read().homes[1].classifier,"off");
  assert.deepEqual(s.calls,["project","thread","thread"]);
});

test("legacy browser-only and unsynced work cannot be mistaken for an empty journal",()=>{
  const {legacySettings,adoptionId}=require("../src/theo/adopt.cjs");
  const request={homeId:"p",agentId:"a",path:"C:/Project"};
  const projects=[{id:"p",workspaceRoot:request.path}];
  const keys=new Map();
  const storage={getItem:k=>keys.get(k)};
  const prefix="my-t3:agents:v1:";
  keys.set(prefix+"index:local",JSON.stringify([{id:"a",projectId:"p",path:request.path,name:"Company"}]));
  keys.set(prefix+JSON.stringify(["tasks-v1","local","a"]),"[{}]");
  const check=()=>legacySettings(storage,"local",request,projects);
  assert.throws(check,{reason:"local-tasks"});
  keys.set(prefix+JSON.stringify(["task-sync-v1","local","a"]),JSON.stringify({pending:[{}]}));
  assert.throws(check,{reason:"sync-pending"});
  assert.equal(adoptionId({querySelector:()=>({content:"1"})}),undefined);
  assert.equal(adoptionId({querySelector:()=>({content:crypto.randomUUID(),dataset:{deskBuild:"other"}})}),undefined);
});

test("watched chats merge into their card without hiding what needs the user, and open on demand only",async()=>{
  const s=lab(), win=s.windowView();
  await s.settle(win);
  const [home]=s.read().homes;
  win.ui.target={threadRef:{environmentId:"local",threadId:home.threadId}};
  const shell=(id,extra)=>({id,environmentId:"local",projectId:"p",title:"Chat "+id,createdAt:"2026-01-01T00:00:00Z",...extra});
  const ref=threadId=>({environmentId:"local",threadId});
  s.data.threads=[...s.data.threads,shell("import",{hasPendingApprovals:true}),shell("export"),
    {...shell("peer-chat"),environmentId:"peer"},shell("gone",{archivedAt:"2026-01-02T00:00:00Z"})];
  s.data.subagents={[home.threadId]:[{id:"n1",threadId:home.threadId,runId:"r1",childThreadId:"child",title:"Survey",status:"running",updatedAt:"2026-01-01T00:00:00Z"}]};
  const card=(id,status,threads)=>({id,number:1,rev:1,title:id,status,at:5,threadId:home.threadId,history:[],threads});
  s.data.cards=[card("a","discussion",[ref("import"),{environmentId:"peer",threadId:"peer-chat"}]),card("b","decision",[ref("child")])];
  await win.state.settings.patch(home,{watches:[ref("import"),ref("export")]});
  win.paint(); await s.settle(win);
  const panel=win.state.panel;
  assert.equal(panel.count,2);
  assert.equal(panel.threadInfo(ref("child")).status,"working");
  assert.equal(panel.threadInfo({environmentId:"peer",threadId:"peer-chat"}).title,"Chat peer-chat");
  assert.equal(panel.isThreadAvailable("peer-chat"),false);
  assert.equal(panel.isThreadAvailable("peer-chat","peer"),true);
  assert.equal(panel.isThreadAvailable("gone"),false);
  assert.deepEqual(Array.from(panel.links,l=>l.status),["approval","ready"]);
  // The page reads a chat once and keeps no subscription afterwards.
  s.data.held=[];
  s.data.messages={export:[{id:"m",threadId:"export",runId:"r",role:"user",createdBy:"user",creationSource:"web",text:"Export samples"},
    {id:"n",threadId:"export",runId:"r",role:"assistant",text:"Three samples exported."}]};
  assert.deepEqual({...await panel.readThread(ref("export"))},{user:"Export samples",summary:"Three samples exported."});
  assert.deepEqual(s.data.held,[]);
  assert.equal(await panel.readThread(ref("gone")),null);
});
