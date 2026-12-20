"use strict";

// Persist intent and receipts, derive the inbox from live evidence. Reading a
// tab, changing language or losing a subscription never edits a task.
const working = new Set(["preparing", "queued", "starting", "running", "waiting", "pending"]);
const blocked = new Set(["approval", "user_input", "failed", "interrupted", "cancelled"]);

function taskPhase(task, family) {
  if (task.state === "done") return "done";
  const turn = family?.turn || family?.main;
  const workers = family?.scope === "run" ? family.rows.filter(r => !r.resolved && !r.missing && !r.group) : [];
  // Child failures belong in the timeline. The main agent can recover from
  // them without user input. Only an outstanding request interrupts work.
  if (turn?.pending || blocked.has(turn?.status) ||
      workers.some(r => r.status === "approval" || r.status === "user_input")) return "ask";
  if (task.state === "ask" && !turn?.followup) return "ask";
  if (working.has(turn?.status) || workers.some(r => working.has(r.status))) return "active";
  if (task.manualLink) return "ask";
  // Legacy review and deferred receipts are ordinary replies. No plan or
  // delivery signal can promote one above a request for user input.
  if (turn?.status === "completed" || family?.unlinked || task.versions?.length ||
      task.state === "check" || task.deferredRun) return "replied";
  return "active";
}

// A new human turn may continue one open task without any tool call.
// A pasted title in the body, a draft or an automatic wake-up does not count.
function continuation(cards, run, message, at) {
  if (!run?.userMessageId || !at || message?.id !== run.userMessageId || message.role !== "user" ||
      message.threadId !== run.threadId || message.runId !== run.id || message.createdBy !== "user" ||
      message.creationSource !== "web" || message.streaming || message.notification ||
      message.delegatedCompletion || message.workflowScript || message.idleCompaction) return;
  const open = cards.filter(t => t.state !== "done" && t.threadId === run.threadId);
  const text = message.text?.trimStart() || "";
  const reference = /^\[(?:Task|任务)(?: · v\d+)?\] “/.exec(text);
  // A reference dropped from a different chat must not resume a local
  // task that happens to have the same title.
  const title = reference && text.slice(reference[0].length);
  const targets = reference ? open.filter(t => title.startsWith(t.title + "”") &&
    !/^(?: \(from “|（来自“)/.test(title.slice(t.title.length + 1))) : open;
  if (targets.length !== 1 || at <= targets[0].updatedAt) return;
  return targets[0].id;
}

module.exports = { taskPhase, continuation };
