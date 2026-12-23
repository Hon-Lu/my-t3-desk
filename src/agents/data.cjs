"use strict";

// Store only local UI identity. T3 remains authoritative for projects, folders,
// permissions, messages, draft contents, model sessions and thread lineage.
function pathKey(p) {
  const key = p.replaceAll("\\", "/").replace(/\/+$/, "");
  return /^(?:[a-z]:|\/\/)/i.test(key) ? key.toLowerCase() : key;
}
const sameFolders = (a, b) =>
  a.length === b.length &&
  a.every((f, i) => f.name === b[i].name && pathKey(f.path) === pathKey(b[i].path));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const providerOf = (id, providers) => {
  const driver = providers.find((p) => p.instanceId === id)?.driver ?? id;
  return driver === "claudeAgent" ? "claude" : driver === "codex" ? "codex" : id ? "other" : "unknown";
};

function selectedModel(provider, providers, sticky, defaults) {
  if (provider === "default") return null;
  const candidates = providers.filter(
    (p) => p.enabled && providerOf(p.instanceId, providers) === provider
  );
  const instance =
    candidates.find((p) => p.instanceId === sticky.stickyActiveProvider) ??
    candidates.find((p) => p.status === "ready") ??
    candidates[0];
  if (!instance) return null;
  const instanceId = instance.instanceId;
  const saved = sticky.stickyModelSelectionByProvider?.[instanceId];
  const catalog = instance.models ?? [];
  if (saved && (!catalog.length || catalog.some((m) => m.slug === saved.model))) return saved;
  const model =
    catalog.find((m) => m.isDefault && !m.isCustom)?.slug ??
    catalog.find((m) => !m.isCustom)?.slug ??
    catalog[0]?.slug ??
    defaults[provider];
  return model ? { instanceId, model } : null;
}

// An unknown or managed provider home must not fall through to another
// account's default memory. T3 can also redact environment values.
function memoryHome(provider, instance, runtimeHome) {
  if (provider !== "claude" && provider !== "codex") return null;
  const { config = {}, environment = [] } = instance ?? {};
  if (config.setupMode === "managed" && !runtimeHome) return null;
  const key = provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const override = environment.find((item) => item.name === key);
  const home =
    runtimeHome ||
    config.shadowHomePath?.trim() ||
    config.homePath?.trim() ||
    (override ? override.value : provider === "codex" ? "~/.codex" : "~/.claude");
  if (
    typeof home !== "string" ||
    !/^(?:~\/|[a-z]:[\\/]|\/(?!\/))/i.test(home) ||
    /[\x00-\x1f]|(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(home)
  )
    return null;
  return home.replaceAll("\\", "/").replace(/\/+$/, "") || null;
}

function errorText(cause) {
  const error = cause?.reasons?.find((r) => r.error)?.error ?? cause;
  return (
    error?.message ||
    (typeof error === "string" ? error : "") ||
    "T3 couldn't complete this action. Check access and try again."
  );
}

// T3 keeps control of file access. Existing agents keep their original
// discovery policy. New Homes opt into each discovered repository by path,
// including repositories that appear after a settings dialog was closed.
function homeFolders(agent, folders) {
  if (!Array.isArray(agent.includedFolders)) return agent.excludedFolders ?? [];
  const allowed = new Set(agent.includedFolders.map(pathKey));
  const excluded = new Set(agent.excludedFolders ?? []);
  for (const folder of folders) {
    const path = pathKey(folder.path);
    if (folder.discovered && !allowed.has(path)) excluded.add(path);
  }
  return [...excluded].sort();
}

function createData(native, getUI, changed, toast, { readMemories, memoryFolders }) {
  const { registry, files, present, drafts } = native;
  const env = () => getUI().environmentId;
  const config = (environmentId = env()) => registry.get(present.serverConfigsAtom).get(environmentId);
  const providers = () => registry.get(present.providersByEnvironmentAtom).get(env()) ?? [];
  const prefix = "my-t3:agents:v1:";
  function store(key, value) {
    if (arguments.length > 1) {
      localStorage.setItem(prefix + key, JSON.stringify(value));
      return value;
    }
    const json = localStorage.getItem(prefix + key);
    if (!json) return null;
    try {
      return JSON.parse(json);
    } catch {
      throw new Error("Unable to read saved agent settings.");
    }
  }
  const agentsKey = (environmentId = env()) => "index:" + environmentId;
  const records = (environmentId) => store(agentsKey(environmentId)) ?? [];
  const saveRecords = (rows) => {
    // Retire the old per-agent flag on normal saves, without a startup migration.
    store(agentsKey(), rows.map(({ tools, ...record }) => record));
    changed();
  };
  function patch(id, update) {
    const list = records();
    if (!list.some((a) => a.id === id)) throw new Error("This agent has been removed.");
    saveRecords(list.map((a) => (a.id === id ? { ...a, ...update } : a)));
  }

  function projects(environmentId = env()) {
    return registry
      .get(native.projectAtoms.projectsAtom)
      .filter((p) => p.environmentId === environmentId && p.archivedAt == null && p.workspaceRoot)
      .map((p) => ({
        id: p.id,
        environmentId: p.environmentId,
        name: p.title,
        path: p.workspaceRoot,
        folders: memoryFolders(p.workspaceRoot, p.trackedFolders ?? []),
      }));
  }
  // ChatView can render before the sidebar connects, or while it still
  // points at the previous environment. Keep all reads in one snapshot.
  function agents(environmentId = env()) {
    const saved = records(environmentId);
    const available = new Map(projects(environmentId).map(p => [p.id, p]));
    return saved.map(a => {
      const p = available.get(a.projectId);
      if (!p) return { ...a, unavailable: true, folders: [], environmentId };
      const excludedFolders = homeFolders(a, p.folders);
      const folders = excludedFolders.length ? memoryFolders(p.path, p.folders, excludedFolders) : p.folders;
      return { ...a, path: p.path, environmentId, folders, excludedFolders };
    });
  }
  const agentById = (id) => agents().find((a) => a.id === id);
  const ref = (id) => ({ environmentId: env(), threadId: id });
  function canOperate() {
    return !!env() && native.canOperate(env());
  }
  function requireAccess() {
    if (!canOperate()) throw new Error("This action is unavailable.");
  }
  function shownRef() {
    const t = getUI().target;
    if (t?.kind === "server" && t.threadRef) {
      const { environmentId, threadId } = t.threadRef;
      return { environmentId, threadId };
    }
    const d = t?.kind === "draft" && drafts.getState().getDraftSession(t.draftId);
    return d ? { environmentId: d.environmentId, threadId: d.threadId } : null;
  }
  function activeId() {
    const shown = shownRef();
    return shown && shown.environmentId === env() ? shown.threadId : null;
  }
  function threads(a, signalFor) {
    if (!a || a.environmentId !== env() || a.unavailable) return [];
    const state = drafts.getState(),
      list = [],
      catalog = providers();
    const match = (t) => t.projectId === a.projectId && t.environmentId === env();
    const canOperate = native.canOperate(env());
    const shells = registry.get(native.shells.threadShellsAtom);
    const byId = new Map(shells.filter((t) => t.environmentId === env()).map((t) => [t.id, t]));
    for (const id of a.chats) {
      const row = byId.get(id),
        draftId = state.getDraftIdByRef(ref(id));
      const draft = !row && draftId && state.getDraftSession(draftId);
      if (
        row
          ? !match(row) ||
            row.deletedAt ||
            row.archivedAt ||
            row.lineage?.parentThreadId ||
            row.delegatedFrom
          : !draft || !match(draft) || draft.promotedTo
      )
        continue;
      const composer = state.getComposerDraft(draft ? draftId : ref(id));
      const started = row && (row.latestRun || row.itemCount > 0 || row.runtime);
      const picked = !started || composer?.modelSelectionExplicit === true;
      const instanceId =
        (picked ? composer?.activeProvider : null) ??
        row?.modelSelection?.instanceId ??
        row?.providerInstanceId ??
        state.stickyActiveProvider ??
        config()?.settings?.projectSettingsOverrides?.[a.projectId]?.defaultModelSelection?.instanceId ??
        registry
          .get(native.projectAtoms.projectsAtom)
          .find((p) => p.environmentId === env() && p.id === a.projectId)?.defaultModelSelection
          ?.instanceId ??
        config()?.settings?.defaultModelSelection?.instanceId ??
        catalog.find((p) => p.enabled && p.status === "ready")?.instanceId ??
        catalog.find((p) => p.enabled)?.instanceId;
      const provider = providerOf(instanceId, catalog);
      const running = row?.latestRun?.status === "running";
      const pending = !!(row?.hasPendingApprovals || row?.hasPendingUserInput || row?.pendingSubagentRequest);
      const sending = draft && state.sendingDraftsByThreadKey?.[draftId] !== undefined;
      const canClose = canOperate && !running && !pending && !sending && (!row || native.canArchive(row.runtime));
      list.push({
        id,
        draftId: draft ? draftId : null,
        provider,
        instanceId,
        worktreePath: row?.worktreePath ?? draft?.worktreePath,
        title:
          row?.title ||
          composer?.prompt?.trim().split("\n")[0].slice(0, 70) ||
          (native.translate?.("New chat") ?? "New chat"),
        time: row?.updatedAt || draft?.createdAt,
        latestRun: row?.latestRun,
        signal: row && signalFor ? signalFor(row) : null,
        running,
        canOperate,
        canClose,
        canArchive: !!row && canClose,
        canDelete: canOperate && !sending,
        question: !!row?.hasPendingUserInput,
        pending,
      });
    }
    return list.sort((x, y) => Number(y.id === a.main) - Number(x.id === a.main));
  }
  function current() {
    const id = activeId();
    const agent = id && agents().find((a) => a.chats.includes(id));
    if (!agent) return null;
    const rows = threads(agent),
      thread = rows.find((t) => t.id === id);
    if (!thread) return null;
    return { agent, thread, threads: rows, environmentId: env(), ...providerScope(thread.instanceId) };
  }
  function providerScope(instanceId) {
    const provider = providerOf(instanceId, providers());
    const instance = config()?.settings?.providerInstances?.[instanceId];
    const live = providers().find((p) => p.instanceId === instanceId);
    const base = memoryHome(provider, instance, live?.runtimePaths?.homePath);
    const auth = live?.auth;
    // An instance can keep its name across logins. Never persist profile data.
    const memoryAccount = JSON.stringify([
      base, auth?.profileId, auth?.workspaceId, auth?.email || auth?.label, auth?.endpoint,
    ]);
    // A provider label or a shared workspace name alone cannot identify a login.
    const identified = auth?.status === "authenticated" && !!(auth.profileId || auth.email);
    return { provider, identified, memoryAccount, memoryBase: base };
  }
  function target(id) {
    const row = agents().find((a) => a.chats.includes(id));
    const chat = row && threads(row).find((t) => t.id === id);
    if (!chat) throw new Error("This chat isn't available. Open it in T3 or start a new chat.");
    return chat.draftId || ref(id);
  }
  // Use T3's native assistant citation route only for a verified local reply.
  // A short, literal fragment keeps Markdown punctuation out of the selection.
  function citationHash(ref, message) {
    if (!message?.id || message.role !== "assistant" || message.streaming || message.textOmitted ||
        (message.threadId && message.threadId !== ref.threadId)) return;
    const match = message.text?.slice(0, 240).match(/[\p{L}\p{N}][\p{L}\p{N} ,，。！？、-]{1,23}/u);
    if (!match) return;
    const text = match[0].trimEnd();
    const path = [ref.environmentId, ref.threadId, message.id].map(encodeURIComponent).join("/");
    const query = new URLSearchParams({ text, start: match.index, end: match.index + text.length, prefix: "", suffix: "" });
    const hash = btoa("t3-citation://v1/" + path + "?" + query)
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    return "assistant-citation=" + hash;
  }
  // T3 remembers each timeline's position and each composer's own contents.
  // Only pass route IDs. A citation jump is explicit and local to openThread.
  async function navigate(source, draftId, replace = false, hash) {
    const ui = getUI();
    const atDestination = () => {
      const current = shownRef();
      return current && current.environmentId === source.environmentId && current.threadId === source.threadId;
    };
    if (!atDestination() || hash) {
      const route = draftId ? { to: "/draft/$draftId", params: { draftId } }
        : { to: "/$environmentId/$threadId", params: source };
      await ui.router.navigate({
        ...route, replace, resetScroll: false,
        ...(hash && { hash, state: { assistantCitationActivation: crypto.randomUUID() } }),
      });
    }
    ui.mobile(false);
    for (let i = 0; i < 80 && env() === ui.environmentId && !atDestination(); i++) await sleep(25);
    if (env() !== ui.environmentId || !atDestination()) throw new Error("T3 couldn't open this chat.");
    changed();
  }
  function shellFor({ environmentId, threadId }) {
    if (native.shells.hiddenThreadKeysAtom &&
        registry.get(native.shells.hiddenThreadKeysAtom).has(environmentId + "\0" + threadId))
      throw new Error("Chat is no longer available.");
    return registry.get(native.shells.threadShellsAtom)
      .find(t => t.environmentId === environmentId && t.id === threadId);
  }
  // T3 unloads older settled threads on route changes. Ask its own family
  // registry for one scoped lookup before treating an absent row as gone.
  async function unlistedShell(source) {
    const { families } = native;
    if (!families?.readWithFamily) return;
    const { environmentId, threadId } = source, primary = env();
    return families.readWithFamily(registry, environmentId, threadId, () => {
      const result = registry.get(families.familyAtom(environmentId, threadId));
      if (env() !== primary || result.waiting || result._tag !== "Success")
        throw new Error("Chat is no longer available.");
      return shellFor(source);
    });
  }
  // Source links can point to ordinary T3 chats. Never enroll them in a Home
  // or relax target(), which also guards task references and composer edits.
  async function openSource(threadId, environmentId = env(), message) {
    const source = { environmentId, threadId };
    const state = drafts.getState();
    let row = shellFor(source);
    const draftId = !row && state.getDraftIdByRef(source);
    if (!row && !draftId) row = await unlistedShell(source);
    const draft = draftId && state.getDraftSession(draftId);
    if (row ? row.deletedAt || row.archivedAt :
        !draft || draft.promotedTo || draft.threadId !== threadId || draft.environmentId !== environmentId)
      throw new Error("Chat is no longer available.");
    await navigate(source, draftId, false, !draftId && citationHash(source, message));
  }
  async function openThread(id, replace = false, message) {
    const destination = target(id);
    const draftId = typeof destination === "string" && destination;
    await navigate(ref(id), draftId, replace, !draftId && citationHash(destination, message));
    const agent = agents().find(a => a.closedChats?.includes(id) && a.chats.includes(id));
    if (agent) patch(agent.id, { closedChats: agent.closedChats.filter(key => key !== id), fold: false });
  }
  async function openArchive() {
    const ui = getUI();
    await ui.router.navigate({ to: "/settings/archived" });
    ui.mobile(false);
  }
  async function newChat(id, { main = false, replace = false } = {}) {
    const agent = agentById(id),
      ui = getUI();
    if (!agent || agent.unavailable) throw new Error("Restore this project in T3 first.");
    requireAccess();
    const state = drafts.getState();
    const existing = new Set(Object.keys(state.draftThreadsByThreadKey ?? {}));
    const origin = activeId();
    const selection = selectedModel(agent.provider, providers(), state, native.defaults);
    const opened = await ui.start(
      { environmentId: env(), projectId: agent.projectId },
      {
        myT3AgentKey: "agent:" + id + ":" + crypto.randomUUID(),
        ...(replace && { replace }),
        envMode: "local",
        worktreePath: null,
      }
    );
    const draft = opened?.draftId && drafts.getState().getDraftSession(opened.draftId);
    if (!opened?.threadId || origin === opened.threadId || existing.has(opened.draftId) ||
        env() !== agent.environmentId || draft?.environmentId !== env() || draft.projectId !== agent.projectId ||
        draft.threadId !== opened.threadId || draft.promotedTo)
      throw new Error("The new draft couldn't be opened.");
    requireAccess();
    const a = agentById(id);
    if (!a || a.unavailable || a.projectId !== agent.projectId || a.path !== agent.path)
      throw new Error("This agent has been removed.");
    if (a.chats.includes(opened.threadId)) throw new Error("The new draft couldn't be opened.");
    patch(id, {
      chats: [...a.chats, opened.threadId],
      main: !a.main || (main && a.main === agent.main) ? opened.threadId : a.main,
      fold: false,
    });
    if (selection)
      drafts.getState().setModelSelection(opened.draftId, selection, { replaceOptions: true });
    else if (agent.provider !== "default")
      toast("Provider unavailable. Choose a model in T3 before sending.");
    ui.mobile(false);
    return opened.threadId;
  }
  async function openAgent(id) {
    const a = agentById(id);
    const chat = threads(a).find(row => row.id === a.main);
    if (!chat) {
      // A first send can briefly leave neither a draft nor a server shell.
      const state = drafts.getState();
      const draft = a?.main && state.getDraftIdByRef(ref(a.main));
      if (draft && (state.getDraftSession(draft)?.promotedTo || state.sendingDraftsByThreadKey?.[draft]))
        throw new Error("Chat changed.");
      if (a?.main && !a.unavailable && a.chats.includes(a.main) && !draft && !shellFor(ref(a.main))) {
        const row = await unlistedShell(ref(a.main));
        const latest = agentById(id);
        if (!latest || latest.unavailable || latest.main !== a.main || !latest.chats.includes(a.main) ||
            latest.projectId !== a.projectId || latest.path !== a.path || latest.environmentId !== a.environmentId)
          throw new Error("Chat changed.");
        if (row && !row.deletedAt && !row.archivedAt) {
          if (row.projectId !== a.projectId || row.lineage?.parentThreadId || row.delegatedFrom)
            throw new Error("Chat is no longer available.");
          if (latest.fold) patch(id, { fold: false });
          return navigate(ref(a.main));
        }
      }
      return newChat(id, { main: true });
    }
    if (a.fold) patch(id, { fold: false });
    await openThread(chat.id);
  }
  function checkedChat(a, id) {
    if (a.environmentId !== env()) throw new Error("Environment changed. Reopen this view.");
    const agent = agentById(a.id);
    const rows = threads(agent);
    const chat = rows.find((t) => t.id === id);
    if (!chat || agent.projectId !== a.projectId || agent.path !== a.path)
      throw new Error("Chat is no longer available.");
    return { agent, rows, chat };
  }
  const closing = new Set();
  function makeMain(a, id) {
    if (closing.has(id)) throw new Error("This action is unavailable.");
    const { agent } = checkedChat(a, id);
    requireAccess();
    patch(a.id, { main: id, fold: false,
      ...(agent.closedChats && { closedChats: agent.closedChats.filter(key => key !== id) }) });
  }

  async function closeChat(a, selected, action) {
    if (closing.has(selected.id)) return;
    closing.add(selected.id);
    try {
      await performClose(a, selected, action);
    } finally {
      closing.delete(selected.id);
    }
  }

  // A local close is reversible, even for an unsent draft. Archive remains
  // native, including its confirmation, Undo and Settings restore behavior.
  async function performClose(a, selected, action) {
    const archive = action === "archive";
    const close = action === "close";
    const main = a.main === selected.id;
    if (!archive && !close && action !== "delete") throw new Error("This action is unavailable.");
    if ((close && !main) || (action === "delete" && main)) throw new Error("Chat changed.");
    const check = () => {
      const { agent, rows, chat } = checkedChat(a, selected.id);
      if ((agent.main === chat.id) !== main || chat.draftId !== selected.draftId)
        throw new Error("Chat changed.");
      if (!(archive ? chat.canArchive : close ? chat.canClose : chat.canDelete))
        throw new Error("This action is unavailable.");
      return rows;
    };
    let rows = check();
    const ui = getUI();
    if (!close && (archive ? ui.confirmArchive : ui.confirmDelete !== false)) {
      const message = archive
        ? 'Archive thread "{title}"?'
        : selected.draftId
        ? 'Delete draft "{title}"?'
        : 'Delete thread "{title}"?\nThis permanently clears conversation history for this thread.';
      const text = (native.translate?.(message) ?? message).replace("{title}", () => selected.title);
      const ok = await native.readLocalApi().dialogs.confirm(
        text,
        archive ? undefined : { variant: "destructive" }
      );
      if (!ok) return;
      rows = check();
    }
    // Move first to avoid T3 opening the ordinary project's draft. Never
    // promote a different topic to main. Background actions leave focus alone.
    let replacement;
    try {
      if (activeId() === selected.id) {
        const other = !main && rows.find(t => t.id !== selected.id && !a.closedChats?.includes(t.id));
        if (other) {
          replacement = other.id;
          await openThread(replacement, true);
        } else {
          replacement = await newChat(a.id, { replace: true });
        }
        check();
      }
      if (!close) {
        if (selected.draftId) {
          // Preserve membership for native draft Undo.
          native.discardDraft(selected.draftId);
          return;
        }
        const op = archive ? getUI().archiveThread : getUI().deleteThread;
        const result = await op(ref(selected.id));
        if (result?._tag !== "Success") throw new Error(errorText(result?.cause));
      }
    } catch (error) {
      if (replacement && env() === a.environmentId && activeId() === replacement &&
          threads(agentById(a.id)).some(t => t.id === selected.id))
        await openThread(selected.id, true);
      throw error;
    }
    if (env() !== a.environmentId) return;
    const agent = agentById(a.id);
    if (!agent || agent.projectId !== a.projectId) return;
    if (main && agent.main === selected.id) {
      patch(a.id, {
        main: replacement ?? null,
        ...(close && { closedChats: [...new Set([...(agent.closedChats ?? []), selected.id])] }),
      });
    } else if (action === "delete" && agent.main !== selected.id) {
      patch(a.id, { chats: agent.chats.filter(id => id !== selected.id) });
    }
  }
  function remove(id) {
    saveRecords(records().filter((a) => a.id !== id));
  }

  // Native guarded T3 requests. Never spawn a terminal to read files or inject
  // additional context. Keep operations scoped to the selected environment.
  async function run(op, input, environmentId = env(), query = false) {
    if (environmentId !== env()) throw new Error("Environment changed. Reopen this view.");
    const request = { environmentId, input };
    const opts = { label: "Agents", reportFailure: false, refresh: true };
    const res = await (query
      ? native.query(registry, op(request), opts)
      : native.command(registry, op, request, opts));
    if (res?._tag !== "Success") {
      const cause = res?.cause?.reasons?.find((r) => r.error)?.error ?? res?.cause;
      throw Object.assign(new Error(errorText(res?.cause)), { failure: cause?.failure });
    }
    if (env() !== environmentId) throw new Error("Environment changed. Check the project in T3.");
    return res.value;
  }
  const file = (p) => ({ cwd: p.path, relativePath: "AGENTS.md" });
  const pending = (p) => {
    const draft = registry.get(files.optimisticFile({ environmentId: p.environmentId, ...file(p) }));
    if (draft && !draft.saved)
      throw new Error("AGENTS.md has pending edits in Files. Save them and reopen settings.");
  };
  async function read(p) {
    const result = await run(files.readFile, { ...file(p), allowMissing: true }, p.environmentId, true);
    if (
      result.readOnly ||
      result.truncated ||
      (result.exists !== false && typeof result.contents !== "string")
    ) {
      throw new Error("AGENTS.md can't be safely loaded. Open the file in T3.");
    }
    return result.exists === false ? null : result.contents;
  }

  async function save(input) {
    const environmentId = env();
    if (!environmentId || input.environmentId !== environmentId) throw new Error("Environment changed.");
    requireAccess();
    const previous = input.id && agentById(input.id);
    if (input.id && (!previous || previous.projectId !== input.projectId))
      throw new Error("Reopen agent settings.");
    const existing = !!input.projectId;
    const projectId = input.projectId || crypto.randomUUID();
    const normalize = (path) =>
      config()?.environment.platform.os === "windows" ? path.replaceAll("/", "\\") : path;
    const manual = folders => folders.filter(f => !f.discovered);
    const requested = manual(input.folders).map((f) => ({ name: f.name, path: normalize(f.path) }));
    const excludedFolders = [...new Set((input.excludedFolders ?? previous?.excludedFolders ?? []).map(pathKey))].sort();
    const lookup = () => projects().find((p) => p.id === projectId);
    if (!existing) {
      const workspaceRoot = normalize(input.path);
      if (projects().some((p) => pathKey(p.path) === pathKey(workspaceRoot)))
        throw new Error("Use Existing T3 project for this folder.");
      if ((await read({ environmentId, path: workspaceRoot })) !== null) {
        throw new Error("This folder already has AGENTS.md. Add it as a project in T3 first.");
      }
      requireAccess();
      await run(
        files.create,
        {
          projectId,
          title: input.name,
          workspaceRoot,
          createWorkspaceRootIfMissing: true,
          // T3 validates new links before it commits the project. A missing
          // folder must not claim this home and block a corrected retry.
          trackedFolders: requested,
          defaultModelSelection: null,
        },
        environmentId
      );
      for (let i = 0; i < 120 && !lookup(); i++) await sleep(50);
    }
    function validate() {
      requireAccess();
      const project = lookup();
      if (!project || environmentId !== env() || pathKey(project.path) !== pathKey(input.path)) {
        throw new Error("Project unavailable or moved. Check the folder in T3.");
      }
      const saved = records();
      if (input.id) {
        const agent = saved.find(a => a.id === input.id);
        if (!agent) throw new Error("This agent has been removed.");
        const stale = input.originalIncludedFolders
          ? JSON.stringify(input.originalIncludedFolders) !== JSON.stringify(agent.includedFolders)
          : input.originalExcludedFolders && JSON.stringify(input.originalExcludedFolders) !== JSON.stringify(agent.excludedFolders ?? []);
        if (stale || (input.originalIncludedFolders === null && Array.isArray(agent.includedFolders)))
          throw new Error("Linked folders changed in T3. Reopen to review them.");
      }
      if (saved.some((a) => a.id !== input.id && a.projectId === projectId))
        throw new Error("This project already has an agent.");
      return project;
    }
    const project = validate();
    const latest = await read(project);
    if (latest !== input.original) {
      throw new Error(
        existing
          ? "AGENTS.md changed. Reopen settings to review the latest file."
          : "This folder has an AGENTS.md. Choose the newly added project under Existing T3 project to review it."
      );
    }
    pending(project);
    // T3 merges discoveries into its projection, even on initial creation.
    // Never send that merged list back through the replace-all update API.
    const current = validate().folders;
    const auto = new Set(current.filter(f => f.discovered).map(f => pathKey(f.path)));
    const links = requested.filter(f => !auto.has(pathKey(f.path)));
    const added = manual(current);
    if (!sameFolders(added, existing ? manual(input.originalFolders) : links))
      throw new Error("Linked folders changed in T3. Reopen to review them.");
    const changedFolders = existing && !sameFolders(links, added);
    if (changedFolders) {
      await run(files.update, { projectId, trackedFolders: links }, environmentId);
    }
    if (input.instructions !== latest) {
      if (changedFolders && (await read(project)) !== latest)
        throw new Error("Folders updated. AGENTS.md changed. Reopen to review it.");
      pending(validate());
      await run(files.writeFile, { ...file(project), contents: input.instructions }, environmentId);
      registry.refresh(files.readFile({ environmentId, input: file(project) }));
    }
    validate();
    const id = previous?.id || crypto.randomUUID();
    const optIn = !previous || Array.isArray(previous.includedFolders) ||
      (input.originalIncludedFolders === null && Array.isArray(input.includedFolders));
    const included = [...new Set([
      ...(input.includedFolders ?? previous?.includedFolders ?? []),
      ...input.folders.map(f => f.path),
    ].map(pathKey))].filter(path => !excludedFolders.includes(path)).sort();
    const fields = {
      ...(optIn && { includedFolders: included }),
      name: input.name,
      avatar: input.avatar,
      provider: input.provider,
      path: project.path,
      excludedFolders,
    };
    if (previous) return patch(id, fields);
    saveRecords([
      ...records(),
      { ...fields, id, projectId, existing, main: null, chats: [], fold: false },
    ]);
    try {
      await newChat(id);
    } catch (error) {
      toast("Home Agent created. " + error.message);
    }
  }

  async function edit(agent) {
    const ctx = current();
    if (ctx?.agent.id !== agent.id || ctx.agent.path !== agent.path) throw new Error("Chat changed.");
    if (ctx.thread.worktreePath && pathKey(ctx.thread.worktreePath) !== pathKey(agent.path)) {
      throw new Error("Open a chat in the main folder to edit AGENTS.md.");
    }
    native.right.getState().openFile(ref(activeId()), "AGENTS.md", 1, "kept");
  }
  async function reference(text, threadId = activeId()) {
    const source = current();
    if (!source?.threads.some((t) => t.id === threadId)) throw new Error("Chat is no longer available.");
    if (threadId !== activeId()) await openThread(threadId);
    const ctx = current();
    if (!ctx || ctx.agent.id !== source.agent.id || threadId !== ctx.thread.id)
      throw new Error("Chat changed.");
    if (ctx.thread.question || document.querySelector('[data-thread-queue] [aria-current="true"]')) {
      throw new Error("Return to the normal composer before adding a reference.");
    }
    const dest = target(threadId),
      d = drafts.getState();
    const before = d.getComposerDraft(dest)?.prompt || "";
    if (!before.includes(text))
      d.setPrompt(dest, before + (before && !before.endsWith("\n") ? "\n" : "") + text + "\n");
    requestAnimationFrame(() =>
      /** @type {HTMLElement} */ (document.querySelector('[data-workspace-area="composer"] [contenteditable="true"]'))?.focus()
    );
  }
  function messages(id) {
    if (!current()?.threads.some((t) => t.id === id && !t.draftId)) return [];
    const projection = registry.get(native.detail.quietThreadAtom(ref(id)))?.projection;
    return (projection?.messages ?? projection?.thread?.messages ?? []).filter(
      (m) => typeof m.text === "string"
    );
  }
  // The panel may browse a different provider. Keep the real chat, composer
  // and MCP binding untouched, and never guess between custom accounts.
  function alternateMemory(ctx) {
    const active = ctx?.thread?.provider;
    if (active !== "claude" && active !== "codex") return null;
    const provider = active === "claude" ? "codex" : "claude";
    const catalog = providers();
    const candidates = catalog.filter(p => p.enabled && providerOf(p.instanceId, catalog) === provider);
    const standard = provider === "claude" ? "claudeAgent" : "codex";
    const target = candidates.length === 1 ? candidates[0] : candidates.find(p => p.instanceId === standard);
    if (!target) return null;
    const { instanceId } = target;
    return { ...ctx, ...providerScope(instanceId), thread: { ...ctx.thread, provider, instanceId } };
  }
  // File-change hints use absolute paths. Compare only provider-relative
  // suffixes with T3's "~" aliases, never use an event as a path to read.
  function memoryKey(path, provider) {
    if (typeof path !== "string") return;
    const suffix = provider === "claude"
      ? /(?:^|\/)(projects\/[^/]+\/memory\/[^/]+\.md)$/i
      : /(?:^|\/)(memories(?:_v2)?\/(?:memory\.md|extensions\/ad_hoc\/notes\/[^/]+\.md))$/i;
    return path.replaceAll("\\", "/").match(suffix)?.[1].toLowerCase();
  }
  function watchMemoryWrites(chat, notify) {
    const run = chat.latestRun?.runId;
    if (!run || !["claude", "codex"].includes(chat.provider)) return () => {};
    const source = ref(chat.id);
    const atom = native.detail.quietThreadAtom(source);
    const seen = new Set();
    let previous;
    function check() {
      if (env() !== source.environmentId) return;
      const items = registry.get(atom)?.projection?.turnItems;
      if (!items || items === previous) return;
      previous = items;
      // The final run refresh covers older events outside this streaming window.
      const changed = new Set();
      for (let i = items.length - 1; i >= Math.max(0, items.length - 32); i--) {
        const item = items[i];
        if (item.type !== "file_change" || item.runId !== run || item.status !== "completed" ||
            seen.has(item.id)) continue;
        const paths = [item.fileName, ...(item.changes ?? []).flatMap(c => [c.path, c.oldPath])];
        for (const path of paths) {
          const key = memoryKey(path, chat.provider);
          if (key) {
            changed.add(key);
            seen.add(item.id);
          }
        }
      }
      if (changed.size) notify([...changed]);
    }
    check();
    return registry.subscribe(atom, check);
  }
  async function memories(signal, ctx = current(), probe) {
    if (!ctx) return [];
    const a = ctx.agent;
    const sources = [{ name: a.name, path: a.path }, ...a.folders];
    const base = ctx.memoryBase;
    const user = config()?.homeDirectory;
    const home =
      base && user && pathKey(base).startsWith(pathKey(user) + "/")
        ? "~" + base.slice(user.replace(/[\\/]+$/, "").length)
        : base;
    if (!home)
      return sources.map((s, i) => ({
        ...s,
        home: i === 0,
        entries: [],
        error: "Cannot identify this provider’s memory folder.",
      }));
    let reusableNotes;
    if (probe && ctx.thread.provider === "claude") {
      reusableNotes = new Map();
      for (const source of probe.previous) {
        for (const entry of source.entries) {
          const key = memoryKey(entry.path, "claude");
          if (key && !probe.changed.has(key)) reusableNotes.set(entry.path, entry);
        }
      }
    }
    const rows = await readMemories({
      signal, reusableNotes,
      provider: ctx.thread.provider,
      codexVersion: "auto",
      sources,
      excludedFolders: a.excludedFolders,
      home,
      readFile: (input) => run(files.readFile, input, ctx.environmentId, true),
      listEntries: (input) => run(files.listEntries, input, ctx.environmentId, true),
    });
    if (probe && rows.length === probe.previous.length && rows.every((row, i) => {
      const old = probe.previous[i];
      return row.path === old.path && row.name === old.name && row.error === old.error &&
        row.entries.length === old.entries.length && row.entries.every((entry, j) => entry === old.entries[j]);
    })) return probe.previous;
    return rows.map((r, i) => ({ ...r, home: i === 0 }));
  }
  const desktop = /** @type {Window & {desktopBridge?: {pickFolder?: () => Promise<string|null>}}} */ (window).desktopBridge;
  return {
    store,
    run,
    canOperate,
    serverConfig: config,
    providerScope,
    agents,
    projects,
    get environmentId() {
      return env();
    },
    activeId,
    shownRef,
    current,
    threads,
    save,
    read,
    newChat,
    openAgent,
    openThread,
    openSource,
    openArchive,
    patch,
    makeMain,
    closeChat,
    remove,
    edit,
    reference,
    messages,
    alternateMemory,
    watchMemoryWrites,
    memories,
    toast,
    get platform() {
      return config()?.environment?.platform?.os;
    },
    get home() {
      const h = config()?.homeDirectory;
      return h ? h + "/.t3/agents" : "";
    },
    browse: desktop?.pickFolder ? () => desktop.pickFolder() : undefined,
    openFolder: (a) =>
      run(
        native.shell.openInEditor,
        { cwd: a.path, editor: "file-manager", position: {} },
        a.environmentId
      ),
  };
}
module.exports = { createData, providerOf, sameFolders, selectedModel, memoryHome };
