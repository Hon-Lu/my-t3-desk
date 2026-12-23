"use strict";

const path = require("node:path");
const { execFile } = require("node:child_process");
const { hash, preview } = require("./home-scope.cjs");
const { reject, key } = require("./session.cjs");
const { openHome, workMessage, safeError } = require("./home.cjs");
const { revision } = require("../agents/journal.cjs");

function address(owner, rule) {
  const { environment, agent, project, root } = owner;
  const id = rule.base?.id || rule.id;
  const name = "home-" + hash(JSON.stringify([environment, agent, project, id])).slice(0, 32);
  return { name, owner: { environment, agent, project, root }, id, version: rule.revision };
}

// The sole source installed into the server's watched folder. Inputs are
// JSON literals. No prompt, reader source or user-supplied import is spliced
// into the module. Revisions have their own file so older runs can finish.
function register(T3, Effect, Schema, Option, ref, invoke) {
  const { name, version, cadence } = ref;
  const call = (op, args) => Effect.tryPromise({
    try: () => invoke(ref, op, args), catch: e => e.message || "Home unavailable",
  });
  const step = (label, op, args) => T3.step(label, { returns: Schema.Json }, call(op, args));
  const work = T3.workflow(name + "-work", {
    version, payload: Schema.Struct({ id: Schema.String }), resumeAfter: [],
    onEnd: ({ id }, end) => call("end", { id, run: end.id, outcome: end.outcome }).pipe(Effect.asVoid),
  }, Effect.fn(function* ({ id }, run) {
    const job = { id, run: run.id };
    const info = yield* step("open", "open", job);
    if (!info.active) return yield* T3.skip("Job withdrawn");
    yield* T3.title(info.title);
    if (info.question) {
      const answer = yield* T3.ask("confirm", {
        title: info.question, choices: ["approve", "decline"], timeout: "7 days",
      });
      if (Option.isNone(answer) || answer.value.choice !== "approve")
        return yield* T3.stop("Not approved");
    }
    const launch = yield* step("check", "check", job);
    if (!launch.active) return yield* T3.stop("Authorization changed");
    if (!launch.agent) return yield* step("report", "report", job);
    const result = yield* T3.agent.try("deliver", launch.agent);
    return yield* step("receipt", "receipt", { ...job, failed: result.outcome === "failed" });
  }));

  const trigger = cadence.time ? T3.daily(cadence.time, cadence.weekdays ? { weekdays: cadence.weekdays } : {}) :
    T3.every(cadence.minutes + " minutes");
  T3.workflow(name, { version, payload: T3.Tick, triggers: [trigger], concurrency: 1, resumeAfter: [] },
    Effect.fn(function* ({ scheduledAt }) {
      const queued = yield* T3.step("checkpoint", { returns: Schema.Array(Schema.String) }, Effect.gen(function* () {
        const outbox = T3.store.entry(name + "/outbox", Schema.Array(Schema.String));
        const before = Option.getOrElse(yield* outbox.get, () => []);
        const batch = yield* call("scan", { scheduledAt, before });
        if (batch.length || before.length) yield* outbox.set(batch);
        return batch;
      }));
      if (!queued.length) return yield* T3.skip("No new work");
      yield* T3.step("dispatch", { returns: Schema.Void }, Effect.gen(function* () {
        for (const id of queued) {
          const started = yield* T3.start(work, { id }, { key: name + "/" + id });
          yield* call("bind", { id, run: started.runId });
        }
        yield* T3.store.entry(name + "/outbox", Schema.Array(Schema.String)).delete;
      }));
    }));
}

function definition(owner, rule, entry = __filename) {
  const ref = address(owner, rule);
  const { minutes, time, weekdays } = rule.config;
  const props = JSON.stringify({ ...ref, cadence: { minutes, time, weekdays } });
  return { name: ref.name + "-v" + ref.version + ".ts", source: [
    'import { createRequire } from "node:module";',
    "const home = createRequire(import.meta.url)(" + JSON.stringify(entry) + ");",
    register.toString(), "register(T3, Effect, Schema, Option, " + props + ", home.invoke);", "",
  ].join("\n").replace(/\r?\n/g, "\n") };
}

function fingerprint(owner, rule) {
  const file = definition(owner, rule);
  return { name: file.name, digest: hash(file.source), workflow: address(owner, rule).name, version: rule.revision };
}

// Older publications did not record definition hashes. Accept an orphan only
// when the entire module equals our own generated code for this exact Home.
// Never load source from a watched folder, or delete by filename prefix.
function retireVersions(home, owner, store, rule, through = rule.revision) {
  if (rule.config.engine !== "workflow") return;
  const fs = require("node:fs");
  const dir = path.join(home, "workflows");
  if (rule.receipt?.file && rule.revision <= through) store.retire(rule.receipt.file);
  if (!fs.existsSync(dir) || key(fs.realpathSync(dir)) !== key(dir)) return;
  const ref = address(owner, rule);
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(ref.name + "-v")) continue;
    const match = /^home-[a-f0-9]{32}-v([1-9][0-9]*)\.ts$/.exec(name);
    if (!match || Number(match[1]) > through || (rule.base && Number(match[1]) !== rule.revision)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 65536) continue;
      const source = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      const props = /^register\(T3, Effect, Schema, Option, (\{.*\}), home\.invoke\);$/m.exec(source);
      if (!props) continue;
      const original = { id: ref.id, revision: Number(match[1]), config: JSON.parse(props[1]).cadence };
      if (definition(owner, original).source === source) store.retire(fingerprint(owner, original));
    } catch { /* File changed or is unrelated. Leave it untouched. */ }
  }
}

function manual(home, command, rule, requestId) {
  const { exe, bin } = command;
  if (!exe || !bin) reject("This T3 installation does not expose the Workflow CLI.");
  const when = new Date().toISOString();
  return new Promise((resolve, fail) => {
    execFile(exe, [bin, "workflow", "start", rule.receipt.name, "--input", JSON.stringify({ scheduledAt: when }),
      "--key", "home-manual/" + requestId, "--json"], {
      cwd: home, windowsHide: true, timeout: 45000,
      env: { ...process.env, T3CODE_HOME: home, ELECTRON_RUN_AS_NODE: "1" },
    }, error => error ? fail(Object.assign(Error("Check T3 Workflow runs. Start was not confirmed. Do not resend blindly."), { public: true })) : resolve(true));
  });
}

function nativeRun(scope, job) {
  if (!job.workflowRun) return;
  const row = scope.db.prepare("SELECT w.status,s.thread_id,s.turn_id,s.environment_id,s.status AS step_status FROM workflow_runs w " +
    "LEFT JOIN workflow_steps s ON s.run_id=w.run_id AND s.name='deliver' AND s.kind='agent' " +
    "WHERE w.run_id=? AND w.workflow=? AND w.version=? AND w.idempotency_key=?")
    .get(job.workflowRun, job.flow + "-work", job.revision, job.flow + "/" + job.id);
  if (!row || row.environment_id) return;
  return row;
}

function progress(scope, job, row) {
  if (!row?.turn_id || !row.thread_id) return;
  const run = scope.db.prepare("SELECT payload_json FROM orchestration_v2_projection_runs WHERE run_id=? AND thread_id=?")
    .get(row.turn_id, row.thread_id);
  const messageId = run && JSON.parse(run.payload_json).userMessageId;
  if (!messageId) return;
  const source = { threadId: row.thread_id, messageId, run: row.turn_id };
  return { ...source, ...scope.observe({ ...job, ...source }) };
}

function report(desk, job) {
  const { store } = desk;
  const text = job.payload;
  const result = { id: job.id, summary: preview(text), rev: revision(text), truncated: text.replace(/\s+/g, " ").trim().length > 300, at: Date.now() };
  store.saveJob({ ...job, state: "completed", reply: result, error: null, resumable: false, needs: null, question: null }, "Local report");
  return { delivered: true };
}

function active(desk, ref) {
  const rule = desk.store.rule(ref.id);
  if (!rule || rule.revision !== ref.version || rule.state !== "enabled" || rule.cutover?.until > Date.now() ||
      ["pause", "disable", "delete"].includes(rule.attempt?.action) ||
      rule.config.engine !== "workflow" || rule.receipt?.name !== ref.name ||
      rule.receipt.digest !== rule.digest || rule.digest !== hash(JSON.stringify(rule.config)) ||
      (rule.config.reader && !rule.trusted)) return;
  return rule;
}

async function execute(desk, ref, op, args, preflight) {
  const { store, scope } = desk;
  const rule = active(desk, ref);
  const pending = () => store.serverJobs(ref.id).filter(j => !j.workflowRun && j.revision === ref.version &&
    j.state === "queued" && !j.revoked).map(j => j.id);
  if (op === "scan") {
    if (!rule) return [];
    const ids = pending();
    // A durable outbox is a recovery hint only. Every id must still be
    // queued and authorized in the same revision of the Home journal.
    if (ids.length && Array.isArray(args.before)) {
      const queued = new Set(ids);
      return [...new Set([...args.before.filter(id => queued.has(id)), ...ids])];
    }
    // Drain a committed batch even after a crash between the source cursor
    // transaction and T3.store.set. Never fetch a new page ahead of it.
    if (!ids.length) await desk.advance(rule, args.scheduledAt);
    return active(desk, ref) ? pending() : [];
  }
  function linked() {
    const job = store.job(args.id);
    if (!job?.serverJob || job.ruleId !== ref.id || job.revision !== ref.version ||
        (job.workflowRun && job.workflowRun !== args.run)) reject("Unrelated workflow job.");
    return job;
  }
  const job = linked();
  if (op === "bind" || op === "open") return store.commit(() => {
    const item = linked();
    if (!active(desk, ref) || item.revoked || !["queued", "starting", "running"].includes(item.state)) return { active: false };
    const question = rule.config.ask || null;
    const claim = { ...item, workflowRun: args.run, flow: ref.name };
    // A caller must not be able to start a job by guessing a UUID.
    if (!nativeRun(scope, claim)) reject("Check the original T3 Workflow run and key.");
    if (op === "open") Object.assign(claim, { state: "starting", needs: question, question });
    store.saveJob(claim, item.workflowRun ? null : "T3 · " + args.run);
    return { active: true, title: rule.config.title, question };
  });
  if (op === "end") {
    if (["stopped", "cancelled", "skipped"].includes(args.outcome)) await store.commit(() => {
      const current = linked();
      if (["starting", "queued", "running", "stopping"].includes(current.state))
        store.saveJob({ ...current, state: "cancelled", needs: null, question: null }, args.outcome);
    });
    return null;
  }
  if (op === "receipt") {
    if (job.state === "completed") return { delivered: true };
    const row = nativeRun(scope, job);
    const result = progress(scope, job, row);
    if (!args.failed && !result?.state) reject("T3 did not identify a source turn. Check Workflow history.");
    const success = !args.failed && row?.step_status === "completed" && result?.state === "completed" && result.reply;
    const settled = success ? { ...result, error: null, resumable: false } : { ...result, reply: null, state: result?.state === "inaccessible" ? "inaccessible" : "failed",
      error: result?.error || "No verified final reply. Check the source thread before retrying." };
    await store.commit(() => store.saveJob({ ...linked(), ...settled, needs: null, question: null }, settled.state));
    return { delivered: !!success };
  }
  if (!rule || job.revoked || job.state === "cancelled") return { active: false };
  const { config } = rule;
  if (op === "report" && config.delivery === "report") {
    if (job.state === "completed") return { delivered: true };
    return store.commit(() => {
      const current = linked();
      if (current.state === "completed") return { delivered: true };
      if (!active(desk, ref) || current.revoked || current.state === "cancelled") return { delivered: false };
      desk.verify(config);
      return report(desk, current);
    });
  }
  if (op !== "check") reject("Unknown Workflow step.");
  try {
    const info = {};
    desk.verify(config);
    const source = config.adapter && desk.adapter(config);
    const data = source ? await source.context(job.event, info) : job.payload;
    if (source && config.ask && (!job.event.sha || job.event.sha !== info.sha))
      reject("The approved revision changed. Check a fresh assignment.");
    if (config.delivery !== "report" && !await preflight(scope.home, config, rule.receipt.proof))
      reject("Could not verify this provider.");
    if (source) await source.verify(job.event, info.sha, info.revision);
    return store.transaction(() => {
      const current = linked();
      if (!active(desk, ref) || current.revoked || current.state === "cancelled") return { active: false };
      if (source && !source.current(store.cursor(rule.id), current.event)) reject("Assignment ended.");
      const skill = desk.verify(config);
      const next = { ...current, state: "running", question: null, needs: null, error: null, sha: info.sha };
      if (config.delivery === "report") {
        store.saveJob(next, "Report ready");
        return { active: true };
      }
      const brief = workMessage(current, skill, data);
      if (current.messageHash && current.messageHash !== hash(brief)) reject("Assignment changed after preparation.");
      store.saveJob({ ...next, messageHash: hash(brief), submitted: true }, "Authorized T3 agent");
      return { active: true, agent: { project: config.project, model: { instanceId: config.instance, model: config.model },
        title: config.title, runtimeMode: "approval-required", interactionMode: "default", brief } };
    }, () => config.delivery !== "report");
  } catch (error) {
    await store.commit(() => {
      const current = linked();
      if (!current.revoked) store.saveJob({ ...current, state: error.cancelled ? "cancelled" : "failed",
        error: safeError(error), question: null, needs: null, resumable: !error.cancelled }, "Preflight stopped");
    });
    if (error.cancelled) return { active: false };
    throw error;
  }
}

async function invoke(ref, op, args) {
  const home = path.resolve(__dirname, "../../..");
  const owner = { ...ref.owner };
  const desk = openHome(home, owner);
  try {
    const stored = desk.store.rule(ref.id)?.receipt?.owner;
    if (stored && stored.environment === owner.environment && stored.agent === owner.agent &&
        stored.project === owner.project && key(stored.root) === key(owner.root)) Object.assign(owner, stored);
    return await execute(desk, ref, op, args, (...params) => require("./home-provider.cjs").verifyProvider(...params));
  } catch (e) { throw Error(safeError(e)); }
  finally { desk.close(); }
}

module.exports = { fingerprint, retireVersions, address, definition, manual, invoke, execute, nativeRun, progress };
