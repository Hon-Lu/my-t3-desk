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
const input = { title: "Test delivery", state: "check" };

test("bookmark only completed replies, preserve earlier acceptance and ignore other replies", () => {
  const { model, ctx, messages, storage } = fixture();
  messages.push(first, { ...second, streaming: true }, { id: "u", role: "user", text: "Request" });
  assert.equal(model.latest(ctx.thread.id), first);
  assert.throws(() => model.change(ctx, input, "create", messages[1]), /completed reply/);
  assert.throws(() => model.change(ctx, input, "create", messages[2]), /completed reply/);
  const task = model.change(ctx, input, "create", first);
  assert.equal(model.count(), 1);
  assert.throws(() => model.change(ctx, input, "create", first), /already tracked/);
  const done = model.change(ctx, task, "accept");
  assert.equal(model.count(), 0);
  messages.splice(1, 1, second);
  assert.equal(model.count(), 0);
  const update = model.change(ctx, done, "link", second);
  assert.equal(model.count(), 1);
  assert.equal(update.versions.length, 2);
  assert.ok(update.versions[0].acceptedAt);
  assert.equal(update.versions[1].acceptedAt, null);
  assert.throws(() => model.change(ctx, done, "undo"), /has changed/);
  const accepted = model.change(ctx, update, "accept");
  const undone = model.change(ctx, accepted, "undo");
  assert.ok(undone.versions[0].acceptedAt);
  assert.equal(undone.versions[1].acceptedAt, null);
  assert.doesNotMatch(JSON.stringify([...storage]), /First response|Second response|Request/);
});

test("refuse stale acceptance when messages have changed or been unloaded", () => {
  const { model, ctx, messages } = fixture();
  const task = model.change(ctx, input, "create", first);
  assert.throws(() => model.change(ctx, task, "accept"), /source reply/);
  const replacement = { ...first, text: "Edited" };
  messages.push(replacement);
  assert.throws(() => model.change(ctx, task, "accept"), /source reply/);
  const updated = model.change(ctx, task, "link", replacement);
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
  assert.equal(model.count(), 1);
  model.change(ctx, task, "remove");
  assert.equal(model.tasks(ctx).length, 0);
});

test("support lightweight manual tracking and explicit decision follow-up", () => {
  const { model, ctx } = fixture();
  const task = model.change(ctx, { ...input, state: "active" }, "create");
  assert.equal(model.count(), 0);
  assert.equal(task.versions.length, 0);
  const revised = model.change(ctx, task, "link", first);
  assert.equal(revised.state, "check");
  const ask = model.change(ctx, { title: "Who decides?", state: "ask" }, "create", second);
  assert.equal(model.count(), 2);
  const active = model.change(ctx, ask, "active");
  assert.equal(model.count(), 1);
  assert.equal(model.change(ctx, active, "review").state, "check");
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
  assert.equal(zh.status.check, "待验收");
  assert.equal(en.status.check, "For review");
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
  assert.equal(handoff.state, "check");
  assert.equal(handoff.threadTitle, "Friday checks");
  assert.equal(handoff.title, "Accepted");
  assert.throws(() => model.change(ctx, input, "create", first), /已在跟踪/);
  const index = model.memoryIndex(ctx, sources);
  index.markRead(index.rows[0]);
  locale = "en";
  assert.throws(() => model.change(ctx, input, "create", first), /already tracked/);
  assert.equal(model.memoryIndex(ctx, sources).rows[0].unread, false);
  const done = model.change(ctx, handoff, "accept");
  assert.equal(done.state, "done");
  assert.equal(done.title, "Accepted");
  assert.equal(model.reply(done).text, first.text);
});

// Model a detachable native surface without adding a browser dependency.
function dock(t) {
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.children = [];
      this.scrollTop = 0;
    }
    append(...items) {
      for (const item of items) if (item instanceof Element) item.parentNode = this;
      this.children.push(...items);
    }
    replaceChildren(...items) { this.children = []; this.append(...items); }
    remove() { this.parentNode.children = this.parentNode.children.filter((n) => n !== this); }
    setAttribute(key, value) { this[key] = value; }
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
    focus() {}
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
    memories: async () => sources, read: async () => "# Instructions",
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
  assert.equal(dot(), true);
  assert.ok(host.find("Inbox"));
  show("memory");
  host.find("D:/Home").click();
  assert.equal(dot(), true);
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
  assert.equal(dot(), true);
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
  assert.equal(action.label, "Mark all as read");
  assert.match(label, /read/);
  assert.equal(panels.observe(ctx), true);
  assert.match(host.textContent, /Pending/);
  undo();
  host.find("D:/Home").click();
  assert.ok(host.find("mta-p-dot"));
  host.find("Test pending").click();
  assert.match(host.textContent, /Pending/);
  assert.match(host.textContent, /note.md#L5/);
  assert.equal(panels.observe(ctx), true);
  host.find("Back to list").click();
  assert.equal(host.find("mta-p-dot"), undefined);
  host.find("Back to recent memories").click();
  await panels.memoryMenu(rightClick(), host);
  assert.equal(panels.observe(ctx), false);
  undo();
  assert.equal(panels.observe(ctx), true);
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
  assert.equal(action.label, "全部标为已读");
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
  assert.equal(panels.observe(ctx), true);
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
