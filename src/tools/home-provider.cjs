"use strict";

// Workflow steps have no server.refreshProviders or tools.list session. Pin
// the desktop's fresh selection, then ask only that CLI for metadata. Neither
// a saved proof nor a project gets to supply an executable or launch options.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const child = require("node:child_process");
const readline = require("node:readline");
const { key, reject } = require("./session.cjs");
const { hash } = require("./home-scope.cjs");
const { blockedNames } = require("../agents/skills.cjs");

const win = process.platform === "win32";
const digest = value => hash(JSON.stringify(value));
const hex = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const object = value => !!value && typeof value === "object" && !Array.isArray(value);
const name = value => typeof value === "string" && value.trim() === value && value.length > 0;
const inside = (dir, file) => {
  const relative = path.relative(dir, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
};
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
const changed = "Provider, model, tool permissions or skill changed. Preview and approve again.";
const unavailable = "Cannot verify this T3 provider. Check its local installation and settings.";
const login = "Cannot verify the approved provider login. Sign in to the same account and preview again.";
const tools = "Cannot isolate external tools for untrusted input. Keep this workflow disabled.";
const skill = "The approved project skill is unavailable, shadowed or disabled.";
const cliPath = "Cannot verify the provider executable. Select its absolute native binary in T3.";

function local(file) {
  if (!name(file) || !path.isAbsolute(file) || /[\x00-\x1f]|(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(file) ||
      (win ? !/^[a-z]:[\\/][^:]*$/i.test(file) : file.startsWith("//"))) reject(unavailable);
  return path.resolve(file);
}

function directory(dir) {
  const file = local(dir);
  if (!stat(file)?.isDirectory() || key(fs.realpathSync.native(file)) !== key(file)) reject(unavailable);
  return file;
}

// Pin replacements and edits without storing paths, account details or file
// contents. Sign-in files are never read by Home.
function identity(file) {
  const s = stat(file);
  if (!s) return null;
  if (!s.isFile() || key(fs.realpathSync.native(file)) !== key(file)) reject(unavailable);
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String);
}

function json(file, required = false) {
  const info = identity(file);
  if (!info && !required) return {};
  if (!info || Number(info[2]) > 4 * 1024 * 1024) reject(unavailable);
  const contents = fs.readFileSync(file, "utf8");
  if (contents.includes("\ufffd")) reject(unavailable);
  const result = JSON.parse(contents.replace(/^\uFEFF/, ""));
  if (!object(result)) reject(unavailable);
  return result;
}

// T3 appends vendorCliInstallDirectories after PATH. An earlier wrapper,
// unknown install or relative search directory must stop the search.
function executable(provider, binary, project, user) {
  const expand = value => /^~[\\/]/.test(value) ? path.join(user, value.slice(2)) : value;
  let file;
  if (binary === provider) {
    const bin = path.join(user, ".local", "bin");
    const app = process.env.LOCALAPPDATA || path.join(user, "AppData", "Local");
    const vendor = win ? [bin, path.join(local(app), "Programs", "OpenAI", "Codex", "bin")] : [bin];
    const trusted = win ? vendor : [...vendor, "/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"];
    const extensions = win ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
    if (!process.env.PATH || (win && !extensions.some(s => /^\.exe$/i.test(s)))) reject(cliPath);
    for (const raw of [...process.env.PATH.split(path.delimiter), ...vendor]) {
      if (win && !raw.trim()) continue;
      const dir = local(win ? raw.trim().replace(/^"(.*)"$/, "$1") : raw);
      if (inside(project, dir)) reject(cliPath);
      for (const ext of extensions) {
        if (win && !/^\.[a-z0-9]+$/i.test(ext)) reject(cliPath);
        const candidate = path.join(dir, provider + ext);
        if (!stat(candidate)) continue;
        if (!trusted.some(d => key(d) === key(dir))) reject(cliPath);
        file = candidate;
        break;
      }
      if (file) break;
    }
    if (!file) reject(cliPath);
    const real = fs.realpathSync.native(file);
    const roots = [...trusted, path.join(user, ".local", "share", provider, "versions")];
    if (!roots.some(dir => inside(dir, real))) reject(cliPath);
    file = real;
  } else {
    if (!name(binary) || (!path.isAbsolute(binary) && !/^~[\\/]/.test(binary))) reject(cliPath);
    file = local(expand(binary));
  }
  if (inside(project, file) || (win && !/\.exe$/i.test(file)) || !identity(file)) reject(cliPath);
  fs.accessSync(file, fs.constants.X_OK);
  return file;
}

function toolPolicy(settings, project, config, untrusted) {
  // Mirrors shared/projectSettings.mergeProjectMcpServers, including a
  // switch-only override for an inherited server and default enabled=true.
  const entries = new Map();
  for (const rows of [settings.mcpServers, project.mcpServers]) {
    if (rows === undefined) continue;
    if (!object(rows)) reject(changed);
    for (const [id, row] of Object.entries(rows)) {
      if (!name(id) || !object(row) || (row.enabled !== undefined && typeof row.enabled !== "boolean")) reject(changed);
      const snippet = row.transport === undefined && ("command" in row || "url" in row || "serverUrl" in row);
      const transport = row.transport ?? (snippet ? row : entries.get(id)?.transport);
      if (!transport && rows === project.mcpServers) continue;
      if (!object(transport)) reject(changed);
      entries.set(id, { enabled: row.enabled ?? !(snippet && row.disabled === true), transport });
    }
  }
  const enabled = [...entries.keys()].filter(id => entries.get(id).enabled).sort();
  const browser = project.enableAgentBrowserAccess ?? settings.projectAgentBrowserAccessOverrides?.[config.project] ??
    settings.enableAgentBrowserAccess ?? true;
  const device = project.enableAgentDeviceAccess ?? settings.enableAgentDeviceAccess ?? false;
  const approvals = (settings.codexMcpToolApprovals || []).filter(row =>
    row.projectId === config.project && row.instanceId === config.instance);
  if (untrusted) {
    const risks = [enabled.length && "external MCP", browser !== false && "browser access",
      device !== false && "device access", approvals.length && "saved tool approvals"].filter(Boolean);
    if (risks.length) reject("Cannot isolate this project. Disable " + risks.join(", ") +
      " in the target T3 environment or use a separate environment.");
  }
  const disabled = blockedNames(settings, config.project);
  if (config.skill && [config.skillName, config.skill.split("/")[2]].some(n => disabled.has(n.toLowerCase())))
    reject(skill);
  return { enabled, policy: digest([enabled.map(id => [id, entries.get(id).transport]), [...disabled].sort(),
    settings.disabledAgentMcpServers, settings.mcpGatewayEnabled, browser, device, approvals]) };
}

// ClaudeProvider disables cloud MCP for its *probe*. The query in
// ClaudeAdapter instead receives the server env merged with the instance.
// Never infer the latter from our own child env or from a client flag.
const cloudMcp = "ENABLE_CLAUDEAI_MCP_SERVERS";

function providerEnvironment(instance, codex, untrusted) {
  const rows = instance.environment === undefined ? [] : instance.environment;
  if (!Array.isArray(rows) || rows.length > 1) reject(unavailable);
  const entry = rows[0];
  if (rows.length && (codex || !object(entry) || entry.name !== cloudMcp || entry.sensitive !== false ||
      Object.keys(entry).some(k => !["name", "value", "sensitive"].includes(k)) ||
      entry.value !== "false")) reject(unavailable);
  if (codex || !untrusted) return entry ? "instance" : null;
  if (!entry && process.env[cloudMcp] !== "false")
    reject("Cannot isolate Claude. Use a separate signed-in instance with a clean home and ENABLE_CLAUDEAI_MCP_SERVERS=false.");
  const allowed = { CLAUDE_CODE_ENTRYPOINT: "t3-code", CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
    CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  for (const k of Object.keys(process.env)) {
    if (k === cloudMcp || k === "CLAUDE_CONFIG_DIR") continue;
    // T3's SDK sets this on the server. ClaudeHome strips it before launch.
    if (k === "CLAUDE_AGENT_SDK_VERSION" && /^\d+(?:\.\d+)+$/.test(process.env[k] || "")) continue;
    if (/^(?:CLAUDE_|CLAUDECODE|MCP_|ENABLE_CLAUDE|ENABLE_LSP_TOOL|FORCE_CODE_TERMINAL)/i.test(k) &&
        (!Object.hasOwn(allowed, k) || allowed[k] !== process.env[k]))
      reject("Cannot isolate the Claude server environment. Use a separate T3 server without inherited CLI overrides.");
  }
  return entry ? "instance" : "server";
}

const emptyRecord = value => object(value) && Object.keys(value).length === 0;
const emptyList = value => Array.isArray(value) && value.length === 0;

// Unknown settings can change a tool, permission, connection or hook. Accept
// only inert values, including the flags in our metadata-only SDK request.
function restrictedSettings(settings) {
  if (!object(settings)) reject(tools);
  for (const [k, v] of Object.entries(settings)) {
    if (k === "$schema" && typeof v === "string") continue;
    if (["disableAllHooks", "disableClaudeAiConnectors", "disableSkillShellExecution"].includes(k) && v === true) continue;
    if (["enableAllProjectMcpServers", "syncClaudeAiPlugins", "syncClaudeAiSkills"].includes(k) && v === false) continue;
    if (["enabledMcpjsonServers", "allowedMcpServers"].includes(k) && emptyList(v)) continue;
    if (["mcpServers", "enabledPlugins", "hooks", "env", "extraKnownMarketplaces"].includes(k) && emptyRecord(v)) continue;
    if (k === "permissions" && object(v) && Object.keys(v).every(key =>
      key === "defaultMode" ? v[key] === "default" : key === "allow" && emptyList(v[key]))) continue;
    if (k === "skillOverrides" && object(v) && Object.values(v).every(x => x === "off")) continue;
    reject("Cannot isolate Claude settings. Check instance, project and managed permissions, plugins, hooks and tools.");
  }
}

// Same MCP locations as T3 AgentMcpServers.parseClaudeJson. Never look up
// credentials or return any profile values. Usage counters in this config
// change on ordinary CLI startup and are intentionally outside the proof.
function claudeLocalTools(file) {
  const profile = json(file);
  if (profile.projects !== undefined && !object(profile.projects)) reject(tools);
  for (const row of [profile, ...Object.values(profile.projects || {})]) {
    if (!object(row)) reject(tools);
    for (const name of ["mcpServers", "hooks", "enabledPlugins", "env", "permissions"]) {
      if (Object.hasOwn(row, name) && !emptyRecord(row[name])) reject(tools);
    }
    for (const name of ["allowedTools", "enabledMcpjsonServers", "mcpContextUris"]) {
      if (Object.hasOwn(row, name) && !emptyList(row[name])) reject(tools);
    }
    if (["primaryApiKey", "apiKeyHelper", "plugins", "extraKnownMarketplaces"].some(k => Object.hasOwn(row, k)) ||
        row.enableAllProjectMcpServers || row.claudeInChromeDefaultEnabled) reject(tools);
  }
}

// File MCP, plugins and hooks can be active even when tools.list and the
// strict probe both report no servers. Inspect the actual project ancestors
// without ever starting the provider in any of them.
function restrictedFiles(base, config, selected, managed, accountFile) {
  const roots = new Set([base]);
  const user = key(os.homedir());
  const forbidden = (dir, names) => {
    const found = names.find(name => stat(path.join(dir, name)));
    if (found) reject("Cannot isolate Claude with " + found + " in its home, project, parent or managed settings. Use a separate instance and project.");
  };
  for (let dir = config.path; ; dir = path.dirname(dir)) {
    forbidden(dir, [".mcp.json", ".claude-plugin"]);
    const git = stat(path.join(dir, ".git"));
    if (git && !git.isDirectory()) reject("Cannot isolate a linked checkout. Use a standalone project."); // linked checkout can inherit another root
    // A separate CLAUDE_CONFIG_DIR does not inherit the personal profile.
    if (key(dir) !== user || key(dir) === key(config.path)) {
      forbidden(dir, [".claude.json"]);
      roots.add(path.join(dir, ".claude"));
    }
    if (dir === path.dirname(dir)) break;
  }
  for (const dir of managed) {
    forbidden(dir, ["managed-mcp.json", "managed-settings.d", "plugins", "hooks"]);
    roots.add(path.join(dir, ".claude"));
  }
  const files = managed.map(dir => path.join(dir, "managed-settings.json"));
  for (const dir of roots) {
    if (!stat(dir)) continue;
    directory(dir);
    if (key(path.join(dir, ".claude.json")) !== key(accountFile)) forbidden(dir, [".claude.json"]);
    forbidden(dir, [".mcp.json", "mcp.json", "hooks", "hooks.json", "agents", "commands",
      "managed-mcp.json", "managed-settings.d", "managed-settings.json", ".claude-plugin"]);
    for (const name of ["plugins", "skills"]) {
      const folder = path.join(dir, name);
      if (!stat(folder)) continue;
      const allowed = name === "skills" && key(dir) === key(path.join(config.path, ".claude")) && selected;
      if (fs.readdirSync(directory(folder)).some(entry => entry !== allowed))
        reject("Cannot isolate additional Claude " + name + ". Use a dedicated instance and project with only the approved skill.");
    }
    files.push(path.join(dir, "settings.json"), path.join(dir, "settings.local.json"));
  }
  claudeLocalTools(accountFile);
  return files;
}

function checkClaudeSkill(config, restricted) {
  // openScope verifies the file digest at authorization. Also check the
  // invocation restrictions T3 applies when it scans folder skills.
  const file = path.join(config.path, config.skill);
  const meta = identity(file);
  if (!meta || Number(meta[2]) > 32768) reject(skill);
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!header || hash(text) !== config.digest) reject(skill);
  if (restricted && (text.includes("\ufffd") || /!\x60|^\s*!/m.test(text))) reject(skill);
  for (const line of header[1].split(/\r?\n/)) {
    // Hook definitions, allowed-tools and dynamic shell expansion in a Skill
    // must not grant an untrusted turn additional capabilities.
    if (restricted && line.trim() &&
        !/^(?:name|description|argument-hint|disable-model-invocation|user-invocable):[ \t]+[^{}\r\n]+$/.test(line))
      reject(skill);
    const entry = /^["']?(disable-model-invocation|user-invocable)["']?\s*:\s*(.*)$/i.exec(line);
    if (!entry) continue;
    const flag = entry[2].split("#")[0].trim().replace(/^["']|["']$/g, "");
    if (entry[1].toLowerCase() === "user-invocable" ? !/^(?:true|yes|y|on|1)$/i.test(flag) :
      !/^(?:false|no|n|off|0)$/i.test(flag)) reject(skill);
  }
}

function claudeSettings(base, config, selected, accountFile) {
  // ClaudeSkills.ts uses the folder name, with managed and user skills
  // preceding project skills. Do not resolve an alias to a different source.
  const managed = win ? [process.env.ProgramData, process.env.ProgramFiles].filter(Boolean)
    .map(root => path.join(local(root), "ClaudeCode")) :
    [process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code"];
  if (accountFile && win) {
    for (const root of ["C:\\Program Files\\ClaudeCode", "C:\\ProgramData\\ClaudeCode"])
      if (!managed.some(dir => key(dir) === key(root))) managed.push(root);
  }
  const files = accountFile ? restrictedFiles(base, config, selected, managed, accountFile) :
    [path.join(base, "settings.json"), path.join(config.path, ".claude", "settings.json"),
      path.join(config.path, ".claude", "settings.local.json"),
      ...managed.map(root => path.join(root, "managed-settings.json"))];
  if (selected) {
    checkClaudeSkill(config, !!accountFile);
    if (selected.toLowerCase() === "anthropic-skills" ||
        [base, ...managed.map(root => path.join(root, ".claude"))]
          .some(root => stat(path.join(root, "skills", selected, "SKILL.md")))) reject(skill);
  }
  if (managed.some(root => stat(path.join(root, "managed-mcp.json")))) reject(unavailable);
  for (const file of files) {
    const settings = json(file);
    if (accountFile) restrictedSettings(settings);
    if (settings.apiKeyHelper || (settings.env && Object.keys(settings.env).length) ||
        settings.modelOverrides || settings.availableModels || settings.permissions?.defaultMode === "bypassPermissions" ||
        (settings.skillOverrides !== undefined && !object(settings.skillOverrides))) reject(unavailable);
    if (selected && Object.entries(settings.skillOverrides || {}).some(([key, value]) =>
      key.toLowerCase() === selected.toLowerCase() && !["on", "name-only"].includes(value))) reject(skill);
  }
  return [...files, path.join(config.path, ".mcp.json")].map(identity);
}

function inspect(home, config) {
  const cwd = directory(path.join(directory(home), "userdata"));
  const projectPath = directory(config.path);
  const codex = config.provider === "codex";
  const driver = codex ? "codex" : "claudeAgent";
  if ((!codex && config.provider !== "claude") || !name(config.instance) || !name(config.project) ||
      !name(config.model) || !hex(config.profile) || config.threadId || config.toolOverrides ||
      (config.runtimeMode !== undefined && config.runtimeMode !== "approval-required") ||
      (config.untrusted !== undefined && typeof config.untrusted !== "boolean") || inside(projectPath, cwd))
    reject(changed);
  const untrusted = !!(config.untrusted || config.trigger === "gitlab_reviewer" || config.reader || config.adapter);
  const settings = json(path.join(cwd, "settings.json"), true);
  const instances = settings.providerInstances === undefined ? {} : settings.providerInstances;
  const projects = settings.projectSettingsOverrides === undefined ? {} : settings.projectSettingsOverrides;
  if (!object(projects) || !object(instances)) reject(unavailable);
  const project = Object.hasOwn(projects, config.project) ? projects[config.project] : {};
  const explicit = Object.hasOwn(instances, config.instance);
  const instance = explicit ? instances[config.instance] : (config.instance === driver ? { driver } : undefined);
  if (!object(project) || !object(instance) || instance.driver !== driver) reject(unavailable);
  const options = instance.config === undefined ? {} : instance.config;
  const override = project.providerInstances?.[config.instance];
  if (!object(options) || (override !== undefined && !object(override)) ||
      [instance.enabled, options.enabled, override?.enabled].some(flag => flag !== undefined && flag !== true) ||
      settings.providers?.[driver] ||
      options.launchArgs || options.shadowHomePath || (options.setupMode !== undefined && options.setupMode !== "existing") ||
      settings.providerModelPreferences?.[config.instance]?.hiddenModels?.includes(config.model) ||
      process.env.T3CODE_DEV_MANAGED_POLICY_PATH) reject(unavailable);
  const cloud = providerEnvironment(instance, codex, untrusted);
  const user = local(os.homedir());
  const binary = options.binaryPath || instance.binaryPath || config.provider;
  const source = digest([binary, options.homePath || ""]);
  const program = executable(config.provider, binary, projectPath, user);
  const variable = codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const fallback = "~/" + (codex ? ".codex" : ".claude");
  const memory = (options.homePath || fallback).replaceAll("\\", "/").replace(/\/+$/, "");
  const base = options.homePath || process.env[variable] || fallback;
  // An inherited config directory is resolved by the actual CLI against
  // its cwd. A shell-style relative path cannot identify one account.
  if (cloud && !options.homePath && process.env[variable]) local(process.env[variable]);
  const root = directory(/^~[\\/]/.test(base) ? path.join(user, base.slice(2)) : base);
  if (inside(projectPath, root) || Object.keys(process.env).some(k => codex ?
    /^(?:OPENAI_|CODEX_(?:API_KEY|ACCESS_TOKEN|BASE_URL|AUTH|INTERNAL_ORIGINATOR_OVERRIDE))/i.test(k) :
    /^(?:ANTHROPIC_|CLAUDE_CODE_(?:OAUTH|USE_|PLUGIN_DIRS|API_KEY|BASE_URL))/i.test(k))) reject(login);
  let selected = null;
  if (config.skill !== undefined) {
    if (!name(config.skillName) || !hex(config.digest) ||
        !/^\.(codex|agents|claude)\/skills\/[a-z0-9][a-z0-9_-]{0,99}\/SKILL\.md$/i.test(config.skill) ||
        config.skill.startsWith(".claude/") === codex) reject(skill);
    selected = codex ? config.skillName : config.skill.split("/")[2];
  }
  const { enabled, policy } = toolPolicy(settings, project, config, untrusted);
  // Only an explicit CLAUDE_CONFIG_DIR moves the global MCP configuration
  // into the instance directory. A default CLI uses ~/.claude.json.
  const defaultClaudeHome = !codex && !options.homePath && !process.env.CLAUDE_CONFIG_DIR;
  const accountFile = !codex && untrusted ? path.join(defaultClaudeHome ? user : root, ".claude.json") : null;
  const files = codex ? [path.join(root, "config.toml"), path.join(projectPath, ".codex", "config.toml")].map(identity)
    : claudeSettings(root, config, selected, accountFile);
  if (cloud) files.push([cloud, accountFile]);
  const executableId = digest(identity(program));
  const binding = digest([cwd, config.project, projectPath, config.provider, config.instance, config.model, config.profile,
    config.skill, config.skillName, config.digest, untrusted, source, program, executableId, root, memory,
    explicit, instance.usageAccess, options.customModels, policy, files]);
  return { cwd, program, executableId, root, variable, memory, source, binding, driver, selected, enabled, untrusted,
    defaultClaudeHome };
}

function captureProvider(home, config, stamp) {
  try {
    const state = inspect(home, config);
    if (stamp?.instance !== config.instance || stamp.driver !== state.driver || stamp.model !== config.model ||
        stamp.profile !== config.profile || stamp.source !== state.source || stamp.skill !== state.selected ||
        !Array.isArray(stamp.mcp) || digest([...stamp.mcp].sort()) !== digest(state.enabled) ||
        !name(stamp.version)) reject(changed);
    if (config.provider === "codex" ? stamp.authType !== "chatgpt" :
        !["pro", "max", "team", "enterprise"].includes(stamp.authType)) reject(login);
    const native = digest([stamp.authType, stamp.version]);
    return { v: 1, native, binding: digest([native, state.binding]) };
  } catch (error) {
    if (error.public) throw error;
    reject(unavailable);
  }
}

// Use only the credentials the selected vendor CLI can locate for itself.
// Do not forward the helper's channel, project variables, API keys or hooks.
function environment(state) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const k of ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "SystemRoot",
    "WINDIR", "ProgramFiles", "ProgramData", "LANG", "LC_ALL", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME",
    "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  env.PATH = [path.dirname(state.program), ...(win ?
    (env.SystemRoot ? [path.join(env.SystemRoot, "System32")] : []) : ["/usr/bin", "/bin"])].join(path.delimiter);
  if (!state.defaultClaudeHome) env[state.variable] = state.root;
  if (state.driver === "codex") env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "T3 Code";
  else Object.assign(env, { CLAUDE_CODE_ENTRYPOINT: "t3-code", ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    CLAUDE_CODE_AUTO_CONNECT_IDE: "0", CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" });
  return env;
}

async function probe(state, args, interact) {
  if (digest(identity(state.program)) !== state.executableId) reject(cliPath);
  const proc = child.spawn(state.program, args, { cwd: state.cwd, shell: false, windowsHide: true,
    env: environment(state), stdio: ["pipe", "pipe", "ignore"] });
  let fail;
  const failed = new Promise((_, reject) => { fail = () => reject(Error()); });
  const timer = setTimeout(fail, 15000);
  proc.on("error", fail);
  proc.stdin.on("error", fail);
  proc.stdout.on("error", fail);
  let size = 0;
  proc.stdout.on("data", chunk => { if ((size += chunk.length) > 4 * 1024 * 1024) fail(); });
  const closed = new Promise(resolve => proc.once("close", code => code === 0 ? resolve() : fail()));
  async function read() {
    if (!interact) {
      const chunks = [];
      proc.stdout.on("data", part => chunks.push(part));
      proc.stdin.end();
      await closed;
      return Buffer.concat(chunks).toString("utf8").trim();
    }
    const lines = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    lines.on("error", fail);
    const iterator = lines[Symbol.asyncIterator]();
    const send = message => proc.stdin.write(JSON.stringify(message) + "\n");
    const next = async () => {
      const row = await iterator.next();
      if (row.done || row.value.includes("\ufffd")) reject(unavailable);
      return JSON.parse(row.value);
    };
    try { return await interact(send, next); }
    finally { lines.close(); }
  }
  try { return await Promise.race([read(), failed]); }
  finally {
    clearTimeout(timer);
    proc.stdin.end();
    if (proc.exitCode === null) proc.kill();
    proc.stdout.destroy();
  }
}

function account(state, config, email, workspace) {
  // This is the v1 data.cjs providerScope tuple. An absent ID stays absent.
  // Never retry a mismatch with just the label, another home or a default.
  if (!name(email) || !email.includes("@") || (workspace != null && !name(workspace)) ||
      digest([state.memory, null, workspace, email, null]) !== config.profile) reject(login);
}

function checkRoute(settings, requirements, untrusted) {
  // CodexAdapter maps approval-required to read-only, untrusted and the user.
  // Managed requirements may disallow a mode even on an authenticated CLI.
  const allowed = (list, value) => list == null || (Array.isArray(list) && list.includes(value));
  if (requirements !== null && (!object(requirements) ||
      !allowed(requirements.allowedLoginMethods, "chatgpt") || !allowed(requirements.allowedSandboxModes, "read-only") ||
      !allowed(requirements.allowedApprovalPolicies, "untrusted") || requirements.autoReview?.requiredOnModels?.length ||
      (requirements.modelProvider ?? "openai") !== "openai" || requirements.chatgptBaseUrl ||
      requirements.modelProviders?.openai || requirements.defaultPermissions || requirements.allowedPermissionProfiles))
    reject(unavailable);
  if (!object(settings) || (settings.model_provider ?? "openai") !== "openai" ||
      settings.profile || settings.openai_base_url || settings.chatgpt_base_url || settings.model_providers?.openai ||
      settings.forced_login_method === "api" || settings.approval_policy === "never" ||
      settings.sandbox_mode === "danger-full-access" || (settings.approvals_reviewer ?? "user") !== "user")
    reject(unavailable);
  if (!untrusted) return;
  // tools.list covers T3's MCP servers only. Without an affirmative check
  // of the CLI's project-effective settings the probe cannot isolate a turn.
  if (!allowed(requirements?.allowedWebSearchModes, "disabled") || settings.web_search !== "disabled")
    reject("Cannot isolate Codex web search. Set web_search to disabled in the dedicated Codex instance.");
  if (!object(settings.mcp_servers) || Object.values(settings.mcp_servers).some(m => m?.enabled !== false))
    reject("Cannot isolate Codex MCP. Use a dedicated instance without enabled MCP servers.");
  if (settings.features?.apps !== false || settings.features?.plugins !== false ||
      requirements?.featureRequirements?.apps || requirements?.featureRequirements?.plugins)
    reject("Cannot isolate Codex extensions. Set features.apps and features.plugins to false in a dedicated instance.");
  if (settings.notify ||
      [settings.plugins, settings.apps, settings.hooks, settings.marketplaces]
        .some(group => group != null && (!object(group) || Object.keys(group).length)))
    reject("Cannot isolate Codex. Check for configured notifications, hooks, apps, plugins or marketplaces.");
}

async function codex(state, config) {
  return probe(state, ["app-server"], async (send, next) => {
    let id = 0;
    const call = async (method, params) => {
      send({ id: ++id, method, params });
      while (true) {
        const row = await next();
        if (["account/updated", "skills/changed", "config/changed"].includes(row.method)) reject(changed);
        if (!Object.hasOwn(row, "id") && name(row.method)) continue;
        if (row.id !== id || row.error || !object(row.result) || row.method) reject(unavailable);
        return row.result;
      }
    };
    const init = await call("initialize", { clientInfo: { name: "T3 Code", title: "T3 Code", version: "0.1.17" },
      capabilities: { experimentalApi: true } });
    if (key(local(init.codexHome)) !== key(state.root)) reject(login);
    const version = init.userAgent?.match(/\/([^\s]+)/)?.[1];
    send({ method: "initialized" });
    const auth = await call("account/read", { refreshToken: false });
    if (auth.requiresOpenaiAuth !== true || auth.account?.type !== "chatgpt" || !name(auth.account.email))
      reject(login);
    const { config: effective } = await call("config/read", { cwd: config.path, includeLayers: false });
    const { requirements } = await call("configRequirements/read");
    checkRoute(effective, requirements, state.untrusted);
    // T3 gets the workspace from this metadata, not from the plan label.
    const quota = await call("account/rateLimits/read", null);
    if (!object(quota.rateLimits)) reject(login);
    account(state, config, auth.account.email, quota.accountId);
    const seen = new Set();
    let cursor, matches = 0;
    do {
      const page = await call("model/list", cursor ? { cursor } : {});
      if (!Array.isArray(page.data)) reject(changed);
      matches += page.data.filter(model => model.model === config.model && model.hidden === false).length;
      cursor = page.nextCursor;
      if (cursor != null && (!name(cursor) || seen.has(cursor) || seen.size >= 32)) reject(changed);
      seen.add(cursor);
    } while (cursor);
    if (matches !== 1) reject(changed);
    if (state.selected) {
      const { data } = await call("skills/list", { cwds: [config.path], forceReload: true });
      const workspace = data?.[0];
      if (!Array.isArray(data) || data.length !== 1 || key(local(workspace.cwd)) !== key(config.path) ||
          !Array.isArray(workspace.errors) || workspace.errors.length || !Array.isArray(workspace.skills)) reject(skill);
      const expected = key(path.join(config.path, config.skill));
      const rows = workspace.skills.filter(s => s.name === state.selected || key(local(s.path)) === expected);
      const row = rows[0];
      if (rows.length !== 1 || row.name !== state.selected || key(local(row.path)) !== expected ||
          row.scope !== "repo" || row.enabled !== true || row.userInvocable === false || row.pluginId) reject(skill);
    }
    return digest([auth.account.type, version]);
  });
}

async function claude(state, config) {
  const version = (await probe(state, ["--version"])).match(/^(\d+\.\d+\.\d+)\s+\(Claude Code\)$/)?.[1];
  const auth = JSON.parse(await probe(state, ["auth", "status", "--json"]));
  if (auth.loggedIn !== true || auth.authMethod !== "claude.ai" || auth.apiProvider !== "firstParty" ||
      (auth.apiKeySource && auth.apiKeySource !== "none")) reject(login);
  account(state, config, auth.email, auth.orgId);
  // No user message, session resume, workspace cwd or permission handler.
  // In restricted mode check the CLI's view of managed/user settings too.
  const args = ["--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
    "--strict-mcp-config", "--no-session-persistence", "--setting-sources", "user",
    "--settings", JSON.stringify({ disableAllHooks: true }), "--tools", ""];
  return probe(state, args, async (send, next) => {
    const call = async subtype => {
      send({ type: "control_request", request_id: subtype, request: { subtype } });
      const row = await next();
      if (row.type !== "control_response" || row.response?.request_id !== subtype ||
          row.response.subtype !== "success" || !object(row.response.response)) reject(unavailable);
      return row.response.response;
    };
    const init = await call("initialize");
    const account = init.account;
    if (!object(account) ||
        (account.apiProvider !== undefined && account.apiProvider !== "firstParty") ||
        !["claude.ai", "oauth"].includes(account.tokenSource) || account.email !== auth.email ||
        account.subscriptionType !== auth.subscriptionType ||
        (account.apiKeySource && account.apiKeySource !== "none")) reject(login);
    if (["default", "opus", "sonnet", "haiku"].includes(config.model) || !Array.isArray(init.models) ||
        init.models.some(model => model.value === config.model && model.resolvedModel && model.resolvedModel !== config.model) ||
        !init.models.some(model => name(model.value) && model.value !== "default" &&
          (model.resolvedModel || model.value) === config.model)) reject(changed);
    if (state.untrusted) {
      const settings = await call("get_settings");
      restrictedSettings(settings.effective);
      if (!Array.isArray(settings.sources)) reject(tools);
      for (const source of settings.sources) {
        if (!["userSettings", "flagSettings", "user", "flag"].includes(source?.source ?? source)) reject(tools);
        if (source?.settings !== undefined) restrictedSettings(source.settings);
      }
      // Positive results are disqualifying. An empty result here alone
      // cannot establish what the less restrictive T3 query would load.
      if ([init.plugins, init.mcpServers, init.mcp_servers].some(x => x !== undefined && !emptyList(x)) ||
          !emptyList((await call("mcp_status")).mcpServers)) reject(tools);
    }
    return digest([auth.subscriptionType, version]);
  });
}

async function verifyProvider(home, config, proof) {
  try {
    if (proof?.v !== 1 || !hex(proof.native) || !hex(proof.binding)) reject(changed);
    const checked = () => {
      const state = inspect(home, config);
      if (digest([proof.native, state.binding]) !== proof.binding) reject(changed);
      return state;
    };
    const state = checked();
    const current = await (state.driver === "codex" ? codex : claude)(state, config);
    if (current !== proof.native) reject(changed);
    checked(); // Detect a change while the CLI was answering.
    return true;
  } catch (error) {
    if (error.public) throw error;
    reject(unavailable);
  }
}

module.exports = { captureProvider, verifyProvider };
