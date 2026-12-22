"use strict";

// T3 owns discovery. Only its child repositories are automatic. Explicit
// links may be outside the home and always keep their own name and order.
function memoryFolders(root, tracked, excluded = []) {
  const key = path => {
    const value = path.replaceAll("\\", "/").replace(/\/+$/, "");
    return /^(?:[a-z]:|\/\/)/i.test(value) ? value.toLowerCase() : value;
  };
  const prefix = key(root) + "/";
  const skip = new Set(excluded.map(key));
  for (const f of tracked) if (!f.discovered) skip.add(key(f.path));
  return tracked.filter(f => {
    if (!f.discovered) return true;
    const path = key(f.path);
    if (f.discovered !== true || skip.has(path) || !path.startsWith(prefix) ||
        path.slice(prefix.length).split("/").some(part => !part || part === "." || part === "..")) return false;
    skip.add(path);
    return true;
  });
}

// Kept self-contained so the build can embed it in T3's existing frontend bundle.
// No persistent store, shell, provider calls or writes. Never treat a memory as a command.
async function readMemories({ provider, sources, excludedFolders = [], home, readFile, listEntries, signal,
  codexVersion, maxClaudeNotes = 256, reusableNotes }) {
  const rows = sources.map(({ name, path }) => ({ name, path, entries: [] }));
  if (!rows.length) return rows;
  const unavailable = "Could not read native memory.";
  const partial = "Some native memories are unavailable or incomplete.";
  let codexFile, notesDir;
  function selectIndex(version) {
    const dir = (home || "~/.codex") + (version === "v2" ? "/memories_v2" : "/memories");
    codexFile = dir + "/MEMORY.md";
    notesDir = dir + "/extensions/ad_hoc/notes";
  }
  const check = () => signal?.throwIfAborted();
  const stamp = (v) => {
    if (!/^\d{4}-\d{2}-\d{2}(?:[T ]|$)/.test(v || "")) return 0;
    const time = Date.parse(v);
    return Number.isFinite(time) ? time : 0;
  };
  const shorten = (s) => s.length > 220 ? s.slice(0, 219) + "…" : s;
  const hostPath = (value) => {
    if (typeof value !== "string" || /[\x00-\x1f]/.test(value)) return "";
    const p = value.replaceAll("\\", "/").replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
    if (!/^(?:[a-z]:\/|\/(?!\/))/i.test(p) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(p)) return "";
    return p.replace(/([^:])\/+$/, "$1");
  };
  const key = (value) => {
    const p = hostPath(value);
    return /^[a-z]:\//i.test(p) ? p.toLowerCase() : p;
  };
  const valid = rows.filter((row) => {
    if (key(row.path)) return true;
    row.error = "An absolute project path is required.";
    return false;
  });
  if (!valid.length) return rows;

  async function read(row, relativePath) {
    check();
    const result = await readFile({ cwd: row.path, relativePath, allowMissing: true });
    check();
    if (result?.exists === false) return null;
    if (typeof result?.contents !== "string" || result.truncated || result.readOnly) {
      throw new Error(unavailable);
    }
    return result.contents.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();
  }

  // Claude Code writes one Markdown note per memory. Its MEMORY.md is usually an
  // index, but older folders sometimes only have an inline, human-written index.
  const filenameOK = (name) => typeof name === "string" && name.length <= 255 &&
    /^[^.\s].*\.md$/i.test(name) &&
    !/[\\/:*?"<>|#%\x00-\x1f]/.test(name) &&
    !/^(?:con|nul|aux|prn|com\d|lpt\d)\./i.test(name);

  function note(text, path) {
    const front = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
    const field = (name) => {
      const raw = front?.[1].match(new RegExp("^" + name + ":[ \\t]*(.*)$", "m"))?.[1].trim();
      if (!raw || /^[>|][+-]?$/.test(raw)) return "";
      if (/^".*"$/.test(raw)) {
        try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
      }
      return /^'.*'$/.test(raw) ? raw.slice(1, -1).replaceAll("''", "'") : raw;
    };
    const body = text.slice(front?.[0].length || 0).trim();
    const title = field("description") || field("name") || body.split("\n", 1)[0].replace(/^#+\s*/, "");
    const createdAt = stamp(field("created") || field("created_at"));
    const updatedAt = stamp(field("modified") || field("updated_at")) || createdAt;
    return {
      id: path, path, title: shorten(title || path.split("/").pop()), body: body || title,
      updatedAt, ...(createdAt ? { createdAt } : {}), sourceLength: text.length,
    };
  }

  // Bound reads per refresh and in flight, even with many attached projects.
  async function each(items, work) {
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
      while (index < items.length) {
        check();
        await work(items[index++]);
      }
    }));
  }

  async function claude() {
    const jobs = [];
    const memoryDir = (path) =>
      (home || "~/.claude") + "/projects/" + path.replace(/[^a-z0-9]/gi, "-") + "/memory";
    // Claude's folder encoding is lossy. Never assign another project's notes
    // when two different registered paths produce the same native directory.
    const owners = new Map();
    // A hidden source must still block an ambiguous directory, without reading it.
    for (const path of [...valid.map(row => row.path), ...excludedFolders]) {
      const owner = key(path);
      const id = memoryDir(owner);
      const unique = !owners.has(id) || owners.get(id) === owner;
      owners.set(id, unique ? owner : null);
    }
    await each(valid, async (row) => {
      const dir = memoryDir(hostPath(row.path));
      if (!owners.get(memoryDir(key(row.path)))) {
        row.error = "Multiple project paths match the same Claude memory folder.";
        return;
      }
      try {
        let names;
        if (listEntries) {
          const { entries, truncated } = await listEntries({ cwd: dir, directoryPath: "" });
          if (truncated) row.error = partial;
          names = entries.filter((e) => e.kind === "file" && filenameOK(e.path)).map((e) => e.path);
        }
        const indexName = names?.find((v) => /^memory\.md$/i.test(v)) || "MEMORY.md";
        const indexPath = dir + "/" + indexName;
        let index = "";
        if (!names || names.length === 1 && names.includes(indexName)) {
          try { index = await read(row, indexPath) || ""; }
          catch { check(); row.error = partial; }
        }
        // Without listing support follow only plain Markdown names in this same directory.
        const links = Array.from(index.matchAll(/\[[^\]\n]*\]\(([^)\n]*)\)/g), (m) => m[1]);
        names = [...new Set((names || links.filter(filenameOK)).filter((n) => !/^memory\.md$/i.test(n)))];
        if (index && !links.length && !names.length) row.entries.push(note(index, indexPath));
        if (names.length > maxClaudeNotes) row.error = partial;
        for (const name of names.slice(0, maxClaudeNotes)) jobs.push({ row, path: dir + "/" + name });
      } catch (error) {
        check();
        if (error?.failure !== "workspace_root_not_found") row.error = unavailable;
      }
    });
    let remaining = 4 * 1024 * 1024;
    await each(jobs, async ({ row, path }) => {
      if (remaining <= 0) { row.error = partial; return; }
      try {
        // Only reuse notes still in this authorized directory listing. Cached
        // entries count towards the same budget, including their front matter.
        const previous = reusableNotes?.get(path);
        const text = previous ? null : await read(row, path);
        if (!previous && !text) return;
        remaining -= previous ? previous.sourceLength : text.length;
        if (remaining < 0) { row.error = partial; return; }
        row.entries.push(previous ?? note(text, path));
      } catch {
        check();
        row.error = partial;
      }
    });
  }

  // Only explicit working directories can identify a project. A task can
  // override its group. Conflicting or unknown paths must never inherit it.
  const scopes = new Map(valid.map((row) => [key(row.path), row]));
  const consolidated = new Map(valid.map((row) => [row, new Set()]));
  function codex(text) {
    // One native thread may appear in multiple groups with the same task number.
    const occurrences = new Map();
    let tasks, task, section, bullets, groupRow;
    function finishGroup() {
      if (!tasks) return;
      const all = [...tasks.values()];
      if (!all.length && groupRow && bullets.length) {
        all.push({ number: 0, key: "group", seq: 0, time: 0 });
      }
      for (const item of all) {
        if (item.row === undefined) item.row = groupRow;
        if (!item.row) continue;
        if (item.notes) {
          item.key ??= item.notes[0];
          if (!item.time) item.time = Math.max(...item.notes.map(noteTime));
        }
        const base = "codex:" + (item.key || item.line) + ":" + item.number;
        const count = occurrences.get(base) || 0;
        occurrences.set(base, count + 1);
        item.id = count ? base + ":group" + count : base;
      }
      // Unlabelled group knowledge can only be used if the entire group is scoped.
      function owner(refs) {
        const row = refs[0]?.row;
        return row && refs.every((ref) => ref?.row === row) ? row : null;
      }
      for (const { line, value, current } of bullets) {
        const ids = [...value.matchAll(/\[Task\s+(\d+)\]/gi)].map((m) => m[1]);
        const refs = ids.length ? ids.map((id) => tasks.get(id)) : current ? [current] : all;
        if (current && !refs.includes(current)) refs.push(current);
        const row = owner(refs);
        if (!row) continue;
        const body = value.replace(/\[Task\s+\d+\]/gi, "").replace(/\s*\[ad-hoc note\]\s*$/i, "").trim();
        if (!body) continue;
        const basis = refs[0];
        const updatedAt = Math.max(...refs.map((ref) => ref.time));
        const notes = refs.flatMap((ref) => ref.notes || []);
        for (const ref of refs) ref.hasNotes = true;
        row.entries.push({
          id: basis.id + ":" + basis.seq++, path: codexFile + "#L" + line,
          title: shorten(body), body, updatedAt, ...(notes.length ? { notes } : {}),
        });
      }
      for (const item of all) {
        if (!item.row) continue;
        if (item.hasNotes) {
          // A cited update can become several rewritten preferences. Retire
          // its pending copy only for a project with a visible result.
          for (const name of item.notes || []) consolidated.get(item.row).add(name);
          continue;
        }
        if (!item.title) continue;
        item.row.entries.push({
          id: item.id + ":task", path: codexFile + "#L" + item.line,
          title: shorten(item.title), body: item.title, updatedAt: item.time,
        });
      }
    }
    for (const [i, line] of text.split("\n").entries()) {
      if (/^#\s/.test(line) || !tasks) {
        finishGroup();
        tasks = new Map();
        groupRow = /^# Task Group:/i.test(line) ? undefined : null;
        task = null;
        section = "";
        bullets = [];
      }
      if (!tasks.size && /^applies_to:/i.test(line)) {
        const cwd = line.match(/^applies_to:\s*cwd=([^;]+)(?:;|$)/i)?.[1].trim();
        groupRow = groupRow === undefined ? scopes.get(key(cwd)) || null : null;
        continue;
      }
      const heading = line.match(/^## Task\s+(\d+):\s*(.+)$/i);
      if (heading) {
        task = { title: heading[2], number: heading[1], line: i + 1, seq: 0, time: 0 };
        tasks.set(heading[1], task);
        section = "";
        continue;
      }
      if (/^##+\s/.test(line)) {
        if (/^##\s/.test(line)) task = null;
        section = line.replace(/^#+\s*/, "").trim().toLowerCase();
        continue;
      }
      if (!/^[-*]\s+/.test(line)) continue;
      if (section === "rollout_summary_files" && task) {
        const cwd = line.match(/\(cwd=(.*?)(?=,\s*(?:rollout_path|updated_at|thread_id)=|\)\s*$)/)?.[1];
        if (cwd || line.includes("cwd=")) {
          const row = scopes.get(key(cwd)) || null;
          if (task.row === undefined) task.row = row;
          else if (task.row !== row) task.row = null;
        }
        task.time = Math.max(task.time, stamp(line.match(/\bupdated_at=([^,)]+)/)?.[1].trim()));
        const source = line.slice(2).replaceAll("\\", "/").match(
          /(?:^|;\s*)(?:source:\s*)?\x60?extensions\/ad_hoc\/notes\/([^/\x60]+?\.md)(?=\x60|$|\s)/i
        )?.[1];
        if (filenameOK(source)) (task.notes ??= []).push(source);
        task.key ??= line.match(/\bthread_id=([a-z0-9_-]+)/i)?.[1] ||
          line.match(/\/([^/]+\.md)\s+\(cwd=/)?.[1];
      } else if (/^(?:user preferences|reusable knowledge|failures and how to do differently|general tips)$/.test(section)) {
        bullets.push({ line: i + 1, value: line.slice(2).trim(), current: task });
      }
    }
    finishGroup();
  }

  // Codex's timestamped update notes are local files, not yet evidence that
  // the provider has incorporated the request into its consolidated memory.
  function noteTime(name) {
    const date = /^(\d{4})-?(\d{2})-?(\d{2})[-T](\d{2})[-:]?(\d{2})[-:]?(\d{2})(Z?)-/.exec(name);
    if (!date) return 0;
    const [, y, m, d, h, min, sec, zone] = date;
    return stamp(y + "-" + m + "-" + d + "T" + h + ":" + min + ":" + sec + zone);
  }

  function pendingNote(name, text, indexed) {
    // Scope must be declared in the preamble, never inferred from a title,
    // filename, folder mentioned in prose or the currently selected chat.
    const lines = text.split("\n");
    const items = [];
    let row, fence, paragraph;
    for (const [i, line] of lines.entries()) {
      const delimiter = line.match(/^\s*(\x60{3,}|~{3,})/)?.[1];
      if (delimiter) {
        if (!fence) fence = delimiter;
        else if (delimiter.startsWith(fence)) fence = null;
        continue;
      }
      if (fence) continue;
      if (/\bcwd\s*[:=].*\bcwd\s*[:=]/i.test(line)) return;
      const cwd = line.match(/^(?:applies_to:\s*)?cwd\s*[:=]\s*([^;]+)/i)?.[1] ||
        line.match(/[（(]cwd=([^）)]+)[）)]/i)?.[1];
      if (cwd) {
        const owner = scopes.get(key(cwd.trim()));
        if (!owner || (row && row !== owner) || items.length || /^[#>*-]/.test(line)) return;
        row = owner;
      } else if (/^[-*]\s+\S/.test(line)) {
        if (!row) return;
        items.push({ line: i + 1, body: line.slice(2).trim() });
      } else if (items.length && /^\s+\S/.test(line)) {
        items.at(-1).body += "\n" + line.trim();
      } else if (row && !items.length && line.trim() && !/^(?:#|---)/.test(line)) {
        if (!paragraph) paragraph = { line: i + 1, body: line.trim() };
        else paragraph.body += "\n" + line.trim();
      }
    }
    if (!row || consolidated.get(row).has(name)) return;
    if (!items.length && paragraph) items.push(paragraph);
    const updatedAt = noteTime(name);
    for (const { line, body } of items) {
      if (indexed.get(row).has(body)) continue;
      const path = notesDir + "/" + name + "#L" + line;
      row.entries.push({ id: path, path, title: shorten(body.split("\n", 1)[0]), body, updatedAt, pending: true, notes: [name] });
    }
  }

  async function codexNotes() {
    if (!listEntries) return;
    const incomplete = () => { for (const row of valid) row.error = partial; };
    let names;
    try {
      const { entries, truncated } = await listEntries({ cwd: notesDir, directoryPath: "" });
      names = [...new Set(entries.filter((e) => e.kind === "file" && filenameOK(e.path)).map((e) => e.path))];
      if (truncated || names.length > 128) incomplete();
    } catch (error) {
      check();
      if (error?.failure !== "workspace_root_not_found") incomplete();
      return;
    }
    let remaining = 4 * 1024 * 1024;
    const indexed = new Map(valid.map((row) => [row, new Set(row.entries.map((e) => e.body))]));
    await each(names.sort().reverse().slice(0, 128), async (name) => {
      if (remaining <= 0) return incomplete();
      try {
        const text = await read(valid[0], notesDir + "/" + name);
        if (!text) return;
        remaining -= text.length;
        if (remaining < 0) return incomplete();
        pendingNote(name, text, indexed);
      } catch {
        check();
        incomplete();
      }
    });
  }

  check();
  if (provider === "claude") await claude();
  else if (provider === "codex") {
    try {
      selectIndex(codexVersion);
      let index = await read(valid[0], codexFile);
      // The panel can read the indexes but should not read provider config
      // containing secrets. Never combine two generations of the same store.
      if (index === null && codexVersion === "auto") {
        selectIndex("v2");
        index = await read(valid[0], codexFile);
        if (index === null) selectIndex("v1");
        else codexVersion = "v2";
      }
      if (codexVersion === "v2" && !/^# Task Group:/im.test(index || "")) {
        for (const row of valid) row.error = unavailable;
      } else {
        if (index) codex(index);
        await codexNotes();
      }
    } catch {
      check();
      for (const row of valid) row.error = unavailable;
    }
  } else {
    for (const row of valid) row.error = "Native memory is unavailable for this provider.";
  }
  check();
  const order = new Intl.Collator(undefined, { numeric: provider === "codex" });
  for (const row of rows) {
    row.entries.sort((a, b) => b.updatedAt - a.updatedAt || order.compare(a.path, b.path));
  }
  return rows;
}

// Use the same input in the browser and Node. A draft may outlive a login,
// provider switch, edit, consolidation, or project move. Treat it as stale then.
function referenceInput(grant, source, item) {
  let root = source.replaceAll("\\", "/").replace(/\/+$/, "");
  if (/^[a-z]:\//i.test(root)) root = root.toLowerCase();
  const file = item.path.replaceAll("\\", "/").match(/\/(?:memories(?:_v2)?\/|projects\/[^/]+\/memory\/).+$/)?.[0];
  return JSON.stringify([grant.environment, grant.agent, grant.provider, grant.instance, grant.account,
    root, file, item.title, item.body, !!item.pending]);
}

module.exports = { memoryFolders, readMemories, referenceInput };
