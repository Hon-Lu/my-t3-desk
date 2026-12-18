"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { reject } = require("./session.cjs");
const { taskEvent } = require("../agents/journal.cjs");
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

// The browser may be closed. The stdio process publishes a change only when
// T3 records our random receipt on a *root* tool call. Pending receipts survive
// a provider restart and are rechecked when the same chat opens again.
function taskService(session) {
  const log = path.join(session.root, "events");
  const pending = path.join(session.root, "pending", encodeURIComponent(session.thread));
  const store = taskStore(session.root);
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
          // The user may have accepted the previous delivery while a revision
          // was streaming. Preserve that receipt, never transfer it to v2.
          if (result.reply && existing?.state === "done" && existing.threadId === event.threadId &&
              existing.versions.length === event.task.versions.length && existing.versions.length &&
              existing.versions.every((v, i) => v.id === event.task.versions[i].id && v.rev === event.task.versions[i].rev)) {
            event.before = existing.updatedAt;
            event.at = event.task.updatedAt = Math.max(event.at, existing.updatedAt + 1);
            event.task.versions = existing.versions;
          }
          if ((existing?.updatedAt ?? null) === event.before) {
            if (result.reply) {
              if (!store.select({ thread: session.thread, mode: "all", reply: result.reply.id }).total) {
                event.task.versions.push(result.reply);
                event.task.state = "check";
              } else result.manual = true;
            }
            if (result.manual) {
              if (existing && existing.state !== "done") event.task.state = existing.state;
              event.task.manualLink = true;
            }
            fs.mkdirSync(log, { recursive: true });
            const tmp = target + "." + randomUUID() + ".tmp";
            fs.writeFileSync(tmp, JSON.stringify({ ...event, spool: 2 }), { flag: "wx", mode: 0o600 });
            fs.renameSync(tmp, target);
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
    return { total, tasks: tasks.map(t => ({
      id: t.id, title: t.title, state: ({ check: "review", ask: "decision", done: "accepted" })[t.state] || "active",
      revision: t.updatedAt,
      versions: t.versions.length, ...(t.note && { note: !input.id && t.note.length > 140 ? t.note.slice(0, 139) + "…" : t.note }), ...(t.manualLink && { needsLink: true }),
      ...(t.threadId !== session.thread && { otherChat: t.threadTitle.slice(0, 100) || true }),
    })) };
  }
  function update(input, { run, active }) {
    reconcile();
    const title = input.title?.trim();
    if (input.state === "decision" && !input.question?.trim())
      reject("A decision requires a specific question. Use active with a note for a pending test or external wait.");
    if (input.question && input.state !== "decision") reject("Use question only for a decision.");
    const note = (input.question || input.note)?.trim();
    const match = task => input.id ? task.id === input.id : task.title === title;
    const inflight = read(pending).find(p => match(p.event.task));
    if (inflight) {
      if (inflight.runId === run.id && inflight.state === input.state && inflight.event.task.note === note)
        return { id: inflight.event.id, pending: true };
      reject("This change is awaiting the original T3 reply. Check task_list before continuing.");
    }
    if (!input.id && !title) reject("Give the new task a short title.");
    const { tasks: own } = store.select({ thread: session.thread, id: input.id, title: input.id ? undefined : title,
      mode: "recent", limit: 2 });
    if (own.length > 1 || (input.id && !own.length)) reject("No unique task in this chat. Use task_list.");
    const prior = own[0];
    const state = input.state === "decision" ? "ask" : "active";
    if (prior && input.state !== "review" && prior.state === state && prior.note === note)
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
      receipt, event, runId: run.id, review: input.state === "review", state: input.state,
    }), { flag: "wx", mode: 0o600 });
    return { receipt, id: task.id, revision: task.updatedAt, pending: true,
      ...(input.state === "review" && { next: "Give the user the final delivery in this turn. Acceptance belongs to the user." }) };
  }
  return { list, update, reconcile, maintain: store.maintain };
}
module.exports = { taskService };
