// Keep only local bookmarks, read receipts and identifiers. The provider owns
// memory contents and T3 owns messages, drafts, folder permissions and files.
function createPanelModel(api) {
  const rules = api.taskRules || require("./journal.cjs");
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

  function bucket(task) {
    if (rules.archived(task)) return "archive";
    if (task.state === "active" || task.state === "done") return task.state;
    return "inbox";
  }

  function versionOf(message) {
    return {
      id: message.id, rev: revision(message.text),
      at: timestamp(message.createdAt), acceptedAt: null,
    };
  }

  function complete(message) {
    return !!(message?.id && (!message.role || message.role === "assistant")
      && !message.streaming && !message.workflowScript && !message.idleCompaction
      && !message.notification && message.text?.trim());
  }

  function latest(threadId) {
    return threadId && api.messages(threadId).findLast(complete);
  }

  function reply(task, version = task.versions.at(-1)) {
    if (!version) return null;
    const message = api.messages(task.threadId).find((m) => m.id === version.id);
    if (!complete(message) || revision(message.text) !== version.rev) return null;
    return message;
  }

  function alreadyLinked(ctx, message) {
    if (!complete(message)) return null;
    const rev = revision(message.text);
    const linked = t => t.threadId === ctx.thread?.id &&
      t.versions.some((v) => v.id === message.id && v.rev === rev);
    return tasks(ctx).find(linked) || api.taskHistory?.archivedLink?.(ctx, linked);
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
    if (action === "create") {
      if (!ctx.thread?.id) throw new Error(t("Open an agent chat first.", "请先打开智能体的对话。"));
      const title = snapshot.title?.trim().slice(0, 100);
      if (!title) throw new Error(t("Enter a task name.", "请输入任务名称。"));
      task = {
        id: crypto.getRandomValues(new Uint32Array(4)).join("-"), threadId: ctx.thread.id, threadTitle: ctx.thread.title || "",
        title, state: snapshot.state, versions: [],
      };
    } else if (!task || task.versions.length !== snapshot.versions.length ||
        task.state !== snapshot.state || task.updatedAt !== snapshot.updatedAt) {
      throw new Error(t("This task has changed. Refresh the list to continue.", "这项任务已更改。请刷新列表后继续。"));
    }
    const latestVersion = task.versions.at(-1);
    if (action === "link" || (action === "create" && message)) {
      if (task.threadId !== ctx.thread?.id || !complete(message)) {
        throw new Error(t("Select a completed reply from the original chat.", "请选择原对话中已完成的回复。"));
      }
      if (alreadyLinked(ctx, message)) throw new Error(t("This reply is already tracked.", "这条回复已在跟踪中。"));
      const version = versionOf(message);
      if (version.at && latestVersion?.at && version.at < latestVersion.at) {
        throw new Error(t("Choose a newer reply to update this task.", "请选择更新的回复来更新任务。"));
      }
      task.versions.push(version);
      delete task.manualLink;
      delete task.note;
      if (action === "link") task.state = "check";
    } else if (action === "accept") {
      if (task.state !== "check" || task.manualLink || !reply(task)) throw new Error(t("Open the source reply before accepting it.", "请先打开原对话中的回复，再进行验收。"));
      latestVersion.acceptedAt = Date.now();
      task.state = "done";
    } else if (action === "reopen" && task.state === "done") {
      task.state = "active";
    } else if (action === "undo" && task.state === "done" && latestVersion) {
      latestVersion.acceptedAt = null;
      task.state = "check";
    } else if (action === "active") {
      task.state = "active";
    } else if (action === "review" && latestVersion && !latestVersion.acceptedAt && !task.manualLink) {
      task.state = "check";
    } else if (action !== "remove" && action !== "create") {
      throw new Error(t("This action is unavailable.", "此操作暂不可用。"));
    }
    task.updatedAt = Math.max(Date.now(), (task.updatedAt || 0) + 1);
    const others = items.filter((item) => item.id !== task.id);
    api.store(key(ctx, "tasks-v1"), action === "remove" ? others : [task, ...others]);
    api.taskChanged?.(ctx, previous, action === "remove" ? null : task);
    return task;
  }

  function count() {
    return tasks(api.current()).filter((task) => bucket(task) === "inbox").length;
  }

  return { tasks, bucket, latest, complete, alreadyLinked, reply, change, count, memoryIndex, rules, timestamp };
}

const paths = {
  close: "M6 6l12 12M6 18 18 6",
  plus: "M12 5v14M5 12h14",
  right: "m9 5 7 7-7 7",
  left: "m15 5-7 7 7 7",
  check: "m4 12 5 5L20 6",
  down: "m5 9 7 7 7-7",
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 16v-4m0-4h.01",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 7v5l3 2",
  todo: "M21 12a9 9 0 1 1-5-8M9 11l3 3 9-10",
  message: "M3 4h18v13H8l-5 4zM8 9h8m-8 4h5",
  at: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8",
  pencil: "M15 5l4 4M4 20l4-1L21 6a1 1 0 0 0 0-2l-2-2a1 1 0 0 0-2 0L5 15 4 20z",
  doc: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6m-6 4h5",
  folder: "M3 5h7l2 2h9v12H3z",
  book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M16 16l5 5",
  refresh: "M21 11a9 9 0 0 0-16-5L3 8m0-5v5h5m-5 5a9 9 0 0 0 16 5l2-2m0 5v-5h-5",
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

function markdown(text) {
  const out = div("mta-p-markdown");
  // Very large pasted logs should stay selectable without one DOM node per line.
  if (text.length > 64000) {
    out.append(node("pre", "", text));
    return out;
  }
  let block = null;
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (/^\s*[\x60]{3}/.test(line)) {
      block = block ? null : node("pre");
      if (block) out.append(block);
    } else if (block) {
      block.append(line + "\n");
    } else if (line.trim()) {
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
    ask: t("Decision needed", "待决定"), check: t("For review", "待验收"),
    active: t("In progress", "进行中"), done: t("Accepted", "已验收"),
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

const providers = { codex: "Codex", claude: "Claude" };
const recentMemoryLimit = 5;

function createPanels(api) {
  const model = createPanelModel(api);
  // The native dock may replace its host when it collapses or moves into a
  // sheet. Keep only this chat's page state, never detached controls or timers.
  const pages = new Map();
  let mounted, session, feed;
  const dimensions = (ctx) => [
    ctx?.environmentId, ctx?.agent?.id, ctx?.agent?.path, ctx?.agent?.folders?.map((f) => f.path),
    ctx?.thread?.provider, ctx?.thread?.instanceId, ctx?.memoryAccount,
  ];
  const scope = (ctx) => JSON.stringify([...dimensions(ctx), ctx?.thread?.id]);
  const memoryScope = (ctx) => providers[ctx?.thread?.provider] ? JSON.stringify(dimensions(ctx)) : undefined;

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
    session = null;
    if (!keepObserver) observe(null);
  }

  // Only the active agent/account polls. Its pages, collapsed dock and
  // conversations share one in-flight read and a single in-memory result.
  function notifyReadChange() {
    if (!feed) return;
    const unread = !!feed.index?.hasUnread();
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

  async function scan(force = false) {
    const current = feed;
    if (!current || current.loading || document.visibilityState === "hidden") return;
    if (!force && current.at && Date.now() - current.at < 10000) return;
    const valid = () => current === feed && current.id === memoryScope(api.current());
    if (!valid()) return;
    current.loading = true;
    if (force) mounted?.receive?.(current);
    try {
      const sources = await api.memories(current.controller.signal);
      if (!valid()) return;
      current.index = model.memoryIndex(api.current(), sources);
      current.error = "";
    } catch (e) {
      if (valid()) current.error = e?.message || true;
    } finally {
      current.loading = false;
      if (valid()) {
        current.at = Date.now();
        notifyReadChange();
        mounted?.receive?.(current);
      }
    }
  }

  function observe(ctx) {
    const id = memoryScope(ctx);
    if (feed?.id === id) return !!feed?.unread;
    feed?.stop();
    feed = null;
    if (!id) return false;
    const controller = new AbortController();
    const poll = () => scan();
    const stored = (event) => {
      const key = feed?.index?.cacheKey;
      if (key && event.key?.endsWith(key)) syncReceipts(key);
    };
    const timer = setInterval(poll, 60000);
    window.addEventListener("focus", poll);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("storage", stored);
    feed = {
      id, controller, unread: false,
      stop() {
        controller.abort();
        clearInterval(timer);
        window.removeEventListener("focus", poll);
        document.removeEventListener("visibilitychange", poll);
        window.removeEventListener("storage", stored);
      },
    };
    poll();
    return false;
  }

  async function memoryMenu(event, trigger, { group, modified } = {}) {
    if (event.type === "keydown" && event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    event.stopPropagation();
    const ctx = api.current(), source = feed;
    if (!source || source.id !== memoryScope(ctx)) return;
    const { t } = panelCopy(api.locale?.());
    const index = source.index;
    const available = index?.hasUnread(group, modified);
    try {
      await api.popup(event, trigger, ctx.agent, [{
        id: "read", label: t("Mark all as read", "全部标为已读"), disabled: !available,
        run() {
          if (!available || source !== feed || source.id !== memoryScope(api.current())) return;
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

  function render(container, kind) {
    const ctx = api.current();
    const locale = api.locale?.() ?? "en";
    if (!["memory", "tasks", "instructions"].includes(kind) || !ctx?.agent) return destroy();
    const identity = scope(ctx);
    if (mounted?.root.parentNode === container && mounted.kind === kind && mounted.identity === identity) return mounted.sync(locale, ctx);
    if (session !== identity) destroy(true);
    else suspend();
    observe(ctx);
    session = identity;
    const page = pages.get(kind) || {};
    pages.delete(kind);
    let { t, labels, status, relative } = panelCopy(locale);
    const root = node("section", "mta-panel");
    const head = node("header", "mta-p-row mta-p-head");
    const help = div("mta-p-help");
    const content = div("mta-p-content");
    const footer = node("footer", "mta-p-row");
    root.append(head, help, content, footer);
    container.append(root);

    let loading = false, busy = false, error = "", instructions = null;
    let { info = false, selected = null, category = "inbox", tracking = null, accepted = null,
      group = null, search = "", find = false, modified = false, unreadOnly = false, zeros = false,
      archivePage = 0, scroll = 0 } = page;
    let history, historyVersion, loadingHistory, historyError;
    let memory = kind === "memory" ? feed?.index : null;
    const provider = providers[ctx.thread?.provider];
    function snapshot() {
      return { info, selected, category, tracking, accepted, group, search, find, modified,
        unreadOnly, zeros, archivePage, scroll, top: content.scrollTop };
    }
    const view = { kind, root, identity, locale, sync, refresh, track, snapshot,
      release: kind === "tasks" ? () => api.taskHistory?.release(ctx) : null,
      receive: kind === "memory" ? receive : null };
    mounted = view;
    const current = () => mounted === view && identity === scope(api.current());

    const external = (message) => api.translate?.(message) ?? message;

    // Translate in place without restarting the source reader or replacing
    // the selected task, unsaved task title, version target or search query.
    function taskSnapshot() {
      const reply = model.latest(ctx.thread.id);
      return JSON.stringify([reply?.id, reply?.text?.length, api.taskHistory?.version(ctx),
        model.tasks(ctx).map(task => [task.id, task.updatedAt, model.bucket(task)])]);
    }
    let lastTasks = kind === "tasks" ? taskSnapshot() : null;
    function sync(language, updated) {
      const translated = view.locale !== language;
      const changedTitle = ctx.thread.title !== updated.thread.title ||
        ctx.agent.name !== updated.agent.name || ctx.agent.avatar !== updated.agent.avatar;
      const state = kind === "tasks" ? taskSnapshot() : null;
      if (!translated && state === lastTasks && !changedTitle) return;
      if (!translated && tracking) return;
      lastTasks = state;
      Object.assign(ctx, updated);
      const fields = [...content.querySelectorAll("input,.mta-p-select")];
      const focused = document.activeElement;
      const index = fields.indexOf(focused);
      const start = focused?.selectionStart, end = focused?.selectionEnd;
      view.locale = language;
      ({ t, labels, status, relative } = panelCopy(language));
      paint();
      const replacement = content.querySelectorAll("input,.mta-p-select")[index];
      replacement?.focus({ preventScroll: true });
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

    function setSelected(value) {
      if (!selected && !tracking) scroll = content.scrollTop;
      tracking = null;
      selected = value;
      info = false;
      paint(value ? 0 : scroll);
    }

    function header() {
      root.lang = view.locale === "zh" ? "zh-CN" : "en";
      root.setAttribute("aria-label", labels[kind]);
      const source = !selected && group && memory?.groups.find((g) => g.path === group);
      const caption = tracking ? t("Track task", "跟踪任务") : selected ? (kind === "tasks" ? t("Task details", "任务详情") : t("Memory details", "记忆详情")) : labels[kind];
      head.replaceChildren();
      if (selected || tracking) head.append(tool(t("Back to list", "返回列表"), "left", () => setSelected(null)));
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
      if (kind === "memory" && provider) head.append(span("mta-p-provider", provider));
      if (kind === "tasks") head.append(span("mta-p-agent mta-p-clip", ctx.agent.name));
      if (kind === "memory" && memory && !error && !selected && !find && !group && !unreadOnly) {
        head.append(tool(t("Search memories", "搜索记忆"), "search", () => {
          find = true;
          paint(0);
          content.querySelector("input").focus();
        }));
      }
      if (kind !== "tasks") {
        const reload = tool(t("Refresh ", "刷新") + labels[kind], "refresh", () => load(false));
        reload.disabled = loading || (kind === "memory" && !provider);
        head.append(reload);
      }
      const about = tool(t("About ", "关于") + labels[kind], "info", () => {
        info = !info;
        header();
      });
      about.setAttribute("aria-expanded", String(info));
      head.append(about);
      help.hidden = !info;
      if (info) {
        const details = {
          tasks: ctx.agent.tools !== false && api.toolsAvailable?.(ctx.agent) ? t(
            "Ask in chat to track a follow-up, decision or delivery. You can also bookmark a reply. Only you can accept a version. T3 handles tool permissions separately.",
            "在对话中请智能体跟踪后续工作、待决定事项或交付成果，也可以手动跟踪回复。只有你能验收版本，工具授权仍由 T3 处理。") : t(
            "Track replies or create a task for this chat. Attach a newer reply to review it as a new version. Acceptance is a local bookmark only. Tool approvals stay in T3.",
            "可以跟踪回复，也可以为当前对话新建任务。关联新的回复后，可将其作为新版本验收。验收只在本地记录，工具授权仍在 T3 中进行。"),
          memory: t(
            "Each tab shows the five latest changes for this provider. Open an entry or use @ to mark it as read. Right-click a category, a source or the Memory tab to mark all as read. Find older entries under Sources or in search.",
            "每个分类显示当前模型服务商最近的五条变更。打开单条记忆或使用 @ 引用即可标为已读。右键点击分类、来源或记忆标签页可全部标为已读。可在来源中查看或搜索历史记忆。"),
          instructions: t(
            "The agent’s home folder contains these instructions. T3 provides linked folder paths separately. Each provider decides which files it loads and manages its own memory.",
            "这些指引保存在智能体的主文件夹中。T3 另行提供关联文件夹的路径。各模型服务商会自行决定加载哪些文件，并独立管理记忆。"),
        };
        help.replaceChildren(note(details[kind]));
      }
    }

    function paint(top = content.scrollTop) {
      if (!current()) return;
      const home = memory?.groups.find((g) => g.home);
      if (home) home.name = ctx.agent.name;
      if (unreadOnly && !selected && memory && !error && !memory.hasUnread(null, modified)) {
        unreadOnly = false;
        top = 0;
      }
      header();
      footer.replaceChildren();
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
      }
      content.scrollTop = top;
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

    function memoryRow(row) {
      const summary = inlineMarkdown(span("mta-p-summary"), row.title);
      const recent = !group && !find;
      const at = recent ? row.recentAt : row.at;
      const meta = span("mta-p-row mta-p-meta",
        row.unread && span("mta-p-dot"), span("mta-p-clip", row.group.home ? t("Agent", "智能体") : row.group.name),
        at > 0 && span("mta-p-clip", "· " + relative(at, row.detected || at !== row.at)),
        !recent && row.unread && row.modified && t("· Updated", "· 已更新"), pendingBadge(row));
      const open = button(row.title, () => {
        mark(row);
        setSelected(row.id);
      }, "mta-p-item mta-p-grow", summary, meta);
      if (row.pending) open.setAttribute("aria-label", row.title + t(", Pending", "，待整合"));
      return div("mta-p-row mta-p-record", open,
        tool(t("Reference in " + (ctx.thread.title || "this chat"), "在“" + (ctx.thread.title || "当前对话") + "”中引用"), "at", () => referenceMemory(row)));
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
      footer.append(name(ctx.thread.title), action(t("Reference memory", "引用记忆"), "at", true, () => referenceMemory(row)));
      return node("article", "mta-p-reading",
        div("mta-p-row mta-p-meta", badge(group), name(group.name), relative(row.at, row.detected), pendingBadge(row)),
        !excerpt && inlineMarkdown(node("h2"), row.title), body && markdown(body),
        div("mta-p-origin", span("", provider + " · " + (group.home ? t("Agent folder", "主文件夹") : group.name)), node("code", "", row.path)),
        row.pending && note(t("This note is saved locally. It hasn’t appeared in the Codex memory index yet.",
          "这条笔记已保存在本地，暂未在 Codex 记忆索引中找到。")),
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
        if (archive) { archivePage = 0; listHistory(results); }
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

    function tab(label, active, fn, count) {
      const item = button(label, () => {
        const restore = document.activeElement === item;
        fn();
        if (restore) content.querySelector('.mta-p-tab[aria-pressed="true"]')?.focus({ preventScroll: true });
      }, "mta-p-tab", label, count != null && span("", count));
      item.tabIndex = active ? 0 : -1;
      if (count != null) item.setAttribute("aria-label", label + " (" + count + ")");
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
        item.append(span("mta-p-dot"));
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
        note(ctx.thread.provider === "codex" ? t("Grouped by project", "按项目分组")
          : groups.length + t(groups.length === 1 ? " source" : " sources", " 个来源"))));
      let vacant = 0;
      for (const source of groups) {
        const { rows, error } = source;
        if (!source.home && !rows.length && !error) {
          vacant++;
          if (!zeros) continue;
        }
        const unread = rows.filter((row) => row.unread);
        const tag = unread.some((row) => !row.modified) ? t("New", "新增") : t("Updated", "已更新");
        const size = rows.length + t(rows.length === 1 ? " item" : " items", " 条");
        const line = button(source.name, () => openGroup(source.path), "mta-p-source",
          badge(source), name(source.name),
          unread.length > 0 && span("mta-p-fresh", span("mta-p-dot"), tag),
          span("mta-p-count", error ? (rows.length ? size + t(" · Partial", " · 部分可用") : t("Unavailable", "不可用")) : size),
          icon("right"));
        line.title = source.path;
        bindReadMenu(line, { group: source.path });
        out.append(line);
      }
      if (vacant) out.append(link(zeros ? t("Hide empty sources", "隐藏空来源")
        : t("Show " + vacant + " empty " + (vacant === 1 ? "source" : "sources"), "显示 " + vacant + " 个空来源"),
        () => { zeros = !zeros; paint(); }));
    }


    function save(task, change, message) {
      const updated = model.change(ctx, task, change, message);
      if (change === "accept") accepted = updated;
      if (change === "undo" || change === "remove") accepted = null;
      const done = change === "accept" || change === "remove";
      if (!done) category = model.bucket(updated);
      setSelected(done ? null : updated.id);
      api.changed();
    }

    async function track(message, updateId) {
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
      if (tracking && tracking.reply?.id === reply?.id && tracking.reply?.text === reply?.text && !updateId) return;
      if (!tracking && !selected) scroll = content.scrollTop;
      tracking = { reply: !existing && reply ? { id: reply.id, text: reply.text, createdAt: reply.createdAt } : null, updateId };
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

    function trackingForm(tasks) {
      const { reply, updateId } = tracking;
      const input = node("input");
      input.value = tracking.title ?? ctx.thread.title ?? "";
      input.placeholder = t("Task name", "任务名称");
      input.maxLength = 100;
      const form = node("form", "mta-p-form");
      form.id = "mta-track-task";
      const related = tasks.filter((t) => t.threadId === ctx.thread.id);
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
        ["check", t("Review this reply", "验收此回复")], ["ask", status.ask], ["active", t("Track in progress", "标记为进行中")],
      ], reply ? tracking.state : "active");
      const stateField = node("label", "", stateLabel, select);
      const submit = node("button", "mta-p-btn mta-p-primary");
      submit.type = "submit";
      submit.setAttribute("form", form.id);
      const sync = () => {
        tracking.title = input.value;
        tracking.state = select.value;
        tracking.updateId = target.value;
        nameField.hidden = stateField.hidden = !!target.value;
        submit.textContent = target.value ? t("Add version", "添加版本") : t("Track task", "跟踪任务");
        submit.disabled = target.value ? !related.some((task) => task.id === target.value) : !input.value.trim();
      };
      input.addEventListener("input", sync);
      target.addEventListener("change", sync);
      select.addEventListener("change", sync);
      sync();
      form.append(nameField);
      if (reply) form.append(stateField);
      form.append(note(t("Only the task name and links to this chat are saved locally.", "本地只保存任务名称和指向原对话的链接。")),
        div("mta-p-row mta-p-origin-title", reply ? t("Original reply", "原回复") : t("Original chat", "原对话"),
          name(ctx.thread.title || t("Untitled", "未命名"))));
      if (reply) form.append(markdown(reply.text));
      footer.append(button(t("Cancel", "取消"), () => setSelected(null), "mta-p-btn", t("Cancel", "取消")), submit);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!current() || busy || submit.disabled) return;
        try {
          if (reply && !api.messages(ctx.thread.id).some((m) => m.id === reply.id && m.text === reply.text && model.complete(m))) {
            return api.toast(t("This reply changed or is no longer available. Reopen it in the original chat.", "这条回复已更改或不可用。请从原对话重新打开。"));
          }
          if (target.value) save(related.find((t) => t.id === target.value), "link", reply);
          else save({ title: input.value, state: select.value }, "create", reply);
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

    function follow(task, elsewhere) {
      const version = task.versions.length;
      const label = "[" + t("Task", "任务") + (version ? " · v" + version : "") + "] “" + task.title + "”";
      const location = elsewhere ? t(" (from “" + chatTitle(task) + "”)", "（来自“" + chatTitle(task) + "”）") : "";
      const target = !elsewhere && task.state === "done" && api.toolsAvailable?.(ctx.agent) && ctx.agent.tools !== false
        ? " (task_list id=" + task.id + ")" : "";
      return ref(label + location + target, elsewhere ? ctx.thread.id : task.threadId);
    }

    function taskRow(task) {
      const v = task.versions.length;
      const open = button(task.title, () => setSelected(task.id), "mta-p-item mta-p-grow",
        span("mta-p-summary", task.title),
        span("mta-p-row mta-p-meta", span("mta-p-clip", chatTitle(task)), "· " + relative(task.updatedAt) + (v ? " · v" + v : "")));
      const line = div("mta-p-row mta-p-record mta-p-task", open,
        tool(t("Follow up in original chat", "在原对话中追问"), "at", () => follow(task)));
      if (task.state === "check" && !task.manualLink && model.reply(task)) {
        line.append(tool(t("Accept v", "验收 v") + v, "check", () => save(task, "accept"), "mta-p-accept"));
      }
      return line;
    }

    function taskDetail(task) {
      if (!task) return empty(t("This task is no longer tracked.", "已停止跟踪此任务。"));
      const v = task.versions.length;
      const message = model.reply(task);
      const old = task.versions.findLastIndex((version) => version.acceptedAt);
      const origin = button(t("Open original chat", "打开原对话"), () => leave(() => api.openThread(task.threadId)),
        "mta-p-source", icon("message"), name(chatTitle(task)), icon("right"));
      const actions = div("mta-p-row mta-p-actions",
        action(task.state === "ask" ? t("Answer in chat", "在对话中回答") : t("Follow up in chat", "在对话中追问"), "at", false, () => follow(task)));
      const body = node("article", "mta-p-reading",
        div("mta-p-row mta-p-meta", icon("bookmark"), name(model.bucket(task) === "archive" ? t("Archived", "已归档") : status[task.state]),
          relative(task.updatedAt) + (v ? " · v" + v : "")),
        node("h2", "", task.title));
      if (task.note && task.note !== message?.text?.trim()) body.append(note(task.note));
      if (task.manualLink) body.append(hint(t("Select the delivery reply in the original chat to link it.",
        "请在原对话中选择要关联的交付回复。")));
      if (message) body.append(markdown(message.text));
      else if (v) body.append(hint(t("The original reply isn’t loaded or has changed. Open the source chat to check it.", "原回复尚未加载或已变更。请打开原对话进行核对。")));
      else body.append(note(t("Waiting for a linked reply.", "等待关联回复。")));
      if (old >= 0 && old < v - 1) body.append(hint(t(
        "You accepted v" + (old + 1) + ". Review this version separately.",
        "你已验收 v" + (old + 1) + "，当前版本需要单独验收。")));
      if (v > 1) {
        const list = div("mta-p-history");
        list.hidden = true;
        const toggle = link(t("Previous versions", "历史版本"), () => {
          list.hidden = !list.hidden;
          toggle.setAttribute("aria-expanded", String(!list.hidden));
          list.replaceChildren();
          if (list.hidden) return;
          for (let i = v - 2; i >= 0; i--) {
            const version = task.versions[i];
            const reply = model.reply(task, version);
            list.append(div("mta-p-row mta-p-meta", "v" + (i + 1) + " · " + relative(version.at) +
              (version.acceptedAt ? " · " + t("Accepted", "已验收") : "")),
              reply ? markdown(reply.text) : note(t("Original reply unavailable.", "原回复暂不可用。")));
          }
        }, "right");
        toggle.setAttribute("aria-expanded", "false");
        body.append(toggle, list);
      }
      body.append(div("mta-p-reference", note(t("Original chat", "原对话")), origin));
      footer.append(actions);
      if (task.state === "check" && !task.manualLink && message) {
        actions.append(action(t("Accept v", "验收 v") + v, "check", true, () => save(task, "accept")));
        body.append(note(t("Acceptance only records this version. It grants no permissions and runs no commands.", "验收只记录当前版本，不授予权限，也不会执行命令。")));
      }
      if (task.state === "done") {
        actions.append(action(t("Reopen", "重新打开"), "refresh", false, () => save(task, "reopen")));
        body.append(link(t("Undo acceptance", "撤销验收"), () => save(task, "undo")));
      }
      if (task.state === "active" && old >= 0 && old === v - 1)
        body.append(note(t("You accepted this version. New work stays on this task.", "此版本已验收，后续工作会保留在同一任务中。")));
      if (task.state === "ask") actions.append(link(t("Move to active", "移至进行中"), () => save(task, "active")));
      if (task.state === "active" && message && !task.manualLink && old !== v - 1)
        actions.append(link(t("Move to review", "移至待验收"), () => save(task, "review")));
      if (ctx.thread?.id && ctx.thread.id !== task.threadId) {
        body.append(link(t("Reference in “" + ctx.thread.title + "”", "在“" + ctx.thread.title + "”中引用"), () => follow(task, true), "at"));
      }
      if (ctx.thread?.id === task.threadId) {
        const latest = model.latest(ctx.thread.id);
        if (latest && !model.alreadyLinked(ctx, latest) &&
            (!task.versions.length || model.timestamp(latest.createdAt) >= task.versions.at(-1).at)) {
          body.append(link(t("Link latest reply as v", "将最新回复关联为 v") + (v + 1), () => track(latest, task.id), "plus"));
        }
      }
      const remove = link(t("Stop tracking", "停止跟踪"), () => {
        remove.replaceWith(div("mta-p-confirm", note(t("Remove this task? Your chat stays intact.", "移除这项任务？原对话将保留。")),
          div("mta-p-row", link(t("Cancel", "取消"), () => paint()), link(t("Remove task", "移除任务"), () => save(task, "remove")))));
      });
      body.append(remove);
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
      else out.append(...rows.slice(start, end).map(taskRow));
      const prev = tool(t("Previous page", "上一页"), "left", () => { archivePage--; paint(0); });
      const next = tool(t("Next page", "下一页"), "right", () => { archivePage++; paint(0); });
      prev.disabled = !start;
      next.disabled = end >= rows.length;
      footer.replaceChildren(name(rows.length
        ? (start + 1) + "–" + end + " / " + rows.length : t("Archived tasks", "已归档任务")));
      if (rows.length > size) footer.append(prev, next);
    }

    function showTasks() {
      const tasks = model.tasks(ctx);
      lastTasks = taskSnapshot();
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
      if (selected) return content.append(taskDetail(tasks.find((task) => task.id === selected) || prior));
      const tabs = filters(t("Task status", "任务状态"));
      for (const [id, title] of [["inbox", t("Inbox", "收件箱")], ["active", t("Active", "进行中")], ["done", t("Accepted", "已验收")]]) {
        const count = tasks.filter((task) => model.bucket(task) === id).length;
        tabs.append(tab(title, category === id, () => { category = id; paint(0); }, count));
      }
      content.append(tabs);
      if (category === "done") {
        content.append(button(t("Archived tasks", "已归档任务"), () => {
          category = "archive";
          historyError = null;
          search = "";
          archivePage = 0;
          paint(0);
        }, "mta-p-source", icon("clock"), name(t("Archived tasks", "已归档任务")),
        span("mta-p-count", t("After 30 days", "验收满 30 天")), icon("right")));
      }
      const undo = accepted && tasks.find((task) => task.id === accepted.id && model.bucket(task) === "done");
      if (undo) content.append(div("mta-p-row mta-p-undo", icon("check"), name(t("Accepted “", "已验收“") + undo.title + "”"),
        link(t("Undo", "撤销"), () => save(undo, "undo"))));
      const items = tasks.filter((task) => model.bucket(task) === category);
      if (!items.length) content.append(empty(category === "inbox" ? t("No decisions or reviews pending.", "没有待决定或待验收的任务。") :
        category === "done" ? t("No tasks accepted in the last 30 days.", "最近 30 天没有已验收的任务。") : t("No tasks here yet.", "暂无任务。")));
      for (const [id, label] of Object.entries(status)) {
        const section = items.filter((t) => t.state === id);
        if (section.length) content.append(div("mta-p-row mta-p-status " + "mta-p-" + id,
          icon(id === "ask" ? "message" : id === "active" ? "clock" : "todo"), label), ...section.map(taskRow));
      }
      content.append(hint(t("Bookmark a reply to review it later. Link a newer reply to the same task to keep its history.", "将回复加入书签，方便稍后查看。把新回复关联到同一任务，即可保留版本记录。")));
      const latest = model.latest(ctx.thread?.id);
      const fresh = latest && !model.alreadyLinked(ctx, latest);
      const add = action(fresh ? t("Track latest reply", "跟踪最新回复") : t("Track task", "跟踪任务"), "plus", false, () => track());
      add.disabled = !ctx.thread?.id;
      footer.append(name(ctx.thread?.title || t("Open a chat to track tasks", "打开对话以跟踪任务")), add);
    }

    if (kind === "tasks") paint(page.top);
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

  return { render, suspend, destroy, observe, memoryMenu, count: model.count, track: (message) => mounted?.track(message) };
}

module.exports = { createPanels, createPanelModel, panelCopy };
