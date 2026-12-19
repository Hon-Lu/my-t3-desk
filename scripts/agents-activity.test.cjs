"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createTaskActivity, familyRows, taskFamily, timelineRows, associations, roundDetails } = require("../src/agents/activity.cjs");
const rules = require("../src/agents/journal.cjs");

function forTask(rows, runId, shared = false) {
  const task = { threadId: "chat", versions: [], runId, updatedAt: 1 };
  const keys = shared ? [JSON.stringify([task.threadId, runId])] : [];
  return taskFamily(task, rules.taskRuns(task), rows, null, new Set(keys), () => false);
}
const { subagentImports } = require("./agents.cjs");

const root = { key: "parent", depth: 0, status: "completed",
  subagent: { id: "node1", title: "Build", runId: "a", driver: "codex", result: "Done" } };
const nested = { key: "child", depth: 1, status: "running", childShell: { id: "kid", title: "Test",
  latestVisibleMessage: { role: "assistant", text: "Checks" } } };
const other = { key: "peer", depth: 0, status: "idle",
  subagent: { id: "node2", title: "Review", runId: "b", origin: "provider_native", parked: true } };

test("filter by the parent's run, keep descendants and label ambiguous data as chat activity", () => {
  const rows = familyRows({ rows: [root, nested, other] }, () => "user_input");
  const a = forTask(rows, "a");
  assert.equal(a.scope, "run");
  assert.deepEqual(a.rows.map(r => [r.depth, r.title, r.status, r.text]),
    [[0, "Build", "completed", "Done"], [1, "Test", "user_input", "Checks"]]);
  assert.equal(rows[2].readOnly, true);
  assert.equal(rows[2].status, "waiting");
  assert.deepEqual(forTask(rows, "b").rows.map(r => r.key), [rows[2].key]);
  assert.deepEqual(forTask(rows, "another").rows, []);
  assert.deepEqual(forTask(rows), { rows, scope: "chat" });
  assert.equal(forTask(rows, "a", true).signals, undefined);
  const unknown = familyRows({ rows: [{ ...root, subagent: null }] }, () => null);
  assert.equal(forTask(unknown, "a").scope, "chat");
});

test("only new assignments, attention, failure and completion affect a run's signal", () => {
  const rows = familyRows({ rows: [root, nested] }, () => null);
  const key = (status, text = "Check") => forTask([rows[0], { ...rows[1], text, status }], "a").signals;
  const active = key("running");
  assert.deepEqual(key("running", "at 30%"), active);
  assert.deepEqual(key("waiting"), active);
  for (const status of ["failed", "user_input", "approval", "completed"])
    assert.notDeepEqual(key(status), active);
  assert.notDeepEqual(forTask(rows.slice(0, 1), "a").signals, active);
  assert(!JSON.stringify(forTask(rows, "a").signals).includes("Checks"));
});

test("workflow members keep their shell requests and descendants one level below them", () => {
  const group = { workflow: { workflowName: "Check" }, phases: [{ members: [
    { id: "m", title: "First", childThreadId: "test", status: "running" },
  ] }], unphasedMembers: [] };
  const rows = familyRows({
    rows: [{ ...root, workflowGroup: group }],
    workflowMemberDescendants: new Map([["test", [nested]]]),
  }, child => child.id === "test" ? "approval" : null, [{ id: "test" }]);
  assert.deepEqual(rows.map(r => [r.depth, r.title, r.status, r.childId]), [
    [0, "Check", "completed", undefined], [1, "First", "approval", "test"], [2, "Test", "running", "kid"],
  ]);
});

test("missing pages keep delivery positions without inventing task links or reintroducing excluded runs", () => {
  const task = { threadId: "chat", state: "check", versions: [1, 2, 3, 4, 5].map(at => ({ at, id: "v" + at })),
    runs: [{ id: "cancel", at: 1.5, version: 2 }, { id: "b", at: 2, version: 2 },
      { id: "shared", at: 3, version: 3 }, { id: "undo", at: 4, version: 4 }, { id: "e", at: 5, version: 5 }] };
  const unknown = [{ key: "unknown", status: "idle", depth: 0 }];
  const read = complete => taskFamily(task, associations(task, rules, (_, v) =>
    complete && v.id === "v1" ? { runId: "a" } : null), unknown, { runs: [
    { id: "undo", status: "rolled_back" }, { id: "e", status: "completed" },
    ...complete ? [{ id: "a", status: "completed" }, { id: "cancel", status: "interrupted" },
      { id: "b", status: "completed" }] : [],
  ] }, new Set([JSON.stringify(["chat", "shared"])]), () => false);
  const partial = read(false), full = read(true);
  for (const view of [partial, full]) {
    assert.deepEqual(view.rounds.map(r => [r.number, r.version]), [[1, 1], [2, 2], [2, 2], [5, 5]]);
    assert.deepEqual(view.rows, []);
    assert.deepEqual(view.others[0].rows, unknown);
    assert.deepEqual(view.signals, []);
    assert.equal(view.main, undefined);
  }
  assert.equal(partial.rounds[0].id, undefined);
  assert.equal(partial.rounds[0].deliveryOnly, true);
  assert.equal(full.rounds[0].id, "a");
  assert.equal(full.rounds[1].status, "interrupted");
  assert.equal(task.runs.length, 5);
});

test("a solo main run uses the current task's verified turn and never creates an assignment or delivery", () => {
  const card = { id: "a", threadId: "chat", state: "active", runId: "eleven", updatedAt: 12,
    runs: [{ id: "eleven", at: 12 }], versions: [{ id: "v1", at: 3 }, { id: "v2", at: 8 }] };
  const runs = associations(card, rules, (_, v) => ({ runId: v.id === "v1" ? "one" : "seven" }));
  const turn = { threadId: "chat", id: "eleven", status: "running", startedAt: { epochMilliseconds: 11 } };
  const worker = { ...root, subagent: { ...root.subagent, runId: "one", childThreadId: "review" } };
  const rows = familyRows({ rows: [worker] }, () => null);
  const read = (active, task = card, shared = new Set(), work = rows) => taskFamily(task, runs, work, {
    runs: [{ id: "one", status: "completed" }, { id: "seven", status: "completed" }, active],
  }, shared, () => false);
  const current = read(turn);
  assert.deepEqual(current.main, { id: "eleven", startedAt: 11, status: "running" });
  assert.deepEqual(current.rounds.map(r => [r.number, r.version, r.rows.length]),
    [[1, 1, 1], [2, 2, 0], [3, undefined, 0]]);
  assert.equal(current.rows.length, 1);
  assert.equal(current.byMember.size, 1);
  assert.equal(current.rounds.at(-1).delivery, undefined);
  assert.deepEqual(current.signals, read({ ...turn, status: "completed" }).signals);
  assert.equal(read(turn, card, new Set(), []).main.status, "running");
  for (const status of ["queued", "preparing", "starting", "waiting", "failed", "interrupted", "cancelled"])
    assert.equal(read({ ...turn, status }).main.status, status);
  for (const change of [{ id: "other" }, { threadId: "elsewhere" }, { completedAt: 13 },
    { status: "completed" }, { status: "rolled_back" }, { status: "unknown" }])
    assert.equal(read({ ...turn, ...change }).main, undefined);
  for (const change of [{ state: "done" }, { state: "check" }, { state: "ask" },
    { runId: "unrelated" }, { runId: undefined }])
    assert.equal(read(turn, { ...card, ...change }).main, undefined);
  assert.equal(read(turn, card, new Set([JSON.stringify(["chat", "eleven"])])).main, undefined);
  assert.equal(read({ ...turn, id: "seven" }, { ...card, runId: "seven" }).main, undefined);
  assert.equal(card.versions.length, 2);
});

test("only an unambiguous completed task turn can suggest its own final reply", () => {
  const ctx = { environmentId: "local", agent: { id: "desk" }, thread: { id: "chat" }, threads: [{ id: "chat" }] };
  const task = { id: "one", state: "active", threadId: "chat", runId: "b", updatedAt: 3,
    runs: [{ id: "a", version: 1, at: 1 }, { id: "b", at: 3 }], versions: [{ id: "prior", at: 2 }] };
  const run = { id: "b", threadId: "chat", status: "completed", rootNodeId: "root", providerThreadId: "provider" };
  const node = { id: "answer", parentNodeId: "root", threadId: "chat", runId: "b" };
  const msg = { id: "final", text: "Answer", role: "assistant", nodeId: node.id, runId: "b", threadId: "chat", createdAt: 4 };
  const item = { type: "assistant_message", status: "completed", providerThreadId: run.providerThreadId,
    runId: "b", threadId: "chat", nodeId: node.id, messageId: msg.id, phase: "final_answer" };
  const projection = { runs: [{ id: "a", status: "completed" }, run], nodes: [node],
    turnItems: [{ ...item, phase: "commentary", messageId: "step" }, item, { ...item, delivery: "async" }],
    messages: [msg, { ...msg, id: "newer", runId: "c", createdAt: 5 }] };
  const state = { result: { _tag: "Success" }, projection, quiet: { projection }, hidden: new Set(), children: [] };
  const native = {
    registry: { get: key => state[key], subscribe: () => () => {} },
    families: { mount: () => () => {}, familyAtom: () => "result" },
    shells: { descendantSubagentsAtom: () => "children", hiddenThreadKeysAtom: "hidden" },
    detail: { subagentsSourceAtom: () => "projection", errorAtom: () => "error", quietThreadAtom: () => "quiet" },
    overview: () => ({ rows: [] }),
  };
  const activity = createTaskActivity(native, () => {});
  const read = (fields = {}, other = []) => {
    const card = { ...task, ...fields };
    activity.sync(ctx, [card, ...other]);
    return activity.candidate(ctx, card);
  };
  assert.deepEqual(read(), { number: 2, reply: msg });
  assert.equal(activity.candidate({ ...ctx, thread: { id: "elsewhere" } }, task), undefined);
  for (const action of ["deliver", "review"]) {
    const marked = { type: "dynamic_tool", status: "completed", runId: "b", input: { state: action, id: task.id } };
    for (const toolName of ["my_t3_agents.task_update", "mcp__my_t3_agents__task_update"]) {
      state.quiet = { projection: { ...projection, turnItems: [item, { ...marked, toolName }] } };
      assert.equal(read(), undefined);
    }
  }
  state.quiet = { projection: { ...projection, turnItems: [item, { ...item, phase: "commentary", messageId: "progress" },
    { ...item, delivery: "async", messageId: "notice" }, { ...item, parentItemId: "tool", messageId: "child" }] } };
  assert.deepEqual([...activity.excludedReplies(ctx)], ["progress", "notice", "child"]);
  state.quiet = { projection };
  for (const patch of [{ state: "done" }, { state: "ask" }, { state: "check" }, { manualLink: true },
    { runId: "a" }, { runs: [{ id: "b", legacy: true }] }, { runs: [{ id: "b", version: 2 }] }])
    assert.equal(read({ ...patch, updatedAt: task.updatedAt + 1 }), undefined);
  assert.equal(read({}, [{ ...task, id: "another" }]), undefined);
  state.result = { _tag: "Success", waiting: true };
  assert.equal(read(), undefined);
  state.result = { _tag: "Success" };
  for (const status of ["failed", "cancelled", "interrupted", "running", "rolled_back", "queued"]) {
    state.projection = { ...projection, runs: [{ ...run, status }] };
    assert.equal(read(), undefined);
  }
  state.projection = projection;
  for (const patch of [{ turnItems: [] }, { turnItems: [item, item] }, { nodes: [{ ...node, parentNodeId: "child" }] },
    { runs: [{ ...run, status: "running" }] }, { messages: [{ ...msg, streaming: true }] },
    { messages: [{ ...msg, notification: {} }] }, { messages: [{ ...msg, delegatedCompletion: {} }] },
    ...[{ phase: "commentary" }, { streaming: true }, { providerThreadId: "other" }, { runId: "other" },
      { delivery: "async" }, { parentItemId: "tool" }].map(change => ({ turnItems: [{ ...item, ...change }] }))]) {
    state.quiet = { projection: { ...projection, ...patch } };
    assert.equal(read(), undefined);
  }
  assert.equal(task.versions.length, 1);
});

test("paged rounds recover the original prompt and elapsed time without inventing a live run", () => {
  const id = "main", threadId = "here";
  const turn = { id, version: 4, at: 3400 };
  const local = item => ({ visibility: "local", sourceThreadId: threadId,
    item: { threadId, runId: id, status: "completed", providerThreadId: "p", ...item } });
  const start = { type: "user_message", messageId: "ask", inputIntent: "turn_start", startedAt: 1000,
    createdBy: "user", creationSource: "web", text: "Original request" };
  const end = { type: "assistant_message", phase: "final_answer", messageId: "answer", completedAt: 91000 };
  const projection = { runs: [], visibleTurnItems: [local(start), local({ ...start, inputIntent: "steer",
    messageId: "later", text: "Steer" }), local(end)] };
  const info = () => roundDetails(projection, threadId, [turn]).get(id);
  assert.equal(info().request, "Original request");
  assert.equal(info().start, 1000);
  assert.equal(info().end, 91000);
  assert.equal(info().reply, undefined);
  assert.equal(info().status, undefined);
  for (const change of [{ streaming: true }, { runId: "other" }, { parentItemId: "nested" },
      { providerThreadId: "child" }, { delivery: "async" }, { phase: "commentary" }]) {
    projection.visibleTurnItems[2] = local({ ...end, ...change });
    assert(!info()?.end);
  }
  for (const row of [{ ...local(start), visibility: "inherited" }, { ...local(start), sourceThreadId: "elsewhere" },
      ...[{ threadId: "foreign" }, { runId: "other" }, { createdBy: "system" }, { parentItemId: "child" },
        { textOmitted: true }, { inputIntent: "steer" }].map(p => local({ ...start, ...p }))]) {
    projection.visibleTurnItems = [row, local(end)];
    assert(!info()?.request);
  }
  projection.visibleTurnItems = [local(start), local(end)];
  for (const record of [{ status: "rolled_back" }, { delegatedTaskId: "child" }, { threadId: "elsewhere" }]) {
    projection.runs = [{ id, threadId, ...record }];
    assert.equal(info(), undefined);
  }
  assert.deepEqual(turn, { id, version: 4, at: 3400 });
});

test("a delivered run can use stored times and a matching local message while live records take precedence", () => {
  const run = { id: "retry", version: 3, history: { start: 1200, end: 9000, status: "interrupted", userMessageId: "u" } };
  const request = { threadId: "here", runId: run.id, id: "u", role: "user", createdBy: "user", creationSource: "web", text: "Try again" };
  const source = { messages: [request], runs: [] };
  const get = () => roundDetails(source, "here", [run]).get(run.id);
  assert.equal(get().status, "interrupted");
  assert.equal(get().start, 1200);
  assert.equal(get().end, 9000);
  assert.equal(get().request, request.text);
  source.messages = [{ ...request, runId: "different" }];
  assert(!get().request);
  source.runs = [{ id: run.id, threadId: "here", status: "completed", startedAt: 1000, completedAt: 8000 }];
  assert.equal(get().end, 8000);
  assert.notEqual(get().status, "interrupted");
  source.runs[0].status = "rolled_back";
  assert.equal(get(), undefined);
});

test("round details use only the selected main turn, its human request, plan step and verified final output", () => {
  const common = { threadId: "here", runId: "main" };
  const run = { id: "main", threadId: "here", status: "completed", rootNodeId: "root", userMessageId: "u",
    providerThreadId: "p", startedAt: { epochMilliseconds: 200 }, completedAt: 3600 };
  const user = { ...common, id: "u", createdBy: "user", creationSource: "web", role: "user", text: "Request" };
  const reply = { ...common, nodeId: "n", id: "result", createdAt: 3600, role: "assistant", text: "Reply" };
  const item = { ...common, providerThreadId: "p", nodeId: "n", status: "completed" };
  const plan = { ...item, type: "todo_list", steps: [{ status: "completed", text: "Edited" },
    { status: "running", text: "Checking" }, { status: "pending", text: "Next" }] };
  const source = {
    runs: [run, { ...run, id: "other" }, { ...run, id: "child", delegatedTaskId: "w" },
      { ...run, id: "gone", status: "rolled_back" }, { ...run, id: "foreign", threadId: "there" }],
    messages: [{ ...user, threadId: "elsewhere" }, user, reply],
    nodes: [{ ...common, id: "n", parentNodeId: "root" }, { ...common, id: "nested", parentNodeId: "n" }],
    turnItems: [plan, { ...plan, steps: [], parentItemId: "child" }, { ...plan, steps: [], nodeId: "nested" },
      { ...plan, steps: [], threadId: "there" }, { ...plan, steps: [], providerThreadId: "diff" },
      { ...item, type: "assistant_message", phase: "final_answer", messageId: reply.id }],
  };
  const get = () => roundDetails(source, "here", source.runs.filter(r => r.id !== "other"));
  assert.deepEqual([...get()], [["main", { request: "Request", step: "Checking", reply, start: 200, end: 3600 }]]);
  plan.steps[1].status = "completed";
  plan.steps[1].text = "Checked";
  plan.steps[2].status = "completed";
  plan.steps[2].text = "Installed";
  reply.textOmitted = true;
  user.createdBy = "system";
  assert.deepEqual(get().get("main"), { request: undefined, step: "Checked", reply: undefined, start: 200, end: 3600 });
  assert.equal(roundDetails(undefined, "here", [run]).size, 0);
});

test("subscriptions share one family per chat, isolate environments and drop stale links", () => {
  const mounted = [], released = [], handlers = new Set(), opened = [], refreshes = [];
  let updates = 0;
  const state = new Map([
    ["family", { _tag: "Initial", waiting: true }], ["hidden", new Set(["env\0hidden"])],
    ["children", []], ["projection", null], ["error", null],
  ]);
  const native = {
    registry: {
      subscribe(atom, fn) {
        const sub = { atom, fn };
        handlers.add(sub);
        return () => handlers.delete(sub);
      },
      get: atom => state.get(atom),
    },
    families: {
      mount(_, env, thread) { mounted.push([env, thread]); return () => released.push([env, thread]); },
      familyAtom: () => "family", refresh: (_, env, chat) => refreshes.push([env, chat]),
    },
    shells: { descendantSubagentsAtom: () => "children", hiddenThreadKeysAtom: "hidden" },
    detail: { subagentsSourceAtom: () => "projection", errorAtom: () => "error" },
    overview: ({ currentThreadId, projection, shells, isThreadHidden }) => {
      assert.equal(currentThreadId, "chat");
      assert.equal(shells, state.get("children"));
      assert(isThreadHidden("hidden"));
      return { rows: projection?.subagents || [] };
    },
    right: { getState: () => ({ openThread: (ref, child) => opened.push([ref, child]) }) },
    subagentRequest: () => null,
  };
  const data = createTaskActivity(native, () => updates++);
  const ctx = { environmentId: "env", agent: { id: "a" }, thread: { id: "elsewhere" }, threads: [{ id: "chat" }] };
  const task = { threadId: "chat", runId: "a" };
  const sync = () => data.sync(ctx, [task, { ...task, runId: "b" }, { threadId: "foreign" }], new Set(["chat", "foreign"]));
  data.sync(ctx, [task]);
  assert.equal(data.read(task), undefined);
  const stored = { ...task, id: "history", versions: [{ at: 1 }, { at: 2 }],
    runs: [{ id: "a", at: 2, version: 2, nodes: [{ id: "hidden", child: "private", status: "running" }] }] };
  const snapshot = data.read(stored, { history: true });
  assert.deepEqual(snapshot.rounds.map(r => [r.number, r.version]), [[1, 1], [2, 2]]);
  assert.equal(snapshot.rounds[1].unavailable, true);
  assert(!JSON.stringify(snapshot).includes("private"));
  assert(!snapshot.main && !snapshot.signals && !snapshot.rows.length);
  assert.equal(data.read(stored), undefined);
  assert.equal(mounted.length, 0);
  sync();
  assert.equal(data.read(task).pending, true);
  assert.equal(data.read(task).signals, undefined);
  state.set("family", { _tag: "Failure" });
  sync();
  assert.equal(data.read(task).failed, true);
  data.retry(task);
  assert.deepEqual(refreshes, [["env", "chat"]]);
  state.set("family", { _tag: "Success" });
  state.set("projection", { subagents: [root, nested, other] });
  for (const sub of handlers) if (sub.atom === "projection") sub.fn();
  assert.equal(updates, 2);
  sync();
  assert.equal(data.read(task).rows.length, 2);
  assert.equal(data.read(task).pending, false);
  assert.deepEqual(mounted, [["env", "chat"]]);
  const live = { ...task, id: "active", state: "active", updatedAt: 5, versions: [] };
  const run = { id: "a", status: "running", startedAt: 4 };
  const update = () => data.sync(ctx, [live], new Set(["chat"]));
  state.set("projection", { runs: [run], subagents: [root, nested, other] });
  update();
  assert.equal(data.read(live).main.status, "running");
  const before = data.version;
  state.set("family", { _tag: "Success", waiting: true });
  update();
  assert.equal(data.read(live).main, undefined);
  state.set("family", { _tag: "Success" });
  state.set("error", new Error("unavailable"));
  update();
  assert.equal(data.read(live).main, undefined);
  state.set("error", null);
  update();
  assert.equal(data.read(live).main.status, "running");
  data.sync(ctx, [live, { ...live, id: "shared" }], new Set(["chat"]));
  assert.equal(data.read(live).main, undefined);
  update();
  assert.equal(data.read(live).main.status, "running");
  state.set("projection", { runs: [{ ...run, status: "completed" }], subagents: [root, nested, other] });
  update();
  assert(data.version > before);
  assert.equal(data.read(live).main, undefined);
  data.open(ctx, task, "unrelated");
  data.open(ctx, task, "kid");
  data.sync(null, []);
  data.open(ctx, task, "kid");
  assert.deepEqual(opened, [[{ environmentId: "env", threadId: "elsewhere" }, "kid"]]);
  assert.deepEqual(released, mounted);
  assert.equal(handlers.size, 0);
});

test("duplicate child nodes survive the native overview without borrowing the new shell or hidden results", () => {
  const first = { id: "one", runId: "first", title: "Layout", childThreadId: "rtl", result: "old", status: "completed" };
  const second = { ...first, id: "two", runId: "next", result: null, status: "running" };
  const projection = { subagents: [first, second], runs: [] };
  const native = {
    overview: ({ projection, isThreadHidden }) => ({ rows: projection.subagents.filter(a =>
      a.childThreadId === null || (a.id === "two" && !isThreadHidden(a.childThreadId))).map(a => ({
      key: "agent:" + a.id, depth: 0, status: a.status, subagent: a,
      childShell: a.childThreadId ? { id: a.childThreadId, title: "New assignment" } : null,
    })) }),
    subagentRequest: () => "approval",
  };
  const read = hidden => timelineRows(native, { projection, shells: [], isThreadHidden: () => hidden });
  assert.deepEqual(read(false).map(r => [r.title, r.status, r.text, r.member]), [
    ["Layout", "completed", "old", "thread:rtl"], ["New assignment", "approval", "", "thread:rtl"],
  ]);
  assert.deepEqual(read(true), []);
  assert.equal(first.childThreadId, "rtl");
});

test("a delivered round survives main-only work, reassignments, nested requests, and stale reports", () => {
  const task = { threadId: "chat", versions: [{ at: 10 }, { at: 30, acceptedAt: 31 }],
    runs: [{ id: "a", at: 1, version: 1 },
      { id: "b", at: 20, version: 2, nodes: [{ id: "two", child: "rtl", status: "completed" }] },
      { id: "c", at: 30, version: 2 }, { id: "d", at: 40 }] };
  const row = (nodeId, runId, member, status, depth = 0) =>
    ({ key: nodeId, nodeId, runId, member, depth, status, title: "Same title" });
  const input = [row("one", "a", "rtl", "completed"), row("ocr", "a", "ocr", "completed"),
    { ...row("two", "b", "rtl", "failed"), updated: 45, text: "new result" },
    row("child", "b", "mix", "approval", 1), row("later", "d", "rtl", "completed"),
    row("later-child", "d", "mix", "failed", 1), row("unknown", null, "other", "failed"),
    row("different", "other", "unrelated", "running")];
  const read = (keys = []) => taskFamily(task, task.runs, input, null, new Set(keys), () => false);
  const family = read();
  assert.equal(family.rows.length, 6);
  assert.equal(family.byMember.size, 3);
  assert.equal(family.byMember.get("rtl").length, 3);
  assert.deepEqual(family.rounds.map(r => [r.rows.length, r.active]), [[2, false], [2, true], [0, false], [2, true]]);
  assert.equal(family.rounds[1].delivery[0].status, "completed");
  assert.equal(family.rounds[1].delivery[0].text, "");
  assert.equal(family.rounds[1].rows[0].resolved, true);
  assert.equal(family.rounds[1].rows[1].parent, "two");
  assert.deepEqual(family.others[0].rows.map(r => r.key), ["unknown"]);
  assert(!family.signals.includes("unknown") && !family.signals.includes("failed:two"));
  const shared = read([JSON.stringify(["chat", "b"])]);
  assert.equal(shared.rows.length, 4);
  assert.equal(shared.others[0].shared, true);
  assert(!shared.signals.includes("approval:child"));
  assert(!JSON.stringify(task).includes("new result"));
});

test("legacy links require exact replies, missing nodes retain only metadata, rollbacks and hidden workers stay excluded", () => {
  const task = { threadId: "chat", runId: "new", state: "active", updatedAt: 3,
    versions: [{ id: "old", at: 1 }, { id: "changed", at: 2 }] };
  const runs = associations(task, rules, (_, v) => v.id === "old" ? { runId: "a" } : null);
  assert.deepEqual(runs.map(r => r.id), ["new", "a"]);
  runs[1].nodes = [{ id: "keep", status: "completed", child: "a" },
    { id: "hide", status: "failed", child: "hidden" }];
  const family = taskFamily(task, runs, [], { runs: [{ id: "new", status: "rolled_back" }] },
    new Set(), id => id === "hidden");
  assert.deepEqual(family.rows.map(r => [r.nodeId, r.title, r.missing]), [["keep", undefined, true]]);
  assert.deepEqual(family.signals, []);
  const names = familyRows({ rows: [root, { ...root, key: "other", subagent: { ...root.subagent, id: "different" } }] }, () => null);
  assert.equal(forTask(names, "a").byMember.size, 0);
  assert.equal(forTask(names, "a").rows.length, 2);
});

test("a shell-only grandchild matches the recorded parent once and cannot move to a later assignment", () => {
  const task = { threadId: "chat", versions: [{ at: 5 }], runs: [
    { id: "a", at: 1, version: 1, nodes: [
      { id: "grand", parent: "parent", child: "kid", status: "completed" },
      { id: "parent", child: "worker", status: "completed" },
    ] },
    { id: "b", at: 10 },
  ] };
  const parent = { ...root, subagent: { ...root.subagent, id: "parent", childThreadId: "worker" } };
  const later = { ...parent, subagent: { ...parent.subagent, id: "follow", runId: "b" } };
  const read = list => taskFamily(task, task.runs, familyRows({ rows: list }, () => null), null, new Set(), () => false);
  assert.deepEqual(read([parent, nested]).rows.map(row => row.nodeId), ["parent", "grand"]);
  const history = read([parent, later, nested]);
  assert.deepEqual(history.rows.map(r => r.nodeId), ["parent", "grand", "follow"]);
  assert.equal(history.rounds[0].delivery[1].status, "completed");
  assert.equal(history.rounds[1].rows.length, 1);
});

test("replay upgrades verified old receipts, but importing an old card alone cannot prove a version", () => {
  const card = { id: "1", threadId: "chat", title: "Example", threadTitle: "", state: "active",
    updatedAt: 1, runId: "r1", versions: [] };
  const two = { ...card, updatedAt: 2, state: "check", runId: "r2",
    versions: [{ id: "m", rev: "rev", at: 2, acceptedAt: null }] };
  const again = { ...two, updatedAt: 3, runId: "r3", state: "active" };
  const events = [rules.taskEvent("a", null, card, "agent"), rules.taskEvent("b", card, two, "agent"),
    rules.taskEvent("c", two, again, "agent")];
  const [current] = rules.replayTasks(events).items;
  assert.deepEqual(current.runs.map(r => [r.id, r.version]), [["r1", 1], ["r2", 1], ["r3", undefined]]);
  assert.equal(events[1].task.runs, undefined);
  const [imported] = rules.replayTasks([rules.taskEvent("old", null, two, "import")]).items;
  assert.equal(associations(imported, rules, () => null)[0].version, undefined);
  assert.equal(associations(imported, rules, () => ({ runId: "r2" }))[0].version, 1);
  assert(!rules.validTask({ ...two, runs: [{ id: "r2", at: 2, version: 2 }] }));
  assert(!rules.validTask({ ...two, runs: [{ id: "r2", at: 2, nodes: [null] }] }));
});

test("import the actual Thread Details selectors across independently minified chunks", () => {
  const file = "ownerWindow-abc.js";
  const chat = 'import{A as f,Q as n}from"./ownerWindow-abc.js";let g=f({currentThreadId:a,projection:b,shells:c,reopenedRemoteTaskIds:d});' +
    'z=r===null?null:n(r),t[4]=z;let m=z,v;v=m===\x60approval\x60?1:m===\x60user_input\x60?2:null';
  assert.match(subagentImports(chat, file), /A as myT3Overview,Q as myT3RequestKind/);
  assert.throws(() => subagentImports(chat + chat, file), /overview/);
  assert.throws(() => subagentImports(chat, "other.js"), /imports/);
});
