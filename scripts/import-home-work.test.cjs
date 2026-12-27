"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { spawnSync } = require("node:child_process");
const { run } = require("./import-home-work.cjs");

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "desk-import-")));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const t3 = path.join(root, "T3"), data = path.join(t3, "userdata"), home = path.join(root, "My Home");
  const agents = path.join(home, ".my-t3-agents", "local"), events = path.join(agents, "first", "events");
  fs.mkdirSync(events, {recursive:true});
  fs.mkdirSync(data, {recursive:true});
  fs.writeFileSync(path.join(data, "environment-id"), "local\r\n");
  function change(sql) {
    const db = new DatabaseSync(path.join(data, "statev2.sqlite"));
    try { sql(db); } finally { db.close(); }
  }
  change(db => {
    db.exec("PRAGMA journal_mode=wal;" +
      "CREATE TABLE projection_projects(project_id,workspace_root,archived_at,deleted_at);" +
      "CREATE TABLE orchestration_v2_projection_threads(thread_id,project_id,archived_at,deleted_at);" +
      "INSERT INTO orchestration_v2_projection_threads VALUES ('home:chat','project',NULL,NULL)");
    db.prepare("INSERT INTO projection_projects VALUES ('project',?,NULL,NULL)").run(home);
  });
  const task = {id:"task", threadId:"old", threadTitle:"Private chat", title:"Private task",
    state:"active", updatedAt:1, versions:[]};
  fs.writeFileSync(path.join(events, "event.json"), JSON.stringify({
    token:"event", by:"agent", before:null, id:task.id, threadId:task.threadId, at:1, task,
  }));
  const cli = (...args) => spawnSync(process.execPath, [require.resolve("./import-home-work.cjs"), "--home", home, ...args],
    {env:{...process.env, MY_T3_HOME:"", T3CODE_HOME:t3}, encoding:"utf8", windowsHide:true});
  const invoke = (...args) => run(["--home", home, ...args], {MY_T3_HOME:t3, T3CODE_HOME:home});
  const file = path.join(t3, "my-t3-frontend", "home-work", "local", "project.sqlite");
  return { root, data, home, agents, events, change, invoke, cli, file };
}

function snapshot(root) {
  return fs.readdirSync(root, {recursive:true}).sort().map(name => {
    const file = path.join(root, name);
    return [name, fs.lstatSync(file).isFile() && fs.readFileSync(file)];
  });
}

test("offline WAL preview leaves no sidecars and apply keeps the legacy files", t => {
  const {root, cli, home, invoke, file} = fixture(t);
  const before = snapshot(root), original = snapshot(home);
  const preview = invoke();
  assert.match(preview, /Preview only/);
  assert.match(preview, /events=1.*paused=1/);
  assert.match(preview, /added=1 skipped=0 total=1/);
  assert.doesNotMatch(preview, /Private/);
  assert.ok(preview.includes(file));
  assert.deepEqual(snapshot(root), before);
  const result = cli("--apply");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Applied.*Legacy files kept/);
  assert.doesNotMatch(result.stdout + result.stderr, /Private/);
  assert.ok(fs.existsSync(file));
  const applied = snapshot(root);
  assert.match(invoke(), /added=0 skipped=1 total=1/);
  assert.deepEqual(snapshot(root), applied);
  assert.match(invoke("--apply"), /added=0 skipped=1 total=1/);
  assert.deepEqual(snapshot(home), original);
});

test("chooses an explicit source and agent in this environment, with a backup on new additions", t => {
  const {root, home, agents, invoke, file} = fixture(t);
  invoke("--apply");
  const before = fs.readFileSync(file);
  const source = path.join(root, "Old Home");
  fs.cpSync(home, source, {recursive:true});
  fs.cpSync(path.join(agents, "first"), path.join(source, ".my-t3-agents", "local", "second"), {recursive:true});
  const args = ["--source", source, "--apply"];
  assert.throws(() => invoke(...args), /--agent.*first, second/);
  assert.throws(() => invoke(...args, "--agent", "missing"), /--agent/);
  const applied = invoke(...args, "--agent", "second");
  assert.match(applied, /added=1 skipped=0 total=2/);
  const backup = applied.match(/^Backup  (.+)$/m)[1];
  assert.deepEqual(fs.readFileSync(backup), before);
  assert.equal(fs.existsSync(path.join(source, ".my-t3-agents", "local", "second", "events", "event.json")), true);
});

test("requires an exact, unambiguous active Home with its own active thread", t => {
  const {home, invoke, change, file} = fixture(t);
  for (const sql of [
    "UPDATE projection_projects SET archived_at=1",
    "UPDATE projection_projects SET deleted_at=1",
    "UPDATE orchestration_v2_projection_threads SET archived_at=1",
    "UPDATE orchestration_v2_projection_threads SET deleted_at=1",
    "UPDATE orchestration_v2_projection_threads SET thread_id='ordinary'",
    "UPDATE orchestration_v2_projection_threads SET project_id='other'",
    "UPDATE projection_projects SET workspace_root=workspace_root || '-other'",
    "INSERT INTO projection_projects SELECT 'other',workspace_root,NULL,NULL FROM projection_projects;" +
      "INSERT INTO orchestration_v2_projection_threads VALUES ('home:other','other',NULL,NULL)",
  ]) {
    change(db => db.exec(sql));
    assert.throws(() => invoke("--apply"), /exactly one active Home/, sql);
    change(db => {
      db.exec("DELETE FROM projection_projects; DELETE FROM orchestration_v2_projection_threads;" +
        "INSERT INTO orchestration_v2_projection_threads VALUES ('home:chat','project',NULL,NULL)");
      db.prepare("INSERT INTO projection_projects VALUES ('project',?,NULL,NULL)").run(home);
    });
  }
  assert.ok(!fs.existsSync(file));
});

test("rejects malformed options, traversal, links and invalid environment IDs before any write", t => {
  const {root, data, home, agents, invoke, file} = fixture(t);
  for (const args of [["--agent",".."],["--agent","../first"],["--aply"],["--home",home],["--source","."]])
    assert.throws(() => invoke("--apply", ...args), /--home/);
  const alias = path.join(root, "Linked");
  fs.symlinkSync(home, alias, "junction");
  assert.throws(() => invoke("--source", alias, "--apply"), /without links/);
  fs.symlinkSync(path.join(agents, "first"), path.join(agents, "link"), "junction");
  assert.throws(() => invoke("--agent", "link", "--apply"), /without links/);
  fs.writeFileSync(path.join(data, "environment-id"), "../local");
  assert.throws(() => invoke("--apply"), /environment-id/);
  assert.ok(!fs.existsSync(file));
});

test("a broken receipt exits nonzero without printing task data or touching files", t => {
  const {root, events, cli} = fixture(t);
  fs.writeFileSync(path.join(events, "event.json"), '{"note":Private text}');
  const before = snapshot(root), result = cli("--apply");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Import failed/);
  assert.doesNotMatch(result.stdout + result.stderr, /Private/);
  assert.deepEqual(snapshot(root), before);
});
