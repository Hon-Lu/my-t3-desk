"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { memoryFolders } = require("../agents/memory.cjs");
const { revision } = require("../agents/journal.cjs");

const SERVER = "my_t3_agents";
const safeId = id => typeof id === "string" && /^[a-z0-9][a-z0-9:_-]{0,159}$/i.test(id);
const key = file => {
  const name = path.resolve(file);
  return process.platform === "win32" ? name.toLowerCase() : name;
};

/** @returns {never} */
function reject(message) {
  throw Object.assign(new Error(message), { public: true });
}

// T3's stdio transport supplies a thread id, but ordinary terminals can have
// one too. Check the project, explicit enrollment, live provider and T3's own
// root run. Never execute SQL supplied by the caller or write to T3's store.
function createSession({ home, environment, agent, project, thread = process.env.T3CODE_THREAD_ID }) {
  if (![agent, project, environment, thread].every(safeId)) reject("No active Agent chat.");
  const data = path.join(home, "userdata");
  if (fs.readFileSync(path.join(data, "environment-id"), "utf8").trim() !== environment)
    reject("Wrong T3 environment.");
  const db = new DatabaseSync(path.join(data, "statev2.sqlite"), { readOnly: true });
  db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=400");
  const workspace = db.prepare("SELECT workspace_root FROM projection_projects WHERE project_id=?").get(project)?.workspace_root;
  if (typeof workspace !== "string" || !workspace) { db.close(); reject("Unknown Agent project."); }
  const base = workspace;
  const root = path.join(base, ".my-t3-agents", environment, agent);
  const registration = path.join(root, "chats", encodeURIComponent(thread) + ".json");
  function row(sql, ...args) {
    const item = db.prepare(sql).get(...args);
    return item?.payload_json ? JSON.parse(String(item.payload_json)) : null;
  }
  function context() {
    if (key(fs.realpathSync(registration)) !== key(path.join(fs.realpathSync(base), path.relative(base, registration)))) reject("Untrusted Agent registration.");
    for (const folder of ["events", "pending", path.join("pending", encodeURIComponent(thread))]) {
      const name = path.join(root, folder);
      if (fs.existsSync(name) && fs.lstatSync(name).isSymbolicLink()) reject("Untrusted task storage.");
    }
    const grant = JSON.parse(fs.readFileSync(registration, "utf8"));
    const active = row("SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL", thread, project);
    const target = db.prepare("SELECT workspace_root,tracked_folders_json FROM projection_projects WHERE project_id=? AND archived_at IS NULL AND deleted_at IS NULL").get(project);
    if (!target || !active || active.lineage?.parentThreadId || active.delegatedFrom ||
        active.toolOverrides?.mcpServers?.[SERVER] !== true ||
        grant.environment !== environment || grant.agent !== agent || grant.thread !== thread ||
        grant.project !== project || key(target.workspace_root) !== key(base) || key(base) !== key(grant.root) ||
        grant.instance !== active.providerInstanceId || !["codex", "claude"].includes(grant.provider))
      reject("This thread is not an enrolled top-level Agent chat.");
    const tracked = JSON.parse(String(target.tracked_folders_json || "[]"));
    // Discovery can change in T3 while this chat's desktop is disconnected.
    // Recompute exclusions from the opt-in list at *each* authorized lookup.
    if (Array.isArray(grant.includedFolders)) {
      const included = new Set(grant.includedFolders.map(key));
      grant.excludedFolders = [...new Set([...(grant.excludedFolders ?? []),
        ...tracked.filter(f => f.discovered && !included.has(key(f.path))).map(f => f.path)])];
    }
    return { grant, active, folders: memoryFolders(base, tracked, grant.excludedFolders) };
  }
  function runById(id) {
    return row("SELECT payload_json FROM orchestration_v2_projection_runs WHERE thread_id=? AND run_id=?", thread, id);
  }
  function historyRuns(ids) {
    if (!ids.length) return [];
    try {
      return db.prepare("SELECT payload_json FROM orchestration_v2_projection_runs WHERE thread_id=? AND run_id IN (SELECT value FROM json_each(?))")
        .all(thread, JSON.stringify(ids)).map(row => JSON.parse(String(row.payload_json)));
    } catch {
      // Optional display information must never hold up a verified delivery.
      return [];
    }
  }
  function current() {
    const ctx = context();
    const live = db.prepare("SELECT run_id,provider_instance_id,provider FROM orchestration_v2_projection_runs WHERE thread_id=? AND status IN ('running','waiting') LIMIT 2").all(thread);
    const driver = ctx.grant.provider === "codex" ? "codex" : "claudeAgent";
    if (live.length !== 1 || live[0].provider_instance_id !== ctx.grant.instance || live[0].provider !== driver)
      reject("The current Agent turn could not be verified.");
    const run = runById(live[0].run_id);
    if (!run?.rootNodeId || !run.providerThreadId) reject("Agent turn is still starting.");
    // A native child may share the parent's transport. Don't release private
    // notes or accept mutations while the caller could be a native child.
    const child = db.prepare("SELECT 1 FROM orchestration_v2_projection_subagents WHERE thread_id=? AND run_id=? AND child_thread_id IS NULL AND completed_at IS NULL LIMIT 1").get(thread, run.id);
    if (child) reject("Please finish the native subagent work before using Agent tools.");
    return { ...ctx, run };
  }

  // A terminal can copy the chat id. Require a matching in-flight tool call
  // from the root turn as well. T3's projection can trail stdio by a few ticks.
  async function authorize(name, args) {
    const ctx = current();
    const { run } = ctx;
    for (let i = 0; i < 30; i++) {
      const calls = db.prepare(
        "SELECT t.payload_json FROM orchestration_v2_projection_turn_items t JOIN orchestration_v2_projection_nodes n ON n.node_id=t.node_id AND n.thread_id=t.thread_id AND n.run_id=t.run_id " +
        "WHERE t.thread_id=? AND t.run_id=? AND t.provider_thread_id=? AND n.parent_node_id=? AND t.parent_item_id IS NULL AND t.status='running' AND t.type='dynamic_tool'"
      ).all(thread, run.id, run.providerThreadId, run.rootNodeId);
      if (calls.some(({ payload_json }) => {
        const call = JSON.parse(String(payload_json));
        return call.toolSource?.key === "mcp:" + SERVER &&
          [SERVER + "." + name, "mcp__" + SERVER + "__" + name].includes(call.toolName) &&
          Object.keys(call.input || {}).length === Object.keys(args).length &&
          Object.entries(args).every(([k, v]) => call.input?.[k] === v);
      })) {
        const latest = current();
        if (latest.run.id === run.id && latest.grant.account === ctx.grant.account) return latest;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    reject("Only a verified call in this Agent's main turn can use this tool.");
  }

  // A later assignment can reuse the same child thread. Snapshot the node
  // identities while we still have the verified parent run, even with no UI.
  function assignments(runIds, deadline) {
    const groups = new Map();
    if (!runIds.length) return groups;
    // For nested T3 tasks the parent is the exact delegated task of the
    // child's run, or the node it forked from for its first assignment.
    const records = db.prepare(`
      WITH RECURSIVE work(run_id, subagent_id, parent_node_id, child_thread_id, status, started_at, reported_at) AS (
        SELECT run_id, subagent_id, parent_node_id, child_thread_id, status, started_at, coalesce(completed_at, updated_at)
        FROM orchestration_v2_projection_subagents
        WHERE thread_id=? AND run_id IN (SELECT value FROM json_each(?))
        UNION
        SELECT w.run_id, a.subagent_id, coalesce(p.subagent_id, w.subagent_id),
               a.child_thread_id, a.status, a.started_at, coalesce(a.completed_at, a.updated_at)
        FROM work w
        JOIN orchestration_v2_projection_threads t ON t.thread_id=w.child_thread_id AND t.deleted_at IS NULL
        JOIN orchestration_v2_projection_subagents a ON a.thread_id=t.thread_id
        JOIN orchestration_v2_projection_runs r ON r.thread_id=a.thread_id AND r.run_id=a.run_id
        LEFT JOIN orchestration_v2_projection_subagents p ON p.thread_id=a.thread_id AND p.subagent_id=a.parent_node_id
        WHERE r.status<>'rolled_back' AND coalesce(json_extract(r.payload_json,'$.delegatedTaskId'),
          json_extract(t.payload_json,'$.forkedFrom.nodeId'))=w.subagent_id
      ) SELECT * FROM work ORDER BY started_at, subagent_id
    `).all(thread, JSON.stringify(runIds));
    for (const row of records) {
      if (deadline && Date.parse(String(row.started_at)) > deadline) continue;
      const nodes = groups.get(row.run_id) || [];
      nodes.push({ id: row.subagent_id, parent: row.parent_node_id, child: row.child_thread_id,
        status: deadline && Date.parse(String(row.reported_at)) > deadline ? "unknown" : row.status });
      groups.set(row.run_id, nodes);
    }
    return groups;
  }

  function taskUpdates(run) {
    return db.prepare(
      "SELECT t.ordinal,t.payload_json FROM orchestration_v2_projection_turn_items t JOIN orchestration_v2_projection_nodes n ON n.node_id=t.node_id AND n.thread_id=t.thread_id AND n.run_id=t.run_id " +
      "WHERE t.thread_id=? AND t.run_id=? AND t.provider_thread_id=? AND n.parent_node_id=? AND t.parent_item_id IS NULL AND t.status='completed' AND t.type='dynamic_tool' AND instr(t.payload_json,?)>0 ORDER BY t.ordinal"
    ).all(thread, run.id, run.providerThreadId, run.rootNodeId, SERVER).flatMap(({ ordinal, payload_json }) => {
      const c = JSON.parse(String(payload_json));
      if (c.toolSource?.key !== "mcp:" + SERVER || !Array.isArray(c.output) ||
          ![SERVER + ".task_update", "mcp__" + SERVER + "__task_update"].includes(c.toolName)) return [];
      const updates = [];
      for (const part of c.output) {
        if (part.type !== "text") continue;
        try {
          const result = JSON.parse(part.text);
          if (result?.receipt) updates.push({ ordinal, state: c.input?.state,
            id: result.id, receipt: result.receipt, revision: result.revision });
        } catch { /* A tool error is not a receipt. */ }
      }
      return updates;
    });
  }

  function verify({ runId, receipt, state, review, event }) {
    const run = runById(runId);
    if (!run || ["cancelled","failed","rolled_back","interrupted"].includes(run.status)) return { discard: true };
    const waiting = run.status !== "completed";
    if (waiting && !["running", "waiting"].includes(run.status)) return { discard: true };
    const calls = taskUpdates(run);
    const call = calls.find(c => c.receipt === receipt);
    if (!call) return waiting ? null : { discard: true };
    // Pending receipts can outlive the provider and the previous tool schema.
    if (state !== "deliver" && !review) return {};
    if (waiting) return null;
    return verifyDelivery(run, calls, call, event?.id);
  }

  // A processed delivery no longer has a pending file. Only retry when the
  // original root receipt identifies this exact, still-unchanged revision.
  function retryDelivery(task) {
    if (!task.manualLink || task.threadId !== thread || !task.runId || task.state === "done") return;
    const run = runById(task.runId);
    if (run?.status !== "completed") return;
    const calls = taskUpdates(run);
    const call = calls.find(c => c.id === task.id && c.revision === task.updatedAt);
    if (call) return verifyDelivery(run, calls, call, task.id, true).reply;
  }

  function verifyDelivery(run, calls, call, taskId, retry = false) {
    const runId = run.id;
    // A tool call occurs before the final answer. Never attach a progress
    // message, an async child result or a later turn to that delivery.
    const deliveries = calls.filter(c => ["deliver", "review"].includes(c.state));
    if (deliveries.length !== 1 || deliveries[0] !== call) return { manual: true };
    const replies = db.prepare(
      "SELECT t.ordinal,t.payload_json FROM orchestration_v2_projection_turn_items t JOIN orchestration_v2_projection_nodes n ON n.node_id=t.node_id AND n.thread_id=t.thread_id AND n.run_id=t.run_id " +
      "WHERE t.thread_id=? AND t.run_id=? AND t.provider_thread_id=? AND n.parent_node_id=? AND t.ordinal>? AND t.parent_item_id IS NULL AND t.status='completed' AND t.type='assistant_message' ORDER BY t.ordinal"
    ).all(thread, runId, run.providerThreadId, run.rootNodeId, call.ordinal)
      .map(v => ({ ...JSON.parse(String(v.payload_json)), ordinal: v.ordinal }))
      .filter(m => !m.streaming && m.delivery !== "async" &&
        (m.phase === "final_answer" || (!m.phase && run.modelSelection?.instanceId === run.providerInstanceId)));
    const last = replies.at(-1);
    if (!last?.messageId || (retry && replies.length < 2)) return { manual: true };
    // A goal can continue within one run after its first final answer. Only
    // resolve that case when every receipt targets this card and the provider
    // explicitly identifies the answers. Never fall back to an older version.
    if (replies.length > 1) {
      if (!call.id || call.id !== taskId || calls.some(c => c.id !== call.id) ||
          replies.some(m => m.phase !== "final_answer") || last.ordinal === replies.at(-2).ordinal)
        return { manual: true };
      // Steering can introduce a different request without starting a new run.
      const intervening = db.prepare(
        "SELECT 1 FROM orchestration_v2_projection_turn_items WHERE thread_id=? AND run_id=? AND type='user_message' " +
        "AND ordinal>? AND ordinal<? AND json_extract(payload_json,'$.createdBy')='user' LIMIT 1"
      ).get(thread, runId, replies[0].ordinal, last.ordinal);
      if (intervening) return { manual: true };
    }
    const msg = row("SELECT payload_json FROM orchestration_v2_projection_messages WHERE thread_id=? AND run_id=? AND message_id=? AND role='assistant' AND streaming=0", thread, runId, last.messageId);
    if (!msg?.text?.trim() || msg.workflowScript || msg.notification || msg.idleCompaction || msg.delegatedCompletion ||
        msg.id !== last.messageId || msg.nodeId !== last.nodeId || !Number.isFinite(Date.parse(msg.createdAt))) return { manual: true };
    return { reply: { id: msg.id, rev: revision(msg.text), at: Date.parse(msg.createdAt), acceptedAt: null } };
  }
  return { root, data, thread, context, current, authorize, verify, retryDelivery, assignments, historyRuns, close: () => db.close() };
}

module.exports = { SERVER, createSession, safeId, reject, key };
