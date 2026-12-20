"use strict";

// Archiving is a view of the task's closure, including cards without a delivery.
// Crossing the cutoff never writes a task or changes its id.
const retention = 30 * 24 * 60 * 60 * 1000;

function acceptedAt(task) {
  if (task?.state !== "done") return null;
  return task.closedAt ?? task.versions.at(-1)?.acceptedAt ?? task.updatedAt;
}

function archived(task, now = Date.now()) {
  const at = acceptedAt(task);
  return at != null && at <= now - retention;
}

function shard(id) {
  return parseInt(revision(id), 36) % 32;
}

function matches(task, query) {
  if (!query?.trim()) return true;
  const text = [task.title, task.threadTitle, task.note, task.id].join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(word => text.includes(word));
}
function taskKey(agent, environmentId) {
  return JSON.stringify(["tasks-v1", environmentId, agent]);
}

function revision(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

function reference(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 512;
}

// A turn can issue several receipts. Keep it once and close only the still
// unlinked turns when a new reply is actually linked to this card.
function taskRuns(task) {
  if (task?.runs?.length) return task.runs;
  if (!task?.runId) return [];
  // On an old card the latest run may be a follow-up to an older reply.
  // Its state alone cannot establish which version (if any) owns this run.
  return [{ id: task.runId, at: task.updatedAt, ...(task.versions?.length && { legacy: true }) }];
}

function recordRun(task, previous, id, delivery = false) {
  const runs = taskRuns(previous).slice();
  if (id) {
    task.runId = id;
    if (!runs.some(run => run.id === id)) runs.push({ id, at: task.updatedAt });
  } else delete task.runId;
  if (runs.length) task.runs = runs.map(run => delivery && id && !run.version && (!run.legacy || run.id === id)
    ? { ...run, version: task.versions.length } : run);
}

// History pages can restore messages without the run records. Keep only the
// facts needed to display a settled run, never the request or reply text.
const historyLimit = 10;
function validHistory({ status, start, end, userMessageId }) {
  return ["completed", "failed", "interrupted", "cancelled"].includes(status) &&
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start &&
    (userMessageId == null || reference(userMessageId));
}

function captureRunHistory(task, read) {
  if (!task.runs?.length || !task.versions.length) return;
  const visible = new Set(), counts = new Map();
  for (let i = task.runs.length - 1; i >= 0; i--) {
    const { id, version } = task.runs[i];
    if (!version || version <= task.versions.length - historyLimit) continue;
    const count = counts.get(version) || 0;
    if (count < historyLimit) visible.add(id);
    counts.set(version, count + 1);
  }
  const records = new Map(read([...visible]).map(run => [run.id, run]));
  const time = value => value?.epochMilliseconds ?? (typeof value === "number" ? value : Date.parse(value));
  task.runs = task.runs.map(({ history, ...run }) => {
    if (!visible.has(run.id)) return run;
    const item = records.get(run.id);
    if (!item) return history ? { ...run, history } : run;
    const { status, userMessageId } = item;
    const start = time(item.startedAt), end = time(item.completedAt);
    const facts = { start, end, status, ...(reference(userMessageId) && { userMessageId }) };
    if (item.threadId !== task.threadId || item.delegatedTaskId || !validHistory(facts)) return run;
    return { ...run, history: facts };
  });
}

function validRuns(task) {
  if (task.runs == null) return true;
  const ids = new Set();
  if (!Array.isArray(task.runs)) return false;
  for (const run of task.runs) {
    if (!reference(run?.id) || ids.has(run.id) || !Number.isSafeInteger(run.at) ||
        (run.version != null && (!Number.isInteger(run.version) || run.version < 1 ||
          run.version > task.versions.length)) ||
        (run.history != null && (!run.version || !validHistory(run.history))) ||
        (run.nodes != null && (!Array.isArray(run.nodes) || !run.nodes.every(n =>
          reference(n?.id) && (n.parent == null || reference(n.parent)) &&
          (n.child == null || reference(n.child)) && reference(n.status))))) return false;
    ids.add(run.id);
  }
  return !task.runId || ids.has(task.runId);
}

function validTask(task) {
  return typeof task?.id === "string" && task.id.length > 0 && task.id.length <= 120 &&
    typeof task.title === "string" && task.title.length > 0 && task.title.length <= 100 &&
    typeof task.threadId === "string" && task.threadId.length > 0 &&
    typeof task.threadTitle === "string" && Number.isSafeInteger(task.updatedAt) &&
    (task.runId == null || (typeof task.runId === "string" && task.runId.length > 0 && task.runId.length <= 256)) &&
    ["ask", "check", "active", "done"].includes(task.state) &&
    (task.closedAt == null || (task.state === "done" && task.closedAt === task.updatedAt &&
      (task.versions?.length === 0 || task.versions?.at?.(-1)?.acceptedAt === task.closedAt))) &&
    (task.deferredRun == null || reference(task.deferredRun)) &&
    (task.note == null || (typeof task.note === "string" && task.note.length <= 360)) &&
    Array.isArray(task.versions) && task.versions.every(v =>
      typeof v?.id === "string" && typeof v.rev === "string" && Number.isFinite(v.at) &&
      (v.acceptedAt === null || Number.isSafeInteger(v.acceptedAt))) && validRuns(task);
}

function taskEvent(token, previous, next, by = "user") {
  const task = next || previous;
  return { token, by, id: task.id, threadId: task.threadId, before: previous?.updatedAt ?? null,
    at: next?.updatedAt ?? Math.max(Date.now(), previous.updatedAt + 1), task: next };
}

const stoppedLimit = 3;
function validStop(task) {
  return validTask(task) && task.state !== "done" && task.closedAt == null &&
    Number.isSafeInteger(task.stoppedAt) && task.stoppedAt > task.updatedAt;
}

function stopOrder(a, b) {
  return b.stoppedAt - a.stoppedAt || a.id.localeCompare(b.id);
}

function recentStops(tasks, thread) {
  return tasks.filter(t => t.threadId === thread && validStop(t)).sort(stopOrder).slice(0, stoppedLimit);
}

// A resume is a user instruction against one removal, never a replacement
// snapshot supplied by a caller. The original run and version links stay intact.
function resumeEvent(token, stopped) {
  return { token, by: "user", id: stopped.id, threadId: stopped.threadId,
    before: stopped.stoppedAt, at: Math.max(Date.now(), stopped.stoppedAt + 1), resume: true, task: null };
}

function replayTasks(events, base = [], stopped = []) {
  const items = new Map(base.map(t => [t.id, t])), seen = new Set(), conflicts = [];
  // Cap the menu at each stop, including when several stops and a resume are
  // replayed together. Evicted IDs still block stale imports and agent updates.
  const removed = new Set(), menus = new Map();
  function remember(task) {
    const rows = menus.get(task.threadId) || [];
    rows.push(task);
    rows.sort(stopOrder);
    if (rows.length > stoppedLimit) rows.pop();
    menus.set(task.threadId, rows);
    removed.add(task.id);
  }
  for (const task of stopped) if (validStop(task)) remember(task);
  const closed = new Set(base.filter(task => task.state === "done").map(task => task.id));
  // An explicit user action wins over an agent update from the same revision.
  const userFirst = new Set(events.filter(e => e?.by === "user" && e.before != null &&
      (e.task?.state !== "done" || (e.task.closedAt != null && validTask(e.task))))
    .map(e => JSON.stringify([e.id, e.before])));
  for (const entry of [...events].filter(Boolean).sort((a, b) =>
    a.at - b.at || String(a.token).localeCompare(String(b.token)))) {
    const { token, id, before, at, task, threadId, by } = entry;
    if (seen.has(token)) continue;
    seen.add(token);
    const current = items.get(id);
    if (entry.resume) {
      const rows = menus.get(threadId);
      const saved = rows?.find(t => t.id === id);
      if (by !== "user" || current || !saved || closed.has(id) || task !== null ||
          saved.threadId !== threadId || saved.stoppedAt !== before || !Number.isSafeInteger(at) ||
          at <= before || typeof token !== "string") {
        conflicts.push(token);
        continue;
      }
      const { stoppedAt, ...original } = saved;
      items.set(id, { ...original, updatedAt: at });
      removed.delete(id);
      rows.splice(rows.indexOf(saved), 1);
      continue;
    }
    // Legacy acceptance could be undone. Preserve that history while sealing new closures.
    if (closed.has(id) || current?.closedAt != null || !["agent", "user", "import"].includes(by) || typeof token !== "string" ||
        !Number.isSafeInteger(at) || removed.has(id) || (current?.updatedAt ?? null) !== before ||
        (current && (at <= before || current.threadId !== threadId)) ||
        (task !== null && (task.stoppedAt != null || !validTask(task) || task.id !== id || task.updatedAt !== at || task.threadId !== threadId)) ||
        (by === "agent" && (!task || task.state === "done" ||
          userFirst.has(JSON.stringify([id, before])) ||
          (current?.versions ?? []).some((v, i) => JSON.stringify(v) !== JSON.stringify(task.versions[i])) ||
          task.versions.slice(current?.versions.length || 0).some(v => v.acceptedAt !== null)))) {
      conflicts.push(token);
      continue;
    }
    if (task === null) {
      if (by === "user" && current && current.state !== "done") remember({ ...current, stoppedAt: at });
      else removed.add(id);
      items.delete(id);
    } else {
      // Older journals contain only the last run per event. Recover transitions
      // while replaying those events without changing the stored receipts.
      const delivered = by !== "import" && task.versions.length === (current?.versions.length || 0) + 1;
      if (!task.runs && (current?.runs || (current?.runId && current.runId !== task.runId) ||
          (task.runId && delivered))) {
        const upgraded = { ...task };
        recordRun(upgraded, current, task.runId, delivered);
        items.set(id, upgraded);
      } else items.set(id, task);
    }
  }
  return { items: [...items.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)),
    stopped: [...menus.values()].flat(), conflicts };
}

module.exports = { taskKey, revision, validTask, taskRuns, recordRun, historyLimit, captureRunHistory, taskEvent, resumeEvent, replayTasks, validStop, recentStops, stoppedLimit, acceptedAt, archived, retention, matches, shard };
