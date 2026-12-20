"use strict";

// Ask T3 for its winning status, including subagent requests, connection
// changes and unread results. The task bridge keeps its own run semantics.
function chatSignal(native, row, gt, t) {
  const local = native.visits.getState().threadLastVisitedAtById[native.key(row)];
  const visited = native.visited(row.lastVisitedAt, local);
  const woke = native.woke(row, { now: new Date().toISOString() });
  const { status, topStatus } = native.status(row, visited, woke, gt);
  if (!topStatus) return null;
  const kind = status === "ready" ? topStatus.icon : status;
  let label = kind === "done" ? t("Completed · unread") : topStatus.label;
  if ((kind === "approval" && !row.hasPendingApprovals && row.pendingSubagentRequest === "approval") ||
      (kind === "input" && !row.hasPendingUserInput && row.pendingSubagentRequest === "user_input")) {
    label = t("Subagent") + " · " + label;
  }
  return { kind, label, className: topStatus.className };
}

function signalCounts(chats) {
  const counts = { attention: 0, working: 0, done: 0 };
  const seen = new Set();
  // All displayed Agents belong to the current environment.
  for (const { id, signal } of chats) {
    if (!signal || seen.has(id)) continue;
    seen.add(id);
    if (signal.kind === "done") counts.done++;
    else if (["working", "preparing", "waiting", "connecting", "reconnecting"].includes(signal.kind))
      counts.working++;
    else counts.attention++;
  }
  return counts;
}

const paths = {
  working: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0",
  approval: "M12 2Q8 5 4 5v6q0 7 8 11 8-4 8-11V5q-4 0-8-3z M12 8v5 M12 16h.01",
  input: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M9.2 9a2.8 2.8 0 1 1 4.3 2.35A3.4 3.4 0 0 0 12 14 M12 17h.01",
  action: "M9 12V4a1.5 1.5 0 1 1 3 0v7-4q0-3 3-1v5-3q1-2 3 0v4-2q2-1 2 1v3q0 8-7 8-3 0-5-3l-5-6q-.3-3 3-2l3 3",
  request: "M3 20v-2q0-5 6-5t6 5v2 M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M17 4q5 3 0 7 M18 14q4 1 3 6",
  failed: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v6 M12 17h.02",
  limited: "M12 3 2 20h20z M12 9v4 M12 16.5h.01",
  woke: "M20 13a8 8 0 1 1-16 0 8 8 0 1 1 16 0 M12 9v4l3 2 M6 2 2 6 M18 2l4 4",
  offline: "M3 3l18 18 M6 7 4 10l5 5 4-1M9 15l-5 5 M12 5l7 7 M14 7l4-4 M18 11l4-4",
  connecting: "M2 8q10-9 20 0 M6 12q6-6 12 0 M9 16q3-3 6 0 M12 20h.01",
};

function signalBadge(signal) {
  if (!signal) return null;
  const { kind, label, className } = signal;
  const badge = document.createElement("span");
  badge.className = "mta-signal " + className;
  badge.dataset.signal = kind;
  badge.title = label;
  badge.setAttribute("aria-hidden", "true");
  if (kind !== "done") {
    const name = { waiting: "working", preparing: "working", reconnecting: "connecting" }[kind] ?? kind;
    const shape = paths[name] ?? paths.failed;
    badge.innerHTML = '<svg viewBox="0 0 24 24" class="mta-i"><path d="' + shape + '"/></svg>';
  }
  return badge;
}

function signalSummary(chats, t) {
  const counts = signalCounts(chats);
  const labels = [];
  const summary = document.createElement("span");
  summary.className = "mta-signals";
  summary.setAttribute("aria-hidden", "true");
  for (const [kind, name, className] of [
    ["attention", "Needs attention", "text-warning-foreground"],
    ["working", "In progress", "text-info-foreground"],
    ["done", "Completed · unread", "text-success-foreground"],
  ]) {
    const count = counts[kind];
    if (!count) continue;
    const label = t(name) + " " + count;
    const badge = signalBadge({ kind, label, className });
    badge.append(count > 99 ? "99+" : String(count));
    summary.append(badge);
    labels.push(label);
  }
  if (!labels.length) return null;
  summary.title = labels.join(" · ");
  return summary;
}

// Read menu capabilities on demand. A newly arrived run must never be
// rewound by a menu opened on a previous result.
function chatShortcuts(native, api, agent, row) {
  if (row.draftId || agent.environmentId !== api.environmentId) return [];
  const shell = native.registry.get(native.shells.threadShellsAtom).find(s =>
    s.environmentId === agent.environmentId && s.id === row.id && s.projectId === agent.projectId);
  if (!shell || shell.archivedAt || shell.deletedAt) return [];
  const items = [];
  if (api.serverConfig()) {
    const pinned = shell.pinnedAt != null;
    items.push({
      id: pinned ? "unpin" : "pin",
      label: pinned ? "Unpin" : "Pin",
      disabled: !native.canOperate(agent.environmentId),
    });
  }
  if (!row.signal && row.id !== api.activeId() &&
      row.latestRun?.runId === shell.latestRun?.runId &&
      row.latestRun?.completedAt === shell.latestRun?.completedAt &&
      native.canArchive(shell.runtime) && native.canMarkUnread(shell.latestRun, shell.source)) {
    items.push({ id: "unread", label: "Mark unread" });
  }
  return items;
}

// Capture the destination at pointerdown. The document-owned
// sensor outlives a sidebar redraw, but references must not follow a route
// change or outlive their source chat.
function chatReference(api, agent, row) {
  const destination = api.activeId();
  return () => {
    if (agent.environmentId !== api.environmentId || destination !== api.activeId()) return null;
    const source = api.threads(agent).find((chat) => chat.id === row.id && !chat.draftId);
    if (!source) return null;
    return { environmentId: agent.environmentId, threadId: source.id, title: source.title };
  };
}

function startChatDrag(native, event, api, agent, row) {
  if (row.draftId) return;
  const reference = chatReference(api, agent, row);
  return startReferenceDrag(native, event, agent.environmentId + ":" + row.id, row.title, point => {
    const ref = reference();
    return !!ref && native.drop(point, [ref]);
  });
}

// Share the desktop gesture and ghost. A task is a draft reference, not a
// thread attachment. Only the current chat's main composer owns that draft.
function startTaskDrag(native, event, task, insert) {
  const doc = event.target.ownerDocument;
  return startReferenceDrag(native, event, "task:" + task.id, task.title, point => {
    const form = doc.elementFromPoint(point.x, point.y)?.closest("[data-thread-context-drop][data-chat-composer-form]");
    if (!form || form.closest("[data-side-chat-pane]")) return false;
    return insert();
  });
}

function startReferenceDrag(native, event, active, title, onDrop) {
  if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch" ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const noop = () => {};
  return new native.sensor({
    event,
    active,
    options: {
      distance: native.distance,
      onAttach: noop,
      onFinish: native.finish,
      onDrop,
    },
    onMove: (point) => native.move(point, { title, count: 1 }),
    onStart: noop,
    onPending: noop,
    onAbort: noop,
    onCancel: noop,
    onEnd: noop,
  });
}

module.exports = {
  chatSignal, signalCounts, signalBadge, signalSummary,
  chatShortcuts, startChatDrag, startTaskDrag,
};
