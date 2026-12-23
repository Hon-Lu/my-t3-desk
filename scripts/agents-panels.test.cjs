const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const test = require("node:test");
const { createPanelModel, createPanels, panelCopy } = require("../src/agents/panels.cjs");

function fixture() {
  const ctx = {
    environmentId: "local",
    agent: { id: "review", name: "Review" },
    thread: { id: "chat", title: "Friday checks", provider: "claude" },
  };
  const messages = [];
  const storage = new Map();
  const api = {
    current: () => ctx,
    messages: (id) => id === "chat" ? messages : [],
    store(key, value) {
      if (arguments.length === 2) storage.set(key, structuredClone(value));
      return structuredClone(storage.get(key));
    },
  };
  return { ctx, messages, storage, api, model: createPanelModel(api) };
}

function entry(id, updatedAt, extra) {
  return { id, title: "Test " + id, body: "private body", path: "private/path/" + id, updatedAt, ...extra };
}
const sources = [
  { path: "D:/Home", name: "Home", entries: [entry("guide", 1234), entry("undated", 0)] },
  { path: "D:/App", name: "App", entries: [entry("guide", 2345), entry("changed", 3100, { createdAt: 400 })] },
  { path: "D:/Lib", name: "Lib", entries: [entry("recent", 3456)], error: "Partial" },
  { path: "D:/Offline", name: "Offline", entries: [], error: "Unavailable" },
];

test("combine recent memories across projects, retain partial sources and never invent dates", () => {
  const { model, ctx, storage } = fixture();
  const index = model.memoryIndex(ctx, sources);
  assert.deepEqual(index.groups.map((s) => s.name), ["Review", "Lib", "App", "Offline"]);
  assert.deepEqual(index.list({}).map((r) => r.at), [3456, 2345, 1234]);
  assert.deepEqual(index.list({ modified: true }).map((r) => r.at), [3100]);
  assert.equal(index.list({ group: "D:/Home" })[1].at, 0);
  assert.equal(index.list({ search: "UNdated" }).length, 1);
  assert.equal(index.list({ search: "app", group: "D:/App" }).length, 2);
  assert.equal(index.list({ search: "app", group: "D:/Home" }).length, 0);
  assert.equal(index.list({ group: "D:/Offline" }).length, 0);
  assert.doesNotMatch(JSON.stringify([...storage]), /private|D:|Test guide/);
});

test("first scan baselines history even on upgrade, then detects additions and edits across restarts", () => {
  const { model, ctx, api } = fixture();
  const data = structuredClone(sources);
  const index = model.memoryIndex(ctx, data);
  assert.ok(index.rows.every((r) => !r.unread));
  data[0].entries.push(entry("later", 4000));
  data[1].entries[0].body = "Edited";
  const restarted = createPanelModel(api);
  const updated = restarted.memoryIndex(ctx, data);
  assert.deepEqual(updated.rows.filter((r) => r.unread).map((r) => [r.title, r.modified]),
    [["Test later", false], ["Test guide", true]]);
  updated.markRead(updated.rows[0]);
  assert.equal(createPanelModel(api).memoryIndex(ctx, data).rows.filter((r) => r.unread).length, 1);
  // An incomplete initial directory listing cannot baseline missing history.
  delete data[2].error;
  data[2].entries.push(entry("previously inaccessible", 100));
  assert.ok(restarted.memoryIndex(ctx, data).groups.find((g) => g.name === "Lib").rows.every((r) => !r.unread));
});

test("read receipts stay local to the provider instance, account, agent, source and environment", () => {
  const { model, ctx } = fixture();
  const different = [
    { ...ctx, thread: { ...ctx.thread, instanceId: "other" } },
    { ...ctx, thread: { ...ctx.thread, provider: "codex" } },
    { ...ctx, memoryAccount: "second" },
    { ...ctx, environmentId: "remote" },
    { ...ctx, agent: { ...ctx.agent, id: "other" } },
  ];
  for (const view of [ctx, ...different]) {
    model.memoryIndex(view, sources.slice(0, 2).map((s) => ({ ...s, entries: [] })));
    model.memoryIndex(view, sources);
  }
  const first = model.memoryIndex(ctx, sources);
  first.markRead(first.list({ group: "D:/App" }).find((r) => r.title === "Test guide"));
  const read = (view) => model.memoryIndex(view, sources).rows.filter((r) => r.title === "Test guide" && !r.unread);
  assert.deepEqual(read({ ...ctx, thread: { ...ctx.thread, id: "another-chat" } }).map((r) => r.group.name), ["App"]);
  for (const other of different) assert.equal(read(other).length, 0);
});

test("distinguish later undated additions and changes from an initial folder scan", () => {
  const { ctx, model } = fixture();
  const data = structuredClone(sources);
  delete data[2].error;
  const first = model.memoryIndex(ctx, data);
  data[0].entries.push(entry("new", 0));
  data[0].entries[1].body = "Modified native content";
  const old = first.list({})[0];
  data[2].entries[0].body = "Another revision";
  const next = model.memoryIndex(ctx, data);
  assert.equal(next.list({})[0].title, "Test new");
  assert.equal(next.list({})[0].detected, true);
  assert.equal(next.list({ modified: true })[0].title, "Test undated");
  first.markRead(old);
  const refreshed = model.memoryIndex(ctx, data);
  assert.equal(refreshed.rows.find((r) => r.id === old.id).unread, true);
  assert.equal(refreshed.list({})[0].at, next.list({})[0].at);
});

const first = { id: "r1", role: "assistant", text: "First response", createdAt: 1700000000000 };
const second = { id: "r2", role: "assistant", text: "Second response", createdAt: "2026-01-01T12:03:00Z" };
const input = { title: "Test delivery", state: "active" };

test("bookmark only completed replies and close the whole task permanently", () => {
  const { model, ctx, messages, storage } = fixture();
  messages.push(first, { ...second, streaming: true }, { id: "u", role: "user", text: "Request" });
  assert.equal(model.latest(ctx.thread.id), first);
  assert.throws(() => model.change(ctx, input, "create", messages[1]), /completed reply/);
  assert.throws(() => model.change(ctx, input, "create", messages[2]), /completed reply/);
  const task = model.change(ctx, input, "create", first);
  assert.equal(model.count(), 0);
  assert.throws(() => model.change(ctx, input, "create", first), /already tracked/);
  const done = model.change(ctx, task, "accept", model.confirmation(task));
  assert.equal(model.count(), 0);
  messages.splice(1, 1, second);
  assert.equal(model.count(), 0);
  for (const change of ["link", "undo", "reopen", "review", "active", "remove", "accept"]) {
    assert.throws(() => model.change(ctx, done, change, second), /closed/);
  }
  assert.equal(done.closedAt, done.versions[0].acceptedAt);
  assert.deepEqual(model.tasks(ctx), [done]);
  const next = model.change(ctx, input, "create", second);
  assert.notEqual(next.id, done.id);
  assert.equal(next.versions.length, 1);
  assert.equal(next.versions[0].acceptedAt, null);
  assert.doesNotMatch(JSON.stringify([...storage]), /First response|Second response|Request/);
});

test("acceptance needs explicit confirmation and a new delivery invalidates it", () => {
  const { model, ctx, messages } = fixture();
  const task = model.change(ctx, input, "create", first);
  const key = model.confirmation(task);
  assert.throws(() => model.change(ctx, task, "accept"), /Confirm/);
  const replacement = { ...first, text: "Edited" };
  messages.push(replacement);
  assert.equal(model.reply(task), null);
  const updated = model.change(ctx, task, "link", replacement);
  assert.throws(() => model.change(ctx, updated, "accept", key), /Confirm/);
  assert.equal(model.reply(updated).text, "Edited");
  assert.equal(updated.versions.length, 2);
});

test("read T3 projection timestamps and skip non-chat payloads", () => {
  const { model, ctx, messages } = fixture();
  const reply = { ...first, createdAt: { epochMilliseconds: first.createdAt } };
  messages.push(reply, { ...second, workflowScript: true }, { ...second, notification: {} });
  assert.equal(model.latest(ctx.thread.id), reply);
  const task = model.change(ctx, input, "create", reply);
  assert.equal(task.versions[0].at, first.createdAt);
});

test("tasks stay with the originating agent and thread even after a main chat change", () => {
  const { model, ctx } = fixture();
  const task = model.change(ctx, input, "create", second);
  assert.throws(() => model.change(ctx, task, "link", first), /newer reply/);
  ctx.thread.id = "other";
  assert.equal(model.tasks(ctx)[0].threadId, "chat");
  assert.throws(() => model.change(ctx, task, "link", first), /original chat/);
  ctx.environmentId = "remote";
  assert.equal(model.count(), 0);
  assert.throws(() => model.change(ctx, task, "remove"), /has changed/);
  ctx.environmentId = "local";
  ctx.agent.id = "another-agent";
  assert.equal(model.count(), 0);
  ctx.agent.id = "review";
  assert.equal(model.count(), 0);
  model.change(ctx, task, "remove");
  assert.equal(model.tasks(ctx).length, 0);
});

test("support lightweight manual tracking and explicit decision follow-up", () => {
  const { model, ctx, messages } = fixture();
  messages.push(first, second);
  const task = model.change(ctx, { ...input, state: "active" }, "create");
  assert.equal(model.count(), 0);
  assert.equal(task.versions.length, 0);
  const revised = model.change(ctx, task, "link", first);
  assert.equal(model.phase(revised), "replied");
  const ask = model.change(ctx, { title: "Who decides?", state: "ask" }, "create", second);
  assert.equal(model.count(), 1);
  const active = model.change(ctx, ask, "active");
  assert.equal(model.count(), 0);
  assert.equal(model.phase(active), "replied");
  assert.equal(model.change(ctx, active, "accept", model.confirmation(active)).state, "done");
  ctx.thread = null;
  assert.throws(() => model.change(ctx, input, "create"), /Open an agent chat/);
  assert.equal(model.latest(null), null);
});

test("panel labels and dates follow the UI language, including observed timestamps", () => {
  const en = panelCopy("en"), zh = panelCopy("zh");
  const at = Date.now() - 125000;
  assert.equal(zh.labels.memory, "记忆");
  assert.equal(zh.labels.tasks, "任务");
  assert.equal(zh.labels.instructions, "AGENTS.md");
  assert.deepEqual(Object.values(en.status), ["Needs you", "Replied", "Working", "Accepted"]);
  assert.deepEqual(Object.values(zh.status), ["需要你处理", "已回复", "工作中", "已验收"]);
  assert.equal(zh.relative(0, true), "");
  assert.equal(zh.relative(at), "2 分钟前");
  assert.equal(zh.relative(at, true), "2 分钟前发现");
  assert.equal(en.relative(at, true), "Detected 2m ago");
  assert.match(zh.relative(Date.UTC(2000, 0, 15)), /2000年1月\d+日/);
});

test("task states, source titles and memory receipts survive a language switch", () => {
  const { api, ctx, model, messages } = fixture();
  let locale = "zh";
  api.locale = () => locale;
  messages.push(first);
  const handoff = model.change(ctx, { title: "Accepted", state: "check" }, "create", first);
  assert.equal(handoff.state, "active");
  assert.equal(model.phase(handoff), "replied");
  assert.equal(handoff.threadTitle, "Friday checks");
  assert.equal(handoff.title, "Accepted");
  assert.throws(() => model.change(ctx, input, "create", first), /已在跟踪/);
  const index = model.memoryIndex(ctx, sources);
  index.markRead(index.rows[0]);
  locale = "en";
  assert.throws(() => model.change(ctx, input, "create", first), /already tracked/);
  assert.equal(model.memoryIndex(ctx, sources).rows[0].unread, false);
  const done = model.change(ctx, handoff, "accept", model.confirmation(handoff));
  assert.equal(done.state, "done");
  assert.equal(done.title, "Accepted");
  assert.equal(model.reply(done).text, first.text);
});

// Model a detachable native surface without adding a browser dependency.
function dock(t, taskActivity, taskTrial) {
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.children = [];
      this.scrollTop = 0;
      this.style = { setProperty(name, value) { this[name] = value; } };
    }
    append(...items) {
      for (const item of items) if (item instanceof Element) item.parentNode = this;
      this.children.push(...items);
    }
    replaceChildren(...items) { this.children = []; this.append(...items); }
    remove() { this.parentNode.children = this.parentNode.children.filter((n) => n !== this); }
    setAttribute(key, value) { this[key] = value; }
    getAttribute(key) { return this[key] ?? null; }
    get nextElementSibling() {
      const items = this.parentNode.children;
      return items[items.indexOf(this) + 1];
    }
    scrollIntoView(options) { this.scrolled = options; }
    removeAttribute(key) { delete this[key]; }
    contains(el) { return this === el || this.children.some((child) => child.contains?.(el)); }
    get textContent() { return this.children.map((n) => n.textContent ?? n).join(""); }
    set textContent(value) { this.replaceChildren(value); }
    find(key) {
      if (this.tag === key || this.title === key || this.className?.split(" ").includes(key)) return this;
      for (const n of this.children) {
        const match = n.find?.(key);
        if (match) return match;
      }
    }
    querySelectorAll(selector) {
      const children = this.children.filter(child => child instanceof Element);
      return children.flatMap(child => [
        ...(selector === "[data-mta-branch]" && child["data-mta-branch"] ? [child] : []),
        ...(selector.startsWith(".") && child.classList.contains(selector.slice(1)) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    }
    getBoundingClientRect() {
      if (this.hidden) return { top: 0, bottom: 0 };
      const index = host.querySelectorAll("[data-mta-branch]").indexOf(this);
      const top = index < 0 ? 0 : (index + 1) * 32 - host.find("mta-p-content").scrollTop;
      return { top, bottom: top + (index < 0 ? 360 : 32) };
    }
    get classList() {
      return { contains: value => this.className?.split(" ").includes(value),
        add: value => { this.className += " " + value; },
        remove: value => { this.className = this.className.split(" ").filter(c => c !== value).join(" "); } };
    }
    focus() { doc.activeElement = this; }
    select() {}
    click() { this.dispatchEvent(new Event("click")); }
  }
  const host = new Element("host");
  const doc = Object.assign(new EventTarget(), {
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag),
  });
  globalThis.document = doc;
  globalThis.window = new EventTarget();
  const f = fixture(), actions = [];
  f.ctx.agent.path = "D:/Home";
  Object.assign(f.api, {
    taskActivity, taskTrial, memories: async () => sources, read: async () => "# Instructions",
    changed() {}, toast: (message) => actions.push(message), close: (reason) => actions.push(reason),
    popup: async (_, trigger, agent, items) => items.find((i) => i.id === "ask").run(),
  });
  const panels = createPanels(f.api);
  t.after(() => {
    panels.destroy();
    delete globalThis.document;
    delete globalThis.window;
  });
  const show = (kind) => panels.render(host, kind);
  return { ...f, panels, show, host, actions };
}

function historyDock(t, activity) {
  const f = dock(t, activity), { ctx, api, messages, model, host, show } = f;
  ctx.threads = [ctx.thread];
  messages.push(first, second);
  const task = model.change(ctx, model.change(ctx, input, "create", first), "link", second);
  messages.length = 0; // Native snapshots keep only the recent window.
  const rows = [], requests = [], listeners = new Set();
  const atoms = {
    full: { projection: { visibleTurnItems: rows } }, history: { hasMoreHistory: true },
    status: "ready", error: null,
  };
  const native = {
    detail: { threadAtom: () => "full", quietThreadAtom: () => "quiet", historyAtom: () => "history",
      statusAtom: () => "status", errorAtom: () => "error" },
    registry: {
      get: key => atoms[key],
      subscribe(key, fn) {
        const listener = () => fn(atoms[key]);
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    threadCommands: { loadEarlierHistory: "earlier" },
  };
  const row = message => ({ sourceThreadId: "chat", visibility: "local", item: {
    type: "assistant_message", threadId: "chat", messageId: message.id, status: "completed", text: message.text,
  } });
  api.run = async (op, args, env) => {
    requests.push([op, args, env]);
    rows.push(row(args.throughEntryId === second.id ? second : first));
    return { _tag: "loaded" };
  };
  api.taskReplies = require("../src/agents/replies.cjs").createTaskReplies(native, api);
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); show("tasks"); };
  const open = () => { show("tasks"); host.find(input.title).click(); };
  const publish = () => listeners.forEach(fn => fn());
  return { ...f, task, rows, requests, listeners, atoms, row, settle, open, publish };
}

function pagedHistory(t, count = 19) {
  const { taskFamily } = require("../src/agents/activity.cjs");
  const { revision, taskKey } = require("../src/agents/journal.cjs");
  const f = historyDock(t, { sync() {}, version: 1, read: task =>
    taskFamily(task, task.runs, [], { runs: [] }, new Set(), () => false) });
  const { ctx, api, task, rows, row, requests } = f;
  const replies = Array.from({ length: count }, (_, i) => ({
    ...first, id: "m" + (i + 1), runId: "run" + (i + 1), text: "Result " + (i + 1) + "\n\nFull answer",
  }));
  task.versions = replies.map((m, i) => ({ id: m.id, rev: revision(m.text), at: i + 1, acceptedAt: null }));
  task.runs = replies.map((m, i) => ({ id: m.runId, version: i + 1, at: i + 1 }));
  task.runId = task.runs.at(-1).id;
  api.store(taskKey(ctx.agent.id, ctx.environmentId), [task]);
  api.run = async (_, args) => {
    requests.push(args.throughEntryId);
    const reply = replies.find(r => r.id === args.throughEntryId);
    assert.equal(args.runId, reply.runId);
    rows.push(row(reply));
    return { _tag: "loaded" };
  };
  return { ...f, replies };
}

test("expanding a paged round fetches just its missing prompts without linking them as replies", async t => {
  const { taskFamily, roundDetails } = require("../src/agents/activity.cjs");
  const projection = { runs: [], visibleTurnItems: [] };
  const activity = { sync() {}, version: 1, read: task => taskFamily(task, task.runs, [], projection, new Set(), () => false),
    details: (_, rounds) => roundDetails(projection, "chat", rounds) };
  const { task, api, ctx, host, messages, requests, open, settle, atoms, model } = historyDock(t, activity);
  atoms.full.projection = projection;
  messages.push(first, second);
  const record = (id, version) => ({ id, version, at: 1000,
    history: { start: 1000, end: 121000, status: "completed", userMessageId: "ask-" + id } });
  task.runs = [record("early", 1), record("last", 1), record("newest", 2)];
  api.store(JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]), [task]);
  api.run = async (_, { throughEntryId, runId }) => {
    requests.push([throughEntryId, runId]);
    projection.visibleTurnItems.push({ visibility: "local", sourceThreadId: "chat", item: {
      type: "user_message", threadId: "chat", status: "completed", inputIntent: "turn_start", createdBy: "user",
      creationSource: "web", messageId: throughEntryId, runId, text: "Request " + runId } });
    return { _tag: "loaded" };
  };
  open();
  await settle();
  assert.deepEqual(requests, []);
  assert.match(host.find("Round 1").textContent, /2m/);
  host.find("Round 1").click();
  await settle();
  assert.deepEqual(requests, [["ask-last", "last"], ["ask-early", "early"]]);
  assert.match(host.textContent, /YouRequest last.*Earlier runs.*Request early.*Completed/);
  assert.doesNotMatch(host.textContent, /Unavailable/);
  host.find("Round 1").click();
  host.find("Round 1").click();
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(model.reply(task).id, second.id);
  assert.deepEqual(model.tasks(ctx), [task]);
});

test("work history fills the visible gap once and shares excerpts with previous versions", async t => {
  const { open, settle, messages, host, replies, requests, listeners } = pagedHistory(t);
  messages.push(...replies.slice(0, 11), ...replies.slice(17));
  open();
  await settle();
  assert.deepEqual(requests, ["m17"]);
  assert.match(host.find("Round 17").textContent, /Result 17/);
  host.find("Show earlier rounds").click();
  await settle();
  assert.deepEqual(requests, ["m17", "m16", "m15", "m14", "m13", "m12"]);
  host.find("Previous versions").click();
  await settle();
  for (let i = 12; i <= 17; i++) {
    assert(host.find("Round " + i).textContent.includes("Result " + i));
    assert(host.find("Read reply v" + i).textContent.includes("Result " + i));
  }
  assert(!host.find("mta-p-history").find("mta-p-markdown"));
  host.find("Jump to reply v14").click();
  await settle();
  assert.match(host.find("mta-p-history").textContent, /Full answer/);
  assert.equal(requests.length, 6);
  host.find("Back to list").click();
  assert.equal(listeners.size, 0);
});

test("either section can load ten visible entries without paging the older link or hidden rows", async t => {
  const { open, settle, host, requests, replies, row, rows, api } = pagedHistory(t, 100);
  const load = api.run;
  api.run = async (...args) => {
    const result = await load(...args);
    if (args[1].throughEntryId === "m100") rows.push(row(replies[98]));
    return result;
  };
  open();
  await settle();
  assert.deepEqual(requests, ["m100", "m98"]);
  host.find("Work history · 100 rounds").click();
  host.find("Previous versions").click();
  await settle();
  assert.deepEqual(requests, ["m100", "m98", "m97", "m96", "m95", "m94", "m93", "m92", "m91"]);
  assert.match(host.find("Read reply v91").textContent, /Result 91/);
  host.find("Work history · 100 rounds").click();
  host.find("Show earlier rounds").click();
  await settle();
  assert.match(host.find("Round 91").textContent, /Result 91/);
  assert.equal(requests.length, 9);
});

test("a jump takes priority and collapsing both sections drops queued previews", async t => {
  const { open, settle, host, requests, api, rows, row, replies } = pagedHistory(t);
  const load = api.run;
  let finish;
  api.run = async (op, args) => {
    const id = args.throughEntryId;
    if (id !== "m16" && id !== "m11") return load(op, args);
    requests.push(id);
    return new Promise(resolve => {
      finish = () => {
        rows.push(row(replies.find(r => r.id === id)));
        resolve({ _tag: "loaded" });
      };
    });
  };
  open();
  await settle();
  host.find("Show earlier rounds").click();
  await settle();
  host.find("Jump to reply v11").click();
  await settle();
  assert.deepEqual(requests, ["m19", "m18", "m17", "m16"]);
  finish();
  await settle();
  assert.deepEqual(requests.slice(4), ["m11"]);
  host.find("Show fewer rounds").click();
  host.find("Previous versions").click();
  finish();
  await settle();
  assert.equal(requests.length, 5);
  assert(!host.find("Round 16") && !host.find("Read reply v11"));
});

test("one failed excerpt does not block others and retry targets only that reply", async t => {
  const { open, settle, host, requests, api, publish } = pagedHistory(t);
  const load = api.run;
  api.run = async (...args) => {
    if (args[1].throughEntryId === "m18" && !requests.includes("m18")) {
      requests.push("m18");
      throw Error("Transient failure");
    }
    return load(...args);
  };
  open();
  await settle();
  publish();
  await settle();
  assert.deepEqual(requests, ["m19", "m18", "m17"]);
  assert.match(host.find("Round 17").textContent, /Result 17/);
  host.find("Round 18").click();
  host.find("Retry loading reply").click();
  await settle();
  assert.deepEqual(requests, ["m19", "m18", "m17", "m18"]);
  assert.match(host.find("Round 18").textContent, /Result 18/);
});

test("opening previous versions fetches missing excerpts before a reply body is expanded", async t => {
  const { host, show, model, messages, requests, listeners, task, settle } = historyDock(t);
  show("tasks");
  await settle();
  assert.equal(requests.length, 0);
  host.find(input.title).click();
  assert.match(host.textContent, /Loading original reply/);
  assert(host.find("Accept task…"));
  await settle();
  assert.deepEqual(requests, [["earlier", { threadId: "chat", throughEntryId: "r2", detach: true }, "local"]]);
  assert(host.find("Accept task…"));
  assert.match(host.textContent, /Second response/);
  assert.doesNotMatch(host.textContent, /First response/);
  host.find("Previous versions").click();
  await settle();
  assert.equal(requests.length, 2);
  assert.match(host.find("Read reply v1").textContent, /First response/);
  assert(!host.find("mta-p-history").find("mta-p-markdown"));
  host.find("Read reply v1").click();
  await settle();
  assert.match(host.textContent, /First response/);
  assert.equal(requests[1][1].throughEntryId, "r1");
  host.find("Previous versions").click();
  host.find("Previous versions").click();
  await settle();
  assert.equal(requests.length, 2);
  assert.deepEqual(messages, []);
  assert.equal(model.latest("chat"), undefined);
  assert.equal(model.reply(task).text, second.text);
  host.find("Back to list").click();
  assert.equal(listeners.size, 0);
});

test("closed rows use verified timeline excerpts without starting a lookup or trusting foreign text", async t => {
  const { messages, requests, rows, row, host, listeners, open, settle } = historyDock(t);
  messages.push(second);
  rows.push(row(first));
  open();
  const previous = () => host.find("Previous versions").click();
  previous();
  await settle();
  assert.match(host.find("Read reply v1").textContent, /First response/);
  assert(!host.find("mta-p-history").find("mta-p-markdown"));
  for (const value of [{ ...row(first), visibility: "inherited" }, row({ ...first, text: "Edited" })]) {
    previous();
    rows[0] = value;
    previous();
    await settle();
    assert.match(host.find("Read reply v1").textContent, /View reply/);
  }
  assert.equal(requests.length, 0);
  previous();
  assert.equal(listeners.size, 0);
});

test("a cold source chat reuses native history without treating edited text as a delivery", async t => {
  const { host, api, model, ctx, task, messages, atoms, publish, open, settle } = historyDock(t);
  ctx.thread = { ...ctx.thread, id: "another" };
  ctx.threads.push(ctx.thread);
  const full = atoms.full;
  atoms.full = null;
  atoms.history = { loading: true, hasMoreHistory: false, gaps: [{}] };
  const calls = [];
  api.run = async (op, args) => {
    calls.push(args);
    messages.push(first, second);
    return { _tag: "loaded" };
  };
  open();
  await settle();
  assert.equal(calls.length, 0);
  atoms.full = full;
  publish();
  await settle();
  assert.equal(calls.length, 0);
  atoms.history.loading = false;
  publish();
  await settle();
  assert.deepEqual(calls, [{ threadId: "chat", throughEntryId: "r2", detach: true }]);
  host.find("Previous versions").click();
  host.find("Read reply v1").click();
  await settle();
  assert.equal(calls.length, 1);
  assert.match(host.textContent, /Second response.*First response/);
  assert(host.find("Accept task…"));
  const key = model.confirmation(task);
  messages[1] = { ...second, text: "Changed" };
  assert.equal(model.reply(task), null);
  const done = model.change(ctx, task, "accept", key);
  assert.equal(done.versions.at(-1).rev, task.versions.at(-1).rev);
});

test("already loaded timeline replies must still be local, completed, current and unchanged", async t => {
  const { host, model, ctx, task, requests, rows, row, atoms, open, settle, publish } = historyDock(t);
  const current = row(second);
  current.item.runId = "work";
  rows.push(current);
  open();
  await settle();
  assert.equal(requests.length, 0);
  assert(host.find("Accept task…"));
  for (const change of [{ type: "user_message" }, { streaming: true }, { status: "failed" },
    { textOmitted: true }, { text: "Edited" }, { threadId: "unrelated" }]) {
    rows[0] = { ...current, item: { ...current.item, ...change } };
    assert.equal(model.reply(task), null);
  }
  for (const change of [{ sourceThreadId: "foreign" }, { visibility: "inherited" }]) {
    rows[0] = { ...current, ...change };
    assert.equal(model.reply(task), null);
  }
  rows[0] = current;
  atoms.full.projection.runs = [{ id: "work", status: "rolled_back" }];
  publish();
  await settle();
  assert.equal(model.reply(task), null);
  assert(host.find("Accept task…"));
  assert.equal(requests.length, 0);
});

test("history errors wait for explicit retry, and late results cannot start a new page after leaving", async t => {
  const { api, atoms, host, listeners, open, settle, publish } = historyDock(t);
  let calls = 0, finish;
  api.run = async () => {
    if (++calls === 1) throw Error("offline");
    return new Promise(resolve => { finish = resolve; });
  };
  open();
  await settle();
  publish();
  await settle();
  assert.equal(calls, 1);
  host.find("Retry loading reply").click();
  await settle();
  assert.equal(calls, 2);
  assert.match(host.textContent, /Loading original reply/);
  host.find("Previous versions").click();
  host.find("Back to list").click();
  atoms.history.hasMoreHistory = true;
  finish({ _tag: "loaded" });
  await settle();
  assert.equal(calls, 2);
  assert.equal(listeners.size, 0);
  assert(host.find("Accept task…"));
  assert(!host.find("Accept and close"));
});

test("missing history settles without polling, and a source outside this agent cannot be read", async t => {
  const { api, ctx, task, host, atoms, row, rows, open, settle, publish, listeners, model } = historyDock(t);
  let calls = 0;
  api.run = async () => { calls++; return { _tag: "noop" }; };
  open();
  await settle();
  publish();
  await settle();
  assert.equal(calls, 1);
  assert.doesNotMatch(host.textContent, /Loading original reply/);
  assert(host.find("Accept task…"));
  rows.push(row(second));
  atoms.history.hasMoreHistory = false;
  publish();
  await settle();
  assert(host.find("Accept task…"));
  ctx.threads = [];
  assert.equal(model.reply(task), null);
  api.taskReplies.select(ctx, task, task.versions);
  assert.equal(listeners.size, 0);
  await settle();
  assert.equal(calls, 1);
});

test("a deferred turn uses the linked run, while a stalled jump has a finite request budget", async t => {
  const { api, ctx, model, task, atoms, rows, host, open, settle, publish } = historyDock(t);
  task.runs = [{ id: "work", at: 1, version: 2 }, { id: "follow-up", at: 2 }];
  api.store(JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]), [task]);
  atoms.history.hasMoreHistory = false;
  rows.push({ item: { deferredWork: { deferredTurn: true }, runId: "work" } });
  const calls = [];
  api.run = async (_, args) => { calls.push(args); return { _tag: "loaded" }; };
  open();
  await settle();
  assert.equal(calls[0].runId, "work");
  assert.equal(calls[0].throughEntryId, second.id);
  assert.equal(calls.length, 1);
  assert(host.find("Retry loading reply"));
  const count = calls.length;
  publish();
  await settle();
  assert.equal(calls.length, count);
  assert.equal(model.reply(task), null);
});

test("a late native update resolves a stalled lookup without blocking the other versions", async t => {
  const { api, rows, row, open, settle, publish, host, requests } = historyDock(t);
  const load = api.run;
  api.run = async (...args) => args[1].throughEntryId === second.id ? { _tag: "loaded" } : load(...args);
  open();
  await settle();
  rows.push(row(second));
  publish();
  await settle();
  assert(host.find("Accept task…"));
  host.find("Previous versions").click();
  host.find("Read reply v1").click();
  await settle();
  assert.equal(requests.length, 1);
  assert.match(host.textContent, /First response/);
});

test("tracking preview stays out of the task list, preserves receipts and yields to manual tracking", async t => {
  const trial = { observe() {}, rows: [{ id: "b", user: "u", at: Date.now(), kind: "version", reason: "overlap" }] };
  const { messages, storage, host, show, panels } = dock(t, undefined, trial);
  messages.push({ id: "u", role: "user", text: "Follow-up request" }, first);
  show("tasks");
  await new Promise(resolve => setImmediate(resolve)); // Let the initial memory scan settle.
  const saved = structuredClone(storage);
  assert(!host.find("Tracking preview") && !host.find("mta-p-trial"));
  host.find("About Tasks").click();
  host.find("Tracking preview").click();
  assert.match(host.find("mta-p-trial").textContent, /Would add a version.*Follow-up request/);
  assert(!host.find("mta-p-tabs") && !host.find("mta-p-actions"));
  assert.equal(panels.count(), 0);
  assert(!panels.taskUnread());
  host.find("Back to list").click();
  assert(host.find("mta-p-tabs"));
  host.find("About Tasks").click();
  host.find("Tracking preview").click();
  trial.rows = null;
  show("tasks");
  assert.match(host.textContent, /Preview unavailable/);
  await panels.track(first);
  assert(host.find("Track task") && !host.find("mta-p-trial"));
  assert.deepEqual(storage, saved);
});

test("task details distinguish a new note from an earlier linked reply", t => {
  const { api, ctx, model, messages, host, show } = dock(t);
  messages.push(first);
  const task = model.change(ctx, input, "create", first);
  const key = JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]);
  const update = changes => {
    Object.assign(task, changes);
    task.updatedAt++;
    api.store(key, [task]);
    show("tasks");
  };
  update({ state: "active", note: "Next steps\nTest RTL" });
  host.find(input.title).click();
  host.find("Task note").click();
  const note = host.find("mta-p-task-note"), reply = host.find("mta-p-task-reply");
  assert.match(note.textContent, /Task note.*Next steps\nTest RTL/);
  assert(!note.find("mta-p-markdown"));
  assert.match(reply.textContent, /Linked reply.*v1.*First response/);
  assert.doesNotMatch(host.find("mta-p-meta").textContent, /v1/);
  assert.equal(reply.find("mta-p-markdown").textContent, first.text);
  update({ note: first.text });
  assert(!host.find("mta-p-task-note") && !host.find("mta-p-task-reply"));
  assert.match(host.find("mta-p-meta").textContent, /v1/);
  assert.equal(host.textContent.split(first.text).length, 2);
  update({ state: "ask", note: "Continue?", versions: [] });
  assert.match(host.find("mta-p-task-note").textContent, /Question.*Continue\?/);
  assert(!host.find("mta-p-task-reply"));
  assert.match(host.textContent, /Waiting for a linked reply/);
});

test("replied and accepted notes fold, questions stay open, empty subagent sections disappear", t => {
  const family = { rows: [], rounds: [], scope: "run" };
  const { api, ctx, model, messages, host, show } = dock(t, { sync() {}, version: 1, read: () => family });
  messages.push(first);
  const task = model.change(ctx, input, "create", first);
  const key = JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]);
  const update = state => {
    task.state = state;
    task.note = "Wait for screenshots";
    task.updatedAt++;
    api.store(key, [task]);
    show("tasks");
  };
  update("check");
  host.find(input.title).click();
  assert(!host.find("mta-p-family"));
  assert(!host.find("mta-p-task-note").find("p"));
  host.find("Task note").click();
  assert.match(host.textContent, /Wait for screenshots/);
  update("done");
  assert.equal(host.find("Task note")["aria-expanded"], "false");
  family.turn = { id: "working", status: "running" };
  update("active");
  assert.equal(host.find("Task note")["aria-expanded"], "true");
  host.find("Task note").click();
  assert.doesNotMatch(host.textContent, /Wait for screenshots/);
  family.pending = true;
  delete family.turn;
  update("ask");
  assert.match(host.textContent, /Loading subagents.*QuestionWait for screenshots/);
  assert(!host.find("mta-p-task-note").find("button"));
  family.pending = false;
  family.failed = true;
  update("check");
  assert(host.find("Retry loading subagents"));
});

test("a confirmed candidate adds its actual run after preview, retaining prior acceptance", t => {
  const candidate = { ...second, runId: "b" };
  const activity = { sync() {}, version: 1, read: () => ({ rows: [] }),
    candidate: (_, task) => task.state === "active" ? { number: 2, reply: candidate } : undefined };
  const { api, ctx, model, messages, host, show } = dock(t, activity);
  const earlier = { ...first, runId: "a" };
  messages.push(earlier, candidate, { ...second, id: "other", text: "Later chat", runId: "c" });
  const v1 = model.change(ctx, input, "create", earlier);
  // Imported receipts from before task-level closure can include older acceptances.
  const task = { ...v1, state: "active" };
  task.versions[0].acceptedAt = task.updatedAt;
  task.runId = "b";
  task.runs.push({ id: "b", at: 2 });
  task.note = "Next steps";
  const cache = JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]);
  api.store(cache, [task]);
  show("tasks");
  host.find(input.title).click();
  assert.match(host.textContent, /Round 2 · Completed.*No delivery linked.*Second response/);
  assert.doesNotMatch(host.textContent, /v2|Later chat/);
  host.find("Add as new version…").click();
  assert.match(host.textContent, /Add this reply as v2.*Second response.*task note will be cleared/);
  host.find("Cancel").click();
  assert.deepEqual(api.store(cache), [task]);
  host.find("Add as new version…").click();
  host.find("Add v2").click();
  const [updated] = api.store(cache);
  assert.equal(model.phase(updated), "replied");
  assert(updated.versions[0].acceptedAt);
  assert.equal(updated.versions[1].acceptedAt, null);
  assert.equal(updated.versions[1].id, candidate.id);
  assert.equal(updated.runId, "b");
  assert.equal(updated.runs[1].version, 2);
  assert.equal(updated.note, undefined);
  assert(host.find("Accept task…"));
  assert(!host.find("Mark ready for review"));
  assert(!host.find("mta-p-delivery-prompt"));
  assert.doesNotMatch(JSON.stringify(updated), /Second response|Later chat/);
});

test("ordinary chat is opt-in and an unverified delivery asks for a reply instead of guessing", t => {
  const { api, ctx, model, messages, host, show, actions } = dock(t);
  const current = { ...second, runId: "b" };
  messages.push(first, current, { ...second, id: "user", role: "user" }, { ...second, id: "live", streaming: true },
    { ...second, id: "foreign", threadId: "other" }, { ...second, id: "child", delegatedCompletion: {} });
  const task = model.change(ctx, input, "create", first);
  const cache = JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]);
  assert.deepEqual(model.choices(ctx, task), [current]);
  show("tasks");
  host.find(input.title).click();
  assert.doesNotMatch(host.textContent, /Second response|v2|No delivery|Link latest/);
  host.find("Add version…").click();
  host.find("Second response").click();
  host.find("Choose another reply").click();
  host.find("Second response").click();
  messages[1] = { ...current, runId: "other" };
  host.find("Add v2").click();
  assert.match(actions.at(-1), /reply changed/);
  assert.deepEqual(api.store(cache), [task]);
  host.find("Cancel").click();
  messages[1] = current;
  task.manualLink = true;
  task.updatedAt++;
  api.store(cache, [task]);
  show("tasks");
  assert.match(host.textContent, /Delivery needs a reply.*could not be linked/);
  assert(!host.find("Accept task…"));
  host.find("Choose reply…").click();
  host.find("Second response").click();
  task.updatedAt++;
  api.store(cache, [task]);
  host.find("Add v2").click();
  assert.match(actions.at(-1), /task has changed/);
  assert.deepEqual(api.store(cache), [task]);
  host.find("Cancel").click();
  host.find("Choose reply…").click();
  host.find("Second response").click();
  host.find("Add v2").click();
  assert.equal(api.store(cache)[0].manualLink, undefined);
  assert.equal(api.store(cache)[0].runId, "b");
  assert(host.find("Accept task…"));
});

test("only a task's main button drags a reference into the current draft, even after its chat closed", async t => {
  const { ctx, model, api, host, actions, show } = dock(t);
  const card = model.change(ctx, input, "create", first);
  const working = model.change(ctx, { title: "In progress" }, "create");
  const refs = [];
  let drop;
  api.startTaskDrag = (_, task, insert) => { drop = insert; };
  api.reference = async (text, target) => { refs.push([text, target]); };
  ctx.thread = { ...ctx.thread, id: "other", title: "Current" };
  ctx.threads = [ctx.thread];
  show("tasks");
  host.find("Accept task…").dispatchEvent(new Event("pointerdown"));
  assert.equal(drop, undefined);
  host.find(card.title).dispatchEvent(new Event("pointerdown"));
  assert(drop());
  assert.deepEqual(refs, [[`[Task · v1] “Test delivery” (from “Friday checks”)`, "other"]]);
  assert(!host.find("Task details"));
  assert.deepEqual(actions, []);
  assert.deepEqual(model.tasks(ctx), [working, card]);
  ctx.thread.id = "changed";
  assert(!drop());
  ctx.thread.id = "other";
  model.change(ctx, card, "accept", model.confirmation(card));
  assert(!drop());
  host.find("Accepted").click();
  host.find(card.title).dispatchEvent(new Event("pointerdown"));
  assert(drop());
  assert.deepEqual(refs[1], refs[0]);
  host.find("Working").click();
  host.find(working.title).dispatchEvent(new Event("pointerdown"));
  assert(drop());
  assert.deepEqual(refs[2], [`[Task] “In progress” (from “Friday checks”)`, "other"]);
  model.change(ctx, working, "remove");
  assert(!drop());
  assert.equal(refs.length, 3);
});

test("dragging from the loaded archive cites its snapshot without reopening the task", async t => {
  const { ctx, model, host, api, show } = dock(t);
  const closed = { id: "old", title: "Read only", state: "done", updatedAt: 2, closedAt: 2,
    threadId: "closed", threadTitle: "Past", versions: [{ id: "m", rev: "r", at: 1, acceptedAt: 2 }] };
  let drop, ref, reads = 0;
  api.startTaskDrag = (_, task, insert) => { drop = insert; };
  api.reference = async (text, id) => { ref = [text, id]; };
  api.taskHistory = {
    version: () => 1, release() {}, history: async () => { reads++; return [closed]; },
    archivedTask: (_, id) => id === closed.id ? closed : undefined,
  };
  show("tasks");
  host.find("Accepted").click();
  host.find("Archived tasks").click();
  await new Promise(resolve => setImmediate(resolve));
  host.find(closed.title).dispatchEvent(new Event("pointerdown"));
  assert(drop());
  assert.deepEqual(ref, ["[Task · v1] “Read only” (from “Past”)", ctx.thread.id]);
  assert.equal(reads, 1);
  assert.deepEqual(model.tasks(ctx), []);
  assert(!host.find("Accept task…"));
});

test("a drop in the original chat uses the same label as @ and a blocked composer reports the error", async t => {
  const { model, ctx, api, host, actions, show } = dock(t);
  const card = model.change(ctx, input, "create", first);
  let drop;
  api.startTaskDrag = (_, task, insert) => { drop = insert; };
  api.reference = async (text, id) => {
    assert.equal(text, "[Task · v1] “Test delivery”");
    assert.equal(id, ctx.thread.id);
    throw Error("Composer unavailable");
  };
  show("tasks");
  host.find(card.title).dispatchEvent(new Event("pointerdown"));
  assert(drop());
  await Promise.resolve();
  assert.deepEqual(actions, ["Composer unavailable"]);
  assert.deepEqual(model.tasks(ctx), [card]);
});

test("Inbox opens the named chat separately from task details and the @ follow-up draft", async t => {
  const { ctx, messages, model, show, host, api, actions } = dock(t);
  messages.push(first);
  model.change(ctx, input, "create", first);
  ctx.threads = [{ ...ctx.thread, title: "Renamed chat" }];
  ctx.thread = { ...ctx.thread, id: "other" };
  const opened = [], references = [];
  api.openThread = async id => opened.push(id);
  api.reference = async (text, id) => references.push({ text, id });
  show("tasks");
  const chat = host.find("mta-p-card-chat");
  assert.equal(chat.tag, "button");
  assert.equal(chat.textContent, "Renamed chat");
  assert.match(chat["aria-label"], /Open original chat.*Renamed chat/);
  assert.equal(chat.find("svg")["aria-hidden"], "true");
  assert.equal(host.find(input.title).contains(chat), false);
  chat.click();
  await Promise.resolve();
  assert.deepEqual(opened, ["chat"]);
  assert.deepEqual(actions, ["chat"]);
  assert.deepEqual(references, []);
  host.find("Follow up in original chat").click();
  await Promise.resolve();
  assert.deepEqual(references, [{ text: "[Task · v1] “Test delivery”", id: "chat" }]);
  host.find(input.title).click();
  assert(host.find("Task details"));
  assert.deepEqual(opened, ["chat"]);
});

test("a Working card can return to the same chat without a reference and stays usable after a failed jump", async t => {
  const { model, ctx, show, host, actions, api } = dock(t);
  model.change(ctx, input, "create");
  api.locale = () => "zh";
  let attempts = 0;
  api.openThread = async id => {
    assert.equal(id, ctx.thread.id);
    if (++attempts === 1) throw Error("Chat unavailable");
  };
  show("tasks");
  host.find("工作中").click();
  const chat = host.find("mta-p-card-chat");
  assert.match(chat.title, /打开原对话.*Friday checks/);
  chat.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions, ["Chat unavailable"]);
  chat.click();
  chat.click();
  await Promise.resolve();
  assert.equal(attempts, 2);
  assert.deepEqual(actions, ["Chat unavailable", "chat"]);
});

for (const manual of [false, true]) {
  test("a delivery and a pending question coexist until dismissed" + (manual ? " after manual linking" : ""), t => {
    const { ctx, messages, model, show, host, api } = dock(t);
    const reply = { ...first, runId: "demo" };
    messages.push(reply);
    const card = model.change(ctx, { ...input, state: "ask" }, "create", manual ? null : reply);
    card.note = "Which edition should ship?";
    if (manual) card.manualLink = true;
    api.store(JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]), [card]);
    show("tasks");
    assert.match(host.textContent, /Needs you.*Which edition/);
    host.find(input.title).click();
    if (manual) {
      host.find("Choose reply…").click();
      host.find(first.text).click();
      assert.doesNotMatch(host.textContent, /note will be cleared/);
      host.find("Add v1").click();
    }
    assert.match(host.textContent, /Question.*Which edition.*First response/);
    assert(!host.find("Accept task…"));
    host.find("Dismiss request").click();
    assert(host.find("Accept task…"));
    assert.deepEqual(model.tasks(ctx)[0].versions.map(v => v.id), [reply.id]);
    assert.equal(model.phase(model.tasks(ctx)[0]), "replied");
  });
}

test("Inbox prioritizes requests, lets both replies close directly, and still requires confirmation", t => {
  const { ctx, messages, model, show, host, api } = dock(t);
  messages.push(first, second);
  const old = model.change(ctx, input, "create", first);
  model.change(ctx, { title: "Question", state: "ask" }, "create");
  model.change(ctx, { title: "Ordinary", state: "active" }, "create", second);
  const cards = model.tasks(ctx);
  cards.find(t => t.id === old.id).state = "check";
  api.store(JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]), cards);
  show("tasks");
  assert.match(host.textContent, /Inbox3.*Needs you.*Question.*Replied/);
  assert.doesNotMatch(host.textContent, /Ready for review|Set aside/);
  assert.equal(host.querySelectorAll(".mta-p-accept").length, 2);
  assert.equal(host.querySelectorAll(".mta-p-card-chat").length, 3);
  assert.equal(model.count(), 1);
  host.find("Accept task…").click();
  assert(host.find("Accept and close"));
  host.find("Cancel").click();
  assert.deepEqual(model.tasks(ctx), cards);
  assert(!host.find("Mark ready for review"));
  host.find("Back to list").click();
  host.find(input.title).click();
  host.find("Accept task…").click();
  host.find("Accept and close").click();
  assert(!host.find(input.title));
  assert.equal(model.count(), 1);
  host.find("Accepted").click();
  assert(!host.find("mta-p-card-chat"));
  host.find(input.title).click();
  assert.match(host.textContent, /Accepted.*First response/);
  assert(host.find("Open original chat"));
  for (const key of ["Reopen", "Undo acceptance", "Follow up in chat", "Stop tracking", "Add version…", "Accept task…"])
    assert(!host.find(key), key);
});

for (const via of ["checkmark", "details"]) {
  test("a closed chat does not block acceptance via " + via, t => {
    const { ctx, model, messages, api, host, show, actions } = dock(t);
    const card = model.change(ctx, model.change(ctx, input, "create", first), "link", { ...second, runId: "run2" });
    ctx.thread = { ...ctx.thread, id: "other", title: "Current" };
    ctx.threads = [ctx.thread];
    api.openThread = api.reference = () => assert.fail("must stay on the current chat");
    const events = [];
    api.taskChanged = (_, before, after) => events.push([before, after]);
    show("tasks");
    assert(!host.find("mta-p-card-chat"));
    assert(!host.find("Follow up in original chat"));
    if (via === "details") host.find(card.title).click();
    host.find("Accept task…").click();
    assert(host.find("Accept and close"));
    assert(!host.find("Open original chat"));
    assert.match(host.textContent, /Friday checks.*Unavailable/);
    host.find("Cancel").click();
    assert.deepEqual(model.tasks(ctx), [card]);
    assert(!host.find("Follow up in chat"));
    host.find("Accept task…").click();
    host.find("Accept and close").click();
    assert.deepEqual(actions, []);
    assert.deepEqual(messages, []);
    const [saved] = model.tasks(ctx);
    assert.deepEqual(events, [[card, saved]]);
    assert.equal(saved.state, "done");
    assert.equal(saved.threadId, card.threadId);
    assert.deepEqual(saved.runs, card.runs);
    assert.deepEqual(saved.versions, [card.versions[0], { ...card.versions[1], acceptedAt: saved.closedAt }]);
    host.find("Accepted").click();
    host.find(card.title).click();
    assert(!host.find("Accept task…"));
  });
}

test("stopped tasks offer the checkmark and a reversible confirmation without visiting the chat", t => {
  const turn = { id: "paused", status: "interrupted" };
  const family = { scope: "run", rows: [], main: turn, turn };
  const activity = { sync() {}, version: 1, read: () => family };
  const { ctx, model, api, host, show } = dock(t, activity);
  const card = model.change(ctx, input, "create");
  api.openThread = api.reference = () => assert.fail("must stay on this chat");
  show("tasks");
  assert.match(host.textContent, /Needs you.*Interrupted/);
  assert.doesNotMatch(host.textContent, /Check the original chat/);
  host.find("mta-p-accept").click();
  const actions = host.find("mta-p-actions");
  assert.match(actions.textContent, /without a delivery.*can’t be reopened/);
  assert.equal(actions.find("mta-p-note").role, "alert");
  assert.equal(actions.find("Cancel").parentNode, actions.find("Accept and close").parentNode);
  assert.doesNotMatch(host.textContent, /Waiting for a linked reply|v0/);
  host.find("Cancel").click();
  assert.deepEqual(model.tasks(ctx), [card]);
  host.find("Accept task…").click();
  turn.status = "running";
  activity.version++;
  show("tasks");
  assert(!host.find("Accept and close") && !host.find("Accept task…"));
  turn.status = "failed";
  activity.version++;
  show("tasks");
  assert(!host.find("Accept and close"));
  host.find("Accept task…").click();
  host.find("Accept and close").click();
  assert.equal(model.tasks(ctx)[0].state, "done");
  assert.deepEqual(model.tasks(ctx)[0].versions, []);
  host.find("Accepted").click();
  host.find(card.title).click();
  assert(!host.find("Accept task…"));
});

test("a missing chat with no deliveries can be closed explicitly from Working details", t => {
  const { ctx, model, host, show } = dock(t);
  const card = model.change(ctx, input, "create");
  ctx.thread = { ...ctx.thread, id: "other" };
  ctx.threads = [ctx.thread];
  show("tasks");
  host.find("Working").click();
  assert(!host.find("mta-p-accept"));
  host.find(card.title).click();
  assert(!host.find("Open original chat"));
  assert.match(host.textContent, /Run status unavailable.*still accept/);
  host.find("Accept task…").click();
  host.find("Accept and close").click();
  assert.equal(model.tasks(ctx)[0].state, "done");
  assert.deepEqual(model.tasks(ctx)[0].versions, []);
});

test("Accepted replaces the chat and Track footer with a single fixed archive action", async t => {
  const { ctx, api, model, host, messages, show } = dock(t);
  messages.push(first, second);
  const card = model.change(ctx, input, "create", first);
  model.change(ctx, card, "accept", model.confirmation(card));
  let reads = 0;
  api.taskHistory = { history: async () => { reads++; return []; }, release() {}, version: () => 1 };
  show("tasks");
  assert(!host.find("Archived tasks"));
  host.find("Accepted").click();
  const archive = host.find("footer");
  assert.equal(host.find("mta-p-content").nextElementSibling, archive);
  assert.equal(archive.children.length, 1);
  assert(archive.find("Archived tasks"));
  assert.match(archive.textContent, /After 30 days/);
  assert(!archive.textContent.includes(ctx.thread.title));
  assert(!host.find("Track latest reply"));
  host.find(card.title).click();
  assert(!host.find("Archived tasks"));
  host.find("Back to list").click();
  assert.equal(reads, 0);
  host.find("Archived tasks").click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  assert(!archive.find("Archived tasks"));
  host.find("Back to accepted tasks").click();
  assert(archive.find("Archived tasks"));
  host.find("Working").click();
  assert(!host.find("Archived tasks"));
  assert(archive.find("Track latest reply"));
  assert(archive.textContent.includes(ctx.thread.title));
  host.find("Inbox").click();
  assert(archive.find("Track latest reply"));
});

test("an empty Accepted list still leads to the archive without loading the source chat", t => {
  const { api, host, show } = dock(t);
  show("tasks");
  assert(host.find("Track task"));
  api.messages = () => { throw new Error("unexpected chat lookup"); };
  host.find("Accepted").click();
  assert(host.find("footer").find("Archived tasks"));
  assert(!host.find("Track task"));
  assert.match(host.textContent, /No tasks accepted/);
});

test("confirmation is cancelled when a follow-up starts and never revives when the run ends", t => {
  let family = { scope: "run", rows: [] };
  const activity = { sync() {}, version: 1, read: () => family };
  const { ctx, messages, model, show, host } = dock(t, activity);
  messages.push(first);
  model.change(ctx, input, "create", first);
  show("tasks");
  host.find(input.title).click();
  host.find("Accept task…").click();
  assert(host.find("Accept and close"));
  family = { ...family, turn: { status: "running", followup: true } };
  activity.version++;
  show("tasks");
  assert(!host.find("Accept and close"));
  delete family.turn;
  activity.version++;
  show("tasks");
  assert(!host.find("Accept and close"));
  assert(host.find("Accept task…"));
});

test("100 deliveries show 3 + 7 rounds and 1 + 9 replies, only loading the selected bodies", t => {
  const { taskFamily } = require("../src/agents/activity.cjs");
  const workers = [];
  const activity = { sync() {}, version: 1, read: task => taskFamily(task, task.runs, workers, null, new Set(), () => false) };
  const { ctx, messages, model, api, show, host } = dock(t, activity);
  const seen = [];
  api.taskReplies = { release() {}, select(_ctx, _task, versions) { seen.push(versions.map(v => v.id)); } };
  const task = model.change(ctx, input, "create", { ...first, runId: "one" });
  for (let n = 1; n <= 100; n++) messages.push({ ...first, id: "m" + n });
  task.versions = messages.map((m, i) => ({ ...task.versions[0], id: m.id, at: i + 1 }));
  task.runs = task.versions.map((v, i) => ({ id: "r" + i, at: v.at, version: i + 1 }));
  task.runId = "r99";
  api.store(JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]), [task]);
  show("tasks");
  host.find(input.title).click();
  const timeline = () => host.find("mta-p-timeline").textContent;
  assert.deepEqual(seen.at(-1), ["m100"]);
  assert.equal(timeline().match(/Round /g).length, 3);
  host.find("Show earlier rounds").click();
  assert.equal(timeline().match(/Round /g).length, 10);
  assert.match(timeline(), /Round 91/);
  assert.doesNotMatch(timeline(), /Round 90/);
  assert(host.find("See the original chat for older rounds."));
  const previous = () => host.find("Previous versions");
  previous().click();
  assert.deepEqual(seen.at(-1), ["m100"]);
  const list = host.find("mta-p-history");
  assert(!list.find("mta-p-markdown"));
  for (let n = 91; n <= 99; n++) assert(list.find("Read reply v" + n));
  assert(!list.find("Read reply v90") && !list.find("Read reply v100"));
  assert(list.find("See the original chat for older replies."));
  previous().click();
  const jump = n => host.find("Jump to reply v" + n).click();
  jump(93);
  assert.equal(previous()["aria-expanded"], "true");
  assert.deepEqual(seen.at(-1), ["m93", "m100"]);
  assert.equal(document.activeElement, host.find("Read reply v93"));
  assert.equal(document.activeElement.getBoundingClientRect().top, 12);
  assert.equal(document.activeElement["aria-expanded"], "true");
  assert.equal(host.find("Read reply v92")["aria-expanded"], "false");
  assert(host.find("mta-p-history").find("mta-p-markdown"));
  jump(93);
  assert.equal(document.activeElement["aria-expanded"], "true");
  jump(91);
  assert.equal(document.activeElement, host.find("Read reply v91"));
  assert.equal(host.find("Read reply v93")["aria-expanded"], "false");
  assert.deepEqual(seen.at(-1), ["m91", "m100"]);
  jump(100);
  assert.equal(document.activeElement, host.find("mta-p-reply-head"));
  assert.equal(document.activeElement.getBoundingClientRect().top, 12);
  assert.equal(host.find("Read reply v91")["aria-expanded"], "true");
  workers.push({ key: "ask", nodeId: "ask", runId: "r9", title: "Pinned", depth: 0, status: "approval" });
  activity.version++;
  show("tasks");
  jump(10);
  assert.match(host.textContent, /Read-only.*Linked reply · v10.*First response/);
  assert.equal(document.activeElement, host.find("mta-p-task-label"));
  assert.deepEqual(seen.at(-1), ["m10"]);
  host.find("Back to task").click();
  assert.equal(host.find("Read reply v91")["aria-expanded"], "true");
  assert.equal(model.tasks(ctx)[0].versions.length, 100);
});

test("user disclosures animate both ways, clean up interrupted exits and honor reduced motion", t => {
  const { ctx, messages, model, host, show, api, actions } = dock(t);
  const animations = [];
  let reduced = false;
  window.matchMedia = () => ({ matches: reduced });
  globalThis.getComputedStyle = () => ({ opacity: "1", transform: "none" });
  t.after(() => { delete globalThis.getComputedStyle; });
  const element = host.constructor.prototype;
  element.querySelector = function () { return this.find("svg"); };
  Object.defineProperty(element, "childNodes", { get() { return this.children; } });
  element.getBoundingClientRect = function () { return { height: this.hidden || !this.children.length ? 0 : 80 }; };
  element.animate = function (frames) {
    const animation = { target: this, frames, cancel() { this.cancelled = true; } };
    if (frames[0].height) animations.push(animation);
    return animation;
  };
  messages.push(first, second);
  const task = model.change(ctx, model.change(ctx, input, "create", first), "link", second);
  show("tasks");
  host.find(input.title).click();
  assert.equal(animations.length, 0);
  host.find("Previous versions").click();
  assert.deepEqual(animations[0].frames.map(f => f.height), ["0px", "80px"]);
  // Background history updates are grouped until the fold finishes.
  let updates = 0;
  api.changed = () => updates++;
  api.taskReplies = { version: 1, select() {}, release() {} };
  show("tasks");
  api.taskReplies.version++;
  show("tasks");
  assert(!animations[0].cancelled);
  assert.equal(updates, 0);
  animations[0].onfinish();
  assert.equal(updates, 1);
  show("tasks");
  host.find("Read reply v1").click();
  animations[1].onfinish();
  host.find("Read reply v1").click();
  const exit = animations[2];
  assert.deepEqual(exit.frames.map(f => f.height), ["80px", "0px"]);
  assert(exit.target.inert && exit.target.find("mta-p-markdown"));
  host.find("Read reply v1").click();
  assert(exit.cancelled && !exit.target.inert && !exit.target.children.length);
  assert.equal(host.find("Read reply v1")["aria-expanded"], "true");
  task.updatedAt++;
  api.store(JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]), [task]);
  show("tasks");
  assert(animations.at(-1).cancelled);
  assert.equal(animations.length, 4);
  reduced = true;
  host.find("Read reply v1").click();
  assert(!host.find("mta-p-history").find("mta-p-markdown"));
  reduced = false;
  host.find("Previous versions").dispatchEvent(Object.assign(new Event("click"), { detail: 0 }));
  assert.equal(host.find("Previous versions")["aria-expanded"], "false");
  assert.equal(animations.length, 4);
  assert.deepEqual(actions, []);
});

test("round and version selections stay independent, can both close, and survive refresh and remount", t => {
  const { taskFamily } = require("../src/agents/activity.cjs");
  const activity = { sync() {}, version: 1, read: task => taskFamily(task, task.runs, [], null, new Set(), () => false) };
  const { ctx, messages, model, api, show, host, panels } = dock(t, activity);
  messages.push(...[1, 2, 3, 4].map(n => ({ ...first, id: "msg" + n, runId: "run" + n,
    createdAt: first.createdAt + n, text: "Delivery " + n })));
  let task = model.change(ctx, input, "create", messages[0]);
  for (const message of messages.slice(1)) task = model.change(ctx, task, "link", message);
  const snapshot = model.tasks(ctx);
  let loaded;
  api.taskReplies = { release() {}, select(_ctx, _task, versions) { loaded = versions.map(v => v.id); } };
  show("tasks");
  host.find(input.title).click();
  const click = label => host.find(label).click();
  const active = cls => host.querySelectorAll(cls).filter(el => el["aria-expanded"] === "true").map(el => el.title);
  const check = (round, version) => {
    assert.deepEqual(active(".mta-p-round-head"), round ? ["Round " + round] : []);
    assert.deepEqual(active(".mta-p-read-old"), version ? ["Read reply v" + version] : []);
    assert.deepEqual(loaded, version ? ["msg" + version, "msg4"] : ["msg4"]);
  };
  click("Round 4");
  click("Previous versions");
  click("Read reply v3");
  check(4, 3);
  click("Read reply v1");
  check(4, 1);
  click("Round 3");
  check(3, 1);
  click("Jump to reply v2");
  check(3, 2);
  click("Previous versions");
  check(3, null);
  click("Previous versions");
  check(3, 2);
  panels.suspend();
  show("tasks");
  check(3, 2);
  click("Read reply v2");
  click("Round 3");
  activity.version++;
  show("tasks");
  check(null, null);
  assert.deepEqual(model.tasks(ctx), snapshot);
});

test("a live work reply occupies one slot, preserves the correct old version and never auto-links it", t => {
  const { taskFamily } = require("../src/agents/activity.cjs");
  const latest = { ...second, id: "new", runId: "current", text: "New unlinked answer" };
  const activity = { sync() {}, version: 1, read: task => ({
    ...taskFamily(task, task.runs, [], null, new Set(), () => false),
    turn: { id: "current", status: "completed", reply: latest },
  }), details: () => new Map([["current", { step: "Check the fallback", start: 1000, end: 126000,
    request: "This thread's goal is already set. Do not call create_goal. Start working on it now: **Please check**\n<t3_context>ignore" }]]) };
  const { ctx, model, api, messages, host, show } = dock(t, activity);
  const task = model.change(ctx, input, "create", { ...first, runId: "r1" });
  for (let i = 1; i <= 10; i++) messages.push({ ...first, id: "m" + i, runId: "r" + i });
  task.versions = messages.map((m, i) => ({ ...task.versions[0], id: m.id, at: i + 1 }));
  task.runs = task.versions.map((v, i) => ({ id: "r" + (i + 1), at: v.at, version: i + 1 }));
  task.runs.push({ id: latest.runId, at: 11 });
  task.runId = latest.runId;
  task.state = "active";
  messages.push(latest);
  const cache = JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]);
  api.store(cache, [task]);
  show("tasks");
  host.find(input.title).click();
  assert.match(host.find("Round 11").textContent, /Check the fallback.*2m/);
  host.find("Round 11").click();
  assert.match(host.textContent, /Please check.*New unlinked answer.*Plan step/);
  assert.doesNotMatch(host.textContent, /create_goal|t3_context/);
  host.find("Jump to reply v10").click();
  assert.equal(document.activeElement, host.find("Read reply v10"));
  assert(host.find("Read reply v2") && !host.find("Read reply v1"));
  assert.match(host.find("mta-p-task-reply").textContent, /Latest reply.*New unlinked answer/);
  assert.match(host.find("mta-p-history").find("mta-p-markdown").textContent, /First response/);
  assert.equal(host.find("Round 11")["aria-expanded"], "true");
  assert.deepEqual(api.store(cache), [task]);
});

test("ordinary follow-ups update the reply without adding work rounds or bumping the last delivery", t => {
  const { taskFamily } = require("../src/agents/activity.cjs");
  const current = { ...second, runId: "chat-20", text: "One more question answered" };
  const turn = { id: current.runId, status: "completed", followup: true, reply: current };
  const children = [];
  const activity = { sync() {}, version: 1, read: task => ({
    ...taskFamily(task, [...task.runs, { id: turn.id, at: 500 }], children,
      { runs: [{ id: turn.id, status: turn.status }] }, new Set(), () => false), turn,
  }) };
  const { ctx, messages, model, host, show } = dock(t, activity);
  messages.push({ ...first, runId: "r1" }, current);
  const task = model.change(ctx, input, "create", messages[0]);
  show("tasks");
  host.find(input.title).click();
  assert.match(host.textContent, /Work history.*1 round.*Round 1.*v1.*Latest reply.*One more question answered/);
  assert.doesNotMatch(host.textContent, /Round 2|Not delivered|v2/);
  children.push({ key: "ask", nodeId: "agent", depth: 0, status: "approval", runId: turn.id });
  activity.version++;
  show("tasks");
  assert.match(host.textContent, /Round 2/);
  assert.equal(model.count(), 1);
  assert(!host.find("Accept task…"));
  children.length = 0;
  activity.version++;
  show("tasks");
  host.find("Accept task…").click();
  assert.match(host.textContent, /Keep v1.*latest reply stays in chat/);
  host.find("Accept and close").click();
  const [saved] = model.tasks(ctx);
  assert.equal(saved.id, task.id);
  assert.equal(saved.state, "done");
  assert.deepEqual(saved.versions.map(v => v.id), [first.id]);
});

test("an unavailable follow-up never creates a version or blocks explicit task closure", t => {
  const activity = { sync() {}, version: 1, read: () => ({
    unverified: true, rows: [], turn: { status: "completed", followup: true },
  }) };
  const { ctx, messages, model, host, show } = dock(t, activity);
  messages.push(first);
  const task = model.change(ctx, input, "create", first);
  show("tasks");
  host.find("Accept task…").click();
  assert(host.find("Accept and close"));
  assert.deepEqual(model.tasks(ctx), [task]);
  host.find("Accept and close").click();
  const [done] = model.tasks(ctx);
  assert.equal(done.state, "done");
  assert.deepEqual(done.versions.map(v => v.id), [first.id]);
});

test("a long run of retries shares one round, loads only visible details and keeps other deliveries in reach", t => {
  const { taskFamily } = require("../src/agents/activity.cjs");
  let loaded;
  const activity = { sync() {}, version: 1,
    read: task => taskFamily(task, task.runs, [], { runs: [{ id: "end", startedAt: 1, status: "completed" }] },
      new Set(), () => false),
    details: (_, runs) => {
      loaded = runs.map(run => run.id);
      return new Map(runs.map(run => [run.id, { step: "Step " + run.id }]));
    } };
  const { api, ctx, model, messages, host, show } = dock(t, activity);
  messages.push({ ...first, runId: "start" }, { ...second, runId: "end" });
  const task = model.change(ctx, model.change(ctx, input, "create", messages[0]), "link", messages[1]);
  task.runs.splice(1, 0, ...Array.from({ length: 100 }, (_, n) => ({ id: "retry" + n, version: 2, at: n + 2 })));
  api.store(JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]), [task]);
  show("tasks");
  host.find(input.title).click();
  assert.deepEqual(loaded, ["end", "start"]);
  assert.match(host.textContent, /Work history.*2 rounds.*Round 2Step end.*v2.*Round 1Step start.*v1/);
  assert(!host.find("Show earlier rounds"));
  host.find("Round 2").click();
  assert.equal(host.querySelectorAll(".mta-p-run").length, 9);
  assert.equal(loaded.length, 11);
  assert.match(host.textContent, /Step retry99.*Step retry91.*original chat for earlier runs/);
  assert.doesNotMatch(host.textContent, /Step retry90/);
  host.find("Jump to reply v1").click();
  assert.equal(document.activeElement, host.find("Read reply v1"));
  host.find("Round 1").click();
  assert(!host.find("mta-p-run"));
  assert.deepEqual(loaded, ["end", "start"]);
  assert.deepEqual(model.tasks(ctx), [task]);
});

test("upgrading a review card quietly preserves read status but a new delivery still lights Inbox", () => {
  const { ctx, api, model } = fixture();
  const key = JSON.stringify(["task-seen-v1", ctx.environmentId, ctx.agent.id]);
  const old = { id: "card", state: "check", runId: "run", updatedAt: 1, versions: [] };
  api.store(key, [{ id: old.id, at: 1, stage: "check", run: old.runId, read: true, category: "inbox" }]);
  assert.equal(model.taskUpdates(ctx, [old]).size, 0);
  assert.deepEqual([...model.taskUpdates(ctx, [{ ...old, updatedAt: 2 }])], ["inbox"]);
});

test("Tasks tracks revisions per agent, clears only the visible list and keeps counts separate", t => {
  const { api, ctx, host, panels, show } = dock(t);
  const key = JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]);
  const active = { id: "a", title: "Verify", threadId: "chat", state: "active", versions: [], updatedAt: 1 };
  const review = { ...active, id: "b", title: "Decide", state: "ask" };
  const accepted = { ...active, id: "c", title: "Ship", state: "done", updatedAt: Date.now() };
  const dot = name => !!host.find(name)?.find("mta-p-dot");
  const sync = (...rows) => {
    api.store(key, rows);
    panels.observe(ctx);
    show("tasks");
  };
  show("tasks");
  sync(active);
  assert(dot("Working"));
  assert.match(host.find("Working")["aria-label"], /1.*Unread/);
  sync(active, review, accepted);
  assert(!dot("Inbox") && dot("Working") && dot("Accepted"));
  host.find("Working").click();
  assert(!dot("Working") && dot("Accepted"));
  host.find("Inbox").click();
  active.updatedAt++;
  sync(active, review, accepted);
  assert(dot("Working") && dot("Accepted"));
  host.find("Accepted").click();
  assert(!dot("Accepted") && dot("Working"));
  host.find("Working").click();
  active.updatedAt++;
  sync(active, review, accepted);
  assert(!panels.taskUnread());
  host.find("Verify").click();
  active.updatedAt++;
  review.updatedAt++;
  sync(active, review, accepted);
  assert(panels.taskUnread());
  host.find("Back to list").click();
  assert(dot("Inbox") && !dot("Working"));
  document.hidden = true;
  active.updatedAt++;
  sync(active, review, accepted);
  assert(dot("Inbox") && dot("Working"));
  document.hidden = false;
  window.dispatchEvent(new Event("focus"));
  assert(!dot("Working") && dot("Inbox"));
  sync(active, accepted);
  assert(!panels.taskUnread());
  assert.deepEqual(api.store(key), [active, accepted]);
});

test("existing cards are baselined once and another window cannot mark a newer update read", () => {
  const { ctx, api, model } = fixture();
  const old = { id: "a", state: "active", updatedAt: 100, versions: [] };
  const fresh = { ...old, updatedAt: 101 };
  assert.equal(model.taskUpdates(ctx, [old]).size, 0);
  const other = createPanelModel(api);
  assert(other.taskUpdates(ctx, [fresh]).has("active"));
  model.taskUpdates(ctx, [old], "active");
  assert(other.taskUpdates(ctx, [fresh]).has("active"));
  assert.equal(other.taskUpdates(ctx, [fresh], "active").size, 0);
  assert.equal(model.taskUpdates(ctx, [fresh]).size, 0);
  const done = { ...fresh, updatedAt: Date.now(), state: "done" };
  assert.deepEqual([...model.taskUpdates(ctx, [done])], ["done"]);
  assert.equal(other.taskUpdates({ ...ctx, environmentId: "away" }, [done]).size, 0);
  assert.equal(other.taskUpdates({ ...ctx, agent: { id: "other" } }, [done]).size, 0);
  assert.deepEqual([...other.taskUpdates(ctx, [done])], ["done"]);
  assert.equal(other.taskUpdates(ctx, [{ ...done, updatedAt: 10 }]).size, 0);
});

test("upgrading child-based receipts does not light old history or clear genuine unread cards", () => {
  const { ctx, api, model } = fixture();
  const items = [{ id: "a", state: "active", updatedAt: 1, versions: [] },
    { id: "b", state: "check", updatedAt: 1, versions: [] }];
  const key = JSON.stringify(["task-seen-v1", ctx.environmentId, ctx.agent.id]);
  api.store(key, [{ id: "a", at: 1, category: "active", read: true, signals: ["thread"] },
    { id: "b", at: 1, category: "inbox", read: false, signals: ["thread"] }]);
  const signals = ["old-1", "old-2", "completed"];
  api.taskActivity = { read: () => ({ signals }) };
  assert.deepEqual([...model.taskUpdates(ctx, items)], ["inbox"]);
  assert.equal(model.taskUpdates(ctx, items, "inbox").size, 0);
  signals.push("new");
  assert.deepEqual([...model.taskUpdates(ctx, items)], ["active", "inbox"]);
});

test("hydration, answered requests and removed branches do not leave false alerts", () => {
  const { ctx, api, model } = fixture();
  const task = { id: "a", state: "active", updatedAt: 1, versions: [] };
  let signals;
  api.taskActivity = { read: () => ({ signals }) };
  const observe = viewed => model.taskUpdates(ctx, [task], viewed).has("active");
  assert(!observe());
  signals = ["one", "two"];
  assert(!observe());
  signals.push("approval:two");
  assert(observe());
  assert(!observe("active"));
  signals.pop();
  assert(!observe());
  signals.pop();
  assert(!observe());
  signals.push("completed");
  assert(observe());
});

test("a full receipt store keeps the current window's reads in memory", () => {
  const { ctx, api, model } = fixture();
  const task = { id: "a", state: "active", updatedAt: 1, versions: [] };
  assert.equal(model.taskUpdates(ctx, [task]).size, 0);
  const read = api.store;
  api.store = (key, value) => {
    if (value) throw new Error("Quota exceeded");
    return read(key);
  };
  task.updatedAt++;
  assert(model.taskUpdates(ctx, [task]).has("active"));
  assert.equal(model.taskUpdates(ctx, [task], "active").size, 0);
  assert.equal(model.taskUpdates(ctx, [task]).size, 0);
});

test("a second window with a lagging subagent feed cannot replay a dismissed alert", () => {
  const { ctx, api } = fixture();
  const task = { id: "a", state: "active", updatedAt: 1, versions: [] };
  function windowWith(signals) {
    const model = createPanelModel({ ...api, taskActivity: { read: () => ({ signals }) } });
    return viewed => model.taskUpdates(ctx, [task], viewed).has("active");
  }
  const signals = ["one"];
  const live = windowWith(signals), lagging = windowWith(["one"]);
  assert(!live());
  assert(!lagging());
  signals.push("user_input:one");
  assert(live());
  assert(!live("active"));
  assert(!lagging());
  assert(!live());
  signals.pop();
  assert(!live());
  signals.push("user_input:one");
  assert(live());
});

test("a nested request stays visible on a collapsed task and remounting preserves the tree", t => {
  const children = [
    { key: "build", depth: 0, title: "Build", status: "completed", childId: "child" },
    { key: "tests", depth: 1, title: "Checks", status: "user_input", readOnly: true, text: "Private progress" },
  ];
  let signals = ["initial"], opened;
  const { ctx, messages, host, model, storage, panels: tree } = dock(t, {
    sync() {}, version: 0, read: card => ({ rows: children, scope: card.runId ? "run" : "chat", signals }),
    open: (_, card, id) => { opened = [card.id, id]; },
  });
  const reply = { ...first, runId: "run" };
  messages.push(reply);
  const task = model.change(ctx, { state: "active", title: "Review a feature" }, "create", reply);
  assert.equal(task.runId, "run");
  tree.render(host, "tasks");
  signals.push("needs-input");
  tree.observe(ctx);
  tree.render(host, "tasks");
  assert(host.find("Needs you") || host.textContent.includes("Needs you"));
  assert(!host.find("Working").find("mta-p-dot"));
  assert.match(host.find("mta-p-branch").textContent, /1 direct.*1 nested.*Needs input/);
  host.find("mta-p-branch").click();
  host.find("Checks · Needs input").click();
  assert.match(host.textContent, /Read-only.*Private progress/);
  host.find("mta-p-fold").click();
  assert.doesNotMatch(host.textContent, /Private progress/);
  assert.match(host.find("mta-p-branch").textContent, /Needs input/);
  tree.suspend();
  tree.render(host, "tasks");
  assert(host.find("mta-p-fold"));
  assert(host.find("Build · Needs input"));
  host.find("mta-p-fold").click();
  host.find("Build · Completed").click();
  host.find("Open subagent chat").click();
  assert.deepEqual(opened, [task.id, "child"]);
  host.find("Review a feature").click();
  assert(host.find("mta-p-branch"));
  assert(!JSON.stringify([...storage.values()]).includes("Private progress"));
  delete task.runId;
  storage.set(JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]), [task]);
  tree.render(host, "tasks");
  assert.match(host.find("mta-p-branch").textContent, /In this chat/);
  assert.doesNotMatch(host.find("mta-p-branch").textContent, /direct/);
});

test("round defaults, manual choices, member reports and accepted history survive updates on one card", t => {
  const { taskFamily } = require("../src/agents/activity.cjs");
  const row = (nodeId, runId, member, status, title, text, depth = 0) =>
    ({ key: nodeId, nodeId, runId, member, depth, status, title, text });
  const rows = [
    row("1", "a", "rtl", "completed", "Layout", "First layout"),
    row("2", "b", "rtl", "completed", "Layout", "Next layout"),
    row("3", "b", "test", "completed", "Regression", "Passed", 1),
    row("4", "d", "rtl", "running", "Layout", "Newest layout"),
  ];
  const activity = { sync() {}, version: 1, read: card =>
    taskFamily(card, card.runs, rows, null, new Set(), () => false) };
  const { api, ctx, host, show, messages, panels } = dock(t, activity);
  const cache = JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]);
  const at = Date.now();
  const v1 = { ...first, runId: "a" };
  const v2 = { ...first, id: "v2", text: "Final report", runId: "c", createdAt: at - 10 };
  messages.push(v1, v2);
  const t1 = createPanelModel(api).change(ctx, input, "create", v1);
  const t2 = createPanelModel(api).change(ctx, t1, "link", v2);
  const model = createPanelModel(api);
  const done = model.change(ctx, t2, "accept", model.confirmation(t2));
  assert.deepEqual(done.runs.map(r => [r.id, r.version]), [["a", 1], ["c", 2]]);
  const { closedAt, ...task } = done;
  task.state = "active";
  task.runs = [{ id: "a", at: 1, version: 1 }, { id: "b", at: 2, version: 2 },
    { id: "c", at: 3, version: 2 }];
  api.store(cache, [task]);
  show("tasks");
  assert.match(host.textContent, /Replied/);
  const open = label => host.find(label)["aria-expanded"] === "true";
  const refresh = () => { activity.version++; panels.observe(ctx); show("tasks"); };
  assert(!open("mta-p-branch"));
  host.find("mta-p-branch").click();
  assert(!open("Round 1") && open("Round 2"));
  assert(!host.find("mta-p-worker-info"));
  assert.match(host.textContent, /Round 2.*v2/);
  assert(host.find("Jump to reply v2"));
  assert.doesNotMatch(host.textContent, /Main agent delivery/);
  host.find("Round 2").click();
  host.find("Round 1").click();
  rows[2].status = "user_input";
  refresh();
  assert(open("Round 1") && !open("Round 2"));
  assert.match(host.find("mta-p-branch").textContent, /Needs input/);
  task.runs.push({ id: "d", at: 4 });
  task.runId = "d";
  task.updatedAt++;
  api.store(cache, [task]);
  refresh();
  assert(open("Round 1") && !open("Round 2") && !open("Round 3"));
  host.find("Round 3").click();
  assert(!open("Round 1") && !open("Round 2") && open("Round 3"));
  assert(!host.find("mta-p-family-mode"));
  host.find("Layout · Running").click();
  assert.match(host.find("mta-p-worker-info").textContent, /Newest layout/);
  assert.doesNotMatch(host.find("mta-p-worker-info").textContent, /Next layout|First layout|All assignments/);
  assert(!host.find("View v2"));
  host.find(input.title).click();
  assert.match(host.textContent, /Work history.*3 rounds/);
  assert(!host.find("Show earlier rounds"));
  assert(open("mta-p-branch") && open("Round 3") && !open("Round 2") && !open("Round 1"));
  host.find("Round 2").click();
  assert(!open("Round 3") && open("Round 2"));
  assert.match(host.find("mta-p-run-label").textContent, /Earlier runs/);
  host.find("Round 2").click();
  refresh();
  assert(!open("Round 2") && !open("Round 3"));
  host.find("Round 3").click();
  host.find("Layout · Running").click();
  host.find("All assignments · 3").click();
  assert.match(host.find("mta-p-worker-info").textContent, /Newest layout.*Next layout.*First layout/);
  rows[2].status = "completed";
  refresh();
  assert(!host.find("mta-p-family-mode"));
  assert(open("All assignments · 3") && open("Round 3"));
  assert.match(host.textContent, /Not delivered/);
  host.find("All assignments · 3").click();
  assert.doesNotMatch(host.find("mta-p-worker-info").textContent, /Next layout|First layout/);
  host.find("mta-p-reply-head").find("View v2").click();
  assert.match(host.textContent, /v2 · Accepted.*Read-only.*3 assignments.*Final report/);
  assert.doesNotMatch(host.textContent, /Round 3|Not delivered|Newest layout/);
  assert(!host.find("Reopen") && !host.find("Accept task…") && !host.find("mta-p-family-mode"));
  host.find("Layout · Completed").click();
  host.find("All assignments · 2").click();
  assert.match(host.find("mta-p-worker-info").textContent, /Next layout.*First layout/);
  assert.doesNotMatch(host.textContent, /Newest layout/);
  host.find("Return to current task").click();
  assert.match(host.textContent, /Not delivered/);
  assert(!open("All assignments · 3"));
  host.find("Previous versions").click();
  host.find("Read reply v1").click();
  host.find("mta-p-history").find("View v1").click();
  assert.match(host.textContent, /v1.*Read-only.*First response/);
  assert.doesNotMatch(host.textContent, /Round 2|Round 3|Final report/);
  host.find("Back to task").click();
  assert(open("Previous versions"));
  host.find("mta-p-branch").click();
  rows[2].status = "failed";
  refresh();
  assert(!open("mta-p-branch"));
  assert.match(host.find("mta-p-branch").textContent, /Failed/);
  assert.deepEqual(api.store(cache), [task]);
});

test("solo history stays visible after delivery, folds older rounds and keeps outstanding work in sight", t => {
  const { taskFamily } = require("../src/agents/activity.cjs");
  const rows = [];
  const projection = { runs: [] };
  const activity = { sync() {}, version: 1, read: card =>
    taskFamily(card, card.runs, rows, projection, new Set(), () => false) };
  const { api, ctx, host, show, messages, panels, model } = dock(t, activity);
  const cache = JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]);
  const replies = Array.from({ length: 11 }, (_, i) => ({ ...first, id: "v" + (i + 1),
    createdAt: first.createdAt + i * 1000, runId: "r" + (i + 1) }));
  messages.push(...replies);
  const task = model.change(ctx, input, "create", replies[0]);
  task.versions = replies.map((reply, i) => ({ ...task.versions[0], id: reply.id, at: reply.createdAt }));
  task.runs = replies.slice(1).map((reply, i) => ({ id: reply.runId, at: reply.createdAt, version: i + 2 }));
  task.runs.splice(5, 0, { id: "stopped", at: replies[6].createdAt - 100, version: 7 });
  task.runId = "r11";
  task.state = "check";
  api.store(cache, [task]);
  const refresh = () => { activity.version++; panels.observe(ctx); show("tasks"); };
  show("tasks");
  host.find(input.title).click();
  assert.match(host.textContent, /Work history.*11 rounds.*Round 11First response.*v11.*Round 10.*v10.*Round 9.*v9/);
  assert(host.find("Jump to reply v11"));
  assert(!host.find("Previous versions").find("mta-p-section-count"));
  assert(host.find("Show earlier rounds").find("mta-p-more"));
  assert.doesNotMatch(host.textContent, /History unavailable|Main agent delivery|Round 8|Subagents/);
  host.find("Show earlier rounds").click();
  assert.match(host.textContent, /Round 8.*v8.*Round 7.*v7.*Round 6.*Round 2.*v2/);
  assert(host.find("Show fewer rounds").find("mta-p-more"));
  projection.runs = task.runs.map(run => ({ id: run.id, status: run.id === "stopped" ? "interrupted" : "completed" }));
  refresh();
  host.find("Round 7").click();
  assert.match(host.textContent, /Round 8.*v8.*Round 7.*v7.*Earlier runs.*Interrupted.*Round 6/);
  host.find("Round 7").click();
  assert.doesNotMatch(host.find("mta-p-timeline").textContent, /Main agent delivery/);
  assert.equal(host.find("mta-p-timeline").textContent.match(/v7/g).length, 1);
  host.find("Show fewer rounds").click();
  assert.doesNotMatch(host.textContent, /Round 7/);
  rows.push({ key: "need", nodeId: "need", runId: "r2", title: "Check", depth: 0, status: "approval" });
  refresh();
  assert.match(host.textContent, /Round 9.*Round 2.*Needs approval.*Show earlier rounds/);
  assert.doesNotMatch(host.textContent, /Round 8/);
  host.find("Jump to reply v2").click();
  assert.equal(document.activeElement, host.find("Read reply v2"));
  assert.equal(document.activeElement["aria-expanded"], "true");
  assert.match(host.find("mta-p-history").find("mta-p-markdown").textContent, /First response/);
  rows[0].status = "completed";
  refresh();
  assert(!host.find("Round 2"));
  host.find("Show earlier rounds").click();
  assert(!host.find("Round 1"));
  assert(host.find("Round 2"));
  assert.deepEqual(api.store(cache), [task]);
});

test("section toggles keep notes and older attempts independent without a misleading version count", t => {
  const { taskFamily } = require("../src/agents/activity.cjs");
  const runs = ["completed", "failed", "cancelled", "completed"].map((status, i) =>
    ({ id: "r" + i, status, startedAt: i + 1 }));
  const activity = { sync() {}, version: 1, read: card =>
    taskFamily(card, card.runs, [], { runs }, new Set(), () => false) };
  const { ctx, api, model, host, messages, show } = dock(t, activity);
  const v1 = { ...first, runId: "r0" }, v2 = { ...second, runId: "r3" };
  messages.push(v1, v2);
  const task = model.change(ctx, model.change(ctx, input, "create", v1), "link", v2);
  task.runs = runs.map(({ id }, i) => ({ id, at: i + 1, version: i ? 2 : 1 }));
  task.note = "Verify the new layout";
  api.store(JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]), [task]);
  show("tasks");
  host.find(input.title).click();
  const previous = () => host.find("Previous versions");
  assert(!previous().find("mta-p-section-count"));
  assert.equal(previous()["aria-controls"], host.find("mta-p-history").id);
  previous().click();
  host.find("Task note").click();
  assert(!host.find("Show earlier rounds"));
  host.find("Round 2").click();
  const timeline = host.find("mta-p-timeline").textContent;
  assert.match(timeline, /Round 2Second response.*v2.*Earlier runs.*Cancelled.*Failed.*Round 1First response.*v1/);
  assert.equal(timeline.match(/v2/g).length, 1);
  assert.equal(previous()["aria-expanded"], "true");
  host.find("mta-p-assigned").click();
  assert(!host.find("mta-p-timeline"));
  assert.match(host.find("mta-p-history").textContent, /First response/);
  previous().click();
  host.find("mta-p-assigned").click();
  assert.equal(previous()["aria-expanded"], "false");
  assert.equal(host.find("Task note")["aria-expanded"], "true");
  assert.equal(host.find("Round 2")["aria-expanded"], "true");
  assert.match(host.find("mta-p-timeline").textContent, /Earlier runs.*Cancelled.*Failed/);
});

test("a stale chat shell never supplies the main status or takes credit for an assignment", t => {
  const { taskFamily } = require("../src/agents/activity.cjs");
  const earlier = { nodeId: "old", depth: 0, title: "Audit", status: "idle", started: 1, updated: 2, shellOnly: true };
  const projection = { runs: [{ id: "current", startedAt: 100, status: "running" }] };
  const activity = { sync() {}, version: 1, read: card =>
    taskFamily(card, card.runs, [earlier], projection, new Set(), () => false) };
  const { api, ctx, host, show, messages, panels, model } = dock(t, activity);
  messages.push(first);
  const task = model.change(ctx, input, "create", first);
  task.state = "active";
  task.runId = "current";
  task.runs = [{ id: "current", at: 100 }];
  api.store(JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]), [task]);
  const refresh = () => { activity.version++; panels.observe(ctx); show("tasks"); };
  show("tasks");
  host.find("Working").click();
  assert.match(host.textContent, /Main agent · Running.*No subagents this round/);
  assert.doesNotMatch(host.textContent, /Idle|unknown|Audit|Earlier assignments/);
  earlier.started = 0;
  refresh();
  assert.doesNotMatch(host.textContent, /No subagents this round|Idle|Earlier in chat/);
  assert.match(host.textContent, /Other subagents in chat/);
  earlier.started = 101;
  earlier.status = "running";
  refresh();
  assert.doesNotMatch(host.textContent, /No subagents this round/);
  assert.match(host.textContent, /In this chatRunning/);
  earlier.status = "idle";
  earlier.started = 1;
  refresh();
  host.find(input.title).click();
  assert.match(host.textContent, /Work history.*Main agentRunning.*Earlier in chat/);
  assert.doesNotMatch(host.textContent, /Idle|Audit/);
  host.find("Earlier in chat · 1").click();
  assert.match(host.textContent, /link to this task is unknown.*AuditIdle/);
});

test("a live main round stays distinct from completed subagents and the previous delivery", t => {
  const { taskFamily } = require("../src/agents/activity.cjs");
  const audit = { key: "one", nodeId: "one", runId: "a", member: "one", depth: 0,
    status: "completed", title: "Audit" };
  const rows = [audit];
  const turn = { id: "c", status: "running", startedAt: { epochMilliseconds: Date.now() - 60000 } };
  const previous = (id, minutes) => ({ id, status: "completed", startedAt: { epochMilliseconds: Date.now() - minutes * 60000 } });
  const projection = { runs: [previous("a", 4), previous("b", 3), turn] };
  const activity = { sync() {}, version: 1, read: card =>
    taskFamily(card, card.runs, rows, projection, new Set(), () => false) };
  const { api, ctx, host, show, messages, panels, model } = dock(t, activity);
  const cache = JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]);
  const v1 = { ...first, runId: "a" };
  const v2 = { ...first, id: "v2", text: "Second report", runId: "b", createdAt: Date.now() - 120000 };
  messages.push(v1, v2);
  const t1 = model.change(ctx, input, "create", v1);
  const task = model.change(ctx, t1, "link", v2);
  task.state = "active";
  task.runId = turn.id;
  task.runs.push({ id: turn.id, at: turn.startedAt.epochMilliseconds });
  api.store(cache, [task]);
  const refresh = () => { activity.version++; panels.observe(ctx); show("tasks"); };
  show("tasks");
  host.find("Working").click();
  assert.match(host.find("mta-p-task").textContent, /Main agent · Running.*No subagents this round.*Last delivery v2/);
  assert.match(host.find("mta-p-branch").textContent, /Earlier assignments · 1/);
  assert.doesNotMatch(host.textContent, /Idle|Completed/);
  audit.status = "running";
  refresh();
  assert.match(host.find("mta-p-branch").textContent, /Earlier assignments · 1Running/);
  assert.match(host.find("mta-p-item")["aria-description"], /Running · No subagents this round · /);
  audit.status = "completed";
  rows.push({ ...audit, key: "old", nodeId: "old", member: "old", title: "Previous", status: "idle" });
  rows.push({ ...audit, key: "now", nodeId: "now", member: "now", runId: turn.id });
  refresh();
  assert.match(host.find("mta-p-branch").textContent, /Subagents 3/);
  assert.equal(host.find("mta-p-worker-status").textContent, "1 Completed");
  assert.doesNotMatch(host.textContent, /Idle|No subagents this round/);
  rows.splice(1);
  refresh();
  host.find(input.title).click();
  assert.match(host.find("mta-p-meta").textContent, /Main agent · RunningStarted/);
  assert.match(host.find("mta-p-main-round").textContent, /Round 3Main agentRunningNot delivered/);
  assert.match(host.textContent, /Round 2.*v2.*Round 1.*v1/);
  assert.equal(host.find("Round 1")["aria-expanded"], "false");
  assert(!host.find("Audit · Completed"));
  assert(host.find("Jump to reply v2"));
  assert.doesNotMatch(host.textContent, /v3/);
  assert.match(host.find("mta-p-reply-head").textContent, /Last delivery.*View v2/);
  host.find("mta-p-reply-head").find("View v2").click();
  assert.match(host.textContent, /Read-only.*Second report/);
  assert.doesNotMatch(host.textContent, /Round 3|Running|Not delivered|Last delivery/);
  host.find("Return to current task").click();
  host.find("mta-p-branch").click();
  turn.status = "waiting";
  refresh();
  assert(!host.find("mta-p-main-running"));
  assert.match(host.find("mta-p-meta").textContent, /Main agent · Waiting/);
  assert.equal(host.find("mta-p-branch")["aria-expanded"], "false");
  host.find("mta-p-branch").click();
  rows.push({ ...audit, key: "two", nodeId: "two", runId: turn.id });
  refresh();
  assert.match(host.find("Round 3").textContent, /Waiting/);
  assert.match(host.find("mta-p-branch").textContent, /All completed/);
  rows.length = 0;
  refresh();
  assert.match(host.find("mta-p-branch").textContent, /Work history.*3 rounds/);
  assert.match(host.find("mta-p-main-round").textContent, /Round 3Main agentWaitingNot delivered/);
  turn.status = "completed";
  refresh();
  assert(!host.find("mta-p-main-state"));
  assert.match(host.textContent, /Round 3.*Not delivered/);
  assert.doesNotMatch(host.textContent, /Running|Waiting/);
  assert.match(host.find("mta-p-meta").textContent, /Replied/);
  assert(!host.find("Mark ready for review"));
  assert.deepEqual(api.store(cache), [task]);
});

test("task replies render Markdown tables with safe inline text and aligned columns", t => {
  const { ctx, model, messages, host, show } = dock(t);
  const message = { ...first, text: [
    "### 補登交付機制", "| 情境 | 新版行為 |", "|---|:---:|",
    "| **Agent 正常交付** | 自動建立新版本 |",
    "| 一般聊天 | \x60a|b\x60 或 A\\|B |", "表格後的說明",
    "", "Name | Count", "--- | ---:", "<img src=x> | 2",
  ].join("\r\n") };
  messages.push(message);
  const task = model.change(ctx, input, "create", message);
  show("tasks");
  host.find(input.title).click();
  const body = host.find("mta-p-markdown");
  const [heading, table, paragraph, secondTable] = body.children;
  assert.equal(heading.textContent, "補登交付機制");
  assert.deepEqual(table.find("thead").find("tr").children.map(c => [c.scope, c.textContent]),
    [["col", "情境"], ["col", "新版行為"]]);
  const [firstRow, lastRow] = table.find("tbody").children;
  assert.equal(firstRow.find("strong").textContent, "Agent 正常交付");
  assert.equal(firstRow.children[1].style.textAlign, "center");
  assert.equal(lastRow.find("code").textContent, "a|b");
  assert.equal(lastRow.children[1].textContent, "a|b 或 A|B");
  assert.equal(paragraph.textContent, "表格後的說明");
  assert.equal(secondTable.find("td").textContent, "<img src=x>");
  assert.equal(secondTable.find("tbody").find("tr").children[1].style.textAlign, "right");
  assert(!body.find("img"));
  assert.equal(model.reply(task).text, message.text);
});

test("task replies keep pipe text, mismatched delimiters and fenced examples literal", t => {
  const { ctx, model, messages, host, show } = dock(t);
  const message = { ...first, text: [
    "A | B", "---", "one | two", "--- | --- | ---", "A | B", "x | y",
    "\x60\x60\x60md", "| 情境 | 行為 |", "|---|---|", "| A | B |", "\x60\x60\x60",
  ].join("\n") };
  messages.push(message);
  model.change(ctx, input, "create", message);
  show("tasks");
  host.find(input.title).click();
  const body = host.find("mta-p-markdown");
  assert(!body.find("table"));
  assert.equal(body.find("p").textContent, "A | B");
  assert.equal(body.find("pre").textContent, "| 情境 | 行為 |\n|---|---|\n| A | B |\n");
});

test("reply previews count wrapped table lines without counting row padding or borders", t => {
  let measure;
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(target) { measure = () => this.callback([{ target }]); }
    disconnect() {}
  };
  globalThis.getComputedStyle = el => el.style;
  t.after(() => { delete globalThis.ResizeObserver; delete globalThis.getComputedStyle; });
  const { ctx, model, messages, host, show } = dock(t);
  const message = { ...first, text: ["A | B", "--- | ---", ...Array(11).fill("x | a longer value")].join("\n") };
  messages.push(message);
  model.change(ctx, input, "create", message);
  show("tasks");
  host.find(input.title).click();
  const body = host.find("mta-p-markdown"), table = body.find("table");
  body.getBoundingClientRect = () => ({ top: 0 });
  body.find("mta-p-table").firstElementChild = table;
  table.rows = table.children.flatMap(section => section.children);
  let extra = 0;
  table.rows.forEach((row, i) => {
    row.cells = row.children;
    const cell = row.cells[0];
    Object.assign(cell.style, { lineHeight: "20px", paddingTop: "6px", paddingBottom: "6px", borderTopWidth: i ? "1px" : "0px" });
    cell.getBoundingClientRect = () => ({ top: i ? i * 33 : 1, height: i ? 33 + (i === 11 ? extra : 0) : 32 });
  });
  measure();
  assert(host.find("mta-p-toggle-reply").hidden);
  extra = 20;
  measure();
  assert(!host.find("mta-p-toggle-reply").hidden);
  assert.equal(host.find("mta-p-reply-clip").style["--reply-end"], "390px");
});

test("only overflowing replies fold, with independent state per message across resize and task updates", t => {
  const observed = new Set();
  let resize;
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe(body) { observed.add(body); }
    disconnect() { observed.clear(); }
  };
  globalThis.getComputedStyle = () => ({ lineHeight: "22px", paddingTop: "0px", paddingBottom: "0px" });
  t.after(() => { delete globalThis.ResizeObserver; delete globalThis.getComputedStyle; });
  const { api, ctx, host, show, model, messages, panels } = dock(t);
  const long = { ...second, text: "A paragraph. ".repeat(60) };
  messages.push(first, long);
  const old = model.change(ctx, input, "create", first);
  const task = model.change(ctx, old, "link", long);
  const key = JSON.stringify(["tasks-v1", ctx.environmentId, ctx.agent.id]);
  const update = fields => {
    Object.assign(task, fields);
    task.updatedAt++;
    api.store(key, [task]);
    show("tasks");
  };
  update({ note: "Keep the question in full." });
  host.find(input.title).click();
  const measure = (parent, lines) => {
    const target = parent.find("mta-p-markdown");
    assert(observed.has(target));
    target.getBoundingClientRect = () => ({ top: 10 });
    target.children[0].getBoundingClientRect = () => ({ top: 10, height: lines * 22 });
    resize([{ target }]);
    return parent.find("mta-p-toggle-reply");
  };
  assert(!host.find("mta-p-task-note").find("mta-p-reply-preview"));
  assert(measure(host, 12).hidden);
  const more = measure(host, 13);
  const clip = host.find("mta-p-reply-clip");
  assert.equal(clip.style["--reply-end"], "264px");
  assert.equal(clip.style.maxHeight, "286px");
  assert.equal(more.textContent, "Show more");
  assert(more.find("mta-p-more"));
  assert(host.find("Collapse reply").hidden);
  assert(!more.hidden && more["aria-expanded"] === "false");
  // Re-render while reading the end of the preview. The replacement button
  // has no layout box until the observer measures the new Markdown.
  const content = host.find("mta-p-content");
  content.scrollTop = more.getBoundingClientRect().top;
  const position = content.scrollTop;
  update({ note: "A new result arrived" });
  const replacement = host.find("mta-p-toggle-reply");
  assert(replacement.hidden);
  assert.equal(content.scrollTop, position);
  replacement.getBoundingClientRect = () => ({ top: position + 22 - content.scrollTop });
  measure(host, 13);
  assert.equal(content.scrollTop, position + 22);
  assert.equal(replacement.getBoundingClientRect().top, 0);
  replacement.click();
  assert.equal(replacement["aria-expanded"], "true");
  assert.equal(host.find("mta-p-reply-clip").style.maxHeight, "");
  assert(!host.find("Collapse reply").hidden);
  assert.equal(host.find("mta-p-markdown").textContent, long.text);
  update({ note: "Another progress update" });
  const previous = host.find("Previous versions");
  assert(previous.find("mta-p-section") && host.find("Task note").find("mta-p-section"));
  assert(!previous.find("mta-p-link"));
  assert(!previous.find("mta-p-section-count"));
  assert.equal(previous["aria-expanded"], "false");
  previous.click();
  assert.equal(host.find("Previous versions")["aria-expanded"], "true");
  assert.equal(observed.size, 1);
  host.find("Read reply v1").click();
  assert.equal(observed.size, 2);
  assert(measure(host, 12).hidden);
  assert.equal(measure(host, 17).textContent, "Show less");
  assert(measure(host.find("mta-p-history"), 4).hidden);
  const earlier = measure(host.find("mta-p-history"), 18);
  assert.equal(earlier["aria-expanded"], "false");
  earlier.click();
  const current = host.find("mta-p-task-reply");
  current.find("Collapse reply").click();
  assert.equal(current.find("Show more")["aria-expanded"], "false");
  assert.deepEqual(current.find("mta-p-reply-preview").scrolled, { block: "nearest" });
  assert(host.find("mta-p-history").find("Show less"));
  assert.deepEqual(api.store(key), [task]);
  update({ state: "ask", note: long.text });
  assert(!host.find("mta-p-task-reply") && host.find("mta-p-markdown").textContent === long.text);
  assert.equal(observed.size, 1);
  panels.suspend();
  assert.equal(observed.size, 0);
});

test("source and whole-tab reads can be undone without reverting later edits, reads or other accounts", () => {
  const { api, ctx, model, storage } = fixture();
  const data = structuredClone(sources.slice(0, 2));
  model.memoryIndex(ctx, data.map((r) => ({ ...r, entries: [] })));
  const a = model.memoryIndex(ctx, data);
  a.markRead(a.rows.find((r) => r.title === "Test undated"));
  const unread = (view = ctx) => createPanelModel(api).memoryIndex(view, data).rows.filter((r) => r.unread);
  const undoSource = a.markAllRead("D:/App");
  assert.deepEqual(unread().map((r) => r.group.name), ["Review"]);
  assert.equal(a.markAllRead("D:/App"), null);
  undoSource();
  assert.equal(unread().length, 3);
  const undo = model.memoryIndex(ctx, data).markAllRead();
  assert.equal(unread().length, 0);
  const refreshed = model.memoryIndex(ctx, data);
  refreshed.markRead(refreshed.rows.find((r) => r.title === "Test changed"));
  data[0].entries[0].body = "Changed while the toast was up";
  data[0].entries.push(entry("new arrival", 8000));
  assert.equal(unread().length, 2);
  const later = { ...ctx, memoryAccount: "other@example.invalid" };
  assert.equal(unread(later).length, 0);
  undo();
  assert.equal(unread(later).length, 0);
  assert.deepEqual(unread().map((r) => r.title), ["Test new arrival", "Test guide", "Test guide"]);
  assert.equal(unread().filter((r) => r.modified).length, 1);
  assert.doesNotMatch(JSON.stringify([...storage]), /Changed while|private|other@example|D:|Test guide/);
});

test("Pending has independent read state which follows a scoped note through consolidation", async () => {
  const { readMemories } = require("../src/agents/memory.cjs");
  const { ctx, model, storage } = fixture();
  ctx.thread.provider = "codex";
  const filename = "20261218-215800-project-note.md";
  let body = "", index = "";
  const scan = async () => model.memoryIndex(ctx, await readMemories({
    provider: "codex", sources: [sources[0]],
    listEntries: async () => ({ entries: [{ kind: "file", path: filename }] }),
    readFile: async ({ relativePath }) => ({ contents: relativePath.endsWith(filename) ? body : index }),
  }));
  await scan();
  body = "cwd=D:/Home\n- Test every change.\n- Keep reports short.";
  const pending = await scan();
  assert.ok(pending.rows.every((r) => r.unread && r.pending));
  pending.markRead(pending.rows[0]);
  assert.ok(!pending.rows[0].unread && pending.rows[0].pending);
  index = [
    "# Task Group: Review", "applies_to: cwd=D:/Home; reuse_rule=This project.",
    "## Task 1: Checks", "### rollout_summary_files", "- extensions/ad_hoc/notes/" + filename,
    "## User preferences", "- Test every change. [Task 1] [ad-hoc note]", "- Keep reports short. [Task 1] [ad-hoc note]",
  ].join("\n");
  const after = await scan();
  assert.deepEqual(after.rows.map((r) => [r.pending, r.unread]), [[false, false], [false, true]]);
  assert.ok(after.rows.every((r) => r.path.includes("MEMORY.md#L")));
  assert.doesNotMatch(JSON.stringify([...storage]), /project-note|reports|Home/);
  index = "";
  const back = await scan();
  back.markAllRead();
  index = "# Task Group: Review\napplies_to: cwd=D:/Home\n## Task 1: Checks\n### rollout_summary_files\n- extensions/ad_hoc/notes/" +
    filename + "\n## User preferences\n- Test and summarize briefly. [Task 1] [ad-hoc note]";
  assert.equal((await scan()).rows[0].unread, false);
  index = index.replace("briefly", "in detail");
  const edited = await scan();
  assert.ok(edited.rows[0].unread && edited.rows[0].modified);
});

function memoryDock(t) {
  const f = dock(t);
  f.ctx.agent.folders = [sources[1]];
  f.api.alternateMemory = ctx => {
    const provider = ctx.thread.provider === "claude" ? "codex" : "claude";
    return { ...ctx, memoryAccount: provider + "-login", thread: { ...ctx.thread, provider, instanceId: provider } };
  };
  return f;
}

test("switch Memory in place, retaining the category, source and query but no foreign references or detail", async (t) => {
  const { api, ctx, panels, host, show } = memoryDock(t);
  let draft;
  api.reference = async text => { draft = text; };
  api.memories = async (_, target) => [
    { ...sources[0], entries: [] },
    { ...sources[1], entries: [entry("shared", 1000, { title: "Check " + target.thread.provider })] },
  ];
  show("memory");
  await Promise.resolve();
  const original = host.find("Reference in Friday checks");
  assert.ok(original);
  host.find("Updated").click();
  const toggle = host.find("View Codex memories");
  assert.equal(toggle.textContent, "Claude");
  toggle.focus();
  toggle.click();
  await Promise.resolve();
  assert.equal(document.activeElement, host.find("View Claude memories"));
  assert.equal(host.find("Updated")["aria-pressed"], "true");
  assert.match(host.textContent, /Grouped by project/);
  assert.equal(ctx.thread.provider, "claude");
  show("tasks");
  panels.suspend();
  show("memory");
  host.find("D:/App").click();
  const field = host.find("input"), content = host.find("mta-p-content");
  content.querySelector = () => content.find("mta-p-results");
  field.value = "Check";
  field.dispatchEvent(new Event("input"));
  assert.ok(host.find("Check codex"));
  assert.equal(host.find("Reference in Friday checks"), undefined);
  original.click();
  assert.equal(draft, undefined);
  host.find("Check codex").click();
  assert.match(host.textContent, /Open a Codex chat/);
  assert.equal(host.find("Reference memory"), undefined);
  host.find("View Claude memories").click();
  assert.ok(host.find("D:/App"));
  await Promise.resolve();
  assert.equal(host.find("input").value, "Check");
  assert.ok(host.find("Check claude"));
  assert.equal(host.find("Check codex"), undefined);
  assert.equal(host.find("Reference memory"), undefined);
  host.find("Reference in Friday checks").click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(draft, /Check claude/);
  host.find("View Codex memories").click();
  await Promise.resolve();
  assert.equal(host.find("input").value, "Check");
  assert.ok(host.find("Check codex"));
  host.find("Back to recent memories").click();
  assert.equal(host.find("Updated")["aria-pressed"], "true");
});

test("rapid memory switches cancel stale scans, leave a single listener and reset on chat or account change", async (t) => {
  const { host, ctx, show, panels, storage, api } = memoryDock(t);
  ctx.thread.provider = "codex";
  const requests = [];
  api.memories = (signal, target) => new Promise(done => requests.push({ signal, target, done }));
  show("memory");
  host.find("View Claude memories").click();
  host.find("View Codex memories").click();
  assert.deepEqual(requests.map(r => r.target.thread.provider), ["codex", "claude", "codex"]);
  assert.deepEqual(requests.map(r => r.signal.aborted), [true, true, false]);
  requests[2].done(sources);
  await Promise.resolve();
  const count = storage.size;
  requests[1].done([{ ...sources[0], entries: [entry("stale", 1000)] }]);
  requests[0].done([]);
  await Promise.resolve();
  assert.equal(storage.size, count);
  assert.ok(host.find("Test guide"));
  assert.equal(host.find("Test stale"), undefined);
  host.find("View Claude memories").click();
  panels.suspend();
  ctx.thread.id = "another";
  show("memory");
  assert.ok(requests[3].signal.aborted);
  assert.equal(requests[4].target.thread.provider, "codex");
  host.find("View Claude memories").click();
  const other = api.alternateMemory;
  api.alternateMemory = current => ({ ...other(current), memoryAccount: "new account" });
  requests[5].done(sources);
  await Promise.resolve();
  assert.equal(host.find("Test guide"), undefined);
  show("memory");
  assert.equal(requests[6].target.thread.provider, "codex");
  assert.equal(getEventListeners(window, "focus").length, 1);
  assert.equal(getEventListeners(window, "storage").length, 1);
  assert.equal(getEventListeners(document, "visibilitychange").length, 1);
  requests[6].done(sources);
  await Promise.resolve();
});

test("memory refresh, unread badges, mark all and Undo are scoped to the visible provider", async (t) => {
  const { api, ctx, show, panels, host } = memoryDock(t);
  let undo;
  const data = [{ ...sources[0], entries: [] }];
  api.memories = async () => data;
  api.undoNotice = (_, restore) => { undo = restore; };
  api.popup = async (_, trigger, agent, items) => {
    assert.equal(items[0].label, "Mark all Codex memories as read");
    items[0].run();
  };
  show("memory");
  await Promise.resolve();
  host.find("View Codex memories").click();
  await Promise.resolve();
  data[0].entries.push(entry("incoming", 3500));
  host.find("Refresh Memory").click();
  await Promise.resolve();
  assert.equal(panels.observe(ctx), "new");
  await panels.memoryMenu(new Event("contextmenu"), host);
  assert.equal(panels.observe(ctx), false);
  host.find("View Claude memories").click();
  await Promise.resolve();
  assert.equal(panels.observe(ctx), "new");
  host.find("Test incoming").click();
  assert.equal(panels.observe(ctx), false);
  undo();
  assert.equal(panels.observe(ctx), false);
  host.find("View Codex memories").click();
  await Promise.resolve();
  assert.equal(panels.observe(ctx), "new");
});

test("an unavailable alternative leaves the original memory usable and a newly enabled provider is selectable", async (t) => {
  const { api, host, show } = memoryDock(t);
  const alternate = api.alternateMemory;
  api.alternateMemory = () => null;
  api.locale = () => "zh";
  show("memory");
  await Promise.resolve();
  assert.equal(host.find("mta-p-provider").disabled, true);
  assert.ok(host.find("Test guide"));
  api.alternateMemory = alternate;
  show("memory");
  host.find("查看 Codex 记忆").click();
  await Promise.resolve();
  assert.equal(host.find("查看 Claude 记忆").textContent, "Codex");
  assert.match(host.textContent, /按项目分组/);
});

test("an active agent observes memory in the background, sharing a scan across tabs and chats", async (t) => {
  const { api, ctx, host, panels, show } = dock(t);
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1800000000000 });
  let reads = 0;
  const data = [{ ...sources[0], entries: [] }];
  api.memories = async () => { reads++; return data; };
  const dot = () => panels.observe(ctx);
  assert.equal(dot(), false);
  await Promise.resolve();
  assert.equal(dot(), false);
  data[0].entries.push(entry("incoming", 3500));
  show("tasks");
  t.mock.timers.tick(60000);
  await Promise.resolve();
  assert.equal(dot(), "new");
  assert.ok(host.find("Inbox"));
  show("memory");
  host.find("D:/Home").click();
  assert.equal(dot(), "new");
  host.find("Test incoming").click();
  assert.equal(dot(), false);
  panels.suspend();
  ctx.thread.id = "same-agent";
  dot();
  window.dispatchEvent(new Event("focus"));
  assert.equal(reads, 2);
  data[0].entries[0].body = "new revision";
  t.mock.timers.tick(60000);
  await Promise.resolve();
  assert.equal(dot(), "updated");
  document.visibilityState = "hidden";
  t.mock.timers.tick(60000);
  assert.equal(reads, 3);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  await Promise.resolve();
  assert.equal(reads, 4);
  ctx.memoryAccount = "a second account";
  assert.equal(dot(), false);
  await Promise.resolve();
  assert.equal(dot(), false);
  panels.observe(null);
  t.mock.timers.tick(60000);
  assert.equal(reads, 5);
  assert.equal(getEventListeners(window, "focus").length, 0);
});

test("source menu, tab menu, localized Undo and @ preserve independent Pending status", async (t) => {
  const { api, ctx, panels, host, show } = dock(t);
  ctx.thread.provider = "codex";
  let undo, action, label, draft;
  const data = sources.slice(0, 2).map((s) => ({ ...s, entries: [] }));
  api.memories = async () => data;
  api.undoNotice = (message, fn) => { label = message; undo = fn; };
  api.popup = async (e, trigger, agent, items) => { action = items[0]; if (!action.disabled) action.run(); };
  api.reference = async (text) => { draft = text; };
  show("memory");
  await Promise.resolve();
  data[0].entries.push(entry("pending", 500, { pending: true, path: "note.md#L5" }));
  data[1].entries.push(entry("other", 600));
  host.find("Refresh Memory").click();
  await Promise.resolve();
  assert.match(host.textContent, /Pending/);
  const rightClick = () => new Event("contextmenu", { cancelable: true });
  const e = rightClick();
  host.find("D:/Home").dispatchEvent(e);
  assert.equal(e.defaultPrevented, true);
  assert.equal(action.label, "Mark additions as read");
  assert.match(label, /read/);
  assert.equal(panels.observe(ctx), "new");
  assert.match(host.textContent, /Pending/);
  undo();
  host.find("D:/Home").click();
  assert.ok(host.find("mta-p-dot"));
  host.find("Test pending").click();
  assert.match(host.textContent, /Pending/);
  assert.match(host.textContent, /note.md#L5/);
  assert.equal(panels.observe(ctx), "new");
  host.find("Back to list").click();
  assert.equal(host.find("mta-p-dot"), undefined);
  host.find("Back to recent memories").click();
  await panels.memoryMenu(rightClick(), host);
  assert.equal(panels.observe(ctx), false);
  undo();
  assert.equal(panels.observe(ctx), "new");
  host.find("Reference in Friday checks").click();
  await Promise.resolve();
  assert.match(draft, /Test other/);
  assert.equal(host.find("mta-p-dot"), undefined);
  assert.equal(panels.observe(ctx), false);
  panels.suspend();
  api.locale = () => "zh";
  show("memory");
  assert.match(host.textContent, /待整合/);
  host.find("D:/Home").dispatchEvent(rightClick());
  assert.equal(action.label, "将新增标为已读");
  assert.equal(action.disabled, true);
});

test("Codex inserting or reordering a bullet does not turn earlier preferences into updates", () => {
  const { ctx, model } = fixture();
  ctx.thread.provider = "codex";
  const scan = (...texts) => model.memoryIndex(ctx, [{
    name: "Home", path: "D:/Home",
    entries: texts.map((body, i) => entry("item:" + i, 1600, { title: body, body })),
  }]);
  scan("A", "B");
  const added = scan("C", "A", "B");
  assert.deepEqual(added.rows.filter((r) => r.unread).map((r) => [r.body, r.modified]), [["C", false]]);
  const undo = added.markAllRead();
  assert.ok(scan("B", "C", "A").rows.every((r) => !r.unread));
  undo();
  const moved = scan("B", "C", "A");
  assert.deepEqual(moved.rows.filter((r) => r.unread).map((r) => r.body), ["C"]);
  moved.markRead(moved.rows[1]);
  const changed = scan("B", "C", "Revised A");
  assert.deepEqual(changed.rows.filter((r) => r.unread).map((r) => [r.body, r.modified]), [["Revised A", true]]);
});

test("partial sources can still detect edits without announcing newly accessible history", () => {
  const { model, ctx } = fixture();
  const data = [{ name: "Partly available", path: "D:/Home", entries: [entry("A", 100)], error: "Partial" }];
  model.memoryIndex(ctx, data);
  data[0].entries[0].body = "An actual edit";
  assert.equal(model.memoryIndex(ctx, data).rows[0].unread, true);
  delete data[0].error;
  data[0].entries.push(entry("B", 200));
  const complete = model.memoryIndex(ctx, data);
  assert.deepEqual(complete.rows.filter((r) => r.unread).map((r) => r.title), ["Test A"]);
  data[0].entries.push(entry("C", 300));
  assert.deepEqual(model.memoryIndex(ctx, data).rows.filter((r) => r.unread).map((r) => r.title), ["Test C", "Test A"]);
});

test("pin pages preserve drafts, filters, details and scroll through tab switches and dock remounts", async (t) => {
  const { messages, panels, show, host, api, actions } = dock(t);
  const formatted = { ...first, text: "# Heading\n- **Test**\n" + "x".repeat(450) + "\n## End" };
  messages.push(formatted);
  show("tasks");
  assert.equal(host.find("Close panel"), undefined);
  panels.track(formatted);
  assert.equal(host.find("h2").textContent, "Heading");
  assert.equal(host.find("strong").textContent, "Test");
  assert.equal(host.find("h3").textContent, "End");
  const field = host.find("input");
  field.value = "My draft";
  field.dispatchEvent(new Event("input"));
  host.find("mta-p-select").click();
  host.find("mta-p-content").scrollTop = 110;
  show("memory");
  await Promise.resolve();
  assert.equal(host.find("Close panel"), undefined);
  assert.equal(getEventListeners(window, "focus").length, 1);
  host.find("Updated").click();
  host.find("Test changed").click();
  panels.suspend();
  assert.equal(host.children.length, 0);
  // Collapsing the dock leaves the agent's single notification observer active.
  assert.equal(getEventListeners(window, "focus").length, 1);
  assert.equal(getEventListeners(document, "visibilitychange").length, 1);
  show("tasks");
  assert.equal(host.find("input").value, "My draft");
  assert.equal(host.find("mta-p-select").value, "ask");
  assert.equal(host.find("mta-p-content").scrollTop, 110);
  api.locale = () => "zh";
  show("memory");
  await Promise.resolve();
  assert.match(host.textContent, /记忆详情/);
  host.find("返回列表").click();
  assert.equal(host.find("已更新")["aria-pressed"], "true");
  assert.deepEqual(actions, []);
});

test("failing to save a stop keeps the original task available", () => {
  const { api, model, ctx } = fixture();
  const task = model.change(ctx, input, "create", first);
  api.taskChanged = () => { throw Error("quota"); };
  assert.throws(() => model.change(ctx, task, "remove"), /quota/);
  assert.deepEqual(model.tasks(ctx), [task]);
});

test("footer Track offers the previous three cards, without changing bookmarks, versions or the New task form", async t => {
  const { api, ctx, model, messages, host, panels, show, actions } = dock(t);
  const journal = require("../src/agents/journal.cjs");
  ctx.agent.environmentId = ctx.environmentId;
  const bridge = require("../src/agents/bridge.cjs").createBridge(api, { defaults: {} }, journal);
  api.taskHistory = bridge;
  api.taskChanged = bridge.record;
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const enter = async () => { host.find("Track latest reply").click(); await settle(); };
  messages.push(first, second);
  show("tasks");
  await enter();
  assert.ok(host.find("Task name") || host.find("input"));
  host.find("Cancel").click();
  const task = model.change(ctx, input, "create", first);
  const now = Date.now();
  const candidates = Array.from({ length: 4 }, (_, i) => ({ ...task, id: String(i), title: "Draft " + i,
    updatedAt: now + i }));
  for (const row of candidates) api.taskChanged(ctx, row, null);
  show("tasks");
  await enter();
  const menu = host.find("mta-p-track-menu");
  assert.equal(menu.getAttribute("role"), "menu");
  assert.ok(menu.find("New task…") && menu.find("mta-p-vtag"));
  const choices = menu.querySelectorAll(".mta-p-track-option");
  assert.equal(choices.length, 4);
  assert.match(choices[1].title, /Draft 3 · v1/);
  assert.match(choices[3].title, /Draft 1 · v1/);
  assert.equal(document.activeElement, choices[0]);
  const key = key => menu.dispatchEvent(Object.assign(new Event("keydown"), { key }));
  key("ArrowUp");
  assert.equal(document.activeElement, choices[3]);
  key("Escape");
  assert.equal(host.find("mta-p-track-menu"), undefined);
  assert.equal(document.activeElement, host.find("Track latest reply"));
  await enter();
  host.find("New task…").click();
  await settle();
  assert.equal(host.find("input").value, ctx.thread.title);
  assert.match(host.textContent, /Link this reply to/);
  assert.match(host.textContent, /Second response/);
  host.find("Cancel").click();
  await panels.track(second);
  assert.ok(host.find("input"));
  assert.equal(host.find("mta-p-track-menu"), undefined);
  host.find("Cancel").click();
  await enter();
  host.find("mta-p-track-menu").querySelectorAll(".mta-p-track-option")[1].click();
  await settle();
  const restored = model.tasks(ctx).find(t => t.id === "3");
  assert.deepEqual(restored.versions, task.versions);
  assert.ok(!model.alreadyLinked(ctx, second));
  assert.ok(host.find("Back to list"));
  assert.match(host.textContent, /Draft 3/);
  assert.deepEqual(actions, []);
  host.find("Back to list").click();
  await enter();
  panels.suspend();
  assert.equal(getEventListeners(document, "pointerdown").length, 0);
  assert.equal(getEventListeners(document, "focusin").length, 0);
});

test("first Track click survives a simultaneous store refresh and rejects a detached menu button", async t => {
  const { api, ctx, panels, show, host, actions } = dock(t);
  let version = 1;
  api.taskHistory = {
    version: () => version, release() {},
    async stopped() {
      version++;
      show("tasks");
      return [{ id: "old", title: "Old", threadId: ctx.thread.id, stoppedAt: 123, versions: [] }];
    },
    resume() { assert.fail("A detached button cannot restore anything"); },
  };
  show("tasks");
  host.find("Track task").click();
  await new Promise(resolve => setImmediate(resolve));
  const option = host.find("mta-p-track-menu").querySelectorAll(".mta-p-track-option")[1];
  assert.doesNotMatch(option.title, /v0/);
  document.dispatchEvent(new Event("pointerdown"));
  assert.equal(host.find("mta-p-track-menu"), undefined);
  option.click();
  assert.deepEqual(actions, []);
  panels.suspend();
});

test("Track recovers from an unreadable menu, ignores a late lookup and keeps explicit bookmarks direct", async t => {
  const { api, ctx, panels, show, host, actions, messages } = dock(t);
  let lookups = 0, finish;
  api.taskHistory = {
    version: () => 1, release() {}, history: async () => [],
    async stopped() {
      if (++lookups === 1) throw Error("unavailable");
      return new Promise(resolve => { finish = resolve; });
    },
  };
  show("tasks");
  host.find("Track task").click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions, ["unavailable"]);
  assert.ok(host.find("input"));
  host.find("Cancel").click();
  host.find("Track task").click();
  ctx.thread.id = "different";
  show("tasks");
  finish([]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.find("input"), undefined);
  ctx.thread.id = "chat";
  messages.push(first);
  show("tasks");
  await panels.track(first);
  assert.equal(lookups, 2);
  assert.ok(host.find("input"));
});

// Exercise the same chat boundary as the sidebar and a card's openThread.
// React may unmount the previous host either before or after route sync.
function routedDock(f) {
  const { api, panels, ctx, host } = f;
  const { createSurfaceState } = require("../src/agents/surfaces.cjs");
  const other = { ...ctx.thread, id: "other", title: "Other chat" };
  const rows = [ctx.thread, other];
  let current, cleanup;
  api.current = () => current;
  api.locale = () => "en";
  const state = createSurfaceState(api, { right: { getState: () => ({ show() {} }) } }, panels);
  const mount = () => { cleanup = state.mount({ ...state.get(), node: host, obscuresChat: false }); };
  function visit(thread, extra, late = false) {
    const release = cleanup;
    if (!late) release?.();
    current = thread && { ...ctx, threads: rows, thread, ...extra };
    state.sync(current);
    if (thread) mount();
    if (late) release?.();
  }
  api.openThread = async id => visit(rows.find(row => row.id === id), {}, true);
  function pin(kind) {
    cleanup?.();
    state.show(kind);
    mount();
  }
  visit(ctx.thread);
  return { ...f, visit, pin, other, state };
}

test("an Agent task list follows a card jump, rebinds its footer and never reuses a tracking draft", async t => {
  const f = dock(t);
  const card = f.model.change(f.ctx, input, "create");
  const { host, other, visit, ctx, actions, panels } = routedDock(f);
  visit(other);
  host.find("Working").click();
  const list = host.find("mta-p-content");
  list.scrollTop = 112;
  list.dispatchEvent(new Event("scroll"));
  // A removed host can report zero before the layout-effect cleanup.
  list.getClientRects = () => [];
  list.scrollTop = 0;
  host.find("mta-p-card-chat").click();
  await Promise.resolve();
  assert.equal(host.find("Working")["aria-pressed"], "true");
  assert.equal(host.find("mta-p-content").scrollTop, 112);
  assert.match(host.find("footer").textContent, /Friday checks/);
  assert.deepEqual(actions, []);
  panels.track();
  host.find("input").value = "Never share this draft";
  host.find("input").dispatchEvent(new Event("input"));
  visit(other);
  assert(!host.find("input"));
  assert(host.find(card.title));
  assert.match(host.find("footer").textContent, /Other chat/);
  assert.equal(host.find("mta-p-content").scrollTop, 112);
  visit(ctx.thread);
  assert(!host.find("input"));
  assert.equal(f.model.tasks(ctx).length, 1);
});

test("manual navigation keeps the task, round, reply and list positions, not an acceptance", async t => {
  const f = pagedHistory(t);
  f.messages.push(...f.replies);
  const { ctx, host, other, state, visit, actions, model, listeners } = routedDock(f);
  host.find("mta-p-content").scrollTop = 213;
  host.find(input.title).click();
  host.find("Show earlier rounds").click();
  host.find("Round 14").click();
  host.find("Previous versions").click();
  host.find("Read reply v13").click();
  host.find("Accept task…").click();
  const staleAccept = host.find("Accept and close");
  assert(staleAccept);
  host.find("mta-p-content").scrollTop = 358;
  visit(other, {}, true);
  assert(!host.find("Accept and close"));
  staleAccept.click();
  assert.notEqual(model.tasks(ctx)[0].state, "done");
  assert.equal(host.find("mta-p-content").scrollTop, 358);
  assert.equal(host.find("Round 14")["aria-expanded"], "true");
  assert.equal(host.find("Read reply v13")["aria-expanded"], "true");
  assert(host.find("Reference in “Other chat”"));
  host.find("Open original chat").click();
  await Promise.resolve();
  assert.equal(state.get().key, "local:chat");
  assert(!host.find("Reference in “Other chat”"));
  assert.equal(host.find("mta-p-content").scrollTop, 358);
  assert.equal(host.find("Round 14")["aria-expanded"], "true");
  assert.equal(host.find("Read reply v13")["aria-expanded"], "true");
  assert.deepEqual(actions, []);
  host.find("Back to list").click();
  assert.equal(host.find("mta-p-content").scrollTop, 213);
  assert.equal(listeners.size, 0);
});

test("a short loading placeholder cannot take the scroll anchor from the arriving reply or the user", t => {
  const f = dock(t);
  f.messages.push(first);
  f.model.change(f.ctx, input, "create", first);
  let pending = false, measured;
  f.api.taskReplies = { release() {}, select() {}, find() {}, version: 0, state: () => pending ? "loading" : "found" };
  globalThis.ResizeObserver = class {
    constructor(resize) { measured = () => resize([]); }
    observe() {}
    disconnect() {}
  };
  t.after(() => { delete globalThis.ResizeObserver; });
  const { ctx, api, state, visit, host, other } = routedDock(f);
  const make = document.createElement;
  document.createElement = tag => {
    const element = make(tag);
    let offset = 0;
    Object.defineProperty(element, "scrollTop", {
      get: () => offset,
      set: value => { offset = pending ? Math.min(value, 60) : value; },
    });
    return element;
  };
  host.find(input.title).click();
  const content = () => host.find("mta-p-content");
  content().scrollTop = 310;
  function navigate(thread) {
    pending = true;
    f.messages.length = 0;
    visit(thread);
    assert.equal(content().scrollTop, 60);
  }
  function finish() {
    pending = false;
    f.messages.push(first);
    api.taskReplies.version++;
    state.sync(api.current());
  }
  navigate(other);
  finish();
  content().scrollTop += 40; // Native scroll anchoring as the toggle appears.
  measured();
  assert.equal(content().scrollTop, 310);
  navigate(ctx.thread);
  content().dispatchEvent(new Event("wheel"));
  content().scrollTop = 17;
  finish();
  assert.equal(content().scrollTop, 17);
  content().dispatchEvent(new Event("wheel"));
  content().scrollTop = 29;
  measured();
  assert.equal(content().scrollTop, 29);
});

test("recent and archived pages survive switching pins and threads but ignore obsolete archive reads", async t => {
  const f = dock(t);
  const requests = [];
  f.api.taskHistory = { release() {}, version: () => 1,
    history: () => new Promise(resolve => requests.push(resolve)) };
  const { host, visit, pin, ctx, other } = routedDock(f);
  host.find("Accepted").click();
  pin("memory");
  visit(other);
  pin("tasks");
  assert.equal(host.find("Accepted")["aria-pressed"], "true");
  host.find("Archived tasks").click();
  visit(ctx.thread);
  const task = { id: "old", title: "Archived delivery", state: "done", updatedAt: 2, closedAt: 2,
    threadId: "closed", threadTitle: "Past", versions: [{ id: "m", rev: "r", at: 1, acceptedAt: 2 }] };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  requests[1]([task]);
  await settle();
  const field = host.find("input"), content = host.find("mta-p-content");
  content.querySelector = () => content.find("mta-p-results");
  field.value = "delivery";
  field.dispatchEvent(new Event("input"));
  content.scrollTop = 87;
  visit(other);
  requests[0]([]);
  await settle();
  assert.match(host.textContent, /Loading archived/);
  requests[2]([task]);
  await settle();
  assert.equal(host.find("input").value, "delivery");
  assert(host.find(task.title));
  assert.equal(host.find("mta-p-content").scrollTop, 87);
});

test("Memory shares a source, search and reading position only inside the same Agent and account", async t => {
  const f = dock(t);
  let scans = 0;
  f.api.memories = async () => { scans++; return sources; };
  const { host, ctx, visit, pin, other, state } = routedDock(f);
  pin("memory");
  await Promise.resolve();
  host.find("Updated").click();
  host.find("D:/App").click();
  const field = host.find("input"), content = host.find("mta-p-content");
  content.querySelector = () => content.find("mta-p-results");
  field.value = "changed";
  field.dispatchEvent(new Event("input"));
  content.scrollTop = 55;
  host.find("Test changed").click();
  host.find("mta-p-content").scrollTop = 62;
  visit(other);
  assert.equal(scans, 1);
  assert.match(host.find("footer").textContent, /Other chat/);
  assert.equal(host.find("mta-p-content").scrollTop, 62);
  host.find("Back to list").click();
  assert.equal(host.find("input").value, "changed");
  assert.equal(host.find("mta-p-content").scrollTop, 55);
  assert(host.find("Reference in Other chat"));
  visit(null);
  assert.equal(state.get(), null);
  assert.equal(host.children.length, 0);
  assert.equal(getEventListeners(window, "focus").length, 0);
  visit(ctx.thread, { agent: { ...ctx.agent, id: "second" } });
  assert.equal(state.get().kind, "tasks");
  pin("memory");
  await Promise.resolve();
  assert(!host.find("input"));
  visit(ctx.thread);
  await Promise.resolve();
  assert.equal(host.find("input").value, "changed");
  host.find("Back to recent memories").click();
  assert.equal(host.find("Updated")["aria-pressed"], "true");
  host.find("D:/App").click();
  visit(other, { memoryAccount: "new login" });
  await Promise.resolve();
  assert(!host.find("input"));
  assert.equal(host.find("Just learned")["aria-pressed"], "true");
  host.find("Updated").click();
  visit({ ...ctx.thread, provider: "codex" });
  await Promise.resolve();
  assert.equal(host.find("Just learned")["aria-pressed"], "true");
  assert.equal(getEventListeners(window, "focus").length, 1);
  assert.equal(getEventListeners(window, "storage").length, 1);
});

test("suspended state is scoped to the environment, agent, chat and provider instance", (t) => {
  const { ctx, panels, host, show } = dock(t);
  for (const change of [
    () => { ctx.thread.id = "chat2"; },
    () => { ctx.thread.instanceId = "work"; },
    () => { ctx.thread.provider = "codex"; },
    () => { ctx.agent.id = "new-agent"; },
    () => { ctx.environmentId = "remote"; },
    () => panels.destroy(),
  ]) {
    show("tasks");
    panels.track();
    assert.ok(host.find("input"));
    panels.suspend();
    change();
    show("tasks");
    assert.equal(host.find("input"), undefined);
  }
});

test("late memory reads and stale reply actions cannot change the new page", async (t) => {
  const { host, ctx, show, panels, storage, api, messages, actions } = dock(t);
  let finish, signal;
  api.memories = (readSignal) => new Promise((resolve) => { finish = resolve; signal = readSignal; });
  show("memory");
  const resolvePrevious = finish;
  const previousSignal = signal;
  ctx.thread.instanceId = "other";
  show("tasks");
  assert.ok(previousSignal.aborted);
  resolvePrevious(sources);
  await Promise.resolve();
  assert.equal(storage.size, 0);
  assert.ok(host.find("Inbox"));
  messages.push(first);
  panels.track(first);
  messages[0] = { ...first, text: "Edited" };
  host.find("form").dispatchEvent(new Event("submit"));
  assert.match(actions[0], /reply changed/);
  assert.equal(storage.size, 0);
});

test("rapid tab switches share one memory scan and render a formatted excerpt once", async (t) => {
  const { host, show, api } = dock(t);
  const title = "Use **one** environment.";
  const result = [{ ...sources[0], entries: [entry("guide", 1234, { title, body: title })] }];
  let reads = 0;
  api.memories = async () => { reads++; return result; };
  show("memory");
  show("tasks");
  show("memory");
  await Promise.resolve();
  assert.equal(reads, 1);
  assert.equal(host.find("strong").textContent, "one");
  host.find(title).click();
  assert.equal(host.textContent.split("Use one environment.").length, 2);
  assert.equal(host.find("strong").textContent, "one");
});

test("the document reader hands off to Files and ignores a delayed action from an inactive tab", async (t) => {
  const { host, show, api, actions } = dock(t);
  api.edit = async () => {};
  api.reference = async () => {};
  show("instructions");
  await Promise.resolve();
  assert.equal(host.find("Close panel"), undefined);
  host.find("Edit").click();
  await Promise.resolve();
  host.find("Reference").click();
  await Promise.resolve();
  host.find("Edit").click();
  show("tasks");
  await Promise.resolve();
  assert.deepEqual(actions, ["edit", "chat"]);
});

test("edits with stale native dates enter the recent five exactly once and keep their native date in Sources", t => {
  const { api, model, ctx } = fixture();
  const start = Date.UTC(2026, 11, 10);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const entries = Array.from({ length: 7 }, (_, i) => entry(String(i), start - 7000 + i, { createdAt: start - 9000 }));
  const data = [{ ...sources[0], entries }];
  const updates = index => index.list({ modified: true });
  assert.equal(updates(model.memoryIndex(ctx, data))[6].title, "Test 0");
  entries[0].body = "edited without bumping the file date";
  const changed = model.memoryIndex(ctx, data);
  const first = updates(changed)[0];
  assert.equal(first.title, "Test 0");
  assert.equal(first.unread, true);
  assert.equal(first.recentAt, start);
  assert.equal(changed.list({ group: "D:/Home" }).at(-1).at, entries[0].updatedAt);
  changed.markRead(first);
  t.mock.timers.tick(90000);
  const refresh = () => createPanelModel(api).memoryIndex(ctx, data);
  assert.equal(updates(refresh())[0].recentAt, start);
  assert.equal(updates(refresh())[0].unread, false);
  entries[1].body = "a later change";
  const next = updates(refresh());
  assert.deepEqual(next.slice(0, 2).map(r => r.title), ["Test 1", "Test 0"]);
  assert.equal(next[0].recentAt, start + 90000);
  assert.equal(next[1].recentAt, start);
  assert.equal(next.filter(r => r.unread).length, 1);
});

test("category batches isolate source, new vs updated, versions and later individual reads", () => {
  const { ctx, model } = fixture();
  const data = sources.slice(0, 2).map((s, i) => ({ ...s, entries: [entry("edit-" + i, 100)] }));
  const scan = () => model.memoryIndex(ctx, data);
  scan();
  for (const [i, source] of data.entries()) {
    source.entries[0].body += " changed";
    source.entries.push(entry("new-" + i, 200));
  }
  let index = scan();
  const unread = (modified) => scan().list({ modified }).filter(r => r.unread).map(r => r.title);
  assert.ok(index.hasUnread(null, true) && index.hasUnread(null, false));
  const undoNew = index.markAllRead(null, false);
  assert.equal(index.hasUnread(null, false), false);
  assert.equal(index.hasUnread(null, true), true);
  assert.deepEqual(unread(true), ["Test edit-0", "Test edit-1"]);
  assert.equal(index.markAllRead(null, false), null);
  const undoEdited = index.markAllRead(null, true);
  assert.equal(index.hasUnread(), false);
  index = scan();
  index.markRead(index.list({})[0]);
  data[0].entries[0].body = "newer revision while Undo is visible";
  data[1].entries.push(entry("next", 300));
  assert.deepEqual(unread(true), ["Test edit-0"]);
  undoNew();
  assert.deepEqual(unread(false), ["Test next", "Test new-1"]);
  assert.deepEqual(unread(true), ["Test edit-0"]);
  undoEdited();
  assert.deepEqual(unread(true), ["Test edit-0", "Test edit-1"]);
  assert.deepEqual(unread(false), ["Test next", "Test new-1"]);
});

test("visible task subscriptions and incoming cards refresh the list without interrupting the tab slide", t => {
  const activity = { version: 0, sync() {}, read() {} };
  const { host, show, actions, ctx, model } = dock(t, activity);
  window.matchMedia = () => ({ matches: false });
  const moves = [];
  const element = host.constructor.prototype;
  element.getBoundingClientRect = function () {
    return { left: this.parentNode.title === "Working" ? 100 : 0, width: 100 };
  };
  element.animate = function () { moves.push(this); };
  show("tasks");
  host.find("Working").dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
  const active = () => host.find("Working").find("mta-p-indicator");
  assert.equal(moves.length, 1);
  assert.ok(moves[0] === active());
  // Newly visible cards change the set of watched chats on the next frame.
  activity.version++;
  show("tasks");
  assert.ok(moves[0] === active(), "the subscription refresh detached the animated highlight");
  model.change(ctx, input, "create");
  show("tasks");
  assert.ok(host.find(input.title));
  assert.ok(moves[0] === active(), "the new task detached the animated highlight");
  assert.equal(moves.length, 1);
  assert.deepEqual(actions, []);
});

test("task and memory highlights retarget from the current position and skip keyboard or reduced motion", async t => {
  const { host, show, actions } = dock(t);
  let reduced = false;
  window.matchMedia = () => ({ matches: reduced });
  for (const [kind, first, last] of [["tasks", "Inbox", "Accepted"], ["memory", "Just learned", "Updated"]]) {
    show(kind);
    await Promise.resolve();
    const content = host.find("mta-p-content");
    const moves = [];
    const element = host.constructor.prototype;
    element.getBoundingClientRect = function () {
      const end = this.parentNode.title === last;
      return this.live || (end ? { left: 200, width: 80 } : { left: 20, width: 100 });
    };
    element.animate = frames => moves.push(frames[0].transform);
    const choose = (name, detail = 1) => host.find(name).dispatchEvent(Object.assign(new Event("click"), { detail }));
    choose(last);
    content.find("mta-p-indicator").live = { left: 90, width: 95 };
    choose(first);
    assert.deepEqual(moves, ["translateX(-180px) scaleX(1.25)", "translateX(70px) scaleX(0.95)"]);
    choose(last, 0);
    reduced = true;
    choose(first);
    reduced = false;
    assert.equal(moves.length, 2);
    assert.equal(host.find(first)["aria-pressed"], "true");
    assert.equal(content.querySelectorAll(".mta-p-indicator").length, 1);
    assert.deepEqual(actions, []);
  }
});

test("mixed memory sources filter notices, keep both kinds inside, and update the pin without a rescan", async t => {
  const { api, ctx, panels, host, show } = dock(t);
  const data = sources.slice(0, 3).map(({ name, path }) => ({ name, path, entries: [] }));
  data[0].entries.push(entry("existing", 100));
  data[1].entries.push(entry("app", 100));
  let reads = 0, undo, action;
  const changes = [];
  api.changed = () => changes.push(panels.observe(ctx));
  api.memories = async () => { reads++; return data; };
  api.popup = async (_, trigger, agent, items) => { action = items[0]; };
  api.undoNotice = (_, run) => { undo = run; };
  const tag = source => host.find(source).find("mta-p-fresh")?.textContent;
  const dot = item => host.find(item).find("mta-p-dot")?.getAttribute("data-change");
  show("memory");
  await Promise.resolve();
  data[0].entries[0].body = data[1].entries[0].body = "edited";
  data[0].entries.push(entry("new", 200));
  data[2].entries.push(entry("lib", 300));
  host.find("Refresh Memory").click();
  await Promise.resolve();
  const paths = data.map(s => s.path);
  assert.equal(panels.observe(ctx), "new");
  assert.equal(dot("Just learned"), "new");
  assert.equal(dot("Updated"), "updated");
  assert.equal(dot("Test new"), "new");
  assert.deepEqual(paths.map(tag), ["New", undefined, "New"]);
  host.find("Updated").click();
  assert.deepEqual(paths.map(tag), ["Updated", "Updated", undefined]);
  assert.equal(dot("D:/Home"), "updated");
  assert.equal(dot("Test existing"), "updated");
  host.find("D:/Home").click();
  assert.equal(dot("Test new"), "new");
  assert.equal(dot("Test existing"), "updated");
  host.find("Back to recent memories").click();
  host.find("D:/Home").dispatchEvent(new Event("contextmenu"));
  assert.equal(action.label, "Mark updates as read");
  action.run();
  assert.deepEqual(paths.map(tag), [undefined, "Updated", undefined]);
  host.find("Just learned").click();
  assert.deepEqual(paths.map(tag), ["New", undefined, "New"]);
  undo();
  host.find("Just learned").dispatchEvent(new Event("contextmenu"));
  action.run();
  assert.equal(panels.observe(ctx), "updated");
  assert.deepEqual(paths.map(tag), [undefined, undefined, undefined]);
  undo();
  assert.equal(panels.observe(ctx), "new");
  assert.deepEqual(changes, ["new", "updated", "new"]);
  assert.equal(reads, 2);
});

test("each recent tab stays at five, with independent dots and an inbox only for unread rows outside the preview", async t => {
  const { api, host, panels, show, ctx } = dock(t);
  const entries = Array.from({ length: 7 }, (_, i) => entry("old-" + i, 100 + i));
  api.memories = async () => [{ ...sources[0], entries }];
  const fresh = () => host.find("Just learned");
  const updates = () => host.find("Updated");
  const dot = tab => !!tab().find("mta-p-dot");
  const titles = () => host.find("mta-p-results").children.filter(el => el.find("mta-p-item"))
    .map(el => el.find("mta-p-item").title);
  const more = n => host.find("View all unread (" + n + ")");
  const refresh = async () => { host.find("Refresh Memory").click(); await Promise.resolve(); };
  show("memory");
  await Promise.resolve();
  assert.equal(titles().length, 5);
  assert.equal(host.find("Show more"), undefined);
  assert.doesNotMatch(host.textContent, /View all unread/);
  assert.ok(!dot(fresh) && !dot(updates));
  entries.forEach(e => { e.body += " edited"; });
  entries.push(...Array.from({ length: 8 }, (_, i) => entry("fresh-" + i, 300 + i)));
  await refresh();
  const preview = titles();
  assert.deepEqual(preview, [7, 6, 5, 4, 3].map(i => "Test fresh-" + i));
  assert.ok(more(8) && dot(fresh) && dot(updates));
  updates().click();
  assert.deepEqual(titles(), [6, 5, 4, 3, 2].map(i => "Test old-" + i));
  assert.ok(more(7) && dot(fresh) && dot(updates));
  more(7).click();
  assert.equal(titles().length, 7);
  assert.ok(titles().every(name => name.includes("old-")));
  assert.ok(!host.find("mta-p-sources"));
  host.find("Back to recent memories").click();
  assert.ok(more(7) && dot(updates));
  fresh().click();
  for (const name of preview) {
    host.find(name).click();
    host.find("Back to list").click();
    assert.deepEqual(titles(), preview);
  }
  assert.ok(more(3) && dot(fresh));
  more(3).click();
  assert.deepEqual(titles(), [2, 1, 0].map(i => "Test fresh-" + i));
  host.find("Test fresh-2").click();
  panels.suspend();
  show("tasks");
  show("memory");
  host.find("Back to list").click();
  assert.deepEqual(titles(), ["Test fresh-1", "Test fresh-0"]);
  for (const i of [1, 0]) {
    host.find("Test fresh-" + i).click();
    host.find("Back to list").click();
  }
  assert.deepEqual(titles(), preview);
  assert.ok(!dot(fresh) && dot(updates) && panels.observe(ctx));
  assert.doesNotMatch(host.textContent, /View all unread/);
  updates().click();
  more(7).click();
  for (const i of [0, 1]) {
    host.find("Test old-" + i).click();
    host.find("Back to list").click();
  }
  host.find("Back to recent memories").click();
  assert.ok(dot(updates));
  assert.doesNotMatch(host.textContent, /View all unread/);
  assert.equal(titles().length, 5);
  host.find("D:/Home").click();
  assert.equal(titles().length, 15);
  host.find("Back to recent memories").click();
  assert.equal(updates()["aria-pressed"], "true");
});

test("right-click or keyboard marks only the requested category, including hidden rows, with scoped Undo", async t => {
  const { api, ctx, panels, host, show } = dock(t);
  let action, undo, title, locale = "en";
  const entries = Array.from({ length: 7 }, (_, i) => entry("base-" + i, 500 + i));
  api.locale = () => locale;
  api.memories = async () => [{ ...sources[0], entries }];
  api.popup = async (_, trigger, agent, items) => { action = items[0]; };
  api.undoNotice = (message, run) => { title = message; undo = run; };
  const menu = (tab, keyboard = false) => {
    const event = keyboard ? Object.assign(new Event("keydown", { cancelable: true }), { key: "F10", shiftKey: true }) :
      new Event("contextmenu", { cancelable: true });
    host.find(tab).dispatchEvent(event);
    assert.ok(event.defaultPrevented);
    return action;
  };
  show("memory");
  await Promise.resolve();
  assert.ok(menu("Updated").disabled);
  for (let i = 0; i < 7; i++) {
    entries[i].body = "changed";
    entries.push(entry("incoming-" + i, 700 + i));
  }
  host.find("Refresh Memory").click();
  await Promise.resolve();
  menu("Updated").run();
  assert.equal(title, "Memories marked as read");
  assert.ok(menu("Updated").disabled);
  assert.equal(host.find("Just learned")["aria-pressed"], "true");
  assert.ok(host.find("Just learned").find("mta-p-dot") && panels.observe(ctx));
  assert.equal(host.find("Updated").find("mta-p-dot"), undefined);
  assert.ok(host.find("View all unread (7)"));
  undo();
  assert.ok(host.find("Updated").find("mta-p-dot"));
  panels.suspend();
  locale = "zh";
  show("memory");
  const fresh = menu("最近新增", true);
  assert.equal(fresh.label, "全部标为已读");
  fresh.run();
  assert.ok(menu("最近新增").disabled);
  assert.equal(title, "记忆已标为已读");
  assert.ok(panels.observe(ctx));
  host.find("已更新").click();
  host.find("查看全部未读（7）").click();
  assert.ok(host.find("未读更新"));
  host.find("返回最近的记忆").click();
  menu("已更新").run();
  assert.equal(panels.observe(ctx), false);
  undo();
  assert.ok(panels.observe(ctx));
  assert.equal(host.find("最近新增").find("mta-p-dot"), undefined);
  assert.ok(host.find("查看全部未读（7）"));
  const pending = menu("已更新");
  ctx.memoryAccount = "different profile";
  panels.observe(ctx);
  pending.run();
  await Promise.resolve();
  assert.equal(panels.observe(ctx), false);
  delete ctx.memoryAccount;
  panels.observe(ctx);
  await Promise.resolve();
  assert.equal(panels.observe(ctx), "updated");
});

test("a failed @ or a delayed reference to an earlier version leaves the current unread dot intact", async t => {
  const { api, host, panels, show, ctx, actions } = dock(t);
  const entries = [entry("guide", 100)];
  api.memories = async () => [{ ...sources[0], entries }];
  show("memory");
  await Promise.resolve();
  const change = async text => {
    entries[0].body = text;
    host.find("Refresh Memory").click();
    await Promise.resolve();
  };
  await change("first update");
  host.find("Updated").click();
  api.reference = async () => { throw Error("Composer unavailable"); };
  host.find("Reference in Friday checks").click();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(actions.includes("Composer unavailable"));
  assert.ok(host.find("Updated").find("mta-p-dot") && panels.observe(ctx));
  let finish;
  api.reference = () => new Promise(resolve => { finish = resolve; });
  host.find("Reference in Friday checks").click();
  const before = Date.now;
  t.mock.method(Date, "now", () => before() + 70000);
  entries[0].body = "second update";
  window.dispatchEvent(new Event("focus"));
  await Promise.resolve();
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(host.find("Updated").find("mta-p-dot") && panels.observe(ctx));
  api.reference = async () => {};
  host.find("Reference in Friday checks").click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panels.observe(ctx), false);
});

test("Home coalesces live memory writes, refreshes once more after the run and releases the watcher", async t => {
  const { api, ctx, panels } = dock(t);
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1800000000000 });
  const probes = [];
  let push, closed = 0;
  ctx.thread.latestRun = { runId: "working", status: "running" };
  api.watchMemoryWrites = (thread, callback) => {
    assert.equal(thread.id, ctx.thread.id);
    push = callback;
    return () => { closed++; };
  };
  api.memories = async (_, target, probe) => {
    probes.push(probe);
    return structuredClone(sources);
  };
  panels.observe(ctx);
  await Promise.resolve();
  push(["one"]);
  push(["two"]);
  t.mock.timers.tick(1799);
  assert.equal(probes.length, 1);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual([...probes[1].changed], ["one", "two"]);
  ctx.thread.latestRun.status = "completed";
  panels.observe(ctx);
  t.mock.timers.tick(1800);
  await Promise.resolve();
  assert.equal(closed, 1);
  assert.equal(probes.length, 3);
  panels.observe(null);
  t.mock.timers.tick(60000);
  assert.equal(probes.length, 3);
  assert.equal(closed, 1);
});

function homeDock(t) {
  const f = dock(t);
  const { ctx, api, panels, show, host } = f;
  Object.assign(ctx.agent, { environmentId: ctx.environmentId, projectId: "home", chats: ["chat", "old"], folders: [] });
  ctx.threads = [ctx.thread, { id: "old", title: "Old topic" }];
  let notify;
  const state = { view: { updated: "first", rules: [], jobs: [], history: [] }, guard: "scope" };
  const calls = [];
  const runtime = {
    state: () => state, available: () => !state.offline,
    observe: () => calls.push("observe"),
    permissions: agent => calls.push(["permissions", agent.id]),
    act: async (_, message) => calls.push(message),
    report: async (_, id, offset) => { calls.push(["report", id, offset]); return { text: "full text", next: null }; },
    page: async (_, ...params) => { calls.push(params); return []; },
  };
  Object.assign(api, {
    locale: () => "en",
    openThread: id => calls.push(["chat", id]), openSource: (...args) => calls.push(["source", ...args]),
    openTasks: async (_, target) => panels.openWork(target),
    reference: (...args) => calls.push(["reference", ...args]),
  });
  const home = require("../src/agents/home.cjs").createHome(api, {}, {
    createHomeRuntime(_, __, ___, changed) { notify = changed; return runtime; },
  });
  let version = 0;
  function update(view, revoke = false) {
    state.view = view ? { ...state.view, ...view, updated: ++version } : null;
    notify(ctx.agent, state, revoke);
    show("tasks");
  }
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); show("tasks"); };
  const action = name => host.querySelectorAll("[data-mta-branch]").find(el => el["data-action"] === name);
  const rule = {
    id: "rule", state: "draft", revision: 2, digest: "safe-digest", origin: { thread: "old" },
    config: { title: "Daily checks", project: "tasks", name: "Checks", path: "D:/Checks",
      engine: "workflow", trigger: "daily", time: "09:00", weekdays: [1, 3, 5], readerName: "local-records",
      access: "Read only reports/*.csv", delivery: "report",
      reader: "async function read({cwd}) {\n  // </pre><img src=x>\n  return {events: []};\n}" },
  };
  const job = {
    id: "job", ruleId: rule.id, origin: rule.origin, revision: 2, version: 4, state: "completed",
    at: Date.now(), title: rule.config.title, name: rule.config.name, engine: "workflow", delivery: "report",
    workflowRun: "run45", reply: { id: "reply", rev: 7, summary: "Program report", truncated: true },
  };
  return { ...f, home, state, runtime, update, calls, action, settle, rule, job };
}

test("ordinary chats keep the T3 composer clear and add neither task records nor extra requests", t => {
  const { ctx, home, host, calls, storage, show } = homeDock(t);
  home.sync(ctx, [[ctx.agent, ctx.threads]]);
  show("tasks");
  assert.deepEqual(calls, ["observe"]);
  assert.equal(storage.size, 0);
  assert.equal(host.find("dialog"), undefined);
  assert.doesNotMatch(host.textContent, /GitLab|Work & rules|undefined/);
});

test("one task owns the proposal, requests and retries across Home chats without changing saved deliveries", t => {
  const { ctx, model, messages, panels, host, rule, job, update, storage, api } = homeDock(t);
  messages.push(first, second);
  const task = model.change(ctx, model.change(ctx, input, "create", first), "link", second);
  const before = model.tasks(ctx);
  rule.config.taskId = task.id;
  update({ rules: [rule], jobs: [job, { ...job, id: "retry", request: "stop", state: "running" }] });
  assert.equal(panels.count(), 1);
  assert.equal(host.find("Inbox")["aria-label"], "Inbox (1)");
  assert.equal(host.find("Working")["aria-label"], "Working (0)");
  assert.equal(host.querySelectorAll(".mta-p-record").length, 1);
  host.find(task.title).click();
  assert.ok(host.find("Previous versions"));
  assert.match(host.textContent, /Workflow · Daily checks · v2/);
  assert.match(host.textContent, /Requested · stop/);
  assert.ok(!host.find("dialog"));
  assert.deepEqual(model.tasks(ctx), before);
  assert.doesNotMatch(JSON.stringify([...storage]), /local-records|Program report|safe-digest/);
  api.locale = () => "zh";
  update({ rules: [{ ...rule, state: "enabled", trusted: true }], jobs: [job] });
  assert.equal(panels.count(), 0);
  assert.match(host.textContent, /工作流 · Daily checks · v2/);
  assert.match(host.textContent, /Program report/);
  assert.deepEqual(model.tasks(ctx), before);
});

test("Workflow requires a full inert preview, explicit trust and a fresh confirmed enable for the exact revision", async t => {
  const { update, host, calls, action, rule, settle, panels, storage } = homeDock(t);
  rule.config.file = "reports/today.json";
  rule.config.sample = JSON.stringify({ events: [{ key: "id", text: "An example" }] });
  rule.overlap = true;
  rule.migration = true;
  rule.state = "paused";
  rule.config.reader += "\n// " + "x".repeat(16000) + " end";
  update({ rules: [rule] });
  host.find(rule.config.title).click();
  assert.match(host.textContent, /Read only reports/);
  assert.match(host.textContent, /reports\/today.json/);
  assert.doesNotMatch(host.textContent, /An example/);
  host.find("Sample data").click();
  assert.match(host.textContent, /An example/);
  host.find("Sample data").click();
  assert.match(host.textContent, /Mon Wed Fri · 09:00/);
  assert.match(host.textContent, /Paused for migration/);
  assert.match(host.textContent, /duplicate work/);
  assert.doesNotMatch(host.textContent, /<img|undefined|GitLab|Model unverified/);
  assert.equal(action("enable"), undefined);
  assert.equal(action("trust"), undefined);
  host.find("Review full source · local-records").click();
  assert.equal(host.find("pre").textContent, rule.config.reader);
  assert.equal(host.find("img"), undefined);
  assert.match(host.textContent, /file and network permissions. It is not sandboxed/);
  const check = host.find("input");
  assert.equal(check.checked, false);
  assert.equal(action("trust").disabled, true);
  action("trust").click();
  assert.deepEqual(calls, []);
  check.checked = true;
  check.dispatchEvent(new Event("change"));
  assert.equal(action("trust").disabled, false);
  const stale = action("trust");
  panels.suspend();
  await settle();
  assert.equal(host.find("input").checked, false);
  stale.click();
  assert.deepEqual(calls, []);
  host.find("input").checked = true;
  host.find("input").dispatchEvent(new Event("change"));
  action("trust").click();
  action("trust").click();
  await settle();
  assert.deepEqual(calls.map(c => c.action), ["trust"]);
  assert.equal(calls[0].digest, rule.digest);
  assert.equal(action("enable"), undefined);
  update({ rules: [{ ...rule, trusted: true }] });
  assert.equal(action("enable").title, "Publish");
  action("enable").click();
  assert.equal(calls.length, 1);
  const prior = action("confirm-enable");
  update({ rules: [{ ...rule, revision: 3, digest: "changed" }] });
  prior.click();
  assert.equal(calls.length, 1);
  assert.equal(action("enable"), undefined);
  assert.equal(host.find("pre"), undefined);
  update({ rules: [{ ...rule, revision: 3, digest: "changed", trusted: true }] });
  action("enable").click();
  action("confirm-enable").click();
  await settle();
  assert.deepEqual(calls[1], { id: rule.id, digest: "changed", revision: 3, action: "enable", mode: undefined });
  assert.doesNotMatch(JSON.stringify([...storage]), /local-records|reports|changed/);
});

test("workflow decisions are bound to the question and run shown, with no accidental source chat or repeated click", async t => {
  const { update, host, calls, action, job, settle, panels, home, ctx } = homeDock(t);
  const pending = { ...job, state: "running", question: "Share this batch?", needs: "Share this batch?", reply: null,
    batch: { id: "input45", source: "export.json", text: "pending-01 <a>review me</a>" } };
  update({ jobs: [pending] });
  await home.open(ctx.agent, "jobs", job.id);
  assert.equal(panels.count(), 1);
  assert.equal(host.find("Open thread"), undefined);
  assert.doesNotMatch(host.textContent, /undefined|Requested model|Model unverified/);
  assert.match(host.textContent, /pending-01 <a>review me<\/a>/);
  assert.match(host.textContent, /export\.json/);
  action("approve").click();
  const old = action("confirm-approve");
  update({ jobs: [{ ...pending, question: "Share new batch?", workflowRun: "run46",
    batch: { ...pending.batch, id: "input46", text: "pending-02" } }] });
  old.click();
  assert.deepEqual(calls, []);
  action("approve").click();
  action("confirm-approve").click();
  await settle();
  assert.deepEqual(calls[0], { action: "approve", id: job.id, revision: 2, question: "Share new batch?",
    workflowRun: "run46", batchId: "input46", digest: undefined, mode: undefined });
  action("decline").click();
  await settle();
  assert.equal(calls[1].action, "decline");
  assert.equal(calls[1].question, "Share new batch?");
  update({ jobs: [job] });
  assert.equal(panels.count(), 0);
  assert.equal(action("approve"), undefined);
  assert.match(host.textContent, /Program report/);
  assert.match(host.textContent, /Rule v2 · Run v4 · Reply 7/);
});

test("each job loads only its own report, rule runs and events, and ignores delayed reads after revocation", async t => {
  const { host, update, settle, runtime, rule, job, calls, storage, action } = homeDock(t);
  const jobs = [job], history = [{ id: job.id, event: "Latest delivery", at: job.at }];
  for (let index = 1; index < 20; index++) {
    jobs.push({ ...job, id: "another" + index, ruleId: "other", title: "Other", at: job.at - index });
    history.push({ id: jobs[index].id, event: "Other event", at: job.at - index });
  }
  update({ rules: [{ ...rule, state: "enabled", trusted: true }], jobs, history });
  assert.equal(host.querySelectorAll(".mta-p-record").length, 2);
  host.find(job.title).click();
  assert.deepEqual(calls, []);
  const older = { ...job, id: "older", at: job.at - 5000 };
  runtime.page = async (_, section, offset, id) => {
    calls.push([section, offset, id]);
    if (section === "history") return [{ id: job.id, event: "First event", at: job.at - 500 }];
    return [older, { ...job, redacted: true, id: "redacted", title: "Private job" }];
  };
  host.find("History").click();
  assert.match(host.textContent, /Latest delivery/);
  assert.doesNotMatch(host.textContent, /Other event/);
  host.find("Load earlier events").click();
  await settle();
  assert.deepEqual(calls.shift(), ["history", 1, job.id]);
  assert.match(host.textContent, /First event/);
  host.find("Load earlier runs").click();
  await settle();
  assert.deepEqual(calls.shift(), ["jobs", 1, rule.id]);
  assert.equal(host.querySelectorAll(".mth-work")[0].children.filter(n => n.className === "mth-section").length, 3);
  assert.doesNotMatch(host.textContent, /Private job|Other event/);
  let finish;
  runtime.report = async (_, id, offset) => {
    calls.push([id, offset]);
    if (!offset) return { text: "First page.", next: 11 };
    return new Promise(resolve => { finish = resolve; });
  };
  host.find("Full report").click();
  await settle();
  assert.deepEqual(calls.shift(), [job.id, 0]);
  assert.match(host.textContent, /First page/);
  const control = host.find("Read more");
  control.click();
  assert.deepEqual(calls.shift(), [job.id, 11]);
  update({ rules: [], jobs: [{ ...job, redacted: true }], history: [] }, true);
  finish({ text: "Private tail" });
  await settle();
  control.click();
  assert.doesNotMatch(host.textContent, /Private|First page|Daily checks|Program report/);
  assert.deepEqual(calls, []);
  assert.equal(action("enable"), undefined);
  host.find("Back to list").click();
  assert.match(host.textContent, /Relink the original/);
  assert.doesNotMatch(JSON.stringify([...storage]), /Private|First page|Daily checks|Program report/);
});

test("T3 watches and schedules share the native panel, with no connection UI for ordinary URLs", async t => {
  const { host, update, ctx, rule, home, api, action, calls, settle } = homeDock(t);
  const watch = { ...rule, state: "enabled", nativeStatus: "watching", config: {
    title: "Watch delivery", engine: "watch", trigger: "watch", pr: "https://example.invalid/p/1",
    project: "linked", name: "Linked", threadId: "target", model: "current", instance: "other",
  } };
  const schedule = { ...rule, id: "schedule", state: "enabled", nativeStatus: "succeeded",
    nativeNext: "2027-05-03T05:00:00Z", config: { title: "Weekly notes", trigger: "daily",
      engine: "schedule", time: "17:00", weekdays: [5], model: "chosen", instance: "codex", prompt: "One line." } };
  ctx.agent.folders = [{ name: "Linked", path: "D:/Linked" }];
  api.projects = () => [{ id: "linked", path: "D:/Linked" }];
  update({ rules: [watch, schedule] });
  assert.match(home.unlinkNotice(ctx.agent, []), /Disable PR Watch before unlinking/);
  host.find("Working").click();
  assert.equal(host.find("Working")["aria-label"], "Working (2)");
  host.find(watch.config.title).click();
  assert.match(host.textContent, /https:\/\/example.invalid\/p\/1/);
  assert.match(host.textContent, /without approval on each run/);
  assert.equal(host.find("Connection"), undefined);
  assert.equal(action("run"), undefined);
  assert.equal(action("trust"), undefined);
  host.find("Target thread").click();
  await settle();
  assert.deepEqual(calls.shift(), ["source", "target", "local", undefined]);
  host.find("Back to list").click();
  host.find(schedule.config.title).click();
  assert.match(host.textContent, /Fri · 17:00/);
  assert.match(host.textContent, /Codex · chosen/);
  assert.match(host.textContent, /succeeded/);
  assert.doesNotMatch(host.textContent, /Invalid Date|undefined/);
  assert.ok(action("run"));
  assert.ok(action("pause"));
  action("pause").click();
  await settle();
  assert.equal(calls.shift().action, "pause");
  update({ rules: [{ ...schedule, state: "paused" }] });
  assert.equal(action("enable").title, "Resume");
  update({ rules: [{ ...schedule, state: "disabled" }] });
  assert.equal(action("enable"), undefined);
  action("delete").click();
  assert.deepEqual(calls, []);
  host.find("Cancel").click();
  assert.equal(action("confirm-delete"), undefined);
  action("delete").click();
  action("confirm-delete").click();
  await settle();
  assert.equal(calls.shift().action, "delete");
});

test("recovery, uncertainty and thread links stay in place without crossing Home permissions", async t => {
  const { update, host, job, action, calls, settle } = homeDock(t);
  const pending = { ...job, delivery: "agent", engine: "thread", threadId: "t", run: "R",
    state: "inaccessible", workflowRun: null, reply: null, requestedModel: "expected", error: "Link changed" };
  update({ jobs: [pending] });
  host.find(job.title).click();
  assert.equal(host.find("Open thread"), undefined);
  assert.match(host.textContent, /Link changed/);
  action("recover").click();
  await settle();
  assert.equal(calls.shift().action, "recover");
  update({ jobs: [{ ...pending, state: "starting", uncertain: true }] });
  assert.equal(action("retry"), undefined);
  action("resolve").click();
  action("confirm-resolve").click();
  await settle();
  assert.equal(calls.shift().action, "resolve");
  update({ jobs: [{ ...pending, state: "failed", error: "Failure", actualModel: "actual" }] });
  assert.match(host.textContent, /Requested modelexpectedActual modelactual/);
  const stale = action("retry");
  update({ jobs: [{ ...pending, state: "running", error: null, needs: "permission" }] });
  stale.click();
  assert.deepEqual(calls, []);
  assert.equal(action("approve"), undefined);
  assert.match(host.textContent, /Respond in the source thread/);
  host.find("Open thread").click();
  await settle();
  assert.deepEqual(calls.shift(), ["source", "t", "local", null]);
  action("stop").click();
  action("confirm-stop").click();
  await settle();
  assert.equal(calls.shift().action, "stop");
});

test("only old or opted-in adapters offer a credential prompt and failed baseline recovery", async t => {
  const { update, host, rule, action, calls, settle } = homeDock(t);
  const config = { title: "Assignments", url: "https://example.invalid", repository: "repo", connection: "work",
    trigger: "gitlab_reviewer", minutes: 5 };
  update({ rules: [{ ...rule, config, gap: true, state: "paused", tokenVariable: "PRIVATE_READ" }] });
  host.find(config.title).click();
  assert.equal(action("enable").title, "Start fresh");
  assert.ok(action("catchUp"));
  host.find("Connection").click();
  assert.match(host.textContent, /PRIVATE_READ/);
  assert.equal(host.find("input"), undefined);
  host.find("Use variable").click();
  await settle();
  assert.equal(calls[0].mode, "environment");
  update({ rules: [{ ...rule, config: { ...config, trigger: "interval", adapter: "gitlab" } }] });
  assert.ok(host.find("Connection"));
  update({ rules: [{ ...rule, config: { ...config, trigger: "interval", engine: "workflow" } }] });
  assert.equal(host.find("Connection"), undefined);
});

test("new reports light the Tasks pin, keep their focus and text during unrelated updates and drop changed revisions", async t => {
  const { host, update, job, panels, settle } = homeDock(t);
  update({ jobs: [{ ...job, state: "running", reply: null }] });
  host.find("Working").click();
  assert.equal(panels.taskUnread(), false);
  update({ jobs: [job] });
  assert.equal(panels.taskUnread(), true);
  assert.equal(host.find("Inbox")["aria-label"], "Inbox (1) · Unread");
  host.find("Inbox").click();
  assert.equal(panels.taskUnread(), false);
  const list = host.find("mta-p-content");
  list.scrollTop = 60;
  host.find(job.title).click();
  host.find("Full report").click();
  await settle();
  assert.match(host.textContent, /full text/);
  host.find("Original chat").focus();
  list.scrollTop = 73;
  update({ jobs: [structuredClone(job), { ...job, ruleId: "other", id: "other", title: "Late arrival" }] });
  assert.match(host.textContent, /full text/);
  assert.doesNotMatch(host.textContent, /Late arrival/);
  assert.equal(list.scrollTop, 73);
  assert.equal(document.activeElement, host.find("Original chat"));
  update({ jobs: [{ ...job, reply: { ...job.reply, rev: 8, summary: "Replaced report" } }] });
  assert.match(host.textContent, /Replaced report/);
  assert.doesNotMatch(host.textContent, /full text/);
  const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
  host.find("mta-panel").dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(list.scrollTop, 60);
  assert.equal(document.activeElement, host.find(job.title));
});

test("older Home rows are opt-in and pagination keeps the existing cards, even when a retry arrives twice", async t => {
  const { host, update, rule, job, runtime, calls, settle } = homeDock(t);
  const jobs = Array.from({ length: 20 }, (_, i) => ({ ...job, id: "job-" + i }));
  const rules = Array.from({ length: 24 }, (_, i) => ({ ...rule, id: "rule-" + i,
    state: "disabled", config: { ...rule.config, title: "Earlier " + i } }));
  runtime.page = async (_, section, offset) => {
    calls.push([section, offset]);
    return section === "rules" ? [{ ...rule, state: "finished" }] :
      [{ ...job, ruleId: "another", title: "An earlier report", id: "past" }, jobs[0]];
  };
  update({ jobs, rules });
  assert.equal(host.querySelectorAll(".mta-p-record").length, 25);
  assert.deepEqual(calls, []);
  host.find("Load older work").click();
  await settle();
  assert.deepEqual(calls, [["rules", 24], ["jobs", 20]]);
  assert.equal(host.querySelectorAll(".mta-p-record").length, 26);
  assert.equal(host.find("Load older work"), undefined);
  assert.ok(host.find("An earlier report"));
  host.find(job.title).click();
  assert.equal(host.querySelectorAll(".mth-section").filter(n => n.parentNode.className === "mth-work").length, 21);
});

test("reader trust requires a complete source and permission summary, with no approval for foreign or stopped requests", t => {
  const { update, host, action, rule, job } = homeDock(t);
  update({ rules: [{ ...rule, config: { ...rule.config, reader: undefined } }] });
  host.find(rule.config.title).click();
  assert.equal(action("trust"), undefined);
  assert.equal(action("enable"), undefined);
  assert.match(host.textContent, /Source unavailable/);
  update({ rules: [{ ...rule, config: { ...rule.config, access: "" } }] });
  host.find("Review full source · local-records").click();
  assert.equal(host.find("input").disabled, true);
  assert.equal(action("trust").disabled, true);
  update({ rules: [{ ...rule, state: "paused" }], jobs: [{
    ...job, state: "stopping", revoked: true, reply: undefined, question: "Obsolete request",
  }] });
  assert.equal(action("approve"), undefined);
  assert.equal(action("decline"), undefined);
});

test("edit in chat only inserts a reference, while explicit actions can run, test and retry a workflow", async t => {
  const { update, host, action, rule, job, calls, settle, ctx } = homeDock(t);
  const live = { ...rule, state: "enabled", trusted: true };
  update({ rules: [live] });
  host.find("Working").click();
  host.find(rule.config.title).click();
  host.find("Edit in chat").click();
  await settle();
  assert.deepEqual(calls.shift(), ["reference", "Please update Home rule rule (v2)", ctx.thread.id]);
  action("test").click();
  await settle();
  assert.equal(calls.shift().action, "test");
  action("run").click();
  await settle();
  assert.equal(calls.shift().action, "run");
  update({ jobs: [{ ...job, serverJob: true, reply: null, state: "failed", resumable: true }] });
  action("retry").click();
  await settle();
  assert.equal(calls.shift().action, "retry");
});

test("outstanding questions outside the latest jobs page appear once and never shift history offsets", async t => {
  const { host, update, panels, calls, settle, rule, job } = homeDock(t);
  const jobs = Array.from({ length: 20 }, (_, i) => ({ ...job, id: "recent-" + i }));
  const pending = { ...job, id: "pending", state: "starting", needs: "Continue?", question: "Continue?",
    batch: { id: "input45", text: "specific records", source: "local" }, reply: null, at: job.at - 60000 };
  update({ rules: [{ ...rule, state: "enabled", trusted: true }], jobs, pendingJobs: [pending, pending, jobs[0]] });
  assert.equal(panels.count(), 1);
  assert.equal(host.find("Inbox")["aria-label"], "Inbox (1)");
  assert.match(host.textContent, /Continue\?/);
  assert.deepEqual(calls, []);
  host.find(job.title).click();
  assert.equal(host.querySelectorAll("[data-mta-branch]").filter(b => b["data-action"] === "approve").length, 1);
  host.find("Load earlier runs").click();
  await settle();
  assert.deepEqual(calls.shift(), ["jobs", 20, rule.id]);
  host.find("Back to list").click();
  host.find("Load older work").click();
  await settle();
  assert.deepEqual(calls.shift(), ["jobs", 20, undefined]);
  update({ pendingJobs: [] });
  assert.equal(panels.count(), 0);
});

test("a notification uses the existing Tasks surface and retains the source view across chats without reusing consent", async t => {
  const f = homeDock(t);
  const { host, state, rule, ctx, other, visit, pin, api, home, action } = routedDock(f);
  f.state.view = { updated: "draft", jobs: [], history: [], rules: [rule] };
  api.openTasks = async (_, target) => state.show("tasks", null, "local:" + api.current().thread.id, target);
  state.sync(ctx);
  await home.open(ctx.agent, "rules", rule.id);
  assert.equal(host.querySelectorAll(".mta-panel").length, 1);
  host.find("Review full source · local-records").click();
  const check = host.find("input");
  check.checked = true;
  check.dispatchEvent(new Event("change"));
  const old = action("trust");
  host.find("mta-p-content").scrollTop = 215;
  visit(other);
  assert.equal(host.find("mta-p-content").scrollTop, 215);
  assert.equal(host.find("pre").textContent, rule.config.reader);
  assert.equal(host.find("input").checked, false);
  assert.equal(action("trust").disabled, true);
  old.click();
  assert.deepEqual(f.calls, []);
  pin("memory");
  await home.open(ctx.agent, "rules", rule.id);
  const release = state.mount({ ...state.get(), node: host, obscuresChat: true });
  assert.equal(host.querySelectorAll(".mta-panel").length, 1);
  assert.ok(host.find("Task details"));
  assert.equal(host.find("dialog"), undefined);
  release();
});

test("identical updates preserve reviews while the bridge forwards changed permissions and drops stale consent", t => {
  const { ctx, api, state, host, update, rule, show, action, calls } = homeDock(t);
  api.serverConfig = () => ({ settings: { workflowsEnabled: false } });
  update({ rules: [rule] });
  host.find(rule.config.title).click();
  assert.match(host.textContent, /T3 Settings/);
  host.find("Review full source · local-records").click();
  const check = host.find("input");
  check.checked = true;
  check.dispatchEvent(new Event("change"));
  state.view = structuredClone(state.view);
  show("tasks");
  assert.equal(host.find("input").checked, true);
  const old = action("trust");
  api.homeActivity.permissions(ctx.agent);
  state.guard = "new scope";
  update({ rules: [{ id: rule.id, redacted: true }] }, true);
  old.click();
  assert.deepEqual(calls, [["permissions", ctx.agent.id]]);
  assert.doesNotMatch(host.textContent, /Daily checks|local-records|reports/);
});

test("older failures stay out of pending and a direct notification expands the specific run", async t => {
  const { host, job, update, home, ctx, panels } = homeDock(t);
  const previous = { ...job, id: "earlier", state: "failed", at: job.at - 1000, reply: null, error: "Earlier failure" };
  update({ jobs: [job, previous] });
  assert.equal(panels.count(), 0);
  host.find(job.title).click();
  assert.match(host.textContent, /Program report/);
  assert.doesNotMatch(host.textContent, /Earlier failure/);
  await home.open(ctx.agent, "jobs", previous.id);
  assert.match(host.textContent, /Earlier failure/);
  assert.equal(host.querySelectorAll(".mta-panel").length, 1);
});

test("stop and archive previews identify the exact target and require explicit confirmation", async t => {
  const { host, rule, update, action, calls, settle } = homeDock(t);
  for (const engine of ["interrupt", "archive"]) {
    const config = { engine, trigger: engine, title: "Manage thread", run: "run-96", threadId: "target-57" };
    update({ rules: [{ ...rule, config }] });
    if (engine === "interrupt") host.find(config.title).click();
    assert.match(host.textContent, /target-57/);
    if (engine === "interrupt") assert.match(host.textContent, /run-96/);
    action("enable").click();
    assert.deepEqual(calls, []);
    action("confirm-enable").click();
    await settle();
    assert.equal(calls.shift().action, "enable");
  }
});
