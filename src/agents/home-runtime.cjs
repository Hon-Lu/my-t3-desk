"use strict";

const bytes = text => new TextEncoder().encode(text);
const hex = buffer => Array.from(new Uint8Array(buffer), n => n.toString(16).padStart(2, "0")).join("");
const digest = async value => hex(await crypto.subtle.digest("SHA-256", bytes(value)));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const pathKey = p => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
const refused = message => { throw Object.assign(Error(message), { refused: true }); };

// A dispatch is independent of the selected tab, drafts, sticky model choice
// and navigation. Never use composer send/queue (it might answer a question).
async function dispatchHome(api, native, modules, owner, command, authorize) {
  let sent = false;
  const submit = (method, input) => {
    sent = true;
    return api.run(method, input, owner.environmentId);
  };
  try {
    return await prepare(api, native, modules, owner, command, authorize, submit);
  } catch (error) {
    const kind = typeof error?.failure === "string" ? error.failure : error?.failure?.kind;
    if (sent && ["permission_denied", "forbidden", "unauthorized", "invalid_request", "invalid_input", "not_found",
        "provider_disabled", "model_unavailable", "thread_archived", "thread_busy"].includes(kind))
      refused("T3 rejected this command (" + kind + "). Check permissions and retry.");
    if (sent || error?.refused) throw error;
    refused("Dispatch preflight failed. Check the local T3 connection, provider and project permissions.");
  }
}

function checkInterruption(native, env, threadId, run) {
  const thread = native.registry.get(native.threadCommands.snapshotAtom(env))?.threads?.find(t => t.id === threadId);
  if (!run || thread?.activeRunId !== run || thread.latestRunId !== run || thread.latestRunStopRequested ||
      thread.pullRequests?.some(link => link.watch) || thread.pendingRuntimeRequest || thread.pendingGuestMessageCount)
    refused("The active run changed or shares its thread with queued work or a PR watch.");
}

async function prepare(api, native, modules, owner, command, authorize, submit) {
  const { job, text, stop } = command;
  const { config, threadId, messageId } = job;
  const env = owner.environmentId;
  const permitted = () => {
    const active = api.agents().find(a => a.id === owner.id && a.environmentId === env);
    if (!active || active.unavailable || active.projectId !== owner.projectId ||
        env !== api.environmentId || !native.canOperate(env) ||
        !active.folders.some(f => pathKey(f.path) === pathKey(config.path) &&
          (!f.discovered || active.includedFolders?.some(p => pathKey(p) === pathKey(f.path)))) ||
        !api.projects().some(p => p.id === config.project && pathKey(p.path) === pathKey(config.path)))
      refused("Home or linked project permissions changed.");
  };
  permitted();
  if (stop) {
    checkInterruption(native, env, threadId, job.run);
    return submit(native.threadCommands.interruptTurn, { commandId: "home-stop-" + job.id, threadId, runId: job.run });
  }
  const settings = () => api.serverConfig(env)?.settings;
  const account = api.providerScope(config.instance).memoryAccount;
  if (await digest(account) !== config.profile) refused("Provider account changed. Preview this rule again.");
  const liveProvider = () => native.registry.get(native.present.providersByEnvironmentAtom).get(env)
    ?.find(p => p.instanceId === config.instance);
  const authKey = auth => JSON.stringify([auth?.status, auth?.type, auth?.profileId, auth?.workspaceId,
    auth?.email || auth?.label, auth?.endpoint]);
  const login = authKey(liveProvider()?.auth);
  const workspace = provider => provider?.workspaceSnapshots?.find(w => pathKey(w.cwd) === pathKey(config.path));
  const disabled = () => modules.blockedNames(settings(), config.project, config.threadId &&
    native.registry.get(native.threadCommands.snapshotAtom(env))?.threads?.find(t => t.id === threadId)?.toolOverrides);
  function checkCatalog(provider) {
    const matches = (workspace(provider)?.skills || []).filter(s =>
      s.path && pathKey(s.path) === pathKey(config.path + "/" + config.skill));
    const blocked = disabled();
    if (matches.length !== 1 || !matches[0].enabled || matches[0].userInvocable === false ||
        [matches[0].name, config.skillName, config.skill.split("/")[2]].some(n => blocked.has(n.toLowerCase())))
      refused("The selected skill is missing or disabled in the target provider's T3 catalog.");
  }
  let fresh, registered = false;
  function checkHealth(provider, refresh = false) {
    const scope = api.providerScope(config.instance);
    const auth = provider?.auth;
    // Codex reports unknown for a no-login route. Require T3's explicit
    // custom origin, which is also pinned in the approved account hash.
    const gateway = config.provider === "codex" && auth?.status === "unknown" &&
      /^https?:\/\/[^/?#@\s]+$/i.test(auth.endpoint || "") && !/^https?:\/\/api\.openai\.com(:\d+)?$/i.test(auth.endpoint);
    const service = auth?.type === "apiKey" || (config.provider === "claude" &&
      (auth?.type === "bedrock" || (auth?.type === "customEndpoint" && !!auth.endpoint)));
    const verified = auth?.status === "authenticated" &&
      (service || ((auth.email || auth.profileId) && scope.identified !== false));
    // T3 0.1.17 deliberately sends models: [] for a cwd-only refresh.
    // Always require the model from the live registry, and from any full list.
    const cwdOnly = refresh && provider?.models?.length === 0 && workspace(provider);
    if (!provider?.enabled || provider.status !== "ready" || (!verified && !gateway) ||
        login !== authKey(auth) || scope.provider !== config.provider ||
        scope.memoryAccount !== account ||
        (provider.driver && provider.driver !== (config.provider === "claude" ? "claudeAgent" : "codex")) ||
        (!cwdOnly && !provider.models?.some(m => m.slug === config.model)) ||
        settings()?.projectSettingsOverrides?.[config.project]?.providerInstances?.[config.instance]?.enabled === false)
      refused("Provider, account or model changed or unavailable. Check T3 settings.");
  }
  function checkProvider() {
    const provider = liveProvider();
    checkHealth(provider);
    if (!config.skill) return;
    const blocked = disabled();
    if ([config.skillName, config.skill.split("/")[2]].some(n => blocked.has(n.toLowerCase())))
      refused("The project skill was disabled.");
    if (fresh) {
      checkHealth(fresh, true);
      checkCatalog(fresh);
      // Some T3 builds only return a workspace in the refresh response.
      // Once also published in the registry, a withdrawal is authoritative.
      if (workspace(provider)) registered = true;
      if (registered) checkCatalog(provider);
    }
  }
  checkProvider();
  if (config.skill) {
    const result = await api.run(native.server.refreshProviders, { cwd: config.path, instanceId: config.instance, fresh: true }, env);
    fresh = result?.providers?.find(p => p.instanceId === config.instance);
    if (!fresh) refused("T3 could not refresh the selected provider.");
    checkProvider();
    const file = await api.run(native.files.readFile,
      { cwd: config.path, relativePath: config.skill, allowMissing: true }, env, true);
    if (file.exists === false || file.truncated || !file.contents ||
        await digest(file.contents.replace(/^\uFEFF/, "")) !== config.digest)
      refused("The approved project skill has changed.");
  }
  const modelSelection = { instanceId: config.instance, model: config.model };
  const input = { threadId, commandId: job.id, message: { messageId, text, attachments: [] },
    runtimeMode: "approval-required", interactionMode: "default", dispatchMode: "start", modelSelection };
  if (!config.threadId) {
    const title = (job.event ? "!" + job.event.iid + " · " : "") + config.title;
    input.bootstrap = { createThread: { projectId: config.project, title, modelSelection, branch: null, worktreePath: null } };
  }
  if (job.event || config.trigger === "gitlab_reviewer") {
    const tools = await api.run(native.server.toolsList, { projectId: config.project }, env, true);
    if (!Array.isArray(tools?.mcpServers)) refused("Cannot verify GitLab review tool restrictions.");
    // Disable project and settings MCP servers for untrusted reviews, including
    // the Home transport. Do not alter global settings or other threads.
    input.myT3ReviewTools = Object.fromEntries(tools.mcpServers.map(m => [m.name, false]));
  }
  checkProvider();
  // The helper rechecks SQLite, the lease, the current rule and the file.
  // Nothing asynchronous may intervene between the live shell check and send.
  if (!command.dry && authorize && !(await authorize())) refused("Dispatch cancelled before submission.");
  permitted();
  checkProvider();
  if (config.threadId) {
    const row = native.registry.get(native.threadCommands.snapshotAtom(env))?.threads?.find(t => t.id === threadId);
    if (!row || row.projectId !== config.project || row.archivedAt || row.deletedAt || row.worktreePath ||
        row.lineage?.parentThreadId || row.delegatedFrom || row.runtimeMode !== "approval-required" ||
        row.providerInstanceId !== config.instance || row.modelSelection?.model !== config.model ||
        row.hasPendingApprovals || row.hasPendingUserInput || row.pendingSubagentRequest ||
        row.activeRunId || row.pendingRuntimeRequest || ["preparing", "queued", "starting", "running", "waiting"].includes(row.status) ||
        ["preparing", "queued", "starting", "running", "waiting"].includes(row.latestRun?.status))
      refused("The original T3 thread is no longer idle with the approved model and permissions.");
  }
  if (!command.dry) return submit(native.threadCommands.startTurn, input);
}

function createHomeRuntime(api, native, modules, changed) {
  const runtime = native.defaults.runtime;
  const dir = runtime?.entry.replaceAll("\\", "/").replace(/\/runtime\/tools\/server\.cjs$/, "");
  const node = runtime?.command?.replaceAll("\\", "/");
  const states = new Map();
  const available = a => !!(a && !a.unavailable && a.environmentId === api.environmentId &&
    a.environmentId === runtime?.environment && api.platform === "windows" && native.canOperate(a.environmentId) &&
    [a.id, a.environmentId, a.projectId].every(id => /^[a-z0-9][a-z0-9_-]{0,99}$/i.test(id)) &&
    [dir, node].every(p => /^[A-Z]:\/[\p{L}\p{N}_. /()-]+$/iu.test(p)));
  const idOf = a => JSON.stringify([a.environmentId, a.id, a.projectId, a.path]);
  const state = a => {
    const key = idOf(a);
    if (!states.has(key)) states.set(key, { key, queue: Promise.resolve() });
    return states.get(key);
  };
  const folder = a => "home/" + a.environmentId + "/" + a.id + "/";
  async function read(a, file) {
    const row = await api.run(native.files.readFile,
      { cwd: dir, relativePath: folder(a) + file, allowMissing: true }, a.environmentId, true);
    if (row.exists === false) return null;
    if (row.truncated || !row.contents) throw Error("Incomplete Home data.");
    return JSON.parse(row.contents);
  }
  async function sign(key, data) {
    return hex(await crypto.subtle.sign("HMAC", key, bytes(data)));
  }
  async function receive(a, channel, seq) {
    let deadline = Date.now() + (seq ? 7000 : 15000);
    const limit = Date.now() + 240000;
    for (let i = 0; Date.now() < deadline; i++) {
      await delay(i < 4 ? 75 : i < 12 ? 180 : 900);
      const base = "reply-" + channel.id;
      const failure = seq && i % 4 === 3 ? await read(a, base + "-error.json") : null;
      const reply = failure || await read(a, base + ".json");
      if (!reply || await sign(channel.key, reply.data) !== reply.mac) continue;
      const sealed = Uint8Array.from(atob(reply.data), c => c.charCodeAt(0));
      const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.slice(0, 12) },
        channel.replyKey, sealed.slice(12));
      const value = JSON.parse(new TextDecoder().decode(clear));
      if (value.seq !== seq) continue;
      if (value.pending) {
        // A dead helper must not turn its last pending frame into a new
        // two-minute wait. Extend only for actual progress on this request.
        if (Number.isSafeInteger(value.at)) deadline = Math.min(limit, value.at + 18000);
        continue;
      }
      channel.last = Date.now();
      return value;
    }
    throw Error("Home helper timed out. Check Node and the local T3 terminal.");
  }
  async function send(a, channel, action) {
    const { id, key } = channel;
    const data = JSON.stringify({ ...action, time: Date.now(), seq: ++channel.seq });
    await api.run(native.files.writeFile, { cwd: a.path,
      relativePath: ".my-t3-agents/" + a.environmentId + "/" + a.id + "/control-" + id + ".json",
      contents: JSON.stringify({ data, mac: await sign(key, data) }) }, a.environmentId);
  }
  async function release(a, s) {
    const channel = s.channel;
    if (!channel) return;
    clearTimeout(channel.expiry);
    delete s.channel;
    try { await send(a, channel, { action: "close" }); await delay(70); } catch { /* Also expires independently. */ }
    await api.run(native.skillTerminal.close,
      { ...channel.session, deleteHistory: true }, a.environmentId).catch(() => {});
  }
  const access = a => JSON.stringify([a.includedFolders, a.excludedFolders, a.folders.map(f => f.path)]);
  async function start(a, s) {
    const id = crypto.randomUUID(), secret = crypto.randomUUID() + crypto.randomUUID();
    const session = { threadId: "desk-home-" + id, terminalId: id };
    const key = await crypto.subtle.importKey("raw", bytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const replyKey = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", bytes("reply:" + secret)),
      "AES-GCM", false, ["decrypt"]);
    const owner = { environment: a.environmentId, agent: a.id, project: a.projectId, root: a.path,
      includedFolders: a.includedFolders, excludedFolders: a.excludedFolders };
    const env = { MY_T3_HOME_CHANNEL: JSON.stringify({ owner, id, secret, time: Date.now(), cli: runtime.cli }) };
    const cwd = dir + "/runtime/tools";
    await api.run(native.skillTerminal.open, { ...session, cwd, env }, a.environmentId);
    s.channel = { id, session, key, replyKey, seq: 0, access: access(a) };
    await api.run(native.skillTerminal.write,
      { ...session, data: "powershell.exe -NoProfile -NonInteractive -Command \"& '" +
        node + "' '" + cwd + "/home-runner.cjs' " + id + "\"\r" }, a.environmentId);
    await receive(a, s.channel, 0);
  }

  async function exchange(a, s, message) {
    if (!available(a)) throw Error("Reconnect to the local T3 environment.");
    if (s.channel && (s.channel.access !== access(a) || Date.now() - s.channel.last > 115000)) await release(a, s);
    try {
      if (!s.channel) await start(a, s);
      const channel = s.channel;
      clearTimeout(channel.expiry);
      await send(a, channel, message);
      const reply = await receive(a, channel, channel.seq);
      channel.expiry = setTimeout(() => enqueue(a, () => release(a, s)), 110000);
      if (reply.error) throw Error(reply.error);
      return reply.command;
    } catch (error) {
      await release(a, s);
      throw error;
    }
  }
  function enqueue(a, fn) {
    const s = state(a);
    const operation = s.queue.then(fn);
    s.queue = operation.catch(() => {});
    return operation;
  }
  const allowed = a => "home-active:" + a.environmentId + ":" + a.id;

  async function stamp(a, config) {
    const env = a.environmentId, instanceId = config.instance;
    const server = api.serverConfig(env);
    const p = server?.settings?.providerInstances?.[instanceId];
    const binary = p?.config?.binaryPath || config.provider;
    const home = p?.config?.homePath || "";
    const entry = p?.environment?.[0];
    const isolated = config.provider === "claude" && Array.isArray(p?.environment) &&
      p.environment.length === 1 && entry?.name === "ENABLE_CLAUDEAI_MCP_SERVERS" &&
      entry.value === "false" && (entry.sensitive === false || entry.sensitive === undefined) &&
      (entry.valueRedacted === undefined || entry.valueRedacted === false) &&
      Object.keys(entry).every(k => ["name", "value", "sensitive", "valueRedacted"].includes(k));
    if (server?.managedPolicy || p?.environment?.length && !isolated || p?.config?.launchArgs?.length ||
        p?.config?.setupMode === "managed" || p?.config?.shadowHomePath)
      refused("This provider needs an interactive connection. Use a normal T3 thread.");
    const live = () => native.registry.get(native.present.providersByEnvironmentAtom).get(env)
      ?.find(item => item.instanceId === instanceId);
    const base = api.providerScope(instanceId).memoryAccount;
    const refresh = await api.run(native.server.refreshProviders, { instanceId, fresh: true, refreshModels: true }, env);
    // T3 0.1.17's web client sets omitProviders on full refreshes. The live
    // config carries models. Require a fresh matching cwd identity as well.
    const omitted = Array.isArray(refresh?.providers) && refresh.providers.length === 0;
    const fresh = omitted && await api.run(native.server.refreshProviders,
      { instanceId, cwd: config.path, fresh: true }, env);
    const provider = omitted ? live() : refresh?.providers?.find(item => item.instanceId === instanceId);
    const scoped = omitted ? fresh?.providers?.find(item => item.instanceId === instanceId) : provider;
    const auth = provider?.auth;
    const profile = await digest(base);
    const source = await digest(JSON.stringify([binary, home]));
    const same = () => {
      const value = live();
      return value?.enabled && value.status === "ready" && value.auth?.status === "authenticated" &&
        auth?.email === value.auth?.email && auth?.profileId === value.auth?.profileId &&
        auth?.workspaceId === value.auth?.workspaceId && auth?.type === value.auth?.type &&
        api.providerScope(instanceId).memoryAccount === base && api.environmentId === env &&
        value.models?.some(m => m.slug === config.model) && native.canOperate(env);
    };
    if (!scoped?.enabled || scoped.status !== "ready" || scoped.installed !== true || scoped.modelsRetained ||
        scoped.auth?.status !== "authenticated" || scoped.auth?.type !== auth?.type || scoped.auth?.email !== auth?.email ||
        scoped.auth?.profileId !== auth?.profileId || scoped.auth?.workspaceId !== auth?.workspaceId || scoped.auth?.endpoint ||
        !provider?.enabled || provider.status !== "ready" || provider.installed !== true || provider.modelsRetained ||
        !provider.models?.some(m => m.slug === config.model) || profile !== config.profile ||
        auth?.status !== "authenticated" || !(auth.email || auth.profileId) || auth.endpoint || !same())
      refused("Refresh this T3 provider and check its sign-in and model before enabling background work.");
    const tools = await api.run(native.server.toolsList, { projectId: config.project }, env, true);
    if (!Array.isArray(tools?.mcpServers) || tools.mcpServers.some(m => typeof m.enabled !== "boolean"))
      refused("T3 could not verify the target project's tool settings.");
    const selected = config.skill && config.provider === "claude" ? config.skill.split("/")[2] : config.skillName || null;
    if (config.skill) {
      const matches = tools.skills?.filter(x => x.name === selected && x.providers?.includes(instanceId));
      if (!matches || matches.length !== 1 || matches[0].enabled !== true || matches[0].settingsEnabled === false)
        refused("The target skill is unavailable or ambiguous.");
    }
    if (!same()) refused("T3 provider changed. Review this version again.");
    return { same, data: { instance: instanceId, driver: provider.driver, model: config.model, profile, source,
      authType: auth.type, version: provider.version, skill: selected,
      mcp: tools.mcpServers.filter(m => m.enabled).map(m => m.name) } };
  }

  function enabled(a, config) {
    const agent = api.agents().find(v => v.id === a.id && v.environmentId === a.environmentId);
    return available(agent) && agent.projectId === a.projectId && pathKey(agent.path) === pathKey(a.path) &&
      agent.folders.some(f => pathKey(f.path) === pathKey(config.path) &&
        (!f.discovered || agent.includedFolders?.some(p => pathKey(p) === pathKey(f.path)))) &&
      api.projects().some(p => p.id === config.project && pathKey(p.path) === pathKey(config.path));
  }

  async function publish(a, command, seal) {
    const { action, definition: file, config } = command;
    const env = a.environmentId;
    if (action === "pause" || action === "disable") {
      await seal();
      return; // The durable gate closes even with Labs off. Deletion is separate.
    }
    if (!native.server.saveWorkflowDefinition || !native.server.workflowDefinition ||
        !api.serverConfig(env)?.settings?.workflowsEnabled)
      refused("Enable Workflows in T3 Settings → Labs to publish or remove this definition.");
    const files = await api.run(native.server.workflowDefinition, {}, env, true);
    const existing = files.files?.find(f => f.name === file.name);
    if (files.single || !Array.isArray(files.files) || !/^home-[a-f\d]{32}-v\d+\.ts$/.test(file.name) ||
        (existing && existing.source.replace(/\r\n/g, "\n") !== file.source))
      refused("The T3 definition changed or this server uses a single workflow file. Check Workflows.");
    const remove = action === "delete";
    if (!enabled(a, config) || !await seal()) refused("Approval changed.");
    if (remove ? !existing : existing && !existing.problems?.length && existing.workflows?.length === 2) return;
    const outcome = await api.run(remove ? native.server.deleteWorkflowDefinition : native.server.saveWorkflowDefinition,
      remove ? { name: file.name } : file, env);
    if (!outcome?.changed || outcome.problems?.length) refused("T3 could not load the definition. Check Workflows → Definitions.");
  }

  async function sendDirect(a, s, command) {
    const { id, lease } = command.job;
    let action = "accepted", reason;
    try {
      await dispatchHome(api, native, modules, a, command,
        () => s.connected && exchange(a, s, { action: "authorize", id, lease }));
    } catch (e) {
      action = e.refused ? "refused" : "uncertain";
      if (e.refused) reason = e.message;
    }
    await exchange(a, s, { action, id, lease, reason });
  }

  async function act(a, s, message) {
    let proof;
    const testing = message.action === "test";
    const request = { ...message, requestId: crypto.randomUUID() };
    if (["test", "enable", "catchUp", "run"].includes(message.action)) {
      const config = await exchange(a, s, { ...message, action: "preflight" });
      try {
        if (!enabled(a, config)) refused("Link this project first.");
        if (!["watch", "interrupt", "archive"].includes(config.engine) && config.delivery !== "report") {
          await dispatchHome(api, native, modules, a, { job: { config, threadId: config.threadId }, dry: true });
          if (["schedule", "workflow"].includes(config.engine)) proof = await stamp(a, config);
        }
        request.checked = true;
        if (testing && proof) request.stamp = proof.data;
      } catch (error) {
        if (!testing) throw error;
        return exchange(a, s, { ...message, action: "preview", preflightError: error.message });
      }
    }
    const command = await exchange(a, s, request);
    if (!command) return;
    if (command.job) return sendDirect(a, s, command);
    if (command.rpc) {
      const op = command.rpc === "interruptTurn" ? native.threadCommands.interruptTurn :
        (["answerWorkflowQuestion", "cancelWorkflowRun", "resumeWorkflowRun"].includes(command.rpc) && native.server[command.rpc]);
      if (!op || !available(a)) refused("Check this run in T3 Workflows.");
      if (command.rpc === "interruptTurn")
        checkInterruption(native, a.environmentId, command.input.threadId, command.input.runId);
      return api.run(op, command.input, a.environmentId);
    }
    if (!command.nonce && !(testing && command.action === "test")) return;
    const ticket = { id: command.id, revision: command.revision, nonce: command.nonce };
    const seal = async () => {
      if (!s.connected || !enabled(a, command.config)) refused("Project access changed.");
      const ok = await exchange(a, s, { ...ticket, action: "seal", stamp: proof?.data });
      if (ok !== true || !enabled(a, command.config) || proof && !proof.same()) refused("The approved scope changed.");
      return true;
    };
    let receipt;
    try {
      receipt = command.definition ? await publish(a, command, seal) :
        await modules.executeNative(api, native, a, command, seal);
    } catch (error) {
      if (testing) return exchange(a, s, { ...message, action: "preview", preflightError: error.message });
      await exchange(a, s, { ...ticket, action: "finish", failure: error.message, refused: error.refused === true });
      throw error;
    }
    return exchange(a, s, testing ? { ...message, action: "preview", checked: true, stamp: proof?.data } :
      { ...ticket, action: "finish", receipt });
  }
  function subscribe(a, s) {
    const kinds = new Set(s.view?.subscriptions || []);
    const id = a.environmentId;
    const jobs = [...s.view?.pendingJobs || [], ...s.view?.jobs || []];
    const watchThreads = kinds.has("watch") || jobs.some(j => j.threadId &&
      ["queued", "running", "starting", "stopping"].includes(j.state));
    const token = JSON.stringify([id, [...kinds], watchThreads]);
    if (s.sources === token) return;
    s.sources = token;
    s.release?.();
    const subscriptions = [];
    const request = { environmentId: id, input: {} };
    const observe = (atom, always = true) => {
      if (!atom) return;
      subscriptions.push(native.registry.subscribe(atom, () => {
        s.forceRead ||= always;
        if (s.event) return;
        s.event = setTimeout(() => {
          const forced = s.forceRead;
          s.event = s.forceRead = null;
          if (s.connected) void refresh(s.current || a, !!forced);
        }, 450);
      }));
    };
    // A scanner journals new jobs before T3.start. A no-match run needs
    // at most a marker read, never a helper, task list or provider refresh.
    if (kinds.has("workflow")) observe(native.server.workflowsLive?.(request), false);
    if (kinds.has("schedule")) observe(native.server.scheduledTasksLive?.(request));
    if (watchThreads) observe(native.threadCommands.snapshotAtom(id));
    s.release = () => {
      clearTimeout(s.event);
      s.event = s.forceRead = null;
      subscriptions.forEach(unsubscribe => unsubscribe());
    };
  }
  // Maintenance is durable. Retry only cancellation and ownership-checked
  // removals after a reconnect, never the original dispatch.
  async function drain(a, s, cleanup) {
    const env = a.environmentId;
    let progress = false;
    for (const runId of cleanup.cancel) {
      if (!s.connected || !available(a)) break;
      await api.run(native.server.cancelWorkflowRun, { runId }, env);
      progress = true;
    }
    if (cleanup.files.length && s.connected && available(a)) {
      const listing = await api.run(native.server.workflowDefinition, {}, env, true);
      if (listing.single || !Array.isArray(listing.files)) refused("Review the retired definitions in T3 Workflows.");
      const done = [];
      for (const file of cleanup.files) {
        if (!s.connected || !available(a)) break;
        if (!/^home-[a-f\d]{32}-v\d+\.ts$/.test(file.name)) refused("Invalid retired definition.");
        const current = listing.files.find(f => f.name === file.name);
        if (current) {
          if (await digest(current.source.replace(/\r\n/g, "\n")) !== file.digest)
            refused("A retired definition was modified. Review it in T3 Workflows.");
          const result = await api.run(native.server.deleteWorkflowDefinition, { name: file.name }, env);
          if (!result?.changed || result.problems?.length) refused("T3 still holds a previous definition. Check active runs and refresh Tasks.");
        }
        done.push(file.name);
      }
      if (done.length) {
        await exchange(a, s, { action: "retired", files: done });
        progress = true;
      }
    }
    return progress;
  }
  async function update(a, s, force) {
    const guard = s.guard;
    const marker = await read(a, "activity.json");
    if (marker && (marker.agent !== a.id || marker.environment !== a.environmentId || marker.project !== a.projectId))
      throw Error("Home environment changed.");
    const previous = s.view;
    if (!force && !s.error && previous?.updated === marker?.updated) return;
    let view = marker && await exchange(a, s, { action: "view" });
    if (!s.connected || guard !== s.guard) return;
    let issue;
    for (let i = 0; i < 2 && view?.cleanup; i++) {
      try {
        if (!await drain(a, s, view.cleanup)) break;
        view = await exchange(a, s, { action: "view" });
        if (!s.connected || guard !== s.guard) return;
      } catch (e) { issue = e.message || "Check T3 Workflow cleanup."; break; }
    }
    if (view) {
      view.updated ||= marker.updated;
      const after = await read(a, "activity.json");
      if (!s.connected || guard !== s.guard) return;
      // A workflow may commit between the helper's snapshot and this second
      // read. Leave the page at its actual revision and coalesce the new
      // marker with the native subscription, never stamp stale work as fresh.
      if (after?.updated && after.updated !== view.updated && after.updated !== s.catchingUp) {
        s.catchingUp = after.updated;
        queueMicrotask(() => {
          if (s.connected && guard === s.guard) void refresh(s.current || a);
        });
      }
      if (view.command?.stop) await sendDirect(a, s, view.command);
      delete view.command;
    }
    s.view = view;
    s.error = issue || null;
    subscribe(a, s);
    if (previous && view) {
      const visible = page => [...page.pendingJobs || [], ...page.jobs || []];
      const before = new Map(visible(previous).map(j => [j.id, j]));
      const changed = visible(view).find(j => {
        const old = before.get(j.id);
        return !j.redacted && (j.needs || ["completed", "failed"].includes(j.state)) &&
          (!old || old.state !== j.state || old.needs !== j.needs);
      });
      const zh = api.locale?.() === "zh";
      if (changed) native.toastManager.add({ type: changed.state === "completed" ? "success" : "warning",
        title: a.name + " · " + (zh ? (changed.needs ? "待处理" : changed.state === "completed" ? "已完成" : "失败") :
          changed.needs ? "Needs you" : changed.state), timeout: 6000,
        actionProps: { children: zh ? "任务" : "Tasks", onClick: () => api.homeActivity.open(a, "jobs", changed.id) } });
    }
  }
  function refresh(a, force = false, message) {
    const s = state(a);
    if (!available(a)) return Promise.resolve();
    return enqueue(a, async () => {
      const prior = s.view, version = prior?.updated, errorBefore = s.error;
      try {
        if (message && message.action !== "refresh") {
          await act(a, s, message);
          api.store(allowed(a), message.action !== "disconnect");
        }
        await update(a, s, force || !!message);
      } catch (e) {
        const error = e.message || "T3 unavailable.";
        if (message) {
          api.toast(error);
          try { await update(a, s, true); } catch { /* Keep the last verified view. */ }
        }
        s.error = error;
      } finally {
        if (message || version !== s.view?.updated || errorBefore !== s.error ||
            (prior !== s.view && JSON.stringify(prior) !== JSON.stringify(s.view))) changed(a, s);
      }
    });
  }
  function observe(groups) {
    const present = new Set();
    for (const [a, rows] of groups) {
      if (!available(a)) continue;
      present.add(idOf(a));
      const s = state(a);
      s.current = a;
      const links = new Set(a.folders.map(f => pathKey(f.path)));
      const guard = access(a) + JSON.stringify(api.projects().filter(p => links.has(pathKey(p.path))).map(p => p.id));
      if (s.guard !== guard) {
        if (s.connected && s.view) void permissions(a).catch(e => api.toast(e.message));
        s.guard = guard;
        s.view = null;
        s.error = null;
        if (s.connected) changed(a, s, true);
      }
      const signature = guard + rows.map(r => [r.id, r.latestRun?.runId, r.latestRun?.status, !!r.running]).join("|");
      const running = rows.some(r => r.running);
      if (!s.connected || signature !== s.signature) {
        const initial = !s.connected;
        s.connected = true;
        s.signature = signature;
        clearTimeout(s.trailing);
        if (initial || !running) s.trailing = setTimeout(() => refresh(a, initial), initial ? 250 : 450);
      }
    }
    for (const [key, s] of states) if (s.connected && !present.has(key)) {
      s.release?.();
      s.sources = null;
      clearTimeout(s.trailing);
      s.connected = false;
      s.view = null;
      s.guard = null;
      changed(s.current, s, true);
    }
  }
  async function permissions(a) {
    if (!available(a)) return;
    return enqueue(a, async () => {
      if (await read(a, "activity.json")) await exchange(a, state(a), { action: "access" });
    });
  }
  async function disable(a) {
    const s = state(a);
    if (available(a) && (api.store(allowed(a)) || await read(a, "activity.json"))) {
      await refresh(a, false, { action: "disconnect" });
      if (s.error) throw Error(s.error);
      await release(a, s);
    }
  }
  return { observe, available, state, disable, refresh, permissions,
    report: (a, id, offset) => enqueue(a, () => exchange(a, state(a), { action: "report", id, offset })),
    page: (a, section, offset, id) => enqueue(a, () => exchange(a, state(a), { action: "page", section, offset, id })),
    act: (a, message) => refresh(a, true, message) };
}

module.exports = { createHomeRuntime, dispatchHome };
