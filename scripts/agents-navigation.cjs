// This factory runs inside the T3 renderer. Only the Agent row order is
// external to React. T3 still owns keyboard events, bindings, labels and routes.
function createNavigation() {
  const listeners = new Set();
  let rows = [];
  let rail;
  let visible = true;
  let hints = null;

  function publish(groups, collapsed, grouped, element) {
    rail = element;
    const next = [];
    for (const [agent, chats] of groups) {
      const { environmentId } = agent;
      for (const chat of chats) {
        const { id, draftId } = chat;
        const key = draftId ? "draft:" + draftId : environmentId + ":" + id;
        next.push({
          key,
          id,
          environmentId,
          draftId,
          folded: collapsed || !!agent.fold,
          grouped: grouped.has(key),
        });
      }
    }
    // Do not schedule a React render for age, status or title-only updates.
    const changed = next.length !== rows.length || next.some((row, i) => {
      const old = rows[i];
      return (
        row.key !== old.key || row.id !== old.id || row.environmentId !== old.environmentId ||
        row.folded !== old.folded || row.grouped !== old.grouped
      );
    });
    if (changed) {
      rows = next;
      for (const notify of listeners) notify();
    }
    if (hints) paintHints();
  }

  function project(snapshot, showList, sections, drafts, threads, routeDraft, routeThread) {
    const native = [...drafts.keys(), ...threads];
    const targets = new Map();
    let current = drafts.has(routeDraft) ? routeDraft : routeThread;
    if (!showList || !snapshot.length) return { keys: native, traversal: native, current, targets };

    // Mirror compactSidebar. A folded chat may still have a visible native
    // pinned, working, pending, snoozed or settled row. Keep that destination.
    const hidden = new Set();
    let anchor = -1;
    for (const row of snapshot) {
      if (row.key === routeDraft) current = routeDraft;
      if (row.folded) {
        if (row.key === current) anchor = targets.size;
        if (row.grouped && (row.draftId || sections.get(row.key) === "active")) hidden.add(row.key);
      } else {
        targets.set(row.key, row);
      }
    }
    const keys = [...targets.keys(), ...native.filter((key) => !targets.has(key) && !hidden.has(key))];
    // A just-folded current chat is still the origin for next/previous. Never
    // give its anchor a numeric shortcut or make it a possible destination.
    const traversal = anchor !== -1 && !keys.includes(current)
      ? [...keys.slice(0, anchor), current, ...keys.slice(anchor)]
      : keys;
    return { keys, traversal, current, targets };
  }

  function paintHints() {
    if (!rail) return;
    // Follow the rendered order. Two environments can have the same thread ID.
    const shown = rows.filter((row) => !row.folded);
    let index = 0;
    for (const chat of rail.querySelectorAll(".mta-chat[data-thread]")) {
      const row = shown[index++];
      const label = row && row.id === chat.dataset.thread ? hints?.get(row.key) : null;
      const when = chat.querySelector(".mta-when");
      let badge = chat.querySelector("[data-jump-hint]");
      if (when && when.hidden !== !!label) when.hidden = !!label;
      if (!label) {
        badge?.remove();
        continue;
      }
      if (!badge) {
        badge = chat.ownerDocument.createElement("kbd");
        badge.className =
          "mta-when pointer-events-none inline-flex h-5 min-w-5 select-none items-center " +
          "justify-center gap-1 rounded px-1 font-medium font-sans text-muted-foreground text-xs bg-foreground/[0.07]";
        badge.dataset.jumpHint = "";
        badge.dataset.slot = "kbd";
        badge.setAttribute("aria-hidden", "true");
        chat.append(badge);
      }
      if (badge.textContent !== label) badge.textContent = label;
    }
  }

  return {
    publish,
    project,
    snapshot: () => rows,
    subscribe(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    listVisible: () => visible,
    sync(showList, labels) {
      visible = showList;
      if (!hints && !labels) return;
      hints = showList ? labels : null;
      paintHints();
    },
  };
}

function one(js, re, name) {
  const matches = [...js.matchAll(re)];
  if (matches.length !== 1) throw new Error("Unsupported T3 Agents navigation: " + name);
  return matches[0];
}

function patchNavigation(js) {
  if (js.includes("myT3Navigation")) throw new Error("Already patched Agents navigation.");
  const section = one(
    js,
    /threadByKey:([\w$]+),settledThreadKeys:[\w$]+,snoozedThreadKeys:[\w$]+,sectionByThreadKey:([\w$]+),pinnedKeys:/g,
    "sections"
  );
  const [, threadMap, sections] = section;
  const start = section.index;
  const end = start + 60000;
  let sidebar = js.slice(start, end);
  const order = one(
    sidebar,
    /\{draftIds:([\w$]+),routeDraftComposer:[\w$]+\}=[\w$]+\([^)]{1,120}\),([\w$]+)=([\w$]+)\?\1:[\w$]+,([\w$]+)=new Map\(\2\.map\([\w$]+\)\),([\w$]+)=\[\.\.\.\4\.keys\(\),\.\.\.([\w$]+)\],([\w$]+=\x60draft:\$\{[\w$]+\}\x60),([\w$]+)=\4\.has\(([\w$]+)\)\?\9:([\w$]+),[\w$]+=new Map;for\(let\[[\w$]+,[\w$]+\]of \5\.entries\(\)\)/g,
    "row order"
  );
  const [, , listed, show, drafts, keys, threads, draftExpr, current, routeDraft, routeThread] = order;
  const [, react, orderedRef, threadRef] = one(
    sidebar.slice(Math.max(0, order.index - 250), order.index),
    /\(0,([\w$]+)\.useRef\)\(([\w$]+)\),[\w$]+=\(0,\1\.useRef\)\(([\w$]+)\),[\w$]+=\(0,\1\.useRef\)\([\w$]+\),[\w$]+=\(0,\1\.useRef\)\([\w$]+\),$/g,
    "sidebar refs"
  );
  const target = one(
    sidebar,
    /let ([\w$]+)=([\w$]+)\.get\(([\w$]+)\),([\w$]+)=([\w$]+)\.get\(\3\);return \1===void 0&&!\4\?!1:\([\w$]+\.preventDefault\(\),[\w$]+\.stopPropagation\(\)/g,
    "navigation targets"
  );
  const adjacent = one(
    sidebar,
    /([\w$]+)\[[\w$]+\]\?\?null\):[\w$]+\([\w$]+\(\{threadIds:([\w$]+),currentThreadId:([\w$]+),direction:/g,
    "jump and traversal"
  );
  const hints = one(
    sidebar,
    /let ([\w$]+)=[\w$]+\([\w$]+,[\w$]+\),([\w$]+)=\1\?new Map\(([\w$]+)\.flatMap\([\w$]+=>\{let [\w$]+=([\w$]+)\.get\(\x60draft:\$\{[\w$]+\}\x60\)/g,
    "jump hints"
  );
  if (
    orderedRef !== threads || threadRef !== threadMap || target[2] !== drafts ||
    target[5] !== threadMap || adjacent[1] !== keys || adjacent[2] !== keys ||
    adjacent[3] !== current || hints[3] !== listed || !draftExpr.startsWith(routeDraft + "=")
  ) {
    throw new Error("T3 Agents navigation bindings do not match.");
  }

  function edit(match, before, after) {
    if (!match[0].includes(before)) throw new Error("T3 Agents navigation anchor missing.");
    sidebar = sidebar.replace(match[0], () => match[0].replace(before, () => after));
  }
  const snapshot = `(0,${react}.useSyncExternalStore)(myT3Navigation.subscribe,myT3Navigation.snapshot)`;
  edit(
    order,
    `${keys}=[...${drafts}.keys(),...${threads}],${draftExpr},${current}=${drafts}.has(${routeDraft})?${routeDraft}:${routeThread}`,
    `${draftExpr},myT3Rows=myT3Navigation.project(${snapshot},${show},${sections},${drafts},${threads},${routeDraft},${routeThread}),${keys}=myT3Rows.keys,${current}=myT3Rows.current`
  );
  const [, draft, , key, thread] = target;
  const fallback = `myT3Rows.targets.get(${key})`;
  edit(
    target,
    `${draft}=${drafts}.get(${key}),${thread}=${threadMap}.get(${key})`,
    `${draft}=${drafts}.get(${key})??${fallback}?.draftId??void 0,${thread}=${threadMap}.get(${key})??${fallback}`
  );
  edit(adjacent, `threadIds:${keys},`, "threadIds:myT3Rows.traversal,");
  edit(
    hints,
    `,${hints[2]}=`,
    `;(0,${react}.useLayoutEffect)(()=>{myT3Navigation.sync(${show},${hints[1]}?${hints[4]}:null)});let ${hints[2]}=`
  );
  return js.slice(0, start) + sidebar + js.slice(end) +
    "\nconst myT3Navigation=(" + createNavigation.toString() + ")();\n";
}

module.exports = { createNavigation, patchNavigation };
