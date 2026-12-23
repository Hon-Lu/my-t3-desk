const fs = require("node:fs");
const path = require("node:path");
const { patchComposerUsage } = require("./composer-usage.cjs");
const { bindTools, patchLaunch } = require("./agents-tools.cjs");
const { patchNavigation } = require("./agents-navigation.cjs");
const { bindSidebar } = require("./agents-sidebar.cjs");
const { patchStore, patchTabs } = require("./agents-surfaces.cjs");

// Resolve the existing, permission-checked terminal commands without
// publishing a command runner or a privileged handler on the window.
function skillTerminal(js) {
  const [, factory] = one(js,
    /function ([\w$]+)\(\w+\)\{[^}]{0,60}environmentId:.{1,1600}?environment-data:terminal:open/g, "skill terminal");
  const [, api] = one(js, new RegExp("var ([\\w$]+)=" + factory + "\\(\\w+\\),\\w+=Object.freeze\\(\\[\\]\\)", "g"), "terminal instance");
  return patchStore(js) + "\nexport {" + api + " as myT3SkillTerminal};\n";
}

function patchSkillCatalog(js, main) {
  const snapshot = one(js,
    /,([\w$]+)=([\w$]+)\?\.snapshot\?\?null,([\w$]+)=\1\?([\w$]+\(\1,([\w$]+)\)):[\w$]+,[\w$]+;.{1,360}?\{environmentId:([\w$]+),gitCwd:\5,instanceId:/g, "skill catalog");
  const mentions = one(js,
    /\.skillMentionsAtom\(([\w$]+)\).{1,115}?,\w+=([\w$]+)\?([\w$]+\(\2,([\w$]+),[\w$]+\)):/g, "skill mentions");
  js = js.replace(mentions[0], () => mentions[0].replace(mentions[3], () =>
    "myT3SkillOwner.catalog(" + [mentions[3], mentions[2], mentions[4], mentions[1]].join(",") + ")"));
  const selected = snapshot[4];
  return 'import{myT3Agents as myT3SkillOwner}from"./' + main + '";\n' +
    js.replace(snapshot[0], () => snapshot[0].replace(selected, () =>
      "myT3SkillOwner.catalog(" + [selected, snapshot[1], snapshot[5], snapshot[6]].join(",") + ")"));
}

// ChatView is one asset. Apply both extensions before publishing its cache key.
function patchChatView(js, main) {
  return patchComposerUsage(patchSkillCatalog(js, main));
}

function patchSkillMessage(js) {
  const [component, text, props] = one(js,
    /text:([\w$]+),cwd:([\w$]+)\.markdownCwd,threadRef:\w+,skills:\2\.skills,className:\x60text-message-foreground user-message-markdown\x60/g,
    "user skill message");
  const display = require("../src/agents/skills.cjs").skillMessage;
  return js.replace(component, () =>
    component.replace("text:" + text, "text:myT3SkillMessage(" + text + "," + props + ".skills)")) +
    "\nconst myT3SkillMessage=" + display.toString() + ";\n";
}

// T3 has no sidebar extension API. Bind the existing React and Effect stores at
// build time, using the same actions as its sidebar, File menu and composer.
// Never expose the store, command runner or project contents on window.
function one(js, re, what) {
  const matches = [...js.matchAll(re)];
  if (matches.length !== 1) throw new Error("Unsupported T3 Agents build: " + what);
  return matches[0];
}

// Match the sidebar's own handlers, including permission and confirmation
// settings. Fail the build if an upstream change makes a binding ambiguous.
function sidebarActions(js, drafts) {
  const [, unread, archive, remove] = one(
    js,
    /reorderActiveThread:[\w$]+,markThreadUnread:([\w$]+),archiveThread:([\w$]+),deleteThread:([\w$]+)\}=[\w$]+\(\)/g,
    "thread actions"
  );
  const [, local, store, , , discard] = one(
    js,
    /let [\w$]+=([\w$]+)\(\),[\w$]+=([\w$]+)\.getState\(\)\.getDraftSession\([\w$]+\);[^;]{1,140}promotedTo[\s\S]{1,1200}?case\x60discard\x60:\{let ([\w$]+)=\2\.getState\(\)\.getDraftSession\(([\w$]+)\);\3&&!\3\.promotedTo&&([\w$]+)\(\4\)/g,
    "draft actions"
  );
  if (store !== drafts) throw new Error("T3 draft store mismatch.");
  // Bind the sidebar wrappers, so grouped unpin confirmation and native
  // error reporting stay identical to the original menu.
  const [, pin, , unpin] = one(
    js,
    /case\x60pin\x60:([\w$]+)\(([\w$]+)\);return;case\x60unpin\x60:([\w$]+)\(\2\);return;case\x60turn-into-project\x60:/g,
    "pin handlers"
  );
  const [, scope, operate, canArchive, canMarkUnread] = one(
    js,
    /canOperate:([\w$]+)\([\w$]+\.environmentId,([\w$]+)\),canTriage:[^;]{1,440}?isRunning:!([\w$]+)\([\w$]+\.runtime\),hasCompletedRun:([\w$]+)\(([\w$]+)\.latestRun,\5\.source\)/g,
    "thread permissions"
  );
  const [, confirmArchive, archiveCall, confirmDelete, deleteCall] = one(
    js,
    /case\x60archive\x60:\{if\(([\w$]+)\)\{[^;]{1,300}?\.dialogs\.confirm\([\s\S]{1,350}?await ([\w$]+)\([\w$]+,\{onArchived:[\s\S]{1,650}?case\x60delete\x60:\{if\(([\w$]+)\)\{[^;]{1,300}?\.dialogs\.confirm\([\s\S]{1,550}?await ([\w$]+)\([\w$]+\);/g,
    "thread confirmations"
  );
  if (archive !== archiveCall || remove !== deleteCall) throw new Error("T3 thread action mismatch.");
  return {
    bindings: `pin:${pin},unpin:${unpin},unread:${unread},archiveThread:${archive},deleteThread:${remove},confirmArchive:${confirmArchive},confirmDelete:${confirmDelete}`,
    deps: {
      readLocalApi: local,
      discardDraft: discard,
      canArchive,
      canMarkUnread,
      canOperate: `env=>${scope}(env,${operate})`,
    },
  };
}

// Resolve T3's own tree and request selectors from the panel that imports them.
// Local names vary per chunk, so take the shared module's export names.
function subagentImports(chat, owner) {
  const [, overview] = one(chat,
    /=([\w$]+)\(\{currentThreadId:[\w$]+,projection:[\w$]+,shells:[\w$]+,reopenedRemoteTaskIds:/g,
    "subagent overview");
  const [, request] = one(chat,
    /===null\?null:([\w$]+)\([\w$]+\),[^;]{1,100};let .{1,130}===\x60approval\x60\?[^;]{1,210}===\x60user_input\x60\?/g,
    "subagent request");
  const source = "./" + owner;
  const bindings = new Map();
  for (const [, list, file] of chat.matchAll(/import\{([^}]+)\}from"([^"]+)"/g)) {
    if (file !== source) continue;
    for (const entry of list.split(",")) {
      const [name, local = name] = entry.split(" as ");
      bindings.set(local, name);
    }
  }
  if (!bindings.has(overview) || !bindings.has(request)) throw new Error("Unsupported T3 subagent imports.");
  return "import{" + bindings.get(overview) + " as myT3Overview," +
    bindings.get(request) + ' as myT3RequestKind}from"' + source + '";\n';
}

function patchMain(js, bundle, defaults = {}) {
  if (js.includes("myT3Agents")) throw new Error("Already patched Agents.");
  const [, query, registry, files] = one(
    js,
    /await ([\w$]+)\(([\w$]+),([\w$]+)\.readFile\(\{environmentId:[^;]{1,220}?label:\x60Read file to copy\x60/g,
    "file query"
  );
  const tools = bindTools(js, one);
  js = patchNavigation(tools.js);
  const [, storeFile] = one(js, /from"(\.\/PierreEntryIcon-[\w-]+\.js)";/g, "panel store");
  const [, command, writer, fileApi] = one(
    js,
    /await ([\w$]+)\(([\w$]+),([\w$]+)\.writeFile,\{environmentId:[^;]{1,270}?label:\x60Copy file to machine\x60/g,
    "project command"
  );
  if (writer !== registry || fileApi !== files) throw new Error("T3 project registry mismatch.");
  const [, projectAtoms, shells] = one(
    js,
    /new Set\(\[\.\.\.[\w$]+\(([\w$]+)\.projectsAtom\)\.map\([^)]*\),\.\.\.[\w$]+\(([\w$]+)\.threadShellsAtom\)/g,
    "shell atoms"
  );
  const [, detail] = one(js, /:([\w$]+)\.quietThreadAtom\([\w$]+\),[\w$]+\[0\]=/g, "thread detail");
  const [, families] = one(js, /([\w$]+)\.familyAtom\([\w$]+\.environmentId,[\w$]+\.threadId\)/g, "thread families");
  const [, right] = one(
    js,
    /([\w$]+)\.getState\(\)\.openFile\([\w$]+\.threadRef,[\w$]+\.path,[\w$]+\.lineNumber\)/g,
    "Files"
  );
  const [, toastManager] = one(
    js,
    /([\w$]+)\.add\(\{type:\x60error\x60,title:[\w$]+,description:[^;]{1,190}?\x60Copy trace ID\x60/g,
    "toast manager"
  );
  const [, shell] = one(js, /\(([\w$]+)\.openInEditor,\x60open in editor\x60\)/g, "file manager");
  const [, present] = one(
    js,
    /\(([\w$]+)\.providersByEnvironmentAtom\),[\w$]+=[\w$]+\(\[\.\.\.[\w$]+\(\1\.serverConfigsAtom\)/g,
    "provider registry"
  );

  const sidebar = one(
    js,
    /\{(?:environments:[\w$]+,)?projects:([\w$]+),serverConfigs:([\w$]+),projectGroups:[^}]{1,230}?providerEntriesByEnvironment:[^}]{1,210}?\}=[\w$]+\([\w$]*\),[\w$]+=[\w$]+\(\),([\w$]+)=[\w$]+\(\),\{isMobile:[\w$]+,setOpenMobile:([\w$]+)\}/g,
    "Sidebar lookups"
  );
  const section = js.slice(sidebar.index, sidebar.index + 6400);
  const [, start, env, target] = one(
    section,
    /\{handleNewThread:([\w$]+)\}=[\w$]+,([\w$]+)=[\w$]+\(\),.{1,165}?,([\w$]+)=[\w$]+\(\)\.shownTarget/g,
    "new chat action"
  );
  const hook = one(
    section,
    /let [\w$]+=([\w$]+)\([\w$]+\),[\w$]+=[\w$]+\(\),[\w$]+=\(0,([\w$]+)\.useRef\)\([\w$]+\)/g,
    "sidebar render"
  );
  const [, , react] = hook;
  const actions = sidebarActions(js.slice(sidebar.index, sidebar.index + 60000), hook[1]);
  const rail = bindSidebar(js, one);
  const binding = `(0,${react}.useLayoutEffect)(()=>{myT3Agents.connect({gt:${rail.gt},environmentId:${env},target:${target},router:${sidebar[3]},start:${start},mobile:${sidebar[4]},${actions.bindings}})});`;
  const at = sidebar.index + hook.index;
  const deps = {
    threadCommands: tools.threads,
    server: tools.server,
    React: react,
    toastManager,
    navigation: "myT3Navigation",
    sidebar: rail.code,
    pins: "myT3Pins",
    skillTerminal: "myT3SkillTerminal",
    registry,
    query,
    command,
    files,
    projectAtoms,
    shells,
    detail,
    families,
    overview: "myT3Overview",
    subagentRequest: "myT3RequestKind",
    right,
    shell,
    present,
    drafts: hook[1],
    ...actions.deps,
  };
  const names = Object.entries(deps)
    .map(([k, v]) => k + ":" + v)
    .join(",");
  return (
    'import{myT3Pins,myT3SkillTerminal}from"' + storeFile + '";\n' +
    js.slice(0, at) +
    binding +
    js.slice(at) +
    "\nconst myT3Agents=(" +
    bundle +
    ")({" +
    names +
    ",defaults:" +
    JSON.stringify(defaults) +
    "});\nexport {myT3Agents};\n"
  );
}

// A normal New Thread can reuse the project's blank draft. Agent chats need
// independent drafts, including two unsent ones, with the native runtime mode.
function patchDraft(js) {
  const target = one(
    js,
    /,([\w$]+)=([\w$]+\?[\w$]+\([\w$]+,[\w$]+\):[\w$]+\([\w$]+\)),[\w$]+=([\w$]+)\?\.branch!==void 0,[\w$]+=\3\?\.worktreePath!==void 0,[\w$]+=\3\?\.envMode!==void 0/g,
    "new draft key"
  );
  const at = target.index + target[1].length + 2;
  return (
    js.slice(0, at) + target[3] + "?.myT3AgentKey??(" + target[2] + ")" + js.slice(at + target[2].length)
  );
}

function prepareAgents(source, runtime) {
  const dir = path.join(__dirname, "..", "src", "agents");
  const read = (name) => fs.readFileSync(path.join(dir, name), "utf8");
  const modules = ["locale", "data", "sidebar", "skills", "setup", "memory", "journal", "workflow", "bridge", "activity", "trial", "replies", "panels", "surfaces", "controls", "dispatch", "home", "app"].map(
    (name) =>
      "const " +
      name +
      "=(()=>{const module={exports:{}};\n" +
      read((name === "dispatch" ? "home-runtime" : name === "controls" ? "home-native" : name) + ".cjs") +
      "\nreturn module.exports})();"
  );
  const bundle =
    "native=>{\n" +
    modules.join("\n") +
    "\nreturn app.install(native,{...locale,...data,...sidebar,...skills,...setup,...memory,...journal,...workflow,...bridge,...activity,...trial,...replies,...panels,...surfaces,...controls,...dispatch,...home})}";
  const assets = fs.readdirSync(path.join(source, "assets"));
  // Use the same driver fallback as getDefaultProviderInstanceModel while
  // an enabled provider is still loading its model catalog.
  const owner = assets.filter((f) => /^ownerWindow-[\w-]+\.js$/.test(f));
  if (owner.length !== 1) throw new Error("Expected T3's shared provider catalog.");
  const [, codex, claude] = one(
    fs.readFileSync(path.join(source, "assets", owner[0]), "utf8"),
    /=\x60(gpt-[\w.-]+)\x60,.{0,240}?=\{\[[\w$]+\]:[\w$]+,\[[\w$]+\]:\x60(claude-[\w.-]+)\x60,\[[\w$]+\]:\x60auto\x60/g,
    "provider defaults"
  );
  const chat = assets.filter((f) => /^ChatView-[\w-]+\.js$/.test(f));
  if (chat.length !== 1) throw new Error("Expected exactly one T3 ChatView asset.");
  const imports = subagentImports(fs.readFileSync(path.join(source, "assets", chat[0]), "utf8"), owner[0]);
  const patches = [
    ["main", (...args) => imports + patchMain(...args)],
    ["ownerWindow", (js) => patchLaunch(js, one)],
    ["sourceControlAppAccessToast", patchDraft],
    ["PierreEntryIcon", skillTerminal],
    ["ChatView", (js) => patchChatView(js, assets.find(f => /^main-[\w-]+\.js$/.test(f)))],
    ["ReadOnlyThreadTimeline", patchSkillMessage],
    ["RightPanelTabs", patchTabs],
  ].map(([prefix, patch]) => {
    const files = assets.filter((f) => new RegExp("^" + prefix + "-[\\w-]+\\.js$").test(f));
    if (files.length !== 1) throw new Error("Expected exactly one T3 " + prefix + " asset.");
    const name = path.join("assets", files[0]);
    return {
      name,
      js: patch(fs.readFileSync(path.join(source, name), "utf8"), bundle, { codex, claude, runtime }),
    };
  });
  return { patches, css: ["app.css", "setup.css", "panels.css", "home.css"].map(read).join("\n") };
}

module.exports = { prepareAgents, patchChatView, patchDraft, patchMain, sidebarActions, subagentImports };
