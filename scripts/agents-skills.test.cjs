"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { createData } = require("../src/agents/data.cjs");
const { memoryFolders } = require("../src/agents/memory.cjs");
const { plan, reconcile, sync } = require("../src/tools/linked-skills.cjs");
const { blockedNames, createProjectSkills, listedSkills, skillMessage } = require("../src/agents/skills.cjs");

function setup(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "desk-skill-test-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, "Agent");
  const north = path.join(root, "North"), south = path.join(home, "South Lab");
  const folders = [{ path: north, name: "North", discovered: true }, { path: south, name: "South Lab" }];
  const project = { root, folders, path: root, environmentId: "local", projectId: "agent", chats: ["chat"] };
  const select = (path, provider = "codex") => ({ path, provider });
  const put = (dir, file = "SKILL.md", body = "instructions") => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), body);
  };
  const sources = [];
  for (const dir of [north, south]) {
    for (const provider of ["claude", "codex"]) {
      put(path.join(dir, "." + provider, "skills", "lint"));
      sources.push(select(dir, provider));
    }
  }
  const destination = link => path.join(root, "." + link.provider, "skills", link.alias);
  return { root, project, north, south, home, select, sources, put, destination };
}

test("opt in by project and provider, including Codex .agents directories and nested T3 projects", t => {
  const { project, north, south, put, select } = setup(t);
  put(path.join(north, ".agents", "skills", "check"));
  put(path.join(north, ".agents", "skills", "extra", "too-deep"));
  put(path.join(north, ".codex", "skills", "docs"), "README.md");
  assert.deepEqual(plan(project, []).links, []);
  const next = plan(project, [select(north), select(south, "claude")]);
  assert.deepEqual(next.links.map(link => path.basename(link.target)), ["lint", "check", "lint"]);
  assert.equal(new Set(next.links.map(l => l.alias)).size, 3);
  assert.equal(plan(project, [select(north)], ["LINT"]).links.length, 1);
  assert.throws(() => plan(project, [select(project.root)]), /changed/);
  assert.throws(() => plan(project, [select(south, "unknown")]), /changed/);
});

test("junctions read the original support files and removal handles a missing skill without deleting its neighbours", t => {
  const { project, north, root, select, put, destination } = setup(t);
  const before = plan(project, [select(north)]);
  const link = before.links[0], file = destination(link);
  const own = path.join(root, ".codex", "skills", "mine");
  put(own);
  reconcile(project, null, before, () => {});
  put(link.target, "guide.md", "edited");
  assert.equal(fs.readFileSync(path.join(file, "guide.md"), "utf8"), "edited");
  reconcile(project, before, before, () => {});
  fs.renameSync(link.target, link.target + "-old");
  reconcile(project, before, plan(project, []), () => {});
  assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined);
  assert.ok(fs.existsSync(path.join(own, "SKILL.md")));
  assert.ok(fs.existsSync(path.join(link.target + "-old", "SKILL.md")));
});

test("never claim an existing directory, foreign link or edited target", t => {
  const { project, north, south, select, put, destination } = setup(t);
  const next = plan(project, [select(north)]), file = destination(next.links[0]);
  put(file, "notes");
  assert.throws(() => reconcile(project, null, next, () => {}), /conflict/);
  assert.throws(() => reconcile(project, next, plan(project, []), () => {}), /conflict/);
  fs.renameSync(file, file + "-keep");
  fs.symlinkSync(south, file, "junction");
  assert.throws(() => reconcile(project, next, plan(project, []), () => {}), /conflict/);
  assert.equal(fs.realpathSync.native(file), south);
  assert.ok(fs.existsSync(path.join(file + "-keep", "notes")));
});

test("reject redirected parents and ignore nested links", t => {
  const { root, project, north, south, select } = setup(t);
  fs.symlinkSync(south, path.join(north, ".codex", "skills", "other"), "junction");
  const next = plan(project, [select(north)]);
  assert.equal(next.links.length, 1);
  fs.symlinkSync(south, path.join(root, ".codex"), "junction");
  assert.throws(() => reconcile(project, null, next, () => {}), /unsafe/);
  assert.equal(fs.existsSync(path.join(south, "skills")), false);
});

test("restore prior selection if publishing the manifest fails", t => {
  const { project, north, south, select, destination } = setup(t);
  const before = plan(project, [select(north)]);
  const next = plan(project, [select(south)]);
  reconcile(project, null, before, () => {});
  assert.throws(() => reconcile(project, before, next, () => { throw Error("disk"); }), /disk/);
  assert.ok(fs.existsSync(destination(before.links[0])));
  assert.ok(!fs.existsSync(destination(next.links[0])));
});

test("keep generated links out of Git and preserve unrelated local excludes", t => {
  const { root, project, south, select, destination, put } = setup(t);
  for (let i = 0; i < 33; i++) put(path.join(south, ".codex", "skills", "more-" + i));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true });
  git("init", "-q");
  const exclude = path.join(root, ".git", "info", "exclude");
  fs.writeFileSync(exclude, "# local\n/North/\n");
  const next = plan(project, [select(south)]);
  reconcile(project, null, next, () => {});
  assert.equal(next.links.length, 34);
  assert.ok(next.links.every(link => fs.existsSync(destination(link))));
  assert.equal(git("status", "--porcelain"), "");
  assert.match(fs.readFileSync(exclude, "utf8"), /^# local\n\/North\/\n\/\.codex\/skills\/desk-/);
  assert.equal(fs.existsSync(path.join(root, ".gitignore")), false);
});

test("the one-shot helper checks the live T3 project, exclusions, environment and revision", t => {
  const { home, root, project, north, select, put, destination } = setup(t);
  const data = path.join(home, "userdata");
  put(data, "environment-id", "local");
  const db = new DatabaseSync(path.join(data, "statev2.sqlite"));
  db.exec("CREATE TABLE projection_projects (project_id, workspace_root, tracked_folders_json, archived_at, deleted_at)");
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, NULL, NULL)").run("agent", root, JSON.stringify(project.folders));
  db.close();
  const opt = { project: "agent", environment: "local", root, revision: null, sources: [select(north)] };
  const run = overrides => sync(home, { ...opt, ...overrides }, "save", home);
  for (const invalid of [{ root: north }, { excluded: [north] }, { sources: [select(home)] },
    { project: "../agent" }, { environment: "other" }, { project: "wrong" }])
    assert.throws(() => run(invalid), /changed/);
  assert.equal(run({}), 1);
  const file = destination(plan(project, opt.sources).links[0]);
  assert.ok(fs.existsSync(file));
  assert.throws(() => run({ sources: [] }), /changed/);
  assert.ok(fs.existsSync(file));
  assert.equal(run({ sources: [], revision: "save" }), 0);
  assert.equal(fs.existsSync(file), false);
});

function ui(t, driver = "codex") {
  const { project, north, south, select } = setup(t);
  const state = { ...plan(project, [select(north, driver), select(south, driver)]), revision: "v1" };
  const rows = state.links.map(({ target, alias }) => ({ name: driver === "claude" ? alias : "lint",
    enabled: true, path: path.join(target, "SKILL.md") }));
  const snapshot = { instanceId: "profile", driver: driver === "claude" ? "claudeAgent" : driver, enabled: true,
    workspaceSnapshots: [{ cwd: project.root, skills: rows }] };
  const data = new Map(), calls = [];
  const api = {
    environmentId: "local", platform: "windows", locale: () => "en",
    agents: () => [project], serverConfig: () => ({ settings: {} }),
    providerScope: () => ({ provider: driver }), threads: () => [],
    store(k, ...v) { if (v.length) data.set(k, v[0]); return data.get(k); },
    async run(op, input) {
      calls.push([op, input]);
      if (op === "refresh") return { providers: [snapshot] };
      if (op !== "read") throw Error("unexpected command");
      if (input.relativePath.startsWith("skills-")) return { contents: JSON.stringify(state) };
      if (input.relativePath.endsWith("/SKILL.md")) return { contents: "instructions" };
      throw Error("unexpected path");
    },
  };
  const native = {
    defaults: { runtime: { entry: "C:/T3 runtime/tools/server.cjs", environment: "local" } },
    files: { readFile: "read" }, server: { refreshProviders: "refresh" },
    present: { providersByEnvironmentAtom: "providers" },
    canOperate: () => true,
    threadCommands: { snapshotAtom: () => "threads" },
    registry: { get: name => name === "threads" ? { threads: [] } : new Map([["local", [snapshot]]]) },
  };
  const bridge = createProjectSkills(api, native);
  const send = (text, fields) => ({ environmentId: "local", input: {
    threadId: "chat", titleSeed: text, message: { text, attachments: ["one"] },
    bootstrap: { createThread: { projectId: "agent" } }, modelSelection: { instanceId: "profile" }, ...fields,
  } });
  const visible = () => bridge.catalog(rows, snapshot, project.root, "local");
  return { project, api, native, bridge, state, snapshot, send, rows, calls, visible };
}

// An existing thread can render both skill pickers before the sidebar's
// layout effect. Use the production data layer here, without a connected UI.
function coldCatalog(t) {
  const { project, state, rows, snapshot, native } = ui(t);
  const data = new Map();
  for (const [name, value] of Object.entries({
    window: {},
    localStorage: { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  const projects = [{ id: "agent", title: "Agent", environmentId: "local",
    workspaceRoot: project.root, trackedFolders: project.folders }];
  const settings = {};
  native.projectAtoms = { projectsAtom: "projects" };
  native.present.serverConfigsAtom = "config";
  native.registry.get = name => name === "projects" ? projects : new Map([["local", { settings }]]);
  let sidebar;
  const api = createData(native, () => sidebar, () => {}, () => {}, { memoryFolders });
  const skills = createProjectSkills(api, native);
  const list = () => skills.catalog(rows, snapshot, project.root, "local");
  const register = () => {
    api.store("index:local", [{ projectId: "agent", path: project.root }]);
    api.store("skill-links:local:agent", state);
  };
  return { list, rows, register, projects, settings, connect: id => { sidebar = { environmentId: id }; } };
}

test("open a populated native skill list before the Agents sidebar mounts", t => {
  const { rows, list } = coldCatalog(t);
  const warning = t.mock.method(console, "warn", () => {});
  assert.strictEqual(list(), rows);
  assert.equal(warning.mock.callCount(), 0);
});

test("restore linked skills on the first chat render and use that chat's environment", t => {
  const { list, register, connect } = coldCatalog(t);
  register();
  assert.deepEqual(list().map(s => s.displayName), ["lint · North", "lint · South Lab"]);
  connect("local");
  assert.strictEqual(list(), list());
});

test("ignore a previous sidebar environment and retry when T3 projects arrive late", t => {
  const { list, register, connect, settings, projects } = coldCatalog(t);
  register();
  connect("remote");
  const project = projects.pop();
  assert.ok(list().every(s => !s.link));
  projects.push(project);
  settings.disabledSkills = ["lint"];
  assert.deepEqual(list(), []);
});

test("damaged link metadata leaves the native chat usable and can recover without a reload", t => {
  const { list, rows, register } = coldCatalog(t);
  const warning = t.mock.method(console, "warn", () => {});
  register();
  localStorage.setItem("my-t3:agents:v1:skill-links:local:agent", "{");
  const ordinary = rows[0];
  rows.push({ name: "desk-0123456789ab--check", path: "C:/skills/desk-0123456789ab--check/SKILL.md" });
  assert.deepEqual(list(), rows.slice(0, 2));
  assert.strictEqual(list()[0], ordinary);
  assert.equal(warning.mock.callCount(), 1);
  register();
  assert.equal(list()[0].displayName, "lint · North");
});

test("Codex gets the selected path, the draft and rendered reply show the project, and the title is local", async t => {
  const { project, bridge, state, send, rows, calls, visible } = ui(t);
  await bridge.load(project);
  assert.deepEqual(visible().map(s => s.displayName), ["lint · North", "lint · South Lab"]);
  assert.strictEqual(visible(), visible());
  const text = "Run $" + state.links[1].alias + " please";
  const draft = send(text);
  const { input } = await bridge.prepare(draft);
  assert.equal(input.message.text, "Run [$lint](" + rows[1].path.replaceAll("\\", "/") + ") please");
  assert.equal(input.titleSeed, undefined);
  assert.equal(input.bootstrap.createThread.title, "lint · South Lab");
  assert.equal(draft.input.message.text, text);
  assert.deepEqual(input.message.attachments, ["one"]);
  assert.equal(skillMessage(input.message.text, visible()), text);
  assert.equal(skillMessage("[$lint](another/file)", visible()), "[$lint](another/file)");
  assert.ok(calls.some(([op, options]) => op === "refresh" && options.fresh && options.cwd === project.root));
});

test("Claude keeps the native alias and arguments, rejects a second shared command", async t => {
  const { state, bridge, send } = ui(t, "claude");
  const [a, b] = state.links;
  const text = "$" + a.alias + " --trial";
  assert.equal((await bridge.prepare(send(text))).input.message.text, text);
  await assert.rejects(bridge.prepare(send(text + " $" + b.alias)), /one shared skill/);
});

test("catch replacements behind the cached junction and preserve the unsent text", async t => {
  const { state, api, bridge, send } = ui(t, "claude");
  const text = "$" + state.links[0].alias + ": please verify";
  const draft = send(text);
  const original = api.run;
  api.run = (op, input) => input.relativePath?.startsWith(".claude/skills/")
    ? { contents: "wrong project" } : original(op, input);
  await assert.rejects(bridge.prepare(draft), /skills changed/);
  assert.equal(draft.input.message.text, text);
});

test("show a distinct label if both Codex roots or project names collide", t => {
  const { state, rows, project } = ui(t);
  const link = state.links[0];
  state.links.push({ ...link, target: link.target.replace(".codex", ".agents"), alias: "second-source" });
  rows.push({ ...rows[0], path: rows[0].path.replace(".codex", ".agents") });
  project.folders[1].name = project.folders[0].name;
  const list = listedSkills(rows, project, state, "codex", new Set());
  assert.equal(new Set(list.map(row => row.displayName)).size, 3);
  assert.match(list[0].displayName, /\.codex\/skills\/lint$/);
  assert.match(list[2].displayName, /\.agents\/skills\/lint$/);
});

test("unshared chats, remote catalogs and ordinary turns retain identity and do no IO", async t => {
  const { rows, project, snapshot, bridge, send, calls } = ui(t);
  const message = send("Hi $lint $20");
  assert.equal(await bridge.prepare(message), message);
  assert.equal(bridge.catalog(rows, snapshot, project.root, "remote"), rows);
  assert.equal(bridge.catalog(rows, snapshot, "unrelated", "local"), rows);
  assert.equal(calls.length, 0);
});

test("filter disabled, hidden, excluded and unmanaged aliases without altering native rows", t => {
  const { project, state, rows } = ui(t, "claude");
  const native = { enabled: true, path: "C:/home/.claude/skills/mine/SKILL.md", name: "mine" };
  const list = (s, disabled = []) => listedSkills([native, ...s], project, state, "claude", new Set(disabled));
  assert.deepEqual(list(rows, ["lint"]), [native]);
  assert.deepEqual(list([{ ...rows[0], enabled: false }, { ...rows[1], userInvocable: false }]), [native]);
  assert.equal(list([{ ...rows[0], userInvocationOnly: true }])[1].userInvocationOnly, true);
  assert.equal(list([{ ...rows[0], path: project.root + "/.claude/skills/" + state.links[0].alias + "/SKILL.md" }])[1].name, state.links[0].alias);
  project.folders = [];
  assert.deepEqual(list(rows), [native]);
});

test("thread switches override project and global skill names case-insensitively", () => {
  const settings = { disabledSkills: ["A", "B"], projectSettingsOverrides: { p: { disabledSkills: { b: false, C: true } } } };
  assert.deepEqual([...blockedNames(settings, "p", { skills: { A: true, D: false } })], ["c", "d"]);
});

test("reject stale draft, missing file, changed provider, changed worktree or disabled command", async t => {
  const { state, api, bridge, send, rows, project, native } = ui(t);
  const ref = "$" + state.links[0].alias;
  const blocked = () => assert.rejects(bridge.prepare(send(ref)), /skills changed/);
  await assert.rejects(bridge.prepare(send(ref, { bootstrap: { prepareWorktree: {} } })));
  await assert.rejects(bridge.prepare(send(ref, { bootstrap: { createThread: { projectId: "other" } } })));
  native.canOperate = () => false;
  await blocked();
  native.canOperate = () => true;
  api.providerScope = () => ({ provider: "claude" });
  await blocked();
  api.providerScope = () => ({ provider: "codex" });
  rows[0].enabled = false;
  await blocked();
  rows[0].enabled = true;
  const original = api.run;
  api.run = (op, input) => input.relativePath?.endsWith("/SKILL.md") ? { exists: false } : original(op, input);
  await blocked();
  api.run = original;
  state.links.shift();
  await blocked();
  assert.equal(project.chats.length, 1);
});

test("sync uses a fresh session, passes project data outside the command and closes on error", async t => {
  const { project, bridge, state, native, api } = ui(t);
  native.skillTerminal = { open: "open", write: "write", close: "close" };
  const calls = [];
  api.run = async (op, input) => {
    calls.push({ op, input });
    if (op === "write") throw Error("terminal unavailable");
  };
  await assert.rejects(bridge.apply(project, state.sources, null), /terminal unavailable/);
  assert.deepEqual(calls.map(v => v.op), ["open", "write", "close"]);
  const [open, write, close] = calls.map(c => c.input);
  assert.equal(open.threadId, close.threadId);
  assert.notEqual(open.threadId, "chat");
  assert.equal(write.terminalId, close.terminalId);
  assert.ok(close.deleteHistory);
  assert.equal(write.data, 'node "C:/T3 runtime/tools/linked-skills.cjs" ' + open.terminalId + "\r");
  assert.deepEqual(JSON.parse(open.env.MY_T3_SKILLS_0).sources, state.sources);
});
