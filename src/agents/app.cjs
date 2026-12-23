"use strict";

const glyphs = {
  home: "m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z",
  topic: "M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M18 3a2.1 2.1 0 0 1 3 3l-9 9-4 1 1-4z",
  back: "M9 5 2 12l7 7M2 12h13q6 0 6 6",
  history: "M3 11a9 9 0 1 1 2 7M3 4v7h7M12 7v6l4 2",
  chat: "M3 5q0-2 2-2h14q2 0 2 2v11q0 2-2 2H9l-6 4z",
  down: "m6 9 6 6 6-6",
  plus: "M5 12h14M12 5v14",
  more: "M5 12h.1 M12 12h.1 M19 12h.1",
  bookmark: "M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4z",
  tasks: "m9 11 3 3L22 4M21 12a9 9 0 1 1-6-8.5",
  book: "M12 6C9 4 6 4 2 4V19C6 19 9 19 12 21C15 19 18 19 22 19V4C18 4 15 4 12 6V21",
  claude: "M12 2v20M2 12h20M7 3l10 18M3 7l18 10M17 3 7 21M21 7 3 17",
  codex:
    "M12 4a5 5 0 0 1 8 4l-8 5-4-2V5a5 5 0 0 1 8-2M8 5a5 5 0 0 0-5 7l8 5 5-3V8l-4-2-4 2M3 12a5 5 0 0 0 5 7 5 5 0 0 0 8 2 5 5 0 0 0 5-8 5 5 0 0 0-1-5M8 19l8-5M16 21v-7M4 9l4 2",
};
function el(tag, cls, text) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "mta-i mta-i-" + name);
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", glyphs[name] ?? glyphs.chat);
  svg.append(path);
  return svg;
}
function age(date, zh) {
  const m = Math.floor((Date.now() - Date.parse(date)) / 60000);
  if (!Number.isFinite(m)) return "";
  if (zh)
    return m < 1
      ? "刚刚"
      : m < 60
      ? m + "分"
      : m < 1440
      ? Math.floor(m / 60) + "时"
      : Math.floor(m / 1440) + "天";
  return m < 1
    ? "now"
    : m < 60
    ? m + "m"
    : m < 1440
    ? Math.floor(m / 60) + "h"
    : Math.floor(m / 1440) + "d";
}

// A collapsed group still owns its chats. Keep work with pending input and
// T3's other dedicated shelves reachable even when the group is closed.
function groupedChatKeys(groups) {
  const keys = new Set();
  for (const [agent, rows] of groups) {
    for (const item of rows) {
      if (item.running || item.pending || (item.signal && item.signal.kind !== "done")) continue;
      keys.add(item.draftId ? "draft:" + item.draftId : agent.environmentId + ":" + item.id);
    }
  }
  return keys;
}

// Only the sidebar hides closed chats. Keep complete groups for Home,
// task reports, pins and the native search, even while history is folded.
function railGroups(groups, active) {
  const visible = [], navigation = [];
  for (const [agent, rows] of groups) {
    const closed = new Set(agent.closedChats);
    const hidden = [], shown = [];
    for (const row of rows) {
      const hide = closed.has(row.id) && row.id !== agent.main && row.id !== active &&
        !row.running && !row.pending && !row.signal;
      (hide ? hidden : shown).push(row);
    }
    visible.push([agent, shown, hidden]);
    navigation.push([agent, shown]);
    if (hidden.length) navigation.push([{ ...agent, fold: true }, hidden]);
  }
  return { visible, navigation };
}

function homeShortcut(event) {
  if (!event.ctrlKey || !event.altKey || event.metaKey || event.defaultPrevented ||
      event.repeat || event.isComposing || event.getModifierState?.("AltGraph") ||
      event.key?.toLowerCase() !== "h" ||
      event.target?.closest?.("dialog,[role=dialog],[role=menu],[data-terminal-owner],[data-side-chat-pane]"))
    return null;
  return event.shiftKey ? "topic" : "main";
}

function chatMenuItems(row, confirmDelete, isMain = false, shortcuts = []) {
  const items = [...shortcuts];
  if (isMain) {
    items.push({ id: "close", label: "Close main chat", disabled: !row.canClose, separatorBefore: items.length > 0 });
  } else {
    items.push({ id: "main", label: "Make main", disabled: row.canOperate === false, separatorBefore: items.length > 0 });
  }
  if (!row.draftId)
    items.push({
      id: "archive",
      label: "Archive",
      separatorBefore: true,
      disabled: !row.canArchive,
    });
  if (isMain) return items;
  items.push({
    id: "delete",
    label: confirmDelete ? "Delete…" : "Delete",
    destructive: true,
    separatorBefore: true,
    disabled: !row.canDelete,
  });
  return items;
}

function install(native, modules) {
  let ui,
    frame,
    pending = false,
    signature,
    lastActive,
    origin,
    opener;
  const rail = el("section", "mta-rail");
  const locale = () => modules.language(document.documentElement.lang);
  const cn = () => locale() === "zh";
  const t = (text) => modules.translate(text, locale());
  const optionsLabel = (name) => name + (cn() ? " 的选项" : " options");
  function toast(message) {
    if (message) native.toastManager.add({ type: "warning", title: t(message) });
  }
  function schedule() {
    if (!frame && ui) frame = requestAnimationFrame(render);
  }
  const api = modules.createData(
    { ...native, translate: t },
    () => ui,
    schedule,
    toast,
    modules
  );
  Object.assign(api, { locale, translate: t });
  const bridge = modules.createBridge(api, native, modules);
  api.skills = modules.createProjectSkills(api, native);
  api.skillNotice = count => native.toastManager.add({ type: "success",
    title: cn() ? "已同步项目技能 · " + count : "Project skills synced · " + count });
  function rememberProject() {
    const source = api.shownRef();
    if (source && !api.current()) origin = source;
  }
  let creating = false;
  const save = api.save;
  api.save = async input => {
    if (!input.id) {
      rememberProject();
      creating = true;
      try {
        return await save(input);
      } finally {
        creating = false;
      }
    }
    const previous = api.agents().find(a => a.id === input.id);
    await save(input);
    const updated = previous && api.agents().find(a => a.id === input.id);
    if (updated && JSON.stringify(previous.excludedFolders) !== JSON.stringify(updated.excludedFolders)) {
      await bridge.syncFolders(updated);
    }
  };
  api.taskActivity = modules.createTaskActivity(native, schedule, modules);
  api.taskTrial = modules.createTaskTrial(native, modules);
  api.taskReplies = modules.createTaskReplies(native, api);
  api.taskChanged = bridge.record;
  api.taskHistory = bridge;
  api.taskRules = modules;
  api.memoryReference = bridge.referenceId;
  const setup = modules.createSetup(api);
  Object.assign(api, {
    avatar: setup.avatar,
    projectMark: setup.projectMark,
    railIcon: icon,
    sidebarThreads: (a) => api.threads(a, (row) => modules.chatSignal(native.sidebar, row, ui.gt, t)),
    signalBadge: modules.signalBadge,
    startTaskDrag: (event, task, insert) => modules.startTaskDrag(native.sidebar, event, task, insert),
    signalSummary: (rows) => modules.signalSummary(rows, t),
    age: (date) => age(date, cn()),
    popup,
    undoNotice(title, undo) {
      const id = native.toastManager.add({
        type: "success", title, timeout: 7000,
        actionProps: {
          "data-mta-memory-undo": "",
          children: cn() ? "撤销" : "Undo",
          onClick: () => {
            native.toastManager.close(id);
            attempt(undo);
          },
        },
      });
    },
    changed: schedule,
    close: (reason) => surfaces.close(reason),
    // A notification may outlive the originating chat. Revalidate its
    // owner before navigation and again before selecting the pin.
    async openTasks(owner, target) {
      const same = a => a && !a.unavailable && a.id === owner.id && a.environmentId === owner.environmentId &&
        a.projectId === owner.projectId && a.path === owner.path;
      if (!api.agents().some(same)) throw new Error("This agent has been removed.");
      if (!same(api.current()?.agent)) await visit(owner);
      const ctx = api.current();
      if (!same(ctx?.agent)) throw new Error("Chat changed.");
      ui.mobile(false);
      surfaces.show("tasks", null, ctx.environmentId + ":" + ctx.thread.id, target);
    },
  });
  const home = modules.createHome?.(api, native, modules);
  const panels = modules.createPanels(api);
  const surfaces = modules.createSurfaces(api, native, panels, glyphs);
  function attempt(work) {
    return Promise.resolve()
      .then(work)
      .catch((err) => toast(err?.message || "This action is unavailable."));
  }
  async function chat(work) {
    if (pending) return;
    rememberProject();
    pending = true;
    try {
      await work();
    } finally {
      pending = false;
      schedule();
    }
  }
  function button(cls, label, glyph, action) {
    const node = el("button", "mta-btn " + cls);
    node.type = "button";
    node.title = label;
    node.setAttribute("aria-label", label);
    if (glyph) node.append(icon(glyph));
    node.addEventListener("click", (e) => {
      e.stopPropagation();
      attempt(() => action(e, node));
    });
    return node;
  }
  // T3 renders this menu in Electron on Windows and in its shared menu host on
  // the web. Send plain descriptors only. Callbacks stay in this window.
  async function popup(e, trigger, agent, items) {
    const keyboard = e.type === "keydown" || (e.type === "click" ? !e.detail : e.button === -1);
    const bounds = trigger.getBoundingClientRect();
    const anchor = keyboard
      ? { x: Math.round(bounds.left), y: Math.round(bounds.bottom) }
      : { x: e.clientX, y: e.clientY };
    const menu = items.map(({ run, literal, ...item }) => ({ ...item, label: literal ? item.label : t(item.label) }));
    const source = keyboard ? "keyboard" : "mouse";
    opener = trigger;
    trigger.setAttribute("aria-expanded", "true");
    let selected;
    try {
      selected = await native.readLocalApi().contextMenu.show(menu, anchor, source, { minWidth: 176 });
    } finally {
      trigger.setAttribute("aria-expanded", "false");
      if (opener === trigger) opener = null;
    }
    const item = items.find((entry) => entry.id === selected && !entry.disabled);
    if (!item) return;
    if (agent.environmentId !== api.environmentId)
      throw new Error("Environment changed. Reopen this view.");
    return item.run();
  }
  function menuButton(row, cls, title, open) {
    const more = button(cls, optionsLabel(title), "more", open);
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    const request = (e) => {
      e.preventDefault();
      e.stopPropagation();
      attempt(() => open(e, more));
    };
    row.addEventListener("contextmenu", request);
    row.addEventListener("keydown", (e) => {
      if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) request(e);
    });
    row.append(more);
  }
  function visit(a, topic = false) {
    if (a.environmentId !== api.environmentId) throw new Error("Environment changed. Reopen this view.");
    return chat(() => topic ? api.newChat(a.id) : api.openAgent(a.id));
  }
  function quick(e, button, topic = false) {
    const agents = api.agents();
    if (!agents.length) return setup.open();
    const current = api.current()?.agent;
    if (current || agents.length === 1) return visit(current ?? agents[0], topic);
    // With multiple Homes, never guess between personal and work from a
    // project name, folder or an unrelated chat opened in another window.
    const choices = agents.map(a => ({
      id: a.id, label: a.name, literal: true, disabled: !!a.unavailable || (topic && !api.canOperate()),
      run: () => visit(a, topic),
    }));
    return popup(e, button, agents[0], choices);
  }
  function history(e, b, a, rows) {
    const byId = new Map(rows.map(row => [row.id, row]));
    const items = a.closedChats.slice().reverse().map(id => byId.get(id)).filter(Boolean).map(row => ({
      id: row.id, label: [row.title, row.draftId && t("Draft"), age(row.time, cn())].filter(Boolean).join(" · "),
      literal: true,
      run: () => chat(() => api.openThread(row.id)),
    }));
    return popup(e, b, a, items);
  }
  function agentMenu(e, b, a, rows) {
    const items = [];
    if (!a.unavailable) {
      const hasMain = rows.some(row => row.id === a.main);
      items.push(
        { id: "main", label: hasMain ? "Open main chat" : "Start main chat", disabled: !hasMain && !api.canOperate(),
          run: () => visit(a) },
        { id: "new", label: "New topic", disabled: !api.canOperate(), run: () => visit(a, true) },
        { id: "archive", label: "Archived chats…", run: () => api.openArchive() }
      );
      items.push(
        {
          id: "instructions",
          label: "AGENTS.md",
          separatorBefore: true,
          run: async () => {
            if (api.current()?.agent.id !== a.id) await chat(() => api.openAgent(a.id));
            if (api.current()?.agent.id === a.id) {
              ui.mobile(false);
              surfaces.show("instructions");
            }
          },
        },
        { id: "folder", label: "Open folder", run: () => api.openFolder(a) },
        { id: "settings", label: "Home Agent settings", disabled: !api.canOperate(), run: () => setup.open(a) }
      );
    }
    items.push({
      id: "remove",
      label: "Remove Home Agent",
      disabled: !api.canOperate(),
      separatorBefore: items.length > 0,
      destructive: true,
      run: async () => {
        const question = cn() ? "移除 Home Agent“" + a.name + "”？" : "Remove Home Agent “" + a.name + "”?";
        const detail = t(
          "The agent will leave this sidebar. Its T3 project, chats and files will stay in place."
        );
        const links = api.skills.available(a) ? (cn()
          ? "\n共享技能链接也将移除。原始技能文件会保留。"
          : "\nAny shared skill links will be removed. Original skill files will stay.") : "";
        const ok = await native.readLocalApi().dialogs.confirm(question + "\n" + detail + links, {
          variant: "destructive",
        });
        if (ok && a.environmentId === api.environmentId && api.canOperate()) {
          const latest = api.agents().find(item => item.id === a.id);
          if (!latest || latest.projectId !== a.projectId || latest.path !== a.path)
            throw new Error("Reopen agent settings.");
          a = latest;
          await home?.disable(a);
          await api.skills.remove(a);
          await bridge.disable(a);
          if (a.environmentId === api.environmentId && api.canOperate()) api.remove(a.id);
        }
      },
    });
    return popup(e, b, a, items);
  }
  function threadMenu(e, b, a, row) {
    const shortcuts = () => modules.chatShortcuts(native, api, a, row);
    const items = chatMenuItems(row, ui.confirmDelete !== false, a.main === row.id, shortcuts()).map((item) => ({
      ...item,
      run() {
        if (["pin", "unpin", "unread"].includes(item.id)) {
          if (!shortcuts().some(next => next.id === item.id && !next.disabled))
            throw new Error("Chat changed.");
          return ui[item.id]({ environmentId: a.environmentId, threadId: row.id });
        }
        if (item.id === "main") return api.makeMain(a, row.id);
        return chat(() => api.closeChat(a, row, item.id));
      },
    }));
    if (items.length) return popup(e, b, a, items);
  }
  function chevron(folded) {
    const node = icon("down");
    node.classList.add("mta-chevron", "transition-transform");
    if (folded) node.classList.add("-rotate-90");
    return node;
  }
  function appendSummary(button, rows) {
    const summary = api.signalSummary(rows);
    if (!summary) return;
    button.append(summary);
    button.setAttribute("aria-label", button.getAttribute("aria-label") + " · " + summary.title);
  }
  function renderRail(groups, active, ctx) {
    const folded = api.store("collapsed") === true;
    const writable = api.canOperate();
    const back = ctx && origin;
    const sig = JSON.stringify([locale(), groups, active, folded, writable, back, Math.floor(Date.now() / 60000)]);
    if (signature === sig) return;
    signature = sig;
    const scroll = rail.scrollTop;
    const focused = rail.contains(document.activeElement) ? document.activeElement.getAttribute("data-fold") : null;
    rail.setAttribute("aria-label", "Home Agent");
    const cap = el("div", "mta-cap");
    const shortcut = (cls, label, glyph, keys, action) => {
      const control = button(cls, label + " · " + keys, glyph, action);
      control.setAttribute("aria-keyshortcuts", keys.replace("Ctrl", "Control"));
      control.dataset.fold = cls;
      if (groups.length > 1 && !ctx) control.setAttribute("aria-haspopup", "menu");
      return control;
    };
    const destination = ctx?.agent.name ?? (groups.length === 1 ? groups[0][0].name : null);
    const hint = destination ? " · " + destination : "";
    const open = shortcut("mta-home", t(groups.length ? "Go to Home Agent" : "New Home Agent") + hint,
      "home", "Ctrl+Alt+H", quick);
    open.disabled = !groups.length && !writable;
    open.append(el("span", "mta-clip", "Home Agent"));
    if (folded) appendSummary(open, groups.flatMap(([, rows]) => rows));
    cap.append(open);
    if (back) {
      const goBack = button("mta-small mta-back", t("Back to project chat"), "back",
        () => chat(() => api.openSource(back.threadId, back.environmentId)));
      cap.append(goBack);
    }
    if (groups.length) {
      const topic = shortcut("mta-topic", t("New topic") + hint, "topic", "Ctrl+Alt+Shift+H",
        (e, b) => quick(e, b, true));
      topic.disabled = !writable;
      cap.append(topic);
    }
    const add = button("mta-small mta-add-home", t("New Home Agent"), "plus", () => setup.open());
    add.disabled = !writable;
    cap.append(add);
    if (groups.length) {
      const toggle = button("mta-small mta-toggle", t(folded ? "Expand Homes" : "Collapse Homes"), null, () => {
        api.store("collapsed", !folded);
        schedule();
      });
      toggle.dataset.fold = "agents";
      toggle.append(chevron(folded));
      toggle.setAttribute("aria-expanded", String(!folded));
      cap.append(toggle);
    }
    rail.replaceChildren(cap);
    if (!folded)
      for (const [a, rows, closed] of groups) {
        const head = el("div", "mta-head");
        head.dataset.homeId = a.id;
        const open = button("mta-agent", t("Open main chat") + " · " + a.name, null, () => visit(a));
        open.dataset.fold = "open-" + a.id;
        open.disabled = !!a.unavailable || (!writable && !rows.some(row => row.id === a.main));
        open.innerHTML = setup.avatar(a.avatar);
        const caption = el("span", "mta-caption");
        const total = a.folders.length + (a.existing ? 1 : 0);
        caption.append(
          el("strong", "mta-clip", a.name),
          el(
            "small",
            "",
            a.unavailable
              ? t("Project unavailable")
              : !total
              ? t("Home only")
              : cn()
              ? total + " 个项目"
              : total + " project" + (total === 1 ? "" : "s")
          )
        );
        open.append(caption);
        if (a.fold) appendSummary(open, rows);
        head.append(open);
        menuButton(head, "mta-small mta-home-options", a.name, (e, b) => agentMenu(e, b, a, rows));
        const fold = button("mta-small mta-fold", t(a.fold ? "Expand chats" : "Collapse chats") + " · " + a.name,
          null, () => api.patch(a.id, { fold: !a.fold }));
        fold.dataset.fold = a.id;
        fold.setAttribute("aria-expanded", String(!a.fold));
        fold.append(chevron(a.fold));
        fold.disabled = !!a.unavailable;
        head.append(fold);
        rail.append(head);
        if (a.fold) continue;
        const list = el("div", "mta-chats");
        for (const t of rows) {
          const isMain = t.id === a.main;
          const row = el("div", "mta-chat-row");
          const main = button("mta-chat", t.title, null, () => chat(() => api.openThread(t.id)));
          main.dataset.thread = t.id;
          if (!t.draftId) main.addEventListener("pointerdown", (event) =>
            modules.startChatDrag(native.sidebar, event, api, a, t));
          if (active === t.id) main.setAttribute("aria-current", "page");
          main.append(icon(t.provider), el("span", "mta-clip", t.title));
          if (t.signal) {
            main.title = t.title + " · " + t.signal.label;
            main.setAttribute("aria-label", main.title);
            main.append(api.signalBadge(t.signal));
          }
          if (isMain) main.append(el("small", "mta-main", api.translate("main")));
          main.append(el("small", "mta-when", t.draftId ? api.translate("Draft") : age(t.time, cn())));
          row.append(main);
          menuButton(row, "mta-chat-options", t.title, (e, b) => threadMenu(e, b, a, t));
          list.append(row);
        }
        if (closed.length) {
          const label = t("Closed chats") + " · " + closed.length;
          const restore = button("mta-history", label, "history", (e, b) => history(e, b, a, closed));
          restore.setAttribute("aria-haspopup", "menu");
          restore.append(el("span", "mta-clip", label));
          list.append(restore);
        }
        rail.append(list);
      }
    if (focused)
      rail.querySelector('[data-fold="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
    rail.scrollTop = scroll;
    const reveal = active && active !== lastActive;
    lastActive = folded ? null : active;
    if (reveal && rail.isConnected) {
      const row = rail.querySelector('[aria-current="page"]');
      if (row && rail.clientHeight) {
        const bounds = row.getBoundingClientRect();
        const bottom = rail.getBoundingClientRect().bottom;
        const top = cap.getBoundingClientRect().bottom;
        if (bounds.bottom > bottom) rail.scrollTop += bounds.bottom - bottom;
        else if (bounds.top < top) rail.scrollTop -= top - bounds.top;
      }
    }
  }
  // Keep tasks opt-in. Virtualized rows may remount or move while a new
  // response streams. Resolve the message against the current chat on click.
  function bookmarks(ctx) {
    for (const item of document.querySelectorAll(".mta-bookmark")) {
      if (!ctx || item.getAttribute("data-thread") !== ctx.thread.id || item.getAttribute("data-locale") !== locale())
        item.remove();
    }
    if (!ctx || ctx.thread.draftId) return;
    const selector =
      '[data-message-role="assistant"][data-message-id], [data-timeline-row-kind="assistant-meta"][data-message-id]';
    for (const row of document.querySelectorAll(selector)) {
      const time = row.querySelector("p.tabular-nums");
      if (
        !time ||
        !time.parentElement.classList.contains("tabular-nums") ||
        time.parentElement.querySelector(".mta-bookmark")
      )
        continue;
      const btn = button("mta-bookmark", t("Track as task"), "bookmark", () => {
        if (api.current()?.thread.id !== ctx.thread.id) return toast("Chat changed.");
        const message = api
          .messages(ctx.thread.id)
          .find((m) => m.id === row.getAttribute("data-message-id") && m.role === "assistant");
        if (message) surfaces.show("tasks", message);
      });
      btn.dataset.thread = ctx.thread.id;
      btn.dataset.locale = locale();
      time.before(btn);
    }
  }

  // Search still exposes the original T3 menus and native rows.
  function compactSidebar(grouped) {
    const sidebar = rail.closest('[data-app-sidebar],[data-sidebar="sidebar"]');
    if (!sidebar) return;
    const searching = !native.navigation.listVisible();
    rail.hidden = searching;
    for (const row of sidebar.querySelectorAll("[data-sidebar-row]")) {
      const li = row.closest("li");
      if (!li) continue;
      const key = row.dataset.sidebarRow;
      const hide =
        !searching && grouped.has(key) &&
        (key.startsWith("draft:") || li.dataset.sidebarSection === "active");
      if (li.hasAttribute("data-mta-duplicate") !== hide) li.toggleAttribute("data-mta-duplicate", hide);
    }
  }

  let lastExclusions = new Map();
  function render() {
    frame = 0;
    try {
      const section = document.querySelector(
        '[data-app-sidebar] [data-sidebar="group"], [data-sidebar="sidebar"] [data-sidebar="group"]'
      );
      if (section && rail.parentNode !== section.parentElement) section.after(rail);
      const groups = api.agents().map((a) => [a, api.sidebarThreads(a)]);
      const active = api.activeId(),
        ctx = api.current();
      const source = api.shownRef();
      if (!ctx && source && !pending && !creating &&
          !groups.some(([a]) => a.environmentId === source.environmentId && a.chats.includes(source.threadId)))
        origin = source;
      lastExclusions = new Map(groups.map(([a]) => [a.id, JSON.stringify(a.excludedFolders)]));
      bridge.observe(ctx);
      const { visible, navigation } = railGroups(groups, active);
      renderRail(visible, active, ctx);
      const grouped = groupedChatKeys(groups);
      native.navigation.publish(navigation, api.store("collapsed") === true, grouped, rail);
      compactSidebar(grouped);
      bookmarks(ctx);
      home?.sync(ctx, groups, rail);
      surfaces.sync(ctx, groups);
    } catch (err) {
      console.error("Unable to render Home Agent", err);
    }
  }
  let ready = false;
  function connect(next) {
    const previous = ui;
    if (previous && previous.environmentId !== next.environmentId) {
      origin = null;
      lastExclusions.clear();
    }
    ui = next;
    if (!ready) {
      ready = true;
      const watch = (atom) => native.registry.subscribe(atom, schedule);
      native.registry.subscribe(native.projectAtoms.projectsAtom, () => {
        schedule();
        setup.refresh();
        // A repository can appear during an active turn. Refresh that Home's
        // running grants too, without granting any newly discovered project.
        if (api.canOperate()) for (const a of api.agents()) {
          if (!a.unavailable && a.includedFolders && lastExclusions.has(a.id) &&
              lastExclusions.get(a.id) !== JSON.stringify(a.excludedFolders))
            attempt(() => bridge.syncFolders(a));
        }
      });
      watch(native.shells.threadShellsAtom);
      native.sidebar.visits.subscribe((next, prev) => {
        if (next.threadLastVisitedAtById !== prev.threadLastVisitedAtById) schedule();
      });
      watch(native.present.providersByEnvironmentAtom);
      watch(native.present.serverConfigsAtom);
      native.drafts.subscribe((s, b) => {
        if (
          s.draftThreadsByThreadKey !== b.draftThreadsByThreadKey ||
          s.draftsByThreadKey !== b.draftsByThreadKey ||
          s.sendingDraftsByThreadKey !== b.sendingDraftsByThreadKey
        )
          schedule();
      });
      document.addEventListener("keydown", event => {
        const kind = homeShortcut(event);
        if (!kind || opener || document.querySelector('dialog[open],[aria-modal="true"],[role="menu"]')) return;
        const topic = kind === "topic";
        const trigger = rail.querySelector(topic ? ".mta-topic" : ".mta-home") ?? rail;
        if (trigger.disabled || (!api.canOperate() && (topic || !api.agents().length))) return;
        event.preventDefault();
        event.stopPropagation();
        attempt(() => quick(event, trigger, topic));
      });
      document.addEventListener("visibilitychange", schedule);
      window.addEventListener("storage", (e) => {
        if (e.key?.startsWith("my-t3:agents:v1:")) schedule();
      });
      new MutationObserver(schedule).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["lang"],
      });
      document.addEventListener(
        "input",
        (e) => {
          if (e.target instanceof Element && e.target.matches('[data-app-sidebar] input,[data-sidebar="sidebar"] input')) schedule();
        },
        true
      );
      // Keep relative times current even when there are no running turns.
      setInterval(() => {
        if (!document.hidden && !opener && rail.isConnected) schedule();
      }, 60000);
      // Sidebar and virtualized conversation rows can remount without a route change.
      new MutationObserver((records) => {
        if (
          records.some((rec) =>
            [...rec.addedNodes].some(
              (n) =>
                n instanceof Element &&
                !n.closest(".mta-rail,.mta-host") &&
                (n.matches(
                  "[data-app-sidebar],[data-sidebar-row],[data-message-id],p.tabular-nums"
                ) ||
                  n.querySelector(
                    "[data-app-sidebar],[data-sidebar-row],[data-message-id],p.tabular-nums"
                  ))
            )
          )
        )
          schedule();
      }).observe(document.body, { childList: true, subtree: true });
    } else if (previous.target !== next.target || previous.environmentId !== next.environmentId) {
      // The sidebar connects in a layout effect. Hand off the pin before
      // paint, so the destination's previous native pane needn't flash first.
      // The scheduled render still handles late drafts and changing membership.
      try {
        const id = api.activeId(), key = id && next.environmentId + ":" + id;
        const page = surfaces.get();
        if (page?.key !== key && (page || native.pins.keys.has(key))) surfaces.sync(api.current());
      } catch (err) {
        console.error("Unable to switch Agent panels", err);
      }
    }
    schedule();
  }
  const { Scope, Tabs, Body } = surfaces;
  return { connect, Scope, Tabs, Body, catalog: api.skills.catalog,
    prepareTurn: async target => bridge.prepareTurn(await api.skills.prepare(target)) };
}
module.exports = { install, groupedChatKeys, chatMenuItems, homeShortcut, railGroups };
