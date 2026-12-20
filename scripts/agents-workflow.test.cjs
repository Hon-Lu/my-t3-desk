"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { taskPhase, taskAcceptance, continuation } = require("../src/agents/workflow.cjs");
const { createTaskActivity } = require("../src/agents/activity.cjs");
const { createPanelModel } = require("../src/agents/panels.cjs");
const { revision, taskEvent, replayTasks, validTask } = require("../src/agents/journal.cjs");

const previous = { threadId: "chat", runId: "before", id: "m1", role: "assistant", text: "First", createdAt: 10 };
const task = { threadId: "chat", threadTitle: "Desk", id: "card", title: "Test", updatedAt: 12, state: "check",
  versions: [{ id: "m1", rev: revision("First"), at: 10, acceptedAt: null }],
  runId: "before", runs: [{ id: "before", at: 9, version: 1 }] };
const scope = { threadId: "chat", runId: "next" };
const user = { ...scope, role: "user", createdBy: "user", creationSource: "web", id: "request", text: "Continue", createdAt: 20 };
const run = { id: "next", threadId: "chat", userMessageId: user.id, status: "completed", rootNodeId: "root",
  providerThreadId: "provider", startedAt: 21, completedAt: 29 };
const answer = { ...scope, role: "assistant", nodeId: "node", id: "m2", text: "Second", createdAt: 28 };
const item = { ...scope, type: "assistant_message", phase: "final_answer", status: "completed",
  providerThreadId: "provider", nodeId: "node", messageId: "m2", updatedAt: 28 };
const plan = { ...scope, type: "todo_list", providerThreadId: "provider", status: "completed", ordinal: 3,
  steps: [{ status: "completed" }, { status: "completed" }] };

function desktop() {
  const chat = { id: "chat" };
  const ctx = { agent: { id: "user" }, thread: chat, environmentId: "local", threads: [chat, { id: "other" }] };
  const state = { result: { _tag: "Success" }, hidden: new Set(), children: [] };
  const native = {
    registry: { get: k => state[k], subscribe: () => () => {} },
    families: { mount: () => () => {}, familyAtom: () => "result" },
    shells: { descendantSubagentsAtom: () => "children", hiddenThreadKeysAtom: "hidden" },
    detail: { subagentsSourceAtom: () => "projection", errorAtom: () => "error", quietThreadAtom: () => "quiet" },
    overview: () => ({ rows: [] }),
  };
  const storage = new Map(), activity = createTaskActivity(native, () => {});
  const api = { taskActivity: activity, current: () => ctx, messages: () => state.quiet.projection.messages,
    store(k, value) {
      if (arguments.length === 2) storage.set(k, structuredClone(value));
      return structuredClone(storage.get(k));
    } };
  const key = JSON.stringify(["tasks-v1", "local", "user"]);
  api.store(key, [task]);
  const model = createPanelModel(api);
  const sync = () => activity.sync(ctx, model.tasks(ctx), undefined, model.reply);
  function turn(status, items = [], extra = {}) {
    const latest = { ...run, status, completedAt: status === "completed" ? 29 : null };
    chat.latestRun = { ...latest, runId: latest.id };
    state.projection = { runs: [latest], subagents: [] };
    state.quiet = { projection: { ...state.projection, nodes: [{ ...scope, id: "node", parentNodeId: "root" }],
      messages: [previous, user, answer], turnItems: [...items, item], ...extra } };
    sync();
  }
  return { chat, ctx, activity, model, sync, turn, cards: () => api.store(key), set: cards => api.store(key, cards) };
}

test("one genuine sent follow-up continues one open task, multiple cards require an explicit target", () => {
  const other = { ...task, id: "second", title: "Other" };
  const identify = (cards, patch) => continuation(cards, run, { ...user, ...patch }, 20);
  assert.equal(identify([task, { ...other, state: "done" }]), task.id);
  assert.equal(identify([task, other]), undefined);
  for (const prefix of ["[Task · v1]", "[任务 · v1]", "[Task]"]) {
    const message = { text: prefix + " “Other” please continue" };
    assert.equal(identify([task, other], message), other.id);
    for (const from of [" (from “Original”)", "（来自“原对话”）"]) {
      assert.equal(identify([other], { text: prefix + " “Other”" + from + "\nPlease review" }), undefined);
    }
    assert.equal(identify([task], message), undefined);
    assert.equal(identify([task, other, { ...other, id: "duplicate" }], message), undefined);
  }
  assert.equal(continuation([task], run, user, task.updatedAt), undefined);
  for (const patch of [{ id: "else" }, { threadId: "other" }, { runId: "old" }, { role: "assistant" },
    { creationSource: "agent" }, { createdBy: "system" }, { notification: {} }, { delegatedCompletion: {} },
    { workflowScript: {} }, { idleCompaction: true }, { streaming: true }]) assert.equal(identify([task], patch), undefined);
});

test("plans never promote replies or count as requests, even for legacy review cards", () => {
  const d = desktop();
  d.turn("completed");
  assert.equal(d.model.phase(task), "replied");
  assert.equal(d.model.count(), 0);
  d.turn("completed", [plan], { messages: [user, previous, { ...answer, streaming: true }] });
  assert.equal(d.model.phase(task), "replied");
  assert.equal(d.model.acceptTarget(task), undefined);
  d.turn("completed", [plan, { ...item, messageId: "other" }]);
  assert.equal(d.model.phase(task), "replied");
  d.turn("completed", [plan]);
  assert.equal(d.model.phase(task), "replied");
  assert.equal(d.model.count(), 0);
  assert.equal(d.activity.read(task).turn.ready, undefined);
  assert.deepEqual(d.cards(), [task]);
});

test("live signals drive Working, Needs you and Replied without new receipts or a chat switch undoing the result", () => {
  const d = desktop();
  d.turn("running");
  assert.equal(d.model.bucket(task), "active");
  assert.equal(d.activity.read(task).main.startedAt, 21);
  assert.equal(d.activity.read(task).turn.activityAt, 28);
  d.chat.pending = true;
  d.sync();
  assert.equal(d.model.phase(task), "ask");
  assert.equal(d.activity.read(task).main.status, "approval");
  d.chat.question = true;
  d.sync();
  assert.equal(d.activity.read(task).main.status, "user_input");
  d.chat.pending = false;
  d.turn("interrupted");
  assert.equal(d.model.phase(task), "ask");
  d.turn("completed");
  assert.equal(d.model.phase(task), "replied");
  assert.equal(d.model.acceptTarget(task).id, answer.id);
  d.ctx.thread = d.ctx.threads[1];
  d.sync();
  assert.equal(d.model.phase(task), "replied");
  assert.equal(d.model.acceptTarget(task), undefined);
  assert.doesNotMatch(JSON.stringify(d.activity.read(task)), /Second/);
  d.ctx.thread = d.chat;
  d.sync();
  assert.equal(d.model.acceptTarget(task).id, answer.id);
  assert.deepEqual(d.cards(), [task]);
});

test("a legacy deferred turn stays actionable and accepting discussion keeps the last delivery", () => {
  const d = desktop();
  const deferred = { ...task, state: "active", deferredRun: run.id };
  d.set([deferred]);
  d.turn("completed", [plan]);
  assert.equal(d.model.phase(deferred), "replied");
  for (const action of ["review", "defer"]) assert.throws(() => d.model.change(d.ctx, deferred, action), /unavailable/);
  const key = d.model.confirmation(deferred);
  assert(key);
  const done = d.model.change(d.ctx, deferred, "accept", key);
  assert.equal(done.state, "done");
  assert.equal(done.deferredRun, undefined);
  assert.deepEqual(done.versions.map(v => v.id), ["m1"]);
  assert.deepEqual(done.runs.map(r => r.version), [1]);
  assert.equal(done.closedAt, done.versions[0].acceptedAt);
  assert(validTask(done));
  assert.doesNotMatch(JSON.stringify(done), /Second/);
});

test("a first unmarked reply needs no Agent action to close the whole task", () => {
  const d = desktop();
  const started = { ...task, state: "active", versions: [], runs: [], runId: undefined };
  d.set([started]);
  d.turn("completed");
  const key = d.model.confirmation(started);
  assert(key);
  const done = d.model.change(d.ctx, started, "accept", key);
  assert.equal(done.state, "done");
  assert.deepEqual(done.versions.map(v => v.id), ["m2"]);
  assert.deepEqual(done.runs.map(r => [r.id, r.version]), [[run.id, 1]]);
  assert.equal(done.closedAt, done.versions[0].acceptedAt);
  assert(validTask(done));
  assert.doesNotMatch(JSON.stringify(done), /Second/);
});

test("a completed task without a recoverable reply can close without inventing v1", () => {
  const d = desktop();
  const started = { ...task, state: "active", versions: [], runs: [], runId: undefined };
  d.set([started]);
  d.turn("completed", [], { messages: [user] });
  assert.equal(d.model.phase(started), "replied");
  const key = d.model.confirmation(started);
  const closed = d.model.change(d.ctx, started, "accept", key);
  assert.equal(closed.closedAt, closed.updatedAt);
  assert.deepEqual(closed.versions, []);
  assert(validTask(closed));
  const accepted = taskEvent("close", started, closed);
  assert.deepEqual(replayTasks([accepted], [started]).items, [closed]);
  assert.deepEqual(replayTasks([{ ...accepted, by: "agent" }], [started]).items, [started]);
  assert(!validTask({ ...closed, versions: task.versions }));
});

test("a stopped card can close without another turn, even with a final message and other open cards", () => {
  for (const status of ["interrupted", "cancelled", "failed"]) {
    const d = desktop();
    const card = { ...task, id: "stopped", state: "active", runId: run.id, runs: [{ id: run.id, at: 21 }], versions: [] };
    d.set([card, task]);
    d.turn(status);
    assert.equal(d.model.phase(card), "ask");
    const key = d.model.confirmation(card);
    assert(key);
    assert.equal(d.model.acceptTarget(card), undefined);
    const closed = d.model.change(d.ctx, card, "accept", key);
    assert.equal(closed.state, "done");
    assert.deepEqual(closed.versions, []);
    assert.deepEqual(closed.runs, card.runs);
    assert(validTask(closed));
    assert.deepEqual(d.cards(), [closed, task]);
    assert.deepEqual(replayTasks([taskEvent("close", card, closed)], [card]).items, [closed]);
  }
});

test("a stopped follow-up keeps the last delivery and requires a new confirmation after any restart", () => {
  const d = desktop();
  d.turn("interrupted");
  const key = d.model.confirmation(task);
  assert(key);
  for (const status of ["running", "completed", "failed"]) {
    d.turn(status, [], { messages: [user] });
    assert.throws(() => d.model.change(d.ctx, task, "accept", key), /latest/);
  }
  assert.deepEqual(d.cards(), [task]);
  const closed = d.model.change(d.ctx, task, "accept", d.model.confirmation(task));
  assert.deepEqual(closed.versions, [{ ...task.versions[0], acceptedAt: closed.closedAt }]);
  assert.equal(d.model.confirmation(closed), undefined);
});

test("manual closure is blocked by live work and approvals, including workers of a stopped parent", () => {
  const card = { ...task, state: "active", versions: [] };
  const family = { scope: "run", rows: [], turn: { status: "interrupted" } };
  for (const status of ["preparing", "queued", "starting", "running", "waiting", "pending", "approval", "user_input"]) {
    assert.equal(taskAcceptance(card, { ...family, turn: { status } }), undefined);
    assert.equal(taskAcceptance(card, { ...family, rows: [{ status }] }), undefined);
    assert.equal(taskAcceptance(card, { ...family, turn: undefined, rows: [{ status }] }), undefined);
  }
  assert.equal(taskAcceptance(card, { ...family, turn: { ...family.turn, pending: true } }), undefined);
  assert.equal(taskAcceptance(card, { ...family, pending: true }), undefined);
  assert(taskAcceptance(card, { ...family, rows: [{ status: "approval", resolved: true }] }));
  assert(taskAcceptance(card, { ...family, scope: "chat", rows: [{ status: "running" }] }));
  assert.equal(taskAcceptance({ ...card, state: "ask" }), undefined);
});

test("an old run outside the loaded history can close from idle details but not during loading or a new run", () => {
  const d = desktop();
  const card = { ...task, state: "active", versions: [], runs: [{ id: "before", at: 9 }] };
  d.set([card, { ...task, id: "other", runId: undefined, runs: [] }]);
  d.turn("completed");
  assert.equal(d.model.phase(card), "active");
  const key = d.model.confirmation(card);
  assert(key);
  assert.equal(taskAcceptance(card, { pending: true }), undefined);
  d.chat.pending = true;
  assert.equal(d.model.confirmation(card), undefined);
  d.chat.pending = false;
  d.turn("running");
  assert.throws(() => d.model.change(d.ctx, card, "accept", key), /latest/);
  d.turn("completed");
  const done = d.model.change(d.ctx, card, "accept", d.model.confirmation(card));
  assert.deepEqual(done.versions, []);
  assert.deepEqual(done.runs, card.runs);
});

test("stale confirmation cannot close an edited answer, newly running turn or superseded delivery", () => {
  const d = desktop();
  d.turn("completed", [plan]);
  const key = d.model.confirmation(task);
  d.turn("completed", [plan], { messages: [user, previous, { ...answer, text: "Replacement" }] });
  assert.throws(() => d.model.change(d.ctx, task, "accept", key), /latest/);
  d.turn("running");
  assert.throws(() => d.model.change(d.ctx, task, "accept", key), /latest/);
  d.turn("completed", [plan], { messages: [previous] });
  assert.throws(() => d.model.change(d.ctx, task, "accept", key), /latest/);
  assert.deepEqual(d.cards(), [task]);
});

test("only the task's own outstanding workers block acceptance and closed tasks are terminal", () => {
  const worker = (status, patch) => ({ scope: "run", rows: [{ status, ...patch }] });
  assert.equal(taskPhase(task, worker("approval")), "ask");
  assert.equal(taskPhase(task, worker("running")), "active");
  assert.equal(taskPhase(task, worker("failed", { resolved: true })), "replied");
  assert.equal(taskPhase(task, worker("failed")), "replied");
  assert.equal(taskPhase(task, worker("running", { missing: true })), "replied");
  assert.equal(taskPhase(task, { ...worker("approval"), scope: "chat" }), "replied");
  assert.equal(taskPhase({ ...task, manualLink: true }), "ask");
  assert.equal(taskPhase({ ...task, state: "done" }, worker("running")), "done");
});

test("sealed cards reject mutations in the same replay and later batches while old undo history remains readable", () => {
  const closed = { ...task, state: "done", updatedAt: 15, closedAt: 15, versions: [{ ...task.versions[0], acceptedAt: 15 }] };
  const create = taskEvent("one", null, task);
  const accept = taskEvent("done", task, closed);
  const late = { ...task, updatedAt: 17, versions: closed.versions };
  const concurrent = taskEvent("race", task, { ...task, state: "active", updatedAt: 14 }, "agent");
  const raced = replayTasks([create, concurrent, accept]);
  assert.deepEqual(raced.items, [closed]);
  assert.deepEqual(raced.conflicts, ["race"]);
  const edits = [taskEvent("agent", closed, late, "agent"), taskEvent("user", closed, late),
    taskEvent("remove", closed, null)];
  for (const result of [replayTasks([create, accept, ...edits]), replayTasks(edits, [closed])]) {
    assert.deepEqual(result.items, [closed]);
    assert.deepEqual(result.conflicts, ["agent", "user", "remove"]);
  }
  const { closedAt, ...old } = closed;
  assert.deepEqual(replayTasks([create, taskEvent("legacy", task, old), taskEvent("back", old, late)]).items, [late]);
  assert.deepEqual(replayTasks(edits, [old]).items, [old]);
  assert(!validTask({ ...closed, state: "active" }));
});
