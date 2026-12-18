"use strict";

// Shared by the panel and the local tools. Archiving is a view of the last
// accepted delivery. Crossing the cutoff never writes a task or changes its id.
const retention = 30 * 24 * 60 * 60 * 1000;

function acceptedAt(task) {
  if (task?.state !== "done") return null;
  return task.versions.at(-1)?.acceptedAt ?? task.updatedAt;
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

function validTask(task) {
  return typeof task?.id === "string" && task.id.length > 0 && task.id.length <= 120 &&
    typeof task.title === "string" && task.title.length > 0 && task.title.length <= 100 &&
    typeof task.threadId === "string" && task.threadId.length > 0 &&
    typeof task.threadTitle === "string" && Number.isSafeInteger(task.updatedAt) &&
    ["ask", "check", "active", "done"].includes(task.state) &&
    (task.note == null || (typeof task.note === "string" && task.note.length <= 360)) &&
    Array.isArray(task.versions) && task.versions.every(v =>
      typeof v?.id === "string" && typeof v.rev === "string" && Number.isFinite(v.at) &&
      (v.acceptedAt === null || Number.isSafeInteger(v.acceptedAt)));
}

function taskEvent(token, previous, next, by = "user") {
  const task = next || previous;
  return { token, by, id: task.id, threadId: task.threadId, before: previous?.updatedAt ?? null,
    at: next?.updatedAt ?? Math.max(Date.now(), previous.updatedAt + 1), task: next };
}

function replayTasks(events, base = []) {
  const items = new Map(base.map(t => [t.id, t])), seen = new Set(), removed = new Set(), conflicts = [];
  // An explicit user action wins over an agent update from the same revision.
  const userFirst = new Set(events.filter(e => e?.by === "user" && e.before != null && e.task?.state !== "done")
    .map(e => JSON.stringify([e.id, e.before])));
  for (const entry of [...events].filter(Boolean).sort((a, b) =>
    a.at - b.at || String(a.token).localeCompare(String(b.token)))) {
    const { token, id, before, at, task, threadId, by } = entry;
    if (seen.has(token)) continue;
    seen.add(token);
    const current = items.get(id);
    if (!["agent", "user", "import"].includes(by) || typeof token !== "string" ||
        !Number.isSafeInteger(at) || removed.has(id) || (current?.updatedAt ?? null) !== before ||
        (current && (at <= before || current.threadId !== threadId)) ||
        (task !== null && (!validTask(task) || task.id !== id || task.updatedAt !== at || task.threadId !== threadId)) ||
        (by === "agent" && (!task || task.state === "done" ||
          userFirst.has(JSON.stringify([id, before])) ||
          (current?.versions ?? []).some((v, i) => JSON.stringify(v) !== JSON.stringify(task.versions[i])) ||
          task.versions.slice(current?.versions.length || 0).some(v => v.acceptedAt !== null)))) {
      conflicts.push(token);
      continue;
    }
    if (task === null) {
      removed.add(id);
      items.delete(id);
    } else {
      items.set(id, task);
    }
  }
  return { items: [...items.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)), conflicts };
}

module.exports = { taskKey, revision, validTask, taskEvent, replayTasks, acceptedAt, archived, retention, matches, shard };
