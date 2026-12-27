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
function listedSkills(rows, home, state, provider, disabled) {
  if (!state?.links?.length || !same(state.root, home.path)) return nativeSkills(rows);
  const links = new Map(), names = new Map(), result = [];
  for (const link of state.links) {
    if (link.provider !== provider) continue;
    links.set(key(link.target + "/SKILL.md"), link);
    links.set(key(state.root + "/." + provider + "/skills/" + link.alias + "/SKILL.md"), link);
  }
  for (const folder of home.folders) {
    const duplicate = home.folders.some(f => f !== folder && f.name === folder.name);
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

// The provider discovers skills by folder. Project IDs and the live local
// projection, never a chat title or transient sidebar selection, scope the links.
function createHomeSkills(native, api) {
  const {runtime, registry, files} = native;
  const dir = runtime?.dir;
  const env = () => api.env();
  const t = (en, zh) => api.zh() ? zh : en;
  const config = () => api.config()?.settings;
  const providers = () => registry.get(native.present.providersByEnvironmentAtom).get(env()) || [];
  const driver = p => p?.driver === "claudeAgent" ? "claude" : p?.driver;
  const failure = () => new Error(t("Skills unavailable. Check local Node 22.13+ and reopen Home settings.",
    "技能不可用。请检查本地 Node 22.13+ 并重新打开 Home 设置。"));
  const stale = () => new Error(t("Shared skills changed or are unavailable. Open Home settings and sync skills again.",
    "共享技能已更改或不可用。请重新打开 Home 设置并同步技能。"));
  const saved = a => "my-t3:home:skills:" + env() + ":" + a.projectId;
  let recent;
  function cached(a) {
    const json = localStorage.getItem(saved(a));
    if (recent?.json !== json) recent = { json, state: JSON.parse(json || "null") };
    return recent?.state;
  }
  const local = p => typeof p === "string" && (/^[A-Z]:[\\/]/i.test(p) || /^\/(?!\/)/.test(p));
  const projects = () => registry.get(native.projectAtoms.projectsAtom).filter(p =>
    p.environmentId === env() && !p.archivedAt && local(p.workspaceRoot));
  function resolve(home) {
    if (!home?.path || !env()) return;
    const rows = projects();
    const project = rows.find(p => p.id === home.projectId && same(p.workspaceRoot, home.path));
    if (!project) return;
    const choices = new Map();
    function add(path, name) {
      if (!local(path) || same(path, home.path) || choices.has(key(path))) return;
      choices.set(key(path), {path, name:name || path.split(/[\\/]/).pop() || path});
    }
    for (const f of project.trackedFolders || []) {
      if (!local(f.path)) continue;
      if (f.discovered && (!key(f.path).startsWith(key(home.path) + "/") ||
          key(f.path).split("/").some(p => p === "." || p === ".."))) continue;
      add(f.path, f.name);
    }
    for (const row of rows) add(row.workspaceRoot, row.title);
    // T3 indexes workspace snapshots by exact cwd, including the separator on Windows.
    return {...home, path:project.workspaceRoot, folders:[...choices.values()]};
  }
  function available(a) {
    return !!(a && env() && runtime?.environment === env() && native.canOperate(env()) &&
      /^[a-z0-9_-]{1,128}$/i.test(a.projectId) && /^[A-Z]:[\\/][\p{L}\p{N}_. /\\()-]+$/iu.test(dir));
  }
  async function read(relativePath) {
    const file = await api.run(files.readFile, { cwd: dir, relativePath, allowMissing: true }, true);
    if (file.exists === false) return null;
    if (file.truncated || file.readOnly) throw failure();
    return JSON.parse(file.contents);
  }
  let cache = new WeakMap(), warned = false;
  async function load(a) {
    if (!available(a)) throw failure();
    const state = await read("skills-" + a.projectId + ".json");
    if (state && (!same(state.root, a.path) || !Array.isArray(state.sources) || !Array.isArray(state.links))) throw stale();
    const data = JSON.stringify(state);
    if (localStorage.getItem(saved(a)) !== data) {
      localStorage.setItem(saved(a), data);
      cache = new WeakMap();
    }
    return state;
  }
  // A fresh, short-lived T3 terminal belongs to this operation alone. Never
  // write to an existing terminal. No project paths, shell fragments or skill
  // contents are interpolated. The trusted helper verifies the T3 projection.
  async function apply(a, sources, revision) {
    if (!available(a) || !api.homes().some(h => h.projectId === a.projectId && same(h.path,a.path))) throw stale();
    const id = crypto.randomUUID();
    const session = { threadId: "desk-skills-" + id, terminalId: id };
    const request = { root: a.path, project: a.projectId, environment: env(),
      disabled: [...blockedNames(config(), a.projectId)],
      sources, revision: revision ?? null, time: Date.now() };
    // Only registered projects are writable over the Files RPC. Keep this
    // request out of the checkout, including when a shell fails to launch.
    const parts = JSON.stringify({ ...request, id }).match(/.{1,4000}/gsu);
    if (parts.length > 64) throw failure();
    const vars = Object.fromEntries(parts.map((part, i) => ["MY_T3_SKILLS_" + i, part]));
    let result;
    try {
      await api.run(native.skillTerminal.open, { ...session, cwd: dir, env:vars });
      await api.run(native.skillTerminal.write, { ...session,
        data: 'node "' + dir.replaceAll("\\", "/") + '/home-skills.cjs" ' + id + "\r" });
      for (let i = 0; i < 60; i++) {
        await sleep(i < 5 ? 100 : 240);
        result = await read("result-" + a.projectId + ".json");
        if (result?.id === id) break;
      }
    } finally {
      await api.run(native.skillTerminal.close, { ...session, deleteHistory: true }).catch(() => {});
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
    if (updates.some(r => r.status === "rejected")) api.warn(new Error(t(
      "Skills saved. Refresh the provider if the list looks stale.", "已保存技能。如列表未更新，请刷新提供商。")));
    return result.count;
  }

  async function refresh(a, instanceId) {
    return api.run(native.server.refreshProviders, { cwd: a.path, instanceId, fresh: true });
  }

  function catalog(rows, snapshot, cwd, environmentId) {
    if (!cwd || !environmentId || environmentId !== runtime?.environment || !snapshot || !rows?.[0]?.path) return rows;
    if (environmentId !== env()) return nativeSkills(rows);
    try {
      const a = api.homes().find(h => h?.path && same(h.path, cwd));
      if (!a) return rows;
      const state = localStorage.getItem(saved(a));
      const settings = config();
      const projects = registry.get(native.projectAtoms.projectsAtom);
      const hit = cache.get(rows);
      if (hit?.cwd === cwd && hit.snapshot === snapshot && hit.settings === settings &&
          hit.state === state && hit.projects === projects) return hit.rows;
      const home = resolve(a);
      if (!home) return nativeSkills(rows);
      const list = listedSkills(rows, home, JSON.parse(state || "null"), driver(snapshot), blockedNames(settings, a.projectId));
      cache.set(rows, { snapshot, cwd, state, settings, projects, rows: list });
      return list;
    } catch (error) {
      if (!warned) console.warn("Unable to display shared project skills", error);
      warned = true;
      return nativeSkills(rows);
    }
  }

  async function prepare(target) {
    const { input, environmentId } = target;
    const text = input?.message?.text;
    if (!text || environmentId !== runtime?.environment || environmentId !== env()) return target;
    const mentions = [...text.matchAll(token)];
    if (!mentions.length) return target;
    const draft = input.bootstrap?.createThread;
    const shell = registry.get(native.threadCommands.snapshotAtom(environmentId))?.threads?.find(s => s.id === input.threadId);
    const thread = draft ?? shell;
    const home = api.homes().find(h => h.threadId === input.threadId || h.projectId === thread?.projectId);
    if (!home && !input.threadId?.startsWith("home:")) return target;
    const a = resolve(home);
    if (!available(a) || !thread || thread.projectId !== a.projectId || input.bootstrap?.prepareWorktree ||
        (thread.worktreePath && !same(thread.worktreePath, a.path))) throw stale();
    const instanceId = input.modelSelection?.instanceId ?? thread.modelSelection?.instanceId ?? thread.instanceId;
    const provider = driver(providers().find(p => p.instanceId === instanceId));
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
      const readSkill = relativePath => api.run(files.readFile,
        { cwd: a.path, relativePath, allowMissing: true }, true);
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

  // The picker is opt in. Read the saved source list only on expansion,
  // and let the user review removals before reconciling retired projects.
  function mount(container, selected) {
    const doc = container.ownerDocument;
    function el(tag, css, label) {
      const n = doc.createElement(tag);
      n.className = "mth-" + css;
      if (label != null) n.textContent = label;
      return n;
    }
    const panel = el("details", "skills");
    const summary = el("summary", "settings-label", t("Shared skills", "共享技能"));
    const hint = el("p", "settings-description", t(
      "Select trusted projects. Sync links their skills to this folder for all chats using it. Type $ to choose a skill.",
      "仅选择可信项目。同步会在当前文件夹建立技能链接，使用该文件夹的所有对话均可输入 $ 选择技能。"));
    const body = el("div", "skill-body");
    const status = el("p", "settings-description");
    status.setAttribute("role", "status");
    panel.append(summary, hint, body, status);
    container.replaceChildren(panel);
    let loading = false;
    panel.ontoggle = async () => {
      if (!panel.open || loading || body.childElementCount) return;
      loading = true;
      status.classList.remove("mth-settings-error");
      status.textContent = t("Reading projects…", "正在读取项目…");
      try {
        const a = resolve(selected);
        if (!available(a)) throw failure();
        let state = await load(a);
        const rows = a.folders;
        if (!rows.length && !state?.sources.length) {
          status.textContent = t("Add a local T3 project to share its skills here.", "添加本地 T3 项目后即可在此共享技能。");
          return;
        }
        const checkboxes = [];
        const selectedCount = () => checkboxes.filter(c => c.box.checked).length;
        const list = el("div", "skill-list");
        const actions = el("div", "skill-actions");
        const button = el("button", "settings-button", t("Sync skills", "同步技能"));
        button.type = "button";
        const header = el("div", "skill-row");
        header.append(el("span","settings-value",t("Project","项目")));
        const providers = ["Claude", "Codex"];
        for (const name of providers) header.append(el("span","settings-value", name));
        list.append(header);
        for (const row of rows) {
          const item = el("div","skill-row");
          const label = el("span","skill-name",rows.some(o => o !== row && o.name === row.name) ? row.path : row.name);
          label.title = row.path;
          item.append(label);
          for (const name of providers) {
            const provider = name.toLowerCase();
            const box = el("input","skill-check");
            box.type = "checkbox";
            box.setAttribute("aria-label", name + " · " + label.textContent);
            box.checked = !!state?.sources.some(s => same(s.path,row.path) && s.provider === provider);
            checkboxes.push({box, provider, path:row.path});
            box.onchange = () => { button.disabled = !selectedCount() && !state?.sources.length; };
            item.append(box);
          }
          list.append(item);
        }
        const staleSources = state?.sources.filter(s => !rows.some(f => same(f.path,s.path))) || [];
        status.textContent = staleSources.length ? t("Sync will remove unavailable sources. ", "同步将移除不可用的来源。") +
          staleSources.map(s => s.path).join(", ") : "";
        button.disabled = !selectedCount() && !state?.sources.length;
        button.onclick = async () => {
          if (loading) return;
          loading = true;
          body.inert = button.disabled = true;
          status.classList.remove("mth-settings-error");
          status.textContent = t("Syncing skills…", "正在同步技能…");
          const sources = checkboxes.filter(c => c.box.checked).map(({provider,path}) => ({provider,path}));
          try {
            const n = await apply(a, sources, state?.revision);
            state = cached(a);
            status.textContent = t("Shared skills synced · ", "已同步共享技能 · ") + n;
          } catch (error) {
            status.classList.add("mth-settings-error");
            status.textContent = error.message;
            body.replaceChildren();
          } finally {
            body.inert = loading = false;
            button.disabled = !selectedCount() && !state?.sources.length;
          }
        };
        actions.append(button);
        body.append(list,actions);
      } catch (error) {
        status.classList.add("mth-settings-error");
        status.textContent = error.message;
      } finally { loading = false; }
    };
  }

  return { catalog, prepare, mount, load, apply };
}

module.exports = { createHomeSkills, blockedNames, listedSkills, prepareMentions, skillMessage };
