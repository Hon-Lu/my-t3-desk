"use strict";

// Older replies can be outside T3's initial window or only in visibleTurnItems.
// Page for the open detail only. Never append historical items to the chat's reply list.
function createTaskReplies(native, api) {
  const { registry, detail } = native;
  const load = native.threadCommands?.loadEarlierHistory;
  if (!load || !detail?.threadAtom || !detail.historyAtom || !detail.statusAtom ||
      !detail.errorAtom || !detail.quietThreadAtom) return;

  let active, version = 0;
  function release() {
    const s = active;
    active = null;
    if (!s) return;
    clearTimeout(s.timer);
    for (const stop of s.stops) stop();
  }

  function scope(ctx, threadId) {
    if (!ctx?.threads?.some(t => t.id === threadId && !t.draftId)) return;
    return JSON.stringify([ctx.environmentId, ctx.agent.id, ctx.thread.id, threadId]);
  }

  function current(s) {
    return s === active && s.key === scope(api.current(), s.ref.threadId);
  }

  // A known but ineligible entry (null) must not trigger another history request.
  function source(projection, threadId, id, promptRun) {
    const row = projection?.visibleTurnItems?.find(r => r.item.messageId === id);
    if (!row) return;
    const { item } = row;
    if (row.visibility !== "local" || row.sourceThreadId !== threadId || item.threadId !== threadId ||
        item.status !== "completed" || item.streaming ||
        item.textOmitted || typeof item.text !== "string" ||
        projection.runs?.some(r => r.id === item.runId && r.status === "rolled_back")) return null;
    if (promptRun) return item.type === "user_message" && item.runId === promptRun &&
      item.inputIntent === "turn_start" && item.createdBy === "user" && item.creationSource === "web" ? item : null;
    return item.type === "assistant_message" ? item : null;
  }

  function read(full, status, threadId, id) {
    if (registry.get(status) === "deleted") return;
    const item = source(registry.get(full)?.projection, threadId, id);
    if (item) return { ...item, id: item.messageId, role: "assistant" };
  }

  function find(task, v) {
    const s = active;
    if (!s || s.taskId !== task.id || s.ref.threadId !== task.threadId || !current(s)) return;
    // Re-read even on acceptance. The projection can change since the last paint.
    return read(s.full, s.status, task.threadId, v.id);
  }

  // T3 can already have the row even when no history request is active.
  // Preview only: no subscriptions, paging, or changes to acceptance checks.
  function peek(task, v) {
    const ctx = api.current();
    if (!scope(ctx, task.threadId)) return;
    const ref = { environmentId: ctx.environmentId, threadId: task.threadId };
    return read(detail.threadAtom(ref), detail.statusAtom(ref), task.threadId, v.id);
  }

  function queue(s) {
    if (s.queued || active !== s) return;
    s.queued = true;
    queueMicrotask(() => {
      s.queued = false;
      if (current(s)) update(s);
    });
  }

  function update(s) {
    const history = registry.get(s.history);
    const thread = registry.get(s.full);
    const deleted = registry.get(s.status) === "deleted";
    const waiting = history.loading || (!thread && !registry.get(s.error));
    const rows = thread?.projection.visibleTurnItems ?? [];
    const more = history.hasMoreHistory || history.gaps?.length ||
      rows.some(row => row.item.deferredWork?.deferredTurn);
    const recent = new Map(api.messages(s.ref.threadId).map(m => [m.id, m]));
    const states = new Map();
    let target;
    for (const id of s.wanted.keys()) {
      const item = recent.get(id) ?? source(thread?.projection, s.ref.threadId, id, s.prompts.get(id));
      // A native notification may arrive after a failed command. A missing
      // excerpt must not prevent another visible reply from being loaded.
      if (item !== undefined) s.failed.delete(id);
      if (item && !deleted) states.set(id, item);
      else if (deleted || item === null || (!waiting && thread && !more) || s.absent.has(id)) states.set(id, "unavailable");
      else if (s.failed.has(id) || (!waiting && !thread)) states.set(id, "failed");
      else {
        states.set(id, "loading");
        target ??= id;
      }
    }
    if ([...states].some(([id, state]) => s.states.get(id) !== state)) {
      version++;
      api.changed();
    }
    s.states = states;
    if (target !== s.target) {
      clearTimeout(s.timer);
      s.target = target;
      s.cursor = null;
      s.attempts = 0;
      // Bound the wait for a cold, disconnected or stalled source chat.
      if (target) s.timer = setTimeout(() => {
        s.failed.add(target);
        s.pending = null;
        queue(s);
      }, 30000);
    }
    if (!target || waiting || s.pending) return;
    // A jump can open deferred turns or move a gap before it reaches the reply.
    // Don't repeat the same request if T3 reports success without advancing.
    const cursor = JSON.stringify([history.historyCursor, history.gaps?.at(-1)?.cursor,
      rows.length, rows.filter(row => row.item.deferredWork?.deferredTurn).length]);
    if (cursor === s.cursor || ++s.attempts > 20) {
      s.failed.add(target);
      return queue(s);
    }
    s.cursor = cursor;
    page(s, target);
  }

  async function page(s, id) {
    const request = s.pending = {};
    try {
      const runId = s.wanted.get(id);
      const result = await api.run(load, {
        threadId: s.ref.threadId, throughEntryId: id, detach: true, ...(runId && { runId }),
      }, s.ref.environmentId);
      if (!current(s) || request !== s.pending || !s.wanted.has(id)) return;
      if (result?._tag === "noop") s.absent.add(id);
      else if (result?._tag === "busy" && registry.get(s.history).loading) s.cursor = null;
      else if (result?._tag !== "loaded") s.failed.add(id);
    } catch {
      if (active === s && request === s.pending && s.wanted.has(id)) s.failed.add(id);
    } finally {
      if (request === s.pending) {
        s.pending = null;
        queue(s);
      }
    }
  }

  function select(ctx, task, versions, prompts = new Map()) {
    const key = task && scope(ctx, task.threadId);
    if (!key || (!versions.length && !prompts.size)) return release();
    const recent = new Set(api.messages(task.threadId).map(m => m.id));
    if (versions.every(v => recent.has(v.id)) && [...prompts.keys()].every(id => recent.has(id))) return release();
    if (active?.key !== key || active.taskId !== task.id) {
      release();
      const ref = { environmentId: ctx.environmentId, threadId: task.threadId };
      const s = active = {
        key, ref, taskId: task.id, states: new Map(), absent: new Set(), failed: new Set(),
        full: detail.threadAtom(ref), history: detail.historyAtom(ref), status: detail.statusAtom(ref),
        error: detail.errorAtom(ref), stops: [],
      };
      for (const atom of [detail.quietThreadAtom(ref), s.history, s.status, s.error])
        s.stops.push(registry.subscribe(atom, () => queue(s)));
    }
    // Several runs can contribute to one delivery. Only pass an unambiguous hint.
    const runs = new Map();
    for (const run of task.runs ?? []) {
      const id = task.versions[run.version - 1]?.id;
      if (id) runs.set(id, runs.has(id) ? undefined : run.id);
    }
    // Use the same serial pager for prompts. They can never pass the
    // assistant-message checks in find() or become a delivery.
    active.prompts = prompts;
    const replies = versions.map(v => [v.id, runs.get(v.id)]);
    active.wanted = new Map([...replies.slice(0, 1), ...prompts, ...replies.slice(1)]);
    queue(active);
  }

  function state(v) {
    if (!active?.wanted.has(v?.id)) return;
    const state = active.states.get(v.id);
    return typeof state === "object" ? "found" : state ?? "loading";
  }

  function retry(v) {
    if (!active?.wanted.has(v.id)) return;
    active.failed.delete(v.id);
    queue(active);
  }

  return { select, find, peek, state, retry, release, get version() { return version; } };
}

module.exports = { createTaskReplies };
