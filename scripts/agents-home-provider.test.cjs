"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const child = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { hash } = require("../src/tools/home-scope.cjs");
const { captureProvider, verifyProvider } = require("../src/tools/home-provider.cjs");

const win = process.platform === "win32";
const fingerprint = (...parts) => hash(JSON.stringify(parts));
const secret = "must-not-reach-a-child-or-an-error";
const email = "offline@example.invalid";
const refused = error => error.public === true && !error.message.includes(secret) && !error.message.includes(email);

// Files are local fixtures, and even the fake executable is never run. No
// discovery against the machine's PATH, vendor homes or installed CLIs.
function fixture(t, provider = "codex", defaults = false) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, "provider-test-"));
  const file = (...parts) => path.join(root, ...parts);
  const put = (p, value) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o700 });
  };
  const old = process.env;
  const user = file("account");
  process.env = { USERPROFILE: user, HOME: user, PATH: file("empty"), PATHEXT: ".COM;.EXE;.CMD;.BAT",
    ProgramData: file("policy"), ProgramFiles: file("programs"), LOCALAPPDATA: file("local"),
    GITLAB_TOKEN: secret, NODE_OPTIONS: secret, MY_T3_HOME_CHANNEL: secret };
  t.mock.method(os, "homedir", () => user);
  // An ancestor search must never touch the host's real policy or profile.
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (p, ...args) => {
    const rel = path.relative(root, p);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return undefined;
    return lstat(p, ...args);
  });
  t.after(() => {
    process.env = old;
    assert.equal(path.dirname(fs.realpathSync.native(root)), temp);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = file("t3"), project = file("project"), base = file("account", "." + provider);
  const codex = provider === "codex";
  const driver = codex ? "codex" : "claudeAgent";
  const instance = defaults ? driver : "lab-" + driver;
  const model = codex ? "gpt-lab" : "claude-opus-5-5";
  const binary = provider + (win ? ".exe" : "");
  const installed = win && codex ? file("local", "Programs", "OpenAI", "Codex", "bin", binary) :
    file("account", ".local", "bin", binary);
  const program = defaults ? installed : file("bin", binary);
  put(program, "isolated binary marker");
  fs.mkdirSync(base, { recursive: true });
  const settings = { enableAgentBrowserAccess: false, enableAgentDeviceAccess: false, projectSettingsOverrides: { lab: {} },
    providerInstances: defaults ? {} : { [instance]: { driver, enabled: true,
      config: { binaryPath: program, homePath: base, ...(codex && { setupMode: "existing" }) } } } };
  const save = () => put(file("t3", "userdata", "settings.json"), settings);
  save();
  const source = "." + provider + "/skills/review/SKILL.md";
  const text = "---\r\nname: review\r\ndescription: Offline\r\n---\r\nReview the sample.";
  put(path.join(project, source), text);
  const profile = id => fingerprint(defaults ? "~/." + provider : base.replaceAll("\\", "/"), null, id, email, null);
  const config = { project: "lab", path: project, instance, provider, model, profile: profile(null),
    skill: source, skillName: "review", digest: hash(text), prompt: secret, trigger: "interval", untrusted: codex };
  const version = codex ? "0.164.0" : "2.1.321";
  const stamp = { instance, driver, model, profile: config.profile, version, authType: codex ? "chatgpt" : "pro",
    source: defaults ? fingerprint(provider, "") : fingerprint(program, base), skill: config.skillName, mcp: [] };
  const row = { name: "review", path: path.join(project, source), enabled: true, scope: "repo" };
  const effective = { model_provider: "openai", approval_policy: "on-request", sandbox_mode: "workspace-write",
    mcp_servers: {}, features: { apps: false, plugins: false }, web_search: "disabled", plugins: {} };
  const auth = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email, subscriptionType: "pro" };
  const replies = {
    initialize: { userAgent: "codex-cli/" + version + " (local)", codexHome: base },
    "account/read": { account: { type: "chatgpt", email, planType: "plus" }, requiresOpenaiAuth: true },
    "account/rateLimits/read": { rateLimits: {} },
    "config/read": { config: effective },
    "configRequirements/read": { requirements: null },
    "model/list": { data: [{ model, hidden: false }], nextCursor: null },
    "skills/list": { data: [{ cwd: project, skills: [row], errors: [] }] },
    auth, version: version + " (Claude Code)",
    get_settings: { effective: {}, sources: [] }, mcp_status: { mcpServers: [] },
    claude: { account: { email, subscriptionType: "pro", tokenSource: "claude.ai", apiProvider: "firstParty" },
      models: [{ value: model }] },
  };
  const calls = [], requests = [];
  const lab = { home, project, file, settings, save, base, program, config, stamp, profile, put, row, auth,
    effective, replies, calls, requests, capture: () => captureProvider(home, config, stamp),
    verify: proof => verifyProvider(home, config, proof) };
  t.mock.method(child, "spawn", (exe, args, options) => {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null,
      kill() { this.killed = true; this.stdout.end(); } });
    calls.push({ exe, args, options, proc });
    if (lab.start) lab.start(proc);
    else if (["--version", "auth"].includes(args[0])) {
      queueMicrotask(() => {
        proc.stdout.end((args[0] === "auth" ? JSON.stringify(replies.auth) : replies.version) + "\r\n");
        proc.exitCode = lab.code || 0;
        proc.emit("close", proc.exitCode);
      });
    } else proc.stdin.on("data", data => {
      const msg = JSON.parse(data.toString());
      requests.push(msg);
      if (msg.method === "initialized") return;
      const key = codex ? msg.method : msg.request.subtype === "initialize" ? "claude" : msg.request.subtype;
      const result = typeof replies[key] === "function" ? replies[key](msg) : replies[key];
      const response = codex ? { id: msg.id, result } :
        { type: "control_response", response: { request_id: msg.request_id, subtype: "success", response: result } };
      proc.stdout.write(JSON.stringify(response) + "\r\n");
    });
    return proc;
  });
  return lab;
}

for (const provider of ["codex", "claude"]) {
  test(provider + " pins a custom instance and uses only read-only metadata from a private cwd", async t => {
    const l = fixture(t, provider);
    const proof = JSON.parse(JSON.stringify(l.capture()));
    assert.deepEqual(Object.keys(proof).sort(), ["binding", "native", "v"]);
    for (const value of [email, secret, l.project, l.base, l.program, l.config.profile, l.config.model])
      assert.equal(JSON.stringify(proof).includes(value), false);
    assert.equal(l.calls.length, 0);
    assert.equal(await l.verify(proof), true);
    for (const { exe, args, options } of l.calls) {
      assert.equal(exe, l.program);
      assert.equal(options.shell, false);
      assert.equal(options.windowsHide, true);
      assert.equal(options.cwd, l.file("t3", "userdata"));
      assert.equal(options.env[provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"], l.base);
      assert.equal(JSON.stringify([args, options, l.requests]).includes(secret), false);
    }
    if (provider === "codex") {
      assert.deepEqual(l.calls.map(c => c.args), [["app-server"]]);
      assert.deepEqual(l.requests.map(m => m.method), ["initialize", "initialized", "account/read", "config/read",
        "configRequirements/read", "account/rateLimits/read", "model/list", "skills/list"]);
      assert.deepEqual(l.requests[2].params, { refreshToken: false });
      assert.deepEqual(l.requests[3].params, { cwd: l.project, includeLayers: false });
      assert.deepEqual(l.requests.at(-1).params, { cwds: [l.project], forceReload: true });
    } else {
      assert.deepEqual(l.calls.slice(0, 2).map(c => c.args), [["--version"], ["auth", "status", "--json"]]);
      assert.ok(l.calls[2].args.includes("--strict-mcp-config"));
      assert.ok(l.calls[2].args.includes("--no-session-persistence"));
      assert.ok(l.calls[2].args.includes(JSON.stringify({ disableAllHooks: true })));
      assert.equal(l.requests.length, 1);
      assert.equal(l.requests[0].type, "control_request");
      assert.equal(l.requests[0].request.subtype, "initialize");
    }
  });

  test(provider + " supports the T3 vendor install without explicit paths or a skill", async t => {
    const l = fixture(t, provider, true);
    for (const field of ["digest", "skillName", "skill"]) delete l.config[field];
    l.stamp.skill = null;
    const proof = l.capture();
    assert.equal(await l.verify(proof), true);
    assert.equal(l.calls[0].exe.toLowerCase(), l.program.toLowerCase());
    assert.equal(l.requests.some(r => r.method === "skills/list"), false);
    const count = l.calls.length;
    l.put(l.file("empty", provider + (win ? ".cmd" : "")), "untrusted");
    await assert.rejects(l.verify(proof), refused);
    assert.equal(l.calls.length, count);
  });
}

test("capture rejects stale stamps, unknown authentication, missing restrictions and unrelated instances", t => {
  const l = fixture(t);
  for (const [field, value] of Object.entries({ instance: "codex", model: "other", profile: hash("other"),
    driver: "claudeAgent", authType: "apiKey", version: null, source: hash("other"), skill: null, mcp: undefined }))
    assert.throws(() => captureProvider(l.home, l.config, { ...l.stamp, [field]: value }), refused);
  for (const extra of [{ provider: "other" }, { threadId: "existing" }, { runtimeMode: "full-access" },
    { toolOverrides: {} }, { untrusted: "no" }, { skill: ".claude/skills/review/SKILL.md" }])
    assert.throws(() => captureProvider(l.home, { ...l.config, ...extra }, l.stamp), refused);
  l.settings.providerInstances.codex = l.settings.providerInstances[l.config.instance];
  delete l.settings.providerInstances[l.config.instance];
  l.save();
  assert.throws(l.capture, refused);
  assert.equal(l.calls.length, 0);
});

test("provider, project, binary, flags and proof changes fail before executing a CLI", async t => {
  const l = fixture(t), proof = l.capture();
  for (const p of [undefined, {}, { ...proof, v: 2 }, { ...proof, native: hash("wrong") }])
    await assert.rejects(l.verify(p), refused);
  for (const change of [{ untrusted: false }, { model: "new" }, { profile: hash("new") },
    { project: "another" }, { digest: hash("changed") }, { instance: "codex" }])
    await assert.rejects(verifyProvider(l.home, { ...l.config, ...change }, proof), refused);
  const initial = structuredClone(l.settings);
  const id = l.config.instance;
  for (const change of [
    s => { s.providerInstances[id].enabled = false; },
    s => { s.providerInstances[id].enabled = "false"; },
    s => { s.providerInstances[id].environment = {}; },
    s => { s.providerModelPreferences = { [id]: { hiddenModels: [l.config.model] } }; },
    s => { s.providerInstances[id].config.enabled = false; },
    s => { s.providerInstances[id].driver = "claudeAgent"; },
    s => { s.projectSettingsOverrides.lab.providerInstances = { [id]: { enabled: false } }; },
    s => { s.providerInstances[id].config.setupMode = "managed"; },
    s => { s.providerInstances[id].config.shadowHomePath = l.base; },
    s => { s.providerInstances[id].config.launchArgs = "--profile another"; },
    s => { s.providerInstances[id].environment = [{ name: "OPENAI_API_KEY", value: secret }]; },
    s => { s.providerInstances[id].config.binaryPath = l.file("project", "codex.exe"); },
    s => { s.disabledSkills = ["REVIEW"]; },
  ]) {
    const settings = structuredClone(initial);
    change(settings);
    l.put(l.file("t3", "userdata", "settings.json"), settings);
    await assert.rejects(l.verify(proof), refused);
  }
  l.save();
  process.env.OPENAI_API_KEY = secret;
  await assert.rejects(l.verify(proof), refused);
  delete process.env.OPENAI_API_KEY;
  l.put(l.program, "replaced");
  await assert.rejects(l.verify(proof), refused);
  assert.equal(l.calls.length, 0);
});

test("untrusted input requires no effective MCP servers, browser, device or stored T3 tool grants", async t => {
  const l = fixture(t);
  const project = l.settings.projectSettingsOverrides.lab;
  const server = { transport: { type: "stdio", command: "fake", args: [], env: [] } };
  l.settings.mcpServers = { inherited: server, hidden: { ...server, enabled: false } };
  l.save();
  assert.throws(l.capture, /isolate/);
  project.mcpServers = { inherited: { enabled: false }, absent: { enabled: true } };
  l.save();
  const proof = l.capture();
  await l.verify(proof);
  for (const patch of [{ hidden: { enabled: true } }, { added: server }, { added: { command: "demo" } }]) {
    project.mcpServers = { inherited: { enabled: false }, ...patch };
    l.save();
    await assert.rejects(l.verify(proof), /isolate/);
  }
  project.mcpServers = { inherited: { enabled: false } };
  for (const flag of ["enableAgentBrowserAccess", "enableAgentDeviceAccess"]) {
    project[flag] = true;
    l.save();
    await assert.rejects(l.verify(proof), /isolate/);
    delete project[flag];
  }
  l.settings.codexMcpToolApprovals = [{ instanceId: l.config.instance, projectId: "lab", server: "t3-code", tool: "browser" }];
  l.save();
  await assert.rejects(l.verify(proof), /isolate/);
  assert.equal(l.calls.length, 1);
});

test("trusted tasks pin effective T3 transports and disabled names without saving them", async t => {
  const l = fixture(t);
  l.config.untrusted = false;
  l.settings.disabledSkills = ["review"];
  l.settings.projectSettingsOverrides.lab.disabledSkills = { Review: false };
  l.settings.mcpServers = { approved: { transport: { type: "http", url: "https://example.invalid", headers: { key: secret } } } };
  l.save();
  assert.throws(l.capture, refused);
  l.stamp.mcp = ["approved"];
  const proof = l.capture();
  await l.verify(proof);
  assert.equal(JSON.stringify(proof).includes(secret), false);
  l.settings.mcpServers.approved.transport.url = "https://another.invalid";
  l.save();
  await assert.rejects(l.verify(proof), refused);
  l.settings.mcpServers.approved.transport.url = "https://example.invalid";
  l.settings.disabledAgentMcpServers = ["local"];
  l.save();
  await assert.rejects(l.verify(proof), refused);
});

test("Codex checks the effective project route and rejects unknown or enabled native tools", async t => {
  const l = fixture(t), proof = l.capture();
  for (const changes of [
    { profile: "other" }, { model_provider: "gateway" }, { openai_base_url: "https://gateway.invalid" }, { approval_policy: "never" },
    { sandbox_mode: "danger-full-access" }, { mcp_servers: undefined }, { mcp_servers: { remote: {} } },
    { web_search: "live" }, { features: { apps: true } }, { features: {} }, { plugins: { demo: {} } },
    { hooks: { start: [] } }, { notify: ["run"] },
  ]) {
    l.replies["config/read"] = { config: { ...l.effective, ...changes } };
    await assert.rejects(l.verify(proof), refused);
  }
  assert.equal(l.requests.some(r => r.method === "model/list"), false);
});

test("Codex requirements must allow approval-required on the authenticated first-party route", async t => {
  const l = fixture(t), proof = l.capture();
  for (const requirements of [undefined, { allowedLoginMethods: ["api"] }, { allowedSandboxModes: ["workspace-write"] },
    { allowedApprovalPolicies: ["never"] }, { allowedWebSearchModes: ["live"] }, { modelProvider: "external" },
    { featureRequirements: { apps: true } }]) {
    l.replies["configRequirements/read"] = { requirements };
    await assert.rejects(l.verify(proof), refused);
  }
  l.replies["configRequirements/read"] = { requirements: { allowedLoginMethods: ["chatgpt"],
    allowedSandboxModes: ["read-only"], allowedApprovalPolicies: ["untrusted"] } };
  await l.verify(proof);
});

test("Codex pins workspace and email, rejects API keys, stale versions, missing or hidden models", async t => {
  const l = fixture(t);
  l.config.profile = l.stamp.profile = l.profile("org1");
  l.replies["account/rateLimits/read"].accountId = "org1";
  const proof = l.capture();
  await l.verify(proof);
  for (const [key, reply] of [
    ["account/read", { requiresOpenaiAuth: true, account: { type: "chatgpt", email: "another@example.invalid" } }],
    ["account/read", { requiresOpenaiAuth: true, account: { type: "apiKey", email } }],
    ["account/read", { requiresOpenaiAuth: false, account: { type: "chatgpt", email } }],
    ["account/read", { requiresOpenaiAuth: true, account: null }],
    ["account/rateLimits/read", {}], ["account/rateLimits/read", { accountId: "org2" }],
    ["initialize", { ...l.replies.initialize, userAgent: "codex/0.1" }],
    ["initialize", { ...l.replies.initialize, codexHome: l.project }],
    ["model/list", { data: [{ model: l.config.model, hidden: true }] }],
    ["model/list", { data: [{ model: "other", hidden: false }] }],
    ["model/list", { data: [{ model: l.config.model, hidden: false }], nextCursor: "loop" }],
  ]) {
    const old = l.replies[key];
    l.replies[key] = reply;
    await assert.rejects(l.verify(proof), refused);
    l.replies[key] = old;
  }
  const last = l.replies["model/list"];
  l.replies["model/list"] = r => r.params.cursor === "p2" ? last : { data: [], nextCursor: "p2" };
  await l.verify(proof);
});

test("Codex rejects missing, disabled, shadowed, wrong-scope or partial workspace catalogs", async t => {
  const l = fixture(t), proof = l.capture();
  const other = { ...l.row, path: l.file("other", "SKILL.md") };
  for (const change of [{ skills: [] }, { skills: [other] }, { skills: [l.row, other] },
    { skills: [{ ...l.row, enabled: false }] }, { skills: [{ ...l.row, name: "renamed" }] },
    { skills: [{ ...l.row, scope: "user" }] }, { cwd: l.base }, { errors: [{ message: secret }] }]) {
    l.replies["skills/list"] = { data: [{ cwd: l.project, skills: [l.row], errors: [], ...change }] };
    await assert.rejects(l.verify(proof), refused);
  }
});

test("Claude refuses missing cloud isolation and CLI identity, version, model or project policy drift", async t => {
  const l = fixture(t, "claude"), proof = l.capture();
  assert.throws(() => captureProvider(l.home, { ...l.config, untrusted: true }, l.stamp), /isolate/);
  for (const changes of [{ email: "other@example.invalid" }, { loggedIn: false }, { authMethod: "api_key" },
    { orgId: "other-org" }, { apiProvider: "bedrock" }, { apiKeySource: "environment" }]) {
    l.replies.auth = { ...l.auth, ...changes };
    await assert.rejects(l.verify(proof), refused);
  }
  l.replies.auth = l.auth;
  const init = l.replies.claude;
  for (const changes of [{ account: { ...init.account, tokenSource: "none" } },
    { account: { ...init.account, email: "other@example.invalid" } },
    { account: { ...init.account, subscriptionType: "team" } }, { models: [] },
    { models: [{ value: l.config.model, resolvedModel: "other" }] }]) {
    l.replies.claude = { ...init, ...changes };
    await assert.rejects(l.verify(proof), refused);
  }
  l.replies.claude = init;
  l.replies.version = "3.0.0 (Claude Code)";
  await assert.rejects(l.verify(proof), refused);
  for (const settings of [{ skillOverrides: { review: "off" } }, { skillOverrides: { review: "user-invocable-only" } },
    { env: { ANTHROPIC_API_KEY: secret } }, { apiKeyHelper: secret }, { permissions: { defaultMode: "bypassPermissions" } }]) {
    l.put(l.file("project", ".claude", "settings.local.json"), settings);
    assert.throws(l.capture, refused);
  }
  l.put(l.file("project", ".claude", "settings.local.json"), {});
  l.put(path.join(l.base, "skills", "review", "SKILL.md"), "shadow");
  assert.throws(l.capture, /shadowed/);
});

const flag = "ENABLE_CLAUDEAI_MCP_SERVERS";
const cloudOff = { name: flag, value: "false", sensitive: false };

function restricted(t, instance = true) {
  const lab = fixture(t, "claude");
  lab.config.untrusted = true;
  if (instance) {
    lab.settings.providerInstances[lab.config.instance].environment = [cloudOff];
    lab.save();
  } else process.env[flag] = "false";
  return lab;
}

for (const origin of ["server", "instance"]) {
  test("Claude restricts untrusted workflows using the " + origin + " cloud switch and pins its source", async t => {
    const l = restricted(t, origin === "instance");
    l.put(path.join(l.base, ".claude.json"), { mcpServers: {}, projects: { [l.project]: { allowedTools: [] } } });
    l.put(path.join(l.base, "settings.json"), { disableAllHooks: true, syncClaudeAiPlugins: false });
    l.put(l.file("project", ".claude", "settings.json"), { permissions: { defaultMode: "default", allow: [] } });
    l.replies.get_settings = { effective: { disableAllHooks: true }, sources: [{ source: "flagSettings" }] };
    const proof = JSON.parse(JSON.stringify(l.capture()));
    assert.equal(await l.verify(proof), true);
    assert.deepEqual(l.requests.map(req => req.request.subtype), ["initialize", "get_settings", "mcp_status"]);
    assert.ok(l.calls.every(c => c.options.env[flag] === "false" && c.options.cwd === l.file("t3", "userdata")));
    assert.equal(JSON.stringify(proof).includes(flag), false);
    const provider = l.settings.providerInstances[l.config.instance];
    delete process.env[flag];
    delete provider.environment;
    l.save();
    await assert.rejects(l.verify(proof), /separate signed-in instance.*ENABLE_CLAUDEAI_MCP_SERVERS=false/);
    if (origin === "instance") process.env[flag] = "false";
    else provider.environment = [cloudOff];
    l.save();
    await assert.rejects(l.verify(proof), /changed/);
    assert.equal(l.calls.length, 3);
  });
}

test("only a single explicit nonsecret Claude cloud opt-out is accepted", async t => {
  const l = restricted(t);
  const provider = l.settings.providerInstances[l.config.instance];
  for (const environment of [null, {}, [null], [cloudOff, cloudOff], [cloudOff, { name: "MCP_SERVER", value: secret }],
    ...[{ name: "CLAUDE_CODE_DISABLE_CLAUDE_AI_MCP", value: "1" }, { name: flag.toLowerCase() },
      { value: false }, { value: "0" }, { value: "true" }, { value: " false" }, { value: { ref: secret } },
      { valueRedacted: true }, { valueRedacted: false }, { sensitive: true }, { sensitive: undefined },
      { secret }, { hidden: 1 }].map(row => [{ ...cloudOff, ...row }])]) {
    provider.environment = environment;
    l.save();
    assert.throws(l.capture, refused);
  }
  provider.environment = [];
  l.save();
  process.env.CLAUDE_CODE_DISABLE_CLAUDE_AI_MCP = "1";
  for (const value of ["true", "0", "", "False"]) {
    process.env[flag] = value;
    assert.throws(l.capture, /isolate/);
  }
  delete process.env[flag];
  l.config.untrusted = false;
  for (const extra of [{ reader: "custom" }, { adapter: "gitlab" }, { trigger: "gitlab_reviewer" }])
    assert.throws(() => captureProvider(l.home, { ...l.config, ...extra }, l.stamp), /isolate/);
  assert.equal(l.calls.length, 0);
});

test("a numeric Claude SDK version in the server environment is metadata only", async t => {
  const l = restricted(t), proof = l.capture();
  process.env.CLAUDE_AGENT_SDK_VERSION = "0.2.321";
  assert.equal(await l.verify(proof), true);
  assert.ok(l.calls.every(c => c.options.env.CLAUDE_AGENT_SDK_VERSION === undefined));
  for (const version of ["", "0", ".2", "2.", "0..2", " 1.0", "1.0-dev", "1.0\n", secret]) {
    process.env.CLAUDE_AGENT_SDK_VERSION = version;
    await assert.rejects(l.verify(proof), /isolate/);
  }
  assert.equal(l.calls.length, 3);
});

test("the Claude-only override cannot authorize a Codex instance", t => {
  const l = fixture(t);
  l.settings.providerInstances[l.config.instance].environment = [cloudOff];
  l.save();
  assert.throws(l.capture, refused);
});

test("a separate Claude home scopes MCP checks to the active profile and never reads credentials", async t => {
  const l = restricted(t);
  const account = l.file("account", ".claude.json");
  const credentials = path.join(l.base, ".credentials.json");
  l.put(account, { mcpServers: { other: { command: secret } } });
  l.put(credentials, secret);
  const read = fs.readFileSync, reads = [];
  t.mock.method(fs, "readFileSync", (p, ...args) => {
    reads.push(p);
    return read(p, ...args);
  });
  const proof = l.capture();
  assert.equal(await l.verify(proof), true);
  assert.equal(reads.includes(account) || reads.includes(credentials), false);
  const profile = path.join(l.base, ".claude.json");
  for (const row of [{ mcpServers: { external: { command: secret } } },
    { projects: { [l.project]: { mcpServers: { external: {} } } } },
    { projects: { other: { enabledMcpjsonServers: ["external"] } } },
    { projects: { other: { allowedTools: ["Bash"] } } }, { hooks: { SessionStart: [] } },
    { projects: [] }, { primaryApiKey: secret }, { mcpServers: null }, "{"]) {
    l.put(profile, row);
    await assert.rejects(l.verify(proof), refused);
  }
  assert.equal(l.calls.length, 3);
});

test("a clean homePath works without a Skill while the separate personal profile stays untouched", async t => {
  const l = restricted(t);
  const home = l.file("isolated");
  fs.mkdirSync(home);
  l.settings.providerInstances[l.config.instance].config.homePath = home;
  l.save();
  l.config.profile = l.stamp.profile = fingerprint(home.replaceAll("\\", "/"), null, null, email, null);
  l.stamp.source = fingerprint(l.program, home);
  l.config.path = l.file("account", "projects", "clean");
  fs.mkdirSync(l.config.path, { recursive: true });
  for (const key of ["skill", "skillName", "digest"]) delete l.config[key];
  l.stamp.skill = null;
  const personal = l.file("account", ".claude", "settings.json");
  l.put(personal, { hooks: { SessionStart: [{ command: secret }] } });
  l.put(l.file("account", ".claude.json"), { mcpServers: { other: { command: secret } } });
  const proof = l.capture();
  assert.equal(await l.verify(proof), true);
  assert.ok(l.calls.every(c => c.options.env.CLAUDE_CONFIG_DIR === home));
  l.put(l.file("account", "projects", ".claude", "settings.local.json"), { enabledPlugins: { review: true } });
  await assert.rejects(l.verify(proof), /isolate/);
  assert.equal(l.calls.length, 3);
});

test("the default Claude instance checks the global config where the actual query reads it", async t => {
  const l = fixture(t, "claude", true);
  process.env[flag] = "false";
  l.config.untrusted = true;
  const proof = l.capture();
  await l.verify(proof);
  assert.ok(l.calls.every(c => c.options.env.CLAUDE_CONFIG_DIR === undefined));
  l.put(l.file("account", ".claude.json"), { mcpServers: { changed: {} } });
  await assert.rejects(l.verify(proof), /isolate/);
  assert.equal(l.calls.length, 3);
});

test("Claude rejects local, ancestor, managed and project tool sources before probing", async t => {
  const l = restricted(t);
  const proof = l.capture();
  for (const p of [l.file(".mcp.json"), l.file("project", ".mcp.json"), path.join(l.base, ".mcp.json"),
    l.file(".claude", "settings.local.json"), l.file("project", ".claude", "settings.local.json"),
    l.file("project", ".claude", "settings.json"), l.file("project", ".git"), l.file(".claude-plugin"),
    l.file("project", ".claude", "agents"), l.file("project", ".claude", "commands"),
    l.file("project", ".claude.json"), l.file(".claude", ".claude.json"),
    ...["hooks", "plugins", "settings.json", "settings.local.json", "mcp.json"].map(s => path.join(l.base, s)),
    ...(win ? [l.file("programs", "ClaudeCode", "managed-settings.json"),
      l.file("policy", "ClaudeCode", "managed-mcp.json"), l.file("policy", "ClaudeCode", "managed-settings.d")] : [])]) {
    l.put(p, { hooks: { SessionStart: [{ command: secret }] } });
    await assert.rejects(l.verify(proof), refused);
    fs.unlinkSync(p);
  }
  const settings = l.file("project", ".claude", "settings.json");
  for (const row of [{ enabledPlugins: { external: true } }, { enableAllProjectMcpServers: true },
    { mcpServers: { external: {} } }, { permissions: { defaultMode: "acceptEdits" } },
    { permissions: { allow: ["Bash"] } }, { env: { [flag]: "true" } }, { apiKeyHelper: secret },
    { disableClaudeAiConnectors: false }, { unknownSetting: true }, "[invalid"]) {
    l.put(settings, row);
    assert.throws(l.capture, refused);
  }
  assert.equal(l.calls.length, 0);
});

test("Claude restricts Skill metadata, T3 capabilities and inherited process overrides", async t => {
  const l = restricted(t), proof = l.capture();
  for (const k of ["CLAUDE_CODE_PLUGIN_DIRS", "CLAUDE_CODE_ENABLE_CFC", "CLAUDE_CODE_AUTO_CONNECT_IDE",
    "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_ENV_FILE", "MCP_CONFIG", "ENABLE_LSP_TOOL", "ANTHROPIC_API_KEY"]) {
    process.env[k] = secret;
    await assert.rejects(l.verify(proof), refused);
    delete process.env[k];
  }
  const project = l.settings.projectSettingsOverrides.lab;
  for (const patch of [{ enableAgentBrowserAccess: true }, { enableAgentDeviceAccess: true },
    { mcpServers: { extra: { command: secret } } }]) {
    l.settings.projectSettingsOverrides.lab = patch;
    l.save();
    assert.throws(l.capture, /isolate/);
  }
  l.settings.projectSettingsOverrides.lab = project;
  l.save();
  for (const line of ["hooks: [unsafe]", "allowed-tools: Bash", "description: !\x60danger\x60"]) {
    const text = "---\nname: review\n" + line + "\n---\nRead.";
    l.put(path.join(l.project, l.config.skill), text);
    l.config.digest = hash(text);
    assert.throws(l.capture, /skill/);
  }
  assert.equal(l.calls.length, 0);
});

test("Claude requires explicit clean SDK settings and MCP responses and checks again after probing", async t => {
  const l = restricted(t), proof = l.capture();
  for (const answer of [{}, { effective: {} }, { effective: { hooks: { Stop: [] } }, sources: [] },
    { effective: { permissions: { allow: ["Bash"] } }, sources: [] },
    { effective: {}, sources: [{ source: "userSettings", settings: { env: { [flag]: "true" } } }] },
    { effective: {}, sources: ["policySettings"] }]) {
    l.replies.get_settings = answer;
    await assert.rejects(l.verify(proof), refused);
  }
  l.replies.get_settings = { effective: {}, sources: [] };
  for (const result of [{}, { mcpServers: null }, { mcpServers: [{ name: secret, status: "connected" }] }]) {
    l.replies.mcp_status = result;
    await assert.rejects(l.verify(proof), refused);
  }
  l.replies.mcp_status = { mcpServers: [] };
  for (const k of ["plugins", "mcpServers", "mcp_servers"]) {
    l.replies.claude[k] = [{ name: secret }];
    await assert.rejects(l.verify(proof), /isolate/);
    delete l.replies.claude[k];
  }
  l.replies.mcp_status = () => {
    l.put(l.file(".mcp.json"), {});
    return { mcpServers: [] };
  };
  await assert.rejects(l.verify(proof), /isolate/);
  assert.ok(l.requests.every(row => row.type === "control_request"));
});

test("Claude OAuth metadata and T3 folder naming obey both skill invocation switches", async t => {
  const l = fixture(t, "claude");
  l.replies.claude.account.tokenSource = "oauth";
  delete l.replies.claude.account.apiProvider;
  l.replies.claude.models = [{ value: "opus", resolvedModel: l.config.model }];
  const file = path.join(l.project, l.config.skill);
  const header = restriction => {
    const text = "---\r\nname: alias\r\n" + restriction + "\r\n---\r\nRead only";
    l.put(file, text);
    l.config.digest = hash(text);
    l.config.skillName = "alias";
  };
  header("user-invocable: true\r\ndisable-model-invocation: no");
  await l.verify(l.capture());
  for (const line of ["user-invocable: OFF", "disable-model-invocation: 'yes'", "user-invocable: 0"]) {
    header(line);
    assert.throws(l.capture, /skill/);
  }
  assert.equal(l.calls.length, 3);
});

test("the selected program is rechecked between Claude CLI probes", async t => {
  const l = fixture(t, "claude"), proof = l.capture();
  l.start = proc => queueMicrotask(() => {
    l.put(l.program, "different");
    proc.stdout.end(l.replies.version);
    proc.exitCode = 0;
    proc.emit("close", 0);
  });
  await assert.rejects(l.verify(proof), /executable/);
  assert.equal(l.calls.length, 1);
});

test("a policy change during a probe cancels the handoff", async t => {
  const l = fixture(t), proof = l.capture();
  const catalog = l.replies["skills/list"];
  l.replies["skills/list"] = () => {
    l.settings.disabledSkills = ["review"];
    l.save();
    return catalog;
  };
  await assert.rejects(l.verify(proof), refused);
});

test("CLI failures and malformed replies do not expose raw errors or fall back to a different provider", async t => {
  const l = fixture(t), proof = l.capture();
  for (const start of [
    p => p.emit("error", Error(secret)),
    p => p.stdout.end(secret + "\n"),
    p => p.stdout.end(JSON.stringify({ id: 2, result: l.replies.initialize }) + "\n"),
    p => p.stdout.end(JSON.stringify({ id: 1, error: { message: secret } }) + "\n"),
    p => p.stdout.end(Buffer.alloc(4 * 1024 * 1024 + 1)),
  ]) {
    l.start = p => queueMicrotask(() => start(p));
    const before = l.calls.length;
    await assert.rejects(l.verify(proof), refused);
    assert.equal(l.calls.length, before + 1);
    assert.equal(l.calls.at(-1).proc.killed, true);
  }
});

test("a hung metadata process is terminated and the workflow fails closed", async t => {
  const l = fixture(t), proof = l.capture();
  l.start = () => {};
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = assert.rejects(l.verify(proof), refused);
  t.mock.timers.tick(16000);
  await result;
  assert.equal(l.calls[0].proc.killed, true);
});
