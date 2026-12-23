const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createSetup,
  projectRow,
  skillSources,
  skillKey,
  homePathError,
  suggestHome,
  bindSetupActions,
  setupLanguage,
  setupTemplate,
  homeChoices,
  sidebarPreview,
  moveChoiceFocus,
  instructions,
  readSections,
  validPath,
  validation,
  mergeFolders,
  addedFolders,
} = require("../src/agents/setup.cjs");

test("new instructions contain only the chosen name, purpose and optional project notes", () => {
  const data = {
    name: "  Release desk  ", purpose: "Check deployments.\nReport known risks.",
    notes: "- Worker consumes events.\n- Store owns refunds.",
    folders: [{ name: "Store", path: "D:/Private/store" }], provider: "claude",
  };
  const text = instructions(null, data);
  assert.equal(text, [
    "# Release desk", "", "## Purpose", "Check deployments.", "Report known risks.",
    "", "## Project notes", "- Worker consumes events.", "- Store owns refunds.", "",
  ].join("\r\n"));
  assert.equal(instructions(text, data), text);
  assert.equal(instructions(null, { name: "Solo" }), "# Solo\r\n");
});

test("editing one section preserves BOM, unrelated text, spacing and line endings", () => {
  for (const eol of ["\n", "\r\n"]) {
    for (const ending of ["", eol]) {
      const original = [
        "\uFEFF# Existing project", "", "## Purpose", "Old role", "", "## Standards",
        "Use staging only.  ", "", "## Project notes", "Alias: worker", "", "# Appendix", "Keep this.",
      ].join(eol) + ending;
      const unchanged = { name: "Different display name", purpose: "Old role", notes: "Alias: worker" };
      assert.equal(instructions(original, unchanged), original);
      const next = instructions(original, { ...unchanged, purpose: "New role\nRun checks." });
      assert.equal(next, original.replace("Old role", "New role" + eol + "Run checks."));
      assert.equal(instructions(original, { ...unchanged, notes: "New alias", purpose: "Updated" }),
        original.replace("Old role", "Updated").replace("Alias: worker", "New alias"));
    }
  }
});

test("preserve an existing document when optional sections are missing", () => {
  const data = { name: "Agent" };
  assert.equal(instructions("", data), "");
  assert.equal(instructions("Read the README", data), "Read the README");
  assert.equal(instructions("Keep this\n", { ...data, purpose: "Check docs" }),
    "Keep this\n\n## Purpose\nCheck docs\n");
  assert.equal(instructions("## Purpose\n## Existing\nKeep all.", { ...data, purpose: "Check" }),
    "## Purpose\nCheck\n\n## Existing\nKeep all.");
});

test("ignore fenced examples and keep ambiguous sections read-only", () => {
  const markdown = [
    "# Existing", "~~~", "## Purpose", "Example", "~~~", "## Purpose", "Actual role",
    "```md", "## Project notes", "Not a heading", "```", "## Other", "Retain.",
  ].join("\n");
  assert.equal(readSections(markdown).purpose.value, "Actual role\n```md\n## Project notes\nNot a heading\n```");
  assert.equal(readSections(markdown).notes, undefined);
  const duplicated = markdown + "\n## Purpose\nAnother role";
  assert.equal(readSections(duplicated).purpose.duplicate, true);
  assert.equal(instructions(duplicated, { purpose: "New", name: "Test" }), duplicated);
});

test("validate existing and linked folder paths, including non-ASCII names and invalid components", () => {
  for (const path of ["D:\\Code\\shipping-services", "C:/Users/Team tools", "/home/users/work", "E:/Code/東京"]) {
    assert.equal(validPath(path), true, path);
  }
  for (const path of ["", "relative", "C:", "D:/", "D:/new/../outside", "C:/invalid|path", "C:/AUX.md",
    "C:/folder./repo", "D:/Code/\u0000", "C:/bad:/x", "C:/COM1", "/tmp/./bad"]) {
    assert.equal(validPath(path), false, path);
  }
});

test("match home aliases and reject duplicates without blocking settings for the current agent", () => {
  const agents = [{ id: "a", name: "Personal", path: "C:\\Code\\tools" }];
  const project = { name: "tools", path: "C:/Code/tools" };
  const data = { name: "Personal", path: "c:/CODE/tools/", project, folders: [], existing: true };
  assert.match(validation(data, agents, [project]), /name/);
  assert.match(validation({ ...data, name: "New" }, agents, [project]), /already uses/);
  assert.equal(validation({ ...data, id: "a" }, agents, [project]), "");
  assert.match(validation({ ...data, existing: false, project: null }, [], [project]), /Existing T3 project/);
  assert.match(validation({ ...data, project: null }, [], []), /Select/);
  assert.match(validation({ ...data, folders: [project] }, [], []), /already linked/);
  assert.match(validation({ ...data, folders: Array(129).fill(project) }, [], []), /128/);
});

test("keep T3 folder aliases and manually linked paths, omitting server discoveries", () => {
  const existing = { name: "Worker", path: "D:\\Code\\worker" };
  const unrelated = { name: "outside", path: "D:/Other/path" };
  const more = { name: "new", path: "D:/new", id: "p1" };
  const chosen = addedFolders({ folders: [existing, unrelated, { ...more, discovered: true }] });
  assert.deepEqual(chosen, [existing, unrelated]);
  assert.deepEqual(mergeFolders(chosen, [{ name: "renamed", path: "d:/code/WORKER/" }, more]),
    [existing, unrelated, { name: "new", path: "D:/new" }]);
  chosen[0].name = "Changed";
  assert.equal(existing.name, "Worker");
});

test("all six pixel portraits are local, unique and resilient to unknown avatar ids", () => {
  const { avatar } = createSetup({});
  const images = Array.from({ length: 6 }, (_, i) => avatar(i));
  assert.equal(new Set(images).size, 6);
  for (const html of images) {
    assert.match(html, /<span class="mta-avatar"/);
    assert.match(html, /shape-rendering="crispEdges"/);
    assert.doesNotMatch(html, /https?:|undefined/);
  }
  for (const invalid of [99, -1, "constructor", null]) assert.equal(avatar(invalid), images[0]);
});

test("new and existing agents need no tools checkbox, while file edits still require consent", () => {
  for (const locale of ["en", "zh"]) {
    for (const edit of [false, true]) {
      const html = setupTemplate(edit, [], setupLanguage(locale));
      assert.doesNotMatch(html, /mta-tools|track tasks and look up native memory|跟踪任务和查阅原生记忆/);
      assert.match(html, /type="checkbox" id="mta-confirm"/);
      assert.match(html, /id="mta-options"/);
    }
  }
});

test("setup dialog localizes controls, previews and accessible names without translating projects", () => {
  const projects = [{ name: "New agent <test>", path: "D:/Code/Project notes" }];
  const english = setupTemplate(false, projects);
  const zh = setupLanguage("zh");
  const create = setupTemplate(false, projects, zh);
  const edit = setupTemplate(true, projects, zh);
  assert.equal(setupTemplate(false, projects, setupLanguage("unknown")), english);
  assert.match(english, /Instructions/);
  assert.match(english, /New Home Agent/);
  assert.match(english, /Create Home Agent/);
  assert.match(english, /Personal or Work/);
  assert.match(english, /I’ve reviewed the existing T3 project links/);
  assert.match(english, /type="checkbox" id="mta-allow-links"/);
  assert.match(english, /Default provider/);
  assert.doesNotMatch(english, /Default model/);
  assert.doesNotMatch(english, /\p{Script=Han}/u);
  assert.match(create, /新建 Home Agent/);
  assert.match(create, /创建 Home Agent/);
  assert.match(edit, /Home Agent 设置/);
  assert.match(create, /指令/);
  assert.match(create, /个人或公司/);
  assert.match(edit, /保存更改/);
  assert.match(create, /aria-label="头像"/);
  assert.match(create, /title="星夜法师"/);
  assert.match(create, /placeholder="搜索本地 T3 项目"/);
  assert.match(create, /实时预览 AGENTS\.md/);
  assert.match(create, /T3 默认/);
  assert.match(create, /默认提供商/);
  assert.doesNotMatch(create, /默认模型/);
  assert.match(create, /New agent &lt;test&gt; · D:\/Code\/Project notes/);
  assert.doesNotMatch(create, /Home name|Instructions|Available projects|New chat|Linked projects|Show paths|Draft/);
});

test("linked projects and provider choices share a single list only when supported", () => {
  for (const locale of ["en", "zh"]) {
    const t = setupLanguage(locale);
    const html = setupTemplate(true, [], t, undefined, true);
    assert.doesNotMatch(html, /data-mta-action="skills"|id="mta-sources"/);
    assert.match(html, /id="mta-search"[\s\S]*mta-skill-head[\s\S]*Claude[\s\S]*Codex[\s\S]*id="mta-options"/);
    assert.ok(html.includes(t("Share skills", "共享技能")));
    assert.doesNotMatch(setupTemplate(true, [], t), /mta-skill-head|mta-skill-hint/);
    const folder = { name: "A & B", path: "C:/Test/One" };
    const base = { t, linked: true, focus: true, auto: true, duplicate: true };
    const shared = new Set([skillKey(folder, "claude")]);
    const row = projectRow(folder, 7, { ...base, shared });
    assert.match(row, /pick-7[\s\S]*mta-auto[\s\S]*claudeshare-7"\s+aria-checked="true"[\s\S]*codexshare-7"\s+aria-checked="false"/);
    assert.ok(row.includes("A &amp; B · C:/Test/One"));
    assert.equal(row.match(/tabindex="0"/g).length, 1);
    assert.equal(projectRow(folder, 7, { ...base, shared, disabled: true }).match(/ disabled>/g).length, 3);
    assert.doesNotMatch(projectRow(folder, 7, { ...base, shared, linked: false }), /share-7/);
    assert.doesNotMatch(projectRow(folder, 7, base), /mta-skill-row|share-7/);
  }
});

test("skill selection survives filtering and changing rows without crossing paths or providers", () => {
  const a = { name: "same", path: "C:/First" }, b = { name: "same", path: "C:/Other" };
  const shared = new Set([skillKey({ path: "c:\\FIRST\\" }, "claude"), skillKey(b, "codex")]);
  assert.deepEqual(skillSources([b, a], shared), [
    { provider: "codex", path: b.path }, { provider: "claude", path: a.path },
  ]);
  assert.deepEqual(skillSources([a], shared), [{ provider: "claude", path: a.path }]);
  assert.deepEqual(skillSources([], shared), []);
  shared.delete(skillKey(a, "claude"));
  shared.add(skillKey(a, "codex"));
  assert.deepEqual(skillSources([a], shared), [{ provider: "codex", path: a.path }]);
});

test("arrow keys stay in a skill column, skip unlinked rows and return to the project", () => {
  let focused;
  const group = { id: "mta-options", querySelectorAll: () => rows.flat() };
  const rows = [true, false, true].map((linked, i) => {
    const row = { querySelectorAll: () => rows[i] };
    return (linked ? ["pick", "claudeshare", "codexshare"] : ["pick"]).map(name => ({
      dataset: { mtaAction: name + "-" + i },
      closest: selector => selector === ".mta-skill-row" ? row : group,
      focus() { focused = this; },
    }));
  });
  focused = rows[0][0];
  for (const [key, expected] of [["ArrowRight", "claudeshare-0"], ["ArrowDown", "claudeshare-2"],
    ["ArrowRight", "codexshare-2"], ["Home", "codexshare-0"], ["ArrowRight", "pick-0"], ["ArrowDown", "pick-1"]]) {
    moveChoiceFocus({ target: focused, key, preventDefault() {} });
    assert.equal(focused.dataset.mtaAction, expected);
    assert.deepEqual(rows.flat().filter(b => !b.tabIndex), [focused]);
  }
});

test("project marks follow T3's project name, numbers and single-glyph scripts across surfaces", () => {
  const { projectMark } = createSetup({});
  assert.match(projectMark("T3-Project"), />T3<\/text>/);
  assert.match(projectMark("my-t3-frontend"), />MF<\/text>/);
  assert.match(projectMark("herdr-threads"), />HT<\/text>/);
  assert.match(projectMark("OneId"), />OD<\/text>/);
  assert.match(projectMark("专案工作区"), />专<\/text>/);
  assert.equal(projectMark("Ｔ３-Project"), projectMark("t3-project"));
  assert.equal(projectMark(" ", "D:\\Code\\my-t3-frontend\\"), projectMark("my-t3-frontend"));
  assert.doesNotMatch(projectMark("<img onerror='x'>"), /<img|onerror/);
  assert.match(projectMark(""), />PR<\/text>/);
});

test("the home picker preserves project typeahead before SVG text and escapes both menu variants", () => {
  const projects = [{ name: 'my-t3-frontend <img>', path: 'D:/work/a"b&c' }];
  const plain = homeChoices(projects, false);
  const rich = homeChoices(projects, true);
  assert.match(plain, /<option value="0">my-t3-frontend &lt;img&gt; · D:\/work\/a&quot;b&amp;c<\/option>/);
  assert.match(rich, /aria-label="my-t3-frontend &lt;img&gt; · D:\/work\/a&quot;b&amp;c"/);
  assert.match(rich.replace(/<[^>]+>/g, "").trim(), /^my-t3-frontend .*MI$/s);
  assert.doesNotMatch(rich, /<img>|a"b/);
});

test("sidebar preview distinguishes a new agent's main draft from the real chat in settings", () => {
  const api = {
    railIcon: (name) => ({ outerHTML: `<svg class="mta-i-${name}"></svg>` }),
    age: (time) => time === "then" ? "4h" : "now",
    activeId: () => "one",
    signalBadge: (signal) => signal ? { outerHTML: '<span data-signal="' + signal.kind + '"></span>' } : null,
    signalSummary: (chats) => ({ outerHTML: '<span class="mta-signals">' + chats.length + '</span>' }),
  };
  const data = { name: "Release <bot>", avatar: 0, provider: "codex", count: 1 };
  const t = setupLanguage("en");
  const initial = sidebarPreview(api, t, data, null, []);
  assert.match(initial, /Release &lt;bot&gt;/);
  assert.match(initial, /1 project</);
  assert.match(initial, /mta-i-down/);
  assert.match(initial, /mta-i-more/);
  assert.match(initial, /mta-i-codex/);
  assert.match(initial, /New chat.*>main<.*>Draft</);
  assert.match(initial, /aria-current="page"/);
  const agent = { main: "one" };
  const others = [{ id: "two", provider: "codex", title: "Second draft", draftId: "id" }];
  const chats = [...others, { id: "one", provider: "claude", title: "Debug <img>", time: "then", signal: { kind: "input" } }];
  const current = sidebarPreview(api, t, data, agent, chats);
  assert.match(current, /mta-i-claude/);
  assert.match(current, /Debug &lt;img&gt;.*data-signal="input".*>main<.*>4h</);
  assert.doesNotMatch(current, /Draft|Second draft|New chat|mta-i-codex|<img>/);
  const archived = sidebarPreview(api, t, data, agent, others);
  assert.match(archived, /Second draft.*>Draft</);
  assert.doesNotMatch(archived, /mta-main|aria-current/);
  assert.doesNotMatch(sidebarPreview(api, t, data, agent, []), /mta-chats|New chat/);
  const folded = sidebarPreview(api, t, data, { ...agent, fold: true }, chats);
  assert.match(folded, /-rotate-90/);
  assert.match(folded, /mta-signals">2</);
  assert.doesNotMatch(folded, /mta-chats/);
  const zh = sidebarPreview(api, setupLanguage("zh"), { ...data, name: "", count: 2 }, null, []);
  assert.match(zh, /新建 Home Agent.*2 个项目/);
  assert.match(sidebarPreview(api, t, { ...data, count: 0 }, null, []), /Home only/);
  assert.match(zh, /新对话.*主对话.*草稿/);
});

test("arrow keys move the single focus stop without activating a new choice or hijacking text shortcuts", () => {
  let focused = 0, handled = 0;
  const group = { id: "mta-model", querySelectorAll: () => buttons };
  const buttons = [0, 1, 2].map((i) => ({
    closest: () => group, focus: () => { focused = i; }, click: () => assert.fail("unexpected activation"),
  }));
  const move = (key, target = buttons[focused], extra = {}) =>
    moveChoiceFocus({ key, target, preventDefault: () => handled++, ...extra });
  move("ArrowLeft");
  assert.equal(focused, 2);
  assert.deepEqual(buttons.map((b) => b.tabIndex), [-1, -1, 0]);
  move("ArrowRight");
  assert.equal(focused, 0);
  move("End");
  assert.equal(focused, 2);
  move("Home");
  assert.equal(focused, 0);
  move("ArrowDown");
  move("ArrowLeft", buttons[0], { ctrlKey: true });
  move("ArrowRight", { closest: () => null });
  assert.equal(handled, 4);

  group.id = "mta-options";
  const search = { id: "mta-search", closest: () => ({ querySelector: () => group }) };
  move("Home", search);
  move("ArrowLeft", search);
  assert.equal(handled, 4);
  move("ArrowUp", search);
  assert.equal(focused, 2);
  move("ArrowDown", search);
  assert.equal(focused, 0);
  move("ArrowDown");
  assert.equal(focused, 1);
  assert.deepEqual(buttons.map((b) => b.tabIndex), [-1, 0, -1]);
});

test("setup validation follows the selected language while the instruction format stays stable", () => {
  const zh = setupLanguage("zh");
  const data = { name: "New agent", path: "D:/Demo", purpose: "修复登录", notes: "Keep this text.", folders: [] };
  assert.equal(validation({ ...data, name: "" }, [], [], zh), "请填写智能体名称。");
  assert.equal(validation({ ...data, path: "relative" }, [], [], zh), "请输入主文件夹的绝对路径。");
  assert.match(validation(data, [{ id: 1, name: "New Agent" }], [], zh), /此名称/);
  assert.match(validation(data, [], [{ path: "D:/Demo" }], zh), /现有 T3 项目/);
  assert.match(validation({ ...data, folders: Array(129) }, [], [], zh), /最多可关联 128 个项目/);
  assert.equal(instructions(null, data), "# New agent\r\n\r\n## Purpose\r\n修复登录\r\n\r\n## Project notes\r\nKeep this text.\r\n");
});

test("new homes require native absolute paths with portable components, existing paths stay usable", () => {
  const input = { name: "專案助手", path: "D:/work/agent-1_2.3", platform: "windows", folders: [] };
  for (const path of [input.path, "C:\\Users\\user\\.t3\\agents\\agent-2", "e:/Demo/"]) {
    assert.equal(validation({ ...input, path }, [], []), "", path);
  }
  for (const path of ["D:/Projects/專案", "D:/中文/code", "C:/Users/New Agent", "C:/folder/#name",
    "C:/ends ", "C:/x//y", "D:/x/../test", "D:/Bad.", "C:/nul.md", "C:agent", "/home/test",
    "D:/", "C:/" + "a".repeat(256)]) {
    assert.ok(validation({ ...input, path }, [], []), path);
  }
  assert.match(homePathError("D:/中文", "windows", setupLanguage("zh")), /英文字母/);
  assert.equal(homePathError("/home/user/.t3/agent", "linux"), "");
  assert.ok(homePathError("C:/Windows", "linux"));
  const project = { name: "舊專案", path: "D:/舊專案/Team tools" };
  assert.equal(validation({ ...input, existing:true, project, path:project.path }, [], [project]), "");
  assert.equal(validation({ ...input, folders:[project] }, [], [project]), "");
});

test("automatic home paths avoid non-ASCII and reserved names without changing the display name", () => {
  const base = "C:/Demo";
  const occupied = new Set(["c:/demo/agent", "c:/demo/agent-2"]);
  assert.equal(suggestHome(base, "專案助手", occupied), "C:/Demo/agent-3");
  assert.equal(suggestHome(base, "專案助手 Release 2", occupied), "C:/Demo/release-2");
  assert.equal(suggestHome(base, "CON", occupied), "C:/Demo/agent-con");
  assert.equal(suggestHome(base, "", occupied), "C:/Demo/new-agent");
});

test("releasing a drag on the backdrop cannot close setup or trigger a save", () => {
  const modal = new EventTarget();
  let dirty = true, closes = 0;
  const actions = [];
  modal.closest = () => null;
  modal.getBoundingClientRect = () => ({ top:100, left:100, bottom:600, right:600 });
  modal.close = () => { closes++; };
  bindSetupActions(modal, (action) => actions.push(action), () => dirty);
  modal.dispatchEvent(Object.assign(new Event("click"), {clientX:10,clientY:200}));
  assert.equal(closes,0);
  assert.deepEqual(actions,[]);
  assert.equal(modal.dispatchEvent(new Event("cancel", {cancelable:true})), false);
  dirty = false;
  assert.equal(modal.dispatchEvent(new Event("cancel", {cancelable:true})), true);
  modal.closest = () => ({dataset:{mtaAction:"cancel"}});
  modal.dispatchEvent(new Event("click"));
  assert.deepEqual(actions,["cancel"]);
});
