"use strict";

// Offline reader only. Never run the old task store: even listing tasks there
// can publish views, acknowledge events and remove the original spool files.
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { gunzipSync } = require("node:zlib");
const { isDeepStrictEqual } = require("node:util");
const { revision, validTask, replayTasks } = require("./legacy-journal.cjs");
const { excerpt } = require("../src/theo/work.cjs");

const sha256 = value => createHash("sha256").update(value).digest("hex");
function checkPath(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry:false });
  if (info?.isSymbolicLink()) throw Error("Untrusted legacy storage");
  return info;
}

function openReadOnly(file) {
  if (!path.isAbsolute(file) || !checkPath(file)?.isFile()) throw Error("Invalid source database");
  // SQLite may create WAL sidecars even in read-only mode. An offline snapshot
  // needs none. A live WAL must be read with its index, never silently ignored.
  const wal = checkPath(file + "-wal"), shm = checkPath(file + "-shm");
  if ((wal?.size && !shm) || checkPath(file + "-journal")?.size)
    throw Error("Incomplete or busy legacy database");
  const source = wal && shm ? file : pathToFileURL(file).href + "?immutable=1";
  const db = new DatabaseSync(source, { readOnly:true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
    return db;
  } catch (error) { db.close(); throw error; }
}

function parse(value) {
  // JSON syntax errors can contain pieces of a private note.
  try { return JSON.parse(value); }
  catch { throw Error("Invalid legacy task data"); }
}

function journal(root, stats) {
  const events = new Map(), packed = new Set(), batches = [], packs = [];
  let group = [], checkpoint;
  function add(event, name) {
    if (typeof event?.token !== "string" || (name && name !== event.token + ".json") ||
        !["agent","user","import"].includes(event.by) || typeof event.id !== "string" ||
        !Number.isSafeInteger(event.at) || (event.task !== null && (!validTask(event.task) ||
          event.task.id !== event.id || event.task.threadId !== event.threadId || event.task.updatedAt !== event.at)))
      throw Error("Incomplete legacy task event");
    if (!name && !packed.has(event.token)) {
      packed.add(event.token);
      group.push(event);
    }
    if (events.has(event.token)) {
      if (JSON.stringify(events.get(event.token)) !== JSON.stringify(event))
        throw Error("Conflicting legacy task receipt");
      stats.duplicates++;
    } else events.set(event.token, event);
  }

  // Read loose receipts first. If they are also in a committed pack the exact
  // duplicate is harmless. Reading packs first could miss an intervening flush.
  const dir = path.join(root,"events"), file = path.join(root,"tasks.sqlite");
  if (checkPath(dir)) {
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      if (!/^[a-z0-9_-]{1,150}\.json$/i.test(entry.name)) continue;
      if (!entry.isFile()) throw Error("Untrusted legacy task event");
      add(parse(fs.readFileSync(path.join(dir,entry.name),"utf8")),entry.name);
    }
  }
  if (checkPath(file)) {
    const db = openReadOnly(file);
    try {
      for (const {hash,data} of db.prepare("SELECT hash,data FROM packs ORDER BY seq").iterate()) {
        if (sha256(data) !== hash) throw Error("Legacy task history checksum mismatch");
        const batch = parse(gunzipSync(data));
        if (!Array.isArray(batch)) throw Error("Invalid legacy task pack");
        packs.push(batch);
        for (const event of batch) add(event);
        stats.packs++;
        // The old store split one transaction into 64-event packs in filename
        // order. Only a short pack is a definite end of that transaction.
        if (batch.length < 64) { batches.push(group); group = []; }
      }
      if (group.length) batches.push(group);
      // Exactly 64 events could also be a complete transaction. Read the
      // committed index from this same snapshot before considering loose files.
      if (packs.length > batches.length && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cards'").get()) {
        checkpoint = new Map();
        for (const {id,data} of db.prepare("SELECT id,data FROM cards WHERE data IS NOT NULL").iterate()) {
          checkpoint.set(id,parse(gunzipSync(data)));
        }
      }
    } finally { db.close(); }
  } else if (checkPath(path.join(root,"tasks.json"))) throw Error("Missing legacy task database");

  // A later stale user receipt must not retroactively beat an agent update
  // already committed and accepted. Replay loose events last.
  const removed = new Set();
  let base = {items:[],stopped:[]};
  function replay(batch) {
    if (!batch.length) return;
    // Stops evicted from a thread's three-item menu still block stale imports.
    const resumable = new Set(base.stopped.map(task=>task.id));
    const pending = batch.filter(event => !removed.has(event.id) || resumable.has(event.id));
    base = replayTasks(pending,base.items,base.stopped);
    const rejected = new Set(base.conflicts);
    stats.conflicts += rejected.size + batch.length - pending.length;
    for (const e of pending) if (e.task === null && !e.resume && !rejected.has(e.token)) removed.add(e.id);
    for (const task of base.items) removed.delete(task.id);
  }
  batches.forEach(replay);
  if (packs.length > batches.length) {
    const matches = () => checkpoint.size === base.items.length &&
      base.items.every(task => isDeepStrictEqual(checkpoint.get(task.id),task));
    if (!checkpoint && stats.conflicts) throw Error("Ambiguous legacy task history without a checkpoint");
    if (checkpoint && !matches()) {
      // Try independent commits. Never import a partial result if neither
      // interpretation reproduces the original cards, versions and closure.
      base = {items:[],stopped:[]};
      removed.clear();
      stats.conflicts = 0;
      packs.forEach(replay);
      if (!matches()) throw Error("Legacy task checkpoint mismatch");
    }
  }
  replay([...events.values()].filter(event => !packed.has(event.token)));
  stats.events = events.size;
  stats.stopped = removed.size;
  return base.items;
}

function optional(read) {
  try { return read(); } catch { return undefined; }
}

function projections(file, environment) {
  if (!file || !checkPath(file)) return;
  const marker = path.join(path.dirname(file),"environment-id");
  if (checkPath(marker) && fs.readFileSync(marker,"utf8").trim() !== environment) return;
  const db = openReadOnly(file);
  const threads = optional(() => db.prepare(
    "SELECT archived_at,deleted_at FROM orchestration_v2_projection_threads WHERE thread_id=?"));
  const replies = optional(() => db.prepare(
    "SELECT run_id,payload_json FROM orchestration_v2_projection_messages " +
    "WHERE thread_id=? AND message_id=? AND role='assistant' AND streaming=0"));
  return {
    thread(id) {
      if (!threads) return;
      const row = threads.get(id);
      if (!row || row.deleted_at != null) return {missing:true,archived:null};
      return {missing:false,archived:row.archived_at != null};
    },
    reply(threadId,version) {
      const row = replies?.get(threadId,version.id);
      if (!row) return;
      const m = JSON.parse(row.payload_json);
      if (m?.id !== version.id || (m.threadId && m.threadId !== threadId) ||
          (m.runId && m.runId !== row.run_id) || (m.role && m.role !== "assistant") ||
          m.streaming || m.textOmitted || m.workflowScript || m.notification || m.idleCompaction ||
          m.delegatedCompletion || m.scheduledTaskId || m.senderThreadId || m.linkedSender ||
          typeof m.text !== "string" || revision(m.text) !== version.rev) return;
      return {runId:row.run_id,summary:short(m.text,240,true)};
    },
    close: () => db.close(),
  };
}

function short(text, limit, firstLine = false) {
  const clean = excerpt((text || "").split(/<environment_context\b|<oai-mem-citation\b|<system(?:-reminder)?\b|<INSTRUCTIONS\b/i,1)[0]
    .replace(/^\s*(?:# AGENTS\.md\b|~~~|\x60{3})[\s\S]*/im,"")
    .replace(/^\s*::[\w-]+\{.*\}\s*$/gm,""), Infinity)
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g,"$1").trim();
  const value = (firstLine ? clean.split(/\r?\n/,1)[0] : clean).replace(/\s+/g," ").trim();
  return value.length <= limit ? value : value.slice(0,limit-1).replace(/[\uD800-\uDBFF]$/,"").trimEnd() + "…";
}

function readLegacy({root,stateFile}) {
  if (!path.isAbsolute(root) || !checkPath(root)?.isDirectory()) throw Error("Invalid legacy task root");
  if (stateFile && !path.isAbsolute(stateFile)) throw Error("Expected an absolute state file");
  const agent = path.basename(root), environment = path.basename(path.dirname(root));
  const stats = {packs:0,events:0,duplicates:0,conflicts:0,stopped:0,done:0,paused:0,versions:0,excerpts:0};
  const tasks = journal(root,stats);
  const source = optional(() => projections(stateFile,environment));
  try {
    const cards = tasks.map(task => {
      const {threadId,versions} = task;
      const thread = optional(() => source?.thread(threadId));
      const history = versions.slice(-10).reverse().map((v,i) => {
        const n = versions.length-i;
        const reply = !thread?.missing && optional(() => source?.reply(threadId,v));
        if (reply?.summary) stats.excerpts++;
        const runId = reply?.runId || task.runs?.findLast(r => r.version === n)?.id || "";
        return {threadId,runId,at:v.at,user:"v"+n,summary:reply?.summary || "",pending:"",replyId:v.id};
      });
      const status = task.state === "done" ? "done" : "paused";
      stats[status]++;
      stats.versions += versions.length;
      return {
        id:"legacy:"+sha256(JSON.stringify([agent,task.id])),
        title:short(task.title,100) || "Legacy task", status, origin:short(task.threadTitle,160),
        at:task.updatedAt, threadId, summary:short(task.note,360) || history[0]?.summary || "",
        pending:"", history,
        legacy:{versions:versions.length, archived:thread?.archived ?? null, missing:thread?.missing === true},
      };
    });
    return {cards,stats};
  } finally { source?.close(); }
}

module.exports = { readLegacy, openReadOnly };
