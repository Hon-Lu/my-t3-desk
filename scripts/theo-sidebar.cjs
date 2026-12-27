"use strict";

// These two native helpers live in shared chunks. Export only a predicate,
// without importing main (and the entire desktop UI) from those chunks.
const projectCheck = 'globalThis[Symbol.for("myT3Desk.home.project")]';

function matchOne(js, re, name) {
  const matches = [...js.matchAll(re)];
  if (matches.length !== 1) throw new Error("Unsupported T3 Home " + name + " hook.");
  return matches[0];
}

// Filter only the input to partitionSidebarThreads. The thread shell store,
// history, search and native thread routing still see Home. This call lives
// in the unconditional hook path beside T3's own inbox subscription.
function patchSidebar(js) {
  const [, react] = matchOne(js,
    /\(0,([\w$]+)\.useSyncExternalStore\)\(([\w$]+)\.subscribe,\2\.getSnapshot\)/g, "inbox");
  const call = matchOne(js,
    /\(\{threads:([\w$]+),scopedProjectKeys:[\w$]+,delegatedUnderParent:[\w$]+,serverConfigs:[\w$]+,connectedEnvironmentIds:[\w$]+,optimisticDrop:[\w$]+,workingShelfEnabled:[\w$]+,sortActiveBySend:[\w$]+!==null,clockKey:/g,
    "shelves");
  const at = call.index + "({threads:".length;
  return js.slice(0, at) + "myT3TheoShelves(" + call[1] + ")" + js.slice(at + call[1].length) +
    "\n" + projectCheck + "=(...args)=>myT3Home.isHomeProject(...args);\n" +
    'function myT3TheoSubscribe(notify){window.addEventListener("my-t3-home-change",notify);' +
    'return ()=>window.removeEventListener("my-t3-home-change",notify)}\n' +
    "function myT3TheoShelves(threads){" +
      "const current=(0," + react + ".useSyncExternalStore)(myT3TheoSubscribe," +
      '()=>threads.filter(t=>t.id.startsWith("home:")&&myT3Home.isActiveThread(t.environmentId,t.id)).map(t=>t.id).join("|"));' +
      "return current?threads.filter(t=>!myT3Home.isActiveThread(t.environmentId,t.id)):threads}\n";
}

// Remove Home before the last-used lookup and before grouping fallback
// candidates, so the next ordinary project keeps T3's native order.
function patchDefaultProject(js) {
  const entry = matchOne(js,
    /function [\w$]+\(([\w$]+),[\w$]+,[\w$]+,[\w$]+=!0,[\w$]+\)\{(?=let [\w$]+=\1\.find\(([\w$]+)=>\2\.archivedAt==null&&[\w$]+\([\w$]+\(\2\.environmentId,\2\.id\)\)===)/g,
    "default project");
  const at = entry.index + entry[0].length;
  const projects = entry[1];
  return js.slice(0, at) + projects + "=" + projects + ".filter(p=>!" + projectCheck +
    "?.(p.environmentId,p.id,p.workspaceRoot));" + js.slice(at);
}

// A keyboard shortcut or palette action from an active or historical Home
// must not inherit its folder. Explicitly chosen projects remain untouched.
function patchThreadAction(js) {
  const entry = matchOne(js,
    /function [\w$]+\(([\w$]+)\)\{(?=return \1\.activeThread\?([\w$]+)\(\1\.activeThread\.environmentId,\1\.activeThread\.projectId\):\1\.activeDraftThread\?\2\(\1\.activeDraftThread\.environmentId,\1\.activeDraftThread\.projectId\):\1\.defaultProjectRef\})/g,
    "thread action");
  const at = entry.index + entry[0].length;
  const ctx = entry[1];
  return js.slice(0, at) + "const subject=" + ctx + ".activeThread??" + ctx + ".activeDraftThread;" +
    'if(subject&&((subject.id??subject.threadId)?.startsWith("home:")||' + projectCheck +
    "?.(subject.environmentId,subject.projectId)))return " + ctx + ".defaultProjectRef;" + js.slice(at);
}

module.exports = { patchSidebar, patchDefaultProject, patchThreadAction };
