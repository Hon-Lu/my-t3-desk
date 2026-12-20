"use strict";

// Persist intent and receipts, derive the inbox from live evidence. Reading a
// tab, changing language or losing a subscription never edits a task.
const working = new Set(["preparing", "queued", "starting", "running", "waiting", "pending"]);
const input = new Set(["approval", "user_input"]);
const stopped = new Set(["failed", "interrupted", "cancelled"]);

function workersFor(family) {
  return family?.scope === "run" ? family.rows.filter(r => !r.resolved && !r.missing && !r.group) : [];
}

function taskPhase(task, family) {
  if (task.state === "done") return "done";
  const turn = family?.turn || family?.main;
  const workers = workersFor(family);
  // Child failures belong in the timeline. The main agent can recover from
  // them without user input. Only an outstanding request interrupts work.
  if (turn?.pending || input.has(turn?.status) || stopped.has(turn?.status) ||
      workers.some(r => input.has(r.status))) return "ask";
  if (task.state === "ask" && !turn?.followup) return "ask";
  if (working.has(turn?.status) || workers.some(r => working.has(r.status))) return "active";
  if (task.manualLink) return "ask";
  // Legacy review and deferred receipts are ordinary replies. No plan or
  // delivery signal can promote one above a request for user input.
  if (turn?.status === "completed" || family?.unlinked || task.versions?.length ||
      task.state === "check" || task.deferredRun) return "replied";
  return "active";
}

// A stopped run still needs attention in Inbox. Closing the card is a user
// decision and must never resolve an approval or interrupt a running worker.
function taskAcceptance(task, family, chat) {
  const phase = taskPhase(task, family);
  if (phase === "replied") return "replied";
  const turn = family?.turn || family?.main;
  if (phase === "done" || family?.pending || turn?.pending ||
      workersFor(family).some(r => working.has(r.status) || input.has(r.status))) return;
  if (stopped.has(turn?.status)) return turn.status;
  // The original run may have fallen out of the transcript or the chat
  // may be gone. Allow manual closure from details once the chat is idle.
  if (!turn && phase === "active" && !chat?.running && !chat?.pending &&
      !working.has(chat?.latestRun?.status)) return "inactive";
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

module.exports = { taskPhase, taskAcceptance, continuation };
