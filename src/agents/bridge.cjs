"use strict";

function createBridge(api, native, modules) {
  const runtime = native.defaults.runtime;
  const server = "my_t3_agents";
  const scopes = new Map(), warned = new Set();
  const t = (en, zh) => api.locale() === "zh" ? zh : en;
  const active = a => a && !a.unavailable && a.environmentId === runtime?.environment &&
    a.environmentId === api.environmentId && /^[a-z0-9_-]+$/i.test(a.id) && /^[a-z0-9_-]+$/i.test(a.projectId);
  async function hash(value) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
  }
  async function referenceId(ctx, row) {
    const a = ctx.agent;
    if (!active(a) || !ctx.identified || !ctx.memoryBase) return null;
    if (!ctx.thread.draftId && shell(ctx.thread.id)?.toolOverrides?.mcpServers?.[server] === false) return null;
    const grant = { environment: ctx.environmentId, agent: a.id, provider: ctx.thread.provider,
      instance: ctx.thread.instanceId, account: await hash(ctx.memoryAccount) };
    return (await hash(modules.referenceInput(grant, row.group.path, row))).slice(0, 20);
  }
  function warn(key, en, zh) {
    if (warned.has(key)) return;
    warned.add(key);
    api.toast(t(en, zh));
  }
  const failed = a => warn(a.id, "Agent tools are unavailable. You can still use Tasks and Memory manually.",
    "智能体工具暂不可用。仍可手动使用任务和记忆。");
  const override = a => api.serverConfig()?.settings?.projectSettingsOverrides?.[a.projectId] ?? {};
  const registration = a => override(a).mcpServers?.[server];
  const args = a => [runtime.entry, a.environmentId, a.id, a.projectId];
  const owns = a => {
    const service = registration(a);
    const tr = service?.transport;
    return service?.enabled === false && tr?.type === "stdio" && tr.command === runtime.command &&
      JSON.stringify(tr.args) === JSON.stringify(args(a)) && !tr.env?.length;
  };
  const path = (a, file) => ".my-t3-agents/" + a.environmentId + "/" + a.id + "/" + file;
  const write = (a, file, data) => api.run(native.files.writeFile,
    { cwd: a.path, relativePath: path(a, file), contents: JSON.stringify(data) }, a.environmentId);
  const read = async (a, file) => {
    const r = await api.run(native.files.readFile, { cwd: a.path, relativePath: path(a, file),
      allowMissing: true }, a.environmentId, true);
    if (r.exists === false) return null;
    if (r.truncated || typeof r.contents !== "string") throw new Error("Incomplete Agent record");
    return JSON.parse(r.contents);
  };
  const safe = id => typeof id === "string" && /^[a-z0-9][a-z0-9:_-]{0,159}$/i.test(id);
  const chatFile = thread => "chats/" + encodeURIComponent(thread) + ".json";
  const journalKey = a => JSON.stringify(["task-sync-v1", a.environmentId, a.id]);
  const taskKey = a => modules.taskKey(a.id, a.environmentId);
  function scope(a) {
    const key = JSON.stringify([a.environmentId, a.id, a.path]);
    if (!scopes.has(key)) scopes.set(key, { version: 0, events: new Map(), last: 0, queue: Promise.resolve() });
    return scopes.get(key);
  }
  function serial(a, fn, onError = () => failed(a)) {
    const state = scope(a);
    const request = state.queue.then(() => fn(state));
    state.queue = request.catch(onError);
    return request;
  }

  const localKey = a => JSON.stringify(["tasks-history-v1", a.environmentId, a.id]);
  const stoppedKey = (a, thread) => JSON.stringify(["tasks-stopped-v1", a.environmentId, a.id, thread]);
  const historyOrder = (a, b) => modules.acceptedAt(b) - modules.acceptedAt(a) || a.id.localeCompare(b.id);
  const unavailable = () => new Error(t("Task history is unavailable. Try again.", "暂时无法读取任务历史，请重试。"));

  // Browser-only workspaces retain their existing local data. Move old cards
  // out of the frequently read list even before a provider has ever started.
  function separate(a, state) {
    const now = Date.now();
    if (state.checkAfter > now) return;
    const items = api.store(taskKey(a)) || [];
    const past = items.filter(item => modules.archived(item, now));
    if (past.length) {
      const older = new Map((api.store(localKey(a)) || []).map(item => [item.id, item]));
      for (const item of past) older.set(item.id, item);
      api.store(localKey(a), [...older.values()]);
      api.store(taskKey(a), items.filter(item => !modules.archived(item, now)));
      state.archive = null;
      state.version++;
      api.changed();
    }
    state.checkAfter = now + 60000;
  }

  async function pages(a, ids, valid = t => modules.validTask(t) && t.stoppedAt == null) {
    const result = [];
    for (let i = 0; i < ids.length; i += 5) {
      const batch = await Promise.all(ids.slice(i, i + 5).map(async id => {
        if (!/^[a-f0-9]{64}$/.test(id)) throw unavailable();
        const raw = await read(a, "views/" + id + ".json");
        if (!raw || await hash(JSON.stringify(raw)) !== id) throw unavailable();
        const bytes = Uint8Array.from(atob(raw.gzip), c => c.charCodeAt(0));
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
        const tasks = await new Response(stream).json();
        if (!Array.isArray(tasks) || !tasks.every(valid)) throw unavailable();
        return tasks;
      }));
      for (const rows of batch) result.push(...rows);
    }
    return result;
  }

  async function stoppedPage(a, head, thread) {
    if (!head?.stopped || !Object.hasOwn(head.stopped, thread)) return [];
    const ids = head.stopped[thread];
    if (!Array.isArray(ids) || ids.length > modules.stoppedLimit) throw unavailable();
    const rows = await pages(a, ids, modules.validStop);
    if (rows.length > modules.stoppedLimit || rows.some(t => t.threadId !== thread)) throw unavailable();
    return rows;
  }

  // A checkpoint is published atomically. A concurrent publication may retire
  // one of its pages while it is loading, so validate the generation at both ends.
  async function readState(a, state, head, origin) {
    if (head && (head.format !== 1 || !head.revision || !head.cold || !Array.isArray(head.live))) throw unavailable();
    const same = head?.revision === state.head?.revision;
    if (!head && state.head) throw unavailable();
    let files;
    try {
      files = await api.run(native.files.listEntries,
        { cwd: a.path + "/" + path(a, "events"), directoryPath: "" }, a.environmentId, true);
    } catch (e) {
      if (e.failure !== "workspace_root_not_found") throw e;
      files = { entries: [] };
    }
    // A large legacy journal is indexed by the authorized local process.
    // Do not fetch hundreds of files on the critical path of a new turn.
    if (origin === "turn" && (files.truncated || files.entries.length >= 64)) return null;
    if (files.truncated && origin === "idle") return null;
    if (files.truncated) throw unavailable();
    const names = files.entries.filter(e => e.kind === "file" && /^[a-z0-9_-]+\.json$/i.test(e.path))
      .map(e => e.path.slice(0, -5)).sort();
    const signature = names.join("/");
    const unchanged = same && state.signatureFiles === signature;
    if (unchanged && (!state.expiry || Date.now() < state.expiry)) return null;
    const entries = new Map();
    for (let i = 0; i < names.length; i += 5) {
      if (names.length >= 64 && state.sends && origin === "idle") return null;
      await Promise.all(names.slice(i, i + 5).map(async name => {
        const event = state.events.get(name) || await read(a, "events/" + name + ".json");
        if (!event) throw Object.assign(unavailable(), { rotated: true });
        if (event.token !== name) throw unavailable();
        entries.set(name, event);
      }));
    }
    if (!head && !entries.size) return null;
    const live = same && state.live ? state.live : await pages(a, head?.live || []);
    const ids = new Set(live.map(item => item.id));
    const events = [...entries.values()];
    const resuming = new Set();
    for (const change of events) {
      if (change.before == null || change.resume) ids.add(change.id);
      if (change.resume) resuming.add(change.threadId);
    }
    // Only an explicit pending resume needs the stopped card on a normal sync.
    const stopped = [];
    for (const thread of resuming) stopped.push(...await stoppedPage(a, head, thread));
    const touched = new Set(events.map(e => e.id));
    const missing = [...touched].filter(id => !ids.has(id));
    const buckets = new Set(missing.map(modules.shard));
    const older = await pages(a, [...buckets].flatMap(b => head?.cold[b] || []));
    const base = live.concat(older.filter(item => touched.has(item.id)));
    const { items, conflicts } = modules.replayTasks(events, base, stopped);
    return { head, live, events: entries, signatureFiles: signature, touched, items, conflicts };
  }

  async function sync(a, state, origin = "manual") {
    if (!active(a)) return;
    const k = journalKey(a), initial = api.store(k);
    if (!initial) return;
    for (let i = 0; i < initial.pending.length; i += 5) {
      await Promise.all(initial.pending.slice(i, i + 5).map(async event => {
        if (!/^[a-z0-9_-]+$/i.test(event.token)) throw new Error("Invalid task token");
        await write(a, "events/" + event.token + ".json", event);
        state.events.set(event.token, event);
      }));
    }
    if (initial.pending.length) {
      const current = api.store(k);
      const written = new Set(initial.pending.map(e => e.token));
      current.pending = current.pending.filter(e => !written.has(e.token));
      api.store(k, current);
    }
    let next;
    for (let attempt = 0; attempt < 3; attempt++) {
      const head = await read(a, "tasks.json");
      if (origin === "turn" && head) return;
      try {
        next = await readState(a, state, head, origin);
        if (!next || (await read(a, "tasks.json"))?.revision === head?.revision) break;
      } catch (e) {
        if (attempt === 2 || (!e.rotated && (await read(a, "tasks.json"))?.revision === head?.revision)) throw e;
      }
      next = null;
    }
    if (!next || api.store(k)?.pending.length || !active(a)) return;
    const { items, conflicts, ...checkpoint } = next;
    if (conflicts.some(token => initial.pending.some(e => e.token === token)))
      warn("conflict:" + a.id, "This task changed in another chat. Review the latest version.",
        "此任务已在其他对话中更改。请查看最新版本。");
    const now = Date.now();
    const live = items.filter(item => !modules.archived(item, now));
    if (JSON.stringify(api.store(taskKey(a))) !== JSON.stringify(live)) api.store(taskKey(a), live);
    // Keep only the active set in localStorage. When an offline acceptance
    // ages out it stays in the tail until the next local checkpoint.
    let expiry = 0;
    for (const item of live) {
      const at = modules.acceptedAt(item);
      if (at != null && (!expiry || at + modules.retention < expiry)) expiry = at + modules.retention;
    }
    Object.assign(state, checkpoint, { archive: null, expiry, older: items.filter(item => modules.archived(item, now)) });
    state.version++;
    api.changed();
  }

  async function history(ctx) {
    const a = ctx.agent;
    const requested = scope(a).release;
    return serial(a, async s => {
      const managed = active(a) && api.store(journalKey(a));
      let all = [];
      if (managed) {
        for (let attempt = 0; ; attempt++) {
          await sync(a, s);
          if (!s.head) break;
          try {
            all = await pages(a, Object.values(s.head.cold).flat());
            if (all.length !== s.head.total) throw unavailable();
            if ((await read(a, "tasks.json"))?.revision === s.head.revision) break;
          } catch (e) {
            if (attempt || (await read(a, "tasks.json"))?.revision === s.head.revision) throw e;
          }
          if (attempt) throw unavailable();
        }
      }
      const current = api.store(taskKey(a)) || [];
      const ids = new Set(current.map(t => t.id));
      const entries = managed ? s.older || [] : api.store(localKey(a)) || [];
      const rows = new Map(entries.filter(t => !ids.has(t.id)).map(t => [t.id, t]));
      for (const task of all) if (!ids.has(task.id) && !s.touched.has(task.id)) rows.set(task.id, task);
      for (const task of current) if (modules.archived(task)) rows.set(task.id, task);
      if (s.release === requested) s.archive = rows;
      return [...rows.values()].sort(historyOrder);
    });
  }

  // The menu reads just this chat's page. Include uncheckpointed user actions
  // so a fresh stop is available even before another provider turn starts.
  async function candidates(ctx, s) {
    const a = ctx.agent, thread = ctx.thread.id;
    const visible = () => api.store(taskKey(a)) || [];
    const filter = rows => {
      const ids = new Set(visible().map(t => t.id));
      return modules.recentStops(rows.filter(t => !ids.has(t.id)), thread);
    };
    if (!active(a) || !api.store(journalKey(a))) return filter(api.store(stoppedKey(a, thread)) || []);
    for (let attempt = 0; attempt < 2; attempt++) {
      await sync(a, s);
      const head = s.head;
      let prior;
      try { prior = await stoppedPage(a, head, thread); }
      catch (e) {
        if (attempt || (await read(a, "tasks.json"))?.revision === head?.revision) throw e;
        continue;
      }
      if (head && (await read(a, "tasks.json"))?.revision !== head.revision) continue;
      const events = [...s.events.values()].filter(e => e.threadId === thread);
      if (!events.some(e => e.task === null)) return filter(prior);
      const base = (s.live || []).filter(t => t.threadId === thread);
      return filter(modules.replayTasks(events, base, prior).stopped);
    }
    throw unavailable();
  }

  function stopped(ctx) {
    return serial(ctx.agent, s => candidates(ctx, s), () => {});
  }

  function resume(ctx, selected) {
    const a = ctx.agent, thread = ctx.thread.id;
    return serial(a, async s => {
      const original = (await candidates(ctx, s)).find(t =>
        t.id === selected.id && t.stoppedAt === selected.stoppedAt);
      const current = api.current();
      if (!original || selected.threadId !== thread || current?.thread?.id !== thread ||
          current.agent.id !== a.id || current.environmentId !== ctx.environmentId)
        throw unavailable();
      const event = modules.resumeEvent(crypto.randomUUID(), original);
      const saved = active(a) && api.store(journalKey(a));
      if (saved) {
        saved.pending.push({ ...event, spool: 2 });
        api.store(journalKey(a), saved);
        await sync(a, s);
      } else {
        const key = stoppedKey(a, thread);
        const { items: [card] } = modules.replayTasks([event], [], [original]);
        if (!card) throw unavailable();
        api.store(taskKey(a), [card, ...(api.store(taskKey(a)) || [])]);
        api.store(key, (api.store(key) || []).filter(t => t.id !== card.id));
        s.version++;
        api.changed();
      }
      const restored = (api.store(taskKey(a)) || []).find(t => t.id === selected.id && t.threadId === thread);
      if (!restored || restored.state === "done" || restored.updatedAt !== event.at) throw unavailable();
      return restored;
    }, () => {});
  }

  function record(ctx, previous, next) {
    const a = ctx.agent, state = scope(a);
    const saved = active(a) && api.store(journalKey(a));
    state.version++;
    state.archive?.delete(previous?.id);
    if (!saved) {
      if (!next && previous && previous.state !== "done") {
        const k = stoppedKey(a, previous.threadId);
        const stop = { ...previous, stoppedAt: Math.max(Date.now(), previous.updatedAt + 1) };
        const rows = (api.store(k) || []).filter(t => t.id !== previous.id);
        api.store(k, modules.recentStops([stop, ...rows], previous.threadId));
      }
      if (modules.archived(previous)) {
        const older = api.store(localKey(a)) || [];
        api.store(localKey(a), older.filter(item => item.id !== previous.id));
      }
      return;
    }
    saved.pending.push({ ...modules.taskEvent(crypto.randomUUID(), previous, next), spool: 2 });
    api.store(journalKey(a), saved);
    serial(a, s => sync(a, s));
  }
  function migrate(a) {
    if (api.store(journalKey(a))) return;
    const items = new Map([...(api.store(localKey(a)) || []), ...(api.store(taskKey(a)) || [])].map(t => [t.id, t]));
    if (![...items.values()].every(modules.validTask)) throw new Error("Invalid local tasks");
    const pending = [...items.values()].map(task =>
      ({ ...modules.taskEvent(crypto.randomUUID(), null, task, "import"), spool: 2 }));
    const migrated = [];
    for (const thread of a.chats) {
      const key = stoppedKey(a, thread), local = api.store(key);
      if (!local?.length) continue;
      for (const { stoppedAt, ...task } of modules.recentStops(local, thread)) {
        if (items.has(task.id)) continue;
        pending.push({ ...modules.taskEvent(crypto.randomUUID(), null, task, "import"), spool: 2 },
          { ...modules.taskEvent(crypto.randomUUID(), task, null), at: stoppedAt, spool: 2 });
      }
      migrated.push(key);
    }
    api.store(journalKey(a), { pending });
    for (const key of migrated) api.store(key, []);
  }
  async function register(a) {
    const ignore = { cwd: a.path, relativePath: ".my-t3-agents/.gitignore" };
    const settings = api.serverConfig()?.settings;
    if (!settings || (settings.mcpServers?.[server] && !owns(a)) || (registration(a) && !owns(a)))
      throw new Error("Cannot safely register Agent tools");
    if (owns(a) && scope(a).registered) return;
    const exclude = await api.run(native.files.readFile, { ...ignore, allowMissing: true }, a.environmentId, true);
    if (exclude.exists === false)
      await api.run(native.files.writeFile, { ...ignore, contents: "*\r\n" }, a.environmentId);
    else if (exclude.contents.trim() !== "*") throw new Error("Cannot ensure private Agent storage");
    if (owns(a)) { scope(a).registered = true; return; }
    if (registration(a) || api.serverConfig()?.settings?.mcpServers?.[server])
      throw new Error("Tool name already used");
    const old = override(a);
    const service = { enabled: false, transport: { type: "stdio", command: runtime.command, args: args(a), env: [] } };
    await api.run(native.server.updateSettings, { patch: { projectSettingsOverrides: {
      [a.projectId]: { ...old, mcpServers: { ...old.mcpServers, [server]: service } },
    } } }, a.environmentId);
    for (let i = 0; i < 40 && !owns(a); i++) await new Promise(resolve => setTimeout(resolve, 40));
    if (!owns(a)) throw new Error("Project tool registration unavailable");
    scope(a).registered = true;
  }

  function shell(id) {
    const snapshot = native.registry.get(native.threadCommands.snapshotAtom(api.environmentId));
    return snapshot?.threads?.find(t => t.id === id);
  }
  async function switches(a, row, enabled) {
    if (!row || row.projectId !== a.projectId || row.archivedAt || row.deletedAt ||
        row.lineage?.parentThreadId || row.delegatedFrom) return false;
    const old = row.toolOverrides || {};
    const mcpServers = { ...old.mcpServers };
    if (enabled && mcpServers[server] !== undefined) return mcpServers[server] === true;
    if (enabled) mcpServers[server] = true;
    else if (mcpServers[server] !== true) return false;
    else delete mcpServers[server];
    await api.run(native.threadCommands.setToolOverrides,
      { threadId: row.id, toolOverrides: { ...old, mcpServers } }, a.environmentId);
    return true;
  }

  // Ordinary turns refresh their own grant. Bring already running or waiting
  // turns up to date on a settings change without touching historical chats.
  async function syncFolders(a) {
    if (!active(a)) return;
    await api.homeActivity?.permissions?.(a);
    return serial(a, async () => {
      const snapshot = native.registry.get(native.threadCommands.snapshotAtom(a.environmentId));
      const chats = new Set(a.chats);
      for (const row of snapshot?.threads ?? []) {
        if (!chats.has(row.id) || !safe(row.id) || row.projectId !== a.projectId ||
            !["running", "waiting"].includes(row.latestRun?.status)) continue;
        try {
          const file = chatFile(row.id);
          const grant = await read(a, file);
          if (!grant || grant.disabled || grant.agent !== a.id || grant.project !== a.projectId ||
              grant.thread !== row.id || grant.environment !== a.environmentId || grant.root !== a.path) continue;
          await write(a, file, { ...grant, excludedFolders: a.excludedFolders,
            ...(a.includedFolders && { includedFolders: a.includedFolders }) });
        } catch {
          // The local selection is already saved. One failed refresh must
          // not prevent other active chats from receiving it.
          warn("folders:" + a.id, "Memory settings saved. Some chats will refresh on their next turn.",
            "记忆设置已保存。部分对话将在下一轮更新。");
        }
      }
    });
  }

  async function disable(a) {
    if (!active(a)) return;
    return serial(a, async state => {
      const own = owns(a);
      state.registered = false;
      if (!own && !api.store(journalKey(a))) return;
      for (const id of a.chats.filter(safe)) {
        const grant = await read(a, chatFile(id));
        if (grant && !grant.disabled) await write(a, chatFile(id), { disabled: true });
      }
      if (own) {
        await api.run(native.server.updateSettings,
          { patch: { removeProjectMcpServer: { projectId: a.projectId, name: server } } }, a.environmentId);
        for (const id of a.chats) {
          const row = shell(id);
          if (!row || ["running", "waiting"].includes(row.latestRun?.status)) continue;
          await switches(a, row, false).catch(() => failed(a));
        }
      }
      state.last = 0;
    });
  }

  async function prepareTurn(target) {
    const input = target?.input;
    if (!runtime || !safe(input?.threadId) || target.environmentId !== runtime.environment ||
        target.environmentId !== api.environmentId) return target;
    // T3 can promote the draft and clear the current route *before* invoking
    // startTurn. The send target and saved chat membership survive that gap.
    let a, sending;
    try {
      a = api.agents().find(agent => agent.chats.includes(input.threadId));
      if (!active(a)) return target;
      const draft = input.bootstrap?.createThread;
      const thread = draft ? { id: input.threadId } : api.threads(a).find(t => t.id === input.threadId);
      if (!thread || (draft && draft.projectId !== a.projectId)) return target;
      sending = scope(a);
      sending.sends = (sending.sends || 0) + 1;
      return await serial(a, async state => {
        const latest = api.agents().find(v => v.id === a.id);
        if (!active(latest) || latest.path !== a.path || latest.projectId !== a.projectId ||
            !latest.chats.includes(thread.id) || !native.canOperate(a.environmentId))
          return target;
        const instance = input.modelSelection?.instanceId ?? draft?.modelSelection?.instanceId ?? thread.instanceId;
        const role = api.providerScope(instance);
        if (!["codex", "claude"].includes(role.provider)) {
          if (!draft && owns(a) && !thread.running) {
            await write(a, chatFile(thread.id), { disabled: true });
            await switches(a, shell(thread.id), false);
          }
          return target;
        }
        const row = !draft && shell(thread.id);
        if (!draft && (!row || row.archivedAt || row.deletedAt || row.projectId !== a.projectId ||
            row.lineage?.parentThreadId || row.delegatedFrom ||
            row.toolOverrides?.mcpServers?.[server] === false)) return target;
        if (thread.running || ["running", "waiting"].includes(row?.latestRun?.status)) return target;
        await register(a);
        migrate(a);
        if (!state.last || api.store(journalKey(a)).pending.length) await sync(a, state, "turn");
        const account = role.identified ? await hash(role.memoryAccount) : null;
        const providers = native.present && await Promise.all((native.registry.get(native.present.providersByEnvironmentAtom)
          .get(a.environmentId) || []).filter(p => p.enabled && ["codex", "claudeAgent"].includes(p.driver)).map(async p => ({
            driver: p.driver === "claudeAgent" ? "claude" : "codex", instance: p.instanceId,
            profile: await hash(api.providerScope(p.instanceId).memoryAccount),
            models: (p.models || []).map(m => m.slug).filter(Boolean).slice(0, 100),
          })));
        await write(a, chatFile(thread.id), { agent: a.id, project: a.projectId, root: a.path,
          ...(providers && { homeAgent: 1, providers, t3Version: runtime.version,
            engines: [native.threadCommands.startTurn && "thread", native.threadCommands.archive && "archive",
              native.threadCommands.interruptTurn && "interrupt", native.threadCommands.watchPullRequest && "watch",
              native.server.upsertScheduledTask && "schedule", native.server.saveWorkflowDefinition && "workflow"].filter(Boolean) }),
          thread: thread.id, environment: a.environmentId, provider: role.provider, instance, account,
          home: role.memoryBase, excludedFolders: latest.excludedFolders,
          ...(latest.includedFolders && { includedFolders: latest.includedFolders }) });
        state.last = Date.now();
        if (draft) return { ...target, input: { ...input, myT3AgentTools: true } };
        await switches(a, shell(thread.id), true);
        return target;
      });
    } catch {
      if (a) failed(a);
      return target;
    } finally {
      if (sending) sending.sends--;
    }
  }

  function observe(ctx) {
    if (!ctx?.agent) return;
    const { agent: a } = ctx;
    const state = scope(a);
    if (!active(a) || !api.store(journalKey(a))) {
      separate(a, state);
      return;
    }
    const idle = !ctx.threads.some(t => t.running);
    const refresh = () => {
      if (document.hidden || !active(a) || api.current()?.agent.id !== a.id) return;
      state.last = Date.now();
      serial(a, s => sync(a, s, "idle"));
    };
    const signature = ctx.threads.map(t => [t.id, t.running, t.time]).join("|");
    if (signature !== state.signature) {
      state.signature = signature;
      clearTimeout(state.timer);
      state.timer = setTimeout(refresh, idle ? 1500 : 2600);
    }
    // Idle conversations reconcile on the next turn, task action or
    // thread change. Do not revisit a quiet Home on a wall-clock interval.
    if (!idle && Date.now() - state.last > 9000) refresh();
  }
  return { prepareTurn, observe, record, stopped, resume, disable, syncFolders, referenceId, history,
    archivedTask: (ctx, id) => scope(ctx.agent).archive?.get(id),
    archivedLink: (ctx, match) => {
      const archive = scope(ctx.agent).archive;
      if (archive) for (const item of archive.values()) if (match(item)) return item;
    },
    release: ctx => {
      const s = scope(ctx.agent);
      s.release = (s.release || 0) + 1;
      s.archive = null;
    },
    version: ctx => scope(ctx.agent).version,
  };
}

module.exports = { createBridge };
