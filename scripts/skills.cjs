"use strict";

// One local helper for creating junctions on explicit save. No daemon,
// settings.json edits, MCP installation or background model requests.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

function prepareSkills() {
  const unavailable = { manifest: null, install() {} };
  if (process.env.MY_T3_OUTPUT && !process.env.MY_T3_HOME) return unavailable;
  const home = path.resolve(process.env.MY_T3_HOME || process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"));
  const id = path.join(home, "userdata", "environment-id");
  if (!fs.existsSync(id)) return unavailable;
  const environment = fs.readFileSync(id, "utf8").trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(environment)) return unavailable;
  const dir = path.join(home, "my-t3-frontend", "runtime", "tools");
  return {
    manifest: { environment, dir },
    install() {
      fs.mkdirSync(dir, {recursive:true});
      const file = path.join(dir, "home-skills.cjs");
      const temp = file + "." + process.pid + ".tmp";
      fs.copyFileSync(path.join(__dirname, "../src/tools/home-skills.cjs"), temp);
      fs.renameSync(temp, file);
    },
  };
}

function one(js, re, what) {
  const matches = [...js.matchAll(re)];
  if (matches.length !== 1) throw new Error("Unsupported T3 Home skills build: " + what);
  return matches[0];
}

// Resolve the existing, permission-checked terminal commands without
// publishing a command runner or a privileged handler on the window.
function patchStore(js) {
  const [, factory] = one(js,
    /function ([\w$]+)\(\w+\)\{[^}]{0,60}environmentId:.{1,1600}?environment-data:terminal:open/g, "skill terminal");
  const [, api] = one(js, new RegExp("var ([\\w$]+)=" + factory + "\\(\\w+\\),\\w+=Object.freeze\\(\\[\\]\\)", "g"), "terminal instance");
  return js + "\nexport {" + api + " as myT3HomeTerminal};\n";
}

function patchChat(js, main) {
  const snapshot = one(js,
    /,([\w$]+)=([\w$]+)\?\.snapshot\?\?null,([\w$]+)=\1\?([\w$]+\(\1,([\w$]+)\)):[\w$]+,[\w$]+;.{1,360}?\{environmentId:([\w$]+),gitCwd:\5,instanceId:/g, "skill catalog");
  const mentions = one(js,
    /\.skillMentionsAtom\(([\w$]+)\).{1,115}?,\w+=([\w$]+)\?([\w$]+\(\2,([\w$]+),[\w$]+\)):/g, "skill mentions");
  js = js.replace(mentions[0], () => mentions[0].replace(mentions[3], () =>
    "myT3HomeOwner.skills.catalog(" + [mentions[3], mentions[2], mentions[4], mentions[1]].join(",") + ")"));
  const selected = snapshot[4];
  return 'import{myT3Home as myT3HomeOwner}from"./' + main + '";\n' +
    js.replace(snapshot[0], () => snapshot[0].replace(selected, () =>
      "myT3HomeOwner.skills.catalog(" + [selected, snapshot[1], snapshot[5], snapshot[6]].join(",") + ")"));
}

function patchMessage(js) {
  const [component, text, props] = one(js,
    /text:([\w$]+),cwd:([\w$]+)\.markdownCwd,threadRef:\w+,skills:\2\.skills,className:\x60text-message-foreground user-message-markdown\x60/g,
    "user skill message");
  const display = require("../src/theo/skills.cjs").skillMessage;
  return js.replace(component, () =>
    component.replace("text:" + text, "text:myT3HomeSkillMessage(" + text + "," + props + ".skills)")) +
    "\nconst myT3HomeSkillMessage=" + display.toString() + ";\n";
}

// Stay inside the existing native permission guard. Only transform an explicit
// managed alias. A stale selection becomes a normal failed send, retaining the draft.
function patchMain(js, manifest) {
  const [, server] = one(js, /,([\w$]+)\.updateSettings,\{environmentId:\w+,input:\{patch:\{githubStarPromptDismissed:!0\}/g, "server settings");
  const [, use, threads] = one(js, /let \w+=([\w$]+)\(([\w$]+)\.archive,\w+\),\w+;[^;]{1,165};let \w+=\1\(\2\.unarchive,/g, "thread commands");
  const hook = one(js, new RegExp("function " + use +
    "\\(([\\w$]+),[\\w$]+,[\\w$]+\\)\\{[^;]{1,230};return [^;]{1,115}?async ([\\w$]+)=>[\\w$]+\\(\\2\\.environmentId\\)\\?([\\w$]+)\\(\\2\\):", "g"), "turn permission guard");
  const [original, command, target, run] = hook;
  const [, exit, cause] = one(js.slice(hook.index + original.length, hook.index + original.length + 145),
    /^([\w$]+)\(([\w$]+)\(new [\w$]+\(\{requiredScope:/g, "turn failure");
  // The minifier can name the callback parameter after the outer command.
  const wrapped = original.slice(0, -(run.length + target.length + 3))
    .replace("async " + target + "=>", "async myT3Request=>")
    .replace("(" + target + ".environmentId)", "(myT3Request.environmentId)") +
    "(" + command + ".label===" + threads + ".startTurn.label?myT3Home.skills.prepare(myT3Request).then(" +
    run + ",error=>" + exit + "(" + cause + "(error))):" + run + "(myT3Request)):";
  const [pins] = one(js, /import\{myT3HomePins\}from"\.\/PierreEntryIcon-[\w-]+\.js";/g, "terminal chunk");
  const sidebar = js.indexOf("myT3Home.connect(");
  const [, scope, operate] = one(js.slice(sidebar, sidebar + 60000),
    /canOperate:([\w$]+)\([\w$]+\.environmentId,([\w$]+)\),canTriage:[^;]{1,440}?isRunning:!([\w$]+)\([\w$]+\.runtime\),hasCompletedRun:([\w$]+)\(([\w$]+)\.latestRun,\5\.source\)/g,
    "thread permissions");
  const [start] = one(js, /\)\(\{primary:[\w$]+,summaries:[\w$]+,threadCommands:/g,"Home native API");
  const injected = "skillTerminal:myT3HomeTerminal,server:" + server +
    ",canOperate:env=>" + scope + "(env," + operate + "),runtime:" + JSON.stringify(manifest) + ",";
  return js.replace(pins, () => pins.replace("myT3HomePins", "myT3HomePins,myT3HomeTerminal"))
    .replace(original, () => wrapped).replace(start, () => ")({" + injected + start.slice(3)) +
    "\nexport {myT3Home};\n";
}

module.exports = { prepareSkills, patchStore, patchMain, patchChat, patchMessage };
