"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { gzipSync, gunzipSync } = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");
const { acceptedAt, archived, retention, replayTasks, validTask, recentStops, shard, matches } = require("../agents/journal.cjs");

const sum = bytes => createHash("sha256").update(bytes).digest("hex");
const pack = value => gzipSync(JSON.stringify(value), { level: 6 });
const unpack = bytes => JSON.parse(gunzipSync(bytes).toString("utf8"));
const batchSize = 64;

// Only this Agent's local data directory is writable. This database is separate
// from T3. Its lossless event packs are append-only, even for stopped tasks.
// The current cards and the web-readable pages are derived indexes.
function taskStore(root) {
  const dir = path.join(root, "events");
  const file = path.join(root, "tasks.sqlite");
  const view = path.join(root, "views");
  const head = path.join(root, "tasks.json");
  const legacy = path.join(root, "originals");
  let cache;

  function checkPaths() {
    for (const item of [dir, file, file + "-journal", file + "-wal", file + "-shm", view, head, legacy]) {
      if (fs.lstatSync(item, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("Untrusted task storage");
    }
  }

  function files() {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(f => f.isFile() && /^[a-z0-9_-]{1,150}\.json$/i.test(f.name)).map(f => f.name).sort();
  }
  function load(names) {
    return names.map(name => {
      const entry = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (entry.token + ".json" !== name || !["agent","user","import"].includes(entry.by) ||
          typeof entry.id !== "string" || !Number.isSafeInteger(entry.at) ||
          (entry.task !== null && (!validTask(entry.task) || entry.task.id !== entry.id ||
           entry.task.threadId !== entry.threadId || entry.task.updatedAt !== entry.at)))
        throw Error("Incomplete task event");
      return entry;
    });
  }
  function write(dest, bytes) {
    const temp = dest + "." + randomUUID() + ".tmp";
    fs.writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, dest);
  }
  function transact(db, work) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw e;
    }
  }
  function open() {
    if (!fs.existsSync(file) && fs.existsSync(head)) throw Error("Missing task database");
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=4000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL");
      if (!db.prepare("PRAGMA user_version").get().user_version) {
        if (fs.existsSync(head)) throw Error("Missing task history");
        transact(db, () => db.exec(
          "CREATE TABLE IF NOT EXISTS packs(seq INTEGER PRIMARY KEY, hash TEXT NOT NULL, data BLOB NOT NULL);" +
          "CREATE TABLE IF NOT EXISTS receipts(token TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID;" +
          "CREATE TABLE IF NOT EXISTS cards(id TEXT PRIMARY KEY, thread TEXT, updated INTEGER, accepted INTEGER, bucket INTEGER, data BLOB);" +
          "CREATE INDEX IF NOT EXISTS by_thread ON cards(thread,accepted,updated);" +
          "CREATE INDEX IF NOT EXISTS by_status ON cards(accepted,updated);" +
          "CREATE INDEX IF NOT EXISTS by_bucket ON cards(bucket,accepted);" +
          "CREATE TABLE IF NOT EXISTS links(thread TEXT, reply TEXT, id TEXT, PRIMARY KEY(thread,reply,id)) WITHOUT ROWID;" +
          "CREATE TABLE IF NOT EXISTS dirty(bucket INTEGER PRIMARY KEY);" +
          "PRAGMA user_version=1"
        ));
      }
      if (db.prepare("PRAGMA user_version").get().user_version !== 1) throw Error("Unsupported task database");
      db.exec("CREATE TABLE IF NOT EXISTS stopped(thread TEXT PRIMARY KEY, data BLOB NOT NULL, dirty INTEGER NOT NULL) WITHOUT ROWID");
      return db;
    } catch (e) { db.close(); throw e; }
  }

  // Legacy checkpoints have tombstones but no stopped pages. An already-running
  // pre-upgrade MCP process can still publish one after the first migration.
  function indexStops(db) {
    const ids = new Set(db.prepare("SELECT id FROM cards WHERE data IS NULL").all().map(r => r.id));
    if (!ids.size) return;
    function* history() {
      for (const { hash, data } of db.prepare("SELECT hash,data FROM packs ORDER BY seq").iterate()) {
        if (sum(data) !== hash) throw Error("Task history checksum mismatch");
        yield* unpack(data);
      }
    }
    const events = [], resumed = new Set();
    for (const event of history()) {
      if (ids.has(event.id)) events.push(event);
      else if (event.resume && event.by === "user") resumed.add(event.id);
    }
    // A now-live card may have displaced an older one before it was resumed.
    // Only a legacy rebuild with such receipts needs their original records.
    if (resumed.size) for (const event of history()) if (resumed.has(event.id)) events.push(event);
    const { items, stopped, conflicts } = replayTasks(events);
    // Older writers pack the new user receipt but ignore its resume operation.
    // Only a verified explicit resume may replace a tombstone, never an import.
    const rejected = new Set(conflicts);
    const restored = new Set(), accepted = new Set();
    for (const e of events) {
      if (e.by !== "user" || rejected.has(e.token)) continue;
      if (e.resume) restored.add(e.id);
      if (e.task?.closedAt != null) accepted.add(e.id);
    }
    const save = db.prepare("UPDATE cards SET thread=?,updated=?,accepted=?,data=? WHERE id=? AND data IS NULL");
    const dirty = db.prepare("INSERT OR IGNORE INTO dirty VALUES (?)");
    const link = db.prepare("INSERT OR IGNORE INTO links VALUES (?,?,?)");
    for (const task of items) {
      // The user may already have accepted the restored card in the same batch.
      // Publish the final state directly, never reopen that accepted card.
      if (!ids.has(task.id) || !restored.has(task.id) || (task.state === "done" && !accepted.has(task.id))) continue;
      save.run(task.threadId, task.updatedAt, acceptedAt(task), pack(task), task.id);
      if (task.state === "done") dirty.run(shard(task.id));
      for (const v of task.versions) link.run(task.threadId, v.id, task.id);
    }
    db.exec("DELETE FROM stopped");
    const byThread = new Map();
    for (const task of stopped) {
      if (!ids.has(task.id)) continue;
      if (!byThread.has(task.threadId)) byThread.set(task.threadId, []);
      byThread.get(task.threadId).push(task);
    }
    saveStops(db, byThread);
  }

  function saveStops(db, byThread) {
    const save = db.prepare("INSERT OR REPLACE INTO stopped VALUES (?,?,1)");
    for (const [thread, tasks] of byThread) save.run(thread, pack(recentStops(tasks, thread)));
  }

  function ingest(db, events, now) {
    const received = db.prepare("SELECT seq FROM receipts WHERE token=?");
    const input = events.filter(e => !received.get(e.token));
    if (!input.length) return;
    const storePack = db.prepare("INSERT INTO packs(hash,data) VALUES (?,?)");
    const receive = db.prepare("INSERT INTO receipts VALUES (?,?)");
    for (let i = 0; i < input.length; i += batchSize) {
      const batch = input.slice(i, i + batchSize);
      const compressed = pack(batch);
      const seq = storePack.run(sum(compressed), compressed).lastInsertRowid;
      for (const e of batch) receive.run(e.token, seq);
    }
    const find = db.prepare("SELECT data FROM cards WHERE id=?");
    const save = db.prepare("INSERT OR REPLACE INTO cards VALUES (?,?,?,?,?,?)");
    const dirty = db.prepare("INSERT OR IGNORE INTO dirty VALUES (?)");
    const link = db.prepare("INSERT OR IGNORE INTO links VALUES (?,?,?)");
    const unlink = db.prepare("DELETE FROM links WHERE thread=? AND reply=? AND id=?");
    const changes = new Map(), stops = new Map();
    function forThread(thread) {
      if (!stops.has(thread)) {
        const row = db.prepare("SELECT data FROM stopped WHERE thread=?").get(thread);
        stops.set(thread, row ? unpack(row.data) : []);
      }
      return stops.get(thread);
    }
    for (const event of input) {
      if (!changes.has(event.id)) changes.set(event.id, []);
      changes.get(event.id).push(event);
    }
    // Stop and resume ordering is shared by all cards in a chat. Replay the
    // batch together, loading only touched cards and explicitly affected menus.
    const prior = new Map(), pending = [];
    for (const [id, list] of changes) {
      const row = find.get(id);
      if (row && !row.data && !list.some(e => e.resume && e.by === "user" &&
          typeof e.threadId === "string" && forThread(e.threadId).some(t => t.id === id))) {
        changes.delete(id); // A retry or import cannot restore a tombstone.
        continue;
      }
      if (row?.data) prior.set(id, unpack(row.data));
      for (const e of list) {
        if (e.task === null && e.by === "user" && typeof e.threadId === "string") forThread(e.threadId);
        pending.push(e);
      }
    }
    const { items, stopped } = replayTasks(pending, [...prior.values()], [...stops.values()].flat());
    const updated = new Map(items.map(task => [task.id, task]));
    for (const [id, list] of changes) {
      const previous = prior.get(id), task = updated.get(id);
      if (task === previous && (task || !list.some(e => e.task === null && !e.resume))) continue;
      const bucket = shard(id);
      if (previous) {
        const keep = new Set(task?.versions.map(v => v.id));
        for (const v of previous.versions) if (!keep.has(v.id)) unlink.run(previous.threadId, v.id, id);
      }
      if (task) for (const v of task.versions) link.run(task.threadId, v.id, id);
      if (task) save.run(id, task.threadId, task.updatedAt, acceptedAt(task), bucket, pack(task));
      else if (previous || list.some(e => e.task === null)) save.run(id, null, null, null, bucket, null);
      if (archived(task, now) || archived(previous, now)) dirty.run(bucket);
    }
    if (stops.size) {
      for (const thread of stops.keys()) stops.set(thread, []);
      for (const task of stopped) stops.get(task.threadId).push(task);
      saveStops(db, stops);
    }
  }

  // JSON files from the original release are kept intact. A v2 spool file is
  // acknowledged only after reopening the committed pack and comparing its
  // contents. A crash between commit, publication and acknowledgment is safe.
  function acknowledge(db, events) {
    const fetch = db.prepare("SELECT seq FROM receipts WHERE token=?");
    const readPack = db.prepare("SELECT hash,data FROM packs WHERE seq=?");
    const checked = new Map();
    for (const event of events) {
      const seq = fetch.get(event.token)?.seq;
      if (!checked.has(seq)) {
        const saved = readPack.get(seq);
        if (!saved || sum(saved.data) !== saved.hash) throw Error("Task history checksum mismatch");
        checked.set(seq, new Map(unpack(saved.data).map(e => [e.token, JSON.stringify(e)])));
      }
      if (checked.get(seq).get(event.token) !== JSON.stringify(event)) throw Error("Conflicting task receipt");
    }
    if (events.some(e => e.spool !== 2)) fs.mkdirSync(legacy, { recursive: true });
    for (const e of events) {
      const name = e.token + ".json";
      const src = path.join(dir, name);
      if (e.spool === 2) fs.unlinkSync(src);
      else {
        const dest = path.join(legacy, name);
        fs.renameSync(src, fs.existsSync(dest) ? path.join(legacy, randomUUID() + "-" + name) : dest);
      }
    }
  }

  // T3's readFile accepts at most 1 MiB of UTF-8. Content-addressed pages
  // let a client retain unchanged live data and fetch history only on demand.
  function pages(rows) {
    const ids = [];
    let slice = [], size = 0;
    function flush() {
      if (!slice.length) return;
      const data = pack(slice).toString("base64");
      const json = JSON.stringify({ gzip: data });
      if (json.length > 1000000) throw Error("Task page exceeds T3 file limit");
      const id = sum(json);
      const dest = path.join(view, id + ".json");
      if (!fs.existsSync(dest)) write(dest, json);
      ids.push(id);
      slice = [];
      size = 0;
    }
    for (const { data } of rows) {
      if (size + data.length > 480000 || slice.length >= 128) flush();
      slice.push(unpack(data));
      size += data.length;
    }
    flush();
    return ids;
  }
  function publish(db, now) {
    const cutoff = now - retention;
    let old;
    try { old = JSON.parse(fs.readFileSync(head, "utf8")); }
    catch (err) { if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err; }
    const seq = db.prepare("SELECT coalesce(max(seq),0) AS n FROM packs").get().n;
    if (old?.format === 1 && old.stopped && old.seq === seq && old.cutoff <= cutoff &&
        (old.next == null || old.next > now)) return;
    fs.mkdirSync(view, { recursive: true });
    const full = old?.format !== 1 || old.cutoff > cutoff || old.seq > seq;
    if (!old?.stopped) indexStops(db);
    const cold = full ? {} : { ...old.cold };
    const changed = db.prepare("SELECT bucket FROM dirty UNION SELECT DISTINCT bucket FROM cards WHERE accepted>? AND accepted<=?")
      .all(full ? -1 : old.cutoff, cutoff);
    const query = db.prepare("SELECT data FROM cards WHERE bucket=? AND accepted<=? ORDER BY accepted DESC,id");
    for (const { bucket } of changed) {
      const result = pages(query.iterate(bucket, cutoff));
      if (result.length) cold[bucket] = result;
      else delete cold[bucket];
    }
    const stopped = Object.assign(Object.create(null), full ? null : old.stopped);
    const dirtyStops = db.prepare("SELECT thread,data FROM stopped" + (full || !old.stopped ? "" : " WHERE dirty=1"));
    for (const { thread, data } of dirtyStops.iterate()) {
      const result = pages(unpack(data).map(task => ({ data: pack(task) })));
      if (result.length) stopped[thread] = result;
      else delete stopped[thread];
    }
    const live = pages(db.prepare("SELECT data FROM cards WHERE data IS NOT NULL AND (accepted IS NULL OR accepted>?) ORDER BY updated DESC,id").iterate(cutoff));
    const next = db.prepare("SELECT min(accepted) AS n FROM cards WHERE accepted>?").get(cutoff).n;
    const total = db.prepare("SELECT count(*) AS n FROM cards WHERE accepted<=?").get(cutoff).n;
    write(head, JSON.stringify({ format: 1, seq, cutoff, next: next == null ? null : next + retention,
      live, cold, stopped, total, revision: randomUUID() }));
    db.exec("DELETE FROM dirty; UPDATE stopped SET dirty=0 WHERE dirty=1");
    // These are disposable web cache pages, never journal records.
    if (!full) {
      const keep = new Set([...live, ...Object.values(cold).flat(), ...Object.values(stopped).flat()]);
      for (const id of [...old.live, ...Object.values(old.cold).flat(), ...Object.values(old.stopped || {}).flat()]) {
        if (/^[a-f0-9]{64}$/.test(id) && !keep.has(id))
          fs.rmSync(path.join(view, id + ".json"), { force: true });
      }
    }
  }

  // A short journal needs neither SQLite nor a background poll. Cache its
  // immutable entries, then switch once when there is history worth indexing.
  function access(read, now = Date.now()) {
    checkPaths();
    const names = files();
    const indexed = fs.existsSync(file);
    if (!indexed && !fs.existsSync(head) && names.length < batchSize) {
      const signature = names.join("/");
      try {
        if (!cache || cache.signature !== signature)
          cache = { signature, tasks: replayTasks(load(names)).items };
        if (!cache.tasks.some(t => archived(t, now))) return read(null, cache.tasks, now);
      } catch (e) {
        // Another chat may have just acknowledged the small journal.
        if (e.code !== "ENOENT" || !fs.existsSync(file)) throw e;
      }
    }
    cache = null;
    const db = open();
    try {
      if (names.length || !indexed) {
        // Enumerate again under the writer lock. Another chat might already
        // have folded the same changes into a checkpoint.
        transact(db, () => ingest(db, load(files()), now));
      }
      let due = !fs.existsSync(head);
      if (!due) {
        try {
          const current = JSON.parse(fs.readFileSync(head, "utf8"));
          due = current.format !== 1 || !current.stopped || current.cutoff > now - retention ||
            (current.next != null && current.next <= now) ||
            current.seq !== db.prepare("SELECT coalesce(max(seq),0) AS n FROM packs").get().n;
        } catch { due = true; }
      }
      if (due || names.length) transact(db, () => {
        publish(db, now);
        const known = db.prepare("SELECT 1 FROM receipts WHERE token=?");
        const committed = files().filter(f => known.get(f.slice(0, -5)));
        if (committed.length) acknowledge(db, load(committed));
      });
      // Count and page must both see the same committed generation.
      db.exec("BEGIN");
      const result = read(db, null, now);
      db.exec("COMMIT");
      return result;
    } finally { db.close(); }
  }

  function select({ id = undefined, thread, title = undefined, mode = "open", query = undefined,
    offset = 0, limit = 8, reply = undefined }, now) {
    return access((db, small, clock) => {
      const cutoff = clock - retention;
      const scoped = t => (!thread || t.threadId === thread) && (!id || t.id === id) &&
        (id || mode === "all" || (mode === "recent" ? !archived(t, clock) : mode === "archived" ? archived(t, clock) :
          mode === "accepted" ? t.state === "done" && !archived(t, clock) : t.state !== "done"));
      let rows;
      if (db) {
        const where = ["data IS NOT NULL"], values = [];
        if (id) { where.push("id=?"); values.push(id); }
        if (thread) { where.push("thread=?"); values.push(thread); }
        if (!id && mode !== "all") {
          if (mode === "open") where.push("accepted IS NULL");
          else {
            where.push(mode === "recent" ? "(accepted IS NULL OR accepted>?)" : mode === "archived" ? "accepted<=?" : "accepted>?");
            values.push(cutoff);
          }
        }
        if (reply && thread) {
          where.push("id IN (SELECT id FROM links WHERE thread=? AND reply=?)");
          values.push(thread, reply);
        }
        const from = " FROM cards WHERE " + where.join(" AND ");
        const order = mode === "archived" || mode === "accepted" ? "accepted" : "updated";
        const sql = "SELECT data" + from + " ORDER BY " + order + " DESC,id";
        if (!query && !title) {
          const total = db.prepare("SELECT count(*) AS count" + from).get(...values).count;
          const tasks = db.prepare(sql + " LIMIT ? OFFSET ?").all(...values, limit, offset).map(r => unpack(r.data));
          return { total, tasks };
        }
        rows = db.prepare(sql).iterate(...values);
      } else rows = small.filter(scoped);
      const tasks = [];
      let total = 0;
      for (const row of rows) {
        const t = db ? unpack(row.data) : row;
        if ((title && t.title !== title) || !matches(t, query) ||
            (reply && !t.versions.some(v => v.id === reply))) continue;
        if (total >= offset && tasks.length < limit) tasks.push(t);
        total++;
        if ((reply || id) && total) break;
      }
      return { total, tasks };
    }, now);
  }

  return { select, maintain: now => access(() => {}, now) };
}

module.exports = { taskStore };
