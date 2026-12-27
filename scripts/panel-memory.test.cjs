const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { readMemories } = require("../src/theo/memory.cjs");
const { memoryFolders } = require("../src/theo/sources.cjs");

const sources = [
  { name: "Shipping", path: "C:\\Work\\Shipping" },
  { name: "Orders", path: "C:/Repos/Order API/" },
];
const file = (contents) => ({ contents, exists: true, truncated: false });
const missing = { contents: "", exists: false, truncated: false };
const date = "2026-10-14T13:33:14Z";
function task(number, path, title = "Check deliveries", time = date) {
  return [
    "## Task " + number + ": " + title,
    "### rollout_summary_files",
    "- rollout_summaries/example.md (cwd=" + path +
      ", rollout_path=/log/private.jsonl, updated_at=" + time + ", thread_id=same-thread)",
    "### keywords",
    "- unrelated-index-detail",
  ].join("\n");
}

test("the build can inline the adapter and reads one Codex index for all sources", async () => {
  const embedded = vm.runInNewContext("(" + readMemories.toString() + ")");
  const text = [
    "# Task Group: Deployments",
    task(1, "\\\\?\\c:\\Repos\\Order API", "Test queue"),
    task(2, "C:\\Work\\SHIPPING\\"),
    task(3, "C:\\Work\\Shipping-old", "Private work"),
    "## Reusable knowledge",
    "- Send the parcel once. [Task 2]",
    "- Check the order ID. [Task 1]",
    "- Private details. [Task 3]",
    "- Private shared details. [Task 3] [Task 2]",
    "- Unscoped advice.",
    "# Unrelated notes mentioning C:\\Work\\Shipping",
    "- Private other notes.",
  ].join("\r\n");
  const reads = [];
  const rows = await embedded({
    provider: "codex", sources, readFile: async (input) => { reads.push(input); return file("\uFEFF" + text); },
  });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].relativePath, "~/.codex/memories/MEMORY.md");
  assert.equal(reads[0].allowMissing, true);
  assert.equal(rows[0].entries.length, 1);
  assert.equal(rows[1].entries.length, 1);
  assert.equal(rows[0].entries[0].body, "Send the parcel once.");
  assert.equal(rows[1].entries[0].title, "Check the order ID.");
  assert.equal(rows[0].entries[0].updatedAt, Date.parse(date));
  assert.match(rows[0].entries[0].path, /MEMORY\.md#L18$/);
  assert.doesNotMatch(JSON.stringify(rows), /private|unscoped|unrelated-index-detail|\.jsonl/i);
});

test("Codex does not confuse task numbers, mixed scopes, project names or similar paths", async () => {
  const text = [
    "# Task Group: Shipping",
    task(1, "/one/repo"),
    task(2, "/one/repo", "Later task", "2026-10-15T12:00:00Z"),
    "## User preferences",
    "- First preference. [Task 1]",
    "- Second preference. [Task 2]",
    "## Reusable knowledge",
    "- Shared within this scope.",
    "# Task Group: Shipping elsewhere",
    task(1, "/one/repo", "Mixed summary").split("### keywords")[0],
    "- rollout_summaries/other.md (cwd=/two/repo, updated_at=" + date + ")",
    "## User preferences",
    "- Mixed text. [Task 1]",
    "# Task Group: Misleading",
    task(1, "/one/Repo", "Wrong case"),
    "# Task Group: Generic",
    "## Task 1: No cwd",
    "- Mentions /one/repo",
    "## Reusable knowledge",
    "- Missing owner. [Task 1]",
  ].join("\n");
  const [row] = await readMemories({
    sources: [{ name: "Shipping", path: "/one/repo" }], provider: "codex",
    readFile: async () => file(text),
  });
  assert.equal(row.entries.length, 3);
  assert.equal(new Set(row.entries.map((m) => m.id)).size, 3);
  assert.equal(row.entries.at(-1).title, "First preference.");
  assert.doesNotMatch(JSON.stringify(row), /Mixed|Wrong case|Missing owner|No cwd/);
});

const updateName = "20261218-215800-review-rules.md";
const noteDir = "extensions/ad_hoc/notes/";
const noteSource = "- No task-local rollout summary; source: `" +
  noteDir + updateName + "` (2026-12-18). [ad-hoc note]";
const group = [
  "# Task Group: Review",
  "applies_to: cwd=\\\\?\\c:\\Work\\Shipping; reuse_rule=Only for this project.",
  "## Task 1: Review changes",
  "### rollout_summary_files",
  noteSource,
  "## User preferences",
  "- Check all screens. [Task 1] [ad-hoc note]",
].join("\n");

test("Codex accepts a group cwd for notes without a rollout, never overriding task ownership", async () => {
  const text = [
    group,
    task(2, "C:\\Repos\\Order API", "Another project"),
    task(3, "C:\\Work\\Shipping-old", "Another repo"),
    "## Reusable knowledge",
    "- Read order IDs. [Task 2]",
    "- Private details. [Task 3]",
    "- Mixed notes. [Task 1][Task 2]",
    "- Missing task. [Task 4]",
    "- No single project.",
    "# Task Group: No scope",
    "## Task 1: Unrelated",
    "### rollout_summary_files",
    noteSource,
    "## User preferences",
    "- Private notes. [Task 1]",
    "# Task Group: Conflicting metadata",
    "applies_to: cwd=C:/Work/Shipping; reuse_rule=One.",
    "applies_to: cwd=C:/Repos/Order API; reuse_rule=Two.",
    "## Task 1: Ambiguous",
    "## Reusable knowledge",
    "- Conflicting notes. [Task 1]",
  ].join("\r\n");
  const [home, project] = await readMemories({ provider: "codex", sources, readFile: async () => file(text) });
  assert.deepEqual(home.entries.map((e) => e.body), ["Check all screens."]);
  assert.match(home.entries[0].path, /MEMORY\.md#L7$/);
  assert.deepEqual(project.entries.map((e) => e.body), ["Read order IDs."]);
});

test("different task groups from the same Codex thread open distinct details", async () => {
  const text = ["First", "Second"].map((label) => [
    "# Task Group: " + label, task(1, sources[0].path), "## User preferences", "- " + label + " note. [Task 1]",
  ].join("\n")).join("\n");
  const [row] = await readMemories({ provider: "codex", sources, readFile: async () => file(text) });
  assert.deepEqual(row.entries.map((entry) => entry.body).sort(), ["First note.", "Second note."]);
  assert.notEqual(row.entries[0].id, row.entries[1].id);
});

const customHome = "D:/Profiles/Work";
const directory = customHome + "/memories/" + noteDir.slice(0, -1);
const update = [
  "# Review preferences", "", "僅適用於此專案（cwd=C:\\Work\\Shipping）。", "",
  "- Check all screens.", "- Keep tests local.",
].join("\r\n");

function codexNotes(index, notes, extra) {
  return readMemories({
    provider: "codex", home: customHome, sources,
    listEntries: async ({ cwd, directoryPath }) => {
      if (cwd !== directory || directoryPath !== "") throw Error("Wrong provider directory");
      return { entries: Object.keys(notes).map((path) => ({ path, kind: "file" })) };
    },
    readFile: async ({ relativePath }) => {
      if (relativePath === customHome + "/memories/MEMORY.md") return index ? file(index) : missing;
      const text = notes[relativePath.slice(directory.length + 1)];
      return text ? file(text) : missing;
    },
    ...extra,
  });
}

test("an explicitly scoped Codex note is visible before the first consolidation, one reference per bullet", async () => {
  const [home, project] = await codexNotes("", { [updateName]: "\uFEFF" + update });
  assert.deepEqual(home.entries.map((e) => e.title), ["Check all screens.", "Keep tests local."]);
  assert.ok(home.entries.every((e) => e.pending && e.updatedAt === new Date(2026, 11, 18, 21, 58).getTime()));
  assert.deepEqual(home.entries.map((e) => e.path), [5, 6].map((line) => directory + "/" + updateName + "#L" + line));
  assert.notEqual(home.entries[0].id, home.entries[1].id);
  assert.deepEqual(project.entries, []);
  assert.doesNotMatch(JSON.stringify(home.entries), /cwd=|Review preferences/);
});

test("a scoped consolidation replaces a whole note even after rewording, with no cross-project suppression", async () => {
  const notes = { [updateName]: update };
  const text = group.replace("Check all screens.", "Review locally on each display.");
  const [home] = await codexNotes(text, notes);
  assert.deepEqual(home.entries.map((e) => e.title), ["Review locally on each display."]);
  assert.match(home.entries[0].path, /MEMORY\.md#L7$/);
  assert.ok(!home.entries[0].pending);
  assert.equal(home.entries[0].updatedAt, new Date(2026, 11, 18, 21, 58).getTime());
  const elsewhere = text.replace(/applies_to:.+/, "applies_to: cwd=C:/Repos/Order API");
  const [agent, other] = await codexNotes(elsewhere, notes);
  assert.equal(agent.entries.filter((e) => e.pending).length, 2);
  assert.equal(other.entries.length, 1);
  assert.ok(!other.entries[0].pending);
});

test("without an explicit source citation, only a matching bullet in this project loses Pending", async () => {
  const index = [
    "# Task Group: Mixed scopes",
    task(1, sources[0].path), task(2, sources[1].path),
    "## User preferences",
    "- Check all screens. [Task 1] [ad-hoc note]",
    "- Keep tests local. [Task 2]",
    "- Example: " + noteDir + updateName + " [Task 1]",
  ].join("\n");
  const [home, other] = await codexNotes(index, { [updateName]: update });
  assert.deepEqual(home.entries.filter((r) => r.pending).map((r) => r.title), ["Keep tests local."]);
  assert.equal(home.entries.length, 3);
  assert.match(home.entries.find((r) => r.title === "Check all screens.").path, /MEMORY\.md#/);
  assert.equal(other.entries.length, 1);
  assert.ok(!other.entries[0].pending);
});

test("untrusted notes cannot cross scopes through examples, multiple owners or external file names", async () => {
  const notes = {
    "20261218-212000-mixed.md": "(cwd=C:/Work/Shipping) (cwd=C:/Repos/Order API)\n- Ambiguous.",
    "20261218-212100-foreign.md": "cwd=C:/Work/Shipping-old\n- Wrong owner.",
    "20261218-212200-unscoped.md": "# Shipping\nSee C:/Work/Shipping.\n- No owner.",
    "20261218-212300-code.md": "Example\n~~~text\ncwd=C:/Work/Shipping\n- In a code block.",
    "20261218-212400-valid.md": "cwd=C:/Repos/Order API\n- Order only.\n  Follow-up detail.",
    "../outside.md": "cwd=C:/Work/Shipping\n- Traversal.",
    "nested/file.md": "cwd=C:/Work/Shipping\n- Nested.",
    "a.txt": "cwd=C:/Work/Shipping\n- Other file.",
  };
  const [agent, project] = await codexNotes("", notes);
  assert.deepEqual(agent.entries, []);
  assert.deepEqual(project.entries.map((e) => e.body), ["Order only.\nFollow-up detail."]);
});

test("scope-only summaries and plain timestamped requests remain attributable without synthetic titles", async () => {
  const index = [
    "# Task Group: Only one folder", "applies_to: cwd=C:/Work/Shipping; reuse_rule=Shipping only.",
    "## User preferences", "- Review before releasing. [ad-hoc note]",
    "# Task Group: General", "applies_to: cwd=any", "## General tips", "- No owner.",
  ].join("\n");
  const [agent, project] = await codexNotes(index, {
    [updateName]: "# Transfer\n\ncwd=C:/Repos/Order API\n\nKeep records local.",
  });
  assert.deepEqual(agent.entries.map((e) => e.body), ["Review before releasing."]);
  assert.deepEqual(project.entries.map((e) => e.body), ["Keep records local."]);
  assert.ok(project.entries[0].pending);
  assert.match(project.entries[0].path, /#L5$/);
});

test("the optional Codex notes folder can be absent or incomplete without losing the consolidated index", async () => {
  const missingFolder = await codexNotes(group, {}, {
    listEntries: async () => { throw { failure: "workspace_root_not_found" }; },
  });
  assert.equal(missingFolder[0].entries.length, 1);
  assert.ok(missingFolder.every((s) => !s.error));
  const partial = await codexNotes(group, {}, {
    listEntries: async () => { throw new Error("private host detail"); },
  });
  assert.equal(partial[0].entries.length, 1);
  assert.match(partial[0].error, /incomplete/);
  assert.doesNotMatch(JSON.stringify(partial), /private host/);
  const controller = new AbortController();
  await assert.rejects(codexNotes(group, {}, {
    signal: controller.signal,
    listEntries: async () => { controller.abort(); return { entries: [] }; },
  }), { name: "AbortError" });
});

test("Claude reads direct Markdown notes only, including unindexed notes, for the right folder", async () => {
  const dir = "~/.claude/projects/C--Repos-Order-API/memory";
  const names = ["MEMORY.md", "old.md", "new.md", "other.json", ".hidden.md", "../outside.md", "sub/hidden.md"];
  const reads = [];
  const rows = await readMemories({
    provider: "claude", sources,
    listEntries: async ({ cwd, directoryPath }) => {
      assert.equal(directoryPath, "");
      if (cwd !== dir) throw { failure: "workspace_root_not_found" };
      return { entries: names.map((path) => ({ path, kind: "file" })).concat({ path: "dir.md", kind: "directory" }) };
    },
    readFile: async ({ cwd, relativePath }) => {
      assert.equal(cwd, sources[1].path);
      reads.push(relativePath);
      if (relativePath === dir + "/MEMORY.md") return file("- [Old](old.md)\n- [Other](../outside.md)");
      if (relativePath === dir + "/new.md") return file([
        "\uFEFF---", "description: 'Don''t retry'", "name: an internal name",
        "created: 2026-09-01", "modified: \"" + date + "\"", "---", "Only one email.",
      ].join("\r\n"));
      return file("---\nname: \"Archived\"\nmodified: broken\n---\nEarlier note.");
    },
  });
  assert.deepEqual(reads.sort(), ["new.md", "old.md"].map((f) => dir + "/" + f));
  assert.deepEqual(rows[0], { ...sources[0], entries: [] });
  const [a, b] = rows[1].entries;
  assert.equal(a.title, "Don't retry");
  assert.equal(a.body, "Only one email.");
  assert.equal(a.updatedAt, Date.parse(date));
  assert.equal(a.createdAt, Date.parse("2026-09-01"));
  assert.equal(b.title, "Archived");
  assert.equal(b.updatedAt, 0);
  assert.equal(b.createdAt, undefined);
});

test("an older client can read Claude's index without following external paths", async () => {
  const links = ["../auth.md", "\\\\host\\other.md", "/external.md", "%2e%2e%2fother.md", "C:private.md",
    "http://example.com/a.md", "dir/name.md", "a.txt", ".hidden.md", "COM1.md", "note.md", "note.md"];
  const reads = [];
  const [row] = await readMemories({
    provider: "claude", sources: [sources[0]],
    readFile: async ({ relativePath }) => {
      reads.push(relativePath);
      return file(relativePath.endsWith("/MEMORY.md") ?
        links.map((href) => "- [Title](" + href + ")").join("\n") : "One note.");
    },
  });
  assert.equal(row.entries.length, 1);
  assert.deepEqual(reads, ["MEMORY.md", "note.md"].map((n) => "~/.claude/projects/C--Work-Shipping/memory/" + n));
});

test("missing memory, partial reads and provider failures remain distinguishable", async () => {
  const input = { sources, provider: "codex" };
  const blank = await readMemories({ ...input, readFile: async () => missing });
  assert.ok(blank.every((row) => row.entries.length === 0 && !row.error));
  const broken = await readMemories({
    ...input, readFile: async () => { throw new Error("do not relay path details"); },
  });
  assert.ok(broken.every((row) => row.error && !row.error.includes("path details")));
  const result = await readMemories({
    sources, provider: "claude",
    listEntries: async ({ cwd }) => {
      if (cwd.includes("Shipping")) throw new Error("permission denied");
      return { entries: ["good.md", "failed.md", "outside.md"].map((path) => ({ path, kind: "file" })) };
    },
    readFile: async ({ relativePath }) => ({
      ...file(relativePath), truncated: relativePath.endsWith("failed.md"), readOnly: relativePath.endsWith("outside.md"),
    }),
  });
  assert.ok(result.every((row) => row.error));
  assert.equal(result[0].entries.length, 0);
  assert.equal(result[1].entries.length, 1);
  assert.match(result[1].entries[0].path, /good\.md$/);
});

test("a refresh sees edits without a second memory store, and an aborted refresh returns no data", async () => {
  let revision = 0;
  const input = {
    provider: "claude", sources: [sources[0]],
    readFile: async () => file("A direct index note, revision " + ++revision),
  };
  const [before] = await readMemories(input);
  const [after] = await readMemories(input);
  assert.equal(before.entries[0].id, after.entries[0].id);
  assert.notEqual(before.entries[0].body, after.entries[0].body);
  const controller = new AbortController();
  await assert.rejects(readMemories({
    ...input, signal: controller.signal,
    readFile: async () => { controller.abort(); return file("stale"); },
  }), { name: "AbortError" });
});

test("no provider fallback, unscoped reads or network directories", async () => {
  let calls = 0;
  const api = { readFile: async () => { calls++; return missing; } };
  const unknown = await readMemories({ ...api, sources, provider: "other" });
  const invalid = await readMemories({
    ...api, provider: "claude", sources: ["", "relative", "C:/repo/../other", "\\\\host\\share"].map((path) => ({ path })),
  });
  assert.deepEqual(await readMemories({ ...api, provider: "codex", sources: [] }), []);
  assert.ok([...invalid, ...unknown].every((row) => row.error));
  assert.equal(calls, 0);
});

test("automatic memory sources must be unique child paths, explicit links retain their aliases", () => {
  const auto = path => ({ name: "repo", path, discovered: true });
  const explicit = { name: "My alias", path: "D:/Other" };
  const good = auto("C:/HOME/App");
  const rows = [good, auto("c:\\home\\app\\"), auto("C:/home/app2"), auto("C:/home-old/a"),
    auto("C:/home/../other"), auto("C:/home"), auto("C:/Home//bad"), auto("D:/Other"), explicit];
  assert.deepEqual(memoryFolders("C:\\home\\", rows, ["C:/home/app2/"]), [good, explicit]);
  assert.deepEqual(memoryFolders("/work", [auto("/work/a"), auto("/work/A")], ["/work/A"]), [auto("/work/a")]);
});

test("hiding a colliding Claude source cannot expose its notes through the other name", async () => {
  let reads = 0;
  const rows = await readMemories({
    provider: "claude", sources: [{ path: "C:/Team/a-b" }], excludedFolders: ["c:/team/a_b"],
    readFile: async () => { reads++; return file("Private details"); },
  });
  assert.equal(reads, 0);
  assert.match(rows[0].error, /Multiple project paths/);
});

test("Claude project-folder collisions never merge memories across sources", async () => {
  let reads = 0;
  const rows = await readMemories({
    provider: "claude", sources: [{ path: "C:/Team/a-b" }, { path: "c:/team/a_b" }],
    readFile: async () => { reads++; return file("Private details"); },
  });
  assert.equal(reads, 0);
  assert.ok(rows.every((row) => !row.entries.length && row.error));
});

test("a Claude directory check still counts reused front matter against the shared read budget", async () => {
  const root = "~/.claude/projects/C--Work-Shipping/memory/";
  const path = root + "large.md";
  const existing = { path, id: path, title: "Title", body: "Small body", sourceLength: 4 * 1024 * 1024 - 2 };
  const reads = [];
  const [row] = await readMemories({
    provider: "claude", sources: sources.slice(0, 1), reusableNotes: new Map([[path, existing]]),
    listEntries: async () => ({ entries: ["large.md", "new.md"].map(path => ({ path, kind: "file" })) }),
    readFile: async ({ relativePath }) => { reads.push(relativePath); return file("Too large"); },
  });
  assert.deepEqual(reads, [root + "new.md"]);
  assert.deepEqual(row.entries, [existing]);
  assert.match(row.error, /incomplete/);
});

test("read up to 256 Claude notes per source with bounded concurrency and flag only overflow", async () => {
  let running = 0, peak = 0;
  const rows = await readMemories({
    provider: "claude", sources,
    listEntries: async ({ cwd }) => ({
      entries: Array.from({ length: cwd.includes("Shipping") ? 256 : 257 }, (_, i) => ({ path: i + ".md", kind: "file" })),
    }),
    readFile: async () => {
      running++;
      peak = Math.max(peak, running);
      await Promise.resolve();
      running--;
      return file("Check the mailbox.");
    },
  });
  assert.deepEqual(rows.map(row => row.entries.length), [256, 256]);
  assert.ok(!rows[0].error);
  assert.match(rows[1].error, /incomplete/);
  assert.equal(peak, 4);
});
