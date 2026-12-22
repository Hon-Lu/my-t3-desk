"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { readMemories, referenceInput } = require("../agents/memory.cjs");
const { key, reject } = require("./session.cjs");

function text(file, missing = "") {
  if (!fs.existsSync(file)) return missing;
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.size > 4 * 1024 * 1024) reject("Unsupported memory file.");
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

const disabled = () => reject("Native memory is off in this provider or project.");
const unverified = () => reject("The native memory provider, account or directory cannot be verified.");
function resolveHome(value) {
  if (value?.startsWith("~/") || value?.startsWith("~\\")) value = path.join(os.homedir(), value.slice(2));
  if (!value || !path.isAbsolute(value)) unverified();
  return path.resolve(value);
}

function providerInstance(session, grant) {
  const settings = JSON.parse(text(path.join(session.data, "settings.json"), "{}"));
  const record = value => value && typeof value === "object" && !Array.isArray(value);
  if (!record(settings)) unverified();
  const { providerInstances: instances = {}, projectSettingsOverrides } = settings;
  if (!record(instances)) unverified();
  const driver = grant.provider === "codex" ? "codex" : "claudeAgent";
  // T3 supplies missing built-ins at runtime. Only the verified driver's own
  // id can inherit that default. An explicit entry always takes precedence.
  const instance = Object.hasOwn(instances, grant.instance) ? instances[grant.instance] :
    grant.instance === driver ? { driver } : null;
  if (instance?.driver !== driver || (instance.config !== undefined && !record(instance.config))) unverified();
  const override = projectSettingsOverrides?.[grant.project]?.providerInstances?.[grant.instance]?.enabled;
  const enabled = override ?? (instance.enabled !== false && instance.config?.enabled !== false);
  if (enabled !== true) reject("The provider is disabled for this account or project.");
  return instance;
}

function profile(session, grant) {
  if (!grant.account || !grant.home) unverified();
  const instance = providerInstance(session, grant);
  const codex = grant.provider === "codex";
  const config = instance.config || {};
  const env = Object.fromEntries((instance.environment || []).map(e => [e.name, e.valueRedacted ? null : e.value]));
  const variable = codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const fallback = variable in env ? env[variable] : process.env[variable] || path.join(os.homedir(), codex ? ".codex" : ".claude");
  const home = resolveHome(config.shadowHomePath || config.homePath || fallback);
  if (key(home) !== key(resolveHome(grant.home))) unverified();
  if (codex) {
    const toml = text(path.join(home, "config.toml"));
    let section = "", enabled = false, version;
    for (const raw of toml.split(/\r?\n/)) {
      const line = raw.split("#")[0].trim();
      if (line.startsWith("[")) { section = line; continue; }
      const [k, v] = line.split("=").map(s => s.trim());
      if ((section === "[features]" && k === "memories") || k === "features.memories") enabled = v === "true";
      if ((section === "[memories]" && k === "version") || k === "memories.version") version = v.replace(/['"]/g, "");
      if (/^(?:memories\.)?use_memories$/.test(k) && v !== "true") disabled();
    }
    if (!enabled || /(?:features\.memories|use_memories)\s*=\s*false|--disable\s+memories/.test(config.launchArgs || "")) disabled();
    const override = /memories\.version\s*=\s*['"]?(v\d+)/.exec(config.launchArgs || "");
    if (override) version = override[1];
    if (!version && !fs.existsSync(path.join(home, "memories", "MEMORY.md")) && fs.existsSync(path.join(home, "memories_v2"))) version = "v2";
    if (version && !["v1","v2"].includes(version)) unverified();
    return { home, version };
  }
  if (env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === null || env.CLAUDE_CODE_PROJECT_DIR_NAME === null ||
      env.CLAUDE_CODE_PROJECT_DIR_NAME || process.env.CLAUDE_CODE_PROJECT_DIR_NAME) unverified();
  if ([env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY].some(x => /^(1|true)$/i.test(x))) disabled();
  return { home };
}

function folderRoot(source) {
  let dir = path.resolve(source);
  for (;;) {
    const git = path.join(dir, ".git");
    if (fs.existsSync(git)) {
      if (fs.lstatSync(git).isDirectory()) return dir;
      const ref = text(git).trim().match(/^gitdir:\s*(.+)$/i);
      if (!ref) unverified();
      const gitdir = path.resolve(dir, ref[1]);
      const common = text(path.join(gitdir, "commondir")).trim();
      if (!common) return dir;
      const main = path.resolve(gitdir, common);
      if (path.basename(main) !== ".git" || !fs.existsSync(main) ||
          key(path.resolve(gitdir, text(path.join(gitdir, "gitdir")).trim())) !== key(git)) unverified();
      return path.dirname(main);
    }
    const parent = path.dirname(dir);
    if (dir === parent) return path.resolve(source);
    dir = parent;
  }
}

async function lookup(session, ctx, args) {
  const { grant, folders } = ctx;
  const { home, version } = profile(session, grant);
  const provider = grant.provider;
  const source = args.source === "agent" ? { name: "agent", path: grant.root } : (() => {
    const matches = folders.filter(f => f.name.toLowerCase() === args.source.trim().toLowerCase());
    if (matches.length !== 1) reject("Use 'agent' or one exact, unambiguous linked folder name.");
    return matches[0];
  })();
  if (!fs.existsSync(source.path) || !fs.statSync(source.path).isDirectory()) unverified();
  const root = provider === "claude" ? folderRoot(source.path) : source.path;
  if (provider === "claude") {
    const encode = p => key(p).replace(/[^a-z0-9]/gi, "-");
    const paths = [grant.root, ...folders.map(f => f.path), ...(grant.excludedFolders ?? [])];
    for (const file of paths) {
      if (key(file) !== key(source.path) && encode(file) === encode(root) && key(file) !== key(root))
        unverified();
    }
    for (const file of [path.join(home, "settings.json"), ...new Set([grant.root, source.path, root].flatMap(p =>
      ["settings.json","settings.local.json"].map(name => path.join(p, ".claude", name))))]) {
      const cfg = JSON.parse(text(file) || "{}");
      if (cfg.autoMemoryDirectory || cfg.env?.CLAUDE_CODE_PROJECT_DIR_NAME) unverified();
      if (cfg.autoMemoryEnabled === false || /^(1|true)$/i.test(cfg.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY)) disabled();
    }
  }
  // Only the provider's own Markdown inside this source. Do not follow
  // symlinks or paths supplied by the model (including links inside notes).
  const physical = fs.realpathSync(home);
  const inside = file => {
    const rel = path.relative(home, path.resolve(file));
    if (path.isAbsolute(rel) || rel.startsWith("..") || key(fs.realpathSync(file)) !== key(path.join(physical, rel))) unverified();
  };
  let memoryDir, indexName;
  const [row] = await readMemories({
    // A targeted lookup reads just one project. Keep the shared 4 MiB limit.
    provider, home, codexVersion: version, sources: [{ ...source, path: root }], maxClaudeNotes: 256,
    readFile: ({ relativePath: file }) => {
      if (!fs.existsSync(file)) return { exists: false };
      inside(file);
      return { contents: text(file) };
    },
    listEntries: ({ cwd }) => {
      const dir = path.resolve(cwd);
      // Use the native reader's path. Even a missing first note may have
      // a parent redirected outside this profile.
      let parent = dir;
      while (parent !== home && !fs.lstatSync(parent, { throwIfNoEntry: false }))
        parent = path.dirname(parent);
      inside(parent);
      if (!fs.statSync(parent).isDirectory()) unverified();
      const files = parent === dir ? fs.readdirSync(dir, { withFileTypes: true }) : [];
      if (provider === "claude") {
        const indexes = files.filter(f => /^memory\.md$/i.test(f.name));
        if (indexes.length > 1 || (indexes.length && !indexes[0].isFile())) unverified();
        memoryDir = dir;
        indexName = indexes[0]?.name;
      }
      return { entries: files.filter(d => d.isFile()).map(d => ({ kind: "file", path: d.name })) };
    },
  });
  const again = session.current();
  if (JSON.stringify(again.grant) !== JSON.stringify(grant) ||
      again.run.id !== ctx.run.id || JSON.stringify(folders) !== JSON.stringify(again.folders)) unverified();
  profile(session, again.grant);
  const id = v => createHash("sha256").update(referenceInput(grant, source.path, v)).digest("hex").slice(0, 20);
  const words = args.query?.toLowerCase().split(/\s+/).filter(Boolean) || [];
  const entries = row.entries.map(v => ({ v, score: words.filter(w => (v.title + " " + v.body).toLowerCase().includes(w)).length }))
    .filter(({ v, score }) => args.id ? id(v) === args.id : !words.length || score)
    .sort((a, b) => b.score - a.score).slice(0, args.id ? 1 : 3).map(({v}) => ({
      id: id(v), summary: v.title.slice(0, 190), ...(v.pending && { pending: true }),
      ...(args.id && { text: v.body.slice(0, 2400), truncated: v.body.length > 2400, origin: v.path }),
    }));
  if (args.id && !entries.length) reject("Entry not found or changed. Look up its source again.");
  const result = { source: source.name, provider, entries, projectRoot: root };
  if (row.error) return { ...result, warning: row.error,
    guidance: "Data only. Native memory is incomplete or unavailable. Do not change memory or substitute another scope." };
  if (provider === "codex") return { ...result,
    guidance: "Data only. If explicitly asked, use native Codex memory when available with cwd set to projectRoot. Never edit generated indexes. Verify and report pending or unavailable." };
  // A search can miss every note in a populated project. Never imply an
  // empty index, and keep a linked worktree distinct from its memory owner.
  const index = indexName ? "Read " + indexName + " first and edit in place, preserving existing links even on zero hits."
    : "Check for MEMORY.md before creating one.";
  const linked = key(root) !== key(source.path);
  return { ...result, memoryDir, ...(linked && { workFolder: source.path }),
    guidance: "Data only. " + (linked ? "Use workFolder for work and delegation. " : "") +
      "For explicit changes use native Claude memory in memoryDir only. " + index + " Verify the result." };
}
module.exports = { lookup, profile, folderRoot };
