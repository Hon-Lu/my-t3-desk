"use strict";

// One shot, launched only by an explicit local settings change. The frontend
// passes a random request id. Folders and skill names never enter a shell.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");

const key = p => path.resolve(p).toLowerCase();
const same = (a, b) => key(a) === key(b);
const roots = { claude: [".claude"], codex: [".codex", ".agents"] };
const validId = id => typeof id === "string" && /^[a-z0-9_-]{1,128}$/i.test(id);
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const fail = reason => { throw Object.assign(new Error(reason), { reason }); };

function directory(base, parts, create = false) {
  let dir = base;
  for (const part of parts) {
    dir = path.join(dir, part);
    const item = stat(dir);
    if (!item && !create) return null;
    if (!item) fs.mkdirSync(dir);
    else if (item.isSymbolicLink() || !item.isDirectory()) fail("unsafe");
  }
  if (!same(fs.realpathSync.native(dir), dir)) fail("unsafe");
  return dir;
}

function aliasFor(provider, target) {
  const tag = createHash("sha256").update(provider + "/" + key(target)).digest("hex").slice(0, 12);
  const name = path.basename(target).toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 44);
  return "desk-" + tag + "--" + name;
}

// Inspect just the provider's direct skill directories. Never follow another
// Agent's junctions, recurse through a project, or copy the user's skill files.
function plan(project, sources, disabled = []) {
  const links = [], seen = new Set(), selected = [];
  const blocked = new Set(disabled.map(name => name.toLowerCase()));
  const folders = new Map(project.folders.map(f => [key(f.path), f]));
  for (const { path: requested, provider } of sources) {
    if (process.platform === "win32" && !/^[A-Z]:[\\/]/i.test(requested)) fail("changed");
    const folder = folders.get(key(requested));
    if (!folder || !Object.hasOwn(roots, provider) || !path.isAbsolute(requested) ||
        same(folder.path, project.root) || seen.has(provider + key(requested))) fail("changed");
    seen.add(provider + key(requested));
    selected.push({ path: folder.path, provider });
    if (!stat(folder.path)) fail("missing");
    const base = directory(folder.path, []);
    for (const sub of roots[provider]) {
      const dir = directory(base, [sub, "skills"]);
      if (!dir) continue;
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        if (item.name.startsWith(".") || item.isSymbolicLink() || !item.isDirectory()) continue;
        const target = path.join(dir, item.name);
        const entry = path.join(target, "SKILL.md");
        if (!stat(entry)?.isFile() || !same(fs.realpathSync.native(entry), entry)) continue;
        // An alias must not turn an explicitly disabled name back on.
        const alias = aliasFor(provider, target);
        if (blocked.has(item.name.toLowerCase()) || blocked.has(alias)) continue;
        links.push({ provider, source: base, target, alias });
      }
    }
  }
  return { root: project.root, sources: selected, links };
}

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
}

// Junctions in a Git project must not stage another repository or its files.
// Ignore only the generated names, locally. Leave the tracked .gitignore alone.
function ignoreLinks(root, paths) {
  let dir = root;
  while (!stat(path.join(dir, ".git"))) {
    if (dir === path.dirname(dir)) return;
    dir = path.dirname(dir);
  }
  try {
    const top = git(root, "rev-parse", "--show-toplevel");
    const exclude = git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
    const lines = [];
    // Keep each command below Windows' argument limit even with many skills.
    for (let i = 0; i < paths.length; i += 32) {
      if (git(root, "ls-files", "--", ...paths.slice(i, i + 32))) fail("git");
    }
    for (const file of paths) {
      const name = path.relative(top, file).replaceAll("\\", "/");
      if (name.startsWith("../") || /[\r\n]/.test(name)) fail("git");
      lines.push("/" + name.replace(/[\\?*\[]/g, "\\$&"));
    }
    if (!same(fs.realpathSync.native(path.dirname(exclude)), path.dirname(exclude)) ||
        (stat(exclude) && !stat(exclude).isFile())) fail("git");
    const before = stat(exclude) ? fs.readFileSync(exclude, "utf8") : "";
    const existing = new Set(before.split(/\r?\n/));
    const extra = lines.filter(line => !existing.has(line));
    if (extra.length) {
      const eol = before.match(/\r?\n/)?.[0] ?? "\r\n";
      fs.appendFileSync(exclude, (before && !before.endsWith("\n") ? eol : "") + extra.join(eol) + eol);
    }
    // check-ignore succeeds if *any* argument matched. Require one NUL-
    // terminated result per path, including paths with spaces or non-ASCII.
    const matches = execFileSync("git", ["-C", root, "check-ignore", "-z", "--stdin"],
      { input: paths.join("\0") + "\0", encoding: "utf8", windowsHide: true, stdio: "pipe" });
    if (matches.split("\0").length !== paths.length + 1) fail("git");
  } catch { fail("git"); }
}

function location(root, link, create) {
  if (!Object.hasOwn(roots, link.provider) || link.alias !== aliasFor(link.provider, link.target)) fail("unsafe");
  const parent = directory(root, [roots[link.provider][0], "skills"], create);
  return parent && path.join(parent, link.alias);
}

function owns(file, target) {
  const item = file && stat(file);
  if (!item) return false;
  if (!item.isSymbolicLink() || !same(fs.readlinkSync(file), target)) fail("conflict");
  return true;
}

function reconcile(project, prior, next, publish) {
  const root = directory(project.root, []);
  if (prior && !same(prior.root, root)) fail("changed");
  const previous = new Map((prior?.links ?? []).map(link => [link.alias, link]));
  const keep = new Set(), create = [], remove = [];
  for (const link of next.links) {
    const file = location(root, link, true);
    if (keep.has(link.alias) || (stat(file) && !previous.has(link.alias))) fail("conflict");
    keep.add(link.alias);
    if (!owns(file, link.target)) create.push({ file, link });
  }
  for (const link of previous.values()) {
    const file = location(root, link, false);
    if (!keep.has(link.alias) && owns(file, link.target)) remove.push({ file, link });
  }
  if (create.length) ignoreLinks(root, create.map(item => item.file));
  const undo = [];
  try {
    for (const { file, link } of create) {
      fs.symlinkSync(link.target, file, "junction");
      undo.push(() => { if (owns(file, link.target)) fs.unlinkSync(file); });
    }
    for (const { file, link } of remove) {
      if (!owns(file, link.target)) continue;
      fs.unlinkSync(file);
      undo.push(() => fs.symlinkSync(link.target, file, "junction"));
    }
    publish(next);
  } catch (error) {
    for (const rollback of undo.reverse()) {
      try { rollback(); } catch { fail("conflict"); }
    }
    throw error;
  }
}

function configuration(home, input) {
  const data = path.join(home, "userdata");
  if (![input.project, input.environment].every(validId) ||
      fs.readFileSync(path.join(data, "environment-id"), "utf8").trim() !== input.environment) fail("changed");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(data, "statev2.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT workspace_root,tracked_folders_json FROM projection_projects WHERE project_id=? AND archived_at IS NULL AND deleted_at IS NULL").get(input.project);
    if (!row || !same(row.workspace_root, input.root)) fail("changed");
    if (process.platform === "win32" && !/^[A-Z]:[\\/]/i.test(row.workspace_root)) fail("changed");
    const root = row.workspace_root;
    const folders = db.prepare("SELECT workspace_root FROM projection_projects WHERE archived_at IS NULL AND deleted_at IS NULL AND project_id<>?").all(input.project)
      .filter(p => p.workspace_root && path.isAbsolute(p.workspace_root)).map(p => ({path:p.workspace_root}));
    for (const folder of JSON.parse(row.tracked_folders_json || "[]")) {
      if (!folder?.path || !path.isAbsolute(folder.path)) continue;
      if (folder.discovered) {
        const relative = path.relative(root, folder.path);
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
      }
      folders.push({path:folder.path});
    }
    return { root, folders };
  } finally { db.close(); }
}

function publish(file, result) {
  const temp = file + "." + randomUUID() + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(result), { flag: "wx" });
  try { fs.renameSync(temp, file); }
  finally { if (stat(temp)) fs.unlinkSync(temp); }
}

function sync(home, input, id, dir) {
  const project = configuration(home, input);
  const file = path.join(dir, "skills-" + input.project + ".json");
  const lock = file + ".lock";
  const handle = fs.openSync(lock, "wx");
  try {
    const prior = stat(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    if ((prior?.revision ?? null) !== input.revision) fail("changed");
    const next = plan(project, input.sources, input.disabled);
    reconcile(project, prior, { ...next, revision: id }, result => publish(file, result));
    return next.links.length;
  } finally {
    fs.closeSync(handle);
    fs.unlinkSync(lock);
  }
}

if (require.main === module) {
  const id = process.argv[2];
  if (!/^[a-f0-9-]{36}$/.test(id)) process.exit(1);
  const input = JSON.parse(Array.from({ length: 64 }, (_, i) =>
    process.env["MY_T3_SKILLS_" + i] || "").join(""));
  if (input.id !== id) process.exit(1);
  if (!validId(input.project)) process.exit(1);
  const file = path.join(__dirname, "result-" + input.project + ".json");
  try {
    if (Math.abs(Date.now() - input.time) > 30000) fail("changed");
    const count = sync(path.resolve(__dirname, "../../.."), input, id, __dirname);
    publish(file, { id, count });
  } catch (error) {
    publish(file, { id, error: error.reason || "unavailable" });
  }
}

module.exports = { plan, reconcile, sync, aliasFor };
