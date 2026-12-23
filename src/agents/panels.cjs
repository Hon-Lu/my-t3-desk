// Keep only local bookmarks, read receipts and identifiers. The provider owns
// memory contents and T3 owns messages, drafts, folder permissions and files.
function createPanelModel(api) {
  const rules = api.taskRules || require("./journal.cjs");
  const { taskPhase, taskAcceptance } = rules.taskPhase ? rules : require("./workflow.cjs");
  const t = (en, cn) => api.locale?.() === "zh" ? cn : en;
  function timestamp(value) {
    const time = value?.epochMilliseconds ?? value;
    const ms = typeof time === "number" ? time : Date.parse(time || "");
    return Number.isFinite(ms) && ms > 0 && ms < 8640000000000000 ? ms : 0;
  }

  function key(ctx, feature) {
    return JSON.stringify([feature, ctx.environmentId, ctx.agent.id]);
  }

  // A local change detector, never used for authorization or file identity.
  function revision(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(36);
  }

  function memoryIndex(ctx, sources) {
    const { provider, instanceId } = ctx.thread;
    // v1 flagged every dated file on discovery. Start a clean baseline per
    // provider account rather than copying that historical notification noise.
    const account = revision(JSON.stringify([instanceId, ctx.memoryAccount]));
    const cacheKey = key(ctx, "seen-v2-" + provider + ":" + account);
    const seen = api.store(cacheKey) || {};
    const next = {};
    const observedAt = Date.now();
    let changed = false;
    const groups = sources.map((source, index) => {
      const group = {
        name: index ? source.name : ctx.agent.name, path: source.path,
        home: index === 0, error: source.error, rows: [],
      };
      const origin = revision(source.path);
      const baseline = seen[origin]?.complete;
      const previous = seen[origin]?.items;
      if (source.error && !source.entries.length) {
        if (previous) next[origin] = seen[origin];
        return group;
      }
      // Keep tracking visible files during a partial scan. Missing files
      // only count as additions after we have observed a complete source.
      const receipts = source.error ? { ...previous } : {};
      next[origin] = { items: receipts, complete: !source.error || !!baseline };
      if (next[origin].complete !== baseline) changed = true;
      const pending = Object.values(previous || {}).filter((r) => r.pending);
      const items = source.entries.map((item) => {
        const title = item.title || item.path;
        const id = origin + "." + revision(item.id || item.path);
        return { item, id, title, version: revision(title + "\n" + item.body) };
      });
      // Codex may insert lines in front of existing items. Reserve unchanged
      // contents before interpreting a reused position as an edit.
      const moved = new Map(), claimed = new Set();
      if (provider === "codex" && previous) {
        const byVersion = new Map();
        for (const { id, version } of items) {
          if (previous[id]?.version === version) claimed.add(id);
        }
        for (const [id, receipt] of Object.entries(previous)) {
          if (claimed.has(id)) continue;
          if (!byVersion.has(receipt.version)) byVersion.set(receipt.version, []);
          byVersion.get(receipt.version).push(id);
        }
        for (const { id, version } of items) {
          if (previous[id]?.version === version) continue;
          const old = byVersion.get(version)?.pop();
          if (!old) continue;
          moved.set(id, previous[old]);
          claimed.add(old);
        }
      }
      for (const { item, title, id, version } of items) {
        const updated = timestamp(item.updatedAt);
        const created = timestamp(item.createdAt);
        const note = item.pending ? revision(item.notes?.[0] || item.path) : undefined;
        let last = moved.get(id) || previous?.[id];
        if (!moved.has(id) && claimed.has(id) && last?.version !== version) last = null;
        // A provider may reword several pending bullets into one entry. Use
        // exact content first. Otherwise carry a read only if all inputs were read.
        if (!last && !item.pending && pending.length) {
          const names = item.notes?.map(revision);
          const inputs = names?.length ? pending.filter((r) => names.includes(r.pending)) : pending;
          if (names?.length && inputs.length) {
            last = { version, read: inputs.every((r) => r.read),
              detected: inputs.reduce((max, r) => Math.max(max, r.detected || 0), 0) };
          }
        }
        const edited = !!last && last.version !== version;
        // Native dates may be absent or unchanged after an edit. Only stamp
        // real changes after discovery, never a refresh or a read action.
        const modified = edited || !!last?.modified || (created > 0 && updated > created);
        const date = modified ? updated || created : created || updated;
        const read = !edited && (last ? last.read : !baseline);
        const detected = edited ? observedAt : last?.detected || (!date && !read ? observedAt : 0);
        receipts[id] = { version, modified, detected, read, pending: note, batch: read ? last?.batch : undefined };
        if (previous?.[id]?.version !== version || last.pending !== note ||
            last.modified !== modified || last.detected !== detected) changed = true;
        group.rows.push({
          id, group, title, body: item.body, path: item.path, version, modified, pending: !!item.pending,
          at: date || detected, detected: !date && !!detected, recentAt: detected || date, unread: !read,
        });
      }
      if (previous && Object.keys(previous).length !== Object.keys(receipts).length) changed = true;
      group.rows.sort((a, b) => b.at - a.at);
      return group;
    });
    if (changed || Object.keys(next).length !== Object.keys(seen).length) {
      try {
        api.store(cacheKey, next);
      } catch {
        // Storage may be full. Native memories are still readable.
      }
    }
    const rows = groups.flatMap((group) => group.rows).sort((a, b) => b.at - a.at);
    groups.sort((a, b) => Number(b.home) - Number(a.home) || (b.rows[0]?.at || 0) - (a.rows[0]?.at || 0));

    function receiptFor(latest, row) {
      const receipt = latest?.[revision(row.group.path)]?.items?.[row.id];
      return receipt?.version === row.version ? receipt : null;
    }

    function syncRead(latest = api.store(cacheKey)) {
      for (const row of rows) {
        const receipt = receiptFor(latest, row);
        if (receipt) row.unread = !receipt.read;
      }
    }

    function markRead(row) {
      const latest = api.store(cacheKey);
      const receipt = receiptFor(latest, row);
      if (receipt && (!receipt.read || receipt.batch)) {
        receipt.read = true;
        delete receipt.batch;
        api.store(cacheKey, latest);
      }
      row.unread = false;
    }

    function unreadIn(row, group, modified) {
      return row.unread && (!group || row.group.path === group) &&
        (modified == null || row.modified === modified);
    }

    function hasUnread(group, modified) {
      return rows.some(row => unreadIn(row, group, modified));
    }

    function markAllRead(group, modified) {
      const latest = api.store(cacheKey);
      const batch = crypto.getRandomValues(new Uint32Array(2)).join("-");
      let changed = false;
      for (const row of rows) {
        if (!unreadIn(row, group, modified)) continue;
        const receipt = receiptFor(latest, row);
        if (!receipt || receipt.read) continue;
        receipt.read = true;
        receipt.batch = batch;
        changed = true;
      }
      if (!changed) return null;
      api.store(cacheKey, latest);
      syncRead(latest);
      // Only reverse this batch. A later individual read or a different
      // version clears the token, even if another tab handled the change.
      return () => {
        const current = api.store(cacheKey);
        let restored = false;
        for (const source of Object.values(current || {})) {
          for (const receipt of Object.values(source.items || {})) {
            if (receipt.batch !== batch) continue;
            receipt.read = false;
            delete receipt.batch;
            restored = true;
          }
        }
        if (restored) api.store(cacheKey, current);
        syncRead(current);
      };
    }

    // Keep Sources and search in provider order. On the two recent tabs,
    // prefer when a change was observed, breaking ties by the native date.
    let recent;
    function list({ group, search = "", modified = false }) {
      const q = search.trim().toLowerCase();
      const source = group ? groups.find((g) => g.path === group)?.rows || [] : rows;
      if (q) return source.filter((r) => [r.title, r.body, r.group.name].join(" ").toLowerCase().includes(q));
      if (group) return source;
      recent ??= rows.filter(row => row.recentAt).sort((a, b) => b.recentAt - a.recentAt);
      return recent.filter(row => row.modified === modified);
    }
    return { rows, groups, list, hasUnread, markRead, markAllRead, syncRead, cacheKey };
  }

  function tasks(ctx) {
    if (!ctx?.agent) return [];
    const saved = api.store(key(ctx, "tasks-v1"));
    return Array.isArray(saved) ? saved : [];
  }

  function phase(task) {
    return taskPhase(task, api.taskActivity?.read(task));
  }

  function bucket(task) {
    if (rules.archived(task)) return "archive";
    const state = phase(task);
    return state === "active" || state === "done" ? state : "inbox";
  }

  // Bind Home updates to the same card in the list and on the pin. The
  // saved task keeps its original state, delivery history and read receipts.
  function listState(task, work) {
    const stage = phase(task);
    if (stage === "ask" || work?.stage === "ask") return "ask";
    if (stage === "active" && work?.stage === "replied") return "replied";
    return stage;
  }
  function listRows(items, home) {
    const rows = [], seen = new Set();
    for (const task of items) {
      if (rules.archived(task)) continue;
      const work = home?.linked.get(task.id);
      if (work) seen.add(work);
      rows.push({ task, work, id: task.id, stage: listState(task, work) });
    }
    if (home) for (const work of home.groups.values()) {
      if (!seen.has(work)) rows.push({ task: undefined, work, id: work.key, stage: work.stage });
    }
    return rows.map(row => ({ ...row, category: row.stage === "active" || row.stage === "done" ? row.stage : "inbox" }));
  }

  // A receipt belongs to the card revision that was displayed, not to the
  // size of its list. Never write a read event into the shared task journal.
  const emptyScopes = new Set(), unsaved = new Map();
  let lastSignals = new Map();
  function taskUpdates(ctx, items, viewed = null) {
    const cacheKey = key(ctx, "task-seen-v1");
    const linked = items.length && api.homeActivity?.inbox(ctx).linked;
    const saved = unsaved.get(cacheKey) ?? api.store(cacheKey) ?? (emptyScopes.has(cacheKey) ? [] : null);
    if (!saved && !items.length) {
      emptyScopes.add(cacheKey);
      return new Set();
    }
    const unread = new Set(), next = [], samples = new Map();
    const prior = new Map((saved || []).map(entry => [entry.id, entry]));
    for (const task of items) {
      const category = bucket(task);
      if (category === "archive") continue;
      const old = prior.get(task.id);
      // Another window may have already seen a newer delivery.
      if (old?.at > task.updatedAt) {
        next.push(old);
        continue;
      }
      const family = api.taskActivity?.read(task);
      const stage = phase(task), run = family?.turn?.id || task.runId;
      const same = old?.at === task.updatedAt && old.category === category &&
        (!old.stage || ((old.stage === "check" ? "replied" : old.stage) === stage && old.run === run));
      // Previous builds keyed alerts by the child thread. Baseline the new
      // per-assignment keys once without clearing a genuinely unread card.
      const previous = same && old.signalVersion === 2 ? old.signals : undefined;
      let signals = previous;
      const current = stage === "done" ? undefined : family?.signals;
      if (current) {
        // A storage event can arrive before this window's T3 feed catches up.
        // Only a change in our own feed should replace the shared snapshot.
        const values = current.map(revision);
        const sample = values.join(",");
        const id = cacheKey + task.id;
        samples.set(id, sample);
        if (!previous || sample !== lastSignals.get(id)) signals = values;
      }
      const seen = previous && signals !== previous && new Set(previous);
      const changed = seen && signals.some(value => !seen.has(value));
      const shown = linked?.has(task.id) && listState(task, linked.get(task.id)) !== stage ? "inbox" : category;
      const read = !saved || viewed === shown || (same && old.read && !changed);
      if (!read) unread.add(shown);
      next.push({ id: task.id, at: task.updatedAt, category, stage, run, signalVersion: 2, signals, read });
    }
    lastSignals = samples;
    if (JSON.stringify(next) !== JSON.stringify(saved)) {
      try {
        api.store(cacheKey, next);
        unsaved.delete(cacheKey);
      } catch {
        // Avoid a repaint loop if the store is full. Reads still work in this window.
        unsaved.set(cacheKey, next);
      }
    }
    return unread;
  }

  function versionOf(message) {
    return {
      id: message.id, rev: revision(message.text),
      at: timestamp(message.createdAt), acceptedAt: null,
    };
  }

  function complete(message) {
    return !!(message?.id && (!message.role || message.role === "assistant")
      && !message.streaming && !message.textOmitted && !message.workflowScript && !message.idleCompaction
      && !message.notification && message.text?.trim());
  }

  function latest(threadId) {
    return threadId && api.messages(threadId).findLast(complete);
  }

  function reply(task, version = task.versions.at(-1), messages) {
    if (!version) return null;
    const message = (messages ? messages.get(version.id) : api.messages(task.threadId).find(m => m.id === version.id))
      ?? api.taskReplies?.find(task, version);
    if (!complete(message) || (message.threadId && message.threadId !== task.threadId) ||
        revision(message.text) !== version.rev) return null;
    return message;
  }

  function alreadyLinked(ctx, message) {
    if (!complete(message)) return null;
    const rev = revision(message.text);
    const linked = t => t.threadId === ctx.thread?.id &&
      t.versions.some((v) => v.id === message.id && v.rev === rev);
    return tasks(ctx).find(linked) || api.taskHistory?.archivedLink?.(ctx, linked);
  }

  function eligible(task, message) {
    const previous = task.versions.at(-1);
    return complete(message) && !message.delegatedCompletion &&
      (!message.threadId || message.threadId === task.threadId) &&
      (!previous || timestamp(message.createdAt) >= previous.at);
  }

  function choices(ctx, task) {
    if (task.threadId !== ctx.thread?.id) return [];
    const linked = new Set(tasks(ctx).filter(item => item.threadId === task.threadId)
      .flatMap(item => item.versions.map(version => version.id)));
    for (const version of task.versions) linked.add(version.id);
    const excluded = api.taskActivity?.excludedReplies?.(ctx);
    return api.messages(task.threadId).filter(m => eligible(task, m) && !linked.has(m.id) && !excluded?.has(m.id)).reverse();
  }

  // Only a verified, unlinked reply can become a first delivery. Existing
  // receipts stay on the card even if the original chat is no longer available.
  function acceptTarget(task, family = api.taskActivity?.read(task)) {
    const message = family?.turn?.status === "completed" && family.turn.reply;
    if (task.state !== "done" && !task.manualLink && eligible(task, message)) return message;
  }

  function confirmation(task) {
    const family = api.taskActivity?.read(task);
    const chat = !family?.turn && !family?.main && task.state === "active" && !task.versions.length
      ? api.current().threads?.find(t => t.id === task.threadId) : undefined;
    const mode = taskAcceptance(task, family, chat);
    if (!mode) return;
    const version = task.versions.at(-1);
    const target = acceptTarget(task, family);
    // Loading a saved excerpt cannot invalidate the user's choice. A different
    // card revision, turn or unlinked answer must be confirmed again.
    return JSON.stringify([task.id, task.updatedAt, version?.id, version?.rev,
      mode, family?.turn?.id ?? family?.main?.id ?? task.runId, target?.id, target?.runId, target && revision(target.text)]);
  }

  // Check the version that was actually displayed, including when another
  // desktop window has attached a new reply while this panel was open.
  function change(ctx, snapshot, action, message = null) {
    const items = tasks(ctx);
    const previous = action === "create" ? null : { ...snapshot };
    let task = items.find((t) => t.id === snapshot.id);
    if (!task && rules.archived(snapshot)) {
      const saved = api.taskHistory?.archivedTask(ctx, snapshot.id);
      if (saved) task = { ...saved, versions: saved.versions.map(v => ({ ...v })) };
    }
    if (task?.state === "done" || snapshot.state === "done")
      throw new Error(t("This task is closed. Start a new task for additional work.", "任务已结案，后续工作请新建任务。"));
    if (action === "create") {
      if (!ctx.thread?.id) throw new Error(t("Open an agent chat first.", "请先打开智能体的对话。"));
      const title = snapshot.title?.trim().slice(0, 100);
      if (!title) throw new Error(t("Enter a task name.", "请输入任务名称。"));
      task = {
        id: crypto.getRandomValues(new Uint32Array(4)).join("-"), threadId: ctx.thread.id, threadTitle: ctx.thread.title || "",
        title, state: snapshot.state === "ask" ? "ask" : "active", versions: [],
      };
    } else if (!task || task.versions.length !== snapshot.versions.length ||
        task.state !== snapshot.state || task.updatedAt !== snapshot.updatedAt) {
      throw new Error(t("This task has changed. Refresh the list to continue.", "这项任务已更改。请刷新列表后继续。"));
    }
    const latestVersion = task.versions.at(-1);
    if (action === "accept") {
      api.taskActivity?.refreshTask?.(api.current(), task, items);
      if (!message || message !== confirmation(task)) {
        throw new Error(t("Confirm the latest task state before closing.", "请重新确认任务的最新状态后再结案。"));
      }
      // A discussion after a delivery must not become another version on
      // closure. Without a delivery, the user can save the first reply here.
      message = latestVersion ? null : acceptTarget(task);
      if (message && items.some(t => t.threadId === task.threadId && t.versions.some(v => v.id === message.id)))
        throw new Error(t("This reply is already tracked.", "这条回复已在跟踪中。"));
    }
    if (action === "link" || (action === "create" && message)) {
      if (task.threadId !== ctx.thread?.id || !complete(message)) {
        throw new Error(t("Select a completed reply from the original chat.", "请选择原对话中已完成的回复。"));
      }
      if (alreadyLinked(ctx, message)) throw new Error(t("This reply is already tracked.", "这条回复已在跟踪中。"));
      const version = versionOf(message);
      if (version.at && latestVersion?.at && version.at < latestVersion.at) {
        throw new Error(t("Choose a newer reply to update this task.", "请选择更新的回复来更新任务。"));
      }
      // Repairing a missing delivery link does not answer its question.
      if (action === "link" && !(task.manualLink && task.state === "ask")) {
        task.state = "active";
        delete task.note;
      }
      task.versions.push(version);
      delete task.deferredRun;
      delete task.manualLink;
    } else if (action === "accept") {
      if (message) task.versions.push(versionOf(message));
      delete task.deferredRun;
      delete task.manualLink;
      task.state = "done";
    } else if (action === "active" && task.state === "ask") {
      task.state = "active";
    } else if (action !== "remove" && action !== "create") {
      throw new Error(t("This action is unavailable.", "此操作暂不可用。"));
    }
    if (action !== "remove") task.updatedAt = Math.max(Date.now(), (task.updatedAt || 0) + 1);
    if (message) rules.recordRun(task, previous, message.runId, true);
    if (action === "accept") {
      task.closedAt = task.updatedAt;
      if (task.versions.length) task.versions.at(-1).acceptedAt = task.closedAt;
    }
    if (message || action === "accept") api.taskActivity?.capture?.(task);
    const others = items.filter((item) => item.id !== task.id);
    api.store(key(ctx, "tasks-v1"), action === "remove" ? others : [task, ...others]);
    try { api.taskChanged?.(ctx, previous, action === "remove" ? null : task); }
    catch (e) {
      // A quota error must not turn a stop into a permanent local deletion.
      if (action === "remove") api.store(key(ctx, "tasks-v1"), items);
      throw e;
    }
    return task;
  }

  function count() {
    const ctx = api.current();
    return ctx ? listRows(tasks(ctx), api.homeActivity?.inbox(ctx)).filter(row => row.stage === "ask").length : 0;
  }

  return { tasks, bucket, phase, listRows, acceptTarget, confirmation, latest, complete, alreadyLinked, eligible, choices, reply, change, count, memoryIndex, taskUpdates, rules, timestamp };
}

const paths = {
  close: "M6 6l12 12M6 18 18 6",
  plus: "M12 5v14M5 12h14",
  right: "m9 5 7 7-7 7",
  diagonal: "M6 18 18 6M7 6h11v11",
  left: "m15 5-7 7 7 7",
  check: "m4 12 5 5L20 6",
  down: "m5 9 7 7 7-7",
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 16v-4m0-4h.01",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 7v5l3 2",
  history: "M3 12a9 9 0 1 0 2.5-6.2L3 8m0-5v5h5M12 7v5l3 2",
  todo: "M21 12a9 9 0 1 1-5-8M9 11l3 3 9-10",
  message: "M3 4h18v13H8l-5 4zM8 9h8m-8 4h5",
  at: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8",
  pencil: "M15 5l4 4M4 20l4-1L21 6a1 1 0 0 0 0-2l-2-2a1 1 0 0 0-2 0L5 15 4 20z",
  doc: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6m-6 4h5",
  folder: "M3 5h7l2 2h9v12H3z",
  book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M16 16l5 5",
  swap: "M3 7h17l-4-4M21 17H4l4 4",
  refresh: "M21 11a9 9 0 0 0-16-5L3 8m0-5v5h5m-5 5a9 9 0 0 0 16 5l2-2m0 5v-5h-5",
  branch: "M3 3h6v6H3zM15 3h6v6h-6zM15 15h6v6h-6zM9 6h6M6 9v5q0 4 4 4h5",
  bot: "M7 7h10q4 0 4 4v5q0 4-4 4H7q-4 0-4-4v-5q0-4 4-4M12 7V3H9M8 12v3M16 12v3",
  alert: "M10 5 2 18a2 2 0 0 0 2 3h16a2 2 0 0 0 2-3L14 5a2 2 0 0 0-4 0M12 10v4m0 3v.1",
  running: "M21 12a9 9 0 1 1-9-9M16 4h.1M19 6h.1M20 9h.1",
  bookmark: "M6 3h12v18l-6-4-6 4z",
};

function node(tag, className, ...children) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children.filter((child) => child != null && child !== false));
  return el;
}
const div = (cls, ...children) => node("div", cls, ...children);
const span = (cls, ...children) => node("span", cls, ...children);

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name]);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.append(path);
  return svg;
}

// Render user and file content as text only. Network links, images and HTML
// from a memory or instruction file must not execute in the privileged client.
function inlineMarkdown(el, value) {
  for (const token of value.split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*)/)) {
    if (token.startsWith("\x60") && token.endsWith("\x60") && token.length > 2) el.append(node("code", "", token.slice(1, -1)));
    else if (token.startsWith("**") && token.endsWith("**") && token.length > 4) el.append(node("strong", "", token.slice(2, -2)));
    else el.append(token);
  }
  return el;
}

// Split only on structural pipes. Escaped pipes and inline code belong to the cell.
function tableCells(line) {
  const cells = [""];
  for (const token of line.trim().split(/(\\[\\|]|\x60[^\x60]*\x60|\|)/)) {
    if (token === "|") cells.push("");
    else cells[cells.length - 1] += token === "\\|" ? "|" : token;
  }
  if (cells.length === 1) return [];
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells.map(cell => cell.trim());
}

function markdownTable(lines, index) {
  const divider = lines[index + 1];
  if (!divider?.includes("|") || !/^[\s:|-]+$/.test(divider)) return;
  const headers = tableCells(lines[index]), rules = tableCells(divider);
  if (!headers.some(Boolean) || headers.length !== rules.length || !rules.every(rule => /^:?-+:?$/.test(rule))) return;
  const align = rules.map(rule => rule.endsWith(":") ? (rule.startsWith(":") ? "center" : "right") : "left");
  function row(values, tag) {
    const tr = node("tr");
    values.forEach((text, i) => {
      const cell = inlineMarkdown(node(tag), text);
      if (tag === "th") cell.scope = "col";
      cell.style.textAlign = align[i];
      tr.append(cell);
    });
    return tr;
  }
  const body = node("tbody");
  let next = index + 2;
  while (lines[next]?.includes("|") && !/^\s*\x60{3}/.test(lines[next])) {
    const values = tableCells(lines[next]);
    if (values.length !== headers.length) break;
    body.append(row(values, "td"));
    next++;
  }
  const table = node("table", "", node("thead", "", row(headers, "th")), body);
  return { element: div("mta-p-table", table), next };
}

function markdown(text) {
  const out = div("mta-p-markdown");
  // Very large pasted logs should stay selectable without one DOM node per line.
  if (text.length > 64000) {
    out.append(node("pre", "", text));
    return out;
  }
  let block = null;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*[\x60]{3}/.test(line)) {
      block = block ? null : node("pre");
      if (block) out.append(block);
    } else if (block) {
      block.append(line + "\n");
    } else if (line.trim()) {
      const table = line.includes("|") && markdownTable(lines, i);
      if (table) {
        out.append(table.element);
        i = table.next - 1;
        continue;
      }
      const [, leader, value] = /^(#{1,6}|[-*])\s+(.+)$/.exec(line) || ["", "", line];
      const p = leader.startsWith("#") ? node(leader === "#" ? "h2" : "h3") : node("p", leader ? "mta-p-bullet" : "");
      out.append(inlineMarkdown(p, value));
    }
  }
  return out;
}

function panelCopy(locale) {
  const zh = locale === "zh";
  const t = (en, cn) => zh ? cn : en;
  const labels = { memory: t("Memory", "记忆"), tasks: t("Tasks", "任务"), instructions: "AGENTS.md" };
  const status = {
    ask: t("Needs you", "需要你处理"),
    replied: t("Replied", "已回复"), active: t("Working", "工作中"), done: t("Accepted", "已验收"),
  };
  function relative(at, detected = false) {
    if (!at) return "";
    const minutes = Math.floor((Date.now() - at) / 60000);
    let value;
    if (minutes < 1) value = t("now", "刚刚");
    else if (minutes < 60) value = minutes + t("m ago", " 分钟前");
    else if (minutes < 1440) value = Math.floor(minutes / 60) + t("h ago", " 小时前");
    else if (minutes < 1440 * 14) value = Math.floor(minutes / 1440) + t("d ago", " 天前");
    else value = new Date(at).toLocaleDateString(t("en", "zh-CN"), { month: "short", day: "numeric", year: "numeric" });
    if (!detected) return value;
    return t("Detected " + value, value + "发现");
  }
  return { t, labels, status, relative };
}

const visibleRounds = 3;

// Treat excerpts as plain text. Bound the input before processing Markdown,
// and don't turn transport metadata, system prompts or paths into headings.
function historyExcerpt(value, limit = 120) {
  if (typeof value !== "string") return "";
  const lines = value.slice(0, 1500).split(/<t3_context\b|<environment_context>|<oai-mem-citation>/i, 1)[0]
    .replace(/^This thread['’]s goal is already set\..*?Start working on it now:\s*/i, "")
    .replace(/^\/goal\s+/i, "").split(/\r?\n/);
  for (const raw of lines) {
    if (/^\s*(?:\x60\x60\x60|~~~|<\w+[\s>]|# AGENTS\.md)/i.test(raw)) break;
    const line = raw.replace(/^\s*(?:[#>*-]+|\d+[.)])\s+/, "")
      .replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/\[(?:Image|Thread|Attached image|Task · v\d+)[^\]]*\]/gi, "")
      .replace(/\*\*|__|\x60/g, "").replace(/\s+/g, " ").trim();
    if (!line || /^[-*|: ]+$/.test(line) || /^(?:https?:\/\/|[A-Z]:[\\/])/i.test(line)) continue;
    if (/(?:password|access[_ -]?token|api[_ -]?key|密碼|密码)\s*[:=]|(?:sk-|ghp_)\w{12}/i.test(line)) return "";
    return line.length <= limit ? line : line.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
  }
  return "";
}

// Keep the raw runs for receipts, assignment snapshots and reply lookups.
// Group only the display rows, before applying the 3/10 history limits.
function workRounds(runs, turn) {
  const groups = new Map();
  for (const run of runs) {
    // A completed implicit chat follow-up is already shown as Latest reply.
    // Keep it in history only if there was an assignment or an explicit link.
    if (!run.version && !run.rows.length && turn?.followup &&
        turn.status === "completed" && run.id === turn.id) continue;
    const key = run.version || 0;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  return [...groups.values()].map(group => {
    const last = group.at(-1);
    if (group.length === 1) return last;
    return { ...last, earlierRuns: group.slice(0, -1), active: group.some(run => run.active),
      rows: group.flatMap(run => run.rows) };
  });
}

// This view has no save, accept or unread actions. Resolve snippets only
// while it is open and only from the current chat.
function trackingPreview(rows, messages, tasks, t, relative) {
  const box = div("mta-p-trial");
  const note = value => node("p", "mta-p-note", value);
  if (!rows?.length) return note(rows ?
    t("No finished turns in this chat yet.", "当前对话还没有结束的轮次。") :
    t("Preview unavailable for this chat.", "当前对话暂时无法预览。"));
  const labels = {
    linked: t("Linked", "已关联"), tracked: t("Tracked", "已跟踪"),
    skip: t("No action", "不处理"), hold: t("Uncertain", "暂不判断"),
    create: t("Would start a task", "预计新建任务"), version: t("Would add a version", "预计添加版本"),
    work: t("Work only", "仅记录工作"),
  };
  const reasons = {
    explicit: t("The agent or user handled this turn.", "已有任务操作。"),
    noChanges: t("No project changes detected.", "未检测到项目变更。"),
    stopped: t("Work stopped before completion.", "执行未正常完成。"),
    workers: t("Subagent work is unresolved.", "子智能体的工作尚未完成。"),
    projects: t("More than one repository changed.", "涉及多个仓库。"),
    partial: t("Incomplete or changed records.", "记录不完整或已更改。"),
    unverified: t("The last command failed or its result is unavailable.", "最后一条命令失败或结果不可用。"),
    multiple: t("Multiple open tasks in this chat.", "当前对话有多个未完成任务。"),
    protected: t("No task available for automatic updates.", "没有适合自动更新的任务。"),
    older: t("A later version is already linked.", "已有更新的版本。"),
    unmatched: t("No clear match to the last delivery.", "无法确认与上次交付的关联。"),
    reply: t("No unique final reply from the main agent.", "无法确认主智能体的唯一最终回复。"),
    first: t("Project changes and a final reply.", "检测到项目变更和最终回复。"),
    assigned: t("This turn belongs to the task.", "本轮已关联任务。"),
    overlap: t("Files overlap with earlier work in this project.", "与该项目先前的工作有相同文件。"),
  };
  const titles = new Map(tasks.map(task => [task.id, task.title]));
  const prompts = new Map(messages.filter(m => m.role === "user").map(m => [m.id, m.text]));
  box.append(note(t("This preview uses recent turns in this chat. Your tasks stay unchanged.",
    "预览根据当前对话的近期轮次生成，不会更改任务。")));
  for (const row of rows) {
    const label = row.kind === "work" && row.task ? t("Would continue task", "预计继续任务") :
      labels[row.kind] + (row.version ? " · v" + row.version : "");
    const files = row.fileCount ? row.fileCount + t(row.fileCount === 1 ? " file" : " files", " 个文件") + " · " : "";
    const title = titles.get(row.task);
    const prompt = prompts.get(row.user)?.trim().slice(0, 140);
    const line = div("mta-p-trial-row",
      div("mta-p-row", node("b", "mta-p-grow", label), span("mta-p-count", files + relative(row.at))),
      prompt && span("mta-p-summary", prompt),
      title && span("mta-p-clip", title),
      reasons[row.reason] && note(reasons[row.reason]));
    line.setAttribute("data-result", row.kind);
    box.append(line);
  }
  return box;
}

const providers = { codex: "Codex", claude: "Claude" };
const recentMemoryLimit = 5;

function createPanels(api) {
  const { historyLimit } = api.taskRules || require("./journal.cjs");
  const model = createPanelModel(api);
  // A dock remount within one chat can restore a form. Crossing a chat
  // boundary uses only the Agent's reading position (see snapshot).
  const pages = new Map();
  let mounted, session, feed, memoryChoice;
  let taskUnread = new Set();
  const activity = api.taskActivity;
  const trial = api.taskTrial;

  function observeTasks(ctx) {
    const items = ctx ? model.tasks(ctx) : [];
    const visible = mounted?.kind === "tasks" && mounted.identity === scope(ctx) ? mounted.visible : null;
    activity?.sync(ctx, items, visible, model.reply);
    taskUnread = ctx ? model.taskUpdates(ctx, items) : new Set();
    trial?.observe(ctx, items);
  }
  const dimensions = (ctx) => [
    ctx?.environmentId, ctx?.agent?.id, ctx?.agent?.path, ctx?.agent?.folders?.map((f) => f.path),
    ctx?.thread?.provider, ctx?.thread?.instanceId, ctx?.memoryAccount,
  ];
  const scope = (ctx) => JSON.stringify([...dimensions(ctx), ctx?.thread?.id]);
  const memoryScope = (ctx) => providers[ctx?.thread?.provider] ? JSON.stringify(dimensions(ctx)) : undefined;

  // One temporary choice per active chat. Drop it if either account changes.
  function memoryContext(ctx) {
    if (!memoryChoice || memoryChoice.chat !== scope(ctx)) return ctx;
    const other = api.alternateMemory(ctx);
    return other && memoryScope(other) === memoryChoice.id ? other : ctx;
  }

  function suspend() {
    if (!mounted) return;
    const view = mounted;
    mounted = null;
    pages.set(view.kind, view.snapshot());
    view.release?.();
    clearInterval(view.timer);
    window.removeEventListener("focus", view.refresh);
    document.removeEventListener("visibilitychange", view.refresh);
    view.root.remove();
  }

  function destroy(keepObserver = false) {
    suspend();
    pages.clear();
    session = memoryChoice = null;
    if (!keepObserver) observe(null);
  }

  // Only the active agent/account polls. Its pages, collapsed dock and
  // conversations share one in-flight read and a single in-memory result.
  function notifyReadChange() {
    if (!feed) return;
    // Reading the last addition can change the pin even while updates remain.
    const unread = feed.index?.hasUnread(null, false) ? "new" :
      feed.index?.hasUnread(null, true) ? "updated" : false;
    if (feed.unread !== unread) {
      feed.unread = unread;
      api.changed();
    }
  }

  function syncReceipts(key) {
    if (!feed?.index || feed.index.cacheKey !== key) return;
    feed.index.syncRead();
    notifyReadChange();
    mounted?.receive?.(feed);
  }

  // Coalesce writes and settled turns without subscribing to background
  // transcripts. A write during a scan still gets one trailing refresh.
  function invalidate(current, keys = []) {
    if (feed !== current) return;
    current.dirty = true;
    for (const key of keys) current.changed.add(key);
    if (current.loading || current.timer || document.visibilityState === "hidden") return;
    current.timer = setTimeout(() => {
      current.timer = null;
      if (current === feed && current.dirty) scan();
    }, Math.max(500, (current.at || 0) + 1800 - Date.now()));
  }

  function watch(ctx, target) {
    const current = feed;
    if (!current) return;
    const matches = r => r.instanceId === target.thread.instanceId && r.provider === target.thread.provider;
    const ended = new Set((ctx.threads || [ctx.thread]).filter(r => matches(r) && r.latestRun?.runId &&
      ["completed", "failed", "interrupted", "cancelled"].includes(r.latestRun.status)).map(r => r.latestRun.runId));
    if (current.ended && [...ended].some(id => !current.ended.has(id))) invalidate(current);
    current.ended = ended;
    const id = matches(ctx.thread) && ctx.thread.latestRun?.status === "running" && ctx.thread.latestRun.runId;
    if (current.run === id) return;
    current.unwatch?.();
    current.run = id;
    current.unwatch = id ? api.watchMemoryWrites?.(ctx.thread, keys => invalidate(current, keys)) : null;
  }

  async function scan(force = false) {
    const current = feed;
    if (!current || current.loading || document.visibilityState === "hidden") return;
    if (!force && !current.dirty && current.at && Date.now() - current.at < 2000) return;
    const target = memoryContext(api.current());
    const valid = () => current === feed && current.id === memoryScope(memoryContext(api.current()));
    if (current.id !== memoryScope(target)) return;
    const probe = !force && current.dirty && current.notes && Date.now() - current.fullAt < 20000
      ? { previous: current.notes, changed: current.changed } : undefined;
    current.dirty = false;
    current.changed = new Set();
    current.loading = true;
    if (force) mounted?.receive?.(current);
    try {
      const sources = await api.memories(current.controller.signal, target, probe);
      if (!valid()) return;
      if (!probe) current.fullAt = Date.now();
      if (sources !== probe?.previous) current.index = model.memoryIndex(target, sources);
      if (target.thread.provider === "claude") current.notes = sources;
      current.error = "";
    } catch (e) {
      if (valid()) current.error = e?.message || true;
    } finally {
      current.loading = false;
      if (valid()) {
        current.at = Date.now();
        if (current.dirty) invalidate(current);
        notifyReadChange();
        mounted?.receive?.(current);
      }
    }
  }

  function observe(ctx) {
    observeTasks(ctx);
    const target = memoryContext(ctx);
    if (target === ctx) memoryChoice = null;
    const id = memoryScope(target);
    if (feed?.id === id) {
      watch(ctx, target);
      return feed?.unread ?? false;
    }
    feed?.stop();
    feed = null;
    if (!id) return false;
    const controller = new AbortController();
    const poll = () => scan();
    const stored = (event) => {
      const key = feed?.index?.cacheKey;
      if (key && event.key?.endsWith(key)) syncReceipts(key);
    };
    const timer = setInterval(() => {
      if (Date.now() - feed.fullAt >= 60000 || (mounted?.kind === "memory" && document.hasFocus?.() !== false)) poll();
    }, 15000);
    window.addEventListener("focus", poll);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("storage", stored);
    feed = {
      id, controller, unread: false, changed: new Set(), fullAt: 0,
      stop() {
        this.unwatch?.();
        clearTimeout(this.timer);
        controller.abort();
        clearInterval(timer);
        window.removeEventListener("focus", poll);
        document.removeEventListener("visibilitychange", poll);
        window.removeEventListener("storage", stored);
      },
    };
    watch(ctx, target);
    poll();
    return false;
  }

  /** @param {{group?: string, modified?: boolean}} [options] */
  async function memoryMenu(event, trigger, options = {}) {
    const { group, modified } = options;
    if (event.type === "keydown" && event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    event.stopPropagation();
    const ctx = api.current(), source = feed;
    const target = memoryContext(ctx);
    if (!source || source.id !== memoryScope(target)) return;
    const { t } = panelCopy(api.locale?.());
    const index = source.index;
    const available = index?.hasUnread(group, modified);
    const provider = providers[target.thread.provider];
    const all = target === ctx ? t("Mark all as read", "全部标为已读") :
      t("Mark all " + provider + " memories as read", "将 " + provider + " 记忆全部标为已读");
    const label = !group || modified == null ? all :
      modified ? t("Mark updates as read", "将更新标为已读") : t("Mark additions as read", "将新增标为已读");
    try {
      await api.popup(event, trigger, ctx.agent, [{
        id: "read", label, disabled: !available,
        run() {
          if (!available || source !== feed || source.id !== memoryScope(memoryContext(api.current()))) return;
          const undo = index.markAllRead(group, modified);
          if (!undo) return;
          syncReceipts(index.cacheKey);
          api.undoNotice(t("Memories marked as read", "记忆已标为已读"), () => {
            undo();
            syncReceipts(index.cacheKey);
          });
        },
      }]);
    } catch (e) {
      api.toast(e?.message || t("Could not mark memories as read.", "无法将记忆标为已读。"));
    }
  }

  function render(container, kind, reading = {}) {
    const ctx = api.current();
    const locale = api.locale?.() ?? "en";
    if (!["memory", "tasks", "instructions"].includes(kind) || !ctx?.agent) return destroy();
    const identity = scope(ctx);
    if (session !== identity) destroy(true);
    const target = kind === "memory" ? memoryContext(ctx) : null;
    const memoryId = memoryScope(target);
    const browsing = !!target && target !== ctx;
    const canSwitch = browsing || (!!target && !!api.alternateMemory?.(ctx));
    if (mounted?.root.parentNode === container && mounted.kind === kind && mounted.identity === identity &&
        mounted.memoryId === memoryId && mounted.canSwitch === canSwitch) return mounted.sync(locale, ctx);
    suspend();
    observe(ctx);
    session = identity;
    const saved = pages.get(kind) ?? reading[kind];
    const page = saved && saved.memoryId === memoryId ? saved : {};
    pages.delete(kind);
    delete reading[kind];
    let { t, labels, status, relative } = panelCopy(locale);
    const root = node("section", "mta-panel");
    const head = node("header", "mta-p-row mta-p-head");
    const help = div("mta-p-help");
    const content = div("mta-p-content");
    const footer = node("footer", "mta-p-row");
    root.append(head, help, content, footer);
    container.append(root);

    let loading = false, busy = false, error = /** @type {string | true} */ (""), instructions = null;
    let { info = false, selected = null, category = "inbox", tracking = null,
      folds = new Map(), delivery = null, trialTop = null,
      group = null, search = "", find = false, modified = false, unreadOnly = false, zeros = false,
      archivePage = 0, scroll = 0 } = page;
    let history, historyVersion, loadingHistory, historyError, dismissTrack, openingTrack, waitingForReply;
    let memory = kind === "memory" ? feed?.index : null;
    const provider = providers[target?.thread?.provider];
    // The host may already be hidden during React cleanup. A loading
    // placeholder may also be shorter than the last reading position.
    let lastTop = page.top ?? 0, pendingTop = page.top || null;
    content.addEventListener("scroll", () => { lastTop = content.scrollTop; }, { passive: true });
    function snapshot() {
      const top = pendingTop ?? (content.getClientRects?.().length === 0 ? lastTop : content.scrollTop);
      // Keep identifiers and plain navigation state only. Rebuild controls,
      // references and confirmations against the destination chat's live data.
      if (kind === "tasks") {
        reading.tasks = { category, selected: tracking?.versionTask?.id ?? selected, folds, delivery,
          search, archivePage, scroll, top: trialTop ?? tracking?.top ?? top };
      } else if (kind === "memory" && memoryId && !browsing) {
        reading.memory = { memoryId, selected, group, search, find, modified, unreadOnly, zeros, scroll, top };
      }
      return { memoryId, info, selected, category, tracking, group, search, find, modified, folds, delivery, trialTop,
        unreadOnly, zeros, archivePage, scroll, top };
    }
    let observer, replyObserver, landing, afterMeasure, keepVisible, tabIndicator;
    // A delayed history load can move the requested row. Yield immediately
    // if the reader starts scrolling, typing, or interacting with another row.
    const cancelLanding = () => { landing = null; afterMeasure = null; keepVisible = null; pendingTop = null; };
    for (const event of ["wheel", "pointerdown", "keydown", "touchstart"])
      content.addEventListener(event, cancelLanding, { passive: true });
    const replyMeasures = new WeakMap();
    const regions = new Map(), openRows = new Map(), moving = new Map();
    const view = { kind, root, identity, memoryId, canSwitch, locale, sync, refresh, track, openWork, snapshot, visible: new Set(),
      release: kind === "tasks" ? () => {
        dismissTrack?.();
        stopMotion();
        observer?.disconnect();
        replyObserver?.disconnect();
        api.taskReplies?.release();
        api.taskHistory?.release(ctx);
        api.changed();
      } : null,
      receive: kind === "memory" ? receive : null };
    mounted = view;
    if (kind === "tasks") root.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || confirming ||
          busy || !selected || delivery || !current() || !content.querySelectorAll(".mth-work").length) return;
      event.preventDefault();
      event.stopPropagation();
      setSelected(null);
    });
    const current = () => {
      if (mounted !== view) return false;
      const live = api.current();
      return identity === scope(live) && (kind !== "memory" || memoryId === memoryScope(memoryContext(live)));
    };

    const external = (message) => api.translate?.(message) ?? message;

    // Translate in place without restarting the source reader or replacing
    // the selected task, unsaved task title, version target or search query.
    const foreground = () => !document.hidden && document.visibilityState !== "hidden" && document.hasFocus?.() !== false;
    function taskSnapshot() {
      const reply = category === "done" && !selected && !tracking ? null : model.latest(ctx.thread.id);
      return JSON.stringify([api.homeActivity?.version(ctx), reply?.id, reply?.text?.length, api.taskHistory?.version(ctx),
        foreground(), [...taskUnread], trialTop != null && trial?.rows,
        model.tasks(ctx).map(task => [task.id, task.updatedAt, task.runId, model.bucket(task), model.phase(task)])]);
    }
    let lastTasks = kind === "tasks" ? taskSnapshot() : null;
    let lastActivity = activity?.version, lastReplies = api.taskReplies?.version, refreshAfterFold = false;
    function sync(language, updated) {
      const translated = view.locale !== language;
      const changedTitle = ctx.thread.title !== updated.thread.title ||
        ctx.agent.name !== updated.agent.name || ctx.agent.avatar !== updated.agent.avatar ||
        (kind === "tasks" && (ctx.threads?.length !== updated.threads?.length ||
          updated.threads?.some((row, i) => row.id !== ctx.threads[i].id || row.title !== ctx.threads[i].title)));
      const state = kind === "tasks" ? taskSnapshot() : null;
      if (!translated && state === lastTasks && !changedTitle) {
        if (kind !== "tasks" || (lastActivity === activity?.version && lastReplies === api.taskReplies?.version)) return;
        // Repainting would cancel a reader's disclosure mid-animation. Queue
        // history/progress updates together, but apply task changes immediately.
        if (moving.size) {
          refreshAfterFold = true;
          return;
        }
      }
      // The first lookup may refresh the task store while the anchor is in use.
      if (!translated && (tracking || openingTrack || dismissTrack)) return;
      refreshAfterFold = false;
      lastActivity = activity?.version;
      lastReplies = api.taskReplies?.version;
      lastTasks = state;
      Object.assign(ctx, updated);
      const fields = [...content.querySelectorAll("input,.mta-p-select")];
      const focused = document.activeElement;
      const branch = content.contains(focused) && focused?.getAttribute?.("data-mta-branch");
      const parent = branch && focused.closest?.(".mth-section")?.querySelector(".mta-p-section")?.getAttribute("data-mta-branch");
      const headerIndex = head.contains(focused) ? [...head.children].indexOf(focused) : -1;
      // A short loading placeholder has the wrong anchor for the saved page.
      const edge = pendingTop == null && content.scrollTop && content.getBoundingClientRect?.();
      const anchor = edge && [...content.querySelectorAll("[data-mta-branch]")].find(el => {
        const rect = el.getBoundingClientRect();
        return rect.bottom > edge.top && rect.top < edge.bottom;
      });
      const anchorTop = anchor && anchor.getBoundingClientRect().top;
      const tab = focused?.classList?.contains("mta-p-tab") && content.contains(focused);
      const index = fields.indexOf(focused);
      const field = /** @type {HTMLInputElement} */ (focused);
      const start = field?.selectionStart, end = field?.selectionEnd;
      view.locale = language;
      ({ t, labels, status, relative } = panelCopy(language));
      paint();
      const replacement = branch ? branchButton(branch) : tab ? content.querySelector('.mta-p-tab[aria-pressed="true"]') :
        headerIndex >= 0 ? head.children[headerIndex] : content.querySelectorAll("input,.mta-p-select")[index];
      if (anchor && !landing && pendingTop == null) {
        const kept = branchButton(anchor.getAttribute("data-mta-branch"));
        if (kept) {
          // A rebuilt "Show more" button is hidden and has a zero rect until
          // the 12-line preview has been measured. Keep the reader's anchor
          // after clipping, including when a different reply finishes loading.
          const restore = () => {
            if (!kept.hidden) content.scrollTop += kept.getBoundingClientRect().top - anchorTop;
          };
          if (replyObserver && content.querySelectorAll(".mta-p-reply-preview").length) afterMeasure = restore;
          else restore();
        }
      }
      const restoreFocus = replacement && !replacement.disabled ? replacement : parent && branchButton(parent);
      restoreFocus?.focus?.({ preventScroll: true });
      if (replacement && start != null) replacement.setSelectionRange(start, end);
    }

    function report(e) {
      if (current()) api.toast(e?.message || t("Unable to complete the action.", "无法完成此操作。"));
    }

    function button(title, onClick, cls, ...children) {
      const btn = node("button", cls, ...children);
      btn.type = "button";
      btn.title = title;
      btn.setAttribute("aria-label", title);
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        if (!current() || busy) return;
        try { onClick(event, btn); } catch (e) { report(e); }
      });
      return btn;
    }
    const tool = (title, glyph, action, cls = "") => button(title, action, "mta-p-tool " + cls, icon(glyph));
    const link = (title, action, glyph) => button(title, action, "mta-p-link", glyph && icon(glyph), title);
    const action = (title, glyph, primary, fn) => button(title, fn, primary ? "mta-p-btn mta-p-primary" : "mta-p-btn", icon(glyph), title);
    const name = (text) => span("mta-p-grow mta-p-clip", text);
    const note = (text) => node("p", "mta-p-note", text);
    const hint = (text) => div("mta-p-row mta-p-hint", icon("info"), note(text));
    const empty = (text) => div("mta-p-empty", icon(kind === "tasks" ? "bookmark" : kind === "memory" ? "book" : "doc"), text);
    const ref = (text, target = ctx.thread?.id) => leave(() => api.reference(text, target));
    const thread = (id) => ctx.threads?.find((t) => t.id === id);
    const hasChat = (task) => !ctx.threads || !!thread(task.threadId);
    const chatTitle = (task) => thread(task.threadId)?.title || task.threadTitle || t("Original chat", "原对话");

    async function leave(operation, reason = "chat") {
      busy = true;
      root.setAttribute("aria-busy", "true");
      try {
        await operation();
        if (current()) api.close(reason);
      } catch (e) {
        report(e);
      } finally {
        busy = false;
        root.removeAttribute("aria-busy");
      }
    }

    let confirming;
    function setSelected(value, confirm, destination) {
      const prior = selected;
      landing = destination;
      confirming = confirm;
      trialTop = null;
      if (!selected && !tracking) scroll = content.scrollTop;
      tracking = null;
      selected = value;
      info = false;
      paint(value ? 0 : scroll);
      if (kind === "tasks" && !destination && (value || prior)) {
        const back = head.children[0];
        const row = !value && branchButton(JSON.stringify(["card", prior]));
        (row || (value ? back : content.querySelector?.('.mta-p-tab[aria-pressed="true"]')))?.focus({ preventScroll: true });
      }
    }

    function openWork({ tab, id }) {
      if (!current() || kind !== "tasks" || tracking || busy || dismissTrack || openingTrack) return;
      const home = api.homeActivity?.inbox(ctx);
      if (!home) return;
      const rows = model.listRows(model.tasks(ctx), home);
      const match = item => !id || item.id === id;
      const choices = rows.filter(row => row.work && (tab === "rules" ? row.work.rules : row.work.jobs).some(match));
      const row = (id && choices[0]) || choices.find(r => r.stage === "ask") ||
        choices.sort((a, b) => b.work.at - a.work.at)[0];
      const prior = category;
      category = row?.category || "inbox";
      delivery = null;
      const section = tab === "rules" ? "rule" : "job";
      const target = id && row?.work[section + "s"].find(match);
      const key = target && homeKey(target, section);
      if (key) folds.set(key, true);
      setSelected(row?.id || null, null, key && { key, focus: true });
      if (category !== prior) scroll = 0;
    }

    function switchMemory(event, btn) {
      const live = api.current();
      const next = browsing ? live : api.alternateMemory?.(live);
      if (!next) return;
      const restore = document.activeElement === btn;
      const id = memoryScope(next);
      memoryChoice = browsing ? null : { chat: identity, id };
      // Reuse navigation, never a selection, scroll offset or action from the
      // previous account. Remount to invalidate its controls and pending reads.
      suspend();
      pages.set("memory", { memoryId: id, info, group, find, search, modified, zeros });
      render(container, "memory", reading);
      if (restore) container.querySelectorAll(".mta-p-provider")[0]?.focus({ preventScroll: true });
      api.changed();
    }

    function header() {
      root.lang = view.locale === "zh" ? "zh-CN" : "en";
      root.setAttribute("aria-label", labels[kind]);
      const source = !selected && group && (memory?.groups.find((g) => g.path === group) ??
        (group === ctx.agent.path ? { ...ctx.agent, home: true } : ctx.agent.folders?.find(f => f.path === group)));
      const restoreProvider = head.contains(document.activeElement) && document.activeElement?.classList?.contains("mta-p-provider");
      const caption = tracking?.versionTask ? (tracking.reply ? t("Add version", "添加版本") : t("Choose a reply", "选择回复")) :
        tracking ? t("Track task", "跟踪任务") : selected ? (kind === "tasks" ? t("Task details", "任务详情") : t("Memory details", "记忆详情")) : labels[kind];
      head.replaceChildren();
      const previewTitle = t("Tracking preview", "任务跟踪预览");
      if (trialTop != null) {
        help.hidden = true;
        head.append(tool(t("Back to list", "返回列表"), "left", () => {
          const top = trialTop;
          trialTop = null;
          paint(top);
        }), node("b", "mta-p-grow mta-p-clip", previewTitle));
        return;
      }
      if (delivery) head.append(tool(t("Back to task", "返回任务"), "left", backToTask));
      else if (tracking?.versionTask) head.append(tool(t("Back to task", "返回任务"), "left", cancelVersion));
      else if (selected || tracking) head.append(tool(t("Back to list", "返回列表"), "left", () => setSelected(null)));
      else if (category === "archive") head.append(tool(t("Back to accepted tasks", "返回已验收任务"), "left", () => {
        category = "done";
        history = null;
        search = "";
        archivePage = 0;
        api.taskHistory?.release(ctx);
        paint(0);
      }));
      else if (group || unreadOnly) head.append(tool(t("Back to recent memories", "返回最近的记忆"), "left", () => openGroup(null)));
      if (source) head.append(badge(source));
      let heading = source?.name || caption;
      if (!tracking && !selected && category === "archive") heading = t("Archived tasks", "已归档任务");
      if (!selected && unreadOnly) heading = modified ? t("Unread updates", "未读更新") : t("Unread additions", "未读新增");
      const title = node("b", "mta-p-grow mta-p-clip", heading);
      title.title = source?.path || title.textContent;
      head.append(title);
      if (kind === "memory" && provider) {
        const other = providers[target.thread.provider === "claude" ? "codex" : "claude"];
        const label = canSwitch ? t("View " + other + " memories", "查看 " + other + " 记忆") :
          t("No default " + other + " account is available.", "没有可用的默认 " + other + " 账号。");
        const toggle = button(label, switchMemory, "mta-p-provider", provider, icon("swap"));
        toggle.setAttribute("aria-label", provider + " · " + label);
        toggle.disabled = !canSwitch;
        if (browsing) toggle.setAttribute("data-browsing", "");
        head.append(toggle);
        if (restoreProvider) toggle.focus({ preventScroll: true });
      }
      if (kind === "tasks") head.append(span("mta-p-agent mta-p-clip", ctx.agent.name));
      if (kind === "memory" && provider && !selected && !find && !group && !unreadOnly) {
        // Keep the switch in place while the other provider loads.
        const searchButton = tool(t("Search memories", "搜索记忆"), "search", () => {
          find = true;
          paint(0);
          content.querySelector("input").focus();
        });
        searchButton.disabled = !memory || !!error;
        head.append(searchButton);
      }
      if (kind === "tasks" && api.homeActivity && !tracking && category !== "archive") {
        const home = api.homeActivity.inbox(ctx);
        if (home.available) {
          const reload = tool(t("Refresh tasks", "刷新任务"), "refresh", () => api.homeActivity.refresh(ctx));
          reload.disabled = !!home.busy;
          head.append(reload);
        }
      }
      if (kind !== "tasks") {
        const reload = tool(t("Refresh ", "刷新") + labels[kind], "refresh", () => load(false));
        reload.disabled = loading || (kind === "memory" && !provider);
        head.append(reload);
      }
      const about = tool(t("About ", "关于") + labels[kind], "info", (event, btn) => {
        const restore = document.activeElement === btn;
        info = !info;
        transition(event, ["about"], header);
        if (restore) head.lastElementChild?.focus({ preventScroll: true });
      });
      about.setAttribute("aria-expanded", String(info));
      head.append(about);
      if (kind === "tasks") region("about", help);
      help.hidden = !info;
      if (info) {
        const details = {
          tasks: t(
            "Inbox shows requests before replies. Ask in Home to schedule work. Open a task to review its permissions, runs and reports. Only you can accept a delivery. T3 handles tool approvals separately.",
            "收件箱优先显示待确认事项，再显示回复。在 Home 对话中交代定时工作，打开任务可核对权限、执行记录和回报。只有你能验收交付。工具授权仍由 T3 处理。"),
          memory: t(
            "Click the provider name to browse its memories without changing the chat model. Each tab shows the five latest changes. Open an entry or use @ to mark it as read. Right-click a category or source to mark that type of change as read. Right-click Memory to mark everything as read. Find older entries under Sources or in search.",
            "点击服务商名称可切换查看不同服务商的记忆，不会更改对话模型。每个分类显示最近的五条变更。打开单条记忆或使用 @ 引用即可标为已读。右键点击分类或来源可将该类变更标为已读，右键点击记忆标签页可全部标为已读。可在来源中查看或搜索历史记忆。"),
          instructions: t(
            "The agent’s home folder contains these instructions. T3 provides linked folder paths separately. Each provider decides which files it loads and manages its own memory.",
            "这些指引保存在智能体的主文件夹中。T3 另行提供关联文件夹的路径。各模型服务商会自行决定加载哪些文件，并独立管理记忆。"),
        };
        help.replaceChildren(note(details[kind]));
        if (kind === "tasks" && api.homeActivity && !api.homeActivity.inbox(ctx).available)
          help.append(note(t("Connect to a local T3 desktop with Agent tools to run or schedule work.",
            "请连接到已安装智能体工具的本机 T3，才能派工或安排定时任务。")));
        if (trial && kind === "tasks" && !tracking && !selected && category !== "archive") {
          help.append(link(previewTitle, () => {
            trialTop = content.scrollTop;
            info = false;
            trial.observe(ctx, model.tasks(ctx));
            paint(0);
          }, "clock"));
        }
      }
    }

    function paint(top = pendingTop ?? content.scrollTop) {
      if (!current()) return;
      const home = memory?.groups.find((g) => g.home);
      if (home) home.name = ctx.agent.name;
      if (unreadOnly && !selected && memory && !error && !memory.hasUnread(null, modified)) {
        unreadOnly = false;
        top = 0;
      }
      stopMotion();
      regions.clear();
      openRows.clear();
      dismissTrack?.();
      header();
      footer.replaceChildren();
      waitingForReply = false;
      afterMeasure = null;
      replyObserver?.disconnect();
      content.replaceChildren();
      if (error) {
        const warning = div("mta-p-warning", error === true ? t("Could not read " + labels[kind] + ".", "无法读取" + labels[kind] + "。") : external(error));
        warning.setAttribute("role", "alert");
        content.append(warning);
        if (kind === "instructions") {
          footer.append(name(ctx.agent.name),
            action(t("Open in Files", "在文件面板中打开"), "doc", false, () => leave(() => api.edit(ctx.agent), "edit")));
        }
      } else if ((loading || (kind === "memory" && provider)) && !memory && instructions == null) {
        const wait = empty(t("Loading…", "正在加载…"));
        wait.setAttribute("role", "status");
        content.append(wait);
      } else if (kind === "instructions") {
        showInstructions();
      } else if (kind === "memory") {
        showMemory();
      } else {
        showTasks();
        if (!measured.size && view.visible.size) {
          view.visible.clear();
          api.changed();
        }
      }
      if (tabIndicator && !content.contains(tabIndicator)) tabIndicator = null;
      const restoring = pendingTop != null && top === pendingTop;
      function restoreTop() {
        content.scrollTop = top;
        lastTop = content.scrollTop;
        pendingTop = !error && !landing && lastTop + 1 < top &&
          (loadingHistory || (kind === "memory" && !memory) || waitingForReply) ? top : null;
      }
      restoreTop();
      if (landing) positionReply();
      // Clipping a long reply and revealing its toggle can move the browser's
      // scroll anchor. Reapply the saved position after that first measurement.
      else if (restoring && replyObserver) afterMeasure = restoreTop;
    }

    function receive(next, top) {
      if (!current() || next !== feed) return;
      const old = selected && memory?.rows.find((r) => r.id === selected);
      memory = next?.index;
      error = next?.error || "";
      loading = !!next?.loading;
      if (old && !memory?.rows.some((r) => r.id === selected && r.version === old.version)) {
        const replacement = memory?.rows.find((r) => r.group.path === old.group.path && r.version === old.version);
        if (replacement) selected = replacement.id;
        else if (old.pending) {
          selected = null;
          top = scroll;
        }
      }
      if (!selected && !error && memory && content.contains(document.activeElement) &&
          document.activeElement?.tagName === "INPUT") {
        header();
        const results = content.querySelector(".mta-p-results");
        results.replaceChildren();
        listMemory(results);
      } else paint(top);
    }

    async function load(quiet, top) {
      if (!current() || loading || kind === "tasks") return;
      if (kind === "memory") return scan(true);
      loading = true;
      if (!quiet) {
        error = "";
        paint();
      }
      try {
        const result = await api.read(ctx.agent);
        if (!current()) return;
        instructions = result;
        error = "";
      } catch (e) {
        error = e?.message || true;
      } finally {
        loading = false;
        if (current() && (!quiet || !root.contains(document.activeElement) || error)) paint(top);
        else if (current() && quiet) header();
      }
    }

    function refresh() {
      if (kind === "tasks") {
        if (current() && foreground() && !busy && !tracking && !dismissTrack && !selected && taskUnread.has(category)) paint();
        return;
      }
      if (document.visibilityState !== "hidden" && !busy) load(true);
    }

    function showInstructions() {
      const filepath = ctx.agent.path.replace(/[\\/]$/, "") + "/AGENTS.md";
      content.append(div("mta-p-doc", div("mta-p-row mta-p-path", icon("folder"), ctx.agent.path),
        instructions?.trim() ? markdown(instructions) : empty(instructions == null ? t("No AGENTS.md found in this folder.", "该文件夹中没有 AGENTS.md。") : t("This file is empty.", "文件内容为空。")),
        hint(t("These are shared instructions. Claude and Codex manage their own memories.", "这是智能体的通用指引。Claude 和 Codex 各自管理记忆。"))));
      if (instructions == null) return;
      const cite = action(t("Reference", "引用"), "at", false, () => ref(ctx.thread.worktreePath ? filepath : "@AGENTS.md"));
      cite.disabled = !ctx.thread?.id;
      footer.append(name(ctx.thread?.title || ctx.agent.name), cite,
        action(t("Edit", "编辑"), "pencil", true, () => leave(() => api.edit(ctx.agent), "edit")));
    }


    function badge(source) {
      const box = span("mta-p-badge");
      if (source.home && api.avatar) {
        box.innerHTML = api.avatar(Number(ctx.agent.avatar) || 0);
      } else if (!source.home && api.projectMark) {
        box.innerHTML = api.projectMark(source.name, source.path);
      } else {
        const words = source.name.split(/[^a-zA-Z0-9]+/).filter(Boolean);
        const letters = words.length > 1 ? words[0][0] + words[1][0] : source.name.slice(0, 2);
        box.textContent = letters.toUpperCase();
      }
      return box;
    }

    function mark(row) {
      try { memory.markRead(row); notifyReadChange(); } catch (e) { report(e); }
    }

    function referenceMemory(row) {
      // MCP references are resolved only by the chat's own provider and account.
      if (browsing) return;
      if (!memory.rows.some((r) => r.id === row.id && r.version === row.version && r.path === row.path)) {
        paint();
        return api.toast(t("This memory has changed. Check its current source before referencing it.", "这条记忆已变更。请先核对当前来源，再进行引用。"));
      }
      // Cite the selected record and its native source, never a memory collection.
      const title = row.title.replace(/\s+/g, " ").slice(0, 180);
      // @memory and @task look like file mentions to T3. Keep the reference
      // readable without silently attaching a file or the entire memory index.
      const source = row.group.home ? ctx.agent.name : row.group.name;
      return leave(async () => {
        const id = api.memoryReference && await api.memoryReference(ctx, row);
        if (!current() || api.current().memoryAccount !== ctx.memoryAccount)
          throw new Error(t("Chat or account changed. Reference the memory again.", "对话或账号已更改，请重新引用记忆。"));
        const detail = id ? "memory_lookup source=" + JSON.stringify(row.group.home ? "agent" : source) + " id=" + id : row.path;
        await api.reference("[" + t("Memory", "记忆") + " · " + source + "] “" + title + "” (" + detail + ")", ctx.thread.id);
        // A blocked composer or an edit during insertion must not clear a dot.
        const linked = current() && memory?.rows.find(r => r.id === row.id && r.version === row.version);
        if (linked) {
          mark(linked);
          if (!selected) paint();
        }
      });
    }

    function pendingBadge(row) {
      if (!row.pending) return null;
      const tag = span("mta-p-pending", t("Pending", "待整合"));
      tag.title = t("Saved locally. Waiting for Codex to consolidate this note.", "已保存在本地，等待 Codex 整合。");
      return tag;
    }

    function memoryDot(updated) {
      const dot = span("mta-p-dot");
      dot.setAttribute("data-change", updated ? "updated" : "new");
      dot.setAttribute("aria-hidden", "true");
      return dot;
    }

    function unreadLabel(updated) {
      return updated ? t("Unread update", "未读更新") : t("New memory", "未读新增");
    }

    function memoryRow(row) {
      const summary = inlineMarkdown(span("mta-p-summary"), row.title);
      const recent = !group && !find;
      const at = recent ? row.recentAt : row.at;
      const meta = span("mta-p-row mta-p-meta",
        row.unread && memoryDot(row.modified), span("mta-p-clip", row.group.home ? t("Agent", "智能体") : row.group.name),
        at > 0 && span("mta-p-clip", "· " + relative(at, row.detected || at !== row.at)),
        !recent && row.unread && row.modified && t("· Updated", "· 已更新"), pendingBadge(row));
      const open = button(row.title, () => {
        mark(row);
        setSelected(row.id);
      }, "mta-p-item mta-p-grow", summary, meta);
      if (row.unread) open.setAttribute("aria-description", unreadLabel(row.modified));
      if (row.pending) open.setAttribute("aria-label", row.title + t(", Pending", "，待整合"));
      return div("mta-p-row mta-p-record", open,
        !browsing && tool(t("Reference in " + (ctx.thread.title || "this chat"), "在“" + (ctx.thread.title || "当前对话") + "”中引用"), "at", () => referenceMemory(row)));
    }

    function openGroup(path) {
      group = path;
      search = "";
      find = false;
      selected = null;
      unreadOnly = false;
      paint(0);
    }

    function memoryDetail(row) {
      if (!row) return empty(t("This memory is no longer available. Refresh to check its source.", "这条记忆已不可用。请刷新后查看来源。"));
      const group = row.group;
      // A Codex memory title is an excerpt. A Claude note can use its first
      // heading as the title. Show the full text just once in both cases.
      const body = row.body?.trim();
      const first = body?.split("\n", 1)[0].replace(/^#+\s*/, "");
      const excerpt = body === row.title || first === row.title ||
        (row.title.endsWith("…") && first?.startsWith(row.title.slice(0, -1)));
      if (!browsing) footer.append(name(ctx.thread.title), action(t("Reference memory", "引用记忆"), "at", true, () => referenceMemory(row)));
      return node("article", "mta-p-reading",
        div("mta-p-row mta-p-meta", badge(group), name(group.name), relative(row.at, row.detected), pendingBadge(row)),
        !excerpt && inlineMarkdown(node("h2"), row.title), body && markdown(body),
        div("mta-p-origin", span("", provider + " · " + (group.home ? t("Agent folder", "主文件夹") : group.name)), node("code", "", row.path)),
        row.pending && note(t("This note is saved locally. It hasn’t appeared in the Codex memory index yet.",
          "这条笔记已保存在本地，暂未在 Codex 记忆索引中找到。")),
        browsing ? note(t("Open a " + provider + " chat to reference this memory.", "请在 " + provider + " 对话中引用这条记忆。")) :
        note(t("Tell " + provider + " what to do in your message. Adding a reference only prepares the draft.",
          "在消息中告诉 " + provider + " 需要做什么。引用只会添加到草稿中。")),
        link(t("More from this source", "查看更多同来源的记忆"), () => openGroup(group.path), "right"));
    }

    function searchBox(archive = false) {
      const field = node("input");
      field.type = "search";
      field.value = search;
      field.placeholder = archive ? t("Search archived tasks", "搜索已归档任务") :
        group ? t("Search this source", "搜索此来源") : t("Search all memories", "搜索全部记忆");
      field.autocomplete = "off";
      field.setAttribute("aria-label", archive ? field.placeholder : t("Search memories", "搜索记忆"));
      function update() {
        search = field.value;
        const results = content.querySelector(".mta-p-results");
        results.replaceChildren();
        if (archive) { archivePage = 0; measureCards(); listHistory(results); }
        else listMemory(results);
        content.scrollTop = 0;
      }
      field.addEventListener("input", (e) => { if (!e.isComposing) update(); });
      field.addEventListener("compositionend", update);
      return div("mta-p-row mta-p-search", icon("search"), field, tool(t("Clear search", "清空搜索"), "close", () => {
        search = "";
        find = false;
        paint(0);
      }));
    }

    const motionAllowed = event => event?.detail !== 0 && !!root.animate &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    function filters(label) {
      const bar = div("mta-p-row mta-p-tabs");
      bar.setAttribute("role", "group");
      bar.setAttribute("aria-label", label);
      bar.addEventListener("keydown", (event) => {
        const next = {
          ArrowRight: event.target.nextElementSibling || bar.firstElementChild,
          ArrowLeft: event.target.previousElementSibling || bar.lastElementChild,
          Home: bar.firstElementChild, End: bar.lastElementChild,
        }[event.key];
        if (!next) return;
        event.preventDefault();
        event.stopPropagation();
        next.focus();
        next.click();
      });
      return bar;
    }

    function tab(label, active, fn, count, unread = false) {
      const item = button(label, event => {
        if (active) return;
        const restore = document.activeElement === item;
        // A new selection starts from the live position, even on a rapid reversal.
        // Other paints reuse the animated node while rebuilding the surrounding tabs.
        const from = motionAllowed(event) && tabIndicator?.getBoundingClientRect();
        tabIndicator = null;
        fn();
        if (restore) content.querySelector('.mta-p-tab[aria-pressed="true"]')?.focus({ preventScroll: true });
        if (!from?.width) return;
        const indicator = /** @type {HTMLElement} */ (tabIndicator);
        const to = indicator?.getBoundingClientRect();
        if (to?.width) indicator.animate([
          { transform: "translateX(" + (from.left - to.left) + "px) scaleX(" + (from.width / to.width) + ")" },
          { transform: "none" },
        ], { duration: 180, easing: "cubic-bezier(.4, 0, .2, 1)" });
      }, "mta-p-tab" + (count == null ? "" : " mta-p-task-tab"),
        active && (tabIndicator ??= node("i", "mta-p-indicator")), label,
        count != null && span("", count, unread && span("mta-p-dot")));
      item.tabIndex = active ? 0 : -1;
      if (count != null) item.setAttribute("aria-label", label + " (" + count + ")" +
        (unread ? t(" · Unread", " · 有更新") : ""));
      item.setAttribute("aria-pressed", String(active));
      return item;
    }

    function bindReadMenu(trigger, target) {
      trigger.setAttribute("aria-haspopup", "menu");
      const menu = event => { if (current()) memoryMenu(event, trigger, target); };
      trigger.addEventListener("contextmenu", menu);
      trigger.addEventListener("keydown", menu);
    }

    function memoryTab(label, updates) {
      const item = tab(label, modified === updates, () => { modified = updates; paint(0); });
      if (memory.hasUnread(null, updates)) {
        item.append(memoryDot(updates));
        item.setAttribute("aria-label", label + t(" · Unread", " · 有未读记忆"));
      }
      bindReadMenu(item, { modified: updates });
      return item;
    }

    function showMemory() {
      if (!provider) {
        content.append(empty(ctx.thread?.id
          ? t("Select a Claude or Codex chat to view its native memory.", "请选择 Claude 或 Codex 对话，查看对应的原生记忆。")
          : t("Start a chat to view its provider’s memory.", "开始对话后即可查看对应的记忆。")));
        return;
      }
      if (selected) {
        content.append(memoryDetail(memory.rows.find((r) => r.id === selected)));
        return;
      }
      if (group) {
        const source = memory.groups.find((g) => g.path === group);
        if (!source) return content.append(empty(t("This source is no longer available.", "此来源已不可用。")));
        if (source.error) content.append(div("mta-p-warning", external(source.error)));
        if (source.error && !source.rows.length) return;
      }
      if (group || find) content.append(searchBox());
      const results = div("mta-p-results");
      content.append(results);
      listMemory(results);
    }

    function listMemory(out) {
      const recent = !group && !find && !unreadOnly;
      const rows = find && !search.trim() ? memory.rows : memory.list({ group, search, modified });
      if (unreadOnly) {
        out.append(...rows.filter(row => row.unread).map(memoryRow));
        return;
      }
      if (recent) {
        const tabs = filters(t("Memory changes", "记忆变化"));
        tabs.setAttribute("data-mta-memory-tabs", "");
        tabs.append(memoryTab(t("Just learned", "最近新增"), false), memoryTab(t("Updated", "已更新"), true));
        out.append(tabs);
      }
      const none = search.trim() ? t("No matching memories.", "没有匹配的记忆。") : group ? t("No memories here yet.", "该来源暂无记忆。")
        : modified ? t("No recent updates.", "最近没有更新。") : memory.rows.length && memory.rows.every((row) => !row.at)
          ? t("Undated memories are listed under Sources.", "没有日期的记忆可在“来源”中查看。") : t("No new memories yet.", "最近没有新增记忆。");
      const shown = recent ? rows.slice(0, recentMemoryLimit) : rows;
      if (shown.length) out.append(...shown.map(memoryRow));
      else out.append(empty(none));
      if (!recent) return;
      if (rows.some((row, i) => i >= recentMemoryLimit && row.unread)) {
        const count = rows.filter(row => row.unread).length;
        const label = t("View all unread (" + count + ")", "查看全部未读（" + count + "）");
        out.append(button(label, () => { unreadOnly = true; paint(0); }, "mta-p-link", label, icon("right")));
      }

      const groups = memory.groups;
      out.append(div("mta-p-row mta-p-sources", node("b", "mta-p-grow", t("Sources", "来源")),
        note(target.thread.provider === "codex" ? t("Grouped by project", "按项目分组")
          : groups.length + t(groups.length === 1 ? " source" : " sources", " 个来源"))));
      let vacant = 0;
      for (const source of groups) {
        const { rows, error } = source;
        if (!source.home && !rows.length && !error) {
          vacant++;
          if (!zeros) continue;
        }
        const unread = rows.some(row => row.unread && row.modified === modified);
        const tag = modified ? t("Updated", "已更新") : t("New", "新增");
        const size = rows.length + t(rows.length === 1 ? " item" : " items", " 条");
        const line = button(source.name, () => openGroup(source.path), "mta-p-source",
          badge(source), name(source.name),
          unread && span("mta-p-fresh", memoryDot(modified), tag),
          span("mta-p-count", error ? (rows.length ? size + t(" · Partial", " · 部分可用") : t("Unavailable", "不可用")) : size),
          icon("right"));
        line.title = source.path;
        if (unread) line.setAttribute("aria-description", unreadLabel(modified));
        bindReadMenu(line, { group: source.path, modified });
        out.append(line);
      }
      if (vacant) out.append(link(zeros ? t("Hide empty sources", "隐藏空来源")
        : t("Show " + vacant + " empty " + (vacant === 1 ? "source" : "sources"), "显示 " + vacant + " 个空来源"),
        () => { zeros = !zeros; paint(); }));
    }


    function save(task, change, message) {
      const updated = model.change(ctx, task, change, message);
      const done = change === "accept" || change === "remove";
      if (!done) category = model.bucket(updated);
      setSelected(done ? null : updated.id);
      api.changed();
    }

    async function resumeTask(snapshot) {
      busy = true;
      try {
        const card = await api.taskHistory.resume(ctx, snapshot);
        if (!current()) return;
        category = model.bucket(card);
        setSelected(card.id);
        api.changed();
      } catch (e) { report(e); }
      finally { busy = false; }
    }

    // Only the footer offers recovery. An explicit reply bookmark and Add
    // version keep their own targets and never silently attach a new reply.
    async function openTrack(trigger) {
      if (dismissTrack) return dismissTrack(true);
      if (!api.taskHistory?.stopped) return track();
      openingTrack = busy = true;
      trigger.setAttribute("aria-busy", "true");
      let rows;
      try { rows = await api.taskHistory.stopped(ctx); }
      catch (e) { report(e); }
      finally {
        openingTrack = busy = false;
        trigger.removeAttribute("aria-busy");
      }
      if (!current() || selected || tracking || !footer.contains(trigger)) return;
      if (!rows?.length) return track();

      const menu = div("mta-p-track-menu");
      const label = t("Resume tracking", "恢复跟踪");
      menu.setAttribute("role", "menu");
      menu.setAttribute("aria-label", t("Track task", "跟踪任务"));
      const events = new AbortController();
      const close = (focus = false) => {
        events.abort();
        menu.remove();
        dismissTrack = null;
        trigger.setAttribute("aria-expanded", "false");
        if (focus) trigger.focus({ preventScroll: true });
        if (current()) api.changed();
      };
      const options = [];
      function option(title, run, ...children) {
        const entry = button(title, () => {
          if (dismissTrack !== close) return;
          close();
          run().catch(report);
        }, "mta-p-track-option", ...children);
        entry.setAttribute("role", "menuitem");
        entry.tabIndex = -1;
        options.push(entry);
        menu.append(entry);
      }
      const fresh = t("New task…", "新建任务…");
      option(fresh, () => track(), icon("plus"), fresh);
      menu.append(div("mta-p-row mta-p-track-label", icon("history"), label));
      for (const task of rows) {
        const v = task.versions.length ? "v" + task.versions.length : "";
        const time = relative(task.stoppedAt);
        option([label, task.title, v, time].filter(Boolean).join(" · "), () => resumeTask(task),
          name(task.title), v && span("mta-p-vtag", v), span("mta-p-time", time));
      }
      menu.append(note(t("Keeps the original versions. No reply is added.", "保留原有版本，不添加新回复。")));
      menu.addEventListener("keydown", e => {
        const i = options.indexOf(document.activeElement);
        if (e.key === "Tab") return close(true);
        if (!["Escape", "ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
        e.stopPropagation();
        e.preventDefault();
        if (e.key === "Escape") return close(true);
        const index = e.key === "Home" ? 0 : e.key === "End" ? options.length - 1 :
          (i + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
        options[index].focus();
      });
      const outside = e => {
        if (!menu.contains(e.target) && !trigger.contains(e.target)) close();
      };
      for (const type of ["pointerdown", "focusin"])
        document.addEventListener(type, outside, { capture: true, signal: events.signal });
      dismissTrack = close;
      trigger.setAttribute("aria-expanded", "true");
      menu.style.setProperty("--track-bottom", footer.offsetHeight + 4 + "px");
      footer.append(menu);
      options[0].focus({ preventScroll: true });
    }

    async function track(message, versionTask) {
      if (!current() || busy || kind !== "tasks") return;
      if (!ctx.thread?.id) return api.toast(t("Open an agent chat first.", "请先打开智能体的对话。"));
      const reply = message || model.latest(ctx.thread.id);
      if (reply && !model.complete(reply)) return api.toast(t("Wait for a completed reply to track.", "请等回复完成后再跟踪。"));
      let existing = model.alreadyLinked(ctx, reply);
      // Only an explicit bookmark of an old reply warrants an archive lookup.
      if (!existing && reply && !history && api.taskHistory &&
          model.timestamp(reply.createdAt) <= Date.now() - model.rules.retention) {
        busy = true;
        try {
          const rows = await api.taskHistory.history(ctx);
          if (!current()) return;
          existing = model.alreadyLinked(ctx, reply);
          if (existing && model.bucket(existing) === "archive") {
            history = rows;
            historyVersion = api.taskHistory.version(ctx);
          } else api.taskHistory.release(ctx);
        } catch (e) { return report(e); }
        finally { busy = false; }
      }
      if (existing && (message || model.bucket(existing) === "archive")) {
        category = model.bucket(existing);
        setSelected(existing.id);
        return;
      }
      trialTop = null;
      if (tracking && tracking.reply?.id === reply?.id && tracking.reply?.text === reply?.text && !versionTask) return;
      if (!tracking && !selected) scroll = content.scrollTop;
      tracking = { reply: !existing && reply ? {
        id: reply.id, text: reply.text, createdAt: reply.createdAt, runId: reply.runId,
      } : null, versionTask, updateId: versionTask?.id, top: tracking?.top ?? content.scrollTop };
      selected = null;
      info = false;
      paint(0);
    }

    function picker(title, options, initial) {
      const caption = name("");
      const trigger = button(title, (event) => {
        const items = options.map(([id, label]) => ({
          id: id || "new", label, checked: id === trigger.value,
          run() {
            if (!current() || !root.contains(trigger)) return;
            choose(id);
            trigger.dispatchEvent(new Event("change"));
          },
        }));
        api.popup(event, trigger, ctx.agent, items).catch(report);
      }, "mta-p-select", caption, icon("down"));
      function choose(value) {
        trigger.value = value;
        const text = options.find(([id]) => id === value)?.[1] || t("Task unavailable", "任务不可用");
        caption.textContent = text;
        trigger.title = text;
        trigger.setAttribute("aria-label", title + " · " + text);
      }
      trigger.setAttribute("aria-haspopup", "menu");
      trigger.setAttribute("aria-expanded", "false");
      trigger.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        event.stopPropagation();
        trigger.click();
      });
      choose(initial ?? options[0][0]);
      return trigger;
    }

    function chooseVersion(task) {
      tracking = { versionTask: task, updateId: task.id, top: tracking?.top ?? content.scrollTop, count: 10 };
      selected = null;
      info = false;
      paint(0);
    }

    function cancelVersion() {
      const { updateId, top } = tracking;
      tracking = null;
      selected = updateId;
      paint(top);
      branchButton("add-version")?.focus({ preventScroll: true });
    }

    function verifiedReply(reply) {
      if (!reply) return null;
      const live = api.messages(ctx.thread.id).find(m => m.id === reply.id && m.text === reply.text &&
        m.runId === reply.runId && model.timestamp(m.createdAt) === model.timestamp(reply.createdAt) && model.complete(m));
      if (!live) throw new Error(t("This reply changed or is no longer available. Reopen it in the original chat.",
        "这条回复已更改或不可用。请从原对话重新打开。"));
      return live;
    }

    const excerpt = reply => reply.text.trim().slice(0, 240).replace(/\s+/g, " ");
    function versionForm() {
      const { versionTask: task, reply, count } = tracking;
      const body = node("article", "mta-p-reading");
      const cancel = action(t("Cancel", "取消"), "left", false, cancelVersion);
      footer.append(cancel);
      if (!reply) {
        const options = model.choices(ctx, task);
        body.append(node("h2", "", task.title), note(options.length ?
          t("Select a reply to preview before adding it.", "先选择一条回复，预览后再添加。") :
          t("No newer unlinked replies are loaded. You can also bookmark a reply in the original chat.",
            "暂无已加载且尚未关联的较新回复。也可以在原对话中为回复添加书签。")));
        const choices = region("choices");
        body.append(choices);
        for (const option of options.slice(0, count)) {
          const text = excerpt(option);
          choices.append(button(text, () => track(option, task), "mta-p-choice",
            span("mta-p-meta", relative(model.timestamp(option.createdAt))),
            span("mta-p-row", name(text), icon("right"))));
        }
        if (options.length > count) body.append(link(t("More replies", "更多回复"), event => {
          tracking.count += 10;
          transition(event, ["choices"], () => paint());
        }, "down"));
      } else {
        const v = task.versions.length;
        body.append(node("h2", "", t("Add this reply as v" + (v + 1) + "?", "将此回复添加为 v" + (v + 1) + "？")),
          note(task.title),
          div("mta-p-task-reply",
            div("mta-p-row mta-p-task-label", icon("message"), name(t("Original reply", "原回复")),
              span("", relative(model.timestamp(reply.createdAt)))),
            markdown(reply.text)),
          link(t("Choose another reply", "选择其他回复"), () => chooseVersion(task), "left"));
        const history = v ? t(" v" + v + " will stay in Previous versions.", " v" + v + " 将保留在历史版本中。") : "";
        const cleared = task.note && !(task.manualLink && task.state === "ask")
          ? t(" The current task note will be cleared.", "当前任务备注将被清除。") : "";
        body.append(hint(t("This saves the reply and keeps the task open.", "保存此回复后，任务仍可继续。") + history + cleared));
        footer.append(action(t("Add v", "添加 v") + (v + 1), "plus", true, () => save(task, "link", verifiedReply(reply))));
      }
      content.append(body);
    }

    function trackingForm(tasks) {
      if (tracking.versionTask) return versionForm();
      const { reply, updateId } = tracking;
      const input = node("input");
      input.value = tracking.title ?? ctx.thread.title ?? "";
      input.placeholder = t("Task name", "任务名称");
      input.maxLength = 100;
      const form = node("form", "mta-p-form");
      form.id = "mta-track-task";
      const related = tasks.filter(t => t.threadId === ctx.thread.id && t.state !== "done");
      const targetLabel = t("Link this reply to", "将此回复关联到");
      const target = picker(targetLabel, [
        ["", t("New task", "新建任务")],
        ...related.map((task) => [task.id, t("Update · ", "更新 · ") + task.title]),
      ], updateId);
      if (reply && (related.length || updateId)) {
        form.append(node("label", "", targetLabel, target));
      }
      const nameField = node("label", "", t("Task name", "任务名称"), input);
      const stateLabel = t("Status", "状态");
      const select = picker(stateLabel, [
        ["active", reply ? status.replied : status.active], ["ask", status.ask],
      ], reply ? tracking.state : "active");
      const stateField = node("label", "", stateLabel, select);
      const fields = region("fields", div("mta-p-form", nameField, reply && stateField));
      const submit = node("button", "mta-p-btn mta-p-primary");
      submit.type = "submit";
      submit.setAttribute("form", form.id);
      const sync = () => {
        tracking.title = input.value;
        tracking.state = select.value;
        tracking.updateId = target.value;
        fields.hidden = !!target.value;
        submit.textContent = target.value ? t("Add version", "添加版本") : t("Track task", "跟踪任务");
        submit.disabled = target.value ? !related.some((task) => task.id === target.value) : !input.value.trim();
      };
      input.addEventListener("input", sync);
      target.addEventListener("change", event => transition(event, ["fields"], sync));
      select.addEventListener("change", sync);
      sync();
      form.append(fields);
      form.append(note(t("Only the task name and links to this chat are saved locally.", "本地只保存任务名称和指向原对话的链接。")),
        div("mta-p-row mta-p-origin-title", reply ? t("Original reply", "原回复") : t("Original chat", "原对话"),
          name(ctx.thread.title || t("Untitled", "未命名"))));
      if (reply) form.append(markdown(reply.text));
      footer.append(button(t("Cancel", "取消"), () => setSelected(null), "mta-p-btn", t("Cancel", "取消")), submit);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!current() || busy || submit.disabled) return;
        try {
          const verified = verifiedReply(reply);
          if (target.value) save(related.find((t) => t.id === target.value), "link", verified);
          else save({ title: input.value, state: select.value }, "create", verified);
        } catch (e) { report(e); }
      });
      content.append(form);
      if (tracking.initialized) return;
      tracking.initialized = true;
      if (target.value) target.focus();
      else {
        input.focus();
        input.select();
      }
    }

    function taskReference(task, elsewhere) {
      const version = task.versions.length;
      const label = "[" + t("Task", "任务") + (version ? " · v" + version : "") + "] “" + task.title + "”";
      const location = elsewhere ? t(" (from “" + chatTitle(task) + "”)", "（来自“" + chatTitle(task) + "”）") : "";
      return label + location;
    }

    function follow(task, elsewhere) {
      return ref(taskReference(task, elsewhere), elsewhere ? ctx.thread.id : task.threadId);
    }

    function dropTask(task) {
      if (!current() || busy || !ctx.thread?.id) return false;
      const saved = model.tasks(ctx).find(item => item.id === task.id)
        ?? api.taskHistory?.archivedTask?.(ctx, task.id);
      if (!saved || saved.updatedAt !== task.updatedAt || saved.threadId !== task.threadId) return false;
      // Preserve both the list and the current draft. Never route to the source.
      const text = taskReference(saved, saved.threadId !== ctx.thread.id);
      api.reference(text, ctx.thread.id).catch(report);
      return true;
    }

    // Mount background thread families only while their cards are in view.
    // Keep the previous visible set until all the new elements are measured.
    const measured = new Map();
    function measureCards() {
      observer?.disconnect();
      measured.clear();
      if (!activity || typeof IntersectionObserver === "undefined") return;
      observer = new IntersectionObserver((entries, source) => {
        if (!current() || source !== observer) return;
        for (const entry of entries) {
          const item = measured.get(entry.target);
          if (item) item.visible = entry.isIntersecting;
        }
        const next = new Set();
        for (const item of measured.values()) if (item.visible) next.add(item.id);
        if (next.size === view.visible.size && [...next].every(id => view.visible.has(id))) return;
        view.visible = next;
        api.changed();
      }, { root: content, rootMargin: "100px 0px" });
    }
    function observeCard(element, task) {
      if (!observer) return;
      measured.set(element, { id: task.threadId, visible: false });
      observer.observe(element);
    }

    function branchButton(key) {
      return [...content.querySelectorAll("[data-mta-branch]")].find(b => b.getAttribute("data-mta-branch") === key);
    }

    // Paint replaces the panel. Track just the bodies affected by a reader's
    // action so initial renders, incoming progress and locale changes stay still.
    function region(key, body = div("mta-p-fold-body")) {
      regions.set(key, body);
      return body;
    }

    function stopMotion() {
      for (const finish of moving.values()) finish();
    }

    const arrowOf = item => item?.querySelector(item.classList.contains("mta-p-more") ?
      ":scope > .mta-p-row > svg:last-child" : ":scope > svg:last-child");

    function rotateArrow(item, from, duration) {
      const arrow = arrowOf(item);
      if (arrow && from) arrow.animate([{ transform: from }, { transform: getComputedStyle(arrow).transform }],
        { duration, easing: "cubic-bezier(.2,.75,.22,1)" });
    }

    function transition(event, keys, redraw, anchor) {
      // Keyboard and reduced-motion changes still need the final layout
      // measured when a long, preceding item closes above the target.
      const animate = motionAllowed(event);
      const top = content.scrollTop;
      const before = [];
      for (const key of animate ? new Set([...keys, ...moving.keys()]) : []) {
        const body = regions.get(key);
        if (!body) continue;
        const arrow = arrowOf(branchButton(key));
        before.push({ key, body, height: body.getBoundingClientRect().height,
          opacity: getComputedStyle(body).opacity, angle: arrow && getComputedStyle(arrow).transform });
      }
      stopMotion();
      redraw();
      if (!before.length && !anchor) return;
      // Clip long Markdown before measuring its containing section, rather
      // than measuring the entire reply and jumping back on the next frame.
      for (const body of content.querySelectorAll(".mta-p-reply-clip > .mta-p-markdown"))
        replyMeasures.get(body)?.();
      const changes = before.map(prev => {
        const next = regions.get(prev.key);
        return { ...prev, next, end: next?.getBoundingClientRect().height };
      });
      for (const { key, body, height, opacity, angle, next, end } of changes) {
        if (!next) continue;
        const duration = end > height ? 190 : 150;
        rotateArrow(branchButton(key), angle, duration);
        if (!height && !end) continue;
        const hide = next.hidden;
        if (!end) {
          // Retain the outgoing pixels for the exit only. They cannot own
          // focus, trigger commands, or keep a history request subscribed.
          next.hidden = false;
          next.inert = true;
          if (next !== body) next.replaceChildren(...body.childNodes);
        }
        next.classList.add("mta-p-moving");
        const animation = next.animate([
          { height: height + "px", opacity: height ? opacity : 0 },
          { height: end + "px", opacity: end ? 1 : 0 },
        ], { duration, easing: "cubic-bezier(.2,.75,.22,1)" });
        const finish = () => {
          moving.delete(key);
          animation.onfinish = animation.oncancel = null;
          animation.cancel();
          next.classList.remove("mta-p-moving");
          if (!end) {
            if (next !== body) next.replaceChildren();
            next.inert = false;
            next.hidden = hide;
          }
          if (!moving.size && refreshAfterFold) {
            refreshAfterFold = false;
            api.changed();
          }
        };
        moving.set(key, finish);
        animation.onfinish = animation.oncancel = finish;
      }
      if (!landing) content.scrollTop = top;
      if (anchor) {
        const target = keepVisible = branchButton(anchor);
        const follow = () => {
          if (!target?.isConnected || keepVisible !== target || mounted !== view) return;
          const offset = target.getBoundingClientRect().top - content.getBoundingClientRect().top;
          if (offset < 0) content.scrollTop += offset - 8;
          if (moving.size) requestAnimationFrame(follow);
          else keepVisible = null;
        };
        follow();
      }
    }

    // Each accordion holds one stable key. Absence allows an initial default,
    // while null means the reader explicitly closed the last open row.
    function oneOf(group, item) {
      item.setAttribute("data-mta-group", group);
      if (item.getAttribute("aria-expanded") === "true") openRows.set(group, item.getAttribute("data-mta-branch"));
      return item;
    }

    function disclosure(key, label, open, cls, ...children) {
      const item = button(label, (event, btn) => {
        const restore = document.activeElement === btn;
        const group = btn.getAttribute("data-mta-group");
        if (group) folds.set(group, open ? null : key);
        else folds.set(key, !open);
        // A reader inspecting a nested report owns the round selection too.
        const head = btn.closest?.(".mta-p-round")?.querySelector(".mta-p-round-head");
        const owner = head?.getAttribute("data-mta-group");
        if (owner && head !== btn) folds.set(owner, head.getAttribute("data-mta-branch"));
        const previous = group && openRows.get(group);
        const above = (previous && previous !== key) || (open && btn.classList?.contains("mta-p-earlier"));
        transition(event, [key, previous], () => paint(), above ? key : null);
        if (restore) branchButton(key)?.focus({ preventScroll: true });
      }, cls, ...children);
      item.setAttribute("data-mta-branch", key);
      item.setAttribute("aria-expanded", String(open));
      return item;
    }

    function sectionToggle(key, label, open, glyph) {
      return disclosure(key, label, open, "mta-p-section", icon(glyph), name(label), icon("right"));
    }

    const moreLabel = label => span("mta-p-row", label, icon("down"));

    const previousKey = task => JSON.stringify([task.id, "previous"]);
    const versionGroup = task => JSON.stringify([task.id, "open-version"]);
    const replyKey = (task, version) => JSON.stringify([task.id, "version", version.id, version.rev]);

    function positionReply() {
      const target = branchButton(landing.key);
      if (!target) return cancelLanding();
      const viewport = content.getBoundingClientRect();
      content.scrollTop += target.getBoundingClientRect().top - viewport.top - 12;
      if (landing.focus) {
        target.focus({ preventScroll: true });
        // A version shortcut already moved the viewport. Reveal the target in
        // place instead of changing the height above the new scroll position.
        if (landing.reveal) regions.get(landing.key)?.animate([
          { opacity: 0, transform: "translateY(-4px)" }, { opacity: 1, transform: "translateY(0)" },
        ], { duration: 190, easing: "cubic-bezier(.2,.75,.22,1)" });
        landing.focus = false;
      }
      if (!landing.highlighted) {
        target.classList.add("mta-p-landed");
        landing.highlighted = true;
      }
      // Wait through the first ResizeObserver pass (long replies are clipped
      // there), then let normal scroll anchoring take over.
      if (!landing.loading && !landing.settling && typeof requestAnimationFrame === "function") {
        const pending = landing;
        pending.settling = true;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (landing === pending && !pending.loading) cancelLanding();
        }));
      }
    }

    function jumpToReply(event, task, index) {
      const version = task.versions[index - 1];
      const key = replyKey(task, version);
      const latest = task.versions.length;
      const unlinked = model.phase(task) !== "done" && activity?.read(task, { history: true })?.turn?.reply;
      const end = latest - (unlinked ? 0 : 1);
      // An outstanding assignment can be pinned beyond the normal window.
      // Use the existing, single-version reader for that one receipt.
      const destination = { key, focus: true, reveal: motionAllowed(event) && index <= end &&
        (!folds.get(previousKey(task)) || folds.get(versionGroup(task)) !== key) };
      if (index <= end - (historyLimit - 1) || delivery?.index === index) {
        delivery = { id: task.id, index, top: delivery?.top ?? content.scrollTop };
        return setSelected(task.id, undefined, destination);
      }
      delivery = null;
      if (index <= end) {
        folds.set(previousKey(task), true);
        folds.set(versionGroup(task), key);
      }
      setSelected(task.id, undefined, destination);
    }

    function sourceLink(task, message, label) {
      if (!hasChat(task)) return null;
      const text = label || t("Original chat", "原对话");
      return button(text, () => leave(() => api.openThread(task.threadId, false, message)),
        "mta-p-source-link", text, icon("diagonal"));
    }

    function older(task, message, label) {
      return div("mta-p-endnote", sourceLink(task, message, label) || t("Older history unavailable.", "更早的记录暂不可用。"));
    }

    function viewDelivery(task, index) {
      delivery = { id: task.id, index, top: content.scrollTop };
      setSelected(task.id);
    }

    function backToTask() {
      const { index, top } = delivery;
      delivery = null;
      paint(top);
      branchButton("version-" + index)?.focus({ preventScroll: true });
    }

    function versionLink(task, index) {
      const label = t("View v", "查看 v") + index;
      const item = button(label, () => viewDelivery(task, index), "mta-p-version-link", icon("branch"), label);
      item.setAttribute("data-mta-branch", "version-" + index);
      return item;
    }

    function agentStates() {
      return {
        user_input: ["message", t("Needs input", "待回答")],
        approval: ["info", t("Needs approval", "待批准")],
        failed: ["alert", t("Failed", "失败")],
        running: ["running", t("Running", "运行中")],
        waiting: ["clock", t("Waiting", "等待中")],
        preparing: ["clock", t("Preparing", "准备中")],
        queued: ["clock", t("Queued", "排队中")],
        starting: ["clock", t("Starting", "启动中")],
        pending: ["clock", t("Pending", "待启动")],
        interrupted: ["alert", t("Interrupted", "已中断")],
        cancelled: ["close", t("Cancelled", "已取消")],
        idle: ["clock", t("Idle", "空闲")],
        resolved: ["check", t("Resolved", "已解决")],
        unknown: ["info", t("Unavailable", "暂不可用")],
        completed: ["check", t("Completed", "已完成")],
      };
    }

    function mainIndicator(main, compact = false) {
      const [glyph, label] = agentStates()[main.status];
      const title = t("Main agent", "主智能体") + " · " + label;
      const item = span("mta-p-row mta-p-main-state mta-p-main-" + main.status,
        icon(glyph), compact ? label : title);
      item.title = title;
      return item;
    }

    // A shell may outlive its assignment and arrive without a run id. Dates
    // can rule it out of this round, but cannot establish task membership.
    function earlierInChat(part, main) {
      return main?.startedAt && part.scope === "chat" && part.rows.every(row =>
        row.started && Math.max(row.started, row.updated || 0) < main.startedAt &&
        (row.status === "idle" || row.status === "completed"));
    }

    function soloRound(family) {
      const main = family?.main;
      return main && !family.failed && !family.pending &&
        family.rounds?.some(r => r.id === main.id && !r.rows.length) &&
        !family.others?.some(part => !earlierInChat(part, main));
    }

    // Rendering and reply loading must use the same grouped rounds and fold state.
    function workView(task, family, detail, limit = 0) {
      if (!family) return { detail };
      const main = !limit && family.main;
      const keyOf = (...parts) => JSON.stringify([task.id, detail, limit, ...parts]);
      const runs = limit ? (family.rounds || []).filter(r => r.version && r.version <= limit)
        .map(r => ({ ...r, rows: r.delivery || [], active: false })) :
        family.rounds?.filter(r => !r.legacy || r.version || r.rows.length || r.id === main?.id);
      const rounds = runs && workRounds(runs, !limit && family.turn);
      const open = folds.get(keyOf("assigned")) ?? detail;
      const all = folds.get(keyOf("earlier"));
      const roundKey = r => keyOf("round", r.id || "v" + r.version);
      const selectedRound = folds.get(keyOf("open-round"));
      return { family, main, detail, limit, keyOf, rounds, open, all, roundKey, selectedRound };
    }

    function subagents(task, view, replyAt) {
      const { family, main, detail, limit, keyOf, rounds } = view;
      if (!activity) return null;
      if (!family) return detail ? note(t("Subagent data unavailable.", "子智能体信息暂不可用。")) : null;
      const { pending, failed } = family;
      const section = div("mta-p-family");
      const retry = () => link(t("Retry loading subagents", "重新加载子智能体"), () => activity.retry(task), "refresh");
      const states = agentStates();
      const roundLabel = n => t("Round " + n, "第 " + n + " 轮");
      function deliveryLabel(round) {
        if (round.deliveryOnly) return t("Linked reply", "关联回复");
        return round.unavailable || pending || failed ? t("Delivery", "交付") : t("Main agent delivery", "主智能体交付");
      }
      const clock = at => at ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }) : "";
      function elapsed(ms) {
        const seconds = Math.max(1, Math.round(ms / 1000));
        if (seconds < 60) return t(seconds + "s", seconds + " 秒");
        const minutes = Math.floor(seconds / 60);
        if (minutes < 60) return t(minutes + "m", minutes + " 分钟");
        const hours = Math.floor(minutes / 60);
        return t(hours + "h " + minutes % 60 + "m", hours + " 小时 " + minutes % 60 + " 分");
      }
      const statusOf = items => Object.keys(states).find(key =>
        items.some(row => row.status === key && !row.resolved)) || (items.some(r => r.resolved) ? "resolved" : "unknown");
      function indicator(key, label) {
        const [glyph, text] = states[key] || states.unknown;
        return span("mta-p-row mta-p-worker-status mta-p-worker-" + key, icon(glyph), label || text);
      }
      function summary(items, total = items.length) {
        const key = statusOf(items);
        const count = items.filter(r => r.status === key && !r.resolved).length;
        const partial = key === "completed" && count < total;
        const label = key === "completed" && count > 1 && !partial ? t("All completed", "全部完成") :
          (count > 1 || partial ? count + " " : "") + states[key][1];
        return { key, label };
      }
      const rows = limit ? rounds.flatMap(r => r.rows) : family.rows;
      const assignments = rows.filter(r => !r.group);
      const members = (!limit && family.byMember) || new Map();
      if (limit) {
        for (const row of assignments) {
          if (!row.member) continue;
          if (!members.has(row.member)) members.set(row.member, []);
          members.get(row.member).push(row);
        }
      }
      const titleOf = row => row.title || (row.missing ? t("Report unavailable", "回报暂不可用") : t("Subagent", "子智能体"));
      function report(row, multiple) {
        const provider = providers[row.provider] || (row.provider === "claudeAgent" ? "Claude" : row.provider);
        const meta = [provider, row.readOnly && t("Read-only", "只读")].filter(Boolean);
        const parent = row.parentTitle ? t("From ", "来自 ") + row.parentTitle : t("From main agent", "来自主智能体");
        const heading = row.round ? [roundLabel(row.round), parent].join(" · ") : titleOf(row);
        const item = div("mta-p-report",
          div("mta-p-row", name(heading), multiple && indicator(row.status)),
          meta.length ? note(meta.join(" · ")) : null,
          row.text ? node("p", "", row.text.slice(0, 600) + (row.text.length > 600 ? "…" : "")) :
            note(row.missing || row.status === "completed" || row.status === "unknown"
              ? t("Report unavailable.", "回报暂不可用。") : t("No report yet.", "暂无回报。")));
        if (row.childId && !ctx.thread.draftId) item.append(link(t("Open subagent chat", "打开子智能体对话"),
          () => activity.open(ctx, task, row.childId), "message"));
        return item;
      }
      function workers(container, items, group, history = null) {
        const stack = [container];
        for (let i = 0; i < items.length; i++) {
          const row = items[i];
          if (!stack[row.depth]) continue;
          stack.length = row.depth + 1;
          const title = titleOf(row);
          const branch = div("mta-p-worker");
          const line = div("mta-p-row mta-p-worker-line");
          const itemKey = keyOf(group, "worker", row.nodeId || row.key);
          let state = row.status, descendants;
          if (items[i + 1]?.depth > row.depth) {
            const foldKey = keyOf(group, "fold", row.nodeId || row.key);
            const open = folds.get(foldKey) ?? true;
            line.append(disclosure(foldKey, t("Subagents of ", "下级智能体 · ") + title,
              open, "mta-p-tool mta-p-fold", icon("right")));
            descendants = region(foldKey);
            if (open) stack.push(descendants);
            else {
              let end = i + 1;
              while (items[end]?.depth > row.depth) end++;
              state = statusOf(items.slice(i, end));
            }
          }
          const show = folds.get(itemKey) ?? false;
          const work = history?.get(row.member);
          const repeat = work?.length > 1;
          const times = repeat ? work.indexOf(row) + 1 : 1;
          line.append(disclosure(itemKey, title + " · " + (states[state] || states.unknown)[1],
            show, "mta-p-worker-btn mta-p-grow", span("mta-p-bot", icon("bot")),
            name(title), times > 1 && span("mta-p-repeat", icon("refresh"), times + "×"), indicator(state), icon("right")));
          const details = region(itemKey);
          branch.append(line, details);
          if (descendants) branch.append(descendants);
          if (show) {
            const info = div("mta-p-worker-info");
            const historyKey = keyOf(group, "history", row.nodeId);
            const all = detail && repeat && folds.get(historyKey) === true;
            if (detail && repeat) {
              const label = t("All assignments", "历次指派") + " · " + work.length;
              info.append(sectionToggle(historyKey, label, all, "refresh"));
            }
            const reports = detail && repeat ? region(historyKey) : info;
            if (all) {
              for (const record of [...work].reverse()) reports.append(report(record, true));
            } else reports.append(report(row, false));
            if (reports !== info) info.append(reports);
            details.append(info);
          }
          stack[row.depth].append(branch);
        }
      }
      function unassigned(part, index) {
        if (!part.rows.length) return;
        const key = keyOf("unassigned", index);
        const open = folds.get(key) ?? (detail && !index && !rounds);
        if (main && part.scope === "chat" && part.rows.every(r => r.status === "idle" || r.status === "completed")) {
          const label = (earlierInChat(part, main) ? t("Earlier in chat", "对话中的早期分工") :
            t("Other subagents in chat", "对话中的其他子智能体")) + " · " + part.rows.length;
          section.append(disclosure(key, label, open, "mta-p-branch",
            icon("branch"), name(label), icon("right")));
        } else {
          const status = summary(part.rows);
          const direct = part.rows.filter(row => !row.depth).length;
          const nested = part.rows.length - direct;
          const label = part.scope === "chat" ? t("In this chat", "同一对话") : t("This run", "本轮");
          const text = part.shared || part.scope === "chat" ? label :
            label + t(" · " + direct + " direct · " + nested + " nested", " · 直属 " + direct + " · 下级 " + nested);
          section.append(disclosure(key, text + " · " + status.label, open, "mta-p-branch",
            icon("branch"), name(text), indicator(status.key, status.label), icon("right")));
        }
        const contents = region(key);
        section.append(contents);
        if (!open) return;
        if (part.scope === "chat" || part.shared) contents.append(note(part.shared
          ? t("Several tasks share this run.", "多项任务共用这一轮执行。")
          : t("The link to this task is unknown.", "尚无法确定归属哪项任务。")));
        workers(contents, part.rows, key);
      }
      function renderRounds(history, contents) {
        const selection = keyOf("open-round");
        const { selectedRound, roundKey } = view;
        const list = div("mta-p-timeline");
        const earlier = keyOf("earlier");
        const all = view.all;
        const visible = [];
        let hidden = false, omitted;
        for (let i = history.length - 1; i >= 0; i--) {
          const round = history[i];
          // A new turn must not hide a pending request or close an open report.
          const pinned = (main && main.id === round.id) || round.active ||
            (all == null && round.rows.length && selectedRound === roundKey(round));
          if (i < history.length - visibleRounds && !pinned) {
            if (i < history.length - historyLimit) {
              omitted ??= round;
              continue;
            }
            hidden = true;
            if (!all) continue;
          }
          visible.push(round);
        }
        const defaultRound = visible.find(r => r.id && r.id === main?.id) ||
          visible.find(r => r.active) || visible.find(r => r.rows.length);
        const expandedRound = selectedRound === undefined ? defaultRound :
          visible.find(round => selectedRound === roundKey(round));
        const earlierRuns = expandedRound?.earlierRuns || [];
        const attempts = earlierRuns.slice(1 - historyLimit).reverse();
        const details = detail && activity.details?.(task, visible.concat(attempts));
        const olderRows = region(earlier);
        for (const [index, round] of visible.entries()) {
          const work = round.rows;
          const linked = round.version && task.versions[round.version - 1];
          const current = main && main.id === round.id;
          const group = roundKey(round);
          const label = roundLabel(round.number);
          const open = selectedRound === undefined ? round === defaultRound : selectedRound === group;
          const state = statusOf(work);
          const showMain = current && (!work.length || state === "completed" || state === "resolved");
          const stopped = !work.length && ["interrupted", "failed", "cancelled"].includes(round.status);
          const status = showMain ? main.status : work.length ? state : stopped ? round.status : "completed";
          const marker = span("mta-p-marker mta-p-worker-" + status);
          const number = span("mta-p-round-num", label);
          const timer = showMain ? mainIndicator(main, true) :
            status !== "completed" ? indicator(status) : span("mta-p-time", clock(round.at));
          const box = div("mta-p-round" + (current && !work.length ? " mta-p-main-round" : ""));
          const expanded = region(group);
          let jump;
          if (linked) {
            jump = button(t("Jump to reply v", "跳转到回复 v") + round.version,
              event => jumpToReply(event, task, round.version), "mta-p-vtag", "v" + round.version);
            jump.setAttribute("data-mta-branch", keyOf("jump", round.version));
          }
          if (!detail) {
            const head = [marker, number, name(round.title || ""), timer];
            box.append(div("mta-p-row mta-p-compact-round", work.length ?
              oneOf(selection, disclosure(group, label, open, "mta-p-round-head", ...head, icon("right"))) :
              div("mta-p-round-head mta-p-milestone", ...head), jump));
          } else {
            const info = details?.get(round.id);
            const message = linked ? replyAt(round.version) :
              (round.id === family.turn?.id && family.turn?.reply) || info?.reply;
            const request = historyExcerpt(info?.request);
            const answer = historyExcerpt(message?.text);
            const step = historyExcerpt(info?.step || round.title);
            const replyState = linked && !message && api.taskReplies?.state?.(linked);
            const fallback = replyState === "loading" ? t("Loading reply…", "正在加载回复…") :
              current ? t("Main agent", "主智能体") : linked ? deliveryLabel(round) :
              t("Not delivered", "尚未交付");
            const subject = step || answer || request;
            const caption = span("mta-p-subject" + (subject ? "" : " mta-p-muted"),
              !step && !answer && request && span("mta-p-muted", t("You · ", "你 · ")), subject || fallback);
            const start = info?.start || round.at;
            const end = info?.end > start && start ? info.end : 0;
            const time = clock(start) + (end ? " – " + clock(end) : "");
            if (status === "completed" && end) timer.textContent = elapsed(end - start);
            timer.title = time;
            if (work.length && !open) {
              const fork = span("mta-p-fork", icon("branch"));
              fork.title = t("Subagents", "子智能体");
              timer.append(fork);
            }
            const head = disclosure(group, label, open, "mta-p-round-head",
              marker, number, caption, timer, icon("right"));
            head.setAttribute("aria-label", [label, caption.textContent, linked && "v" + round.version,
              work.length && t("Subagents", "子智能体"), timer.textContent].filter(Boolean).join(" · "));
            box.append(div("mta-p-takeaway", oneOf(selection, head), jump));
            if (open) {
              const facts = div("mta-p-round-facts");
              const fact = (key, value) => div("mta-p-fact", span("", key), span("", value));
              if (request && subject !== request) facts.append(fact(t("You", "你"), request));
              if (!request && round.history?.userMessageId) {
                const prompt = { id: round.history.userMessageId };
                const state = api.taskReplies?.state?.(prompt);
                if (state === "loading") facts.append(note(t("Loading request…", "正在加载提问…")));
                if (state === "failed") facts.append(link(t("Retry loading request", "重新加载提问"),
                  () => api.taskReplies.retry(prompt), "refresh"));
              }
              if (answer && subject !== answer && !(linked && round.version === task.versions.length))
                facts.append(fact(t("Reply", "回复"), answer));
              if (!subject && !current && replyState !== "loading")
                facts.append(replyState === "failed" ? missingReply(linked) : note(t("No excerpt available.", "暂无本轮摘录。")));
              if (current || (!round.version && !stopped && !message && subject))
                facts.append(note(t("Not delivered", "尚未交付")));
              const origin = info?.messageSpan ? t("Request to reply", "从提问到回复") :
                step ? t("Plan step", "计划步骤") : answer ? t("Reply excerpt", "回复摘录") : "";
              facts.append(div("mta-p-fact-time", icon("clock"), time, origin && span("", "· " + origin),
                span("mta-p-grow"), sourceLink(task, message)));
              if (earlierRuns.length) {
                facts.append(div("mta-p-run-label", t("Earlier runs", "此前的执行记录")));
                for (const run of attempts) {
                  const prior = details?.get(run.id);
                  const summary = historyExcerpt(prior?.step || run.title || prior?.request || prior?.reply?.text) ||
                    t("Main agent", "主智能体");
                  const caption = name(summary);
                  caption.title = summary;
                  const source = prior?.reply && tool(t("Open original reply", "打开原回复"), "diagonal",
                    () => leave(() => api.openThread(task.threadId, false, prior.reply)));
                  facts.append(div("mta-p-row mta-p-run", span("mta-p-time", clock(prior?.start || run.at)),
                    caption, indicator(run.status || prior?.status), source));
                }
                if (earlierRuns.length > attempts.length)
                  facts.append(older(task, undefined, t("See the original chat for earlier runs.", "更早的执行记录请在原对话中查看。")));
              }
              expanded.append(facts);
            }
          }
          if (open && work.length) workers(expanded, work, group, members);
          box.append(expanded);
          (all && index >= visibleRounds ? olderRows : list).append(box);
        }
        if (hidden) list.append(olderRows);
        contents.append(list);
        if (hidden) {
          const label = all ? t("Show fewer rounds", "收起早期轮次") : t("Show earlier rounds", "展开更早的轮次");
          contents.append(disclosure(earlier, label, !!all, "mta-p-more mta-p-earlier", moreLabel(label)));
        }
        if (all && omitted) contents.append(older(task,
          omitted.version && replyAt?.(omitted.version),
          t("See the original chat for older rounds.", "更早的轮次请在原对话中查看。")));
      }
      function history() {
        const key = keyOf("assigned");
        const open = view.open;
        const current = main && rounds.find(r => r.id === main.id);
        // Keep outstanding work visible, but don't let older idle shells
        // override the status of the current round.
        const relevant = current ? rounds.filter(r => r === current || r.active).flatMap(r => r.rows) : rows;
        const earlier = current && !current.rows.length;
        const top = relevant.length ? summary(rows.every(r => r.status === "completed") ? rows : relevant, rows.length) : null;
        const amount = assignments.length;
        const unknown = assignments.filter(r => !r.member).length;
        const direct = [...members.values()].filter(work => work.some(row => !row.depth)).length;
        const nested = members.size - direct;
        const total = t(amount + (amount === 1 ? " assignment" : " assignments"), amount + " 次指派");
        const subagents = t("Subagents", "子智能体") + (members.size ? " " + members.size + (unknown ? "+" : "") : "");
        const numbers = [
          members.size && t(direct + " direct", "直属 " + direct),
          nested && t(nested + " nested", "下级 " + nested),
          total,
        ].filter(Boolean).join(" · ");
        const count = t(rounds.length + (rounds.length === 1 ? " round" : " rounds"), rounds.length + " 轮");
        const label = detail ? t("Work history", "工作记录") :
          earlier ? t("Earlier assignments", "早期指派") + " · " + amount :
          subagents + (members.size ? "" : " · " + total);
        const title = [label, detail && count, rows.length && numbers, top?.label].filter(Boolean).join(" · ");
        const heading = name(label);
        if (detail) heading.append(span("mta-p-section-count", " · " + count));
        section.append(disclosure(key, title, open, "mta-p-branch mta-p-assigned" + (detail ? " mta-p-section" : ""),
          icon(detail ? "clock" : "branch"), heading, top && indicator(top.key, top.label), icon("right")));
        const contents = region(key);
        section.append(contents);
        if (!open) return;
        if (rows.length) contents.append(note(detail ? subagents + " · " + numbers : numbers));
        if (unknown) contents.append(note(t("Assignments without a verified identity are counted separately.",
          "无法核实身份的指派只计次数。")));
        renderRounds(!detail && earlier ? rounds.filter(r => r.rows.length) : rounds, contents);
      }
      if (failed) section.append(retry());
      else if (pending) section.append(note(t("Loading subagents…", "正在加载子智能体…")));
      if (rounds?.length && (detail || rows.length)) history();
      else if (rows.length) unassigned(family, 0);
      else if (!failed && !pending) {
        if (detail && limit && task.state !== "done")
          section.append(note(t("No verified run for this reply.", "此回复尚无可核实的轮次。")));
        else if (limit || !family.others?.length) return null;
      }
      if (!limit) family.others?.forEach((part, i) => unassigned(part, i + 1));
      return section;
    }

    function homeRow(work) {
      const { state, meta, preview } = api.homeActivity.summary(work);
      const line = span("mta-p-row mta-p-meta", span("mth-state", state), span("mta-p-clip", meta));
      const open = button(work.title, () => setSelected(work.key), "mta-p-item mta-p-grow",
        span("mta-p-summary", work.title), preview && span("mta-p-clip mta-p-excerpt", String(preview).slice(0, 180)), line);
      open.setAttribute("aria-description", [state, meta].filter(Boolean).join(" · "));
      open.setAttribute("data-mta-branch", JSON.stringify(["card", work.key]));
      return div("mta-p-row mta-p-record mta-p-task", open);
    }

    function homeKey(item, section) {
      return JSON.stringify(["home", section, item.id, item.revision]);
    }
    function homeDetail(work, original) {
      return api.homeActivity.detail(ctx, work, {
        root, button, leave, original,
        fold(item, section, label, glyph, initial, render) {
          const key = homeKey(item, section);
          const open = folds.get(key) ?? initial;
          const body = region(key);
          if (open) render(body);
          const toggle = sectionToggle(key, label, open, glyph);
          return node("section", "mth-section", toggle, body);
        },
      });
    }

    function taskRow(task, work) {
      const v = task.versions.length;
      const family = activity?.read(task);
      const stage = model.phase(task);
      const main = family?.main;
      const turn = family?.turn;
      const title = chatTitle(task);
      const label = span("mta-p-clip", title);
      const closed = stage === "done";
      const canFollow = !closed && hasChat(task);
      const canAccept = stage === "replied" || (stage === "ask" && !!model.confirmation(task));
      const chat = !canFollow ? label : button(t("Open original chat", "打开原对话") + " · " + title,
        () => leave(() => api.openThread(task.threadId)), "mta-p-card-chat", label, icon("diagonal"));
      const meta = span("mta-p-row mta-p-meta", chat);
      const solo = soloRound(family) && t("No subagents this round", "本轮未指派子智能体");
      const state = main && mainIndicator(main);
      const progress = state && span("mta-p-row mta-p-meta mta-p-progress", state, solo && span("", solo));
      if (main) {
        if (v) meta.append(span("mta-p-last-delivery", span("", "· "), t("Last delivery v", "上次交付 v") + v));
        if (turn?.startedAt) meta.append(span("", t("· Started ", "· 开始于 ") + relative(turn.startedAt)));
      } else meta.append("· " + relative(Math.max(task.updatedAt, turn?.completedAt || 0)) +
        (v && !turn?.reply ? " · v" + v : ""));
      const request = stage === "ask" && family?.scope === "run" && family.rows.find(r =>
        !r.missing && !r.resolved && (r.status === "approval" || r.status === "user_input"));
      const detail = stage === "ask" && turn?.pending ? t("Input or approval needed in chat", "请在对话中回答或批准请求") :
        request ? [request.title, agentStates()[request.status][1]].filter(Boolean).join(" · ") :
        stage === "ask" && (task.state === "ask" || canAccept) ? task.note :
        stage === "ask" && main ? t("Check the original chat", "请查看原对话") :
        stage === "active" && turn?.activityAt ? t("Last activity ", "最近活动 ") + relative(turn.activityAt) :
        stage === "active" ? task.note : (turn?.reply?.text || model.reply(task)?.text || task.note);
      const preview = detail && span("mta-p-clip mta-p-excerpt", detail.trim().slice(0, 180)
        .replace(/^[#>*\s-]+/, "").replace(/\*\*/g, "").replace(/\s+/g, " "));
      const summary = work && api.homeActivity.summary(work);
      const linked = summary && span("mta-p-clip mth-linked", [summary.state, summary.preview || summary.meta].filter(Boolean).join(" · "));
      const open = button(task.title, () => setSelected(task.id), "mta-p-item mta-p-grow",
        span("mta-p-summary", task.title), progress, preview, linked, closed && meta);
      open.setAttribute("data-mta-branch", JSON.stringify(["card", task.id]));
      open.addEventListener("pointerdown", event => {
        if (!busy && current()) api.startTaskDrag?.(event, task, () => dropTask(task));
      });
      if (progress || linked) open.setAttribute("aria-description",
        [state?.title, solo, meta.textContent, linked?.textContent].filter(Boolean).join(" · "));
      const body = closed ? open : div("mta-p-task-body mta-p-grow", open, meta);
      const line = div("mta-p-row mta-p-record mta-p-task", body, canFollow &&
        tool(t("Follow up in original chat", "在原对话中追问"), "at", () => follow(task)));
      if (canAccept) {
        line.append(tool(t("Accept task…", "验收任务…"), "check",
          () => setSelected(task.id, model.confirmation(task)), "mta-p-accept"));
      }
      if (!closed && task.manualLink) line.append(span("mta-p-link-needed", t("Delivery needs a reply", "交付待关联回复")));
      const tree = subagents(task, workView(task, family, false, closed ? v : 0));
      if (tree) line.append(tree);
      observeCard(line, task);
      return line;
    }

    // Cells share their row's height, including wrapped text in other columns.
    function* replyBlocks(body) {
      for (const block of body.children) {
        const rows = block.firstElementChild?.rows;
        if (rows) {
          for (const row of rows) yield row.cells[0];
        } else yield block;
      }
    }

    // The inner Markdown stays at its natural height. Only clip its wrapper,
    // so resizing it never changes what the shared ResizeObserver measures.
    function replyCutoff(body) {
      const start = body.getBoundingClientRect().top;
      let remaining = 12;
      for (const block of replyBlocks(body)) {
        const rect = block.getBoundingClientRect();
        const css = getComputedStyle(block);
        const line = parseFloat(css.lineHeight);
        const top = parseFloat(css.paddingTop) + (parseFloat(css.borderTopWidth) || 0);
        const lines = Math.round((rect.height - top - parseFloat(css.paddingBottom)) / line);
        if (lines > remaining) {
          const end = rect.top - start + top + remaining * line;
          return { end, height: end + line };
        }
        remaining -= lines;
      }
    }

    function taskReply(task, index, message, heading) {
      const body = markdown(message.text);
      if (typeof ResizeObserver === "undefined") return body;
      const version = task.versions[index - 1];
      const key = JSON.stringify([task.id, "reply", message.id, version?.rev]);
      const clip = div("mta-p-reply-clip", body);
      const toggle = button("", change, "mta-p-more mta-p-toggle-reply");
      const collapse = tool(t("Collapse reply", "收起回复"), "down", change, "mta-p-collapse");
      const preview = div("mta-p-reply-preview", clip, toggle);
      heading.append(collapse);
      clip.id = "mta-p-reply-" + index;
      for (const btn of [toggle, collapse]) {
        btn.setAttribute("aria-controls", clip.id);
        btn.setAttribute("data-mta-branch", btn === toggle ? key : key + "-head");
        btn.hidden = true;
      }
      let cutoff;
      function update() {
        const open = !!folds.get(key);
        const label = open ? t("Show less", "收起") : t("Show more", "展开更多");
        toggle.title = label;
        toggle.setAttribute("aria-label", label);
        toggle.setAttribute("aria-expanded", String(open));
        toggle.replaceChildren(moreLabel(label));
        toggle.hidden = !cutoff;
        collapse.hidden = !cutoff || !open;
        clip.style.maxHeight = cutoff && !open ? cutoff.height + "px" : "";
        clip.style.setProperty("--reply-end", cutoff && !open ? cutoff.end + "px" : "100%");
      }
      function change(event, btn) {
        const before = clip.clientHeight;
        const angle = motionAllowed(event) && getComputedStyle(toggle.querySelector("svg")).transform;
        for (const animation of clip.getAnimations?.() || []) animation.cancel();
        const open = !folds.get(key);
        folds.set(key, open);
        update();
        if (angle) {
          const duration = open ? 190 : 150;
          rotateArrow(toggle, angle, duration);
          // Apply the 12-line fade only once the long text has folded.
          clip.animate([{ maxHeight: before + "px", maskImage: "none" },
            { maxHeight: clip.clientHeight + "px", maskImage: "none" }],
            { duration, easing: "cubic-bezier(.2,.75,.22,1)" });
        }
        if (!open) {
          preview.scrollIntoView({ block: "nearest" });
          if (btn === collapse) toggle.focus({ preventScroll: true });
        }
      }
      replyMeasures.set(body, () => { cutoff = replyCutoff(body); update(); });
      replyObserver ??= new ResizeObserver(entries => {
        for (const { target } of entries)
          if (content.contains(target)) replyMeasures.get(target)?.();
        if (!current()) return;
        if (landing) positionReply();
        else if (afterMeasure) {
          afterMeasure();
          afterMeasure = null;
        }
      });
      replyObserver.observe(body);
      return preview;
    }

    function originalChat(task) {
      const heading = div("mta-p-row", name(t("Original chat", "原对话")));
      if (!hasChat(task)) return div("mta-p-reference", heading,
        div("mta-p-row", icon("message"), name(chatTitle(task)), span("", t("Unavailable", "暂不可用"))));
      const origin = button(t("Open original chat", "打开原对话"), () => leave(() => api.openThread(task.threadId)),
        "mta-p-source", icon("message"), name(chatTitle(task)), icon("right"));
      const box = div("mta-p-reference", heading, origin);
      if (task.state === "done") return box;
      if (ctx.thread?.id !== task.threadId) {
        if (task.manualLink) box.append(hint(t("Open the original chat to link the delivery reply.",
          "请在原对话中关联交付回复。")));
        return box;
      }
      const current = activity?.read(task)?.turn;
      const suggested = !task.manualLink && !current?.reply && activity?.candidate?.(ctx, task);
      const reply = suggested?.reply;
      const matched = reply && model.eligible(task, reply) && !model.alreadyLinked(ctx, reply);
      const label = task.manualLink ? t("Choose reply…", "选择回复…") :
        matched ? t("Add as new version…", "添加为新版本…") : t("Add version…", "添加版本…");
      const add = button(label, () => matched ? track(reply, task) : chooseVersion(task),
        "mta-p-version-link", icon("plus"), label);
      add.setAttribute("data-mta-branch", "add-version");
      if (task.manualLink) {
        box.append(div("mta-p-delivery-prompt",
          div("mta-p-row", name(t("Delivery needs a reply", "交付待关联回复")), add),
          note(t("The delivery reply could not be linked automatically. Choose the matching reply.",
            "未能自动关联交付内容，请选择对应的回复。"))));
      } else if (matched) {
        const round = t("Round " + suggested.number + " · Completed", "第 " + suggested.number + " 轮 · 已完成");
        box.append(div("mta-p-delivery-prompt", div("mta-p-row", name(round), add),
          note(t("No delivery linked for this round.", "本轮尚未关联交付版本。")),
          div("mta-p-clip mta-p-excerpt", excerpt(reply))));
      } else heading.append(add);
      return box;
    }

    function missingReply(version, latest = false) {
      const state = api.taskReplies?.state(version);
      if (state === "loading") return note(t("Loading original reply…", "正在加载原回复…"));
      if (state === "failed") return link(t("Retry loading reply", "重新加载回复"), () => api.taskReplies.retry(version), "refresh");
      return latest ? hint(t("Couldn’t verify this reply. Open the source chat to check it.",
        "无法核实此回复。请打开原对话进行核对。")) : note(t("Original reply unavailable.", "原回复暂不可用。"));
    }

    function taskDetail(task, homeWork) {
      if (!task) {
        api.taskReplies?.release();
        return empty(t("This task is no longer tracked.", "已停止跟踪此任务。"));
      }
      const previous = previousKey(task);
      const selectedVersion = folds.get(versionGroup(task));
      const family = activity?.read(task, { history: true });
      const stage = model.phase(task);
      const target = model.confirmation(task);
      const current = stage !== "done" && family?.turn?.status === "completed" && family.turn.reply;
      // An unlinked current reply also occupies one of the ten reply slots.
      const v = task.versions.length;
      const historyEnd = v - (current ? 0 : 1);
      const historyStart = Math.max(0, historyEnd - (historyLimit - 1));
      const snapshot = delivery?.id === task.id ? delivery.index : 0;
      const work = workView(task, family, true, snapshot || (stage === "done" ? v : 0));
      const messages = new Map(api.messages(task.threadId).map(m => [m.id, m]));
      const versions = new Set();
      const recentRounds = work.open && work.rounds ? work.rounds.slice(work.all ? -historyLimit : -visibleRounds).reverse() : [];
      if (snapshot) {
        // A pinned assignment can open an isolated version outside the window.
        if (task.versions[snapshot - 1]) versions.add(task.versions[snapshot - 1]);
      } else {
        const previousRows = folds.get(previous) ? task.versions.slice(historyStart, historyEnd).reverse() : [];
        const chosen = selectedVersion && previousRows.find(item => replyKey(task, item) === selectedVersion);
        if (chosen) versions.add(chosen);
        if (!current && v) versions.add(task.versions[v - 1]);
        // Give explicit reads priority. Both sections share one bounded queue.
        // Pinned older assignments and the "older" links don't start extra pages.
        function preview(version) {
          if (version && versions.size < historyLimit && !messages.has(version.id)) versions.add(version);
        }
        for (const round of recentRounds) if (round.version) preview(task.versions[round.version - 1]);
        for (const version of previousRows) preview(version);
      }
      // The history page for a final reply can stop short of the prompt.
      // Only request prompts for the round the reader explicitly opened.
      const prompts = new Map();
      const expanded = work.selectedRound && recentRounds.find(r => work.roundKey(r) === work.selectedRound);
      if (expanded?.version) {
        for (const run of [expanded, ...(expanded.earlierRuns || []).slice(1 - historyLimit).reverse()]) {
          const id = run.history?.userMessageId;
          if (id && !messages.has(id)) prompts.set(id, run.id);
        }
      }
      const wanted = [...versions];
      api.taskReplies?.select(ctx, task, wanted, prompts);
      waitingForReply = wanted.some(version => api.taskReplies?.state?.(version) === "loading") ||
        [...prompts.keys()].some(id => api.taskReplies?.state?.({ id }) === "loading");
      if (landing) landing.loading = wanted.some(version =>
        replyKey(task, version) === landing.key && api.taskReplies?.state?.(version) === "loading");
      const verified = new Map();
      function replyAt(index) {
        const version = task.versions[index - 1];
        if (!version) return null;
        if (!verified.has(index)) {
          if (!messages.has(version.id) && !versions.has(version)) {
            const loaded = api.taskReplies?.peek?.(task, version);
            if (loaded) messages.set(version.id, loaded);
          }
          verified.set(index, model.reply(task, version, messages));
        }
        return verified.get(index);
      }
      if (snapshot) {
        const index = snapshot, version = task.versions[index - 1];
        const message = replyAt(index);
        const heading = node("h3", "mta-p-row mta-p-task-label", icon("message"),
          name(t("Linked reply", "关联回复") + " · v" + index), span("", relative(version?.at)));
        if (version) {
          heading.tabIndex = -1;
          heading.setAttribute("data-mta-branch", replyKey(task, version));
        }
        const body = node("article", "mta-p-reading",
          div("mta-p-row mta-p-meta", icon("doc"), name("v" + index + (version?.acceptedAt ? " · " + status.done : "")),
            t("Read-only", "只读")),
          node("h2", "", task.title), subagents(task, work, replyAt),
          node("section", "mta-p-task-reply", heading,
            message ? taskReply(task, index, message, heading) : missingReply(version)));
        footer.append(link(t("Return to current task", "返回当前任务"), backToTask, "left"));
        observeCard(body, task);
        return body;
      }
      const message = current || replyAt(v);
      const taskNote = task.note?.trim();
      const showNote = taskNote && taskNote !== message?.text?.trim();
      // A new note can describe the next steps while the reply still belongs to v1.
      const main = family?.main;
      const hasWork = !current && v > 0 && family?.rounds?.some(round => round.rows.length && round.version);
      const past = !current && (main || family?.turn?.followup || family?.unlinked);
      const splitReply = current || (showNote && message) || hasWork || (v && (past || family?.rounds?.length));
      const actions = div("mta-p-row mta-p-actions");
      const meta = main && stage === "active" ? div("mta-p-row mta-p-meta", mainIndicator(main), span("mta-p-grow"),
          main.startedAt ? t("Started " + relative(main.startedAt), relative(main.startedAt) + "开始") : relative(task.updatedAt)) :
          div("mta-p-row mta-p-meta", icon("bookmark"), name(model.bucket(task) === "archive" ? t("Archived", "已归档") : status[stage]),
            relative(Math.max(task.updatedAt, family?.turn?.completedAt || 0)) + (v && !splitReply ? " · v" + v : ""));
      const body = node("article", "mta-p-reading", meta, node("h2", "", task.title));
      if (homeWork) body.append(homeDetail(homeWork, task.threadId));
      if (stage === "active" && family?.turn?.activityAt)
        body.append(note(t("Last activity ", "最近活动 ") + relative(family.turn.activityAt)));
      if (stage === "ask" && family?.turn?.pending) body.append(note(t("Input or approval needed in chat", "请在对话中回答或批准请求")));
      if (stage === "ask" && main && !family?.turn?.pending) body.append(mainIndicator(main));
      const tree = subagents(task, work, replyAt);
      if (tree) body.append(tree);
      observeCard(body, task);
      if (showNote) {
        const question = task.state === "ask" && stage === "ask" && !family?.turn?.followup;
        const label = question ? t("Question", "待确认的问题") : t("Task note", "任务备注");
        const key = JSON.stringify([task.id, "note", stage, v]);
        const open = question || (folds.get(key) ?? (stage === "active" || !message));
        const title = question ? node("h3", "mta-p-row mta-p-task-label", icon("doc"), label) :
          sectionToggle(key, label, open, "doc");
        const contents = region(key);
        if (open) contents.append(node("p", "", taskNote));
        body.append(node("section", "mta-p-task-note", title, contents));
      }
      const label = current ? t("Latest reply", "最新回复") :
        (past ? t("Last delivery", "上次交付") : t("Linked reply", "关联回复")) + (hasWork ? "" : " · v" + v);
      const heading = splitReply ? node("h3", "mta-p-row mta-p-task-label mta-p-grow", icon("message"),
        name(label), span("", relative(current ? model.timestamp(current.createdAt) : task.versions.at(-1).at))) : meta;
      // A decision can be the reply itself when there is no separate question.
      const answer = message && (task.state === "ask" && stage === "ask" && !showNote
        ? markdown(message.text) : taskReply(task, current ? v + 1 : v, message, heading));
      const missing = v && !message && missingReply(task.versions.at(-1), hasChat(task));
      if (splitReply) {
        const head = div("mta-p-row mta-p-reply-head", heading, hasWork && versionLink(task, v));
        if (!current && v) {
          head.tabIndex = -1;
          head.setAttribute("data-mta-branch", replyKey(task, task.versions.at(-1)));
        }
        body.append(node("section", "mta-p-task-reply", head, answer || missing));
      } else if (answer) body.append(answer);
      else if (missing) body.append(missing);
      else if (stage === "active" && target) body.append(note(t(
        "Run status unavailable. You can still accept this task.", "无法读取运行状态，仍可手动验收此任务。")));
      else if (stage !== "done" && !target) body.append(note(t("Waiting for a linked reply.", "等待关联回复。")));
      if (historyEnd > 0) {
        const list = region(previous, div("mta-p-history"));
        const label = t("Previous versions", "历史版本");
        list.hidden = !folds.get(previous);
        const toggle = sectionToggle(previous, label, !list.hidden, "history");
        list.id = "mta-p-previous-versions";
        toggle.setAttribute("aria-controls", list.id);
        if (!list.hidden) {
          for (let i = historyEnd; i > historyStart; i--) {
            const version = task.versions[i - 1], key = replyKey(task, version);
            const open = selectedVersion === key;
            const reply = replyAt(i);
            const title = historyExcerpt(reply?.text) || (!reply && api.taskReplies?.state?.(version) === "loading"
              ? t("Loading reply…", "正在加载回复…") : t("View reply", "查看回复"));
            const control = disclosure(key, t("Read reply v", "查看回复 v") + i, open, "mta-p-read-old",
              span("mta-p-vtag", "v" + i), name(open ? (version.acceptedAt ? status.done : t("Linked reply", "关联回复")) : title),
              span("mta-p-time", relative(version.at)), icon("right"));
            control.setAttribute("aria-description", title);
            const header = div("mta-p-row mta-p-version-head", oneOf(versionGroup(task), control));
            const contents = region(key);
            const item = div("mta-p-version", header, contents);
            if (open) {
              if (family?.rounds?.some(r => r.version <= i && r.rows.length)) header.append(versionLink(task, i));
              contents.append(reply ? taskReply(task, i, reply, header) : missingReply(version));
            }
            list.append(item);
          }
          if (historyStart) list.append(older(task, replyAt(historyStart),
            t("See the original chat for older replies.", "更早的回复请在原对话中查看。")));
        }
        body.append(node("section", "mta-p-previous", toggle, list));
      }
      body.append(originalChat(task));
      if (stage === "done") return body;
      footer.append(region("accept", actions));
      if (!target || target !== confirming) confirming = null;
      if (confirming) {
        let saved = "";
        if (current) saved = v ?
          t("Keep v" + v + " as the last delivery. The latest reply stays in chat. ",
            "最后一次交付保留为 v" + v + "，最新回复保留在原对话中。") :
          t("Save this reply as the first delivery. ", "将此回复保存为首次交付。");
        else if (!v) saved = t("Close without a delivery? ", "未关联交付，仍要结案吗？");
        else if (stage !== "replied") saved = t("Keep v" + v + " as the last delivery. ", "保留上次交付 v" + v + "。");
        if (homeWork) saved += t("Linked rules and permissions stay unchanged. ", "关联规则和执行权限保持不变。");
        const warning = note(saved + t("This task can’t be reopened.", "结案后无法重新打开。"));
        warning.setAttribute("role", "alert");
        const cancel = link(t("Cancel", "取消"), event => {
          confirming = null;
          transition(event, ["accept"], () => paint());
        });
        actions.append(warning, div("mta-p-row mta-p-accept-buttons", cancel,
          action(t("Accept and close", "验收并结案"), "check", true, () => save(task, "accept", target))));
        return body;
      }
      if (stage === "ask" && task.state === "ask" && !family?.turn?.pending && !task.manualLink)
        actions.append(link(t("Dismiss request", "移除提醒"), () => save(task, "active")));
      if (hasChat(task)) {
        if (stage === "ask" && (family?.turn?.pending || task.state !== "ask"))
          actions.append(action(t("Open original chat", "打开原对话"), "message", !target, () => leave(() => api.openThread(task.threadId))));
        else actions.append(action(stage === "ask" ? t("Answer in chat", "在对话中回答") :
          t("Follow up in chat", "在对话中追问"), "at", false, () => follow(task)));
      }
      if (target)
        actions.append(action(t("Accept task…", "验收任务…"), "check", false, event => {
          confirming = target;
          transition(event, ["accept"], () => paint());
        }));
      if (ctx.thread?.id && ctx.thread.id !== task.threadId) {
        body.append(link(t("Reference in “" + ctx.thread.title + "”", "在“" + ctx.thread.title + "”中引用"), () => follow(task, true), "at"));
      }
      const stop = region("stop", div("mta-p-fold-body mta-p-stop"));
      const remove = link(t("Stop tracking", "停止跟踪"), event => {
        const cancel = link(t("Cancel", "取消"), click => transition(click, ["stop"], () => stop.replaceChildren(remove)));
        const confirm = div("mta-p-confirm", note(t(
          "Stop tracking? You can restore the three most recently stopped tasks from Track in the original chat.",
          "停止跟踪？可从原对话的跟踪菜单恢复最近停止的三项任务。")),
          div("mta-p-row", cancel, link(t("Stop tracking", "停止跟踪"), () => save(task, "remove"))));
        transition(event, ["stop"], () => stop.replaceChildren(confirm));
      });
      stop.append(remove);
      body.append(stop);
      return body;
    }

    function loadHistory() {
      if (historyError) {
        content.append(hint(t("Couldn’t load the archive.", "无法加载归档。")),
          link(t("Try again", "重试"), () => { historyError = null; paint(); }, "refresh"));
        return;
      }
      content.append(empty(t("Loading archived tasks…", "正在加载已归档任务…")));
      if (loadingHistory) return;
      loadingHistory = api.taskHistory.history(ctx).then(rows => {
        if (!current() || category !== "archive") return;
        history = rows;
        historyVersion = api.taskHistory.version(ctx);
      }).catch(() => { historyError = true; }).finally(() => {
        loadingHistory = null;
        if (current() && category === "archive") paint();
      });
    }

    function listHistory(out) {
      const rows = history.filter(item => model.rules.matches(item, search));
      const size = 20;
      archivePage = Math.min(archivePage, Math.max(0, Math.ceil(rows.length / size) - 1));
      const start = archivePage * size;
      const end = Math.min(start + size, rows.length);
      if (!rows.length) out.append(empty(search.trim() ? t("No matching tasks.", "没有匹配的任务。") :
        t("Tasks appear here 30 days after acceptance.", "任务验收满 30 天后会在此显示。")));
      else out.append(...rows.slice(start, end).map(task => taskRow(task)));
      const prev = tool(t("Previous page", "上一页"), "left", () => { archivePage--; paint(0); });
      const next = tool(t("Next page", "下一页"), "right", () => { archivePage++; paint(0); });
      prev.disabled = !start;
      next.disabled = end >= rows.length;
      footer.replaceChildren(name(rows.length
        ? (start + 1) + "–" + end + " / " + rows.length : t("Archived tasks", "已归档任务")));
      if (rows.length > size) footer.append(prev, next);
    }

    function showTasks() {
      if (!selected || tracking || trialTop != null) api.taskReplies?.release();
      const tasks = model.tasks(ctx);
      measureCards();
      lastTasks = taskSnapshot();
      if (trialTop != null) {
        content.append(trackingPreview(trial.rows, api.messages(ctx.thread.id), tasks, t, relative));
        return;
      }
      if (history && category !== "archive") {
        history = null;
        api.taskHistory?.release(ctx);
      }
      if (category === "archive") {
        if (!history || historyVersion !== api.taskHistory?.version(ctx)) return loadHistory();
        if (!tracking && !selected) {
          content.append(searchBox(true));
          const results = div("mta-p-results");
          content.append(results);
          return listHistory(results);
        }
      }
      const prior = category === "archive" && history?.find(t => t.id === (tracking?.updateId || selected));
      if (tracking) return trackingForm(prior && !tasks.some(t => t.id === prior.id) ? tasks.concat(prior) : tasks);
      const home = api.homeActivity?.inbox(ctx);
      if (home?.error) {
        const warning = div("mta-p-warning", home.error);
        warning.setAttribute("role", "alert");
        content.append(warning);
      }
      if (home?.busy) {
        const progress = note(t("Updating…", "正在更新…"));
        progress.setAttribute("role", "status");
        content.append(progress);
      }
      if (selected) {
        const work = home?.groups.get(selected);
        if (home && foreground()) api.homeActivity.seen(ctx, work || home.linked.get(selected));
        if (work) return content.append(node("article", "mta-p-reading", node("h2", "", work.title), homeDetail(work)));
        if (home && String(selected).startsWith("home:"))
          return content.append(empty(t("This work is no longer available. Check the connection or return to the list.",
            "这项工作暂时不可用。请检查连接或返回列表。")));
        return content.append(taskDetail(tasks.find(task => task.id === selected) || prior, home?.linked.get(selected)));
      }
      if (foreground()) {
        const before = taskUnread.size;
        taskUnread = model.taskUpdates(ctx, tasks, category);
        if (taskUnread.size !== before) api.changed();
        lastTasks = taskSnapshot();
      }
      const rows = model.listRows(tasks, home);
      const items = rows.filter(row => row.category === category);
      if (home?.unread.size && foreground()) for (const row of items) api.homeActivity.seen(ctx, row.work);
      const tabs = filters(t("Task status", "任务状态"));
      for (const [id, title] of [["inbox", t("Inbox", "收件箱")], ["active", status.active], ["done", t("Accepted", "已验收")]]) {
        const group = rows.filter(row => row.category === id);
        const updated = home?.unread.size && group.some(row => row.work?.jobs.some(job => home.unread.has(job.id)));
        tabs.append(tab(title, category === id, () => { category = id; paint(0); }, group.length,
          group.length > 0 && (taskUnread.has(id) || !!updated)));
      }
      content.append(tabs);
      if (home?.restricted && category === "inbox") content.append(hint(t(
        "Access lost. Relink the original T3 project to see its work, rules and history.",
        "已失去访问权限。重新关联原 T3 项目后可查看工作、规则和历史记录。")));
      if (!items.length && !(home?.restricted && category === "inbox")) content.append(empty(category === "inbox" ?
        t("No replies or requests yet.", "暂无回复或待处理事项。") : category === "done" ?
        t("No tasks accepted in the last 30 days.", "最近 30 天没有已验收的任务。") : t("No work in progress.", "暂无工作中的任务。")));
      for (const [id, label] of Object.entries({ ...status, inactive: t("Inactive", "未启用") })) {
        const time = ({ task, work }) => Math.max(task?.updatedAt || 0, work?.at || 0,
          task && activity?.read(task)?.turn?.completedAt || 0);
        const section = items.filter(row => row.stage === id).sort((a, b) => time(b) - time(a));
        if (section.length) content.append(div("mta-p-row mta-p-status " + "mta-p-" + id,
          icon(id === "ask" || id === "replied" ? "message" : id === "active" ? "clock" : "todo"), label),
          ...section.map(({ task, work }) => task ? taskRow(task, work) : homeRow(work)));
      }
      if (home?.more && category !== "done") {
        const more = link(t("Load older work", "加载更早的工作"), () => api.homeActivity.older(ctx), "history");
        more.setAttribute("data-mta-branch", "home-older");
        more.disabled = !!home.busy;
        content.append(more);
      }
      if (category === "done") {
        footer.append(button(t("Archived tasks", "已归档任务"), () => {
          category = "archive";
          historyError = null;
          search = "";
          archivePage = 0;
          paint(0);
        }, "mta-p-source", icon("clock"), name(t("Archived tasks", "已归档任务")),
        span("mta-p-count", t("After 30 days", "验收满 30 天")), icon("right")));
        return;
      }
      const latest = model.latest(ctx.thread?.id);
      const fresh = latest && !model.alreadyLinked(ctx, latest);
      const add = action(fresh ? t("Track latest reply", "跟踪最新回复") : t("Track task", "跟踪任务"), "plus", false,
        (_, trigger) => openTrack(trigger).catch(report));
      add.setAttribute("aria-haspopup", "menu");
      add.setAttribute("aria-expanded", "false");
      add.disabled = !ctx.thread?.id;
      footer.append(name(ctx.thread?.title || t("Open a chat to track tasks", "打开对话以跟踪任务")), add);
    }

    if (kind === "tasks") {
      window.addEventListener("focus", refresh);
      document.addEventListener("visibilitychange", refresh);
      paint(page.top);
    }
    else if (kind === "memory") {
      scan();
      receive(feed, page.top);
    } else {
      view.timer = setInterval(refresh, 60000);
      window.addEventListener("focus", refresh);
      document.addEventListener("visibilitychange", refresh);
      load(false, page.top);
    }
  }

  function unreadTasks() {
    if (taskUnread.size) return true;
    const ctx = api.homeActivity && api.current();
    return !!(ctx && api.homeActivity.inbox(ctx).unread.size);
  }
  return { render, suspend, destroy, observe, memoryMenu, count: model.count, taskUnread: unreadTasks,
    track: (message) => mounted?.track(message), openWork: target => mounted?.openWork(target) };
}

module.exports = { createPanels, createPanelModel, panelCopy };
