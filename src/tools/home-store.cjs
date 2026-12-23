"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { safeName, hash } = require("./home-scope.cjs");
const { reject, key } = require("./session.cjs");
const { sensitive } = require("./home-readers.cjs");

// The approval applies to this concrete batch, not just a recurring question.
// Keep untrusted content out of HTML, task titles, marker files and MCP lists.
function batchId({ config, event, payload, workflowRun, question }) {
  return hash(JSON.stringify([config, event, payload, workflowRun, question]));
}
function batchPreview(item) {
  const { config, payload, event, question } = item;
  if (!question || !item.workflowRun || item.revoked) return;
  const data = String(payload || (event ? [event.title, event.url, event.sha].filter(Boolean).join("\n") : config.prompt || ""));
  const text = sensitive(data) ? "" : data.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu, "\ufffd");
  return { id: batchId(item), source: config.file || config.readerName || config.repository || config.title,
    text: text.slice(0, 650), truncated: text.length > 650 };
}

function atomic(file, value, delays = [10, 25, 50, 100, 200]) {
  const scratch = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(scratch, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    // Windows readers and scanners can briefly pin an existing destination.
    // Retry only the rename, never the transaction or native command.
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(scratch, file); break; }
      catch (error) {
        if (attempt === delays.length || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
      }
    }
  } catch (error) {
    try { fs.unlinkSync(scratch); } catch { /* Not created. */ }
    throw error;
  }
}

// All writers (MCP transports and the desktop helper) use the same journal.
// No project file can supply a rule, a launch record or a credential.
function openStore(home, owner, projects) {
  const { agent, environment, project, root } = owner;
  if (![agent, environment, project].every(safeName)) reject("Invalid Home.");
  const dir = path.join(home, "my-t3-frontend", "home", environment, agent);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "home.sqlite");
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(home), path.relative(home, dir)) ||
      fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) reject("Untrusted Home storage.");
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout=2000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY, project TEXT, root TEXT);
    CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, at INTEGER, body TEXT);
    CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY, updated TEXT);
    CREATE TABLE IF NOT EXISTS retirement (name TEXT PRIMARY KEY, body TEXT);
    CREATE TABLE IF NOT EXISTS cursor (id TEXT PRIMARY KEY, body TEXT);
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, dedup TEXT UNIQUE, ruleId TEXT, state TEXT, at INTEGER, body TEXT
    );
    CREATE INDEX IF NOT EXISTS byTime ON jobs(at DESC);
    CREATE INDEX IF NOT EXISTS byThread ON jobs(json_extract(body,'$.threadId'));
    CREATE INDEX IF NOT EXISTS byState ON jobs(state,at DESC);
    CREATE TABLE IF NOT EXISTS history (seq INTEGER PRIMARY KEY, id TEXT, at INTEGER, event TEXT);
    CREATE INDEX IF NOT EXISTS byId ON history(id,seq DESC);
  `);
  db.prepare("INSERT OR IGNORE INTO owner VALUES(1,?,?)").run(project, root);
  if (!db.prepare("SELECT id FROM owner WHERE project=? AND root=?").get(project, root)) {
    db.close();
    reject("Home moved. Review the original Home before reconnecting.");
  }
  // Older frontends only run raw 'enabled' rules and 'queued' jobs.
  // Never let a rollback replay work that now belongs to the server.
  const json = row => {
    const item = row && JSON.parse(row.body);
    if (item?.state === "published") item.state = "enabled";
    return item;
  };
  const list = (sql, ...values) => db.prepare(sql).all(...values).map(json);
  const rule = id => json(db.prepare("SELECT body FROM rules WHERE id=?").get(id));
  const job = id => json(db.prepare("SELECT body FROM jobs WHERE id=?").get(id));
  const order = " ORDER BY json_extract(body,'$.state') IN ('finished','disabled'), at DESC, rowid DESC";
  const rules = (offset, size = 20) => offset === undefined
    ? list("SELECT body FROM rules WHERE json_extract(body,'$.state') NOT IN ('finished','disabled','deleted')" + order)
    : list("SELECT body FROM rules WHERE json_extract(body,'$.state')<>'deleted'" + order + " LIMIT ? OFFSET ?", size, offset);
  const findProposal = (digest, run) => json(db.prepare("SELECT body FROM rules WHERE json_extract(body,'$.digest')=?" +
    " AND json_extract(body,'$.state') NOT IN ('disabled','deleted') AND (? IS NULL OR json_extract(body,'$.origin.run')=?) LIMIT 1").get(digest, run, run));
  function reader(projectId, root, name) {
    return list("SELECT body FROM rules WHERE json_extract(body,'$.config.project')=? AND " +
      "json_extract(body,'$.config.readerName')=? AND json_extract(body,'$.trusted')=1 AND " +
      "json_extract(body,'$.state') NOT IN ('disabled','deleted') ORDER BY at DESC", projectId, name)
      .find(r => key(root) === key(r.config.path) && hash(r.config.reader) === r.config.readerHash);
  }
  const serverJobs = (ruleId = null) => list("SELECT body FROM jobs WHERE state='server' AND (? IS NULL OR ruleId=?) ORDER BY at", ruleId, ruleId);
  const log = (id, event) => db.prepare("INSERT INTO history(id,at,event) VALUES (?,?,?)").run(id, Date.now(), event);
  // Resolve every public read against current T3 membership. Nothing about
  // the former target (including its title, path or prompt) survives a revoke.
  function visible() {
    const linked = new Map(projects().map(p => [p.id, key(p.path)]));
    return item => item?.config && linked.get(item.config.project) === key(item.config.path);
  }
  const hidden = item => ({ id: item.id, state: "inaccessible", redacted: true,
    error: "Access lost. Relink the original T3 project to view this item." });
  function history(id, offset = 0, allowed = visible()) {
    return db.prepare("SELECT id, at, event FROM history WHERE (? IS NULL OR id=?) ORDER BY seq DESC LIMIT 20 OFFSET ?")
      .all(id || null, id || null, offset).map(entry => allowed(job(entry.id) || rule(entry.id)) ?
        entry : { id: entry.id, at: entry.at, event: "Access lost · relink project", redacted: true });
  }
  const jobs = (offset = 0, ruleId = null) => list("SELECT body FROM jobs WHERE (? IS NULL OR ruleId=?) ORDER BY at DESC,rowid DESC LIMIT 20 OFFSET ?", ruleId, ruleId, offset);
  const pendingWhere = " FROM jobs WHERE state IN ('queued','starting','running','stopping')";
  const pending = (time = null) => list("SELECT body" + pendingWhere +
    (time === null ? " ORDER BY at" : " AND coalesce(json_extract(body,'$.checkAt'),0)<=? ORDER BY at LIMIT 20"),
    ...(time === null ? [] : [time]));
  const pendingFor = id => list("SELECT body FROM jobs WHERE state IN ('queued','starting') AND (? IS NULL OR ruleId=?)", id, id);
  const cursor = id => json(db.prepare("SELECT body FROM cursor WHERE id=?").get(id));
  const setCursor = (id, value) => db.prepare("INSERT OR REPLACE INTO cursor VALUES (?,?)").run(id, JSON.stringify(value));
  // The original id is the v1 dedup namespace. Keep it for that source,
  // also when returning to it after reviewing another source in this rule.
  function switchSource(previous, next, source) {
    const id = previous.id;
    const from = source(previous.config), to = source(next.config);
    if (from === to) return previous.namespace;
    setCursor(id + "/" + from, { value: cursor(id), namespace: previous.namespace || id });
    const history = cursor(id + "/" + to);
    setCursor(id, history?.value ?? null);
    return history?.namespace || hash(JSON.stringify([id, to]));
  }
  const candidate = id => json(db.prepare("SELECT body FROM rules WHERE json_extract(body,'$.base.id')=? " +
    "AND json_extract(body,'$.state')='draft' LIMIT 1").get(id));
  const nextRevision = r => Math.max(r.revision, Number(db.prepare("SELECT max(json_extract(body,'$.revision')) n FROM rules " +
    "WHERE json_extract(body,'$.base.id')=?").get(r.id).n)) + 1;
  const retired = () => list("SELECT body FROM retirement");
  const retire = file => db.prepare("INSERT OR IGNORE INTO retirement VALUES (?,?)").run(file.name, JSON.stringify(file));
  const removed = name => db.prepare("DELETE FROM retirement WHERE name=?").run(name);
  const withdrawn = () => list("SELECT body FROM jobs WHERE state IN ('cancelled','server','failed') " +
    "AND json_extract(body,'$.revoked')=1 AND json_extract(body,'$.workflowRun') IS NOT NULL " +
    "AND json_extract(body,'$.closed') IS NULL AND json_extract(body,'$.submitted') IS NOT 1");
  function saveRule(item, note) {
    if (note) log(item.id, note);
    const record = item.state === "enabled" && item.config.engine && item.config.engine !== "thread"
      ? { ...item, state: "published" } : item;
    db.prepare("INSERT OR REPLACE INTO rules VALUES (?,?,?)").run(item.id, Date.now(), JSON.stringify(record));
    return item;
  }
  function saveJob(item, note) {
    if (note) log(item.id, note);
    item.at = Date.now();
    const status = item.serverJob && ["running", "stopping", "starting", "queued"].includes(item.state) ? "server" : item.state;
    db.prepare("UPDATE jobs SET state=?, at=?, body=? WHERE id=?").run(status, item.at, JSON.stringify(item), item.id);
    return item;
  }
  function queue(rule, event, key, now, serverJob = false) {
    const id = randomUUID(), threadId = rule.config.threadId || randomUUID();
    const version = Number(db.prepare("SELECT count(*) n FROM jobs WHERE json_extract(body,'$.threadId')=?").get(threadId).n) + 1;
    const item = { id, ruleId: rule.id, revision: rule.revision, config: rule.config, origin: rule.origin,
      threadId, messageId: randomUUID(), state: "queued", at: now, version, event };
    if (serverJob) {
      item.serverJob = true;
      delete item.threadId;
      delete item.messageId;
      if (event?.text) {
        item.payload = event.text;
        item.event = { key: hash(event.key) };
      }
    }
    const result = db.prepare("INSERT OR IGNORE INTO jobs VALUES(?,?,?,?,?,?)")
      .run(id, hash(JSON.stringify([rule.namespace || rule.id, key])), rule.id, serverJob ? "server" : item.state, now, JSON.stringify(item));
    if (!result.changes) return;
    log(id, "queued · " + rule.config.title);
    return item;
  }
  const summary = ({ config, data, messageHash, lease, payload, proof, ...j }) => ({ ...j, title: config.title,
    batch: batchPreview({ ...j, config, payload }), sourceName: config.readerName || config.repository,
    delivery: config.delivery, engine: config.engine, project: config.project, name: config.name,
    instance: config.instance, requestedModel: config.model, actualModel: j.actualModel || null,
    modelVerified: !!j.actualModel, skill: config.skill, taskId: config.taskId });
  function ruleCard(rule, allowed) {
    if (!allowed(rule)) return hidden(rule);
    const { connection, url } = rule.config;
    const { receipt, lock, attempt, ...card } = rule;
    if (!connection || !url || !fs.existsSync(path.join(__dirname, "home-review.cjs"))) return card;
    return { ...card, tokenVariable: require("./home-review.cjs").environmentName(connection, url) };
  }
  function page(section, offset = 0, allowed = visible(), id = null) {
    if (!Number.isSafeInteger(offset) || offset < 0) reject("Invalid offset.");
    if (section === "rules") return rules(offset).map(r => ruleCard(r, allowed));
    if (section === "jobs") return jobs(offset, id).map(j => allowed(j) ? summary(j) : hidden(j));
    if (section === "history") return history(id, offset, allowed);
    reject("Invalid section.");
  }
  // Only the notification and due time go to disk. Read the actual page
  // through the authenticated helper after checking current project access.
  function marker(entries = rules(0, 24)) {
    const due = db.prepare("SELECT min(coalesce(json_extract(body,'$.checkAt'),0)) AS at" + pendingWhere).get().at;
    const next = due == null ? [] : [Number(due)];
    const subscriptions = [...new Set(entries.filter(r => r.receipt && !["disabled", "finished"].includes(r.state))
      .map(r => r.config.engine))];
    if (!subscriptions.includes("workflow") && db.prepare("SELECT 1 FROM jobs WHERE state='server' AND json_extract(body,'$.workflowRun') IS NOT NULL LIMIT 1").get())
      subscriptions.push("workflow");
    return { agent, project, environment, version: 2, subscriptions, updated: randomUUID(), next: next.length ? Math.min(...next) : null };
  }
  function view() {
    // Tag the page with the last committed revision *before* reading rows.
    // A later filesystem marker can refer to data this page has never seen.
    const updated = db.prepare("SELECT updated FROM activity WHERE id=1").get()?.updated;
    const entries = rules(0, 24);
    const allowed = visible();
    const waiting = list("SELECT body FROM jobs WHERE state IN ('queued','starting','running','stopping','server')" +
      " ORDER BY json_extract(body,'$.needs') IS NULL, at LIMIT 100");
    return { ...marker(entries), updated, rules: entries.map(r => ruleCard(r, allowed)),
      pendingJobs: waiting.filter(allowed).map(summary),
      jobs: page("jobs", 0, allowed), history: history(null, 0, allowed) };
  }
  const snapshot = path.join(dir, "activity.json");
  function transaction(fn, publish = () => true, delays = undefined) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      // Fail before committing if the disposable UI projection cannot be
      // published. Every action is authorized again under this writer lock.
      if (publish()) {
        const next = marker();
        db.prepare("INSERT OR REPLACE INTO activity VALUES(1,?)").run(next.updated);
        try { atomic(snapshot, next, delays); }
        catch (error) {
          if (["EPERM", "EBUSY", "EACCES"].includes(error.code)) error.markerBusy = true;
          throw error;
        }
      }
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { delete error.markerBusy; }
      throw error;
    }
  }
  // A T3 file read may own activity.json on this very same Node event
  // loop. Yield outside SQLite so it can close its handle. Only a rolled-back
  // journal mutation can repeat. Never repeat the reader, RPC or agent call.
  async function commit(fn, publish = () => true) {
    const waits = [20, 50, 100, 200, 350, 650, 1000];
    for (let i = 0; ; i++) {
      try { return transaction(fn, publish, []); }
      catch (error) {
        if (!error.markerBusy) throw error;
        if (i === waits.length) reject("Home activity file is locked. Close the file and retry this step.");
        await new Promise(resolve => setTimeout(resolve, waits[i]));
      }
    }
  }
  return { commit, switchSource, candidate, nextRevision, retired, retire, removed, withdrawn,
    rule, job, rules, jobs, reader, serverJobs, findProposal, log, history, pending, pendingFor, page, cursor, setCursor, saveRule, saveJob, queue,
    view, visible, hidden, transaction, dir, close: () => db.close() };
}
module.exports = { openStore, atomic, batchId, batchPreview };
