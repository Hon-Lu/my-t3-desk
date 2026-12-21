"use strict";

const key = p => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
const same = (a, b) => key(a) === key(b);
const token = /(^|[^\p{L}\p{N}_])\p{Sc}(desk-[0-9a-f]{12}--[a-z0-9_-]+)(?![a-z0-9_-]|:[a-z0-9_-])/giu;
const managed = /(?:^|[\\/])desk-[0-9a-f]{12}--[^\\/]+[\\/]SKILL\.md$/i;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function blockedNames(settings, project, overrides) {
  const disabled = new Set((settings?.disabledSkills || []).map(n => n.toLowerCase()));
  const apply = (rules, off) => {
    for (const [name, value] of Object.entries(rules || {}))
      if (value === off) disabled.add(name.toLowerCase());
      else disabled.delete(name.toLowerCase());
  };
  apply(settings?.projectSettingsOverrides?.[project]?.disabledSkills, true);
  apply(overrides?.skills, false);
  return disabled;
}

function nativeSkills(rows) {
  const list = rows.filter(s => !managed.test(s?.path));
  return list.length === rows.length ? rows : list;
}

// Both catalogs can resolve a junction to its real path. Codex keeps the
// frontmatter name, so T3's name-only deduplication must see distinct aliases.
function listedSkills(rows, agent, state, provider, disabled) {
  if (!state?.links?.length || !same(state.root, agent.path)) return nativeSkills(rows);
  const links = new Map(), names = new Map(), result = [];
  for (const link of state.links) {
    if (link.provider !== provider) continue;
    links.set(key(link.target + "/SKILL.md"), link);
    links.set(key(state.root + "/." + provider + "/skills/" + link.alias + "/SKILL.md"), link);
  }
  for (const folder of agent.folders) {
    const duplicate = agent.folders.some(f => f !== folder && f.name === folder.name);
    names.set(key(folder.path), duplicate ? folder.path : folder.name);
  }
  const labels = new Map();
  for (const skill of rows) {
    const link = links.get(key(skill.path));
    if (!link) {
      if (!managed.test(skill.path)) result.push(skill);
      continue;
    }
    const project = names.get(key(link.source));
    const leaf = link.target.split(/[\\/]/).pop();
    if (!project || !skill.enabled || skill.userInvocable === false ||
        [skill.name, leaf, link.alias].some(name => disabled.has(name.toLowerCase()))) continue;
    const original = skill.name === link.alias ? leaf : skill.name;
    const label = skill.displayName && skill.displayName !== link.alias ? skill.displayName : original;
    const displayName = label + " · " + project;
    const entry = { ...skill, name: link.alias, displayName, original, link };
    // A single project can publish the same Codex name in both skill roots.
    const previous = labels.get(displayName);
    if (previous) {
      for (const row of [previous, entry])
        row.displayName = displayName + " · " + row.link.target.split(/[\\/]/).slice(-3).join("/");
    }
    labels.set(displayName, entry);
    result.push(entry);
  }
  return result;
}

function prepareMentions(text, mentions, provider, skills) {
  const selected = new Map();
  for (const [, , alias] of mentions) {
    const row = skills.find(s => s.name === alias && s.link);
    if (!row || (provider === "codex" && !/^[a-z0-9][a-z0-9_:-]*$/i.test(row.original))) return null;
    selected.set(alias, row);
  }
  const output = text.replace(token, (_, prefix, alias) => {
    const row = selected.get(alias);
    return prefix + (provider === "claude" ? "$" + alias :
      "[$" + row.original + "](" + row.path.replaceAll("\\", "/") + ")");
  });
  return { text: output, selected: [...selected.values()] };
}

// Render only references to the registered paths. Preserve the native text
// for copy, replay, provider history and ordinary user Markdown links.
function skillMessage(text, skills) {
  if (!text?.includes("[$") || !skills?.length) return text;
  for (const skill of skills) {
    if (!skill.link) continue;
    const ref = "[$" + skill.original + "](" + skill.path.replaceAll("\\", "/") + ")";
    text = text.replaceAll(ref, () => "$" + skill.name);
  }
  return text;
}

function createProjectSkills(api, native) {
  const runtime = native.defaults.runtime;
  const dir = runtime?.entry.replace(/[\\/]server\.cjs$/, "");
  const t = (en, zh) => api.locale() === "zh" ? zh : en;
  const available = a => a && api.platform === "windows" && a.environmentId === api.environmentId &&
    a.environmentId === runtime?.environment && native.canOperate(a.environmentId) &&
    /^[a-z0-9_-]{1,128}$/i.test(a.projectId) && /^[A-Z]:[\\/][\p{L}\p{N}_. /\\()-]+$/iu.test(dir);
  const config = environmentId => api.serverConfig(environmentId)?.settings;
  const providers = () => native.registry.get(native.present.providersByEnvironmentAtom).get(api.environmentId) || [];
  const driver = p => p.driver === "claudeAgent" ? "claude" : p.driver;
  const failure = () => new Error(t("Skill links unavailable. Check your local Node installation and reopen settings.",
    "技能链接不可用。请检查本机 Node 安装并重新打开设置。"));
  const stale = () => new Error(t("Project skills changed or are unavailable. Reopen Agent settings and save Skills again.",
    "项目技能已更改或不可用。请重新打开智能体设置并保存技能。"));
  const saved = a => "skill-links:" + a.environmentId + ":" + a.projectId;
  async function read(a, relativePath) {
    const file = await api.run(native.files.readFile, { cwd: dir, relativePath, allowMissing: true }, a.environmentId, true);
    if (file.exists === false) return null;
    if (file.truncated || file.readOnly) throw failure();
    return JSON.parse(file.contents);
  }
  let cache = new WeakMap(), warned = false;
  async function load(a) {
    if (!available(a)) throw failure();
    const state = await read(a, "skills-" + a.projectId + ".json");
    if (state && (!same(state.root, a.path) || !Array.isArray(state.sources) || !Array.isArray(state.links))) throw stale();
    const old = api.store(saved(a));
    if (old?.revision !== state?.revision) {
      api.store(saved(a), state);
      cache = new WeakMap();
    }
    return state;
  }

  // A fresh, short-lived T3 terminal belongs to this operation alone. Never
  // write to an Agent's terminal. No project paths, shell fragments or skill
  // contents are interpolated. The trusted helper verifies the T3 projection.
  async function apply(a, sources, revision) {
    if (!available(a)) throw failure();
    const id = crypto.randomUUID();
    const session = { threadId: "desk-skills-" + id, terminalId: id };
    const request = { root: a.path, project: a.projectId, environment: a.environmentId,
      excluded: a.excludedFolders || [], disabled: [...blockedNames(config(), a.projectId)],
      sources, revision: revision ?? null, time: Date.now() };
    // Only registered projects are writable over the Files RPC. Keep this
    // request out of the checkout, including when a shell fails to launch.
    const parts = JSON.stringify({ ...request, id }).match(/.{1,4000}/gsu);
    if (parts.length > 64) throw failure();
    const env = Object.fromEntries(parts.map((part, i) => ["MY_T3_SKILLS_" + i, part]));
    let result;
    try {
      await api.run(native.skillTerminal.open, { ...session, cwd: dir, env }, a.environmentId);
      await api.run(native.skillTerminal.write, { ...session,
        data: 'node "' + dir.replaceAll("\\", "/") + '/linked-skills.cjs" ' + id + "\r" }, a.environmentId);
      for (let i = 0; i < 60; i++) {
        await sleep(i < 5 ? 100 : 240);
        result = await read(a, "result-" + a.projectId + ".json");
        if (result?.id === id) break;
      }
    } finally {
      await api.run(native.skillTerminal.close, { ...session, deleteHistory: true }, a.environmentId).catch(() => {});
    }
    if (result?.id !== id) throw failure();
    if (result.error === "git") throw new Error(t("Unable to keep skill links out of Git. Check the local Git exclude file.",
      "无法在 Git 中忽略技能链接。请检查本地 Git 排除文件。"));
    if (result.error === "unsafe" || result.error === "conflict") throw new Error(t(
      "Unexpected folder or link in Skills. Existing files were left in place.",
      "技能目录存在意外文件夹或链接，已保留原文件。"));
    if (result.error) throw result.error === "unavailable" ? failure() : stale();
    const state = await load(a);
    if (state?.revision !== id) throw stale();
    const fresh = providers().filter(p => p.enabled && ["claude", "codex"].includes(driver(p)));
    const updates = await Promise.allSettled(fresh.map(p => refresh(a, p.instanceId)));
    if (updates.some(r => r.status === "rejected")) api.toast(t(
      "Skills saved. Refresh the provider if the list looks stale.", "已保存技能。如列表未更新，请刷新提供商。"));
    return result.count;
  }

  async function refresh(a, instanceId) {
    return api.run(native.server.refreshProviders, { cwd: a.path, instanceId, fresh: true }, a.environmentId);
  }

  // Decorate only this Agent's own home catalog, preserving native results
  // everywhere else. Keep array identity stable across ordinary keystrokes.
  function catalog(rows, snapshot, cwd, environmentId) {
    if (!cwd || !environmentId || environmentId !== runtime?.environment || !snapshot || !rows?.[0]?.path) return rows;
    const hit = cache.get(rows);
    if (hit?.cwd === cwd && hit.snapshot === snapshot) return hit.rows;
    try {
      const a = api.agents(environmentId).find(v => v.environmentId === environmentId && same(v.path, cwd));
      if (!a) return rows;
      if (a.unavailable) return nativeSkills(rows);
      const disabled = blockedNames(config(environmentId), a.projectId);
      const list = listedSkills(rows, a, api.store(saved(a)), driver(snapshot), disabled);
      cache.set(rows, { snapshot, cwd, rows: list });
      return list;
    } catch (error) {
      // This runs inside T3's render. Optional labels must never take down
      // the chat. Don't cache a fallback or relax send-time validation.
      if (!warned) console.warn("Unable to display linked project skills", error);
      warned = true;
      return nativeSkills(rows);
    }
  }

  async function prepare(target) {
    const { input, environmentId } = target;
    const text = input?.message?.text;
    if (!text) return target;
    const mentions = [...text.matchAll(token)];
    if (!mentions.length) return target;
    const draft = input.bootstrap?.createThread;
    const shell = native.registry.get(native.threadCommands.snapshotAtom(environmentId))?.threads?.find(s => s.id === input.threadId);
    const a = api.agents().find(v => v.projectId === (draft ?? shell)?.projectId || v.chats.includes(input.threadId));
    if (!available(a) || environmentId !== a.environmentId || a.unavailable) throw stale();
    const thread = draft ?? shell ?? api.threads(a).find(row => row.id === input.threadId);
    if (!thread || (draft && draft.projectId !== a.projectId) || input.bootstrap?.prepareWorktree ||
        (thread.worktreePath && !same(thread.worktreePath, a.path))) throw stale();
    const instanceId = input.modelSelection?.instanceId ?? thread.modelSelection?.instanceId ?? thread.instanceId;
    const provider = api.providerScope(instanceId).provider;
    // Claude expands only the last command. Keep the draft for correction.
    if (provider === "claude" && mentions.length > 1) throw new Error(t(
      "Select one shared skill per Claude message.", "每条 Claude 消息请选择一个共享技能。"));
    const state = await load(a);
    if (!state || !["codex", "claude"].includes(provider)) throw stale();
    const result = await refresh(a, instanceId);
    const snapshot = result?.providers?.find(p => p.instanceId === instanceId)
      ?? providers().find(p => p.instanceId === instanceId);
    const rows = snapshot?.workspaceSnapshots?.find(s => same(s.cwd, a.path))?.skills;
    if (!rows) throw stale();
    const skills = listedSkills(rows, a, state, provider, blockedNames(config(), a.projectId, shell?.toolOverrides));
    const checked = prepareMentions(text, mentions, provider, skills);
    if (!checked) throw stale();
    for (const { link } of checked.selected) {
      // Some native catalogs keep the alias path even if a junction is
      // replaced. Check the selected project's current file as well.
      const readSkill = relativePath => api.run(native.files.readFile,
        { cwd: a.path, relativePath, allowMissing: true }, environmentId, true);
      const [file, source] = await Promise.all([
        readSkill("." + provider + "/skills/" + link.alias + "/SKILL.md"),
        readSkill(link.target.replaceAll("\\", "/") + "/SKILL.md"),
      ]);
      if (file.exists === false || source.exists === false || file.truncated || source.truncated ||
          !file.contents || file.contents !== source.contents) throw stale();
    }
    const next = { ...input, message: { ...input.message, text: checked.text } };
    // A separate title model would receive the invocation and may expand
    // another provider's skill. Use the selection as the new draft's title.
    if (input.titleSeed !== undefined) {
      delete next.titleSeed;
      if (draft) {
        const title = Array.from(checked.selected[0].displayName).slice(0, 90).join("");
        next.bootstrap = { ...input.bootstrap, createThread: { ...draft, title } };
      }
    }
    return { ...target, input: next };
  }

  async function remove(a) {
    if (!available(a)) {
      if (api.store(saved(a))?.links?.length) throw failure();
      return;
    }
    const state = await load(a);
    if (state?.sources.length) await apply(a, [], state.revision);
  }
  return { available, apply, load, catalog, prepare, remove };
}

module.exports = { createProjectSkills, blockedNames, listedSkills, prepareMentions, skillMessage };
