"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { spawn, execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { migrate } = require("./migrate-agent.cjs");
const { adoptAgent } = require("../src/theo/adopt.cjs");
const { openStore, execute } = require("../src/tools/home-store.cjs");

function fixture(t, legacy = "task") {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "desk-adopt-")));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const t3 = path.join(root, "T3"), home = path.join(root, "My Project"), desk = path.join(root, "Desk");
  const tools = path.join(t3, "my-t3-frontend", "runtime", "tools"), data = path.join(t3, "userdata");
  const base = path.join(t3, "my-t3-frontend", "home-work"), file = path.join(base, "local", "project.sqlite");
  for (const dir of [tools, data, home, desk]) fs.mkdirSync(dir, {recursive:true});
  const source = fs.readFileSync(require.resolve("../src/tools/home-store.cjs"), "utf8");
  fs.writeFileSync(path.join(tools, "home-store.cjs"), source.replace(/\r?\n/g, source.includes("\r\n") ? "\n" : "\r\n"));
  fs.writeFileSync(path.join(data, "environment-id"), "local");
  const settings = path.join(data, "desktop-settings.json");
  fs.writeFileSync(settings, JSON.stringify({customFrontend:{directory:desk}}));
  const index = path.join(desk, "index.html");
  const html = '\uFEFF<head>\r\n<meta name="my-t3-migration" content="1">\r\n' +
    '<script data-desk-build="current">/* data-desk-build="unchanged" */</script>\r\n</head>';
  fs.writeFileSync(index, html);
  fs.writeFileSync(path.join(home, "AGENTS.md"), "\uFEFF# Private\r\n");
  fs.writeFileSync(path.join(home, "CLAUDE.md"), "Private notes\n");
  const events = path.join(home, ".my-t3-agents", "local", "agent", "events");
  if (legacy !== "none") fs.mkdirSync(events, {recursive:true});
  if (legacy === "task") {
    const task = {id:"task", threadId:"old", threadTitle:"Private chat", title:"Private task",
      state:"done", updatedAt:1, versions:[]};
    fs.writeFileSync(path.join(events, "event.json"), JSON.stringify({
      token:"event", by:"user", before:null, id:task.id, threadId:task.threadId, at:1, task,
    }));
  }
  function change(fn) {
    const db = new DatabaseSync(path.join(data, "statev2.sqlite"));
    try { return fn(db); } finally { db.close(); }
  }
  change(db => {
    db.exec("PRAGMA journal_mode=wal;" +
      "CREATE TABLE projection_projects(project_id,workspace_root,archived_at,deleted_at);" +
      "CREATE TABLE orchestration_v2_projection_threads(thread_id PRIMARY KEY,project_id,archived_at,deleted_at)");
    db.prepare("INSERT INTO projection_projects VALUES ('project',?,NULL,NULL)").run(home);
  });
  const logs = [];
  const run = (args = ["--apply"], timeout = 3000) => migrate(["--home", home, ...args], {MY_T3_HOME:t3},
    {timeout, log:line=>logs.push(line)});
  function plan() {
    const names = fs.readdirSync(tools).filter(n => n.startsWith("adopt-"));
    assert.equal(names.length, 1);
    const request = JSON.parse(fs.readFileSync(path.join(tools, names[0])));
    const {id, at} = request;
    assert.deepEqual(request, {id, at, path:home, agentId:"agent", homeId:"project", env:"local"});
    assert.equal(fs.readFileSync(index, "utf8"), html.replace('content="1"', 'content="' + id + '"').replace("current", id));
    return {id, reply:path.join(tools, "adopted-" + id + ".json"), backup:path.join(base, "before-adoption-" + id)};
  }
  function restored() {
    assert.equal(fs.readFileSync(index, "utf8"), html);
    assert.deepEqual(fs.readdirSync(desk), ["index.html"]);
    assert.deepEqual(fs.readdirSync(tools), ["home-store.cjs"]);
  }
  return {root, t3, home, tools, file, base, index, html, settings, events, run, plan, change, restored, logs};
}

function snapshot(root) {
  return fs.readdirSync(root, {recursive:true}).sort().map(name => {
    const file = path.join(root, name);
    return [name, fs.lstatSync(file).isFile() && fs.readFileSync(file)];
  });
}

// Real Desk request parser and legacy index mapping, with a temporary
// project projection and files RPC standing in for the installed Desktop.
async function respond(f, {id}) {
  const entries = [{id:"agent", projectId:"project", path:f.home, name:"Work", excludedFolders:["C:/Hidden"]}];
  return adoptAgent({
    id, env:"local", native:{runtime:{dir:f.tools, environment:"local"}, canOperate:()=>true,
      files:{readFile:"read"}},
    projects:()=>[{id:"project", workspaceRoot:f.home}],
    storage:{getItem:k => k==="my-t3:agents:v1:index:local" ? JSON.stringify(entries) : null},
    run:async (op,{cwd,relativePath}) => {
      const file = path.join(cwd, relativePath);
      assert.equal(op,"read");
      return fs.existsSync(file) ? {contents:fs.readFileSync(file,"utf8")} : {exists:false};
    },
    acknowledge:async (plan,receipt) => {
      assert.equal(plan.id, id);
      const token = randomUUID();
      const data = {id:token, at:Date.now(), env:plan.env, homeId:plan.homeId, threadId:null,
        request:{op:"adoption",receipt}};
      execFileSync(process.execPath,[path.join(f.tools,"home-store.cjs"),token],{
        input:"\r", windowsHide:true, stdio:["pipe","pipe","pipe"],
        env:{...process.env, MY_T3_DB_0:Buffer.from(JSON.stringify(data)).toString("base64")},
      });
    },
    change:async (mode, _, input) => {
      assert.equal(mode, "adopt");
      const created = f.change(db => db.prepare(
        "INSERT OR IGNORE INTO orchestration_v2_projection_threads VALUES ('home:work',?,NULL,NULL)"
      ).run(input.projectId).changes === 1);
      return {created, excluded:input.excludedFolders.length, skills:true};
    },
    prepare:async homeId => {
      const db = openStore({t3:f.t3, env:"local", homeId});
      try { execute(db, {op:"seed", cards:[], receipts:[], last:true}); } finally { db.close(); }
      return true;
    },
  });
}

test("existing T3 project previews without writes, adopts once, backs up and verifies real card storage", async t => {
  const f = fixture(t), original = snapshot(f.root);
  const preview = await f.run([]);
  assert.match(preview, /added=1 skipped=0 total=1/);
  assert.deepEqual(snapshot(f.root), original);
  for (const first of [true,false]) {
    const pending = f.run(), plan = f.plan();
    for (const name of ["AGENTS.md","CLAUDE.md","index.html"]) {
      const file = name==="index.html" ? Buffer.from(f.html) : fs.readFileSync(path.join(f.home,name));
      assert.deepEqual(fs.readFileSync(path.join(plan.backup,name)), file);
    }
    await respond(f, plan);
    const result = await pending;
    assert.match(result, first ? /Home created.*Excluded folders=1/ : /Existing Home reused/);
    assert.match(result, first ? /added=1 skipped=0 total=1/ : /added=0 skipped=1 total=1/);
    assert.doesNotMatch(result + f.logs.join(""), /Private/);
    f.restored();
  }
  const db = new DatabaseSync(f.file, {readOnly:true});
  try { assert.deepEqual(db.prepare("SELECT status FROM cards").all().map(r=>r.status), ["done"]); }
  finally { db.close(); }
  assert.deepEqual(fs.readdirSync(f.events), ["event.json"]);
});

test("empty Agent and explicit browser-only Agent still require Desk confirmation", async t => {
  for (const type of ["empty","none"]) {
    const f = fixture(t, type);
    if (type==="none") await assert.rejects(f.run([]), /legacy environment/);
    const pending = f.run(type==="none" ? ["--agent","agent","--apply"] : ["--apply"]);
    await respond(f, f.plan());
    assert.match(await pending, /added=0 skipped=0 total=0/);
    f.restored();
  }
});

test("timeout, rejection and success without a native Home all restore Desk and import nothing", async t => {
  const f = fixture(t);
  await assert.rejects(f.run(["--apply"], 30), /Timed out/);
  f.restored();
  const rejected = f.run(), ack = f.plan();
  fs.writeFileSync(ack.reply, JSON.stringify({id:ack.id, ok:false, reason:"sync-pending"}));
  await assert.rejects(rejected, /sync-pending/);
  f.restored();
  const stale = f.run(), next = f.plan();
  fs.writeFileSync(next.reply, JSON.stringify({id:next.id, ok:true, created:true, excluded:0, skills:false}));
  await assert.rejects(stale, /active Home/);
  f.restored();
  assert.ok(!fs.existsSync(f.file));
});

test("concurrent requests are blocked and a newly published frontend is never overwritten", async t => {
  const f = fixture(t), pending = f.run(), plan = f.plan();
  await assert.rejects(f.run(), /idle|adopt.lock/);
  fs.writeFileSync(f.index, "another build");
  fs.writeFileSync(plan.reply, JSON.stringify({id:plan.id, ok:false, reason:"busy"}));
  await assert.rejects(pending, /newer file was kept/);
  assert.equal(fs.readFileSync(f.index,"utf8"), "another build");
  assert.deepEqual(fs.readdirSync(f.tools), ["home-store.cjs"]);
  assert.ok(!fs.existsSync(f.file));
});

test("non-Desk, junctions, stale helpers, ambiguous projects and invalid options cannot start adoption", async t => {
  const f = fixture(t);
  await assert.rejects(f.run(["--source",f.home]), /migrate-agent/);
  fs.writeFileSync(f.index, "<head></head>");
  await assert.rejects(f.run(), /migration-ready/);
  fs.writeFileSync(f.index, f.html);
  const settings = fs.readFileSync(f.settings), alias = path.join(f.root, "alias");
  fs.symlinkSync(path.dirname(f.index), alias, "junction");
  fs.writeFileSync(f.settings, JSON.stringify({customFrontend:{directory:alias}}));
  await assert.rejects(f.run(), /without links/);
  fs.writeFileSync(f.settings, settings);
  fs.writeFileSync(path.join(f.tools,"home-store.cjs"), "old");
  await assert.rejects(f.run(), /differ/);
  f.change(db=>db.prepare("INSERT INTO projection_projects VALUES ('other',?,NULL,NULL)").run(f.home));
  await assert.rejects(f.run(), /exactly one active project/);
  f.restored();
  assert.ok(!fs.existsSync(f.base));
});

test("a partial native receipt is retried and cannot bypass the seeded database check", async t => {
  const f = fixture(t);
  f.change(db => db.exec("INSERT INTO orchestration_v2_projection_threads VALUES ('home:work','project',NULL,NULL)"));
  const pending = f.run(), {id, reply} = f.plan();
  fs.writeFileSync(reply, '{"id":');
  setTimeout(() => fs.writeFileSync(reply, JSON.stringify({id, ok:true, created:true, excluded:0, skills:true})), 230);
  await assert.rejects(pending, /not prepared/);
  assert.ok(!fs.existsSync(f.file));
  f.restored();
  const db = openStore({t3:f.t3, env:"local", homeId:"project"});
  db.close();
  const waiting = f.run(), next = f.plan();
  fs.writeFileSync(next.reply, JSON.stringify({id:next.id, ok:true, created:true, excluded:0, skills:true}));
  await assert.rejects(waiting, /not finished/);
  f.restored();
});

test("a source change while awaiting Desk prevents a stale write", async t => {
  const f = fixture(t);
  const pending = f.run();
  await respond(f, f.plan());
  fs.renameSync(path.join(f.events,"event.json"), path.join(f.events,"event.hidden"));
  await assert.rejects(pending, /source or destination changed/);
  const db = new DatabaseSync(f.file, {readOnly:true});
  try { assert.equal(db.prepare("SELECT COUNT(*) n FROM cards").get().n, 0); } finally { db.close(); }
  f.restored();
});

test("the CLI in a separate Node process exits after the local receipt and leaves no temporary flags", async t => {
  const f = fixture(t);
  const cli = spawn(process.execPath, [require.resolve("./migrate-agent.cjs"), "--home", f.home, "--apply"], {
    env:{...process.env, MY_T3_HOME:f.t3}, windowsHide:true, stdio:["ignore","pipe","pipe"],
  });
  let output = "";
  cli.stdout.on("data", chunk=>output+=chunk);
  cli.stderr.on("data", chunk=>output+=chunk);
  const finished = new Promise((resolve,reject)=>{
    cli.once("error",reject);
    cli.once("close",resolve);
  });
  t.after(async () => {
    if (cli.exitCode===null) cli.kill();
    await finished;
  });
  for (let i=0; i<150 && cli.exitCode===null && fs.readFileSync(f.index,"utf8")===f.html; i++) await delay(30);
  await respond(f, f.plan());
  assert.equal(await finished, 0, output);
  assert.match(output, /added=1 skipped=0 total=1/);
  assert.doesNotMatch(output, /Private/);
  f.restored();
});
