"use strict";

// T3 owns drafts and attachments. Append text only to the still-visible Home.
function appendReference(native, currentRef, ctx, text) {
  const { environmentId, thread } = ctx, threadId = thread.id;
  const valid = () => {
    const ref = currentRef();
    return ref?.environmentId === environmentId && ref.threadId === threadId;
  };
  if (!valid()) throw new Error("Home changed. Open the reference again.");
  const live = native.registry.get(native.shells.threadShellsAtom)
    .find(t => t.environmentId === environmentId && t.id === threadId);
  if (!live || live.archivedAt || live.deletedAt || live.hasPendingUserInput || live.hasPendingApprovals ||
      document.querySelector('[data-thread-queue] [aria-current="true"]'))
    throw new Error("Return to the normal composer before adding a reference.");
  const dest = { environmentId, threadId };
  const drafts = native.drafts.getState();
  const before = drafts.getComposerDraft(dest)?.prompt || "";
  if (!before.split("\n").includes(text))
    drafts.setPrompt(dest, before + (before && !before.endsWith("\n") ? "\n" : "") + text + "\n");
  requestAnimationFrame(() => {
    if (valid()) document.querySelector('[data-workspace-area="composer"] [contenteditable="true"]')?.focus();
  });
}

function createPanelState(native, tools, options) {
  const { currentRef, renderTasks } = options;
  let current, mounted, page = null;
  const listeners = new Set(), desks = new Map();
  const memory = tools.createHomeMemory(native, options, () => current);
  const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };
  const valid = ctx => {
    const ref = currentRef();
    return ctx?.home?.id && ctx.home.path && ctx.thread?.id?.startsWith("home:") &&
      ctx.environmentId === ref?.environmentId && ctx.thread.id === ref?.threadId &&
      ctx.thread.environmentId === ctx.environmentId && !ctx.thread.archivedAt && !ctx.thread.deletedAt;
  };

  function dispose() {
    const old = mounted;
    mounted = null;
    if (!old) return;
    if (old.kind === "memory") memory.suspend();
    else old.tasks?.dispose?.();
    old.node.replaceChildren();
  }

  function display() {
    if (!mounted || !page || !valid(current) || page.key !== mounted.key || page.kind !== mounted.kind) return;
    const reading = desks.get(page.owner).reading;
    if (mounted.kind === "memory") memory.render(mounted.node, reading);
    else if (mounted.tasks) mounted.tasks.sync?.(current);
    else mounted.tasks = renderTasks(mounted.node, current, reading) || {};
  }
  function mount(view) {
    if (!page || page.key !== view.key || page.kind !== view.kind) return;
    dispose();
    mounted = view;
    display();
    return () => { if (mounted === view) dispose(); };
  }

  function sync(ctx) {
    const active = valid(ctx);
    const key = active ? ctx.environmentId + ":" + ctx.thread.id : null;
    const owner = active ? JSON.stringify([ctx.environmentId,ctx.home.id,ctx.home.path]) : null;
    if (key !== page?.key || owner !== page?.owner) dispose();
    native.pins.keys.clear();
    current = null;
    let next = null;
    if (active) {
      native.pins.keys.add(key);
      if (!desks.has(owner)) desks.set(owner, { kind:"tasks", reading:{} });
      const desk = desks.get(owner);
      current = { ...ctx, reference(text) {
        if (page?.owner !== owner || page.key !== key) throw new Error("Home changed.");
        appendReference(native, currentRef, ctx, text);
        if (mounted?.obscuresChat) native.right.getState().close(currentRef());
      }};
      next = {key,owner,kind:desk.kind,locale:/^zh/i.test(document.documentElement.lang) ? "zh" : "en",
        count:ctx.count || 0, taskUnread:!!ctx.taskUnread, unread:memory.observe()};
    } else memory.observe();
    if (next?.key !== page?.key || next?.owner !== page?.owner || next?.kind !== page?.kind ||
        next?.locale !== page?.locale || next?.count !== page?.count ||
        next?.unread !== page?.unread || next?.taskUnread !== page?.taskUnread) {
      page = next;
      for (const notify of listeners) notify();
    }
    display();
  }
  function show(kind, expected) {
    if (!page || !valid(current) || (expected && page.key !== expected) ||
        (kind !== "memory" && kind !== "tasks")) return;
    if (page.kind !== kind) {
      dispose();
      desks.get(page.owner).kind = kind;
      sync(current);
    }
    native.right.getState().show(currentRef(), true);
  }
  return { sync, subscribe, get:()=>page, show, mount, menu:memory.menu };
}

// Keep the existing density thresholds, but never leave a scrolling strip
// on the first row. Its intrinsic width is independent of the scroll arrows.
function pinLayout(available, count, fits = () => true) {
  if (available < (count ? 156 : 94)) return "stack";
  if (available >= (count ? 280 : 204) && fits("labels")) return "labels";
  return fits("icons") ? "icons" : "stack";
}

function observePinLayout(row, count) {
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
    const layout = pinLayout(room / scale, count, fits);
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

function createHomePanels(native, tools, options) {
  const state = createPanelState(native, tools, options);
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
    const zh = page?.locale === "zh";
    const count = props.surfaces.length;
    React.useLayoutEffect(() => {
      const row = pins.current;
      if (!row) return;
      return observePinLayout(row, count);
    }, [page, active, count, props.open, props.mode, !!props.layoutControls, !!props.maximized]);
    if (!page) return null;
    const item = (kind, label, path) => {
      const selected = active === kind, count = kind === "tasks" && page.count;
      const memory = kind === "memory";
      const unread = memory ? page.unread : !count && (!selected || props.open === false) && page.taskUnread;
      const notice = !memory ? (zh ? "有任务更新" : "Unread") :
        unread === "updated" ? (zh ? "有未读更新" : "Unread updates") : (zh ? "有新增记忆" : "New memories");
      const title = count ? label + " (" + count + ")" : unread ? label + " · " + notice : label;
      const menu = (event) => {
        if (state.get()?.key === page.key) state.menu(event, event.currentTarget);
      };
      const tab = h("button", {
        type: "button", "aria-label": label, "aria-pressed": selected, "data-mta-tab": kind,
        "aria-description": title === label ? undefined : title,
        ...(memory ? { "aria-haspopup": "menu", onContextMenu: menu, onKeyDown: menu } : {}),
        className: "mta-pin flex h-6 shrink-0 items-center rounded-md text-xs " +
          (selected ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"),
        onClick: () => state.show(kind, page.key),
      }, graphic(path), h("span", null, label),
        count ? h("small", { "data-compact": count > 9 ? "9+" : count }, count) : null,
        unread ? h("i", { className: "mta-pin-unread", "data-change": memory ? unread : undefined, "aria-hidden": true }) : null);
      return h(Tooltip, { render: tab, label: title, side: "bottom" });
    };
    return h("div", { className: "mta-pins", ref: pins },
      item("tasks", zh ? "任务" : "Tasks", "m9 11 3 3L22 4M21 12a9 9 0 1 1-6-8.5"),
      item("memory", zh ? "记忆" : "Memory", "M12 6C9 4 6 4 2 4V19C6 19 9 19 12 21C15 19 18 19 22 19V4C18 4 15 4 12 6V21"));
  }
  function Body({ children }) {
    const { page, props, active } = usePage();
    const ref = React.useRef(null);
    const key = page?.key, visible = props.open !== false;
    const obscuresChat = props.mode === "sheet" || !!props.maximized;
    React.useLayoutEffect(() => {
      if (active && visible) return state.mount({ key, kind: active, node: ref.current, obscuresChat });
    }, [key, page?.owner, active, visible, obscuresChat]);
    if (!active) return children;
    return h("div", { className: "mta-host", ref });
  }
  return { sync:state.sync, show:state.show, Scope: context.Provider, Tabs, Body };
}

module.exports = { createHomePanels, createPanelState, appendReference, pinLayout, observePinLayout };
