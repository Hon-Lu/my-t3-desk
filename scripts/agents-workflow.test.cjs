"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { taskPhase, continuation } = require("../src/agents/workflow.cjs");
const { revision } = require("../src/agents/journal.cjs");

const previous = { threadId: "chat", runId: "before", id: "m1", role: "assistant", text: "First", createdAt: 10 };
const task = { threadId: "chat", threadTitle: "Desk", id: "card", title: "Test", updatedAt: 12, state: "check",
  versions: [{ id: "m1", rev: revision("First"), at: 10, acceptedAt: null }],
  runId: "before", runs: [{ id: "before", at: 9, version: 1 }] };
const scope = { threadId: "chat", runId: "next" };
const user = { ...scope, role: "user", createdBy: "user", creationSource: "web", id: "request", text: "Continue", createdAt: 20 };
const run = { id: "next", threadId: "chat", userMessageId: user.id, status: "completed", rootNodeId: "root",
  providerThreadId: "provider", startedAt: 21, completedAt: 29 };

test("one genuine sent follow-up continues one open task, multiple cards require an explicit target", () => {
  const other = { ...task, id: "second", title: "Other" };
  const identify = (cards, patch) => continuation(cards, run, { ...user, ...patch }, 20);
  assert.equal(identify([task, { ...other, state: "done" }]), task.id);
  assert.equal(identify([task, other]), undefined);
  for (const prefix of ["[Task · v1]", "[任务 · v1]", "[Task]"]) {
    const message = { text: prefix + " “Other” please continue" };
    assert.equal(identify([task, other], message), other.id);
    assert.equal(identify([task], message), undefined);
    assert.equal(identify([task, other, { ...other, id: "duplicate" }], message), undefined);
  }
  assert.equal(continuation([task], run, user, task.updatedAt), undefined);
  for (const patch of [{ id: "else" }, { threadId: "other" }, { runId: "old" }, { role: "assistant" },
    { creationSource: "agent" }, { createdBy: "system" }, { notification: {} }, { delegatedCompletion: {} },
    { workflowScript: {} }, { idleCompaction: true }, { streaming: true }]) assert.equal(identify([task], patch), undefined);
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
