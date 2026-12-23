"use strict";

const refused = message => { throw Object.assign(Error(message), { refused: true }); };
const pathKey = p => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
const safeName = value => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,99}$/i.test(value);
const stopping = action => ["pause", "disable", "delete"].includes(action);
const active = ["preparing", "starting", "running", "waiting"];
const changed = "The original T3 schedule is missing or changed. Review it in Scheduled Tasks.";
const watchChanged = "PR link or watch changed. Check the original T3 thread.";
const epoch = value => typeof value === "string" ? Date.parse(value) : value?.epochMilliseconds;
const same = (a, b) => a === b || !!(a && b && typeof a === "object" && typeof b === "object" &&
  Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([key, value]) => Object.hasOwn(b, key) && same(value, b[key])));
const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
  new TextEncoder().encode(value))), byte => byte.toString(16).padStart(2, "0")).join("");

function permitted(api, native, owner, command) {
  const { config, context } = command;
  const env = owner.environmentId;
  const current = api.agents().find(a => a.id === owner.id && a.environmentId === env);
  if (env !== api.environmentId || !native.canOperate(env) || !current || current.unavailable ||
      context.environment !== env || context.project !== owner.projectId || context.agent !== owner.id ||
      current.projectId !== owner.projectId || pathKey(current.path) !== pathKey(context.root) ||
      config.project === current.projectId || !api.projects().some(p => p.id === config.project &&
        (!p.environmentId || p.environmentId === env) && pathKey(p.path) === pathKey(config.path)) ||
      !current.folders.some(f => pathKey(f.path) === pathKey(config.path) && (!f.discovered ||
        current.includedFolders?.some(p => pathKey(p) === pathKey(f.path)))))
    refused("Home or linked project permissions changed.");
}

function checkProvider(api, native, config, account) {
  const env = api.environmentId;
  const profile = api.providerScope(config.instance);
  const entry = native.registry.get(native.present.providersByEnvironmentAtom).get(env)
    ?.find(p => p.instanceId === config.instance);
  if (!account || profile.memoryAccount !== account || profile.provider !== config.provider ||
      !entry?.enabled || entry.status !== "ready" || entry.auth?.status !== "authenticated" ||
      (!entry.auth.email && !entry.auth.profileId) || profile.identified === false ||
      entry.driver !== (config.provider === "claude" ? "claudeAgent" : "codex") ||
      !entry.models?.some(m => m.slug === config.model) ||
      api.serverConfig(env)?.settings?.projectSettingsOverrides?.[config.project]?.providerInstances?.[config.instance]?.enabled === false)
    refused("The approved provider, account or model is unavailable.");
}

function checkThread(native, env, command) {
  const { config, watching, startedAt, ended, skip } = command;
  const { threadId, engine, run } = config;
  const row = native.registry.get(native.threadCommands.snapshotAtom(env))?.threads?.find(t => t.id === threadId);
  if (!row || row.projectId !== config.project || epoch(row.createdAt) !== Date.parse(config.threadCreatedAt) ||
      row.archivedAt || row.deletedAt || row.lineage?.rootThreadId !== threadId ||
      row.lineage.parentThreadId || row.lineage.relationshipToParent ||
      row.lineage?.workflowStep || row.delegatedFrom || row.workflowRun || row.handoff || row.worktreePath ||
      row.runtimeMode !== "approval-required" || row.providerInstanceId !== config.instance ||
      row.modelSelection?.instanceId !== config.instance || row.modelSelection?.model !== config.model)
    refused("Original thread, model or permissions changed.");

  // snapshotAtom returns raw OrchestrationV2ThreadShell objects, not sidebar summaries.
  const links = row.pullRequests || [];
  if (engine === "watch") {
    const { host, repository, number, linkedAt } = config.watch;
    const matches = links.filter(p => p.source !== "stack-dismissed" &&
      p.host.toLowerCase() === host.toLowerCase() && p.repository.toLowerCase() === repository.toLowerCase() &&
      p.number === number);
    const link = matches[0];
    if (matches.length !== 1 || link.url !== config.pr || link.linkedAt !== linkedAt ||
        (link.endedWatch?.startedAt ?? null) !== ended) refused(watchChanged);
    if (watching && (row.settledAt || row.settledOverride === "settled" || (link.snapshot && link.snapshot.state !== "open")))
      refused(watchChanged);
    if ((watching && command.action !== "test") || skip) {
      if (link.watch) refused(watchChanged);
    } else if (link.watch ? !startedAt || link.watch.startedAt !== startedAt || link.watch.until !== "merged"
      : !watching || (startedAt && startedAt !== ended)) refused(watchChanged);
    return;
  }
  if (links.some(link => link.watch)) refused("This command would also stop a PR watch.");
  if (engine === "interrupt") {
    if (!run || row.activeRunId !== run || row.latestRunId !== run || !active.includes(row.status) ||
        row.latestRunStopRequested) refused("The approved run is no longer active.");
  } else if (row.latestRunId !== run || row.activeRunId || row.activityRunStatus ||
      !["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(row.status) ||
      row.pendingRuntimeRequest || row.pendingGuestMessageCount || row.pendingBackgroundTasks?.length ||
      row.runningSubagentCount || row.blockedOnThreadWait || row.guestShare)
    refused("Only the original idle thread can be archived.");
}

// A gate is executable code. Reconstruct it exclusively from the installed
// runtime, validated IDs and a fingerprint of the approved config.
async function expectedTask(native, command) {
  const { id, revision, context, config } = command;
  const runtime = native.defaults?.runtime;
  const node = runtime?.command?.replaceAll("\\", "/");
  const script = runtime?.entry?.replaceAll("\\", "/").replace(/\/server\.cjs$/, "/home-native.cjs");
  if (runtime?.environment !== context.environment || !script?.endsWith("/runtime/tools/home-native.cjs") ||
      ![node, script].every(p => p && /^(?:[a-z]:)?\/[\p{L}\p{N}_. /()-]+$/iu.test(p)) ||
      ![context.environment, context.agent].every(safeName))
    refused("Cannot verify the T3 schedule gate executable.");
  const gateScript = '"' + node + '" --no-warnings "' + script + '" gate ' +
    [context.environment, context.agent, id, revision, await digest(JSON.stringify(config))].join(" ");
  const { trigger, weekdays, time, minutes, at } = config;
  const schedule = trigger === "interval" ? { type: "interval", everyMs: minutes * 60000 }
    : trigger === "daily" ? { type: "fixed_time", timeOfDay: time, ...(weekdays && { weekdays }) }
    : trigger === "at" ? { type: "once", runAt: new Date(at).toISOString() } : null;
  const task = { id, title: config.title.trim(), prompt: config.prompt.trim(), schedule, projectId: config.project,
    threadId: null, threadMode: "new_thread", sendMode: "queue", workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: config.instance, model: config.model }, runtimeMode: "approval-required",
    interactionMode: "default", gateScript, createdBy: "user", creationSource: "web" };
  if (!schedule || !same(task, command.task) || config.skill || config.threadId || config.condition)
    refused("The task or its gate does not match the approved rule.");
  return task;
}

const matchesTask = (row, task) => row && Object.entries(task).every(([key, value]) => same(row[key], value));

function checkSchedule(api, native, env, atom, task, command) {
  if (!stopping(command.action) && api.serverConfig(env)?.environment?.capabilities?.scheduledTaskGateScripts !== true)
    refused("This T3 server cannot confirm gate script support. No schedule was launched.");
  const result = native.registry.get(atom);
  if (result?._tag !== "Success" || !Array.isArray(result.value?.tasks)) refused("T3 scheduled tasks are unavailable.");
  const rows = result.value.tasks.filter(t => t.id === task.id);
  const old = command.previous;
  const current = rows[0];
  if (old ? rows.length !== 1 || !matchesTask(current, task) || current.createdAt !== old.createdAt ||
      current.updatedAt !== old.updatedAt || current.enabled !== old.enabled : rows.length !== 0) refused(changed);
  if (command.action === "run" && (!current?.enabled || current.lastRunStatus === "running")) refused(changed);
  if (command.action === "enable" && ((current?.enabled && !command.resume) ||
      (task.schedule.type === "once" && Date.parse(task.schedule.runAt) <= Date.now()))) refused(changed);
}

function operation(native, command, task) {
  const { config, action, id, commandId, previous } = command;
  const { threadId, engine } = config;
  const stop = stopping(action);
  if (engine === "schedule") {
    if (!previous) return stop ? null : [native.server.upsertScheduledTask, { ...task, enabled: true }];
    if (action === "delete") return [native.server.deleteScheduledTask, { id }];
    if (action === "run") return [native.server.runScheduledTaskNow, { id }];
    return [native.server.setScheduledTaskEnabled, { id, enabled: !stop }];
  }
  if (command.skip && stop) return null;
  if (engine === "watch") {
    const { host, repository, number } = config.watch;
    if (action === "run" || command.watching !== !stop) refused(watchChanged);
    return [native.threadCommands.watchPullRequest, { commandId, threadId, host, repository, number,
      watching: !stop, ...(!stop && { until: "merged", expectedEndedWatch: command.ended }) }];
  }
  if (stop) refused("No such thread control.");
  return engine === "interrupt"
    ? [native.threadCommands.interruptTurn, { commandId, threadId, runId: config.run }]
    : [native.threadCommands.archive, { commandId, threadId }];
}

function confirmed(command, task, result) {
  const { config, id, revision, action, previous, commandId } = command;
  const { engine } = config;
  const receipt = { engine, id, revision };
  if (engine === "schedule") {
    if (action === "delete" && result?.id === id) return { ...receipt, deleted: true };
    const row = result?.task;
    if (action === "delete" || !matchesTask(row, task) || !Number.isFinite(Date.parse(row.createdAt)) ||
        (previous && row.createdAt !== previous.createdAt) || row.enabled !== !stopping(action))
      throw Error("T3 did not confirm the expected schedule.");
    return { ...receipt, enabled: row.enabled, createdAt: row.createdAt, nextRunAt: row.nextRunAt ?? null, runCount: row.runCount };
  }
  if (!Number.isSafeInteger(result?.sequence) || result.sequence < 1)
    throw Error("T3 did not confirm this thread command.");
  if (engine === "watch" && !command.watching)
    return { ...receipt, ...command.original, watching: false, stoppedBy: commandId };
  return { ...receipt, commandId, sequence: result.sequence, ...(engine === "watch" && { watching: true }) };
}

async function executeNative(api, native, owner, command, authorize) {
  let sent = false, release;
  try {
    const { action, config, id, revision } = command;
    const { engine } = config;
    const env = owner.environmentId;
    if (!safeName(id) || !Number.isSafeInteger(revision) || revision < 1 ||
        !["schedule", "watch", "interrupt", "archive"].includes(engine) ||
        !["enable", "pause", "disable", "test", "run", "delete"].includes(action))
      refused("Invalid native control.");
    permitted(api, native, owner, command);
    const launches = !stopping(action) && ["schedule", "watch"].includes(engine);
    const account = launches && api.providerScope(config.instance).memoryAccount;
    if (launches && (!account || await digest(account) !== config.profile))
      refused("The approved provider account changed.");
    let atom, task;
    if (engine === "schedule") {
      task = await expectedTask(native, command);
      atom = native.server.scheduledTasksLive({ environmentId: env, input: {} });
      release = native.registry.subscribe(atom, () => {});
      // Keep the subscription mounted through final authorization. Its first
      // snapshot can arrive asynchronously when Settings is closed.
      for (let i = 0; i < 80 && native.registry.get(atom)?._tag === "Initial"; i++)
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    const op = operation(native, command, task);
    const check = () => {
      permitted(api, native, owner, command);
      if (launches) checkProvider(api, native, config, account);
      if (task) checkSchedule(api, native, env, atom, task, command);
      else checkThread(native, env, command);
      if (op && (!op[0] || (op[0].permissionAtom && native.registry.get(op[0].permissionAtom(env, op[1])) !== true)))
        refused("This T3 operation is unavailable or not permitted.");
    };
    check();
    if (action === "test") return { engine, id, revision, checked: true };
    if (typeof authorize !== "function" || await authorize() !== true)
      refused("The desktop approval expired or was withdrawn.");
    // Do not await between the last live checks and submitting this single command.
    check();
    if (!op) return { engine, id, revision, skipped: true, ...(command.original && { ...command.original, watching: false }) };
    sent = true;
    const result = await api.run(op[0], op[1], env);
    return confirmed(command, task, result);
  } catch (error) {
    if (sent) throw Error("Unconfirmed T3 command. Check the original task or thread before retrying.");
    if (error?.refused) throw error;
    refused("Cannot verify the current T3 project, permissions or native state.");
  } finally {
    release?.();
  }
}

module.exports = { executeNative };
