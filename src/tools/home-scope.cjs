"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createHash } = require("node:crypto");
const { key, reject } = require("./session.cjs");
const { memoryFolders } = require("../agents/memory.cjs");
const { blockedNames } = require("../agents/skills.cjs");
const { revision } = require("../agents/journal.cjs");

const hash = text => createHash("sha256").update(text).digest("hex");
const roots = { codex: [".codex", ".agents"], claude: [".claude"] };
const safeName = name => typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(name);
const single = (items, message) => items.length === 1 ? items[0] : reject(message);
const readJSON = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const preview = text => String(text || "").replace(/\s+/g, " ").trim().slice(0, 300);
const live = ["preparing", "queued", "starting", "running", "waiting"];

// A skill is a specific provider's file in a specific T3 project. Never follow
// a shared home shortcut, select another project by basename, or run a script.
function skills(project, driver, disabled) {
  if (!Object.hasOwn(roots, driver)) reject("Choose Codex or Claude.");
  const result = [];
  for (const folder of roots[driver]) {
    const dir = path.join(project.path, folder, "skills");
    if (!fs.existsSync(dir) || key(fs.realpathSync(dir)) !== key(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !safeName(entry.name)) continue;
      const file = path.join(dir, entry.name, "SKILL.md");
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > 32768 || key(fs.realpathSync(file)) !== key(file)) continue;
      const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
      if (!header || !text.slice(header[0].length).trim() || text.includes("\ufffd")) continue;
      const name = /^name:\s*["']?([\w-]+)["']?\s*$/mi.exec(header[1])?.[1] || entry.name;
      if (/^user-invocable:\s*false\s*$/mi.test(header[1]) ||
          [name, entry.name].some(n => disabled.has(n.toLowerCase()))) continue;
      result.push({ name, source: [folder, "skills", entry.name, "SKILL.md"].join("/"), digest: hash(text), text });
    }
  }
  return result;
}

function openScope(home, owner) {
  const data = path.join(home, "userdata");
  const { project, agent, environment, root } = owner;
  if (![project, agent, environment].every(safeName) ||
      fs.readFileSync(path.join(data, "environment-id"), "utf8").trim() !== environment)
    reject("Home environment changed.");
  const db = new DatabaseSync(path.join(data, "statev2.sqlite"), { readOnly: true });
  db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=800");
  const active = "archived_at IS NULL AND deleted_at IS NULL";
  const t = "orchestration_v2_projection_";
  const parse = row => row && JSON.parse(row.payload_json);
  function projects() {
    const homeProject = db.prepare("SELECT workspace_root, tracked_folders_json FROM projection_projects WHERE project_id=? AND " + active).get(project);
    if (!homeProject || key(homeProject.workspace_root) !== key(root)) reject("Home project moved or unavailable.");
    // Existing Homes keep their memory defaults, but automatic discovery
    // alone never grants dispatch authority to newly found repositories.
    const included = new Set((owner.includedFolders || []).map(key));
    const linked = new Set(memoryFolders(root, JSON.parse(String(homeProject.tracked_folders_json || "[]")), owner.excludedFolders)
      .filter(f => !f.discovered || included.has(key(f.path))).map(f => key(f.path)));
    return db.prepare("SELECT project_id id, title name, workspace_root path FROM projection_projects WHERE " + active)
      .all().filter(p => p.id !== project && linked.has(key(p.path)));
  }
  function target(id) {
    return single(projects().filter(p => p.id === id), "Link the exact target T3 project to this Home first.");
  }
  function catalog(id, driver, overrides) {
    const file = path.join(data, "settings.json");
    return skills(target(id), driver, blockedNames(fs.existsSync(file) ? readJSON(file) : {}, id, overrides));
  }
  function skill(config, overrides) {
    if (!config.skill) return;
    const requested = config.skill.replace(/^\$/, "");
    const items = catalog(config.project, config.provider, overrides)
      .filter(s => s.name === requested || s.source === requested);
    const found = single(items, "Project skill missing, disabled or ambiguous. Check home_inspect skills and specify its source.");
    if (config.digest && config.digest !== found.digest) reject("Skill changed. Preview and approve a new revision.");
    return found;
  }
  const pending = thread => db.prepare("SELECT kind FROM " + t + "runtime_requests WHERE thread_id=? AND status='pending' AND kind NOT IN ('dynamic_tool_call','auth_refresh') LIMIT 1").get(thread)?.kind;
  function thread(projectId, id) {
    target(projectId);
    const row = parse(db.prepare("SELECT payload_json FROM " + t + "threads WHERE thread_id=? AND project_id=? AND " + active).get(id, projectId));
    if (!row || row.lineage?.parentThreadId || row.delegatedFrom) reject("The target thread is unavailable.");
    return row;
  }
  function details(projectId, id, offset = 0) {
    const row = thread(projectId, id);
    const page = db.prepare("SELECT m.payload_json FROM " + t + "messages m JOIN " + t +
      "runs r ON m.run_id=r.run_id AND m.thread_id=r.thread_id WHERE m.thread_id=? AND m.streaming=0" +
      " AND m.role IN ('user','assistant') ORDER BY r.ordinal DESC,m.rowid DESC LIMIT 6 OFFSET ?").all(id, offset);
    const messages = page.map(parse).filter(m => m.text && !m.notification && !m.idleCompaction && !m.workflowScript)
      .map(m => ({ role: m.role, text: m.text.slice(0, 1600), truncated: m.text.length > 1600, id: m.id }));
    return { threadId: id, title: row.title, model: row.modelSelection?.model, instance: row.providerInstanceId,
      runtimeMode: row.runtimeMode, needs: pending(id) || null, messages, next: page.length === 6 ? offset + 6 : null,
      pullRequests: (row.pullRequests || []).slice(0, 12).map(p => ({ url: p.url, watching: !!p.watch })) };
  }
  function resume(config) {
    if (!config.threadId) return;
    const row = thread(config.project, config.threadId);
    if (row.runtimeMode !== "approval-required" || row.worktreePath || row.providerInstanceId !== config.instance ||
        row.modelSelection?.model !== config.model || pending(config.threadId) ||
        db.prepare("SELECT 1 FROM " + t + "runs WHERE thread_id=? AND status IN (SELECT value FROM json_each(?))")
          .get(config.threadId, JSON.stringify(live)))
      reject("Continue only idle, approval-required project root threads on the same model. Resolve requests in T3.");
    return row;
  }
  function work({ project: id, query, offset = 0, waiting }) {
    const ids = id ? [target(id).id] : projects().map(p => p.id);
    return db.prepare("SELECT thread_id threadId, project_id project, title, updated_at updatedAt," +
      " (SELECT status FROM " + t + "runs r WHERE r.thread_id=h.thread_id ORDER BY ordinal DESC LIMIT 1) status," +
      " (SELECT kind FROM " + t + "runtime_requests q WHERE q.thread_id=h.thread_id AND q.status='pending'" +
      " AND q.kind NOT IN ('dynamic_tool_call','auth_refresh') LIMIT 1) needs FROM " + t + "threads h WHERE " + active +
      " AND project_id IN (SELECT value FROM json_each(?)) AND instr(lower(title),lower(?))>0" +
      " AND (?=0 OR needs IS NOT NULL) ORDER BY updated_at DESC LIMIT 20 OFFSET ?")
      .all(JSON.stringify(ids), query || "", Number(!!waiting), offset);
  }

  // A later human message in the same thread must never replace a delivery.
  // Match the reserved message and the exact root run, even after a restart.
  function observe(job, offset) {
    const linked = projects().find(p => p.id === job.config.project && key(p.path) === key(job.config.path));
    if (!linked) return { state: "inaccessible", error: "Access lost. Relink the same project to recover status. Stop was not confirmed." };
    const source = db.prepare("SELECT project_id,deleted_at FROM " + t + "threads WHERE thread_id=?").get(job.threadId);
    if ((source && (source.project_id !== job.config.project || source.deleted_at)) || (!source && job.run))
      return { state: "inaccessible", needs: null,
        error: "Source thread moved or was removed. Restore it to the original project to recheck. Stop was not confirmed." };
    const row = db.prepare("SELECT r.payload_json,r.provider_instance_id FROM " + t + "runs r JOIN " + t +
      "messages m ON r.thread_id=m.thread_id AND r.run_id=m.run_id JOIN " + t +
      "threads h ON h.thread_id=m.thread_id WHERE m.message_id=? AND m.thread_id=? AND h.project_id=? AND m.role='user'")
      .get(job.messageId, job.threadId, job.config.project);
    if (!row) return;
    const run = parse(row);
    if (!run.id || run.userMessageId !== job.messageId || run.providerInstanceId !== job.config.instance ||
        row.provider_instance_id !== job.config.instance || (job.run && run.id !== job.run) ||
        (run.modelSelection && run.modelSelection.instanceId !== job.config.instance))
      return { state: "inaccessible", needs: null,
        error: "Run or provider identity mismatch. Check the original T3 thread and recheck. Stop was not confirmed." };
    const actualModel = run.modelSelection?.model || null;
    if (actualModel && actualModel !== job.config.model)
      return { run: run.id, actualModel, state: "failed", error: "T3 used a different model. Check the source thread." };
    const state = live.includes(run.status) ? "running" : run.status;
    const result = { run: run.id, state, actualModel, needs: state === "running" ? pending(job.threadId) || null : null };
    if (state !== "completed") return result;
    // An in-turn user message (steer) starts a new request even when the
    // provider reuses the run. Only deliver one final answer before that point.
    const candidates = db.prepare("SELECT m.payload_json,m.message_id,m.node_id FROM " + t + "messages m JOIN " + t +
      "nodes n ON n.thread_id=m.thread_id AND n.run_id=m.run_id AND n.node_id=m.node_id JOIN " + t +
      "turn_items i ON i.thread_id=m.thread_id AND i.run_id=m.run_id AND i.node_id=m.node_id" +
      " WHERE m.thread_id=? AND m.run_id=? AND m.role='assistant' AND m.streaming=0 AND n.parent_node_id=?" +
      " AND i.type='assistant_message' AND i.status='completed' AND i.parent_item_id IS NULL" +
      " AND json_extract(i.payload_json,'$.messageId')=m.message_id" +
      " AND (? IS NULL OR i.provider_thread_id=?) AND NOT EXISTS (SELECT 1 FROM " + t +
      "turn_items steer WHERE steer.thread_id=i.thread_id AND steer.run_id=i.run_id AND steer.type='user_message'" +
      " AND coalesce(json_extract(steer.payload_json,'$.messageId'),'')<>? AND steer.ordinal<=i.ordinal)" +
      " AND coalesce(json_extract(i.payload_json,'$.delivery'),'')<>'async'" +
      " AND coalesce(json_extract(i.payload_json,'$.phase'),'final_answer')='final_answer'" +
      " ORDER BY i.ordinal LIMIT 2").all(job.threadId, run.id, run.rootNodeId,
        run.providerThreadId || null, run.providerThreadId || null, job.messageId);
    const record = candidates.length === 1 && candidates[0];
    const message = record && parse(record);
    if (message?.text?.trim() && message.id === record.message_id && (!message.nodeId || message.nodeId === record.node_id) &&
        !message.notification && !message.workflowScript && !message.idleCompaction && !message.delegatedCompletion) {
      const rev = revision(message.text);
      result.reply = { id: message.id, rev, summary: preview(message.text), at: message.createdAt,
        truncated: message.text.replace(/\s+/g, " ").trim().length > 300 };
      if (offset !== undefined) {
        if (message.id !== job.reply?.id || rev !== job.reply.rev || !Number.isSafeInteger(offset) || offset < 0)
          reject("Reply changed. Review it in the original thread.");
        result.report = { requestedModel: job.config.model, actualModel, modelVerified: !!actualModel,
          text: message.text.slice(offset, offset + 8000),
          next: offset + 8000 < message.text.length ? offset + 8000 : null };
      }
    } else {
      result.state = "failed";
      result.error = "T3 finished without a final answer that could be uniquely matched. Inspect the source thread before retrying.";
    }
    return result;
  }
  return { home, db, projects, target, catalog, skill, resume, thread, details, work, observe, close: () => db.close() };
}

module.exports = { openScope, single, safeName, hash, preview, live };
