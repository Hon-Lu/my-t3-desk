"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { reject } = require("./session.cjs");
const { taskEvent, recordRun, captureRunHistory } = require("../agents/journal.cjs");
const { taskStore } = require("./task-store.cjs");

function file(dir, id) {
  if (!/^[a-z0-9_-]{1,150}$/i.test(id)) reject("Invalid event reference.");
  return path.join(dir, id + ".json");
}

function read(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(d => d.isFile() && /^[a-z0-9_-]+\.json$/i.test(d.name))
    .map(d => JSON.parse(fs.readFileSync(path.join(dir, d.name), "utf8")));
}

// Report persisted intent only. Live execution and requests belong to T3.
function storedState(task) {
  if (task.state === "done") return "accepted";
  if (task.state === "ask") return "decision";
  if (task.state === "check" || (task.versions.length &&
      (!task.runId || task.runs?.some(run => run.id === task.runId && run.version)))) return "replied";
  return "active";
}

// The browser may be closed. The stdio process publishes a change only when
// T3 records our random receipt on a *root* tool call. Pending receipts survive
// a provider restart and are rechecked when the same chat opens again.
function taskService(session) {
  const log = path.join(session.root, "events");
  const pending = path.join(session.root, "pending", encodeURIComponent(session.thread));
  const store = taskStore(session.root);
  function publish(event, existing, runId, reply) {
    const { task } = event;
    const delivered = !!reply;
    if (reply) {
      // A linked delivery can still need a decision. Keep the receipt's intent.
      task.versions.push(reply);
      delete task.manualLink;
    }
    recordRun(task, existing, runId, delivered);
    if (delivered && session.historyRuns) captureRunHistory(task, session.historyRuns);
    // Read visible titles and reports from T3 when the panel opens.
    const work = task.runs.filter(run => !run.version ||
      (delivered && run.version === task.versions.length));
    const snapshot = session.assignments?.(work.map(run => run.id), reply?.at) || new Map();
    task.runs = task.runs.map(run => snapshot.has(run.id)
      ? { ...run, nodes: snapshot.get(run.id) } : run);
    const target = file(log, event.token);
    fs.mkdirSync(log, { recursive: true });
    const tmp = target + "." + randomUUID() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ ...event, spool: 2 }), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, target);
  }
  function linked(reply) {
    return store.select({ thread: session.thread, mode: "all", reply: reply.id }).total > 0;
  }

  // The existing discovery check reads one page of open cards in this chat.
  // Only an unresolved delivery can require a lookup in its original run.
  function maintain() {
    const { tasks } = store.select({ thread: session.thread });
    const candidates = tasks.filter(t => t.manualLink && t.runId);
    if (!candidates.length || read(pending).length) return;
    for (const prior of candidates) {
      const reply = session.retryDelivery(prior);
      if (!reply || reply.at < prior.versions.at(-1)?.at || linked(reply)) continue;
      const task = { ...prior, versions: prior.versions.slice(), updatedAt: Math.max(Date.now(), prior.updatedAt + 1) };
      publish(taskEvent(randomUUID(), prior, task, "agent"), prior, prior.runId, reply);
    }
  }

  function reconcile() {
    if (!fs.existsSync(pending)) return false;
    session.context();
    let outstanding = false;
    for (const item of read(pending).sort((a,b) => a.event.at - b.event.at)) {
      const { receipt, event } = item;
      if (event.threadId !== session.thread || event.token !== receipt || event.by !== "agent") continue;
      const target = file(log, receipt);
      if (!fs.existsSync(target)) {
        const result = session.verify(item);
        if (!result) {
          outstanding = true;
          continue;
        }
        if (!result.discard) {
          const [existing] = store.select({ id: event.id, thread: session.thread }).tasks;
          // A late delivery must never reopen a task the user has closed.
          if (existing?.state !== "done" && (existing?.updatedAt ?? null) === event.before) {
            const reply = result.reply && !linked(result.reply) ? result.reply : null;
            if (result.manual || (result.reply && !reply)) event.task.manualLink = true;
            publish(event, existing, item.runId, reply);
          }
        }
      }
      fs.rmSync(file(pending, receipt), { force: true });
    }
    return outstanding;
  }
  function list(input) {
    reconcile();
    if (input.accepted && input.archived) reject("Choose recent or archived tasks.");
    const { total, tasks } = store.select({ id: input.id, query: input.query, offset: input.offset,
      thread: input.scope === "agent" ? undefined : session.thread,
      mode: input.archived ? "archived" : input.accepted ? "accepted" : "open" });
    const clipped = task => !input.id && task.note?.length > 140;
    const complete = !input.id && !input.accepted && !input.archived && input.scope !== "agent" &&
      tasks.length > 0 && tasks.length === total && !tasks.some(clipped);
    return { total, ...(complete && { next: "Full details shown. Reuse id + revision without another task_list." }),
      tasks: tasks.map(t => ({
        id: t.id, title: t.title, state: storedState(t), revision: t.updatedAt, versions: t.versions.length,
        ...(t.note && { note: clipped(t) ? t.note.slice(0, 139) + "…" : t.note }),
        ...(t.manualLink && { needsLink: true }),
        ...(t.threadId !== session.thread && { otherChat: t.threadTitle.slice(0, 100) || true }),
      })) };
  }
  function update(input, { run, active }) {
    reconcile();
    const title = input.title?.trim();
    const question = input.question?.trim();
    if (input.state === "decision" && !question)
      reject("A decision requires a specific question. Use active with a note for a pending test or external wait.");
    if (question && input.state === "active") reject("Use question with decision or deliver.");
    const state = question ? "ask" : "active";
    const note = question || input.note?.trim();
    const match = task => input.id ? task.id === input.id : task.title === title;
    const inflight = read(pending).find(p => match(p.event.task));
    if (inflight) {
      const pendingTask = inflight.event.task;
      if (inflight.runId === run.id && inflight.state === input.state && pendingTask.state === state && pendingTask.note === note)
        return { id: pendingTask.id, revision: pendingTask.updatedAt, pending: true };
      reject("This change is awaiting the original T3 reply. Check task_list before continuing.");
    }
    if (!input.id && !title) reject("Give the new task a short title.");
    const { tasks: own } = store.select({ thread: session.thread, id: input.id, title: input.id ? undefined : title,
      mode: input.id ? "recent" : "open", limit: 2 });
    if (own.length > 1 || (input.id && !own.length)) reject("No unique task in this chat. Use task_list.");
    const prior = own[0];
    if (prior?.state === "done") reject("This task is closed. Start a new task for additional work.");
    if (prior && input.state !== "deliver" && prior.state === state && prior.note === note &&
        (prior.runId === run.id || !input.id || prior.updatedAt !== input.revision))
      return { id: prior.id, revision: prior.updatedAt, unchanged: true };
    if (prior && (!input.id || prior.updatedAt !== input.revision)) {
      reject("Use task_list, then pass this chat's task id and current revision.");
    }
    if (!prior && (!title || input.revision != null)) reject("Give the new task a short title.");
    const task = {
      id: prior?.id || randomUUID(), threadId: session.thread, threadTitle: active.title || "",
      title: prior?.title ?? title, versions: prior?.versions || [],
      state,
      updatedAt: Math.max(Date.now(), (prior?.updatedAt || 0) + 1),
      ...(note && { note }),
    };
    const receipt = randomUUID();
    const event = taskEvent(receipt, prior, task, "agent");
    fs.mkdirSync(pending, { recursive: true });
    fs.writeFileSync(file(pending, receipt), JSON.stringify({
      receipt, event, runId: run.id, state: input.state,
    }), { flag: "wx", mode: 0o600 });
    return { receipt, id: task.id, revision: task.updatedAt, pending: true,
      ...(input.state === "deliver" && { next: "Give the user the final delivery in this turn. Acceptance belongs to the user." }) };
  }
  return { list, update, reconcile, maintain };
}
module.exports = { taskService };
