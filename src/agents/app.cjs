"use strict";

const glyphs = {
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

function chatMenuItems(row, confirmDelete, isMain = false, shortcuts = []) {
  const items = [...shortcuts];
  if (isMain) return items;
  items.push({ id: "main", label: "Make main", separatorBefore: items.length > 0 });
  if (!row.draftId)
    items.push({
      id: "archive",
      label: "Archive",
      separatorBefore: true,
      disabled: !row.canArchive,
    });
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
  const save = api.save;
  api.save = async input => {
    const previous = input.id && api.agents().find(a => a.id === input.id);
    await save(input);
    if (previous && JSON.stringify(previous.excludedFolders ?? []) !== JSON.stringify(input.excludedFolders ?? [])) {
      await bridge.syncFolders(api.agents().find(a => a.id === input.id));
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
  });
  const panels = modules.createPanels(api);
  const surfaces = modules.createSurfaces(api, native, panels, glyphs);
  function attempt(work) {
    return Promise.resolve()
      .then(work)
      .catch((err) => toast(err?.message || "This action is unavailable."));
  }
  async function chat(work) {
    if (pending) return;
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
    const menu = items.map(({ run, ...item }) => ({ ...item, label: t(item.label) }));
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
  function agentMenu(e, b, a, rows) {
    const items = [];
    if (!a.unavailable) {
      items.push({ id: "new", label: "New chat", run: () => chat(() => api.newChat(a.id)) });
      if (rows.some((row) => row.id === a.main))
        items.push({ id: "main", label: "Open main chat", run: () => chat(() => api.openAgent(a.id)) });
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
        { id: "settings", label: "Agent settings", run: () => setup.open(a) }
      );
    }
    items.push({
      id: "remove",
      label: "Remove from Agents",
      separatorBefore: items.length > 0,
      destructive: true,
      run: async () => {
        const question = cn() ? "移除智能体“" + a.name + "”？" : "Remove " + a.name + " from Agents?";
        const detail = t(
          "The agent will leave this sidebar. Its T3 project, chats and files will stay in place."
        );
        const links = api.skills.available(a) ? (cn()
          ? "\n共享技能链接也将移除。原始技能文件会保留。"
          : "\nAny shared skill links will be removed. Original skill files will stay.") : "";
        const ok = await native.readLocalApi().dialogs.confirm(question + "\n" + detail + links, {
          variant: "destructive",
        });
        if (ok && a.environmentId === api.environmentId) {
          await api.skills.remove(a);
          await bridge.disable(a);
          api.remove(a.id);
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
        return api.closeChat(a, row, item.id);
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
  function renderRail(groups, active) {
    const folded = api.store("collapsed") === true;
    const sig = JSON.stringify([locale(), groups, active, folded, Math.floor(Date.now() / 60000)]);
    if (signature === sig) return;
    signature = sig;
    const scroll = rail.scrollTop;
    const focused = rail.contains(document.activeElement) ? document.activeElement.dataset.fold : null;
    rail.setAttribute("aria-label", t("Agents"));
    const cap = el("div", "mta-cap");
    const toggle = button("mta-toggle", t("Agents"), null, () => {
      api.store("collapsed", !folded);
      schedule();
    });
    // Same classes and right-aligned chevron as T3's CollapsibleSectionHeader.
    toggle.className =
      "mta-toggle flex h-8 w-full cursor-pointer items-center gap-2 rounded-md " +
      "text-left text-xs font-medium focus-visible:outline-none focus-visible:ring-2 " +
      "focus-visible:ring-inset focus-visible:ring-ring/70 px-2 text-sidebar-muted-foreground";
    toggle.dataset.fold = "agents";
    toggle.removeAttribute("title");
    toggle.append(el("span", "min-w-0 truncate", t("Agents")), el("span", "flex-1"));
    if (folded) appendSummary(toggle, groups.flatMap(([, rows]) => rows));
    toggle.append(chevron(folded));
    toggle.setAttribute("aria-expanded", String(!folded));
    cap.append(
      toggle,
      button("mta-small", t("New agent"), "plus", () => setup.open())
    );
    rail.replaceChildren(cap);
    if (!folded)
      for (const [a, rows] of groups) {
        const head = el("div", "mta-head");
        const open = button("mta-agent", a.name, null, () => api.patch(a.id, { fold: !a.fold }));
        open.dataset.fold = a.id;
        open.setAttribute("aria-expanded", String(!a.fold));
        open.title = t(a.fold ? "Expand chats" : "Collapse chats");
        open.disabled = !!a.unavailable;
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
              : cn()
              ? total + " 个项目"
              : total + " project" + (total === 1 ? "" : "s")
          )
        );
        open.append(caption);
        if (a.fold) appendSummary(open, rows);
        open.append(chevron(a.fold));
        head.append(open);
        menuButton(head, "mta-small", a.name, (e, b) => agentMenu(e, b, a, rows));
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
          if (!isMain || !t.draftId)
            menuButton(row, "mta-chat-options", t.title, (e, b) => threadMenu(e, b, a, t));
          list.append(row);
        }
        rail.append(list);
      }
    if (focused)
      rail.querySelector('[data-fold="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
    rail.scrollTop = scroll;
    if (active && rail.isConnected) {
      const row = rail.querySelector('[aria-current="page"]');
      if (row && row.offsetTop + row.offsetHeight > scroll + rail.clientHeight)
        rail.scrollTop = row.offsetTop + row.offsetHeight - rail.clientHeight;
    }
  }
  // Keep tasks opt-in. Virtualized rows may remount or move while a new
  // response streams. Resolve the message against the current chat on click.
  function bookmarks(ctx) {
    for (const item of document.querySelectorAll(".mta-bookmark")) {
      if (!ctx || item.dataset.thread !== ctx.thread.id || item.dataset.locale !== locale())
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
          .find((m) => m.id === row.dataset.messageId && m.role === "assistant");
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
      bridge.observe(ctx);
      renderRail(groups, active);
      const grouped = groupedChatKeys(groups);
      native.navigation.publish(groups, api.store("collapsed") === true, grouped, rail);
      compactSidebar(grouped);
      bookmarks(ctx);
      surfaces.sync(ctx, groups);
    } catch (err) {
      console.error("Unable to render Agents", err);
    }
  }
  let ready = false;
  function connect(next) {
    const previous = ui;
    ui = next;
    if (!ready) {
      ready = true;
      const watch = (atom) => native.registry.subscribe(atom, schedule);
      native.registry.subscribe(native.projectAtoms.projectsAtom, () => {
        schedule();
        setup.refresh();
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
          if (e.target.matches('[data-app-sidebar] input,[data-sidebar="sidebar"] input')) schedule();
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
                n.nodeType === 1 &&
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
module.exports = { install, groupedChatKeys, chatMenuItems };
