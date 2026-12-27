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

  function projects(exclusions, environmentId = env()) {
    return registry
      .get(native.projectAtoms.projectsAtom)
      .filter((p) => p.environmentId === environmentId && p.archivedAt == null && p.workspaceRoot)
      .map((p) => ({
        id: p.id,
        environmentId: p.environmentId,
        name: p.title,
        path: p.workspaceRoot,
        folders: memoryFolders(p.workspaceRoot, p.trackedFolders ?? [], exclusions?.get(p.id)),
      }));
  }
  // ChatView can render before the sidebar connects, or while it still
  // points at the previous environment. Keep all reads in one snapshot.
  function agents(environmentId = env()) {
    const saved = records(environmentId);
    const exclusions = new Map(saved.map(a => [a.projectId, a.excludedFolders]));
    const available = new Map(projects(exclusions, environmentId).map((p) => [p.id, p]));
    return saved.map((a) => {
      const p = available.get(a.projectId);
      return p
        ? { ...a, path: p.path, environmentId: p.environmentId, folders: p.folders }
        : { ...a, unavailable: true, folders: [], environmentId };
    });
  }
  const agentById = (id) => agents().find((a) => a.id === id);
  const ref = (id) => ({ environmentId: env(), threadId: id });
  function activeId() {
    const t = getUI().target;
    if (t?.kind === "server") return t.threadRef?.environmentId === env() ? t.threadRef.threadId : null;
    const d = t?.kind === "draft" && drafts.getState().getDraftSession(t.draftId);
    return d?.environmentId === env() ? d.threadId : null;
  }
  function threads(a, signalFor) {
    if (!a || a.unavailable) return [];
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
        running: row?.latestRun?.status === "running",
        canArchive: !!row && canOperate && native.canArchive(row.runtime),
        canDelete: draft
          ? state.sendingDraftsByThreadKey?.[draftId] === undefined
          : canOperate,
        question: !!row?.hasPendingUserInput,
        pending: row?.hasPendingApprovals || row?.hasPendingUserInput,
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
  async function openThread(id, replace = false, message) {
    const destination = target(id),
      ui = getUI();
    const hash = typeof destination !== "string" && citationHash(destination, message);
    if (activeId() !== id || hash) {
      await ui.router.navigate(
        typeof destination === "string"
          ? { to: "/draft/$draftId", params: { draftId: destination }, replace }
          : { to: "/$environmentId/$threadId", params: destination, replace,
              ...(hash && { hash, resetScroll: false, state: { assistantCitationActivation: crypto.randomUUID() } }) }
      );
    }
    ui.mobile(false);
    for (let i = 0; i < 80 && activeId() !== id; i++) await sleep(25);
    if (activeId() !== id) throw new Error("T3 couldn't open this chat.");
    changed();
  }
  async function newChat(id) {
    const agent = agentById(id),
      ui = getUI();
    if (!agent || agent.unavailable) throw new Error("Restore this project in T3 first.");
    const selection = selectedModel(agent.provider, providers(), drafts.getState(), native.defaults);
    const opened = await ui.start(
      { environmentId: env(), projectId: agent.projectId },
      {
        myT3AgentKey: "agent:" + id + ":" + crypto.randomUUID(),
        envMode: "local",
        worktreePath: null,
      }
    );
    if (!opened?.threadId || env() !== agent.environmentId)
      throw new Error("The new draft couldn't be opened.");
    const a = agentById(id);
    if (!a) throw new Error("This agent has been removed.");
    patch(id, {
      chats: [...new Set([...a.chats, opened.threadId])],
      main: a.main || opened.threadId,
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
    const [chat] = threads(a);
    if (!chat) return newChat(id);
    if (a.fold) patch(id, { fold: false });
    await openThread(chat.id);
  }
  function checkedChat(a, id) {
    if (a.environmentId !== env()) throw new Error("Environment changed. Reopen this view.");
    const agent = agentById(a.id);
    const rows = threads(agent);
    const chat = rows.find((t) => t.id === id);
    if (!chat || agent.projectId !== a.projectId) throw new Error("Chat is no longer available.");
    return { agent, rows, chat };
  }
  const closing = new Set();
  function makeMain(a, id) {
    if (closing.has(id)) throw new Error("This action is unavailable.");
    checkedChat(a, id);
    patch(a.id, { main: id, fold: false });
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

  // The menu, confirmation and navigation can all outlive the selected draft.
  // Never turn a draft discard into a server delete, even if a send just finished.
  async function performClose(a, selected, action) {
    const archive = action === "archive";
    if (!archive && action !== "delete") throw new Error("This action is unavailable.");
    const check = () => {
      const { agent, rows, chat } = checkedChat(a, selected.id);
      if (agent.main === chat.id || chat.draftId !== selected.draftId)
        throw new Error("Chat changed.");
      if (!(archive ? chat.canArchive : chat.canDelete))
        throw new Error("This action is unavailable.");
      return rows;
    };
    let rows = check();
    const ui = getUI();
    if (archive ? ui.confirmArchive : ui.confirmDelete !== false) {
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
    // T3 otherwise opens a project draft or an unrelated chat on active-thread
    // removal. Use replace so Back cannot return to the closed chat.
    const fallback = rows.find((t) => t.id !== selected.id);
    const switchChat = !!fallback && activeId() === selected.id;
    if (switchChat) {
      await openThread(fallback.id, true);
      check();
    }
    if (selected.draftId) {
      // Keep the ID for native Undo. T3 owns draft contents and attachments.
      native.discardDraft(selected.draftId);
      return;
    }
    const op = archive ? getUI().archiveThread : getUI().deleteThread;
    try {
      const result = await op(ref(selected.id));
      if (result?._tag !== "Success") throw new Error(errorText(result?.cause));
    } catch (error) {
      if (
        switchChat &&
        env() === a.environmentId &&
        activeId() === fallback.id &&
        threads(agentById(a.id)).some((t) => t.id === selected.id)
      )
        await openThread(selected.id, true);
      throw error;
    }
    // Archive leaves the thread ID in the local index. The shell returning
    // through Undo or Settings makes it visible under the very same agent.
    if (!archive && env() === a.environmentId) {
      const agent = agentById(a.id);
      if (agent && agent.projectId === a.projectId && agent.main !== selected.id)
        patch(a.id, { chats: agent.chats.filter((id) => id !== selected.id) });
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
      const error = new Error(errorText(res?.cause));
      error.failure = cause?.failure;
      throw error;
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
      const project = lookup();
      if (!project || environmentId !== env() || pathKey(project.path) !== pathKey(input.path)) {
        throw new Error("Project unavailable or moved. Check the folder in T3.");
      }
      const saved = records();
      if (input.id) {
        const agent = saved.find(a => a.id === input.id);
        if (!agent) throw new Error("This agent has been removed.");
        if (input.originalExcludedFolders && JSON.stringify(input.originalExcludedFolders) !== JSON.stringify(agent.excludedFolders ?? []))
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
    const fields = {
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
      toast("Agent created. " + error.message);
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
      document.querySelector('[data-workspace-area="composer"] [contenteditable="true"]')?.focus()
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
  // A native edit reports an absolute path while T3 may use "~". Compare
  // only the provider-relative suffix. A hint is never a path to open.
  function memoryKey(path, provider) {
    if (typeof path !== "string") return;
    const pattern = provider === "claude"
      ? /(?:^|\/)(projects\/[^/]+\/memory\/[^/]+\.md)$/i
      : /(?:^|\/)(memories(?:_v2)?\/(?:memory\.md|extensions\/ad_hoc\/notes\/[^/]+\.md))$/i;
    return path.replaceAll("\\", "/").match(pattern)?.[1].toLowerCase();
  }

  // Subscribe to the running chat's existing projection, without loading history.
  function watchMemoryWrites(chat, notify) {
    const atom = native.detail.quietThreadAtom(ref(chat.id));
    const runId = chat.latestRun.runId;
    const seen = new Set();
    let previous;
    function check() {
      const items = registry.get(atom)?.projection?.turnItems;
      if (!items || items === previous) return;
      previous = items;
      // Limit work on streaming updates. Run completion covers older or omitted items.
      for (let i = items.length - 1; i >= 0 && i >= items.length - 32; i--) {
        const item = items[i];
        if (item.type !== "file_change" || item.runId !== runId || item.status !== "completed" ||
            seen.has(item.id)) continue;
        const paths = [item.fileName, ...(item.changes ?? []).flatMap(c => [c.path, c.oldPath])];
        const keys = paths.map(path => memoryKey(path, chat.provider)).filter(Boolean);
        if (!keys.length) continue;
        seen.add(item.id);
        notify(keys);
      }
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
    // Reused entries are the same objects. A quiet directory check needn't
    // make the panel hash every body and rebuild its current view.
    if (probe && rows.length === probe.previous.length && rows.every((row, i) => {
      const old = probe.previous[i];
      return row.path === old.path && row.name === old.name && row.error === old.error &&
        row.entries.length === old.entries.length && row.entries.every((entry, j) => entry === old.entries[j]);
    })) return probe.previous;
    return rows.map((r, i) => ({ ...r, home: i === 0 }));
  }
  return {
    store,
    run,
    serverConfig: config,
    providerScope,
    agents,
    projects,
    get environmentId() {
      return env();
    },
    activeId,
    current,
    threads,
    save,
    read,
    newChat,
    openAgent,
    openThread,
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
    browse: window.desktopBridge?.pickFolder ? () => window.desktopBridge.pickFolder() : undefined,
    openFolder: (a) =>
      run(
        native.shell.openInEditor,
        { cwd: a.path, editor: "file-manager", position: {} },
        a.environmentId
      ),
  };
}
module.exports = { createData, providerOf, sameFolders, selectedModel, memoryHome };
