"use strict";

const assert = require("node:assert/strict");
const child = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { connection, configure, environmentName } = require("../src/tools/home-credentials.cjs");

const url = "https://example.invalid:8443/gitlab/sub";
const name = "Team-N_1", tokenEnv = environmentName(name, url);
const token = "mock-" + randomUUID();
const identity = { id: 3, username: "test" };

function fixture(t) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, "desk-credentials-")));
  const dir = path.join(home, "my-t3-frontend", "gitlab"), file = path.join(dir, name + ".json");
  const config = { connection: name, url, repository: "test/app", includeExisting: true };
  const expected = { url, project: config.repository, token, includeExisting: true };
  const put = data => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  };
  const read = () => fs.readFileSync(file, "utf8");
  // No inherited token, desktop process, network, or real PowerShell invocation.
  const original = process.env;
  const env = { SystemRoot: "C:\\MockWindows", [tokenEnv]: token };
  process.env = env;
  t.after(() => {
    process.env = original;
    assert.equal(path.dirname(home), temp);
    assert.match(path.basename(home), /^desk-credentials-[a-z0-9]+$/i);
    fs.rmSync(home, { recursive: true, force: true });
  });

  const blob = Buffer.from(randomUUID()).toString("base64");
  const win = { blob };
  const native = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, "native", (file, ...args) =>
    file === "C:\\MockWindows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" ?
      win.redirect || file : native(file, ...args));
  const prompt = t.mock.method(child, "execFile", (exe, args, options, done) => ({
    stdin: { on() {}, end(input) { win.input = input; done(win.error, blob); } },
  }));
  const unlock = t.mock.method(child, "spawnSync", (exe, args, options) => {
    if (win.locked || options.input !== name + "\n" + url + "\n" + blob + "\n")
      return { status: 1, stdout: Buffer.from(token), stderr: Buffer.from(token) };
    return { status: 0, stdout: Buffer.from(token) };
  });
  const safe = error => {
    assert.equal(error.public, true);
    const message = error.stack + JSON.stringify(error);
    for (const privateData of [token, blob, url, home]) assert.ok(!message.includes(privateData));
    return true;
  };
  return { home, dir, file, config, expected, put, read, env, safe, win, prompt, unlock };
}

test("a BOM-prefixed legacy connection remains synchronous, URL-bound and unchanged", t => {
  const d = fixture(t);
  const previous = "\uFEFF" + JSON.stringify({ url, token });
  d.put(previous);
  assert.deepEqual(connection(d.home, d.config), d.expected);
  assert.equal(d.read(), previous);
  for (const other of [url + "/extra", "https://other.invalid/gitlab/sub"])
    assert.throws(() => connection(d.home, { ...d.config, url: other }), d.safe);
});

test("missing, mismatched, mixed or invalid records cannot select any environment secret", async t => {
  const d = fixture(t);
  let reads = 0;
  for (const variable of [tokenEnv, "OTHER_TOKEN"])
    Object.defineProperty(d.env, variable, { get() { reads++; return token; } });
  const check = () => assert.throws(() => connection(d.home, { ...d.config, token, tokenEnv }), d.safe);
  check();
  assert.equal(fs.existsSync(d.dir), false);
  d.put({ url: url + "/other", tokenEnv });
  check();
  await assert.rejects(configure(d.home, d.config, "environment", async () => identity), d.safe);
  for (const bad of [{ url, tokenEnv: "OTHER_TOKEN" }, { url, tokenEnv: tokenEnv.toLowerCase() },
    { url, tokenEnv, token }, { url, tokenEnv, dpapi: d.win.blob }, { url, token: " " },
    { url, token: token + "\r\n" }, { url, dpapi: "!" }, { url, token, pad: "x".repeat(8192) }, token, "null"]) {
    d.put(bad);
    check();
  }
  assert.equal(reads, 0);
  assert.equal(d.unlock.mock.callCount(), 0);
  assert.equal(d.prompt.mock.callCount(), 0);
});

test("only explicit environment setup verifies before publishing a URL and the derived name", async t => {
  const d = fixture(t);
  const result = await configure(d.home, d.config, "environment", async value => {
    assert.deepEqual(value, d.expected);
    assert.equal(fs.existsSync(d.dir), false);
    return identity;
  });
  assert.equal(result, identity);
  assert.deepEqual(JSON.parse(d.read()), { url, tokenEnv });
  assert.deepEqual(fs.readdirSync(d.dir), [path.basename(d.file)]);
  if (process.platform !== "win32") assert.equal(fs.statSync(d.file).mode & 0o077, 0);
  assert.deepEqual(connection(d.home, d.config), d.expected);
  delete d.env[tokenEnv];
  assert.throws(() => connection(d.home, d.config), d.safe);
  await assert.rejects(configure(d.home, d.config, "environment", async () => identity), d.safe);
  assert.equal(d.prompt.mock.callCount(), 0);
});

test("reject unsafe names, addresses and unknown modes before prompting or verifying", async t => {
  const d = fixture(t);
  const verify = t.mock.fn(async () => identity);
  for (const connection of ["../a", "work:stream", "NUL", "com1", "a\\b", "a".repeat(101)])
    await assert.rejects(configure(d.home, { ...d.config, connection }, "windows", verify), d.safe);
  for (const url of ["http://example.invalid", "https://user:pass@example.invalid", "https://x/?secret",
    "https://x/#other", "https://x\n", "https://x/a/../b"])
    await assert.rejects(configure(d.home, { ...d.config, url }, "windows", verify), d.safe);
  await assert.rejects(configure(d.home, d.config, "auto", verify), d.safe);
  assert.equal(verify.mock.callCount(), 0);
  assert.equal(d.prompt.mock.callCount(), 0);
  assert.equal(fs.existsSync(d.dir), false);
});

test("explicit replacement of a legacy file writes only the verified variable binding", async t => {
  const d = fixture(t);
  d.put({ url, token: "previous" });
  await configure(d.home, d.config, "environment", async value => {
    assert.equal(connection(d.home, d.config).token, "previous");
    assert.deepEqual(value, d.expected);
    return identity;
  });
  assert.equal(connection(d.home, d.config).token, token);
  assert.deepEqual(JSON.parse(d.read()), { url, tokenEnv });
  assert.deepEqual(fs.readdirSync(d.dir), [path.basename(d.file)]);
});

test("failed verification, variable changes and atomic rename failure keep the old file", async t => {
  const d = fixture(t);
  d.put({ url, token: "previous" });
  const original = d.read();
  const failure = Object.assign(new Error(token + d.home), { public: true, token });
  for (const verify of [async () => { throw failure; }, async () => false,
    async () => { d.env[tokenEnv] = "different"; return identity; }]) {
    await assert.rejects(configure(d.home, d.config, "environment", verify), d.safe);
    assert.equal(d.read(), original);
  }
  d.env[tokenEnv] = token;
  const rename = t.mock.method(fs, "renameSync", () => { throw failure; });
  await assert.rejects(configure(d.home, d.config, "environment", async () => identity), d.safe);
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(d.read(), original);
  assert.deepEqual(fs.readdirSync(d.dir), [path.basename(d.file)]);
});

test("do not replace a concurrent update or accept multiple links to a credential file", async t => {
  const d = fixture(t);
  d.put({ url, token: "old" });
  await assert.rejects(configure(d.home, d.config, "environment", async () => {
    fs.renameSync(d.file, path.join(d.dir, "old.json"));
    d.put({ url, token: "new" });
    return identity;
  }), d.safe);
  assert.equal(connection(d.home, d.config).token, "new");
  fs.linkSync(d.file, path.join(d.home, "other.json"));
  assert.throws(() => connection(d.home, d.config), d.safe);
  const verify = t.mock.fn(async () => identity);
  await assert.rejects(configure(d.home, d.config, "environment", verify), d.safe);
  assert.equal(verify.mock.callCount(), 0);
});

test("a junction before setup or swapped in during verification cannot redirect reads or writes", async t => {
  const d = fixture(t);
  const redirected = path.join(d.home, "redirected");
  fs.mkdirSync(redirected);
  const junction = path.dirname(d.dir);
  await assert.rejects(configure(d.home, d.config, "environment", async () => {
    fs.symlinkSync(redirected, junction, "junction");
    return identity;
  }), d.safe);
  assert.deepEqual(fs.readdirSync(redirected), []);
  fs.mkdirSync(path.join(redirected, "gitlab"));
  fs.writeFileSync(path.join(redirected, "gitlab", path.basename(d.file)), JSON.stringify({ url, token }));
  assert.throws(() => connection(d.home, d.config), d.safe);
  const verify = t.mock.fn(async () => identity);
  await assert.rejects(configure(d.home, d.config, "environment", verify), d.safe);
  assert.equal(verify.mock.callCount(), 0);
});

test("Windows setup refuses unsupported systems and redirected PowerShell paths without fallback", async t => {
  const d = fixture(t);
  const platform = t.mock.method(os, "platform", () => "linux");
  const verify = t.mock.fn(async () => identity);
  await assert.rejects(configure(d.home, d.config, "windows", verify), d.safe);
  platform.mock.mockImplementation(() => "win32");
  d.win.redirect = path.join(d.home, "powershell.exe");
  await assert.rejects(configure(d.home, d.config, "windows", verify), d.safe);
  assert.equal(d.prompt.mock.callCount(), 0);
  assert.equal(verify.mock.callCount(), 0);
  assert.equal(fs.existsSync(d.file), false);
});

test("Windows dialog sends only a user-bound blob for verification, storage and synchronous reuse", async t => {
  const d = fixture(t);
  t.mock.method(os, "platform", () => "win32");
  const result = await configure(d.home, d.config, "windows", async value => {
    assert.deepEqual(value, d.expected);
    assert.equal(fs.existsSync(d.file), false);
    return identity;
  });
  assert.equal(result, identity);
  assert.deepEqual(JSON.parse(d.read()), { url, dpapi: d.win.blob });
  assert.deepEqual(connection(d.home, d.config), d.expected);
  assert.equal(d.win.input, name + "\n" + url + "\n");
  assert.equal(d.prompt.mock.callCount(), 1);
  assert.equal(d.unlock.mock.callCount(), 2);
  for (const mock of [d.prompt, d.unlock]) {
    const [exe, args, options] = mock.mock.calls[0].arguments;
    assert.equal(exe, "C:\\MockWindows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    assert.ok(args.includes("-NoProfile") && args.includes("-STA") && args.includes("Hidden"));
    assert.equal(options.windowsHide, true);
    assert.ok(!JSON.stringify([args, options]).includes(token));
    const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
    for (const secret of [name, url, token, d.win.blob]) assert.ok(!script.includes(secret));
    assert.match(script, /DataProtectionScope\]::CurrentUser/);
    assert.match(script, /\$entropy.*\$name.*\$url/);
    if (mock === d.prompt) {
      assert.match(script, /UseSystemPasswordChar = \$true/);
      assert.match(script, /read_api/);
      assert.match(script, /::Protect\(\$bytes, \$entropy, \$scope\)/);
    } else {
      assert.match(script, /::Unprotect\(\$blob, \$entropy, \$scope\)/);
      assert.doesNotMatch(script, /ShowDialog/);
      assert.deepEqual(options.stdio, ["pipe", "pipe", "ignore"]);
    }
  }
});

test("cancellation, failed DPAPI and failed identity checks cannot disclose or persist credentials", async t => {
  const d = fixture(t);
  t.mock.method(os, "platform", () => "win32");
  const verify = t.mock.fn(async () => { throw Error(token); });
  const check = () => assert.rejects(configure(d.home, d.config, "windows", verify), d.safe);
  d.win.error = Object.assign(Error(token), { code: 2, stderr: token });
  await check();
  delete d.win.error;
  d.win.locked = true;
  await check();
  assert.equal(verify.mock.callCount(), 0);
  d.win.locked = false;
  await check();
  assert.equal(verify.mock.callCount(), 1);
  assert.equal(fs.existsSync(d.file), false);
  d.put({ url, dpapi: d.win.blob });
  d.win.locked = true;
  assert.throws(() => connection(d.home, d.config), d.safe);
  assert.equal(d.prompt.mock.callCount(), 3);
});

test("environment enrollment binds each normalized URL and alias before sending credentials", async t => {
  const d = fixture(t);
  const a = { ...d.config, connection: "team-x", url: "http://127.0.0.1:18000" };
  const b = { ...d.config, connection: "team_x", url: "http://127.0.0.1:18001" };
  const key = c => environmentName(c.connection, c.url);
  assert.notEqual(key(a), key(b));
  assert.notEqual(key(a), key({ ...a, url: b.url }));
  assert.notEqual(key(a), key({ ...a, connection: b.connection }));
  assert.equal(key(a), key({ ...a, url: a.url + "/" }));
  let attempts = 0;
  d.env.MY_T3_GITLAB_TEAM_X_TOKEN = token;
  const enroll = c => configure(d.home, c, "environment", async credentials => {
    attempts++;
    assert.equal(credentials.url, a.url);
    return identity;
  });
  await assert.rejects(enroll(a), d.safe);
  d.env[key(a)] = token;
  await enroll(a);
  await assert.rejects(enroll(b), d.safe);
  assert.equal(attempts, 1);
  assert.equal(connection(d.home, a).token, token);
  assert.throws(() => connection(d.home, b), d.safe);
});

test("unique legacy bindings remain usable until a verified replacement, ambiguous aliases fail closed", async t => {
  const d = fixture(t), legacy = "MY_T3_GITLAB_TEAM_N_1_TOKEN";
  d.env[legacy] = token;
  d.put({ url, tokenEnv: legacy });
  assert.deepEqual(connection(d.home, d.config), d.expected);
  const alt = { ...d.config, connection: "Team_N-1", url: "https://other.invalid" };
  fs.writeFileSync(path.join(d.dir, alt.connection + ".json"), JSON.stringify({ url: alt.url, tokenEnv: legacy }));
  assert.throws(() => connection(d.home, d.config), d.safe);
  assert.throws(() => connection(d.home, alt), d.safe);
  await configure(d.home, d.config, "environment", async () => identity);
  assert.deepEqual(JSON.parse(d.read()), { url, tokenEnv });
  assert.deepEqual(connection(d.home, d.config), d.expected);
  assert.throws(() => connection(d.home, alt), d.safe);
});
