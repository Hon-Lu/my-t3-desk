"use strict";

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

function pathKey(p) {
  const key = p.replaceAll("\\", "/").replace(/\/+$/, "");
  return /^(?:[a-z]:|\/\/)/i.test(key) ? key.toLowerCase() : key;
}
const providerOf = (id, providers) => {
  const driver = providers.find((p) => p.instanceId === id)?.driver ?? id;
  return driver === "claudeAgent" ? "claude" : driver === "codex" ? "codex" : id ? "other" : "unknown";
};

// An unknown or managed provider home must not fall through to another
// account's default memory. T3 can also redact environment values.
function memoryHome(provider, instance, runtimeHome) {
  if (provider !== "claude" && provider !== "codex") return null;
  const { config = {}, environment = [] } = instance ?? {};
  if (config.setupMode === "managed" && !runtimeHome) return null;
  const key = provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const override = environment.find((item) => item.name === key);
  const home =
    runtimeHome ||
    config.shadowHomePath?.trim() ||
    config.homePath?.trim() ||
    (override ? override.value : provider === "codex" ? "~/.codex" : "~/.claude");
  if (
    typeof home !== "string" ||
    !/^(?:~\/|[a-z]:[\\/]|\/(?!\/))/i.test(home) ||
    /[\x00-\x1f]|(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(home)
  )
    return null;
  return home.replaceAll("\\", "/").replace(/\/+$/, "") || null;
}

// No provider credentials or note bodies are written to the Home store.
// These receipts are scoped to the account, Home and source directory.
function createMemoryIndex(api) {
  function timestamp(value) {
    const time = value?.epochMilliseconds ?? value;
    const ms = typeof time === "number" ? time : Date.parse(time || "");
    return Number.isFinite(ms) && ms > 0 && ms < 8640000000000000 ? ms : 0;
  }

  function key(ctx, feature) {
    return JSON.stringify([feature, ctx.environmentId, ctx.agent.id]);
  }

  // A local change detector, never used for authorization or file identity.
  function revision(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(36);
  }

  function memoryIndex(ctx, sources) {
    const { provider, instanceId } = ctx.thread;
    // v1 flagged every dated file on discovery. Start a clean baseline per
    // provider account rather than copying that historical notification noise.
    const account = revision(JSON.stringify([instanceId, ctx.memoryAccount]));
    const cacheKey = key(ctx, "seen-v2-" + provider + ":" + account);
    const seen = api.store(cacheKey) || {};
    const next = {};
    // Hiding a source should not mark its unread items as seen when restored.
    for (const path of ctx.agent.hiddenFolders || []) {
      const origin = revision(path);
      if (seen[origin]) next[origin] = seen[origin];
    }
    const observedAt = Date.now();
    let changed = false;
    const groups = sources.map((source, index) => {
      const group = {
        name: index ? source.name : ctx.agent.name, path: source.path,
        home: index === 0, error: source.error, rows: [],
      };
      const origin = revision(source.path);
      const baseline = seen[origin]?.complete;
      const previous = seen[origin]?.items;
      if (source.error && !source.entries.length) {
        if (previous) next[origin] = seen[origin];
        return group;
      }
      // Keep tracking visible files during a partial scan. Missing files
      // only count as additions after we have observed a complete source.
      const receipts = source.error ? { ...previous } : {};
      next[origin] = { items: receipts, complete: !source.error || !!baseline };
      if (next[origin].complete !== baseline) changed = true;
      const pending = Object.values(previous || {}).filter((r) => r.pending);
      const items = source.entries.map((item) => {
        const title = item.title || item.path;
        const id = origin + "." + revision(item.id || item.path);
        return { item, id, title, version: revision(title + "\n" + item.body) };
      });
      // Codex may insert lines in front of existing items. Reserve unchanged
      // contents before interpreting a reused position as an edit.
      const moved = new Map(), claimed = new Set();
      if (provider === "codex" && previous) {
        const byVersion = new Map();
        for (const { id, version } of items) {
          if (previous[id]?.version === version) claimed.add(id);
        }
        for (const [id, receipt] of Object.entries(previous)) {
          if (claimed.has(id)) continue;
          if (!byVersion.has(receipt.version)) byVersion.set(receipt.version, []);
          byVersion.get(receipt.version).push(id);
        }
        for (const { id, version } of items) {
          if (previous[id]?.version === version) continue;
          const old = byVersion.get(version)?.pop();
          if (!old) continue;
          moved.set(id, previous[old]);
          claimed.add(old);
        }
      }
      for (const { item, title, id, version } of items) {
        const updated = timestamp(item.updatedAt);
        const created = timestamp(item.createdAt);
        const note = item.pending ? revision(item.notes?.[0] || item.path) : undefined;
        let last = moved.get(id) || previous?.[id];
        if (!moved.has(id) && claimed.has(id) && last?.version !== version) last = null;
        // A provider may reword several pending bullets into one entry. Use
        // exact content first. Otherwise carry a read only if all inputs were read.
        if (!last && !item.pending && pending.length) {
          const names = item.notes?.map(revision);
          const inputs = names?.length ? pending.filter((r) => names.includes(r.pending)) : pending;
          if (names?.length && inputs.length) {
            last = { version, read: inputs.every((r) => r.read),
              detected: inputs.reduce((max, r) => Math.max(max, r.detected || 0), 0) };
          }
        }
        const edited = !!last && last.version !== version;
        // Native dates may be absent or unchanged after an edit. Only stamp
        // real changes after discovery, never a refresh or a read action.
        const modified = edited || !!last?.modified || (created > 0 && updated > created);
        const date = modified ? updated || created : created || updated;
        const read = !edited && (last ? last.read : !baseline);
        const detected = edited ? observedAt : last?.detected || (!date && !read ? observedAt : 0);
        receipts[id] = { version, modified, detected, read, pending: note, batch: read ? last?.batch : undefined };
        if (previous?.[id]?.version !== version || last.pending !== note ||
            last.modified !== modified || last.detected !== detected) changed = true;
        group.rows.push({
          id, group, title, body: item.body, path: item.path, version, modified, pending: !!item.pending,
          at: date || detected, detected: !date && !!detected, recentAt: detected || date, unread: !read,
        });
      }
      if (previous && Object.keys(previous).length !== Object.keys(receipts).length) changed = true;
      group.rows.sort((a, b) => b.at - a.at);
      return group;
    });
    if (changed || Object.keys(next).length !== Object.keys(seen).length) {
      try {
        api.store(cacheKey, next);
      } catch {
        // Storage may be full. Native memories are still readable.
      }
    }
    const rows = groups.flatMap((group) => group.rows).sort((a, b) => b.at - a.at);
    groups.sort((a, b) => Number(b.home) - Number(a.home) || (b.rows[0]?.at || 0) - (a.rows[0]?.at || 0));

    function receiptFor(latest, row) {
      const receipt = latest?.[revision(row.group.path)]?.items?.[row.id];
      return receipt?.version === row.version ? receipt : null;
    }

    function syncRead(latest = api.store(cacheKey)) {
      for (const row of rows) {
        const receipt = receiptFor(latest, row);
        if (receipt) row.unread = !receipt.read;
      }
    }

    function markRead(row) {
      const latest = api.store(cacheKey);
      const receipt = receiptFor(latest, row);
      if (receipt && (!receipt.read || receipt.batch)) {
        receipt.read = true;
        delete receipt.batch;
        api.store(cacheKey, latest);
      }
      row.unread = false;
    }

    function unreadIn(row, group, modified) {
      return row.unread && (!group || row.group.path === group) &&
        (modified == null || row.modified === modified);
    }

    function hasUnread(group, modified) {
      return rows.some(row => unreadIn(row, group, modified));
    }

    function markAllRead(group, modified) {
      const latest = api.store(cacheKey);
      const batch = crypto.getRandomValues(new Uint32Array(2)).join("-");
      let changed = false;
      for (const row of rows) {
        if (!unreadIn(row, group, modified)) continue;
        const receipt = receiptFor(latest, row);
        if (!receipt || receipt.read) continue;
        receipt.read = true;
        receipt.batch = batch;
        changed = true;
      }
      if (!changed) return null;
      api.store(cacheKey, latest);
      syncRead(latest);
      // Only reverse this batch. A later individual read or a different
      // version clears the token, even if another tab handled the change.
      return () => {
        const current = api.store(cacheKey);
        let restored = false;
        for (const source of Object.values(current || {})) {
          for (const receipt of Object.values(source.items || {})) {
            if (receipt.batch !== batch) continue;
            receipt.read = false;
            delete receipt.batch;
            restored = true;
          }
        }
        if (restored) api.store(cacheKey, current);
        syncRead(current);
      };
    }

    // Keep Sources and search in provider order. On the two recent tabs,
    // prefer when a change was observed, breaking ties by the native date.
    let recent;
    function list({ group, search = "", modified = false }) {
      const q = search.trim().toLowerCase();
      const source = group ? groups.find((g) => g.path === group)?.rows || [] : rows;
      if (q) return source.filter((r) => [r.title, r.body, r.group.name].join(" ").toLowerCase().includes(q));
      if (group) return source;
      recent ??= rows.filter(row => row.recentAt).sort((a, b) => b.recentAt - a.recentAt);
      return recent.filter(row => row.modified === modified);
    }
    return { rows, groups, list, hasUnread, markRead, markAllRead, syncRead, cacheKey };
  }

  return memoryIndex;
}

function createHomeMemory(native, options, currentHome) {
  const { registry, files, present } = native;
  const env = () => currentHome()?.environmentId;
  const config = () => registry.get(present.serverConfigsAtom).get(env());
  const providers = () => registry.get(present.providersByEnvironmentAtom).get(env()) || [];
  const ref = threadId => ({ environmentId:env(), threadId });
  const prefix = "my-t3:home-memory:";
  function store(key, value) {
    if (arguments.length > 1) {
      localStorage.setItem(prefix + key, JSON.stringify(value));
      return value;
    }
    const json = localStorage.getItem(prefix + key);
    if (!json) return null;
    try {
      return JSON.parse(json);
    } catch {
      return null;
    }
  }
  function providerScope(instanceId) {
    const provider = providerOf(instanceId, providers());
    const instance = config()?.settings?.providerInstances?.[instanceId];
    const live = providers().find((p) => p.instanceId === instanceId);
    const base = !live?.enabled || instance?.enabled === false ? null : memoryHome(provider, instance, live?.runtimePaths?.homePath);
    const auth = live?.auth;
    // An instance can keep its name across logins. Never persist profile data.
    const memoryAccount = JSON.stringify([
      base, auth?.profileId, auth?.workspaceId, auth?.email || auth?.label, auth?.endpoint,
    ]);
    return { provider, memoryAccount, memoryBase: base };
  }
  function current() {
    const ctx = currentHome();
    if (!ctx) return null;
    const { thread, home } = ctx;
    const draft = native.drafts.getState().getComposerDraft(ref(thread.id));
    const instanceId = (draft?.modelSelectionExplicit && draft.activeProvider) ||
      thread.modelSelection?.instanceId || thread.providerInstanceId;
    const info = providerScope(instanceId);
    const folders = home.folders || [];
    const currentThread={ ...thread, instanceId, provider:info.provider };
    const catalog=providers();
    const threads=[currentThread,...(ctx.memoryRuns || []).map(run=>({
      ...run,provider:providerOf(run.instanceId,catalog),
    }))];
    return { ...ctx, ...info, agent:{...home,folders}, thread:currentThread, threads };
  }
  const run = (op,input,environmentId,read) => {
    if (environmentId !== env()) throw new Error("Home changed.");
    return options.run(op,input,read);
  };
  // Browsing never changes the Home model or guesses between custom accounts.
  function alternateMemory(ctx) {
    const active = ctx?.thread?.provider;
    if (active !== "claude" && active !== "codex") return null;
    const provider = active === "claude" ? "codex" : "claude";
    const catalog = providers();
    const candidates = catalog.filter(p => p.enabled && providerOf(p.instanceId, catalog) === provider);
    const standard = provider === "claude" ? "claudeAgent" : "codex";
    const target = candidates.length === 1 ? candidates[0] : candidates.find(p => p.instanceId === standard);
    if (!target) return null;
    const { instanceId } = target;
    return { ...ctx, ...providerScope(instanceId), thread: { ...ctx.thread, provider, instanceId } };
  }
  // A native edit reports an absolute path while T3 may use "~". Compare
  // only the provider-relative suffix. A hint is never a path to open.
  function memoryKey(path, provider) {
    if (typeof path !== "string") return;
    const pattern = provider === "claude"
      ? /(?:^|\/)(projects\/[^/]+\/memory\/[^/]+\.md)$/i
      : /(?:^|\/)(memories(?:_v2)?\/(?:memory\.md|extensions\/ad_hoc\/notes\/[^/]+\.md))$/i;
    return path.replaceAll("\\", "/").match(pattern)?.[1].toLowerCase();
  }

  // Subscribe to the running chat's existing projection, without loading history.
  function watchMemoryWrites(chat, notify) {
    const atom = native.detail.quietThreadAtom(ref(chat.id));
    const runId = chat.latestRun.runId;
    const seen = new Set();
    let previous;
    function check() {
      const items = registry.get(atom)?.projection?.turnItems;
      if (!items || items === previous) return;
      previous = items;
      // Limit work on streaming updates. Run completion covers older or omitted items.
      for (let i = items.length - 1; i >= 0 && i >= items.length - 32; i--) {
        const item = items[i];
        if (item.type !== "file_change" || item.runId !== runId || item.status !== "completed" ||
            seen.has(item.id)) continue;
        const paths = [item.fileName, ...(item.changes ?? []).flatMap(c => [c.path, c.oldPath])];
        const keys = paths.map(path => memoryKey(path, chat.provider)).filter(Boolean);
        if (!keys.length) continue;
        seen.add(item.id);
        notify(keys);
      }
    }
    check();
    return registry.subscribe(atom, check);
  }

  async function memories(signal, ctx = current(), probe) {
    if (!ctx) return [];
    const a = ctx.agent;
    const sources = [{ name: a.name, path: a.path }, ...a.folders];
    const base = ctx.memoryBase;
    const user = config()?.homeDirectory;
    const home =
      base && user && pathKey(base).startsWith(pathKey(user) + "/")
        ? "~" + base.slice(user.replace(/[\\/]+$/, "").length)
        : base;
    if (!home)
      return sources.map((s, i) => ({
        ...s,
        home: i === 0,
        entries: [],
        error: "Cannot identify this provider’s memory folder.",
      }));
    let reusableNotes;
    if (probe && ctx.thread.provider === "claude") {
      reusableNotes = new Map();
      for (const source of probe.previous) {
        for (const entry of source.entries) {
          const key = memoryKey(entry.path, "claude");
          if (key && !probe.changed.has(key)) reusableNotes.set(entry.path, entry);
        }
      }
    }
    const rows = await readMemories({
      signal, reusableNotes,
      provider: ctx.thread.provider,
      codexVersion: "auto",
      sources,
      excludedFolders: a.excludedFolders,
      home,
      readFile: (input) => run(files.readFile, input, ctx.environmentId, true),
      listEntries: (input) => run(files.listEntries, input, ctx.environmentId, true),
    });
    // Reused entries are the same objects. A quiet directory check needn't
    // make the panel hash every body and rebuild its current view.
    if (probe && rows.length === probe.previous.length && rows.every((row, i) => {
      const old = probe.previous[i];
      return row.path === old.path && row.name === old.name && row.error === old.error &&
        row.entries.length === old.entries.length && row.entries.every((entry, j) => entry === old.entries[j]);
    })) return probe.previous;
    return rows.map((r, i) => ({ ...r, home: i === 0 }));
  }
  const locale = () => /^zh/i.test(document.documentElement.lang) ? "zh" : "en";
  async function popup(event, trigger, items) {
    const keyboard = event.type === "keydown" || event.button === -1;
    const bounds = trigger.getBoundingClientRect();
    const anchor = keyboard ? {x:Math.round(bounds.left),y:Math.round(bounds.bottom)} :
      {x:event.clientX,y:event.clientY};
    const menu = items.map(({run,...item})=>item);
    const result = await native.homeMenu().show(menu, anchor, keyboard ? "keyboard" : "mouse", {minWidth:176});
    items.find(item => item.id === result && !item.disabled)?.run();
  }
  function undoNotice(title,undo) {
    const id = native.toastManager.add({type:"success",title,timeout:7000,
      actionProps:{"data-mta-memory-undo":"",children:locale()==="zh" ? "撤销" : "Undo",
        onClick:()=>{native.toastManager.close(id); undo();}}});
  }
  return createMemoryView({ locale, current, store, popup, undoNotice, changed:options.schedule,
    toast:title => native.toastManager.add({type:"warning",title}),
    memories, alternateMemory, watchMemoryWrites });
}

const graphemes = new Intl.Segmenter();
const paths = {
  home: "m3 10 9-7 9 7v10H3z M9 20v-7h6v7",
  close: "M6 6l12 12M6 18 18 6",
  right: "m9 5 7 7-7 7",
  left: "m15 5-7 7 7 7",
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 16v-4m0-4h.01",
  at: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8",
  book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M16 16l5 5",
  swap: "M3 7h17l-4-4M21 17H4l4 4",
  refresh: "M21 11a9 9 0 0 0-16-5L3 8m0-5v5h5m-5 5a9 9 0 0 0 16 5l2-2m0 5v-5h-5",
};

function node(tag, className, ...children) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children.filter((child) => child != null && child !== false));
  return el;
}
const div = (cls, ...children) => node("div", cls, ...children);
const span = (cls, ...children) => node("span", cls, ...children);

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name]);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.append(path);
  return svg;
}

// Render user and file content as text only. Network links, images and HTML
// from a memory or instruction file must not execute in the privileged client.
function inlineMarkdown(el, value) {
  for (const token of value.split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*)/)) {
    if (token.startsWith("\x60") && token.endsWith("\x60") && token.length > 2) el.append(node("code", "", token.slice(1, -1)));
    else if (token.startsWith("**") && token.endsWith("**") && token.length > 4) el.append(node("strong", "", token.slice(2, -2)));
    else el.append(token);
  }
  return el;
}

// Split only on structural pipes. Escaped pipes and inline code belong to the cell.
function tableCells(line) {
  const cells = [""];
  for (const token of line.trim().split(/(\\[\\|]|\x60[^\x60]*\x60|\|)/)) {
    if (token === "|") cells.push("");
    else cells[cells.length - 1] += token === "\\|" ? "|" : token;
  }
  if (cells.length === 1) return [];
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells.map(cell => cell.trim());
}

function markdownTable(lines, index) {
  const divider = lines[index + 1];
  if (!divider?.includes("|") || !/^[\s:|-]+$/.test(divider)) return;
  const headers = tableCells(lines[index]), rules = tableCells(divider);
  if (!headers.some(Boolean) || headers.length !== rules.length || !rules.every(rule => /^:?-+:?$/.test(rule))) return;
  const align = rules.map(rule => rule.endsWith(":") ? (rule.startsWith(":") ? "center" : "right") : "left");
  function row(values, tag) {
    const tr = node("tr");
    values.forEach((text, i) => {
      const cell = inlineMarkdown(node(tag), text);
      if (tag === "th") cell.scope = "col";
      cell.style.textAlign = align[i];
      tr.append(cell);
    });
    return tr;
  }
  const body = node("tbody");
  let next = index + 2;
  while (lines[next]?.includes("|") && !/^\s*\x60{3}/.test(lines[next])) {
    const values = tableCells(lines[next]);
    if (values.length !== headers.length) break;
    body.append(row(values, "td"));
    next++;
  }
  const table = node("table", "", node("thead", "", row(headers, "th")), body);
  return { element: div("mta-p-table", table), next };
}

function markdown(text) {
  const out = div("mta-p-markdown");
  // Very large pasted logs should stay selectable without one DOM node per line.
  if (text.length > 64000) {
    out.append(node("pre", "", text));
    return out;
  }
  let block = null;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*[\x60]{3}/.test(line)) {
      block = block ? null : node("pre");
      if (block) out.append(block);
    } else if (block) {
      block.append(line + "\n");
    } else if (line.trim()) {
      const table = line.includes("|") && markdownTable(lines, i);
      if (table) {
        out.append(table.element);
        i = table.next - 1;
        continue;
      }
      const [, leader, value] = /^(#{1,6}|[-*])\s+(.+)$/.exec(line) || ["", "", line];
      const p = leader.startsWith("#") ? node(leader === "#" ? "h2" : "h3") : node("p", leader ? "mta-p-bullet" : "");
      out.append(inlineMarkdown(p, value));
    }
  }
  return out;
}

function panelCopy(locale) {
  const zh = locale === "zh";
  const t = (en, cn) => zh ? cn : en;
  function relative(at, detected = false) {
    if (!at) return "";
    const minutes = Math.floor((Date.now() - at) / 60000);
    let value;
    if (minutes < 1) value = t("now", "刚刚");
    else if (minutes < 60) value = minutes + t("m ago", " 分钟前");
    else if (minutes < 1440) value = Math.floor(minutes / 60) + t("h ago", " 小时前");
    else if (minutes < 1440 * 14) value = Math.floor(minutes / 1440) + t("d ago", " 天前");
    else value = new Date(at).toLocaleDateString(t("en", "zh-CN"), { month: "short", day: "numeric", year: "numeric" });
    if (!detected) return value;
    return t("Detected " + value, value + "发现");
  }
  return { t, relative };
}

const providers = { codex: "Codex", claude: "Claude" };
const recentMemoryLimit = 5;
const memoryFullMinMs = 20000;
const memoryReadGapMs = 2000;

function createMemoryView(api) {
  const memoryIndex = createMemoryIndex(api);
  let mounted, feed, memoryChoice;
  const foreground = () => !document.hidden && document.visibilityState !== "hidden" && document.hasFocus?.() !== false;

  const dimensions = (ctx) => [
    ctx?.environmentId, ctx?.agent?.id, ctx?.agent?.path,
    ctx?.thread?.provider, ctx?.thread?.instanceId, ctx?.memoryAccount,
  ];
  const scope = (ctx) => JSON.stringify([...dimensions(ctx), ctx?.thread?.id]);
  // Reload changed sources without resetting the provider the user is browsing.
  const memoryScope = (ctx) => providers[ctx?.thread?.provider] ? JSON.stringify([
    ...dimensions(ctx), ctx.agent.name, ctx.agent.folders?.map(f => [f.name, f.path]),
    ctx.thread.provider === "claude" ? ctx.agent.excludedFolders : null,
  ]) : undefined;

  // One temporary choice per active chat. Drop it if either account changes.
  function memoryContext(ctx) {
    if (!memoryChoice || memoryChoice.chat !== scope(ctx)) return ctx;
    const other = api.alternateMemory(ctx);
    return other && scope(other) === memoryChoice.id ? other : ctx;
  }

  function suspend() {
    if (!mounted) return;
    const view = mounted;
    mounted = null;
    view.snapshot();
    view.root.remove();
  }
  // The active Home owns one in-flight read, even with a collapsed dock.
  function notifyReadChange() {
    if (!feed) return;
    // Reading the last addition can change the pin even while updates remain.
    const unread = feed.index?.hasUnread(null, false) ? "new" :
      feed.index?.hasUnread(null, true) ? "updated" : false;
    if (feed.unread !== unread) {
      feed.unread = unread;
      api.changed();
    }
  }

  function syncReceipts(key) {
    if (!feed?.index || feed.index.cacheKey !== key) return;
    feed.index.syncRead();
    notifyReadChange();
    mounted?.receive?.(feed);
  }

  // A note and its index can change together. Keep one trailing read even
  // when another scan is in flight or the window is hidden.
  function invalidate(current, keys = []) {
    if (current !== feed) return;
    for (const key of keys) current.writes.add(key);
    current.dirty = true;
    if (current.loading || current.pending || document.visibilityState === "hidden") return;
    const delay = Math.max(750, (current.nextRead ?? 0) - Date.now());
    current.pending = setTimeout(() => {
      current.pending = null;
      if (current === feed && current.dirty) scan("auto");
    }, delay);
  }

  function observeMemory(ctx, target) {
    const current = feed;
    const matches = chat => chat.provider === target.thread.provider && chat.instanceId === target.thread.instanceId;
    // Shells cover background chats too, including providers that don't emit
    // file changes. An existing completed run on first load is just a baseline.
    const settled = new Set();
    for (const chat of ctx.threads ?? [ctx.thread]) {
      const run = chat.latestRun;
      if (!run?.runId || !matches(chat) ||
          !["completed", "interrupted", "failed", "cancelled"].includes(run.status)) continue;
      settled.add(run.runId);
      if (current.settled && !current.settled.has(run.runId)) {
        current.needsFull = true;
        invalidate(current);
      }
    }
    current.settled = settled;

    const { thread } = ctx;
    const active = matches(thread) && thread.latestRun?.status === "running" && thread.latestRun.runId;
    if (current.active === active) return;
    current.unwatch?.();
    current.active = active;
    current.unwatch = active ? api.watchMemoryWrites?.(thread, keys => invalidate(current, keys)) : null;
  }

  async function scan(reason = "open") {
    const current = feed;
    if (!current || current.loading || document.visibilityState === "hidden") return;
    const now = Date.now(), force = reason === "manual";
    // A recent directory check must not postpone a due full read.
    const recent = reason === "auto" && current.index && !current.error && now - current.fullAt < memoryFullMinMs;
    if (!force && !current.dirty && now - (recent ? current.at : current.fullAt) < memoryReadGapMs) return;
    const target = memoryContext(api.current());
    const valid = () => current === feed && current.id === memoryScope(memoryContext(api.current()));
    if (current.id !== memoryScope(target)) return;
    clearTimeout(current.pending);
    current.pending = null;
    if (current.dirty) current.nextRead = now + memoryReadGapMs;
    current.dirty = false;
    const changed = current.writes;
    current.writes = new Set();

    // A completed run isn't proof of a write. Between full reads we can
    // list Claude's folders cheaply. Codex has one consolidated index, so
    // only a real write justifies reading it again inside the window.
    const probe = recent && current.sources ? { previous: current.sources, changed } : undefined;
    if (recent && !probe && !changed.size) return;
    if (!probe) current.needsFull = false;
    current.loading = true;
    if (force) mounted?.receive?.(current);
    let unchanged = false;
    try {
      const sources = await api.memories(current.controller.signal, target, probe);
      if (!valid()) return;
      if (!probe) {
        current.fullAt = now;
        current.idleTicks = 0;
      }
      unchanged = !!probe && sources === probe.previous;
      if (!unchanged) current.index = memoryIndex(target, sources);
      if (target.thread.provider === "claude") current.sources = sources;
      current.error = "";
    } catch (e) {
      if (valid()) current.error = e?.message || true;
    } finally {
      current.loading = false;
      if (valid()) {
        current.at = Date.now();
        if (current.dirty) invalidate(current);
        notifyReadChange();
        mounted?.receive?.(current, undefined, unchanged);
      }
    }
  }

  function observe(ctx = api.current()) {
    const target = memoryContext(ctx);
    if (target === ctx) memoryChoice = null;
    const id = memoryScope(target);
    if (feed?.id === id) {
      if (feed) observeMemory(ctx, target);
      return feed?.unread ?? false;
    }
    feed?.stop();
    feed = null;
    if (!id) return false;
    const controller = new AbortController();
    const poll = () => scan(mounted?.kind === "memory" ? "open" : "auto");
    const stored = (event) => {
      const key = feed?.index?.cacheKey;
      if (key && event.key?.endsWith(key)) syncReceipts(key);
    };
    // Listings can't reveal silent edits. Only a full read restarts the
    // four-tick idle deadline, including reads triggered between ticks.
    const timer = setInterval(() => {
      const due = feed.needsFull && Date.now() - feed.fullAt >= memoryFullMinMs;
      if (++feed.idleTicks >= 4 || due || (mounted?.kind === "memory" && foreground())) scan("auto");
    }, 15000);
    window.addEventListener("focus", poll);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("storage", stored);
    feed = {
      id, controller, unread: false, writes: new Set(), idleTicks: 0,
      stop() {
        controller.abort();
        this.unwatch?.();
        clearTimeout(this.pending);
        clearInterval(timer);
        window.removeEventListener("focus", poll);
        document.removeEventListener("visibilitychange", poll);
        window.removeEventListener("storage", stored);
      },
    };
    observeMemory(ctx, target);
    poll();
    return false;
  }

  async function memoryMenu(event, trigger, { group, modified } = {}) {
    if (event.type === "keydown" && event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    event.stopPropagation();
    const ctx = api.current(), source = feed;
    const target = memoryContext(ctx);
    if (!source || source.id !== memoryScope(target)) return;
    const { t } = panelCopy(api.locale?.());
    const index = source.index;
    const available = !!index?.hasUnread(group, modified);
    const provider = providers[target.thread.provider];
    const all = target === ctx ? t("Mark all as read", "全部标为已读") :
      t("Mark all " + provider + " memories as read", "将 " + provider + " 记忆全部标为已读");
    const label = !group || modified == null ? all :
      modified ? t("Mark updates as read", "将更新标为已读") : t("Mark additions as read", "将新增标为已读");
    try {
      await api.popup(event, trigger, [{
        id: "read", label, disabled: !available,
        run() {
          if (!available || source !== feed || source.id !== memoryScope(memoryContext(api.current()))) return;
          const undo = index.markAllRead(group, modified);
          if (!undo) return;
          syncReceipts(index.cacheKey);
          api.undoNotice(t("Memories marked as read", "记忆已标为已读"), () => {
            undo();
            syncReceipts(index.cacheKey);
          });
        },
      }]);
    } catch (e) {
      api.toast(e?.message || t("Could not mark memories as read.", "无法将记忆标为已读。"));
    }
  }

  function render(container, reading = {}) {
    const ctx = api.current(), locale = api.locale();
    if (!ctx) return suspend();
    const identity = scope(ctx);
    const target = memoryContext(ctx);
    const memoryId = memoryScope(target);
    const browsing = target !== ctx;
    const canSwitch = browsing || !!api.alternateMemory(ctx);
    if (mounted?.root.parentNode === container && mounted.identity === identity &&
        mounted.memoryId === memoryId && mounted.canSwitch === canSwitch && mounted.locale === locale) return;
    suspend();
    observe(ctx);
    const page = reading.memory?.memoryId === memoryId ? reading.memory : {};
    const { t, relative } = panelCopy(locale);
    const root = node("section", "mta-panel");
    const head = node("header", "mta-p-row mta-p-head");
    const help = div("mta-p-help");
    const content = div("mta-p-content");
    const footer = node("footer", "mta-p-row");
    root.append(head, help, content, footer);
    container.append(root);

    let loading = !!feed?.loading, error = feed?.error || "", memory = feed?.index, tabIndicator;
    let { info = false, selected = null, group = null, search = "", find = false,
      modified = false, unreadOnly = false, zeros = false, scroll = 0 } = page;
    const provider = providers[target?.thread?.provider];
    // The host may already be hidden during React cleanup. A loading
    // placeholder may also be shorter than the last reading position.
    let lastTop = page.top ?? 0, pendingTop = page.top || null;
    content.addEventListener("scroll", () => { lastTop = content.scrollTop; }, { passive: true });
    function snapshot() {
      const top = pendingTop ?? (content.getClientRects?.().length === 0 ? lastTop : content.scrollTop);
      reading.memory = {memoryId, info, selected, group, search, find, modified, unreadOnly, zeros, scroll, top};
    }
    const view = {kind:"memory", root, locale, identity, memoryId, canSwitch, snapshot, receive};
    mounted = view;
    function current() {
      if (mounted !== view) return false;
      const live = api.current();
      return identity === scope(live) && memoryId === memoryScope(memoryContext(live));
    }

    function report(e) {
      if (current()) api.toast(e?.message || t("Unable to complete the action.", "无法完成此操作。"));
    }

    function button(title, onClick, cls, ...children) {
      const btn = node("button", cls, ...children);
      btn.type = "button";
      btn.title = title;
      btn.setAttribute("aria-label", title);
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        if (!current()) return;
        try { onClick(event, btn); } catch (e) { report(e); }
      });
      return btn;
    }
    const tool = (title, glyph, action, cls = "") => button(title, action, "mta-p-tool " + cls, icon(glyph));
    const link = (title, action, glyph) => button(title, action, "mta-p-link", glyph && icon(glyph), title);
    const action = (title, glyph, primary, fn) => button(title, fn, primary ? "mta-p-btn mta-p-primary" : "mta-p-btn", icon(glyph), title);
    const name = (text) => span("mta-p-grow mta-p-clip", text);
    const note = (text) => node("p", "mta-p-note", text);
    const empty = text => div("mta-p-empty", icon("book"), text);
    const external = text => locale !== "zh" ? text : ({
      "Some native memories are unavailable or incomplete.":"部分原生记忆不可用或不完整。",
      "Could not read native memory.":"无法读取原生记忆。",
      "Cannot identify this provider’s memory folder.":"无法确认服务商的记忆文件夹。"
    })[text] || text;
    function setSelected(value) {
      if (!selected) scroll = content.scrollTop;
      selected = value;
      info = false;
      paint(value ? 0 : scroll);
    }

    function switchMemory(event, btn) {
      const live = api.current();
      const next = browsing ? live : api.alternateMemory(live);
      if (!next) return;
      const restore = document.activeElement === btn;
      const id = memoryScope(next);
      memoryChoice = browsing ? null : { chat: identity, id:scope(next) };
      // Reuse navigation, never a selection, scroll offset or action from the
      // previous account. Remount to invalidate its controls and pending reads.
      suspend();
      reading.memory = { memoryId:id, info, group, find, search, modified, zeros };
      render(container, reading);
      if (restore) container.querySelectorAll(".mta-p-provider")[0]?.focus({ preventScroll: true });
      api.changed();
    }

    function header() {
      root.lang = locale === "zh" ? "zh-CN" : "en";
      root.setAttribute("aria-label", t("Memory","记忆"));
      const source = !selected && group && (memory?.groups.find((g) => g.path === group) ??
        (group === ctx.agent.path ? { ...ctx.agent, home: true } : ctx.agent.folders?.find(f => f.path === group)));
      const restoreProvider = head.contains(document.activeElement) && document.activeElement?.classList?.contains("mta-p-provider");
      head.replaceChildren();
      if (selected) head.append(tool(t("Back to list", "返回列表"), "left", () => setSelected(null)));
      else if (group || unreadOnly || find)
        head.append(tool(t("Back to recent memories", "返回最近的记忆"), "left", () => openGroup(null)));
      if (source) head.append(badge(source));
      let heading = source?.name || (selected ? t("Memory details","记忆详情") : t("Memory","记忆"));
      if (!selected && unreadOnly) heading = modified ? t("Unread updates", "未读更新") : t("Unread additions", "未读新增");
      const title = node("b", "mta-p-grow mta-p-clip", heading);
      title.title = source?.path || title.textContent;
      head.append(title);
      if (provider) {
        const other = providers[target.thread.provider === "claude" ? "codex" : "claude"];
        const label = canSwitch ? t("View " + other + " memories", "查看 " + other + " 记忆") :
          t("No default " + other + " account is available.", "没有可用的默认 " + other + " 账号。");
        const toggle = button(label, switchMemory, "mta-p-provider", provider, icon("swap"));
        toggle.setAttribute("aria-label", provider + " · " + label);
        toggle.disabled = !canSwitch;
        if (browsing) toggle.setAttribute("data-browsing", "");
        head.append(toggle);
        if (restoreProvider) toggle.focus({ preventScroll: true });
      }
      if (provider && !selected && !find && !group && !unreadOnly) {
        // Keep the switch in place while the other provider loads.
        const searchButton = tool(t("Search memories", "搜索记忆"), "search", () => {
          find = true;
          paint(0);
          content.querySelector("input").focus();
        });
        searchButton.disabled = !memory || !!error;
        head.append(searchButton);
      }
      const reload = tool(t("Refresh memory", "刷新记忆"), "refresh", () => scan("manual"));
      reload.disabled = loading || !provider;
      head.append(reload);
      const about = tool(t("About Memory","关于记忆"), "info", (event,btn) => {
        info = !info;
        help.hidden = !info;
        btn.setAttribute("aria-expanded", String(info));
      });
      about.setAttribute("aria-expanded", String(info));
      head.append(about);
      help.hidden = !info;
      help.replaceChildren(note(t(
        "Switch providers to browse without changing the chat model. Each category shows five recent changes. Right-click a category, source or Memory tab to mark entries as read.",
        "点按服务商可切换查看记忆，不会更改对话模型。每类显示最近五条变更。右键点击分类、来源或记忆标签页可标为已读。")));
      help.append(note(t(
        "Sources include this Home, its tracked folders and local projects launched by this Home. Manage sources to add or hide projects. Watching a chat and sharing skills do not add sources.",
        "来源包括当前 Home、它在 T3 跟踪的文件夹，以及由它派工的本机项目。点「管理」可添加或隐藏项目。监看对话和共享技能不会添加来源。")));
    }

    function paint(top = pendingTop ?? content.scrollTop) {
      if (!current()) return;
      const home = memory?.groups.find((g) => g.home);
      if (home) home.name = ctx.agent.name;
      if (unreadOnly && !selected && memory && !error && !memory.hasUnread(null, modified)) {
        unreadOnly = false;
        top = 0;
      }
      header();
      footer.replaceChildren();
      content.replaceChildren();
      if (error) {
        const warning = div("mta-p-warning", error === true ? t("Could not read memory.","无法读取记忆。") : external(error));
        warning.setAttribute("role","alert");
        content.append(warning);
      } else if (provider && !memory) {
        const wait = empty(t("Loading…","正在加载…"));
        wait.setAttribute("role","status");
        content.append(wait);
      } else showMemory();
      if (tabIndicator && !content.contains(tabIndicator)) tabIndicator = null;
      content.scrollTop = top;
      lastTop = content.scrollTop;
      pendingTop = !error && !memory && lastTop + 1 < top ? top : null;
    }

    function receive(next, top, unchanged = false) {
      if (!current() || next !== feed || (unchanged && !loading && memory === next.index)) return;
      const old = selected && memory?.rows.find((r) => r.id === selected);
      memory = next?.index;
      error = next?.error || "";
      loading = !!next?.loading;
      if (old && !memory?.rows.some((r) => r.id === selected && r.version === old.version)) {
        const replacement = memory?.rows.find((r) => r.group.path === old.group.path && r.version === old.version);
        if (replacement) selected = replacement.id;
        else if (old.pending) {
          selected = null;
          top = scroll;
        }
      }
      if (!selected && !error && memory && content.contains(document.activeElement) &&
          document.activeElement?.tagName === "INPUT") {
        header();
        const results = content.querySelector(".mta-p-results");
        if (!results) return;
        results.replaceChildren();
        listMemory(results);
      } else paint(top);
    }

    function badge(source) {
      const box = span("mta-p-badge");
      box.setAttribute("aria-hidden", "true");
      if (source.home) {
        box.append(icon("home"));
        return box;
      }
      const title = source.name.trim();
      // Two Latin initials fit the badge. Keep wide characters and joined emoji intact.
      if (/^[a-zA-Z0-9]/.test(title)) {
        const [first, second] = title.split(/[^a-zA-Z0-9]+/, 2);
        box.textContent = (second ? first[0] + second[0] : first.slice(0, 2)).toUpperCase();
      } else {
        box.textContent = graphemes.segment(title).containing(0)?.segment ?? "";
      }
      return box;
    }

    function mark(row) {
      try { memory.markRead(row); notifyReadChange(); } catch (e) { report(e); }
    }

    function referenceMemory(row) {
      if (browsing || !current()) return;
      const linked = memory.rows.find(r => r.id === row.id && r.version === row.version && r.path === row.path);
      if (!linked) return api.toast(t("Memory changed. Check the source again.", "记忆已更改，请重新查看来源。"));
      const title = row.title.replace(/\s+/g, " ").slice(0, 180);
      ctx.reference("[" + t("Memory", "记忆") + " · " + row.group.name + "] “" + title + "” (" + row.path + ")");
      mark(linked);
      if (!selected) paint();
    }

    function pendingBadge(row) {
      if (!row.pending) return null;
      const tag = span("mta-p-pending", t("Pending", "待整合"));
      tag.title = t("Saved locally. Waiting for Codex to consolidate this note.", "已保存在本地，等待 Codex 整合。");
      return tag;
    }

    function memoryDot(updated) {
      const dot = span("mta-p-dot");
      dot.setAttribute("data-change", updated ? "updated" : "new");
      dot.setAttribute("aria-hidden", "true");
      return dot;
    }

    function unreadLabel(updated) {
      return updated ? t("Unread update", "未读更新") : t("New memory", "未读新增");
    }

    function memoryRow(row) {
      const summary = inlineMarkdown(span("mta-p-summary"), row.title);
      const recent = !group && !find;
      const at = recent ? row.recentAt : row.at;
      const meta = span("mta-p-row mta-p-meta",
        row.unread && memoryDot(row.modified), span("mta-p-clip", row.group.home ? "Home" : row.group.name),
        at > 0 && span("mta-p-clip", "· " + relative(at, row.detected || at !== row.at)),
        !recent && row.unread && row.modified && t("· Updated", "· 已更新"), pendingBadge(row));
      const open = button(row.title, () => {
        mark(row);
        setSelected(row.id);
      }, "mta-p-item mta-p-grow", summary, meta);
      if (row.unread) open.setAttribute("aria-description", unreadLabel(row.modified));
      if (row.pending) open.setAttribute("aria-label", row.title + t(", Pending", "，待整合"));
      return div("mta-p-row mta-p-record", open,
        !browsing && tool(t("Reference in " + (ctx.thread.title || "this chat"), "在“" + (ctx.thread.title || "当前对话") + "”中引用"), "at", () => referenceMemory(row)));
    }

    function openGroup(path) {
      group = path;
      search = "";
      find = false;
      selected = null;
      unreadOnly = false;
      paint(0);
    }

    function memoryDetail(row) {
      if (!row) return empty(t("This memory is no longer available. Refresh to check its source.", "这条记忆已不可用。请刷新后查看来源。"));
      const group = row.group;
      // A Codex memory title is an excerpt. A Claude note can use its first
      // heading as the title. Show the full text just once in both cases.
      const body = row.body?.trim();
      const first = body?.split("\n", 1)[0].replace(/^#+\s*/, "");
      const excerpt = body === row.title || first === row.title ||
        (row.title.endsWith("…") && first?.startsWith(row.title.slice(0, -1)));
      if (!browsing) footer.append(name(ctx.thread.title), action(t("Reference memory", "引用记忆"), "at", true, () => referenceMemory(row)));
      return node("article", "mta-p-reading",
        div("mta-p-row mta-p-meta", badge(group), name(group.name), relative(row.at, row.detected), pendingBadge(row)),
        !excerpt && inlineMarkdown(node("h2"), row.title), body && markdown(body),
        div("mta-p-origin", span("", provider + " · " + (group.home ? t("Home folder", "主文件夹") : group.name)), node("code", "", row.path)),
        row.pending && note(t("This note is saved locally. It hasn’t appeared in the Codex memory index yet.",
          "这条笔记已保存在本地，暂未在 Codex 记忆索引中找到。")),
        browsing ? note(t("Open a " + provider + " chat to reference this memory.", "请在 " + provider + " 对话中引用这条记忆。")) :
        note(t("Tell " + provider + " what to do in your message. Adding a reference only prepares the draft.",
          "在消息中告诉 " + provider + " 需要做什么。引用只会添加到草稿中。")),
        link(t("More from this source", "查看更多同来源的记忆"), () => openGroup(group.path), "right"));
    }

    function searchBox() {
      const field = node("input");
      field.type = "search";
      field.value = search;
      field.placeholder = group ? t("Search this source", "搜索此来源") : t("Search all memories", "搜索全部记忆");
      field.autocomplete = "off";
      field.setAttribute("aria-label", t("Search memories", "搜索记忆"));
      function update() {
        search = field.value;
        const results = content.querySelector(".mta-p-results");
        if (!results) return;
        results.replaceChildren();
        listMemory(results);
        content.scrollTop = 0;
      }
      field.addEventListener("input", (e) => { if (!e.isComposing) update(); });
      field.addEventListener("compositionend", update);
      return div("mta-p-row mta-p-search", icon("search"), field, tool(t("Clear search", "清空搜索"), "close", () => {
        search = "";
        find = false;
        paint(0);
      }));
    }

    const motionAllowed = event => event?.detail !== 0 && !!root.animate &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    function filters(label) {
      const bar = div("mta-p-row mta-p-tabs");
      bar.setAttribute("role", "group");
      bar.setAttribute("aria-label", label);
      bar.addEventListener("keydown", (event) => {
        const next = {
          ArrowRight: event.target.nextElementSibling || bar.firstElementChild,
          ArrowLeft: event.target.previousElementSibling || bar.lastElementChild,
          Home: bar.firstElementChild, End: bar.lastElementChild,
        }[event.key];
        if (!next) return;
        event.preventDefault();
        event.stopPropagation();
        next.focus();
        next.click();
      });
      return bar;
    }

    function tab(label, active, fn) {
      const item = button(label, event => {
        if (active) return;
        const restore = document.activeElement === item;
        // A new selection starts from the live position, even on a rapid reversal.
        // Other paints reuse the animated node while rebuilding the surrounding tabs.
        const from = motionAllowed(event) && tabIndicator?.getBoundingClientRect();
        tabIndicator = null;
        fn();
        if (restore) content.querySelector('.mta-p-tab[aria-pressed="true"]')?.focus({ preventScroll: true });
        if (!from?.width) return;
        const to = tabIndicator?.getBoundingClientRect();
        if (to?.width) tabIndicator.animate([
          { transform: "translateX(" + (from.left - to.left) + "px) scaleX(" + (from.width / to.width) + ")" },
          { transform: "none" },
        ], { duration: 180, easing: "cubic-bezier(.4, 0, .2, 1)" });
      }, "mta-p-tab",
        active && (tabIndicator ??= node("i", "mta-p-indicator")), label);
      item.tabIndex = active ? 0 : -1;
      item.setAttribute("aria-pressed", String(active));
      return item;
    }

    function bindReadMenu(trigger, target) {
      trigger.setAttribute("aria-haspopup", "menu");
      const menu = event => { if (current()) memoryMenu(event, trigger, target); };
      trigger.addEventListener("contextmenu", menu);
      trigger.addEventListener("keydown", menu);
    }

    function memoryTab(label, updates) {
      const item = tab(label, modified === updates, () => { modified = updates; paint(0); });
      if (memory.hasUnread(null, updates)) {
        item.append(memoryDot(updates));
        item.setAttribute("aria-label", label + t(" · Unread", " · 有未读记忆"));
      }
      bindReadMenu(item, { modified: updates });
      return item;
    }

    function showMemory() {
      if (!provider) {
        content.append(empty(ctx.thread?.id
          ? t("Select a Claude or Codex chat to view its native memory.", "请选择 Claude 或 Codex 对话，查看对应的原生记忆。")
          : t("Start a chat to view its provider’s memory.", "开始对话后即可查看对应的记忆。")));
        return;
      }
      if (selected) {
        content.append(memoryDetail(memory.rows.find((r) => r.id === selected)));
        return;
      }
      if (group) {
        const source = memory.groups.find((g) => g.path === group);
        if (!source) return content.append(empty(t("This source is no longer available.", "此来源已不可用。")));
        if (source.error) content.append(div("mta-p-warning", external(source.error)));
        if (source.error && !source.rows.length) return;
      }
      if (group || find) content.append(searchBox());
      const results = div("mta-p-results");
      content.append(results);
      listMemory(results);
    }

    function listMemory(out) {
      const recent = !group && !find && !unreadOnly;
      const rows = find && !search.trim() ? memory.rows : memory.list({ group, search, modified });
      if (unreadOnly) {
        out.append(...rows.filter(row => row.unread).map(memoryRow));
        return;
      }
      if (recent) {
        const tabs = filters(t("Memory changes", "记忆变化"));
        tabs.setAttribute("data-mta-memory-tabs", "");
        tabs.append(memoryTab(t("Just learned", "最近新增"), false), memoryTab(t("Updated", "已更新"), true));
        out.append(tabs);
      }
      const none = search.trim() ? t("No matching memories.", "没有匹配的记忆。") : group ? t("No memories here yet.", "该来源暂无记忆。")
        : modified ? t("No recent updates.", "最近没有更新。") : memory.rows.length && memory.rows.every((row) => !row.at)
          ? t("Undated memories are listed under Sources.", "没有日期的记忆可在“来源”中查看。") : t("No new memories yet.", "最近没有新增记忆。");
      const shown = recent ? rows.slice(0, recentMemoryLimit) : rows;
      if (shown.length) out.append(...shown.map(memoryRow));
      else out.append(empty(none));
      if (!recent) return;
      if (rows.some((row, i) => i >= recentMemoryLimit && row.unread)) {
        const count = rows.filter(row => row.unread).length;
        const label = t("View all unread (" + count + ")", "查看全部未读（" + count + "）");
        out.append(button(label, () => { unreadOnly = true; paint(0); }, "mta-p-link", label, icon("right")));
      }

      const groups = memory.groups;
      out.append(div("mta-p-row mta-p-sources", node("b", "mta-p-grow", t("Sources", "来源")),
        ctx.manageSources && button(t("Manage memory sources", "管理记忆来源"), ctx.manageSources,
          "mta-p-manage", t("Manage", "管理"), icon("right"))));
      let vacant = 0;
      for (const source of groups) {
        const { rows, error } = source;
        if (!source.home && !rows.length && !error) {
          vacant++;
          if (!zeros) continue;
        }
        const unread = rows.some(row => row.unread && row.modified === modified);
        const tag = modified ? t("Updated", "已更新") : t("New", "新增");
        const size = rows.length + t(rows.length === 1 ? " item" : " items", " 条");
        const line = button(source.name, () => openGroup(source.path), "mta-p-source",
          badge(source), name(source.name),
          unread && span("mta-p-fresh", memoryDot(modified), tag),
          span("mta-p-count", error ? (rows.length ? size + t(" · Partial", " · 部分可用") : t("Unavailable", "不可用")) : size),
          icon("right"));
        line.title = source.path;
        if (unread) line.setAttribute("aria-description", unreadLabel(modified));
        bindReadMenu(line, { group: source.path, modified });
        out.append(line);
      }
      if (vacant) out.append(link(zeros ? t("Hide empty sources", "隐藏空来源")
        : t("Show " + vacant + " empty " + (vacant === 1 ? "source" : "sources"), "显示 " + vacant + " 个空来源"),
        () => { zeros = !zeros; paint(); }));
    }


    paint();
    scan();
  }
  return { render, observe, suspend, menu:memoryMenu };
}

module.exports = { createHomeMemory, createMemoryView, createMemoryIndex, readMemories, memoryHome };
