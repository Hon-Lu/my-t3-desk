"use strict";

// A disposable view of the same data the open chat already has. No task
// writer, storage, timers or tool calls. Rebuild on return instead of keeping
// another history that could outlive a rollback or an account change.
const limit = 30;
const settled = new Set(["completed", "failed", "interrupted", "cancelled"]);

function recentTurns(source, threadId) {
  const byId = new Map();
  for (const run of source.runs) {
    if (run.threadId === threadId && !run.delegatedTaskId) byId.set(run.id, run);
  }
  const runs = [...byId.values()].filter(r => settled.has(r.status))
    .sort((a, b) => a.ordinal - b.ordinal).slice(-limit);
  const turns = new Map(runs.map(run => [run.id, {
    run, messages: [], turnItems: [], nodes: [], subagents: [], changes: [],
  }]));
  for (const field of ["messages", "turnItems", "nodes", "subagents"]) {
    for (const row of source[field] || []) {
      if (row.threadId === threadId) turns.get(row.runId)?.[field].push(row);
    }
  }
  // A project Agent's root checkpoint can be empty. The attached repositories
  // have separate scopes shared across runs. Never join paths across scopes.
  const scopes = new Set(source.checkpointScopes.filter(s => s.threadId === threadId && s.repositoryPath).map(s => s.id));
  for (const cp of source.checkpoints) {
    if (cp.threadId === threadId && cp.status === "ready" && !cp.conversationOnly &&
        (cp.files.length || cp.filesTotal?.count) && scopes.has(cp.scopeId)) {
      const turn = turns.get(cp.runId);
      if (turn && !turn.changes.some(item => item.scopeId === cp.scopeId && item.id === cp.id)) turn.changes.push(cp);
    }
  }
  return turns.values();
}

function incompleteFiles(cp) {
  return !cp.files.length || cp.filesTotal?.count > cp.files.length || cp.files.some(f => !f.path);
}

function workOnlyReason(turn) {
  const { run, turnItems, subagents, nodes } = turn;
  if (run.status !== "completed") return "stopped";
  if (subagents.some(s => s.status !== "completed")) return "workers";
  // Command output can be omitted or localized. A clean exit is supporting
  // evidence only, never a claim that tests passed or a build was installed.
  const command = turnItems.findLast(item => item.type === "command_execution" && !item.parentItemId &&
    item.providerThreadId === run.providerThreadId && !item.monitor &&
    nodes.some(node => node.id === item.nodeId && node.parentNodeId === run.rootNodeId));
  if (command?.status !== "completed" || command.exitCode !== 0 || command.outputIndicatesFailure)
    return "unverified";
}

function previewTracking(source, threadId, tasks, rules) {
  const cards = tasks.filter(t => t.threadId === threadId);
  const open = cards.filter(t => t.state !== "done");
  const target = open.length === 1 ? open[0] : null;
  const versions = new Map(), tracked = new Map();
  for (const task of cards) {
    task.versions.forEach((version, i) => versions.set(version.id, { task, version, number: i + 1 }));
    for (const run of rules.taskRuns(task)) tracked.set(run.id, run);
  }
  const rows = [];
  const footprint = cp => ({ scope: cp.scopeId, paths: new Set(cp.files.map(f => f.path)) });
  let previous, draft;
  for (const turn of recentTurns(source, threadId)) {
    const { run, changes, messages, turnItems } = turn;
    const fileCount = changes.reduce((n, c) => n + (c.filesTotal?.count ?? c.files.length), 0);
    const row = { id: run.id, at: rules.timeOf(run.completedAt || run.startedAt), user: run.userMessageId, fileCount };
    const add = (kind, reason, extra) => rows.push({ ...row, kind, reason, ...extra });
    const message = messages.find(m => versions.has(m.id));
    const linked = message && versions.get(message.id);
    if (linked) {
      if (typeof message.text !== "string" || linked.version.rev !== rules.revision(message.text)) {
        add("hold", "partial");
        continue;
      }
      if (linked.task === target && linked.version === target.versions.at(-1) &&
          changes.length === 1 && !incompleteFiles(changes[0])) previous = footprint(changes[0]);
      add("linked", "existing", { version: linked.number, task: linked.task.id });
      continue;
    }
    const updates = turnItems.filter(rules.isTaskUpdate);
    if (tracked.get(run.id)?.version || updates.some(item => item.input?.state !== "active" || !target)) {
      add("tracked", "explicit");
      continue;
    }
    if (!changes.length) {
      if (tracked.has(run.id) || updates.length) add("tracked", "explicit");
      else add("skip", "noChanges");
      continue;
    }
    const cp = changes[0];
    if (changes.length > 1 || incompleteFiles(cp)) {
      add("hold", changes.length > 1 ? "projects" : "partial");
      continue;
    }
    if (cards.length && (!target || target.state === "ask" || target.manualLink)) {
      add("hold", open.length > 1 ? "multiple" : "protected");
      continue;
    }
    const last = target?.versions.at(-1);
    const reply = rules.finalReply(turn, run);
    if (last && (reply ? rules.timeOf(reply.createdAt) < last.at : row.at <= last.at)) {
      add("hold", "older");
      continue;
    }
    const direct = target?.runId === run.id && tracked.has(run.id);
    const anchor = target ? previous : draft;
    const overlap = anchor && cp.scopeId === anchor.scope && cp.files.some(f => anchor.paths.has(f.path));
    if (!direct && (target || draft) && !overlap) {
      add("hold", "unmatched");
      continue;
    }
    const reason = workOnlyReason(turn);
    if (reason || !reply || !run.userMessageId) {
      add("work", reason || "reply", { task: target?.id });
      continue;
    }
    if (!target && !draft) {
      draft = footprint(cp);
      add("create", "first");
    } else {
      add("version", direct ? "assigned" : "overlap", { task: target?.id });
    }
  }
  return rows.reverse();
}

function createTaskTrial(native, rules) {
  let previous, rows = null;
  function observe(ctx, tasks) {
    try {
      if (!ctx?.thread || ctx.thread.draftId) {
        previous = null;
        rows = null;
        return;
      }
      const { environmentId, agent, thread } = ctx;
      const scope = JSON.stringify([environmentId, agent.id, thread.id, ctx.memoryAccount]);
      const stamp = JSON.stringify(tasks.filter(t => t.threadId === thread.id).map(t => [t.id, t.updatedAt]));
      const same = previous?.scope === scope && previous.stamp === stamp;
      if (same && thread.running) return;
      const ref = { environmentId, threadId: thread.id };
      const source = native.registry.get(native.detail.quietThreadAtom(ref))?.projection;
      if (!source || source.thread?.id !== thread.id || source.thread.lineage?.parentThreadId || source.thread.delegatedFrom) {
        previous = null;
        rows = null;
        return;
      }
      if (same && previous.source === source) return;
      rows = previewTracking(source, thread.id, tasks, rules);
      previous = { source, scope, stamp };
    } catch {
      // Optional native data may change between T3 builds. Fail independently
      // of the task list, its read receipts and the manual delivery controls.
      previous = null;
      rows = null;
    }
  }
  return { observe, get rows() { return rows; } };
}

module.exports = { createTaskTrial, previewTracking };
