"use strict";

function scopeOf(ctx) {
  return ctx && ctx.environmentId + ":" + ctx.thread.id;
}

// Only the two pins travel between an Agent's chats in this window. The
// selection scope, native surfaces and panel width always belong to T3.
const ownerOf = (agent, environmentId = agent.environmentId) => JSON.stringify([environmentId, agent.id]);

function createSurfaceState(api, native, panels) {
  const listeners = new Set();
  const desks = new Map();
  let desk, revisions;
  let snapshot = null, mounted = null, bookmark = null, reader = null;
  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  function display() {
    if (!mounted || mounted.key !== snapshot?.key || mounted.kind !== snapshot.kind ||
        scopeOf(api.current()) !== mounted.key) return;
    panels.render(mounted.node, mounted.kind, desk.reading);
    if (bookmark && mounted.kind === "tasks") {
      const { message, work } = bookmark;
      bookmark = null;
      if (work) panels.openWork(work);
      else panels.track(message);
    }
  }
  function mount(view) {
    if (!snapshot || view.key !== snapshot.key || view.kind !== snapshot.kind) return;
    mounted = view;
    desk.obscures = view.obscuresChat;
    display();
    return () => {
      if (mounted !== view) return;
      panels.suspend();
      mounted = null;
    };
  }

  function enter(ctx, key, right) {
    const rows = right?.byThreadKey, actions = right?.userActionRevisionByThreadKey;
    if (snapshot) {
      const old = rows?.[snapshot.key];
      // Closing the last pin can remove the entire native row. An untouched
      // empty chat, on the other hand, has no visibility preference to pass on.
      if (snapshot.kind === "instructions" || old?.activeSurfaceId != null) desk.open = null;
      else if (old?.isOpen) desk.open = !desk.obscures && !old.maximized;
      else if (old || actions?.[snapshot.key] || desk.open != null) desk.open = false;
      panels.destroy(true);
      mounted = bookmark = reader = null;
    }
    desk = null;
    if (!ctx) return;
    const owner = ownerOf(ctx.agent, ctx.environmentId);
    desk = desks.get(owner);
    if (!desk) {
      desk = { kind: "tasks", reading: {} };
      desks.set(owner, desk);
    }
    // A file, side chat, etc. opened explicitly during navigation wins.
    // Do this once at the boundary, never on a subsequent unread/route refresh.
    if (!rows || desk.open == null || actions?.[key] !== revisions?.[key]) return;
    const ref = { environmentId: ctx.environmentId, threadId: ctx.thread.id };
    const target = rows[key];
    if (target?.maximized) right.setMaximized(ref, false);
    // T3's toolbar reopens the last selection. Pick the pin even when
    // collapsed so reopening never lands on an unrelated native tab.
    if (!!target?.isOpen !== desk.open || target?.activeSurfaceId != null)
      right.show(ref, true, desk.open);
  }

  function sync(ctx, groups) {
    if (groups) {
      const keys = native.pins.keys, owners = new Set();
      keys.clear();
      for (const [agent, rows] of groups) {
        owners.add(ownerOf(agent));
        for (const row of rows) keys.add(agent.environmentId + ":" + row.id);
      }
      for (const id of desks.keys()) if (!owners.has(id)) desks.delete(id);
    }
    const key = scopeOf(ctx);
    if ((snapshot?.key ?? null) !== key || snapshot?.agent !== ctx?.agent.id)
      enter(ctx, key, native.right?.getState());
    revisions = native.right?.getState().userActionRevisionByThreadKey;
    const unread = panels.observe(ctx);
    let next = null;
    if (ctx) {
      next = {
        key, agent: ctx.agent.id,
        kind: reader === key ? "instructions" : desk.kind,
        locale: api.locale(), count: panels.count(), unread, taskUnread: panels.taskUnread?.(),
      };
    }
    if (snapshot?.key !== next?.key || snapshot?.agent !== next?.agent ||
        snapshot?.kind !== next?.kind || snapshot?.locale !== next?.locale ||
        snapshot?.count !== next?.count || snapshot?.unread !== next?.unread || snapshot?.taskUnread !== next?.taskUnread) {
      snapshot = next;
      for (const notify of listeners) notify();
    }
    display();
  }

  function show(kind, message, expected, work) {
    const ctx = api.current(), key = scopeOf(ctx);
    if (!ctx || (expected && key !== expected)) return;
    if (snapshot?.key !== key || snapshot.agent !== ctx.agent.id) sync(ctx);
    reader = kind === "instructions" ? key : null;
    if (!reader) desk.kind = kind;
    sync(ctx);
    bookmark = message || work ? { message, work } : null;
    native.right.getState().show({ environmentId: ctx.environmentId, threadId: ctx.thread.id }, true);
    if (bookmark) display();
  }

  // The document reader is temporary. Edit hands the file to T3, leaving
  // that surface selected. A reference only dismisses an obscuring panel.
  function close(reason) {
    const ctx = api.current(), key = scopeOf(ctx);
    if (!ctx || key !== snapshot?.key) return;
    if (reason === "chat") {
      if (mounted?.obscuresChat)
        native.right.getState().close({ environmentId: ctx.environmentId, threadId: ctx.thread.id });
      return;
    }
    reader = null;
    sync(ctx);
  }
  return { show, close, sync, mount, subscribe, get: () => snapshot };
}

// Keep the existing density thresholds, but never leave a scrolling strip
// on the first row. Its intrinsic width is independent of the scroll arrows.
function pinLayout(available, count, reader, fits = () => true) {
  const space = available - (reader ? 50 : 0);
  if (space < (count ? 156 : 94)) return "stack";
  if (space >= (count ? 280 : 204) && (!reader || space >= 360) && fits("labels")) return "labels";
  return fits("icons") ? "icons" : "stack";
}

function observePinLayout(row, count, reader) {
  const view = row.ownerDocument.defaultView;
  const bar = row.parentElement;
  const fixed = [...bar.children].slice(2);
  const strip = row.nextElementSibling;
  const tabs = strip?.querySelector('[data-right-panel-tab-list] [data-slot="scroll-area-viewport"]')?.firstElementChild;
  // Measure each pin style only on demand. A resize should not have to
  // expand the labels again just to decide whether to keep the icons.
  const widths = {};
  const measure = () => {
    const css = view.getComputedStyle(bar);
    const gap = parseFloat(css.columnGap) || 0;
    const scale = parseFloat(view.getComputedStyle(row.ownerDocument.documentElement).fontSize) / 16;
    let room = bar.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
    for (const item of fixed) {
      const style = view.getComputedStyle(item);
      if (style.position === "fixed" || style.display === "none") continue;
      room -= item.getBoundingClientRect().width + parseFloat(style.marginLeft) + parseFloat(style.marginRight) + gap;
    }
    const remaining = room - gap - (tabs?.getBoundingClientRect().width || 0);
    const fits = mode => {
      if (widths[mode] == null || row.dataset.layout === mode) {
        if (row.dataset.layout !== mode) row.dataset.layout = mode;
        widths[mode] = row.getBoundingClientRect().width / scale;
      }
      return widths[mode] * scale <= remaining;
    };
    const layout = pinLayout(room / scale, count, reader, fits);
    if (row.dataset.layout !== layout) row.dataset.layout = layout;
    // Window controls occupy only the top row. Return their inset to the
    // tabs below, keeping the usual panel edge clear.
    if (layout === "stack") strip?.style.setProperty("--mta-inset", css.paddingRight);
  };
  // Wrapping changes the observed bar's own height. Apply the next layout
  // outside the observer and coalesce resize events during a splitter drag.
  let frame;
  const observer = new view.ResizeObserver(() => {
    frame ??= view.requestAnimationFrame(() => {
      frame = undefined;
      measure();
    });
  });
  observer.observe(bar);
  observer.observe(row);
  if (tabs) observer.observe(tabs);
  for (const item of fixed) observer.observe(item);
  measure();
  return () => {
    observer.disconnect();
    if (frame != null) view.cancelAnimationFrame(frame);
    strip?.style.removeProperty("--mta-inset");
  };
}

function createSurfaces(api, native, panels, glyphs) {
  const state = createSurfaceState(api, native, panels);
  const React = native.React, h = React.createElement;
  const context = React.createContext(null);
  function usePage() {
    const props = React.useContext(context);
    const snap = React.useSyncExternalStore(state.subscribe, state.get);
    const page = snap && props.selectionScope === snap.key ? snap : null;
    return { page, props, active: page && props.activeSurfaceId === null ? page.kind : null };
  }
  function graphic(path) {
    return h("svg", { className: "mta-i", viewBox: "0 0 24 24", "aria-hidden": true },
      h("path", { d: path }));
  }
  function Tabs({ Tooltip }) {
    const { page, props, active } = usePage();
    const pins = React.useRef(null);
    const reader = active === "instructions";
    const count = props.surfaces.length;
    React.useLayoutEffect(() => {
      const row = pins.current;
      if (!row) return;
      return observePinLayout(row, count, reader);
    }, [page, active, count, props.open, props.mode, !!props.layoutControls, !!props.maximized]);
    if (!page) return null;
    const item = (kind, label, path) => {
      const selected = active === kind, count = kind === "tasks" && page.count;
      const memory = kind === "memory";
      const unread = memory ? page.unread : !count && (!selected || props.open === false) && page.taskUnread;
      const zh = page.locale === "zh";
      const notice = !memory ? (zh ? "有任务更新" : "Unread") :
        unread === "updated" ? (zh ? "有未读更新" : "Unread updates") : (zh ? "有新增记忆" : "New memories");
      const title = count ? label + " (" + count + ")" : unread ? label + " · " + notice : label;
      const menu = (event) => {
        if (state.get()?.key === page.key) panels.memoryMenu(event, event.currentTarget);
      };
      const tab = h("button", {
        type: "button", "aria-label": label, "aria-pressed": selected, "data-mta-tab": kind,
        "aria-description": title === label ? undefined : title,
        ...(memory ? { "aria-haspopup": "menu", onContextMenu: menu, onKeyDown: menu } : {}),
        className: "mta-pin flex h-6 shrink-0 items-center rounded-md text-xs " +
          (selected ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"),
        onClick: () => state.show(kind, null, page.key),
      }, graphic(path), h("span", null, label),
        count ? h("small", { "data-compact": count > 9 ? "9+" : count }, count) : null,
        unread ? h("i", { className: "mta-pin-unread", "data-change": memory ? unread : undefined, "aria-hidden": true }) : null);
      return h(Tooltip, { render: tab, label: title, side: "bottom" });
    };
    return h("div", { className: "mta-pins", ref: pins },
      item("tasks", api.translate("Tasks"), glyphs.tasks),
      item("memory", api.translate("Memory"), glyphs.book),
      reader && h("div", { className: "mta-reader-tab bg-accent text-foreground rounded-md text-xs" },
        graphic("M14 2H5v20h14V7z M14 2v5h5 M9 12h6 M9 16h6"),
        h("span", null, "AGENTS.md"),
        h("button", {
          type: "button", "aria-label": page.locale === "zh" ? "关闭 AGENTS.md" : "Close AGENTS.md",
          onClick: () => state.close("reader"),
        }, graphic("m6 6 12 12M6 18 18 6"))));
  }
  function Body({ children }) {
    const { page, props, active } = usePage();
    const ref = React.useRef(null);
    const key = page?.key, visible = props.open !== false;
    const obscuresChat = props.mode === "sheet" || !!props.maximized;
    React.useLayoutEffect(() => {
      if (active && visible) return state.mount({ key, kind: active, node: ref.current, obscuresChat });
    }, [key, page?.agent, active, visible, obscuresChat]);
    if (!active) return children;
    return h("div", { className: "mta-host", ref });
  }
  return { ...state, Scope: context.Provider, Tabs, Body };
}

module.exports = { createSurfaces, createSurfaceState, pinLayout, observePinLayout };
