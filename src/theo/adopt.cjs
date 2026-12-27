"use strict";

// One-shot handoff from scripts/migrate-agent.cjs. A regular Desk build
// never opens the old index. A request needs both the temporary local build
// id and its matching, recent file in this installation's helper directory.
function adoptionId(doc) {
  const id=doc.querySelector('head > meta[name="my-t3-migration"]')?.content;
  if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) &&
      doc.querySelector("head > script[data-desk-build]")?.dataset?.deskBuild===id) return id;
}

const key=s=>typeof s==="string" ? s.replaceAll("\\","/").replace(/\/+$/,"").toLowerCase() : "";
function reject(reason) { throw Object.assign(Error("Home transfer stopped"),{reason}); }

function legacySettings(storage,env,request,projects) {
  const {agentId,path,homeId}=request;
  const local=k=>JSON.parse(storage.getItem("my-t3:agents:v1:"+k) || "null");
  const entries=local("index:"+env);
  const agents=Array.isArray(entries) && entries.filter(a=>a?.projectId===homeId && key(a.path)===key(path));
  const owners=projects.filter(p=>!p.deletedAt && !p.isScratch && key(p.workspaceRoot)===key(path));
  if (!agents || agents.length!==1 || agents[0].id!==agentId || owners.length!==1 || owners[0].id!==homeId)
    reject("legacy-mismatch");
  const data=name=>local(JSON.stringify([name,env,agentId]));
  const sync=data("task-sync-v1");
  if (sync && (!Array.isArray(sync.pending) || sync.pending.length)) reject("sync-pending");
  if (!sync && (data("tasks-v1")?.length || data("tasks-history-v1")?.length)) reject("local-tasks");
  const agent=agents[0];
  if (typeof agent.name!=="string" || !agent.name.trim() ||
      (agent.excludedFolders!=null && (!Array.isArray(agent.excludedFolders) ||
        agent.excludedFolders.some(p=>typeof p!=="string" || !key(p))))) reject("legacy-settings");
  const manual=new Set((owners[0].trackedFolders||[]).filter(f=>!f.discovered).map(f=>key(f.path)));
  const excludedFolders=[...new Set((agent.excludedFolders || []).map(key).filter(p=>!manual.has(p)))];
  return {name:agent.name.trim(),path,merge:true,projectId:homeId,excludedFolders,classifier:"follow"};
}

async function adoptAgent({id,native,env,run,projects,storage,change,prepare,acknowledge,now=Date.now}) {
  const cwd=native.runtime.dir;
  const read=async relativePath=>{
    const f=await run(native.files.readFile,{cwd,relativePath,allowMissing:true},true);
    if (f.exists===false) return;
    if (f.truncated || !f.contents) reject("invalid-plan");
    return JSON.parse(f.contents);
  };
  const reply="adopted-"+id+".json";
  async function apply() {
    if (native.runtime.environment!==env || !native.canOperate(env) || await read(reply)) return;
    const request=await read("adopt-"+id+".json");
    if (!request || request.id!==id || request.env!==env || !Number.isSafeInteger(request.at) ||
        Math.abs(now()-request.at)>45000 || !/^[a-z0-9_-]{1,128}$/i.test(request.agentId) ||
        !/^[a-z0-9_-]{1,128}$/i.test(request.homeId) || !key(request.path)) return;
    let response;
    try {
      const input=legacySettings(storage,env,request,projects());
      const result=await change("adopt",null,input);
      if (!result) reject("busy");
      if (!await prepare(input.projectId)) reject("storage-failed");
      response={id,ok:true,...result};
    } catch(e) {
      response={id,ok:false,reason:e?.reason || "check-home-settings"};
    }
    await acknowledge(request,response);
  }
  const locks=globalThis.navigator?.locks;
  return locks ? locks.request("home-transfer:"+id,apply) : apply();
}
module.exports={adoptionId,legacySettings,adoptAgent};
