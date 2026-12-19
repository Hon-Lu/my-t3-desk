"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createTaskTrial, previewTracking } = require("../src/agents/trial.cjs");
const rules = { ...require("../src/agents/activity.cjs"), ...require("../src/agents/journal.cjs") };

function fixture() {
  const threadId = "chat";
  const source = {
    thread: { id: threadId }, runs: [], nodes: [], turnItems: [], messages: [], subagents: [],
    checkpointScopes: ["repo", "other"].map(id => ({ id, threadId, repositoryPath: "/private/" + id })),
    checkpoints: [],
  };
  function turn(n, path = "panels.cjs") {
    const ref = { threadId, runId: "run" + n };
    const run = { id: ref.runId, threadId, ordinal: n, providerThreadId: "provider", rootNodeId: "root" + n,
      status: "completed", userMessageId: "user" + n, startedAt: n * 1000, completedAt: n * 1000 + 900 };
    const message = { ...ref, id: "reply" + n, role: "assistant", text: "private answer " + n,
      createdAt: n * 1000 + 800, nodeId: "final" + n };
    const reply = { ...ref, type: "assistant_message", messageId: message.id, nodeId: message.nodeId,
      status: "completed", phase: "final_answer", providerThreadId: run.providerThreadId };
    const command = { ...ref, type: "command_execution", providerThreadId: run.providerThreadId,
      nodeId: "cmd" + n, status: "completed", exitCode: 0, outputOmitted: true };
    const cp = { ...ref, id: "diff" + n, scopeId: "repo", status: "ready", files: path ? [{ path }] : [] };
    source.runs.push(run);
    source.nodes.push(...[reply, command].map(item => ({ ...ref, id: item.nodeId, parentNodeId: run.rootNodeId })));
    source.messages.push(message);
    source.turnItems.push(command, reply);
    source.checkpoints.push({ ...cp, scopeId: "home", status: "missing", files: [] }, cp);
    return { run, command, message, reply, cp };
  }
  const version = ({ message: m }) => ({ id: m.id, rev: rules.revision(m.text), at: m.createdAt, acceptedAt: null });
  const card = { id: "task", threadId, versions: [], state: "check", updatedAt: 1 };
  const check = (tasks = [card]) => previewTracking(source, threadId, tasks, rules);
  return { source, turn, version, card, check };
}

test("preview finds the missed fix without terminal output, then honors a manual link and later chat", () => {
  const { source, turn, version, card, check } = fixture();
  card.versions.push(version(turn(1)));
  const fix = turn(2);
  turn(3, "");
  const before = structuredClone({ card, source });
  const rows = check();
  assert.deepEqual(rows.map(r => r.kind), ["skip", "version", "linked"]);
  assert.equal(rows[1].task, card.id);
  assert.doesNotMatch(JSON.stringify(rows), /private|panels\.cjs/);
  assert.deepEqual({ card, source }, before);
  card.versions.push(version(fix));
  assert.deepEqual(check().map(r => r.version), [undefined, 2, 1]);
  assert.deepEqual(check(), check());
});

test("a chat without a task has a single proposed task even over repeated turns", () => {
  const { source, turn, card, check } = fixture();
  turn(1);
  turn(2);
  turn(3, "unrelated.cjs");
  source.runs.reverse();
  const rows = check([{ ...card, threadId: "unrelated" }]);
  assert.deepEqual(rows.map(r => r.kind), ["hold", "version", "create"]);
  assert(!rows.some(r => r.task || r.version));
});

test("never infer a match by recency, identical names in another repository or an older reply", () => {
  const { source, turn, card, version, check } = fixture();
  card.versions.push(version(turn(1)));
  const next = turn(2);
  next.cp.scopeId = "other";
  assert.equal(check()[0].reason, "unmatched");
  source.checkpoints.push({ ...next.cp, id: "separate-repository", scopeId: "repo" });
  assert.equal(check()[0].reason, "projects");
  source.checkpoints.pop();
  next.cp.scopeId = "repo";
  next.cp.filesTotal = { count: 100 };
  assert.equal(check()[0].reason, "partial");
  delete next.cp.filesTotal;
  card.versions.push(version(turn(3)));
  assert.equal(check()[1].reason, "older");
});

test("multiple cards, pending manual review, questions and acceptance never generate a version", () => {
  const { turn, card, version, check } = fixture();
  card.versions.push(version(turn(1)));
  turn(2);
  assert.equal(check([card, { ...card, id: "second", versions: [] }])[0].reason, "multiple");
  for (const patch of [{ state: "done" }, { state: "ask" }, { manualLink: true }])
    assert.equal(check([{ ...card, ...patch }])[0].reason, "protected");
});

test("a direct task assignment can change files, a pending delivery and a delegated reply cannot duplicate it", () => {
  const { source, turn, card, check } = fixture();
  const { run, message } = turn(1);
  Object.assign(card, { state: "active", runId: run.id });
  assert.equal(check()[0].reason, "assigned");
  message.delegatedCompletion = {};
  assert.equal(check()[0].reason, "reply");
  delete message.delegatedCompletion;
  source.turnItems.push({ type: "dynamic_tool", toolName: "my_t3_agents.task_update", threadId: run.threadId,
    runId: run.id, input: { state: "review", id: card.id }, status: "completed" });
  assert.equal(check()[0].kind, "tracked");
});

test("failed, interrupted and ambiguous runs remain work only, rollback removes a turn", () => {
  const { source, turn, check } = fixture();
  turn(1).run.status = "interrupted";
  turn(2).run.status = "failed";
  turn(3).command.exitCode = 1;
  turn(4).command.outputIndicatesFailure = true;
  turn(5).message.streaming = true;
  source.turnItems.push({ ...turn(6).reply });
  source.subagents.push({ threadId: "chat", runId: turn(7).run.id, status: "running" });
  turn(8).run.status = "running";
  turn(9).run.status = "rolled_back";
  assert.deepEqual(check([]).map(r => r.reason), ["workers", "reply", "reply", "unverified", "unverified", "stopped", "stopped"]);
  assert(check([]).every(r => r.kind === "work"));
});

test("repeated events never create duplicate proposals, child commands do not verify a parent", () => {
  const { source, turn, check } = fixture();
  const { run, command, cp } = turn(1);
  source.runs.push({ ...run });
  source.checkpoints.push({ ...cp });
  assert.deepEqual(check([]).map(r => [r.kind, r.fileCount]), [["create", 1]]);
  source.nodes.find(n => n.id === command.nodeId).parentNodeId = "child";
  assert.equal(check([])[0].reason, "unverified");
  source.runs.push({ ...run, status: "rolled_back" });
  assert.deepEqual(check([]), []);
});

test("a missing or edited linked message never produces a replacement delivery", () => {
  const { source, turn, card, version, check } = fixture();
  const first = turn(1);
  card.versions.push(version(first));
  card.runId = first.run.id;
  card.runs = [{ id: card.runId, at: 1, version: 1 }];
  first.message.text = "changed";
  assert.equal(check()[0].kind, "hold");
  source.messages = [];
  assert.equal(check()[0].kind, "tracked");
});

test("preview survives reload, limits history, invalidates on late records and isolates chat switches or read errors", () => {
  const { source, turn, card, version } = fixture();
  for (let i = 1; i <= 34; i++) turn(i, "");
  const fix = turn(35);
  const ctx = { environmentId: "local", agent: { id: "agent" }, thread: { id: "chat" } };
  let snapshot = source, reads = 0;
  const native = { detail: { quietThreadAtom: ref => ref }, registry: { get: () => {
    reads++;
    if (!snapshot) throw Error("optional data missing");
    return { projection: snapshot };
  } } };
  const trial = createTaskTrial(native, rules);
  trial.observe(ctx, []);
  const original = trial.rows;
  assert.equal(original.length, 30);
  assert.equal(original[0].kind, "create");
  trial.observe(ctx, []);
  assert.equal(trial.rows, original);
  trial.observe({ ...ctx, thread: { ...ctx.thread, running: true } }, []);
  assert.equal(reads, 2);
  const restarted = createTaskTrial(native, rules);
  restarted.observe(ctx, []);
  assert.deepEqual(restarted.rows, original);
  trial.observe(ctx, [card]);
  assert.equal(trial.rows[0].kind, "hold");
  card.versions.push(version(fix));
  card.updatedAt++;
  trial.observe({ ...ctx, thread: { ...ctx.thread, running: true } }, [card]);
  assert.equal(trial.rows[0].kind, "linked");
  trial.observe({ ...ctx, thread: { id: "elsewhere" } }, []);
  assert.equal(trial.rows, null);
  snapshot = null;
  trial.observe(ctx, []);
  assert.equal(trial.rows, null);
  snapshot = { ...source, checkpoints: [] };
  trial.observe(ctx, []);
  assert.equal(trial.rows[0].kind, "skip");
  trial.observe(null, []);
  assert.equal(trial.rows, null);
});
