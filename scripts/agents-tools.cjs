"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// Keep the executable out of the web root and all repositories. Staging
// builds can target an isolated T3 home without touching the daily runtime.
function prepareRuntime(source) {
  if (process.env.MY_T3_OUTPUT && !process.env.MY_T3_HOME) return null;
  const home = path.resolve(process.env.MY_T3_HOME || process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"));
  const id = path.join(home, "userdata", "environment-id");
  if (!fs.existsSync(id)) return null;
  const environment = fs.readFileSync(id, "utf8").trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(environment)) return null;
  const command = process.env.MY_T3_NODE || (process.versions.electron ? process.env.npm_node_execpath : process.execPath);
  if (!command || !path.isAbsolute(command) || !fs.existsSync(command))
    throw new Error("Run npm run build with Node 22.13+ to install the Agent tools.");
  // npm may be using a different Node than the Electron process running the build.
  execFileSync(command, ["--no-warnings", "-e", 'require("node:sqlite").DatabaseSync || process.exit(1)'],
    { windowsHide: true, stdio: "pipe" });
  const base = path.join(home, "my-t3-frontend");
  const entry = path.join(base, "runtime", "tools", "server.cjs");
  const bin = source && path.resolve(source, "..", "bin.mjs");
  const pkg = source && path.resolve(source, "../../../..", "package.json");
  const version = pkg && fs.existsSync(pkg) && JSON.parse(fs.readFileSync(pkg, "utf8")).version;
  const cli = process.versions.electron && bin && fs.existsSync(bin) ? { exe: process.execPath, bin } : undefined;
  return {
    manifest: { command, entry, environment, version, cli },
    install() {
      for (const file of ["agents/memory", "agents/journal", "tools/session", "tools/linked-skills", "tools/lookup", "tools/task-store", "tools/tasks",
        "agents/skills", "tools/home", "tools/home-store", "tools/home-scope", "tools/home-runner", "tools/server",
        "tools/home-desk", "tools/home-flow", "tools/home-readers", "tools/home-native", "tools/home-provider",
        ...(["gitlab", "home-credentials", "home-review"].every(name =>
          fs.existsSync(path.join(__dirname, "..", "src", "tools", name + ".cjs"))) ?
          ["tools/gitlab", "tools/home-credentials", "tools/home-review"] : [])]) {
        const from = path.join(__dirname, "..", "src", file + ".cjs");
        const to = path.join(base, "runtime", file + ".cjs");
        fs.mkdirSync(path.dirname(to), { recursive: true });
        const temp = to + "." + process.pid + ".tmp";
        fs.copyFileSync(from, temp);
        fs.renameSync(temp, to);
      }
    },
  };
}

// T3's launch RPC doesn't accept thread tool overrides. For an enrolled local
// draft only, claim an empty thread with its own switches, then use the same
// native launch path as an existing blank thread. The original launch still
// owns the workspace, initial message, attachments, title and retry semantics.
function patchLaunch(js, one) {
  const [, dispatch] = one(js, /EnvironmentCommands\.createThread\x60\)\(function\*\(\w+\)\{return yield\*([\w$]+)\(\{type:\x60thread\.create\x60/g, "create thread");
  const [start, input, command, draft] = one(js,
    /EnvironmentCommands\.startThreadTurn\x60\)\(function\*\(([\w$]+)\)\{let ([\w$]+)=yield\*[^;]{1,480}?,([\w$]+)=\1\.bootstrap\?\.createThread,[^;]{1,210}?\.bootstrap\?\.prepareWorktree;/g, "start turn");
  const [reuse] = one(js, new RegExp("\\.launchThread,\\{commandId:" + command + ",creationSource:" + input +
    "\\.creationSource\\?\\?\\x60web\\x60,threadId:" + input + "\\.threadId,\\.\\.\\." + draft + "===void 0\\?\\{reuseExistingThread:!0\\}", "g"), "reuse blank draft");
  const claim =
    "if(" + draft + "&&(" + input + ".myT3AgentTools||" + input + ".myT3ReviewTools)){const d=" + draft + ",v=" + input + ";" +
    "yield*" + dispatch + "({type:'thread.create',commandId:'mta-create-'+v.threadId," +
    "createdBy:'user',creationSource:v.creationSource??'web',threadId:v.threadId,projectId:d.projectId," +
    "title:v.titleSeed??d.title,modelSelection:v.modelSelection??d.modelSelection,runtimeMode:v.runtimeMode," +
    "interactionMode:v.interactionMode,branch:d.branch??null,worktreePath:d.worktreePath??null," +
    "...(d.group?{group:d.group}:{}),toolOverrides:{mcpServers:v.myT3ReviewTools??{my_t3_agents:true}}});}";
  return js.replace(start, () => start + claim).replace(reuse,
    () => reuse.replace("..." + draft + "===void 0?", "...(" + draft + "===void 0||" + input + ".myT3AgentTools||" + input + ".myT3ReviewTools)?"));
}

function bindTools(js, one) {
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
    "(" + command + ".label===" + threads + ".startTurn.label?myT3Agents.prepareTurn(myT3Request).then(" +
    run + ",error=>" + exit + "(" + cause + "(error))):" + run + "(myT3Request)):";
  return { js: js.replace(original, () => wrapped), server, threads };
}
module.exports = { prepareRuntime, patchLaunch, bindTools };
