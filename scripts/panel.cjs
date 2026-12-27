"use strict";

// Native tabs remain the only persisted surfaces. A null selection displays a
// pinned page in an Home chat and the stock launcher everywhere else.
function createPinPolicy() {
  const keys = new Set();

  function keepOpen(key, before, next) {
    if (before.isOpen && before.surfaces.length && !next.isOpen &&
        !next.surfaces.length && keys.has(key)) return { ...next, isOpen: true };
    return next;
  }

  // Browser and file reconciliation repair a missing selection by activating a
  // native tab. Preserve a deliberate pin through those background updates.
  function reconcile(key, update) {
    if (!keys.has(key)) return update;
    return (before) => {
      const next = update(before);
      if (before.activeSurfaceId !== null || next.activeSurfaceId === null) return next;
      if (next.surfaces.length === before.surfaces.length &&
          next.surfaces.every((surface, i) => surface === before.surfaces[i])) return before;
      return { ...next, activeSurfaceId: null };
    };
  }

  return { keys, keepOpen, reconcile };
}

function replaceOnce(js, pattern, transform, what) {
  const hits = [...js.matchAll(pattern)];
  if (hits.length !== 1) throw new Error("Unsupported T3 Home build: " + what);
  const hit = hits[0];
  return js.slice(0, hit.index) + transform(...hit) + js.slice(hit.index + hit[0].length);
}

function patchStore(js) {
  if (js.includes("myT3HomePins")) throw new Error("Already patched panel store.");
  js = replaceOnce(js,
    /(\([\w$]+,([\w$]+),([\w$]+)\)=>\{let ([\w$]+)=[\w$]+\[\2\]\?\?[\w$]+,([\w$]+)=\3\(\4\));if\(!\5\.isOpen&&\5\.activeSurfaceId===null&&\5\.surfaces\.length===0/g,
    (all, init, key, update, before, next) =>
      all.replace(init, init + ";" + next + "=myT3HomePins.keepOpen(" + [key, before, next].join(",") + ")"),
    "panel state transition");
  // Route the pin action through show() so user revisions, side-chat routing
  // and the thread details popover use the same logic as a normal panel action.
  // A pin can also be selected while closed, without briefly opening a sheet.
  js = replaceOnce(js,
    /show:([\w$]+)=>([\w$]+)\(([\w$]+)=>([\w$]+)\(\3,([\w$]+)\(\1\),([\w$]+)=>\6\.isOpen\?\6:\{\.\.\.\6,isOpen:!0\}\)\),close:/g,
    (all, ref, set, state, action, scope, row) => all
      .replace("show:" + ref + "=>", "show:(" + ref + ",myT3Pin=false,myT3Open=true)=>")
      .replace(row + ".isOpen?", "myT3Pin?{..." + row + ",isOpen:myT3Open,activeSurfaceId:null}:" + row + ".isOpen?"),
    "show panel");
  for (const type of ["Browser", "File"]) {
    const pattern = new RegExp(
      "(reconcile" + type + "Surfaces:\\([^)]{1,100}\\)=>\\{[^{}]{1,170}?[\\w$]+\\([\\w$]+,([\\w$]+\\([\\w$]+\\)),)" +
      "([\\w$]+=>\\{.{1,1800}?\\})(\\);[\\w$]+\\.byThreadKey!==)", "g"
    );
    js = replaceOnce(js, pattern,
      (_, start, key, update, end) => start + "myT3HomePins.reconcile(" + key + "," + update + ")" + end,
      type + " tab reconciliation");
  }
  return "export const myT3HomePins=(" + createPinPolicy.toString() + ")();\n" + js;
}

// RightPanelTabs already imports the application entry. Its compiler caches
// both the strip and empty state across threads, so supply the live props via
// context outside those caches. Never replace an active native pane.
function patchTabs(js) {
  if (js.includes("myT3Home")) throw new Error("Already patched Home tabs.");
  js = replaceOnce(js, /from"(\.\/main-[\w-]+\.js)";/g,
    (all, entry) => all + 'import{myT3Home}from"' + entry + '";', "panel entry");
  const match = [...js.matchAll(/children:\[\(0,([\w$]+)\.jsx\)\(([\w$]+),\{render:\(0,\1\.jsx\)\([\w$]+,\{ref:[\w$]+,render:\(0,\1\.jsx\)\(.{1,120}?Add panel surface\x60/g)];
  if (match.length !== 1) throw new Error("Unsupported T3 Home build: panel tooltip");
  const [, jsx, tooltip] = match[0];
  const element = (name, props) => "(0," + jsx + ".jsx)(myT3Home." + name + ",{" + props + "})";
  js = replaceOnce(js, /"data-right-panel-tabbar":!0,children:\[/g,
    (all) => all + element("Tabs", "Tooltip:" + tooltip) + ",", "panel tabs");
  js = replaceOnce(js, /("data-right-panel-surface-content":!0,children:)([\w$]+)\}/g,
    (_, start, body) => start + element("Body", "children:" + body) + "}", "panel content");
  return replaceOnce(js,
    /(workspaceFocusKey:[\w$]+,workspaceLabel:[\w$]+,mode:[\w$]+,.{1,350}?children:\[[\w$]+,[\w$]+\]\}\),[\w$]+\[\d+\]=[\w$]+,[\w$]+\[\d+\]=([\w$]+)\.mode,.{1,520}?\):([\w$]+)=[\w$]+\[\d+\],)\3\}/g,
    (_, start, props, panel) => start + element("Scope", "value:" + props + ",children:" + panel) + "}",
    "panel selection scope");
}

// Resolve the native menu provider without publishing a command runner.
function patchMain(js) {
  const local = [...js.matchAll(/let [\w$]+=([\w$]+)\(\),[\w$]+=[\w$]+\.getState\(\)\.getDraftSession\([\w$]+\);[^;]{1,140}promotedTo[\s\S]{1,1200}?case\x60discard\x60:\{let /g)];
  if (local.length !== 1) throw new Error("Unsupported Home panel menu.");
  return replaceOnce(js, /\)\(\{primary:[\w$]+,summaries:[\w$]+,threadCommands:[\w$]+,/g,
    prefix => prefix + "homeMenu:()=>" + local[0][1] + "().contextMenu,",
    "menu binding");
}

module.exports = { createPinPolicy, patchStore, patchTabs, patchMain };
