"use strict";

// Resolve only live native folders. A saved selection never supplies a path to read.
function key(path) {
  if (typeof path !== "string") return "";
  const value = path.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!/^(?:[a-z]:)?\/[^/]/i.test(value) || /[\x00-\x1f]|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(value)) return "";
  return /^[a-z]:/i.test(value) ? value.toLowerCase() : value;
}

function memoryFolders(root, tracked, excluded = []) {
  const prefix = key(root) + "/";
  const skip = new Set(excluded.map(key));
  const linked = new Set(tracked.filter(f => !f?.discovered).map(f => key(f?.path)));
  return tracked.filter(f => {
    const path = key(f?.path);
    if (!path || skip.has(path)) return false;
    if (f.discovered && (f.discovered !== true || linked.has(path) || !path.startsWith(prefix))) return false;
    skip.add(path);
    return true;
  });
}

function memoryCatalog(home, homes, projects, env, config) {
  const matches = p => p.environmentId === env && !p.archivedAt && !p.deletedAt;
  const owner = projects.find(p => matches(p) && p.id === home.projectId && key(p.workspaceRoot) === key(home.path));
  const local = new Map(), choices = new Map(), reserved = new Set();
  if (!owner || !key(home.path)) return {rows:[],folders:[],excludedFolders:[],hiddenFolders:[],local,reserved};

  const base = config.homeDirectory.replace(/[\\/]+$/, "") + "/.t3";
  const blocked = new Set([base+"/scratch", config.scratchWorkspaceRoot, base+"/home",
    ...homes.map(h => h.path)].map(key));
  const owners = new Set(homes.map(h => h.projectId));
  const hidden = new Set((home.excludedFolders || []).map(key));
  const hiddenIds = new Set(home.excludedProjectIds || []);
  const remembered = new Map((home.memoryProjects || []).map(p => [p.projectId,p]));
  for (const p of projects) {
    if (p.environmentId !== env) continue;
    const root = key(p.workspaceRoot);
    if (p.isScratch || owners.has(p.id)) {
      blocked.add(root);
      reserved.add(p.id);
    } else if (matches(p) && root && p.id) local.set(p.id,p);
  }

  function add(path, name, kind, projectId) {
    const id = key(path);
    if (blocked.has(id)) return;
    const existing = choices.get(id);
    // Prefer a linked folder's label while keeping its native identity on moves.
    if (existing) existing.projectId ??= projectId;
    else choices.set(id,{path, name:name || path.replaceAll("\\","/").split("/").filter(Boolean).pop(), projectId, kind});
  }
  for (const f of memoryFolders(home.path, owner.trackedFolders || []))
    add(f.path, f.name, f.discovered ? "discovered" : "tracked");
  for (const [id,p] of local) {
    const path = key(p.workspaceRoot);
    if (blocked.has(path)) { reserved.add(id); local.delete(id); continue; }
    const saved = remembered.get(id);
    const kind = !saved || key(saved.path) !== path ? "available" : saved.launched ? "launched" : "manual";
    add(p.workspaceRoot, p.title, kind, id);
  }

  const order = {tracked:0,discovered:1,launched:2,manual:3,available:3};
  const rows = [...choices.values()].sort((a,b) => order[a.kind] - order[b.kind] ||
    a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  const isHidden = r => hidden.has(key(r.path)) || hiddenIds.has(r.projectId);
  for (const row of rows) row.enabled = row.kind !== "available" && !isHidden(row);
  const folders = rows.filter(r => r.enabled).map(({name,path}) => ({name,path}));
  // Claude flattens punctuation in native folder names. Guard ambiguous names
  // even if the other project is hidden or hasn't been selected. No file I/O.
  const encoded = path => key(path).replace(/[^a-z0-9]/gi, "-");
  const used = new Set([home.path,...folders.map(f=>f.path)].map(encoded));
  const excludedFolders = [...new Set([...blocked,...hidden,...rows.filter(r=>!r.enabled).map(r=>r.path)])]
    .filter(path => path && used.has(encoded(path)) && key(path)!==key(home.path));
  const hiddenFolders = rows.filter(isHidden).map(r => r.path);
  return {rows,folders,excludedFolders,hiddenFolders,local,reserved};
}

// A click changes only this path. Re-resolve against the latest Home and project
// snapshot so a second window cannot replace unrelated selections or exclusions.
function chooseSource(home, catalog, row, enabled) {
  const current = catalog.rows.find(r => key(r.path)===key(row.path) && r.projectId===row.projectId);
  if (!current || typeof enabled !== "boolean") return false;
  const path = key(current.path);
  const hidden = new Set((home.excludedFolders || []).map(key));
  if (current.projectId) {
    const ids = new Set(home.excludedProjectIds || []);
    if (enabled) ids.delete(current.projectId);
    else ids.add(current.projectId);
    home.excludedProjectIds = [...ids];
  }
  if (!enabled) hidden.add(path);
  else {
    hidden.delete(path);
    if (current.kind === "available") {
      const {projectId} = current;
      home.memoryProjects = (home.memoryProjects || []).filter(p => p.projectId !== projectId);
      home.memoryProjects.push({projectId,path:current.path});
    }
  }
  home.excludedFolders = [...hidden];
  return true;
}

// Only the Home reporter can mark a verified launch. Save its primary checkout
// once, independent of the chat's lifetime, worktree and watch settings.
function rememberLaunches(home, catalog, env, find) {
  let changed = false;
  for (const watch of home.watches) {
    if (watch.reason !== "launched" || watch.environmentId !== env || watch.memoryChecked) continue;
    const thread = find(watch.threadId);
    if (!thread || thread.environmentId !== env || thread.archivedAt || thread.deletedAt ||
        thread.id.startsWith("home:") || thread.lineage?.relationshipToParent === "subagent" ||
        thread.source?.createdBy !== "agent" || thread.source.creationSource !== "mcp") continue;
    const project = catalog.local.get(thread.projectId);
    if (!project && !catalog.reserved.has(thread.projectId)) continue;
    watch.memoryChecked = true;
    changed = true;
    if (!project) continue;
    const saved = home.memoryProjects ??= [];
    const match = saved.find(p => p.projectId === project.id);
    if (match) Object.assign(match,{path:project.workspaceRoot,launched:true});
    else saved.push({projectId:project.id,path:project.workspaceRoot,launched:true});
  }
  return changed;
}

module.exports = { memoryFolders, memoryCatalog, chooseSource, rememberLaunches };
