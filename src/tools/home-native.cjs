"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { isDeepStrictEqual: same } = require("node:util");
const { key, reject } = require("./session.cjs");
const { openScope, safeName, single, hash, live } = require("./home-scope.cjs");

const projection = "orchestration_v2_projection_";
const controls = ["interrupt", "archive"];
const stopping = action => ["pause", "disable", "delete"].includes(action);
const validTime = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const text = value => typeof value === "string" && !!value.trim();
const threadError = "The original approval-required project thread is no longer available.";
const scheduleError = "The original T3 schedule is missing or changed. Inspect it in T3 before proceeding.";
const conditional = c => c.reader || c.readerName || c.ask || c.adapter || c.condition || c.delivery === "report";
const watchError = "This PR link or watch changed. Check the original thread in T3.";
const checkProject = (scope, config) => {
  if (key(scope.target(config.project).path) !== key(config.path)) reject("Target project moved.");
};

function root(scope, project, threadId) {
  if (!text(threadId)) reject("Choose an existing project thread.");
  const row = scope.thread(project, threadId);
  if (row.id !== threadId || row.projectId !== project || row.archivedAt || row.deletedAt ||
      row.lineage?.rootThreadId !== threadId || row.lineage.parentThreadId || row.lineage.relationshipToParent || row.lineage.workflowStep ||
      row.delegatedFrom || row.workflowRun || row.handoff || row.worktreePath ||
      row.runtimeMode !== "approval-required" || !validTime(row.createdAt) ||
      !text(row.providerInstanceId) || row.providerInstanceId !== row.modelSelection?.instanceId ||
      !text(row.modelSelection.model)) reject(threadError);
  return row;
}

// interruptTurn sets holdQueue and also stops every PR watch on the thread.
// Archive cancels pending work, ends guest shares and clears watches.
function controlRun(db, row, engine) {
  const id = row.id;
  if (row.pullRequests?.some(link => link.watch)) reject("Stop PR watches separately in T3 first.");
  const runs = db.prepare("SELECT run_id, status FROM " + projection +
    "runs WHERE thread_id=? AND status IN (SELECT value FROM json_each(?)) LIMIT 2").all(id, JSON.stringify(live));
  if (engine === "interrupt") {
    if (runs.length !== 1 || !text(runs[0].run_id) || runs[0].status === "queued")
      reject("Choose a single active run with no queued work.");
    return runs[0].run_id;
  }
  if (runs.length || row.guestShare ||
      db.prepare("SELECT 1 FROM " + projection + "runtime_requests WHERE thread_id=? AND status='pending' LIMIT 1").get(id) ||
      db.prepare("SELECT 1 FROM " + projection + "subagents WHERE thread_id=? AND completed_at IS NULL LIMIT 1").get(id) ||
      db.prepare("SELECT 1 FROM scheduled_tasks WHERE thread_id=? LIMIT 1").get(id))
    reject("Only idle, unshared threads without attached schedules can be archived.");
  return db.prepare("SELECT run_id FROM " + projection +
    "runs WHERE thread_id=? ORDER BY ordinal DESC LIMIT 1").get(id)?.run_id ?? null;
}

function linked(row, pr) {
  let url;
  try { url = new URL(pr); } catch { reject("Supply the exact linked PR URL."); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    reject("Supply a linked PR URL without credentials, query or fragment.");
  const links = (row.pullRequests || []).filter(p => p.source !== "stack-dismissed");
  const link = single(links.filter(p => p.url === pr), watchError);
  const { host, repository, number, linkedAt } = link;
  if (!text(host) || !text(repository) || !Number.isSafeInteger(number) || number < 1 || !validTime(linkedAt) ||
      links.some(p => p !== link && p.host.toLowerCase() === host.toLowerCase() &&
        p.repository.toLowerCase() === repository.toLowerCase() && p.number === number))
    reject(watchError);
  return { link, watch: { host, repository, number, linkedAt } };
}

function canWatch(row, link) {
  if (row.settledAt || row.settledOverride === "settled" || (link.snapshot && link.snapshot.state !== "open"))
    reject("Watch requires an unsettled thread and a PR that has not closed or merged.");
}

function planNative(scope, owner, args) {
  const { title, project, threadId, trigger, pr } = args;
  if (!text(title) || ![...controls, "watch"].includes(trigger) || args.prompt || args.skill || conditional(args))
    reject("Use a dedicated thread control without a prompt, skill or condition.");
  const target = scope.target(project);
  const row = root(scope, project, threadId);
  const instance = row.providerInstanceId, model = row.modelSelection.model;
  if ((args.instance && args.instance !== instance) || (args.model && args.model !== model))
    reject("Use the thread's current model.");
  const config = { engine: trigger, trigger, title, project, path: target.path, name: target.name,
    threadId, threadCreatedAt: row.createdAt, instance, model };
  if (args.taskId) config.taskId = args.taskId;
  if (trigger !== "watch") {
    if (pr) reject("Only watch accepts a PR.");
    return { ...config, run: controlRun(scope.db, row, trigger) };
  }
  const { watch, link } = linked(row, pr);
  canWatch(row, link);
  if (link.watch) reject("T3 already watches this PR. Manage that watch in its original thread.");
  const profile = single((owner.providers || []).filter(p => p.instance === instance &&
    ["codex", "claude"].includes(p.driver) && p.models.includes(model) && (!args.provider || p.driver === args.provider)),
    "Check the thread's provider and model in T3.");
  return { ...config, provider: profile.driver, profile: profile.profile, pr, watch,
    previousWatch: link.endedWatch?.startedAt ?? null };
}

function scheduleOf(config) {
  const { trigger, minutes, time, weekdays, at } = config;
  if (config.threadId || config.skill || conditional(config) || !text(config.title) || !text(config.prompt) ||
      !text(config.instance) || !text(config.model) || !text(config.profile) ||
      !["claude", "codex"].includes(config.provider))
    reject("A native schedule needs a fixed prompt and model without a skill, condition or destination thread.");
  if (trigger === "interval" && Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= 43200)
    return { type: "interval", everyMs: minutes * 60000 };
  if (trigger === "daily" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) &&
      (weekdays === undefined || (Array.isArray(weekdays) && weekdays.length > 0 &&
        weekdays.every(day => Number.isInteger(day) && day >= 0 && day < 7))))
    return { type: "fixed_time", timeOfDay: time, ...(weekdays && { weekdays }) };
  if (trigger === "at" && validTime(at) && /^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(at) &&
      new Date(at.slice(0, 10)).toISOString().slice(0, 10) === at.slice(0, 10))
    return { type: "once", runAt: new Date(at).toISOString() };
  reject("Invalid native schedule. Check the interval, local time, weekdays or ISO date.");
}

// No project path, prompt, account or other model-supplied text goes into the shell.
// The gate runs as a copy in the private local runtime, never from the project.
function scheduleTask(home, owner, rule) {
  const { id, revision, config } = rule;
  const { environment, agent } = owner;
  const node = process.execPath.replaceAll("\\", "/");
  const script = path.join(home, "my-t3-frontend", "runtime", "tools", "home-native.cjs").replaceAll("\\", "/");
  if (![environment, agent, id].every(safeName) || !Number.isSafeInteger(revision) || revision < 1 ||
      ![node, script].every(p => /^(?:[a-z]:)?\/[\p{L}\p{N}_. /()-]+$/iu.test(p)))
    reject("Cannot safely run the native schedule gate from this Home.");
  const gateScript = '"' + node + '" --no-warnings "' + script + '" gate ' +
    [environment, agent, id, revision, hash(JSON.stringify(config))].join(" ");
  const schedule = scheduleOf(config);
  return { id, title: config.title.trim(), prompt: config.prompt.trim(), schedule, projectId: config.project,
    threadId: null, threadMode: "new_thread", sendMode: "queue", workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: config.instance, model: config.model }, runtimeMode: "approval-required",
    interactionMode: "default", gateScript, createdBy: "user", creationSource: "web" };
}

// Keep this a narrow projection. In particular do not read webhook secrets or other tasks.
function readTask(db, task, receipt) {
  const row = db.prepare("SELECT task_id id,title,prompt,enabled,schedule_json schedule,project_id projectId," +
    " thread_id threadId,thread_mode threadMode,send_mode sendMode,workspace_strategy_json workspaceStrategy," +
    " model_selection_json modelSelection,runtime_mode runtimeMode,interaction_mode interactionMode," +
    " gate_script gateScript,created_by createdBy,creation_source creationSource,created_at createdAt," +
    " updated_at updatedAt,next_run_at nextRunAt,last_run_at lastRunAt,last_run_status lastRunStatus,run_count runCount," +
    " last_run_queued queued,pending_outcome_message_id IS NOT NULL inProgress" +
    " FROM scheduled_tasks WHERE task_id=?").get(task.id);
  if (!row) {
    if (receipt) reject(scheduleError);
    return;
  }
  if (!receipt || !validTime(receipt.createdAt) || row.createdAt !== receipt.createdAt || ![0, 1].includes(row.enabled))
    reject(scheduleError);
  for (const field of ["schedule", "workspaceStrategy", "modelSelection"]) row[field] = JSON.parse(row[field]);
  for (const [name, value] of Object.entries(task)) if (!same(row[name], value)) reject(scheduleError);
  return { createdAt: row.createdAt, updatedAt: row.updatedAt, enabled: !!row.enabled, nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt, lastRunStatus: row.lastRunStatus, runCount: row.runCount,
    queued: !!row.queued, inProgress: !!row.inProgress };
}

function validateRule(rule) {
  const { id, revision, config, receipt } = rule;
  if (!safeName(id) || !Number.isSafeInteger(revision) || revision < 1 ||
      (rule.digest && rule.digest !== hash(JSON.stringify(config))) ||
      (receipt && (receipt.id !== id || receipt.revision !== revision || receipt.engine !== config.engine)))
    reject("Review the current Home rule and its original T3 receipt.");
}

function existingThread(scope, config) {
  const row = root(scope, config.project, config.threadId);
  if (row.createdAt !== config.threadCreatedAt || row.providerInstanceId !== config.instance ||
      row.modelSelection.model !== config.model) reject(threadError);
  return row;
}

function watchLink(row, config) {
  const { watch, link } = linked(row, config.pr);
  if (!same(watch, config.watch)) reject(watchError);
  return link;
}

// A successful RPC alone cannot prove ownership. T3 will also accept a no-op
// if another actor changed the link while the watch was being started.
function startedWatch(db, rule) {
  const { config, receipt } = rule;
  if (!receipt) return null;
  if (!text(receipt.commandId) || !Number.isSafeInteger(receipt.sequence)) reject(watchError);
  const event = db.prepare("SELECT occurred_at,payload_json FROM orchestration_events" +
    " WHERE application_event_version=2 AND aggregate_kind='thread' AND stream_id=? AND command_id=?" +
    " AND sequence<=? AND event_type='thread.pull-request-synced' ORDER BY sequence DESC LIMIT 1")
    .get(config.threadId, receipt.commandId, receipt.sequence);
  if (!event) reject("T3 has not confirmed this watch. Check its source thread before retrying.");
  const row = JSON.parse(event.payload_json);
  const started = watchLink(row, config).watch;
  if (row.id !== config.threadId || row.projectId !== config.project || row.createdAt !== config.threadCreatedAt ||
      !validTime(started?.startedAt) || started.startedAt !== event.occurred_at || started.until !== "merged")
    reject(watchError);
  return started.startedAt;
}

function prepareNative(home, owner, scope, rule, action) {
  validateRule(rule);
  const { id, revision, config, receipt } = rule;
  const { engine } = config;
  if (!["test", "enable", "pause", "disable", "run", "delete"].includes(action)) reject("Unknown native action.");
  checkProject(scope, config);
  const context = { environment: owner.environment, agent: owner.agent, project: owner.project, root: owner.root };
  const command = { id, revision, action, config, context, digest: rule.digest };
  if (engine === "schedule") {
    const task = scheduleTask(home, owner, rule);
    const previous = readTask(scope.db, task, receipt);
    if (action === "run" && (rule.state !== "enabled" || !previous?.enabled || !receipt?.enabled ||
        previous.lastRunStatus === "running"))
      reject("Run only an enabled, confirmed T3 schedule that is not already dispatching.");
    if ((action === "enable" || action === "test") && config.trigger === "at" && Date.parse(config.at) <= Date.now())
      reject("Choose a future time for this one-time schedule.");
    // Revocation pauses Home immediately. The native task may still be on,
    // but its gate remains closed until this approved resume completes.
    const resume = action === "enable" && rule.state === "paused" && !!previous?.enabled && receipt?.enabled === true;
    if (action === "enable" && previous?.enabled && !resume) reject("T3 already enabled this schedule. Check its status first.");
    return { ...command, task, previous: previous || null, resume };
  }
  if (engine !== config.trigger || ![...controls, "watch"].includes(engine)) reject("Invalid native thread control.");
  const row = existingThread(scope, config);
  if (controls.includes(engine)) {
    if (stopping(action)) return { ...command, skip: true };
    if (receipt || controlRun(scope.db, row, engine) !== config.run) reject("The original run changed. Review the thread again.");
    return { ...command, commandId: "home-" + engine + "-" + id + "-" + revision };
  }
  if (action === "run") reject("PR Watch wakes only on native T3 events.");
  const link = watchLink(row, config);
  const startedAt = startedWatch(scope.db, rule);
  const ended = link.endedWatch?.startedAt ?? null;
  if (link.watch) {
    if (!startedAt || !receipt.watching || link.watch.startedAt !== startedAt || link.watch.until !== "merged")
      reject(watchError);
    if (action === "enable") reject("T3 is already watching this PR.");
  } else if (ended !== (startedAt ?? config.previousWatch) || (receipt?.watching && action === "enable" && rule.state !== "paused")) {
    reject(watchError);
  }
  const watching = !stopping(action);
  if (watching) canWatch(row, link);
  const commandId = "home-watch-" + id + "-" + revision + (watching ? "-start-" : "-stop-") +
    hash((watching ? ended : startedAt) || "first").slice(0, 24);
  return { ...command, commandId, watching, startedAt, ended,
    ...(receipt && { original: { commandId: receipt.commandId, sequence: receipt.sequence } }),
    ...(!watching && !link.watch && { skip: true }) };
}

// Match only newly launched native tasks via their accepted thread.create
// receipts. Title, prompt or provider alone can never identify a delivery.
function scheduledJobs(db, rule) {
  const { id, config, receipt, nativeCursor = 0 } = rule;
  const prefix = "scheduled-task:" + id + ":";
  const rows = db.prepare("SELECT c.result_sequence cursor,c.aggregate_id threadId,m.message_id messageId," +
    " r.run_id run,m.created_at atTime FROM orchestration_command_receipts c" +
    " JOIN " + projection + "threads h ON h.thread_id=c.aggregate_id AND h.project_id=? AND h.deleted_at IS NULL" +
    " JOIN " + projection + "messages m ON m.thread_id=h.thread_id AND m.message_id='scheduled-task-message:'||substr(c.command_id,16)" +
    " JOIN " + projection + "runs r ON r.thread_id=m.thread_id AND r.run_id=m.run_id" +
    " WHERE c.command_id GLOB ? AND c.aggregate_kind='thread' AND c.command_type='thread.create' AND c.status='accepted'" +
    " AND c.result_sequence>? AND m.role='user' AND json_extract(m.payload_json,'$.scheduledTaskId')=?" +
    " AND json_extract(m.payload_json,'$.id')=m.message_id AND json_extract(r.payload_json,'$.threadId')=h.thread_id" +
    " AND json_extract(m.payload_json,'$.text')=? AND json_extract(r.payload_json,'$.userMessageId')=m.message_id" +
    " AND json_extract(h.payload_json,'$.lineage.parentThreadId') IS NULL AND json_extract(h.payload_json,'$.delegatedFrom') IS NULL" +
    " AND r.provider_instance_id=? AND json_extract(r.payload_json,'$.id')=r.run_id ORDER BY c.result_sequence")
    .all(config.project, prefix + "*", nativeCursor, id, config.prompt.trim(), config.instance);
  const start = Date.parse(receipt.createdAt);
  return rows.filter(row => {
    const suffix = row.messageId.slice(("scheduled-task-message:" + id + ":").length);
    return /^\d+:(scheduled|manual)$/.test(suffix) && Number(suffix.split(":")[0]) >= start && validTime(row.atTime);
  });
}

// Only a user-role monitor wake for this exact watch can own a report.
// A bundled notification may also cover unrelated PRs. Do not import it.
function watchJobs(db, rule, startedAt) {
  const { config, nativeCursor = 0 } = rule;
  const { host, repository, number } = config.watch;
  return db.prepare("SELECT r.ordinal cursor,m.thread_id threadId,m.message_id messageId,m.run_id run,m.created_at atTime" +
    " FROM " + projection + "runs r JOIN " + projection + "messages m ON m.thread_id=r.thread_id AND m.run_id=r.run_id" +
    " JOIN " + projection + "threads h ON h.thread_id=r.thread_id AND h.project_id=? AND h.deleted_at IS NULL" +
    " WHERE r.thread_id=? AND r.ordinal>? AND r.provider_instance_id=? AND m.role='user' AND m.message_id GLOB 'message:pr-watch:*'" +
    " AND json_extract(m.payload_json,'$.id')=m.message_id AND json_extract(r.payload_json,'$.threadId')=h.thread_id" +
    " AND json_extract(r.payload_json,'$.id')=r.run_id AND json_extract(r.payload_json,'$.userMessageId')=m.message_id" +
    " AND json_extract(m.payload_json,'$.createdBy')='agent' AND json_extract(m.payload_json,'$.creationSource')='server'" +
    " AND json_extract(m.payload_json,'$.notification.source.kind')='monitor'" +
    " AND json_extract(m.payload_json,'$.notification.source.pullRequest.watchStartedAt')=?" +
    " AND lower(json_extract(m.payload_json,'$.notification.source.pullRequest.host'))=lower(?)" +
    " AND lower(json_extract(m.payload_json,'$.notification.source.pullRequest.repository'))=lower(?)" +
    " AND json_extract(m.payload_json,'$.notification.source.pullRequest.number')=?" +
    " AND coalesce(json_array_length(m.payload_json,'$.notification.source.otherPullRequests'),0)=0 ORDER BY r.ordinal")
    .all(config.project, config.threadId, nativeCursor, config.instance, startedAt, host, repository, number)
    .filter(row => validTime(row.atTime) && Date.parse(row.atTime) >= Date.parse(startedAt));
}

function observeNative(home, scope, rule) {
  const { config, receipt } = rule;
  if (!receipt || !["schedule", "watch"].includes(config.engine)) return { patch: {}, jobs: [] };
  validateRule(rule);
  checkProject(scope, config);
  const patch = {};
  let rows;
  if (config.engine === "schedule") {
    const task = scheduleTask(home, receipt.owner, rule);
    // T3 removes a one-time schedule after it fires. Recover even if the
    // window was absent for the entire run. Only a real timer receipt with
    // this task id, exact approved input and due time can settle the rule.
    if (config.trigger === "at" && !scope.db.prepare("SELECT 1 FROM scheduled_tasks WHERE task_id=?").get(task.id)) {
      const all = scheduledJobs(scope.db, { ...rule, nativeCursor: 0 });
      const fired = all.findLast(row => row.messageId.endsWith(":scheduled") &&
        Number(row.messageId.split(":").at(-2)) >= Date.parse(config.at));
      if (!fired) reject(scheduleError);
      return { patch: { state: "finished", last: Date.parse(fired.atTime), error: null,
        nativeStatus: "dispatched", nativeNext: null, nativeCursor: all.at(-1).cursor },
        jobs: all.filter(row => row.cursor > (rule.nativeCursor || 0)).map(({ threadId, messageId, run, atTime }) =>
          ({ threadId, messageId, run, at: Date.parse(atTime) })) };
    }
    const current = readTask(scope.db, task, receipt);
    rows = scheduledJobs(scope.db, rule);
    patch.nativeNext = current.nextRunAt ? Date.parse(current.nextRunAt) : null;
    patch.last = current.lastRunAt ? Date.parse(current.lastRunAt) : null;
    patch.nativeCount = current.runCount;
    patch.nativeStatus = current.lastRunStatus === "succeeded" && current.queued ? "queued" :
      current.lastRunStatus === "succeeded" && current.inProgress ? "running" : current.lastRunStatus;
    // Nonzero gate exits move next_run_at without recording a new run. T3
    // skips missed slots the same way, so avoid guessing which check failed.
    const due = rule.nativeNext ?? Date.parse(receipt.nextRunAt);
    const skipped = (rule.nativeCount ?? receipt.runCount) === current.runCount && !rows.length &&
      (rule.nativeStatus === "skipped" || (due <= Date.now() && (patch.nativeNext === null || patch.nativeNext > due)));
    const missed = "T3 advanced the schedule without a verified launch. Check access, gate and schedule history.";
    const failed = "The last native schedule failed. Check T3 schedule history.";
    if (rule.state === "enabled") {
      if (!current.enabled || !receipt.enabled) {
        patch.state = "paused";
        patch.error = "T3 schedule paused or changed. Review it before enabling.";
      } else if (!["running", "queued"].includes(patch.nativeStatus)) {
        if (config.trigger === "at" && !current.nextRunAt) patch.state = "finished";
        if (current.lastRunStatus === "failed") patch.error = failed;
        else if (skipped || (patch.state === "finished" && (!patch.last || patch.last < Date.parse(config.at)))) {
          patch.nativeStatus = "skipped";
          patch.error = missed;
        } else if (rule.error === missed || rule.error === failed) patch.error = null;
      }
    }
  } else {
    const link = watchLink(existingThread(scope, config), config);
    const startedAt = startedWatch(scope.db, rule);
    if (link.watch ? link.watch.startedAt !== startedAt || link.watch.until !== "merged" || !receipt.watching
      : link.endedWatch?.startedAt !== startedAt) reject(watchError);
    rows = watchJobs(scope.db, rule, startedAt);
    patch.nativeStatus = link.watch ? (link.watch.awaitingBaseline ? "baselining" : "watching") : "stopped";
    if (!link.watch && rule.state === "enabled") {
      if (["merged", "closed"].includes(link.snapshot?.state)) patch.state = "finished";
      else {
        patch.state = "paused";
        patch.error = "T3 stopped this watch. Check the original PR and thread.";
      }
    }
  }
  if (rows.length) patch.nativeCursor = rows.at(-1).cursor;
  for (const field of Object.keys(patch)) if (rule[field] === patch[field]) delete patch[field];
  return { patch, jobs: rows.map(({ threadId, messageId, run, atTime }) => ({ threadId, messageId, run, at: Date.parse(atTime) })) };
}

// T3 runs gateScript for timer fires only (not Run Now). Treat every unknown
// or stale state as a skipped fire. Re-read both databases after provider I/O.
async function gate(home, environment, agent, id, revision, digest) {
  if (![environment, agent, id].every(safeName) || !/^[1-9]\d*$/.test(revision) || !/^[a-f0-9]{64}$/.test(digest))
    reject("Invalid schedule gate.");
  const file = path.join(home, "my-t3-frontend", "home", environment, agent, "home.sqlite");
  if (key(fs.realpathSync(file)) !== key(file)) reject("Untrusted Home storage.");
  const journal = new DatabaseSync(file, { readOnly: true });
  try {
    journal.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=800");
    const read = () => {
      const saved = journal.prepare("SELECT body FROM rules WHERE id=?").get(id);
      if (!saved) reject(scheduleError);
      const rule = JSON.parse(String(saved.body));
      const { config, receipt } = rule;
      const owner = receipt?.owner;
      validateRule(rule);
      if (rule.id !== id || rule.revision !== Number(revision) || rule.state !== "published" ||
          config.engine !== "schedule" || hash(JSON.stringify(config)) !== digest ||
          rule.digest !== digest || receipt?.digest !== digest || stopping(rule.attempt?.action) ||
          owner?.agent !== agent || owner.environment !== environment || !receipt.enabled || !receipt.proof ||
          !journal.prepare("SELECT 1 FROM owner WHERE id=1 AND project=? AND root=?").get(owner.project, owner.root))
        reject(scheduleError);
      const scope = openScope(home, owner);
      try {
        checkProject(scope, config);
        if (!readTask(scope.db, scheduleTask(home, owner, rule), receipt).enabled) reject(scheduleError);
      } finally { scope.close(); }
      return rule;
    };
    const rule = read();
    const verified = await require("./home-provider.cjs").verifyProvider(home, rule.config, rule.receipt.proof);
    if (verified !== true || !same(rule.receipt, read().receipt)) reject(scheduleError);
  } finally { journal.close(); }
}

if (require.main === module) {
  process.exitCode = 1;
  if (process.argv[2] === "gate" && process.argv.length === 8) {
    gate(path.resolve(__dirname, "../../.."), ...process.argv.slice(3))
      .then(() => { process.exitCode = 0; }, () => { /* No credentials or paths in scheduler logs. */ });
  }
}

module.exports = { planNative, prepareNative, observeNative };
