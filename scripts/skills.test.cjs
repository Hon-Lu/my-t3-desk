"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { plan, reconcile, sync } = require("../src/tools/home-skills.cjs");
const { blockedNames, createHomeSkills, listedSkills, skillMessage } = require("../src/theo/skills.cjs");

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

test("the one-shot helper checks the live T3 project, other registered projects, environment and revision", t => {
  const { home, root, project, north, south, select, put, destination } = setup(t);
  const data = path.join(home, "userdata");
  put(data, "environment-id", "local");
  const db = new DatabaseSync(path.join(data, "statev2.sqlite"));
  db.exec("CREATE TABLE projection_projects (project_id, workspace_root, tracked_folders_json, archived_at, deleted_at)");
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, NULL, NULL)").run("agent", root, JSON.stringify([project.folders[0], {path: home, discovered:true}]));
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, NULL, NULL)").run("project2", south, "[]");
  db.close();
  const opt = { project: "agent", environment: "local", root, revision: null, sources: [select(north)] };
  const run = overrides => sync(home, { ...opt, ...overrides }, "save", home);
  for (const invalid of [{ root: north }, { sources: [select(home)] },
    { project: "../agent" }, { environment: "other" }, { project: "wrong" }])
    assert.throws(() => run(invalid), /changed/);
  assert.equal(run({ sources: [select(north),select(south)] }), 2);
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
  const settings = {};
  project.threadId = "chat";
  const projects = [
    {id:"agent", title:"Home", environmentId:"local", workspaceRoot:project.root, trackedFolders:[project.folders[0]]},
    {id:"south", title:"South Lab", environmentId:"local", workspaceRoot:south},
    {id:"remote", title:"Remote", environmentId:"away", workspaceRoot:"C:/secret"},
  ];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable:true,
    value:{getItem:k=>data.get(k) ?? null,setItem:(k,v)=>data.set(k,v)} });
  t.after(() => previous ? Object.defineProperty(globalThis,"localStorage",previous) : delete globalThis.localStorage);
  const api = {
    env: () => "local", zh: () => false,
    homes: () => [project], config: () => ({ settings }),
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
    runtime: { dir: "C:/T3 runtime/tools", environment: "local" },
    projectAtoms: { projectsAtom: "projects" },
    files: { readFile: "read" }, server: { refreshProviders: "refresh" },
    present: { providersByEnvironmentAtom: "providers" },
    canOperate: () => true,
    threadCommands: { snapshotAtom: () => "threads" },
    registry: { get: name => name === "projects" ? projects : name === "threads" ? { threads: [ {id:"chat",projectId:"agent"} ] } : new Map([["local", [snapshot]]]) },
  };
  const bridge = createHomeSkills(native, api);
  const send = (text, fields) => ({ environmentId: "local", input: {
    threadId: "chat", titleSeed: text, message: { text, attachments: ["one"] },
    bootstrap: { createThread: { projectId: "agent" } }, modelSelection: { instanceId: "profile" }, ...fields,
  } });
  const visible = () => bridge.catalog(rows, snapshot, project.root, "local");
  return { project, api, native, bridge, state, snapshot, send, rows, calls, visible, projects, settings };
}


test("Home catalog waits for primary environment and ignores damaged metadata", async t => {
  const {api, bridge, project, visible, rows} = ui(t);
  const warning = t.mock.method(console, "warn", () => {});
  api.env=()=>undefined;
  assert.equal(visible(), rows);
  assert.equal(warning.mock.callCount(), 0);
  api.env=()=>"local";
  localStorage.setItem("my-t3:home:skills:local:agent","{");
  assert.equal(visible(),rows);
  assert.equal(warning.mock.callCount(),1);
  await bridge.load(project);
  assert.equal(visible()[0].displayName,"lint · North");
});

test("sharing a skill does not enable that project's memory", async t => {
  const {bridge,project,projects} = ui(t);
  const {memoryCatalog}=require("../src/theo/sources.cjs");
  const sources=()=>memoryCatalog(project,[project],projects,"local",{homeDirectory:"C:/User"}).folders.map(f=>f.name);
  assert.deepEqual(sources(),["North"]);
  await bridge.load(project);
  assert.deepEqual(sources(),["North"]);
  assert.equal(bridge.sources,undefined);
});

test("existing Home validates aliases and unrelated chats keep their native turns", async t => {
  const {bridge,state,send,rows,api,calls}=ui(t);
  const text = "$"+state.links[0].alias;
  const unrelated=send(text,{threadId:"ordinary",bootstrap:undefined});
  assert.equal(await bridge.prepare(unrelated),unrelated);
  assert.deepEqual(calls,[]);
  const home=send(text,{bootstrap:undefined});
  assert.equal((await bridge.prepare(home)).input.message.text,"[$lint]("+rows[0].path.replaceAll("\\","/")+")");
  api.homes=()=>[{projectId:"agent",threadId:"chat",path:"C:/wrong"}];
  await assert.rejects(bridge.prepare(home),/skills changed/);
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
  const old = native.registry.get;
  native.registry.get = name => name === "providers" ? new Map([["local", [{instanceId:"profile",driver:"claudeAgent"}]]]) : old(name);
  await blocked();
  native.registry.get = old;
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
  assert.equal(write.data, 'node "C:/T3 runtime/tools/home-skills.cjs" ' + open.terminalId + "\r");
  assert.deepEqual(JSON.parse(open.env.MY_T3_SKILLS_0).sources, state.sources);
});

test("staged runtime runs the standalone helper on the local projection and only links checked providers", async t => {
  const { home, project, root, north, south, put, select, destination } = setup(t);
  const { prepareSkills } = require("./skills.cjs");
  const data = path.join(home, "userdata");
  put(data, "environment-id", "local");
  const db = new DatabaseSync(path.join(data,"statev2.sqlite"));
  db.exec("CREATE TABLE projection_projects (project_id, workspace_root, tracked_folders_json, archived_at, deleted_at)");
  const add = db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, NULL, NULL)");
  add.run("agent", root, JSON.stringify([project.folders[0]]));
  add.run("south", south, "[]");
  db.close();

  const previous = process.env.MY_T3_HOME;
  const staged = process.env.MY_T3_OUTPUT;
  let runtime;
  try {
    process.env.MY_T3_OUTPUT = path.join(home,"dist");
    delete process.env.MY_T3_HOME;
    assert.equal(prepareSkills().manifest,null);
    process.env.MY_T3_HOME = home;
    runtime = prepareSkills();
    runtime.install();
  } finally {
    if (previous == null) delete process.env.MY_T3_HOME;
    else process.env.MY_T3_HOME = previous;
    if (staged == null) delete process.env.MY_T3_OUTPUT;
    else process.env.MY_T3_OUTPUT = staged;
  }
  const { dir } = runtime.manifest;
  assert.deepEqual(fs.readdirSync(dir), ["home-skills.cjs"]);

  const { api, native } = ui(t);
  api.homes=()=>[project];
  native.runtime.dir=dir;
  native.skillTerminal={open:"open",close:"close",write:"write"};
  let run;
  api.run=async(op, args, read) => {
    if (op === "open") { run=args; return; }
    if (op === "write") {
      assert.equal(args.terminalId,run.terminalId);
      const helper = path.join(dir,"home-skills.cjs");
      assert.equal(args.data,'node "' + helper.replaceAll("\\","/") + '" ' + run.terminalId + "\r");
      execFileSync(process.execPath, ["--no-warnings",helper,run.terminalId], {
        cwd:dir, env:{...process.env,...run.env}, windowsHide:true,
      });
      return;
    }
    if (op === "close") { run=null; return; }
    if (op === "refresh") return {};
    assert.equal(op,"read");
    assert.equal(read,true);
    const file=path.join(args.cwd,args.relativePath);
    return fs.existsSync(file) ? {contents:fs.readFileSync(file,"utf8")} : {exists:false};
  };
  const synced = createHomeSkills(native,api);
  const selected=[select(north,"claude"),select(south)];
  assert.equal(await synced.apply(project,selected,null),2);
  assert.equal(run,null);
  const saved=await synced.load(project);
  assert.deepEqual(saved.sources,selected);
  for(const link of plan(project,selected).links)
    assert.equal(fs.realpathSync.native(destination(link)),link.target);
  for(const link of plan(project,[select(north),select(south,"claude")]).links)
    assert.equal(fs.existsSync(destination(link)),false);
  assert.equal(await synced.apply(project,[],saved.revision),0);
  assert.equal(run,null);
  for(const link of saved.links) {
    assert.equal(fs.existsSync(destination(link)),false);
    assert.equal(fs.existsSync(path.join(link.target,"SKILL.md")),true);
  }
});

test("both composer lookups use the origin Home and the selected provider, never the current sidebar", async t => {
  const { bridge, rows, snapshot, project } = ui(t);
  await bridge.load(project);
  const catalogs = [
    'function menu(p,cwd,env){let x,s=p?.snapshot??null,a=s?skills(s,cwd):empty,b;',
    'return {environmentId:env,gitCwd:cwd,instanceId:p.id,rows:a}}',
    'function mentions(s,cwd,env){let m=store.skillMentionsAtom(env).value,r=s?skills(s,cwd,m):empty;return r}',
  ].join("");
  const patched = require("./skills.cjs").patchChat(catalogs,"main-test.js");
  const methods = require("node:vm").runInNewContext(patched.slice(patched.indexOf("\n")) + "\n({menu,mentions})", {
    myT3HomeOwner:{skills:bridge},store:{skillMentionsAtom:()=>({value:[]})},skills:()=>rows,
  });
  const suggestions=methods.menu({snapshot},project.path,"local").rows;
  assert.deepEqual(suggestions.map(s=>s.displayName),["lint · North","lint · South Lab"]);
  assert.equal(methods.mentions(snapshot,project.path,"local"),suggestions);
  assert.equal(methods.mentions(snapshot,project.path,"other"),rows);
  assert.equal(methods.menu({snapshot},"D:/other","local").rows,rows);
});

test("opening Home settings never syncs skills without an explicit confirmation", async t => {
  const {bridge, project, calls, projects} = ui(t);
  const doc = {createElement:tag=>({
    tag, attrs:{}, children:[], classList:{add(){},remove(){}},
    append(...elements){this.children.push(...elements);},
    get childElementCount(){return this.children.length;},
    setAttribute(key,value){this.attrs[key]=value;},
  })};
  const host = {ownerDocument:doc,replaceChildren(n){this.element=n;}};
  projects.push({id:"archive",title:"Hidden",environmentId:"local",workspaceRoot:"D:/archived",archivedAt:"now"});
  bridge.mount(host,project);
  assert.deepEqual(calls,[]);
  const panel=host.element;
  assert.equal(panel.children[0].textContent,"Shared skills");
  panel.open=true;
  await panel.ontoggle();
  const [listing,actions]=panel.children[2].children;
  const [,north,south]=listing.children;
  assert.equal(listing.children.length,3);
  assert.equal(north.children[1].attrs["aria-label"],"Claude · North");
  assert.deepEqual(south.children.slice(1).map(box=>box.checked),[false,true]);
  assert.equal(actions.children[0].disabled,false);
  assert.deepEqual(calls.map(c=>c[0]),["read"]);
});

test("refresh uses the exact registered cwd even if Home has normalized Windows separators",async t=>{
  const {bridge,send,project,projects,state,calls}=ui(t);
  projects[0].workspaceRoot=project.path.replaceAll("/","\\");
  project.path=project.path.replaceAll("\\","/");
  await bridge.prepare(send("$"+state.links[0].alias));
  assert.equal(calls.find(([op])=>op==="refresh")[1].cwd,projects[0].workspaceRoot);
});
