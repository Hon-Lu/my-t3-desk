"use strict";

// Port of the workflow in pingdotgg/t3code #15975, b5d05a6 (see NOTICE).
// A renderer preference selects a real T3 thread. It grants no new server capability.
const clean = p => p.replaceAll("\\", "/").replace(/\/+$/, "");
const keyOfPath = p => /^[A-Za-z]:/.test(p) ? clean(p).toLowerCase() : clean(p);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stamp = () => new Date().toISOString();
const id = () => crypto.randomUUID();

// Home creates a real thread immediately. Resolve the same defaults as T3
// without seeding or changing a draft in the user's current conversation.
function newHomeModel(native,settings,providers,project,carry) {
  if (!settings) return null;
  const projectId=project?.id ?? null;
  const available=providers.filter(p=>native.providerEnabled(settings,projectId,p) &&
    p.installed!==false && !p.modelsRetained && p.availability!=="unavailable" &&
    !["error","disabled","unavailable"].includes(p.status) && p.auth?.status!=="unauthenticated" &&
    (!p.supportedRuntimeModes?.length || p.supportedRuntimeModes.includes("full-access")));
  if (!available.length) return null;
  const usable=s=>s && available.some(p=>p.instanceId===s.instanceId &&
    p.models?.some(m=>m.slug===s.model && !m.disabled && !m.hidden));
  const configured=native.projectSettings(settings,projectId,project).settings.defaultModelSelection;
  const state=native.drafts.getState();
  const sticky=state.stickyModelSelectionByProvider?.[state.stickyActiveProvider];
  const inherited=[carry,sticky].find(usable);
  const defaultSelection=configured ?? (inherited ? null : native.providerModel(available,settings,projectId));
  const {selection}=native.threadModel({defaultSelection,fallbackSelection:settings.fallbackModelSelection ?? null,
    providers,settings,projectId,now:Date.now()});
  const model=selection ?? inherited;
  return usable(model) ? model : null;
}

// A saved entry can still point to a missing or archived thread. Only a
// usable replacement counts, and the chosen Home takes precedence.
function replacement(data,h,active) {
  const other=data.homes.filter(item=>item.id!==h.id && active(item));
  return other.find(item=>item.id===data.selected) || other[0];
}

// Once unlinked, an empty Home would otherwise appear as new work on
// the native sidebar. Leave any chat with activity or a draft alone.
function unusedChat(thread,projection,draft) {
  return !!thread && projection?.thread?.id===thread.id && projection.messages?.length===0 &&
    projection.runs?.length===0 && !thread.latestRun && !thread.runtime?.activeRunId && !thread.source?.activeRunId &&
    !thread.worktreePath && !thread.pinnedAt && !thread.snoozedUntil &&
    !thread.autoSettleDisabledAt && !thread.settledOverride && !thread.hasPendingUserInput &&
    !thread.hasPendingApprovals && !draft?.prompt && !draft?.replyTo &&
    !Object.values(draft || {}).some(v=>Array.isArray(v) && v.length);
}

// The v1 record remains intact. An empty v2 starts fresh without old watches.
function readHomes(storage, env, defaultPath) {
  const saved = storage.getItem("my-t3:homes:v2:" + env);
  if (saved !== null) {
    const data = JSON.parse(saved);
    if (!Array.isArray(data?.homes) || data.homes.some(h => !h?.id || !h.name || !h.path ||
        !h.projectId || !h.threadId?.startsWith("home:") || !Array.isArray(h.watches) ||
        (h.excludedFolders!=null && (!Array.isArray(h.excludedFolders) || h.excludedFolders.some(p=>typeof p!=="string"))) ||
        (h.excludedProjectIds!=null && (!Array.isArray(h.excludedProjectIds) || h.excludedProjectIds.some(id=>typeof id!=="string"))) ||
        (h.memoryProjects!=null && (!Array.isArray(h.memoryProjects) || h.memoryProjects.some(p=>!p?.projectId || typeof p.path!=="string")))) ||
        new Set(data.homes.map(h=>h.threadId)).size !== data.homes.length ||
        new Set(data.homes.map(h=>h.id)).size !== data.homes.length) throw Error("Invalid Home preferences.");
    return data;
  }
  const old = JSON.parse(storage.getItem("my-t3:theo-home:v1:" + env) || "null");
  if (!old?.threadId?.startsWith("home:") || !old.projectId || !Array.isArray(old.watches))
    return {homes:[],selected:null};
  return {homes:[{...old,id:old.projectId,name:"Home",path:defaultPath}],selected:old.projectId};
}

function folder(value) {
  const path = clean(value.trim());
  if (!/^(?:[a-z]:|)\/[^/]/i.test(path) || /[\x00-\x1f*?"<>|]/.test(path) ||
      path.replace(/^[a-z]:/i,"").includes(":") || path.split("/").some(p=>p.endsWith(".") || p.endsWith(" ")))
    throw new Error("Choose an absolute folder path below the drive root.");
  return path.replace(/\/+/g,"/");
}

// Preserve focus and scroll position when only a status or name changes.
function createHomeRows(open,settings,tr) {
  const element=document.createElement("div");
  element.className="mth-entries";
  const rows=new Map();
  let lastViewed;
  function create() {
    const entry=document.createElement("div");
    entry.className="mth-entry";
    const button=document.createElement("button"), gear=document.createElement("button");
    button.type=gear.type="button";
    button.className="mth-open";
    button.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 10 9-7 9 7v10H3z M9 20v-7h6v7"/></svg><span></span><i aria-hidden="true"></i>';
    gear.className="mth-gear";
    gear.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/><path stroke-width="4" d="M8 5v2m8 4v2m-8 4v2"/></svg>';
    const row={entry,button,gear,label:button.querySelector("span")};
    button.onclick=()=>open(row.home);
    gear.onclick=()=>settings(row.home);
    entry.append(button,gear);
    return row;
  }
  function render(homes,viewed,selected,active) {
    // Keep the setup/recovery shortcut even if the first Home isn't ready.
    const list=homes.length ? homes : [null];
    const ids=new Set(list.map(h=>h?.id));
    for (const [id,row] of rows) if (!ids.has(id)) {
      row.entry.remove();
      rows.delete(id);
    }
    list.forEach((home,index)=>{
      const id=home?.id;
      if (!rows.has(id)) rows.set(id,create());
      const row=rows.get(id);
      row.home=home;
      const {entry,button,gear,label}=row;
      if (element.children[index]!==entry) element.insertBefore(entry,element.children[index] ?? null);
      const thread=home && active(home);
      const status=thread?.hasPendingApprovals || thread?.hasPendingUserInput ? "input" :
        (thread?.runtime?.activeRunId || thread?.source?.activeRunId) ? "busy" : "idle";
      const name=home?.name ?? "Home";
      const current=!!home && id===viewed?.id;
      const shortcut=!!home && id===selected?.id;
      const description=status==="input" ? tr("Needs you","需要你处理") :
        status==="busy" ? tr("Working","工作中") : "";
      const title=tr("Open ","打开 ")+name+(description ? " · "+description : "");
      const edit=name+tr(" settings"," 设置");
      if (label.textContent!==name) label.textContent=name;
      if (entry.dataset.status!==status) entry.dataset.status=status;
      if (button.ariaCurrent!==(current ? "page" : "false")) button.ariaCurrent=current ? "page" : "false";
      if (button.ariaLabel!==title) button.ariaLabel=title;
      const hint=title+(shortcut ? "  Ctrl+Shift+0" : "");
      if (button.title!==hint) button.title=hint;
      if (gear.title!==edit) gear.ariaLabel=gear.title=edit;
      if (current && id!==lastViewed) {
        const bottom=entry.offsetTop+entry.offsetHeight;
        if (entry.offsetTop<element.scrollTop) element.scrollTop=entry.offsetTop;
        else if (bottom>element.scrollTop+element.clientHeight) element.scrollTop=bottom-element.clientHeight;
      }
    });
    lastViewed=viewed?.id;
  }
  return {element,render};
}

function installHome(native, tools) {
  const { registry, present, files, threadCommands: commands, React } = native;
  let env, storageKey, ui, frame, host, started = false, busy = false;
  let db = {homes:[],selected:null};
  let preparing=false, setupError="", readError="";
  let transfer=tools.adoptionId?.(document), transferring=false;
  const get = atom => registry.get(atom);
  const config = () => get(present.serverConfigsAtom).get(env);
  const zh = () => /^zh/i.test(document.documentElement.lang);
  const tr = (en, cn) => zh() ? cn : en;
  const shells = () => get(native.shells.threadShellsAtom);
  const projects = () => get(native.projectAtoms.projectsAtom).filter(p => p.environmentId === env && !p.archivedAt);
  const findIn = (environmentId,threadId) => shells().find(t => t.environmentId === environmentId && t.id === threadId && !t.archivedAt && !t.deletedAt);
  const find = threadId => findIn(env,threadId);
  const warn = error => native.toastManager.add({type:"warning",title:error.message || String(error)});
  const root = () => clean(config().homeDirectory) + "/.t3/home";
  const read = () => readHomes(localStorage,env,root());
  const lookup = (id, data=db) => data.homes.find(h=>h.id===id);
  const forRef = ref => ref?.environmentId === env && db.homes.find(h=>h.threadId===ref.threadId);
  let lastVisited;
  const selected = () => forRef(ui?.target?.threadRef) || lookup(db.selected) || db.homes[0];
  const active = h => {
    if (!h) return;
    const t = find(h.threadId);
    if (t && t.projectId===h.projectId && projects().some(p=>p.id===h.projectId &&
        p.workspaceRoot && keyOfPath(p.workspaceRoot)===keyOfPath(h.path))) return t;
  };
  function sync(next) {
    const ids = data => data.homes.map(h=>h.threadId).join("|");
    const changed = ids(db)!==ids(next);
    db=next;
    readError="";
    if (db.homes.length) setupError="";
    if (changed) {
      editors.prune(next.homes);
      for (const tid of checked) if (!next.homes.some(h=>h.threadId===tid)) checked.delete(tid);
      window.dispatchEvent(new Event("my-t3-home-change"));
    }
    schedule();
  }
  function reloadHomes() {
    try { sync(read()); }
    catch(error) { readError=error.message; warn(error); schedule(); }
  }
  function update(mutate) {
    const latest = read();
    if (mutate(latest)===false) return;
    localStorage.setItem(storageKey, JSON.stringify(latest));
    sync(latest);
  }
  function patch(h, changes) {
    update(data=>{
      const next=lookup(h.id,data);
      if (!next || next.threadId!==h.threadId) throw Error(tr("Home changed. Reopen settings.","Home 已变更，请重新打开设置。"));
      Object.assign(next,changes);
    });
  }
  async function run(op, input, read = false) {
    const request = { environmentId:env, input };
    const opts = { label:"Home", reportFailure:false, refresh:true };
    const result = await (read ? native.query(registry, op(request), opts) :
      native.command(registry, op, request, opts));
    if (result?._tag !== "Success") {
      const error = result?.cause?.reasons?.find(r => r.error)?.error;
      throw Object.assign(new Error(error?.message || error?.failure?.message || String(result?.cause || "T3 command failed.")), {failure:error?.failure});
    }
    return result.value;
  }
  async function until(check) {
    for (let i=0; i<140; i++) {
      const value = check();
      if (value) return value;
      await sleep(50);
    }
    throw new Error(tr("Waiting for the local T3 project. Check the connection and try again.", "本机 T3 项目尚未同步，请检查连接并重试。"));
  }
  const locked=apply=>navigator.locks ? navigator.locks.request(storageKey+":change",apply) : apply();
  const connected=()=>get(native.summaries.connectedEnvironmentIdsAtom).includes(env) && native.canOperate(env);
  function ruleAccess(project,alias,validate) {
    return tools.ruleFiles({cwd:project.workspaceRoot,alias,files,run,validate,
      dir:native.runtime?.environment===env ? native.runtime.dir : undefined,
      overlay:f=>get(files.optimisticFile({environmentId:env,...f})),
      conflict:name=>name+tr(" changed outside this editor. Reload before saving.",
        " 已在其他位置更改。请重新载入后再保存。")});
  }
  const checked=new Set();
  function withRules(h,fn) {
    return locked(async()=>{
      const validate=()=>{
        const current=lookup(h.id,read());
        if (!connected() || !active(h) || current?.threadId!==h.threadId ||
            current.projectId!==h.projectId || current.path!==h.path)
          throw Error(tr("Home unavailable or changed. Reopen settings.","Home 不可用或已变更，请重新打开设置。"));
      };
      validate();
      const project=projects().find(p=>p.id===h.projectId);
      return fn(ruleAccess(project,h.path,validate));
    });
  }
  const editors=tools.createEditors(withRules,tr);
  const projectAt=path=>projects().find(p=>p.workspaceRoot && keyOfPath(p.workspaceRoot)===keyOfPath(path));
  function initialModel(path,automatic) {
    const target=ui?.target;
    const ref=target?.threadRef;
    let carry;
    if (!automatic && (ref?.environmentId===env || target?.kind==="draft" && target.environmentId===env)) {
      const thread=ref && find(ref.threadId);
      const draft=native.drafts.getState().getComposerDraft(ref ?? target.draftId);
      const explicit=draft?.modelSelectionExplicit || !thread;
      carry=(explicit && draft?.activeProvider ? draft.modelSelectionByProvider?.[draft.activeProvider] : null)
        ?? thread?.modelSelection;
    }
    return newHomeModel(native,config()?.settings,get(present.providersByEnvironmentAtom).get(env) || [],
      projectAt(path),carry);
  }
  async function ensureProject(cwd,name,allowMerge) {
    const byPath = () => projectAt(cwd);
    let project = byPath();
    if (!project) {
      const projectId = id();
      await run(files.create, {projectId, title:name, workspaceRoot:cwd, createWorkspaceRootIfMissing:true,
        trackedFolders:[], defaultModelSelection:null});
      project = await until(byPath);
      if (project.id !== projectId) throw new Error("Home project changed. Reopen settings.");
    }
    const access=ruleAccess(project,cwd,()=>{
      if (byPath()?.id!==project.id || !native.canOperate(env)) throw Error("Home project changed. Reopen settings.");
    });
    const next=await access.setup(allowMerge);
    if (next.confirm.length && !allowMerge) throw Error(next.confirm.join(" + ") +
      tr(" — choose another folder or allow appending Home rules. Existing text is kept.",
        " 已存在。请选择其他文件夹，或允许追加 Home 规则。原有内容会保留。"));
    return project.id;
  }
  function navigate(to) {
    if (!ui) throw new Error("T3 navigation is not ready.");
    ui.mobile(false);
    return ui.router.navigate(to);
  }
  // Opening settings for another row must not change the active conversation,
  // the target of Ctrl+Shift+0 or the Home used by watch actions.
  let settingsTarget;
  async function showSettings(h,openMemorySources=false) {
    settingsTarget={id:h?.id,openMemorySources};
    try { await navigate({to:"/settings/home"}); }
    catch(error) { settingsTarget=undefined; throw error; }
  }
  const visit = ref => navigate({to:"/$environmentId/$threadId",params:ref});
  const shellInfo = t => {
    const date=t.latestRun?.completedAt || t.updatedAt || t.createdAt;
    return {title:t.title || tr("Untitled","未命名"),status:tools.shellStatus(t),at:date?.epochMilliseconds ?? Date.parse(date)};
  };
  // Load one chat for an open task page, then let go of it. Never keep a
  // subscription on a chat the user has not opened.
  async function readThread(ref) {
    if (!findIn(ref.environmentId,ref.threadId)) return null;
    const atom=native.detail.quietThreadAtom({environmentId:ref.environmentId,threadId:ref.threadId});
    const release=registry.subscribe(atom,()=>{});
    try {
      const projection=await until(()=>{
        const value=get(atom)?.projection;
        return value?.thread?.id===ref.threadId && value;
      });
      return tools.latestExchange(projection);
    } catch { return null; }
    finally { release(); }
  }
  async function open(h=selected()) {
    if (!h) return showSettings();
    if (!active(h)) throw new Error(tr("Home is unavailable. Check Settings → Home.", "Home 不可用，请检查设置 → Home。"));
    return visit({environmentId:env,threadId:h.threadId});
  }
  async function stopCurrent(old) {
    if (!old) return;
    const ref = {environmentId:env,threadId:old.id};
    const atom = native.detail.quietThreadAtom(ref);
    const release = registry.subscribe(atom, () => {});
    try {
      const projection = await until(() => get(atom)?.projection);
      if (projection.runs?.some(r => r.status === "queued" && !r.queueHeld))
        throw new Error(tr("Clear queued messages in Home first.", "请先处理 Home 队列中待发送的消息。"));
      const current = find(old.id);
      const runId = current?.runtime?.activeRunId ?? current?.source?.activeRunId;
      if (!runId) return projection;
      await run(commands.interruptTurn,{threadId:old.id,runId});
      await until(() => {
        const t = find(old.id);
        return !(t?.runtime?.activeRunId ?? t?.source?.activeRunId);
      });
    } finally { release(); }
  }
  // Removing or restarting Home leaves the old native conversation readable.
  // Revoke its task command before a different thread reuses this database.
  async function retire(h,old) {
    if (old && native.runtime?.dir && native.runtime.environment===env)
      await tools.createTaskStore(native,run,env,h.id,h.threadId)({op:"retire",threadId:h.threadId});
  }
  function removeTarget(live,h) {
    if (lookup(h.id,live)?.threadId!==h.threadId) throw Error(tr("Home changed. Reopen settings.","Home 已变更，请重新打开设置。"));
    const next=connected() && replacement(live,h,active);
    if (!next) throw Error(tr("Keep at least one available Home.","至少需要保留一个可用的 Home。"));
    return next;
  }
  async function change(mode,h,input={}) {
    async function apply() {
      if (busy) return;
      busy=true;
      try {
        const live=read();
        const fresh=mode==="fresh", automatic=mode==="default", adopting=mode==="adopt";
        if (adopting) {
          if (projectAt(input.path)?.id!==input.projectId || !connected()) throw Error("Project changed");
          const prior=lookup(input.projectId,live);
          if (prior) {
            if (!active(prior) || keyOfPath(prior.path)!==keyOfPath(input.path)) throw Error("Inactive Home");
            const linked=await skills.load(prior).then(()=>true,()=>false);
            return {created:false,excluded:prior.excludedFolders?.length || 0,skills:linked};
          }
          if (live.homes.some(item=>item.name.toLowerCase()===input.name.toLowerCase()))
            input.name=input.name.slice(0,50)+" (Project)";
        }
        // A different window may have finished setup while this one waited
        // for the environment lock. Never create a second default.
        if (automatic) {
          if (live.homes.length) { sync(live); return; }
          if (!readyForDefault()) return;
        }
        if (h && lookup(h.id,live)?.threadId!==h.threadId) throw Error(tr("Home changed. Reopen settings.","Home 已变更，请重新打开设置。"));
        if (h) editors.checkDraft(h);
        const old=active(h);
        if (mode==="remove") {
          removeTarget(live,h); // Guard before interrupting any run.
          const idle=await stopCurrent(old);
          await retire(h,old);
          update(data=>{
            const next=removeTarget(data,h);
            data.homes=data.homes.filter(item=>item.id!==h.id);
            data.selected=next.id;
          });
          const ref=ui?.target?.threadRef;
          if (ref?.environmentId===env && ref.threadId===h.threadId) await open().catch(warn);
          const threadId=h.threadId;
          if (idle && commands.settle && unusedChat(find(threadId),idle,
              native.drafts.getState().getComposerDraft({environmentId:env,threadId})))
            await run(commands.settle,{threadId}).catch(warn);
          return;
        }
        const name=h?.name || input.name.trim();
        const path=h?.path || folder(input.path);
        if (!name || name.length>60) throw Error(tr("Enter a Home name.","请输入 Home 名称。"));
        if (!h && live.homes.some(item=>keyOfPath(item.path)===keyOfPath(path) || item.name.toLowerCase()===name.toLowerCase()))
          throw Error(tr("Each Home needs its own name and folder.","每个 Home 需使用不同的名称和文件夹。"));
        if (h && !old) throw Error("Home unavailable.");
        const selection=fresh ? old.modelSelection : initialModel(path,automatic || adopting);
        if (!selection) throw Error(tr("Check the default model and provider in T3 settings.",
          "请检查 T3 设置中的默认模型和提供商。"));
        const projectId=await ensureProject(path,name,input.merge);
        if (adopting && projectId!==input.projectId) throw Error("Project changed");
        if (fresh) await stopCurrent(old);
        const threadId="home:"+id();
        await run(commands.create,{threadId,projectId,title:name,modelSelection:selection,
          runtimeMode:"full-access",interactionMode:"default",branch:null,worktreePath:null});
        if (fresh) await retire(h,old);
        const item={watches:[],watchAll:false,id:projectId,classifier:input.classifier || null,...h,threadId,projectId,name,path,since:stamp()};
        if (adopting) item.excludedFolders=input.excludedFolders;
        update(data=>{
          if (fresh) {
            const latest=lookup(item.id,data);
            if (latest?.threadId!==h.threadId) throw Error(tr("Home changed. Reopen settings.","Home 已变更，请重新打开设置。"));
            Object.assign(latest,{threadId,since:item.since});
          } else data.homes.push(item);
          if (!adopting || !data.selected) data.selected=item.id;
        });
        await until(()=>active(item));
        // Reuse verified skill links from an existing workspace without relinking files.
        if (adopting) {
          const linked=await skills.load(item).then(()=>true,()=>false);
          return {created:true,excluded:item.excludedFolders.length,skills:linked};
        }
        if (!fresh && input.merge && native.runtime?.environment===env) await skills.load(item).catch(warn);
        if (!automatic) await open(item);
      } finally { busy=false; schedule(); }
    }
    return locked(apply);
  }
  const readyForDefault=()=>native.runtime?.environment===env && connected() &&
    get(commands.snapshotAtom(env))!=null;
  function prepareDefault() {
    if (readError) return readError;
    // An unbound build can still use the manual form. Never provision a
    // linked machine or another user's environment in the background.
    if (setupError || native.runtime?.environment!==env) return;
    if (!readyForDefault()) return tr("Waiting for a writable local T3 connection.","正在等待可用的本机 T3 连接。");
    if (!preparing) {
      if (!initialModel(root(),true)) return tr("Check the default model and provider in T3 settings to create your first Home.",
        "请检查 T3 设置中的默认模型和提供商，之后会自动创建第一个 Home。");
      preparing=true;
      change("default",null,{name:"Home",path:root(),classifier:"follow"})
        .catch(error=>{ setupError=error.message || String(error); })
        .finally(()=>{ preparing=false; schedule(); });
    }
    return tr("Preparing your first Home…","正在准备第一个 Home…");
  }
  function manual(h,ref) {
    if (!h || h.watchAll || ref.threadId.startsWith("home:")) return;
    const match = w => w.environmentId===ref.environmentId && w.threadId===ref.threadId;
    const latest=lookup(h.id,read());
    if (latest?.threadId!==h.threadId) return;
    patch(h,{watches:latest.watches.some(match) ? latest.watches.filter(w=>!match(w)) :
      [...latest.watches,{...ref,reason:"requested"}]});
  }
  function actions(icon) {
    if (!storageKey) return [];
    const state=selected();
    const items = [{kind:"action",value:"action:open-home",title:tr("Open Home","打开 Home"),
      searchTerms:["home","agent","ctrl shift 0"],icon,run:()=>open().catch(warn)}];
    const ref = ui?.target?.threadRef;
    if (active(state) && !state.watchAll && ref && !ref.threadId.startsWith("home:")) {
      const watched = state.watches.some(w => w.environmentId === ref.environmentId && w.threadId === ref.threadId);
      items.push({kind:"action",value:"action:home-watch",title:watched ?
        tr("Stop watching with Home","停止 Home 监看") : tr("Watch with Home","用 Home 监看"),
        searchTerms:["home","watch","thread","监看"],icon,
        run:async()=>manual(state,{environmentId:ref.environmentId,threadId:ref.threadId})});
    }
    return items;
  }
  const sidebar=createHomeRows(h=>open(h).catch(warn),h=>showSettings(h).catch(warn),tr);

  const catalogs=new WeakMap();
  function sources(h,data=db) {
    const all=get(native.projectAtoms.projectsAtom), cfg=config();
    const cached=catalogs.get(h);
    if (cached?.projects===all && cached.homes===data.homes && cached.cfg===cfg) return cached.catalog;
    const catalog=tools.memoryCatalog(h,data.homes,all,env,cfg);
    if (data===db) catalogs.set(h,{projects:all,homes:data.homes,cfg,catalog});
    return catalog;
  }
  function setMemorySource(h,row,enabled) {
    update(data=>{
      const latest=lookup(h.id,data);
      if (latest?.threadId!==h.threadId || !connected() ||
          !tools.chooseSource(latest,sources(latest,data),row,enabled))
        throw Error(tr("Project or Home changed. Reopen settings.","项目或 Home 已变更，请重新打开设置。"));
    });
  }
  // The reporter already verified the initial message. Catch up existing watches
  // when their local shell and project arrive, without reading old chats.
  const probes=new WeakMap();
  function remember(h) {
    if (!h.watches.some(w=>w.reason==="launched" && w.environmentId===env && !w.memoryChecked)) return;
    const all=get(native.projectAtoms.projectsAtom), threads=shells();
    const last=probes.get(h);
    if (last?.all===all && last.threads===threads) return;
    if (!active(h)) return;
    probes.set(h,{all,threads});
    try {
      update(data=>{
        const latest=lookup(h.id,data);
        return latest?.threadId===h.threadId && tools.rememberLaunches(latest,sources(latest,data),env,find);
      });
    } catch (error) { warn(error); }
  }
  const skills=tools.createHomeSkills(native,{env:()=>env,homes:()=>db.homes,zh,run,config,warn});
  const panels=tools.createHomePanels(native,tools,{run,schedule,renderTasks:tools.renderTasks,
    currentRef:()=>ui?.target?.threadRef});
  // Follow this Home's committed provider, never the foreground chat, the
  // last globally selected model, or an unsent draft in another Home.
  let providerSnapshot,organizers,organizerEnabled;
  function taskCatalog() {
    const providers=get(present.providersByEnvironmentAtom).get(env);
    const available=native.runtime?.environment===env && native.canOperate(env);
    if (!organizers || providerSnapshot!==providers || organizerEnabled!==available) {
      providerSnapshot=providers;
      organizerEnabled=available;
      organizers=tools.taskModels(providers || [],available);
    }
    return organizers;
  }
  function homeInstance(h) {
    const thread=active(h);
    return thread?.modelSelection?.instanceId || thread?.providerInstanceId;
  }
  const organizer=h=>taskCatalog().resolve(h?.classifier,h?.classifier==="follow" ? homeInstance(h) : undefined);
  const sessions=new Map();
  function session(h) {
    const {id:homeId,threadId}=h;
    const current=()=>lookup(homeId);
    const load=()=>lookup(homeId,read()) || {};
    const enabled=()=>active(current());
    const reporter=tools.createReporter({
      env,registry,native,tools,active:enabled,warn,run,load,current,
      save:next=>update(data=>{
        const latest=lookup(h.id,data);
        if (latest?.threadId!==threadId) return;
        latest.watches=next.watches;
        tools.rememberLaunches(latest,sources(latest,data),env,find);
      }),paused:()=>busy || !current(),
    });
    // Shells are the live source. A subagent without one still has its state
    // in the projection of the Home that started it.
    const atom=native.detail.quietThreadAtom({environmentId:env,threadId});
    const subagents=()=>get(atom)?.projection?.subagents || [];
    function threadInfo(ref) {
      const shell=findIn(ref.environmentId,ref.threadId);
      if (shell) return shellInfo(shell);
      const child=ref.environmentId===env && subagents().find(s=>s.childThreadId===ref.threadId);
      if (!child) return;
      const status=child.status==="completed" ? "ready" : child.status==="failed" ? "failed" :
        ["cancelled","interrupted"].includes(child.status) ? "stopped" : "working";
      return {title:child.title || ref.title || tr("Untitled","未命名"),status,at:Date.parse(child.completedAt || child.updatedAt)};
    }
    const work=tools.createWork({env,homeId,threadId,zh,threadInfo,
      store:tools.createTaskStore?.(native,run,env,homeId,threadId),
      selection:()=>organizer(current()),
      classify:request=>tools.classifyLocal(native,run,env,request),
      changed:schedule,warn});
    let children;
    const observe=()=>{
      const projection=get(atom)?.projection;
      if (children!==projection?.subagents) {
        children=projection?.subagents;
        schedule();
      }
      if (projection && current()?.threadId===threadId && enabled()) {
        Promise.resolve(work.observe(projection)).catch(warn);
      }
    };
    let release;
    function refresh(visible) {
      if (visible && connected()) work.load?.();
      if (visible || organizer(current()).model) {
        release??=registry.subscribe(atom,observe);
        observe();
      } else if (release) {
        observe(); // invalidate an in-flight result after switching to manual
        release();
        release=undefined;
      }
    }
    return {reporter,work,refresh,threadInfo,threadsOf:card=>tools.cardThreads(card,work.list(),subagents(),env),dispose(){release?.();work.dispose();reporter.dispose();}};
  }

  // Desktop pauses animation frames in hidden windows. The explicit CLI
  // handoff follows native readiness and does not wait for a visible paint.
  function tryTransfer() {
    if (!storageKey || !config()?.homeDirectory) return;
    if (transfer && !busy && !readError && readyForDefault() && initialModel(root(),true)) {
      const id=transfer;
      transfer=undefined;
      transferring=true;
      tools.adoptAgent({id,native,env,run,projects,storage:localStorage,change,
        acknowledge:(plan,receipt)=>tools.createTaskStore(native,run,env,plan.homeId,null)({op:"adoption",receipt}),
        async prepare(homeId) {
          const home=lookup(homeId,read());
          if (!active(home)) return false;
          const work=tools.createWork({env,homeId,threadId:home.threadId,
            store:tools.createTaskStore(native,run,env,homeId,home.threadId)});
          try { return await work.load(); } finally { work.dispose(); }
        }})
        .catch(()=>warn(Error(tr("Home transfer failed.","Home 迁移失败。"))))
        .finally(()=>{ transferring=false; schedule(); });
    }
  }

  function render() {
    frame=0;
    if (!storageKey || !config()?.homeDirectory) {panels.sync(null);return;}
    const setupNotice=db.homes.length || transfer || transferring ? null : prepareDefault();
    if (!busy && connected()) for (const h of db.homes) remember(h);
    const ref=ui?.target?.threadRef;
    const viewed=forRef(ref);
    // A second window may be displaying a different Home. Persist actual
    // navigation only. Reacting to each storage event would ping-pong forever.
    if (viewed && viewed.id!==lastVisited && active(viewed)) {
      lastVisited=viewed.id;
      if (viewed.id!==db.selected) update(data=>{data.selected=viewed.id;});
    } else if (!viewed) lastVisited=undefined;
    const state=selected();
    const threads=new Map();
    for (const [tid,session] of sessions) {
      if (!db.homes.some(h=>h.threadId===tid && active(h))) {
        session.dispose();
        sessions.delete(tid);
      }
    }
    for (const h of db.homes) {
      const thread=active(h);
      threads.set(h.id,thread);
      if (!sessions.has(h.threadId) && thread) sessions.set(h.threadId,session(h));
      // First connected render per live Home. No polling, model call or file watcher.
      if (!checked.has(h.threadId) && sessions.has(h.threadId) && connected()) {
        checked.add(h.threadId);
        withRules(h,rules=>rules.refresh()).then(text=>{
          if (text==null) warn(Error(h.name+tr(" · Check instructions in Home settings."," · 请在 Home 设置中检查指令。")));
        }).catch(warn);
      }
      sessions.get(h.threadId)?.refresh(viewed?.threadId===h.threadId);
    }
    const ctx=viewed && active(viewed) && sessions.get(viewed.threadId);
    if (!ctx) panels.sync(null);
    else {
      const work=ctx.work;
      const {folders,excludedFolders,hiddenFolders}=sources(viewed);
      const links=[], memoryRuns=[];
      if (viewed.watches.length || viewed.watchAll) {
        const byId=new Map(shells().map(t=>[tools.homeWatchKey(t.environmentId,t.id),t]));
        const names=new Map(projects().map(p=>[p.id,p.title]));
        // A finished local job can invalidate an enabled source. Use the
        // existing shells only. Never subscribe to another chat's messages.
        const roots=new Set(folders.map(f=>keyOfPath(f.path)));
        const allowed=new Set(projects().filter(p=>p.workspaceRoot && roots.has(keyOfPath(p.workspaceRoot))).map(p=>p.id));
        const watched=viewed.watchAll ? byId.values() :
          viewed.watches.map(w=>byId.get(tools.homeWatchKey(w.environmentId,w.threadId)));
        for (const t of watched) {
          if (t?.environmentId!==env || t.archivedAt || t.deletedAt || !t.latestRun?.runId ||
              !allowed.has(t.projectId) || t.id.startsWith("home:")) continue;
          memoryRuns.push({instanceId:t.modelSelection?.instanceId || t.providerInstanceId,latestRun:t.latestRun});
        }
        for (const w of viewed.watches) {
          const t=byId.get(tools.homeWatchKey(w.environmentId,w.threadId));
          if (!t || t.archivedAt) continue;
          links.push({...w,...shellInfo(t),project:t.environmentId===env ? names.get(t.projectId) : undefined});
        }
      }
      const {threadsOf,threadInfo}=ctx;
      const count=tools.needsCount(work.list(),links,{threads:threadsOf,info:threadInfo});
      panels.sync({environmentId:env,memoryRuns,home:{...viewed,folders,excludedFolders,hiddenFolders},thread:active(viewed),
        manageSources:()=>showSettings(viewed,true).catch(warn),
        work,links,organizer:organizer(viewed),visit,threadsOf,threadInfo,readThread,
        isThreadAvailable:(id,environmentId=env)=>!!findIn(environmentId,id) || threadInfo({environmentId,threadId:id})!=null,count,taskUnread:count>0,zh:zh(),settings:showSettings,warn});
    }
    if (host?.isConnected) {
      const requested=lookup(settingsTarget?.id);
      const openMemorySources=!!(requested && settingsTarget?.openMemorySources);
      settingsTarget=undefined;
      tools.renderSettings(host,{zh:zh(),homes:db.homes,selected:requested || state,
        openMemorySources,memorySources:h=>sources(h).rows,setMemorySource,
        defaultPath:db.homes.length ? root()+"s/" : root(),organizers:taskCatalog(),homeInstance,changing:busy,
        setupNotice,setupError,canRemove:h=>connected() && !!replacement(db,h,active),
        rulesReady:h=>!!active(h) && connected(),
        modelLabel:h=>active(h)?.modelSelection?.model || tr("Unavailable","不可用"),
        create:input=>change("create",null,input),
        startFresh:h=>change("fresh",h),remove:h=>change("remove",h),open,patch,editors,skills,
        browse:window.desktopBridge?.pickFolder ? ()=>window.desktopBridge.pickFolder() : null});
    }
    const anchor=document.querySelector('[data-app-sidebar] [data-sidebar="group"],[data-sidebar="sidebar"] [data-sidebar="group"]');
    if (!anchor) sidebar.element.remove();
    else {
      if (sidebar.element.previousElementSibling!==anchor) anchor.after(sidebar.element);
      sidebar.render(db.homes,viewed,state,h=>threads.get(h.id));
    }
  }
  function schedule() {
    if (transfer) Promise.resolve().then(tryTransfer).catch(warn);
    for (const s of sessions.values()) s.reporter.update();
    if (!frame) frame = requestAnimationFrame(() => {
      try { render(); } catch(error) { console.error("Home",error); }
    });
  }
  function start() {
    if (started) return;
    started = true;
    const ready = () => {
      const local = get(native.primary);
      if (storageKey || !local) return;
      env = local;
      if (!config()?.homeDirectory) return;
      storageKey = "my-t3:homes:v2:" + env;
      registry.subscribe(commands.snapshotAtom(env),()=>{ if (transfer || !db.homes.length) schedule(); });
      reloadHomes();
    };
    registry.subscribe(native.primary, ready);
    registry.subscribe(present.serverConfigsAtom,ready);
    ready();
    for (const atom of [native.shells.threadShellsAtom, native.projectAtoms.projectsAtom,
        present.serverConfigsAtom, present.providersByEnvironmentAtom,native.summaries.connectedEnvironmentIdsAtom])
      if (atom) registry.subscribe(atom,schedule);
    window.addEventListener("storage",e=>{
      if (storageKey && (e.key === storageKey || e.key === null)) {
        reloadHomes();
      }
    });
    window.addEventListener("keydown",e=>{
      if (e.defaultPrevented || !storageKey || !(e.ctrlKey || e.metaKey) || e.altKey ||
          !e.shiftKey || e.code !== "Digit0" || e.isComposing || document.querySelector('[role="dialog"][aria-modal="true"],dialog[open]')) return;
      e.preventDefault();e.stopPropagation();
      if (!e.repeat) open().catch(warn);
    },true);
    new MutationObserver(records => {
      if (storageKey && records.some(r=>[...r.addedNodes].some(n=>n.nodeType===1 &&
          (n.matches('[data-sidebar="group"]') || n.querySelector('[data-sidebar="group"]'))))) schedule();
    }).observe(document.body,{childList:true,subtree:true});
  }
  function connect(next) { ui=next; start(); schedule(); }
  function settings() {
    const ref = React.useRef(null);
    React.useLayoutEffect(()=>{
      host=ref.current; start(); schedule();
      return ()=>{host=undefined;};
    },[]);
    return React.createElement("div",{className:"mth-host",ref});
  }
  const isActiveThread = (environmentId,threadId) => !!forRef({environmentId,threadId});
  function isHomeProject(environmentId,projectId,cwd) {
    if (!env || environmentId!==env || !config()?.homeDirectory) return false;
    const path = cwd ?? projects().find(p=>p.id===projectId)?.workspaceRoot;
    return !!path && (keyOfPath(path)===keyOfPath(root()) ||
      db.homes.some(h=>keyOfPath(h.path)===keyOfPath(path)));
  }
  return {connect,settings,actions,isActiveThread,isHomeProject,skills:{catalog:skills.catalog,prepare:skills.prepare},Scope:panels.Scope,Tabs:panels.Tabs,Body:panels.Body};
}
module.exports={installHome,createHomeRows,newHomeModel,readHomes,folder,unusedChat};
