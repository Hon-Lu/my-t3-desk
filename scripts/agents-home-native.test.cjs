"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { openScope, hash } = require("../src/tools/home-scope.cjs");
const { planNative, prepareNative, observeNative } = require("../src/tools/home-native.cjs");
const { executeNative } = require("../src/agents/home-native.cjs");

const now = Date.parse("2026-01-01T00:00:00Z");
const iso = (elapsed = 0) => new Date(now + elapsed).toISOString();
const wire = value => JSON.parse(JSON.stringify(value));
const yes = async () => true;
const prefix = "orchestration_v2_projection_";
const pr = "https://example.invalid/acme/shop/pull/5";
const link = { host: "example.invalid", repository: "acme/shop", number: 5, url: pr,
  linkedAt: iso(1), source: "manual", snapshot: { state: "open" } };

function fixture(t, driver = "codex") {
  const base = fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(base, "native desk-"));
  const file = (...parts) => path.join(home, ...parts);
  const dir = (...parts) => {
    const folder = file(...parts);
    fs.mkdirSync(folder, { recursive: true });
    return folder;
  };
  const project = { id: "shop", name: "Shop", path: dir("project") };
  const env = "local", instance = driver === "codex" ? "codex" : "claudeAgent", model = "preview";
  const owner = { environment: env, agent: "desk", project: "hub", root: dir("root"),
    providers: [{ driver, instance, profile: hash("fake"), models: [model] }] };
  const agent = { id: owner.agent, environmentId: env, projectId: owner.project, path: owner.root, folders: [project] };
  const db = new DatabaseSync(path.join(dir("userdata"), "statev2.sqlite"));
  fs.writeFileSync(file("userdata", "environment-id"), env);
  db.exec([
    "projection_projects(project_id,title,workspace_root,tracked_folders_json,archived_at,deleted_at)",
    "scheduled_tasks(task_id PRIMARY KEY,title,prompt,enabled,schedule_json,project_id,thread_id,thread_mode,send_mode," +
      "workspace_strategy_json,model_selection_json,runtime_mode,interaction_mode,gate_script,created_by,creation_source," +
      "created_at,updated_at,next_run_at,last_run_at,last_run_status,run_count,last_run_queued,pending_outcome_message_id)",
    "orchestration_events(sequence,application_event_version,aggregate_kind,stream_id,command_id,event_type,occurred_at,payload_json)",
    "orchestration_command_receipts(command_id PRIMARY KEY,aggregate_kind,aggregate_id,command_type,status,result_sequence)",
    prefix + "threads(thread_id PRIMARY KEY,project_id,archived_at,deleted_at,payload_json)",
    prefix + "runtime_requests(thread_id,status,kind)",
    prefix + "subagents(thread_id,completed_at)",
    prefix + "runs(thread_id,run_id PRIMARY KEY,ordinal,provider_instance_id,status,payload_json)",
    prefix + "messages(thread_id,run_id,message_id PRIMARY KEY,role,created_at,payload_json)",
  ].map(sql => "CREATE TABLE " + sql).join(";\n"));
  const insert = (table, ...data) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (" +
    data.map(() => "?").join(",") + ")").run(...data);
  insert("projection_projects", owner.project, "Home", owner.root, JSON.stringify(agent.folders), null, null);
  insert("projection_projects", project.id, project.name, project.path, "[]", null, null);
  const scope = openScope(home, owner);
  const row = { id: "source", projectId: project.id, createdAt: iso(), providerInstanceId: instance,
    modelSelection: { instanceId: instance, model }, runtimeMode: "approval-required", worktreePath: null,
    pullRequests: [wire(link)], lineage: { parentThreadId: null, rootThreadId: "source" } };
  const putThread = (thread = row) => insert(prefix + "threads", thread.id, thread.projectId,
    thread.archivedAt ?? null, thread.deletedAt ?? null, JSON.stringify(thread));
  putThread();
  const shell = { ...wire(row), createdAt: { epochMilliseconds: now }, status: "idle", activeRunId: null, latestRunId: null };
  const tasks = [], calls = [], grants = { scheduledTaskGateScripts: true };
  const subscription = { _tag: "Success", value: { tasks } };
  let mounted = 0;
  const provider = { driver: instance, instanceId: instance, status: "ready", enabled: true,
    auth: { status: "authenticated", profileId: "fake" }, models: [{ slug: model }] };
  const runtime = { command: process.execPath, entry: file("my-t3-frontend", "runtime", "tools", "server.cjs"), environment: env };
  const native = { defaults: { runtime }, canOperate: id => id === env,
    server: { upsertScheduledTask: "create", setScheduledTaskEnabled: "toggle", runScheduledTaskNow: "run",
      deleteScheduledTask: "delete", scheduledTasksLive: request => {
        assert.deepEqual(request, { environmentId: env, input: {} });
        return "tasks";
      } },
    threadCommands: { snapshotAtom: () => "threads", interruptTurn: "interrupt", archive: "archive", watchPullRequest: "watch" },
    present: { providersByEnvironmentAtom: "providers" },
    registry: { get: atom => atom === "tasks" ? subscription : atom === "threads" ? { threads: [shell] } :
      atom === "providers" ? new Map([[env, [provider]]]) : false,
    subscribe(atom) { assert.equal(atom, "tasks"); mounted++; return () => mounted--; } } };
  const putTask = task => insert("scheduled_tasks", task.id, task.title, task.prompt, Number(task.enabled),
    JSON.stringify(task.schedule), task.projectId, task.threadId, task.threadMode, task.sendMode,
    JSON.stringify(task.workspaceStrategy), JSON.stringify(task.modelSelection), task.runtimeMode, task.interactionMode,
    task.gateScript, task.createdBy, task.creationSource, task.createdAt, task.updatedAt, task.nextRunAt,
    task.lastRunAt, task.lastRunStatus, task.runCount, Number(!!task.lastRunQueued), task.pending ?? null);
  const api = { environmentId: env, agents: () => [agent], projects: () => [project],
    providerScope: () => ({ memoryAccount: "fake", provider: driver }),
    serverConfig: () => ({ environment: { capabilities: grants }, settings: {} }),
    run: async (op, input, environment) => {
      assert.equal(environment, env);
      calls.push({ op, input });
      if (op === "create") {
        assert.equal(tasks.length, 0);
        tasks.push({ ...wire(input), createdAt: iso(), updatedAt: iso(), nextRunAt: iso(60000), lastRunAt: null,
          lastRunStatus: "never", runCount: 0 });
      } else if (op === "toggle") Object.assign(tasks[0], { enabled: input.enabled, updatedAt: iso(calls.length) });
      else if (op === "delete") {
        db.prepare("DELETE FROM scheduled_tasks WHERE task_id=?").run(input.id);
        tasks.pop();
        return { id: input.id };
      } else if (op === "watch") {
        const selected = row.pullRequests[0];
        if (input.watching) {
          delete selected.endedWatch;
          selected.watch = { startedAt: iso(calls.length * 10), until: input.until, awaitingBaseline: "all" };
        } else {
          selected.endedWatch = selected.watch;
          delete selected.watch;
        }
        insert("orchestration_events", calls.length, 2, "thread", row.id, input.commandId, "thread.pull-request-synced",
          iso(calls.length * 10), JSON.stringify(row));
        shell.pullRequests = wire(row.pullRequests);
        putThread();
        return { sequence: calls.length };
      } else if (op !== "run") return { sequence: calls.length };
      putTask(tasks[0]);
      return { task: wire(tasks[0]) };
    } };
  const plan = (trigger, extra = {}) => planNative(scope, owner, { project: project.id, title: "Review", threadId: row.id,
    trigger, ...(trigger === "watch" && { pr }), ...extra });
  const schedule = extra => ({ engine: "schedule", title: "Daily check", project: project.id, path: project.path,
    name: project.name, instance, provider: driver, model, profile: hash("fake"), trigger: "interval", minutes: 10,
    prompt: 'Return findings. & echo "ignored" %TEMP%', ...extra });
  const rule = config => ({ id: "rule-1", revision: 3, state: "draft", digest: hash(JSON.stringify(config)), config });
  const prepare = (r, action) => wire(prepareNative(home, owner, scope, r, action));
  const send = (command, authorize = yes) => executeNative(api, native, agent, command, authorize);
  const execute = async (r, action) => {
    const receipt = await send(prepare(r, action));
    if (action !== "test") {
      r.receipt = { ...receipt, owner, digest: r.digest, proof: { fake: true } };
      r.state = action === "enable" || action === "run" ? "enabled" : "paused";
    }
    return receipt;
  };
  const observe = r => observeNative(home, scope, r);
  const addRun = (threadId, id, status, ordinal = 1, messageId = "user-" + id, overrides = {}) => {
    const run = { id, status, threadId, userMessageId: messageId, modelSelection: row.modelSelection,
      providerInstanceId: instance, ...overrides };
    insert(prefix + "runs", threadId, id, ordinal, instance, status, JSON.stringify(run));
  };
  t.after(() => {
    scope.close();
    db.close();
    assert.equal(path.dirname(fs.realpathSync(home)), base);
    assert.ok(path.basename(home).startsWith("native desk-"));
    fs.rmSync(home, { recursive: true, force: true });
    assert.equal(mounted, 0);
  });
  return { home, agent, dir, file, tasks, putTask, grants, provider, row, putThread, shell, calls, insert,
    db, owner, project, api, native, scope, plan, prepare, schedule, rule, send, execute, observe, addRun, subscription };
}

test("native schedules use fixed-time weekdays, intervals or one UTC instant, gate and an approval-required root", async t => {
  for (const [fields, schedule] of [
    [{}, { type: "interval", everyMs: 600000 }],
    [{ trigger: "daily", time: "09:30", weekdays: [1, 5] }, { type: "fixed_time", timeOfDay: "09:30", weekdays: [1, 5] }],
    [{ trigger: "daily", time: "17:00" }, { type: "fixed_time", timeOfDay: "17:00" }],
    [{ trigger: "at", at: "2099-05-01T13:00:00+08:00" }, { type: "once", runAt: "2099-05-01T05:00:00.000Z" }],
  ]) {
    const d = fixture(t, fields.weekdays ? "claude" : "codex");
    const r = d.rule(d.schedule(fields));
    assert.equal((await d.execute(r, "test")).checked, true);
    assert.equal(d.calls.length, 0);
    const receipt = await d.execute(r, "enable");
    const first = d.calls[0];
    assert.deepEqual(first.input.schedule, schedule);
    assert.equal(first.op, "create");
    assert.equal(first.input.id, r.id);
    assert.equal(first.input.projectId, d.project.id);
    assert.equal(first.input.runtimeMode, "approval-required");
    assert.deepEqual(first.input.modelSelection, { instanceId: r.config.instance, model: r.config.model });
    assert.deepEqual(first.input.workspaceStrategy, { type: "root" });
    assert.equal(first.input.threadMode, "new_thread");
    assert.equal(first.input.threadId, null);
    assert.equal(first.input.prompt, r.config.prompt);
    assert.match(first.input.gateScript, /home-native.cjs" gate local desk rule-1 3 [a-f0-9]{64}$/);
    assert.doesNotMatch(first.input.gateScript, /echo|%|&/);
    assert.equal(receipt.createdAt, iso());
    await d.execute(r, "run");
    await d.execute(r, "pause");
    assert.throws(() => d.prepare(r, "run"), /enabled/);
    await d.execute(r, "enable");
    await d.execute(r, "disable");
    await d.execute(r, "delete");
    assert.deepEqual(d.calls.slice(1), [
      { op: "run", input: { id: r.id } }, { op: "toggle", input: { id: r.id, enabled: false } },
      { op: "toggle", input: { id: r.id, enabled: true } }, { op: "toggle", input: { id: r.id, enabled: false } },
      { op: "delete", input: { id: r.id } },
    ]);
  }
});

test("invalid or conditional schedules and unsupported gate scripts fail before any RPC", async t => {
  const d = fixture(t);
  for (const fields of [{ skill: "check" }, { condition: "CI" }, { ask: "review" }, { reader: "check" }, { adapter: "custom" }, { threadId: "source" }, { minutes: 0 },
    { trigger: "daily", time: "18:00", weekdays: ["1"] }, { trigger: "daily", time: "18:00", weekdays: [7] },
    { trigger: "at", at: "2099-02-30T03:00:00Z" }, { trigger: "at", at: "1999-02-10T03:00:00Z" }])
    assert.throws(() => d.prepare(d.rule(d.schedule(fields)), "enable"));
  const rule = d.rule(d.schedule());
  assert.throws(() => d.prepare({ ...rule, id: "test & run" }, "enable"));
  assert.throws(() => d.prepare({ ...rule, revision: "3" }, "enable"));
  const command = d.prepare(rule, "enable");
  d.grants.scheduledTaskGateScripts = false;
  await assert.rejects(d.send(command), /gate script/);
  d.grants.scheduledTaskGateScripts = true;
  command.task.gateScript = "run-other-command";
  await assert.rejects(d.send(command), /gate/);
  assert.equal(d.calls.length, 0);
});

test("final approval, current project, account, schedule subscription and receipt must all agree", async t => {
  const d = fixture(t);
  const r = d.rule(d.schedule());
  const command = d.prepare(r, "enable");
  await assert.rejects(d.send(command, async () => false), /withdrawn/);
  await assert.rejects(d.send(command, null), /withdrawn/);
  await assert.rejects(d.send(command, async () => { d.agent.projectId = "moved"; return true; }), /permissions/);
  d.agent.projectId = "hub";
  await assert.rejects(d.send(command, async () => { d.provider.enabled = false; return true; }), /provider/);
  d.provider.enabled = true;
  await assert.rejects(d.send(command, async () => { d.subscription._tag = "Failure"; return true; }), /unavailable/);
  d.subscription._tag = "Success";
  await assert.rejects(d.send(command, async () => { d.tasks.push({ id: r.id }); return true; }), /changed/);
  d.tasks.pop();
  assert.equal(d.calls.length, 0);
  await d.execute(r, "enable");
  assert.throws(() => d.prepare({ ...r, receipt: undefined }, "delete"), /changed/);
  assert.throws(() => d.prepare({ ...r, revision: 4 }, "run"), /receipt/);
  const remove = d.prepare(r, "delete");
  await assert.rejects(d.send(remove, async () => { d.tasks[0].prompt = "someone else's task"; return true; }), /changed/);
  d.putTask(d.tasks[0]);
  for (const action of ["delete", "run", "pause", "disable"]) assert.throws(() => d.prepare(r, action), /changed/);
  d.putTask({ ...d.tasks[0], prompt: r.config.prompt, createdAt: iso(8) });
  assert.throws(() => d.prepare(r, "delete"), /changed/);
  assert.equal(d.calls.length, 1);
});

test("the installed gate checks published ownership, revocation, exact native task and verifier again after I/O", async t => {
  const d = fixture(t);
  const r = d.rule(d.schedule());
  await d.execute(r, "enable");
  const base = d.dir("my-t3-frontend", "runtime");
  for (const file of ["tools/home-native", "tools/home-scope", "tools/session", "agents/memory", "agents/journal", "agents/skills"]) {
    const dest = path.join(base, file + ".cjs");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(__dirname, "..", "src", file + ".cjs"), dest);
  }
  const store = path.join(d.dir("my-t3-frontend", "home", "local", "desk"), "home.sqlite");
  const db = new DatabaseSync(store);
  try {
    db.exec("CREATE TABLE owner(id PRIMARY KEY,project,root); CREATE TABLE rules(id PRIMARY KEY,body)");
    db.prepare("INSERT INTO owner VALUES (1,?,?)").run(d.owner.project, d.owner.root);
    const save = extra => db.prepare("INSERT OR REPLACE INTO rules VALUES (?,?)")
      .run(r.id, JSON.stringify({ ...r, state: "published", ...extra }));
    const gate = d.tasks[0].gateScript;
    // A fake local verifier exercises the gate's actual entry point. No model, CLI or account is used.
    fs.writeFileSync(path.join(base, "tools", "home-provider.cjs"), [
      'const { DatabaseSync } = require("node:sqlite");',
      'exports.verifyProvider = async (home, config, proof) => {',
      '  if (proof.revoke) {',
      '    const db = new DatabaseSync(require("node:path").join(home,"my-t3-frontend","home","local","desk","home.sqlite"));',
      '    db.exec("DELETE FROM rules"); db.close();',
      '  }',
      '  return config.instance === "codex" && proof.fake === true;',
      '};', "",
    ].join("\r\n"));
    const runGate = () => {
      const result = spawnSync(gate, { shell: true, cwd: d.project.path, windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot }, encoding: "utf8", timeout: 10000 });
      assert.equal(result.error, undefined);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, "");
      return result.status;
    };
    save();
    assert.equal(runGate(), 0);
    for (const changes of [{ state: "enabled" }, { state: "paused" }, { revision: 4 }, { attempt: { action: "pause" } },
      { receipt: { ...r.receipt, proof: { fake: false } } }, { receipt: { ...r.receipt, proof: { fake: true, revoke: true } } },
      { config: { ...r.config, prompt: "changed" } }, { receipt: { ...r.receipt, owner: { ...d.owner, agent: "other" } } }]) {
      save(changes);
      assert.equal(runGate(), 1);
    }
    save();
    d.putTask({ ...d.tasks[0], enabled: false });
    assert.equal(runGate(), 1);
    d.putTask(d.tasks[0]);
    d.db.exec("UPDATE projection_projects SET tracked_folders_json='[]' WHERE project_id='hub'");
    assert.equal(runGate(), 1);
  } finally { db.close(); }
});

test("observations require the native create receipt, task id, user message, root run and current project", async t => {
  const d = fixture(t);
  const r = d.rule(d.schedule());
  await d.execute(r, "enable");
  const add = (n, source, { project = d.project.id, taskId = r.id, receipt = true, parent = null, run = {} } = {}) => {
    const threadId = "scheduled-" + n, fire = r.id + ":" + (now + n) + ":" + source;
    const messageId = "scheduled-task-message:" + fire;
    d.putThread({ ...d.row, id: threadId, projectId: project, lineage: { parentThreadId: parent } });
    if (receipt) d.insert("orchestration_command_receipts", "scheduled-task:" + fire, "thread", threadId, "thread.create", "accepted", n);
    d.addRun(threadId, "turn-" + n, "running", 1, messageId, run);
    d.insert(prefix + "messages", threadId, "turn-" + n, messageId, "user", iso(n),
      JSON.stringify({ id: messageId, scheduledTaskId: taskId, text: r.config.prompt }));
    return { threadId, messageId, run: "turn-" + n, at: now + n };
  };
  const a = add(1, "scheduled");
  add(2, "scheduled", { project: "other" });
  add(3, "scheduled", { receipt: false });
  add(4, "scheduled", { taskId: "another" });
  add(5, "scheduled", { parent: "private" });
  add(6, "scheduled", { run: { userMessageId: "replacement" } });
  add(7, "webhook");
  const b = add(8, "manual");
  const result = d.observe(r);
  assert.deepEqual(result.jobs, [a, b]);
  assert.equal(d.scope.observe({ config: r.config, ...a }).state, "running");
  Object.assign(r, result.patch);
  assert.deepEqual(d.observe(r), { patch: {}, jobs: [] });
  d.db.exec("UPDATE projection_projects SET archived_at=1 WHERE project_id='shop'");
  assert.throws(() => d.observe(r), /Link/);
});

test("PR Watch binds the linked key and start event, ignores unrelated messages, supports pause, resume and natural end", async t => {
  const d = fixture(t);
  const r = d.rule(d.plan("watch"));
  await d.execute(r, "test");
  assert.equal(d.calls.length, 0);
  await d.execute(r, "enable");
  const first = d.calls[0];
  assert.deepEqual(first.input, { threadId: d.row.id, commandId: r.receipt.commandId, host: link.host,
    repository: link.repository, number: link.number, watching: true, until: "merged", expectedEndedWatch: null });
  assert.equal(first.op, "watch");
  assert.equal(d.observe(r).patch.nativeStatus, "baselining");
  const saved = d.row.pullRequests[0];
  delete saved.watch.awaitingBaseline;
  d.putThread();
  const stamp = { watchStartedAt: saved.watch.startedAt, host: link.host, repository: link.repository, number: link.number };
  function add(n, override, extra, threadId = d.row.id) {
    const run = "wake-" + n, messageId = "message:pr-watch:" + n;
    d.addRun(threadId, run, "running", n, messageId);
    const source = { kind: "monitor", pullRequest: { ...stamp, ...override }, ...extra };
    d.insert(prefix + "messages", threadId, run, messageId, "user", iso(10 + n),
      JSON.stringify({ id: messageId, createdBy: "agent", creationSource: "server", notification: { source } }));
    return { run, messageId, threadId, at: now + 10 + n };
  }
  add(1, { number: 9 });
  add(2, { watchStartedAt: iso(3) });
  add(3, {}, { kind: "system" });
  add(4, {}, { otherPullRequests: [{ ...stamp, number: 88 }] });
  add(5, {}, {}, "unrelated");
  const own = add(6);
  const result = d.observe(r);
  assert.deepEqual(result.jobs, [own]);
  assert.equal(result.patch.nativeStatus, "watching");
  Object.assign(r, result.patch);
  assert.deepEqual(d.observe(r), { patch: {}, jobs: [] });
  assert.throws(() => d.prepare(r, "run"), /events/);
  await d.execute(r, "pause");
  assert.equal(d.calls[1].input.watching, false);
  assert.equal(d.calls[1].input.number, link.number);
  await d.execute(r, "enable");
  assert.equal(d.calls[2].input.expectedEndedWatch, stamp.watchStartedAt);
  assert.notEqual(d.calls[2].input.commandId, first.input.commandId);
  add(7);
  saved.endedWatch = saved.watch;
  delete saved.watch;
  saved.snapshot.state = "merged";
  d.putThread();
  const end = d.observe(r);
  assert.equal(end.patch.state, "finished");
  assert.deepEqual(end.jobs, []);
});

test("a new or pre-existing watch, changed link, missing event or different project cannot be adopted or stopped", async t => {
  const d = fixture(t);
  assert.throws(() => d.plan("watch", { pr: pr + "1" }), /link/);
  assert.throws(() => d.plan("watch", { pr: "https://user:pass@example.invalid/acme/shop/pull/5" }), /credentials/);
  const r = d.rule(d.plan("watch"));
  const command = d.prepare(r, "enable");
  await assert.rejects(d.send(command, async () => {
    d.shell.pullRequests[0].linkedAt = iso(42);
    return true;
  }), /changed/);
  d.shell.pullRequests = wire(d.row.pullRequests);
  assert.equal(d.calls.length, 0);
  await d.execute(r, "enable");
  assert.throws(() => d.plan("watch"), /already watches/);
  const pause = d.prepare(r, "pause");
  await assert.rejects(d.send(pause, async () => {
    d.shell.pullRequests[0].watch.startedAt = iso(32);
    return true;
  }), /changed/);
  d.row.pullRequests[0].watch.startedAt = iso(32);
  d.putThread();
  assert.throws(() => d.prepare(r, "delete"), /changed/);
  assert.throws(() => d.observe(r), /changed/);
  d.db.exec("DELETE FROM orchestration_events");
  assert.throws(() => d.prepare(r, "disable"), /not confirmed/);
  assert.equal(d.calls.length, 1);
});

test("interrupt cannot drift to a later run, a queued thread or a PR watch", async t => {
  const d = fixture(t);
  assert.throws(() => d.plan("interrupt"), /single active/);
  d.addRun(d.row.id, "current", "running");
  Object.assign(d.shell, { status: "running", activeRunId: "current", latestRunId: "current" });
  const r = d.rule(d.plan("interrupt"));
  assert.equal(r.config.run, "current");
  const command = d.prepare(r, "run");
  await assert.rejects(d.send(command, async () => { d.shell.activeRunId = "next"; return true; }), /active/);
  d.shell.activeRunId = "current";
  d.shell.pullRequests[0].watch = { startedAt: iso() };
  await assert.rejects(d.send(command), /PR watch/);
  delete d.shell.pullRequests[0].watch;
  d.addRun(d.row.id, "next", "queued", 2);
  assert.throws(() => d.prepare(r, "run"), /queued/);
  d.db.exec("DELETE FROM " + prefix + "runs WHERE run_id='next'");
  await d.execute(r, "run");
  assert.deepEqual(d.calls, [{ op: "interrupt", input: { commandId: r.receipt.commandId, threadId: "source", runId: "current" } }]);
  assert.throws(() => d.prepare(r, "run"), /changed/);
  d.addRun(d.row.id, "current", "completed");
  d.addRun(d.row.id, "different", "waiting", 2);
  assert.throws(() => d.prepare({ ...r, receipt: null }, "run"), /changed/);
});

test("archive requires a still idle, unshared project root with no approvals, background work or watches", async t => {
  const d = fixture(t);
  const r = d.rule(d.plan("archive"));
  const command = d.prepare(r, "enable");
  d.insert(prefix + "runtime_requests", d.row.id, "pending", "approval");
  assert.throws(() => d.prepare(r, "enable"), /idle/);
  d.db.exec("DELETE FROM " + prefix + "runtime_requests");
  d.insert("scheduled_tasks(task_id,thread_id)", "separate-schedule", d.row.id);
  assert.throws(() => d.prepare(r, "enable"), /idle/);
  d.db.exec("DELETE FROM scheduled_tasks");
  for (const changes of [{ status: "queued" }, { pendingRuntimeRequest: { kind: "user_input" } },
    { pendingBackgroundTasks: [{}] }, { runningSubagentCount: 1 }, { projectId: "other" },
    { latestRunId: "new" }, { runtimeMode: "full-access" }, { archivedAt: iso(1) }]) {
    const original = { ...d.shell };
    await assert.rejects(d.send(command, async () => { Object.assign(d.shell, changes); return true; }));
    for (const field of Object.keys(changes)) d.shell[field] = original[field];
  }
  for (const changes of [{ runtimeMode: "full-access" }, { lineage: { parentThreadId: "parent" } },
    { lineage: { rootThreadId: "another" } }, { workflowRun: {} }, { worktreePath: "another" }, { guestShare: {} }, { pullRequests: [{ ...link, watch: {} }] }]) {
    d.putThread({ ...d.row, ...changes });
    assert.throws(() => d.plan("archive"));
  }
  d.putThread();
  await d.execute(r, "enable");
  assert.deepEqual(d.calls, [{ op: "archive", input: { commandId: r.receipt.commandId, threadId: "source" } }]);
});

test("a missing command, lost approval or uncertain reply neither fires an alternative nor retries", async t => {
  const d = fixture(t);
  const command = d.prepare(d.rule(d.plan("archive")), "run");
  delete d.native.threadCommands.archive;
  await assert.rejects(d.send(command), e => e.refused && /unavailable/.test(e.message));
  d.native.threadCommands.archive = "archive";
  await assert.rejects(d.send(command, async () => undefined), /withdrawn/);
  assert.equal(d.calls.length, 0);
  let attempts = 0;
  d.api.run = async () => { attempts++; throw Error("private detail"); };
  await assert.rejects(d.send(command), e => !e.refused && /Unconfirmed/.test(e.message) && !e.message.includes("private"));
  assert.equal(attempts, 1);
});

test("Home stage, seal and finish keep a single native task and reconcile once after a restart", async t => {
  const d = fixture(t);
  const provider = require("../src/tools/home-provider.cjs");
  const { openDesk } = require("../src/tools/home-desk.cjs");
  t.mock.method(provider, "captureProvider", () => ({ fake: true }));
  t.mock.method(provider, "verifyProvider", async () => true);
  let desk = openDesk(d.home, d.owner);
  try {
    const proposal = desk.propose({ title: "Report", prompt: "Return findings", project: "shop",
      provider: "codex", model: "preview", trigger: "daily", weekdays: "5,2,5", time: "09:00" },
    { grant: { ...d.owner, thread: "chat", instance: "codex" }, run: { id: "source-run" } });
    const { id, revision, digest } = proposal;
    assert.equal(proposal.config.engine, "schedule");
    const act = async action => {
      const command = wire(await desk.request({ id, revision, digest, action }, true));
      const ticket = { id, revision, digest, nonce: command.nonce };
      const receipt = await d.send(command, () => desk.request({ ...ticket, action: "seal" }, true));
      await desk.request({ ...ticket, action: "finish", receipt }, true);
      return ticket;
    };
    const ticket = await act("enable");
    await assert.rejects(desk.request({ ...ticket, action: "seal" }, true), /expired|withdrawn/);
    const rule = desk.store.rule(id);
    assert.deepEqual(d.tasks[0].schedule.weekdays, [2, 5]);
    assert.equal(rule.state, "enabled");
    assert.equal(rule.receipt.owner.project, d.owner.project);
    assert.equal(rule.receipt.proof.fake, true);
    const fire = id + ":" + (now + 1000) + ":scheduled";
    const messageId = "scheduled-task-message:" + fire;
    d.putThread({ ...d.row, id: "job" });
    d.insert("orchestration_command_receipts", "scheduled-task:" + fire, "thread", "job", "thread.create", "accepted", 17);
    d.addRun("job", "result", "running", 1, messageId);
    d.insert(prefix + "messages", "job", "result", messageId, "user", iso(1000),
      JSON.stringify({ id: messageId, text: "Return findings", scheduledTaskId: id }));
    await desk.request({ action: "observe" }, true);
    desk.close();
    desk = openDesk(d.home, d.owner);
    await desk.request({ action: "observe" }, true);
    assert.equal(desk.store.jobs().length, 1);
    assert.equal(desk.store.jobs()[0].run, "result");
    assert.equal(desk.store.rule(id).error, null);
    await act("pause");
    await act("enable");
    await act("disable");
    await act("delete");
    assert.equal(desk.store.rule(id).state, "deleted");
    assert.deepEqual(d.calls.map(c => c.op), ["create", "toggle", "toggle", "toggle", "delete"]);
  } finally { desk.close(); }
});

test("when a slot advances without a launch Home shows a gap, then distinguishes dispatch from completion", async t => {
  const d = fixture(t);
  const r = d.rule(d.schedule());
  await d.execute(r, "enable");
  Object.assign(r, d.observe(r).patch);
  const task = d.tasks[0];
  task.nextRunAt = iso(120000);
  d.putTask(task);
  Object.assign(r, d.observe(r).patch);
  assert.equal(r.nativeStatus, "skipped");
  assert.match(r.error, /gate/);
  assert.deepEqual(d.observe(r), { patch: {}, jobs: [] });
  Object.assign(task, { runCount: 1, nextRunAt: iso(180000), lastRunStatus: "succeeded", lastRunAt: iso(120000), pending: "job" });
  d.putTask(task);
  Object.assign(r, d.observe(r).patch);
  assert.equal(r.nativeStatus, "running");
  task.pending = null;
  d.putTask(task);
  Object.assign(r, d.observe(r).patch);
  assert.equal(r.nativeStatus, "succeeded");
  assert.equal(r.last, now + 120000);
  assert.equal(r.error, null);
  r.state = "paused";
  await d.execute(r, "enable");
  assert.equal(d.calls.at(-1).op, "toggle");
  assert.equal(d.tasks.length, 1);
});
