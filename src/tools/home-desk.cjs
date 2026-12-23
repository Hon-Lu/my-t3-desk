"use strict";

const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { openHome, safeError, sourceKey } = require("./home.cjs");
const { key, reject } = require("./session.cjs");
const { hash } = require("./home-scope.cjs");
const { validateBatch } = require("./home-readers.cjs");
const flow = require("./home-flow.cjs");
const nativeEngines = ["watch", "schedule", "archive", "interrupt"];
const controls = ["interrupt", "archive"];
const terminal = ["deleted", "disabled", "finished"];
const native = () => require("./home-native.cjs");
const currentOwner = o => ({ environment: o.environment, project: o.project, agent: o.agent,
  root: o.root, includedFolders: o.includedFolders, excludedFolders: o.excludedFolders });
const publicRule = r => ({ id: r.id, revision: r.revision, digest: r.digest, config: r.config });
const initial = (r, extra) => ({ ...r, request: null, attempt: null, error: null, ...extra });

// Do not re-arm v1 schedules on upgrade. Unconfirmed submissions keep their
// message ID and remain observable. A staged batch is never sent by a window.
function migrate(desk) {
  const { store } = desk;
  if (!store.rules().some(r => !r.config.engine) && !store.pendingFor(null).some(j => !j.config.engine && !j.submitted)) return;
  store.transaction(() => {
    for (const r of store.rules()) if (!r.config.engine) {
      const c = r.config;
      const adapter = c.trigger === "gitlab_reviewer";
      const engine = c.trigger === "now" ? "thread" : adapter || c.skill ? "workflow" : "schedule";
      const config = { ...c, engine, delivery: "agent", ...(adapter && { adapter: "gitlab",
        trigger: "interval", untrusted: true, access: "Read assigned merge requests and diffs. Local results only." }) };
      store.saveRule({ ...r, migration: true, config, digest: hash(JSON.stringify(config)), state: "paused",
        lockUntil: 0, token: null, next: null, testing: false, initializing: false, request: null },
        "v1 paused · preview and approve before publishing");
    }
    for (const j of store.pendingFor(null)) if (!j.config.engine && !j.submitted) {
      store.saveJob({ ...j, state: "cancelled", revoked: true, migrated: true,
        error: "Not sent. Review the migrated rule, then explicitly retry this event." }, "v1 not submitted");
    }
  });
}

function refreshServer(desk) {
  const { scope, store } = desk;
  const visible = store.visible();
  const patches = [], changes = [];
  for (const rule of store.rules()) {
    if (!rule.receipt || rule.attempt || !visible(rule)) continue;
    if (["schedule", "watch"].includes(rule.config.engine)) {
      try {
        const { patch, jobs } = native().observeNative(scope.home, scope, rule);
        if (jobs.length || Object.keys(patch).some(k => rule[k] !== patch[k])) patches.push({ rule, patch, jobs });
      } catch (e) {
        const error = safeError(e);
        if (rule.error !== error) patches.push({ rule, patch: { error }, jobs: [] });
      }
    }
  }
  for (const job of store.serverJobs()) {
    if (!visible(job)) continue;
    let patch;
    if (job.workflowRun) {
      const row = flow.nativeRun(scope, job);
      if (!row) continue;
      if (job.revoked && !job.submitted && ["running", "waiting", "paused"].includes(row.status))
        patch = { state: "stopping", needs: null, question: null };
      else if (row.status === "paused") patch = { state: "failed", resumable: true, error: "Workflow paused. Review and retry in T3." };
      else if (["cancelled", "skipped", "stopped"].includes(row.status)) patch = { state: "cancelled", needs: null, question: null };
      else {
        const result = flow.progress(scope, job, row);
        if (result && (result.state === "running" || result.state === "inaccessible" || row.status === "completed"))
          patch = result;
      }
    } else if (job.messageId && job.threadId) patch = scope.observe(job);
    if (patch && Object.keys(patch).some(k => !isDeepStrictEqual(job[k], patch[k]))) changes.push({ job, patch });
  }
  if (patches.length || changes.length) store.transaction(() => {
    for (const { rule, patch, jobs } of patches) {
      const current = store.rule(rule.id);
      if (!isDeepStrictEqual(current, rule)) continue;
      for (const source of jobs) {
        const job = store.queue(rule, null, "native:" + source.messageId, source.at, true);
        if (job) {
          const origin = { ...job, ...source };
          store.saveJob({ ...origin, ...scope.observe(origin) }, "T3 · " + source.run);
        }
      }
      store.saveRule({ ...current, ...patch }, patch.error && patch.error !== current.error ? patch.error : null);
    }
    for (const { job, patch } of changes) if (isDeepStrictEqual(store.job(job.id), job))
      store.saveJob({ ...job, ...patch }, job.state === patch.state ? null : patch.state);
  });
}

function openDesk(home, owner, options = {}) {
  const desk = openHome(home, owner, options);
  const { store, scope } = desk;
  try { migrate(desk); } catch (e) { desk.close(); throw e; }
  const requireRule = a => {
    const r = store.rule(a.id);
    if (!r || r.state === "deleted" || r.revision !== a.revision || (a.digest && a.digest !== r.digest))
      reject("Open the latest proposal first.");
    return r;
  };
  const assertAccess = r => {
    if (!store.visible()(r)) reject("Relink the original project first.");
    if (r.digest !== hash(JSON.stringify(r.config))) reject("Review a new revision.");
  };
  function releaseParent(r) {
    if (!r.base) return;
    const p = store.rule(r.base.id);
    if (p?.cutover?.draft === r.id) store.saveRule({ ...p, cutover: null });
  }
  function replacing(r) {
    if (!r.base) return;
    const p = requireRule(r.base);
    assertAccess(p);
    if (p.attempt || p.config.engine !== "workflow" || p.lockUntil > Date.now() ||
        (p.cutover?.until > Date.now() && p.cutover.draft !== r.id) ||
        store.serverJobs(p.id).some(j => !j.submitted && !j.revoked))
      reject("Wait for this source read and pending approvals to finish before switching versions.");
    if (r.base.sameSource && r.identity && p.identity && r.identity.id !== p.identity.id)
      reject("The source identity changed. Review a new proposal.");
    return p;
  }
  function revoke(r, state) {
    releaseParent(r);
    const jobs = store.serverJobs(r.id);
    for (const j of jobs) if (!j.submitted && !j.messageId)
      store.saveJob({ ...j, state: j.workflowRun ? "stopping" : "cancelled", revoked: true,
        needs: null, question: null }, "Withdrawn before delivery");
    if (r.config.engine === "workflow" && state !== "paused" && (r.receipt || r.attempt?.sent))
      flow.retireVersions(home, owner, store, r);
    if (!r.base && state === "deleted" && store.candidate(r.id)) reject("Dismiss the pending draft first.");
    if (r.base && state === "disabled") state = "deleted";
    return store.saveRule(initial(r, { state, lockUntil: 0, token: null, cutover: null, initializing: false }), state);
  }
  function maintenance() {
    const cancel = [], done = [];
    for (const j of store.withdrawn()) {
      const row = flow.nativeRun(scope, j);
      if (!row) continue;
      if (["waiting", "paused", "running"].includes(row.status)) cancel.push(j.workflowRun);
      else if (["cancelled", "completed", "stopped", "skipped"].includes(row.status)) done.push(j);
    }
    if (done.length) store.transaction(() => {
      for (const j of done) {
        const item = store.job(j.id);
        if (item.revoked && !item.submitted && !item.closed)
          store.saveJob({ ...item, state: "cancelled", closed: true, question: null, needs: null, error: null });
      }
    });
    const files = store.retired().filter(file => !scope.db.prepare("SELECT 1 FROM workflow_runs WHERE workflow IN (?,?) " +
      "AND version=? AND status IN ('waiting','running','paused','queued') LIMIT 1")
      .get(file.workflow, file.workflow + "-work", file.version));
    if (cancel.length || files.length) return { cancel, files };
  }
  // Reconcile only work with an existing T3 identity. This entry point can
  // never scan a source, fire a timer, or resend a prompt after reconnect.
  async function observe(stopId) {
    refreshServer(desk);
    for (const job of store.pending()) {
      if (job.state === "queued" || (job.state === "starting" && !job.submitted)) continue;
      if (job.state === "stopping" && stopId !== job.id && !scope.observe(job)?.state) continue;
      const command = await desk.processJob(job);
      if (command?.stop) return command;
    }
  }
  async function test(r, args) {
    const { config: c } = r;
    let identity, error, summary, count;
    try {
      if (args.preflightError) reject(args.preflightError);
      if (!nativeEngines.includes(c.engine)) desk.verify(c);
      if (c.engine === "workflow" && !desk.inspect({ view: "capabilities" }).workflowsEnabled)
        reject("Enable Workflows in T3 Settings → Labs before testing this proposal.");
      if (["workflow", "schedule"].includes(c.engine) && c.delivery !== "report")
        await backgroundProof(r, args.stamp);
      summary = controls.includes(c.engine) ? "Checked linked thread, active run and permissions" :
        c.engine === "watch" ? "Checked the original T3 thread and linked PR" :
        c.delivery === "report" ? "Local report · no model" :
        "T3 project, permissions, provider and model" + (c.skill ? " · " + c.skill : "");
      if (c.reader) {
        const batch = c.sample && validateBatch(JSON.parse(c.sample));
        count = batch ? batch.events.length : null;
        summary += batch ? " · synthetic output: " + batch.events.length + " unique event(s)" : " · no sample provided";
        summary += " · source not executed";
      } else if (c.adapter) {
        const batch = await desk.adapter(c).read(r, store.cursor(r.base?.sameSource ? r.base.id : r.id), true);
        identity = batch.identity;
        count = batch.events.length;
        summary += " · identity and complete reviewer list · " + batch.events.length + " matches" +
          (batch.events.length ? " · first diff checked" : "");
      }
      summary += " · no dispatch or cursor update";
    } catch (e) { error = safeError(e); }
    return store.transaction(() => {
      const latest = requireRule(r);
      assertAccess(latest);
      if (latest.state !== r.state || latest.attempt) reject("Proposal changed during preview.");
      store.saveRule({ ...latest, test: error || summary, checked: error ? null : { count }, request: null,
        ...(identity && { identity }) },
        "Preview · " + (error || summary));
    });
  }
  function command(r, action) {
    if (r.config.engine === "workflow") return { action, ...publicRule(r), definition: flow.definition(owner, r) };
    return native().prepareNative(home, owner, scope, r, action);
  }
  function stage(r, args) {
    const { action } = args;
    assertAccess(r);
    if (r.attempt && r.attempt.until > Date.now()) reject("A previous T3 command is being checked.");
    if (r.attempt?.sent && !["pause", "disable"].includes(action))
      reject("Previous command unconfirmed. Inspect T3 and withdraw before retrying.");
    if (["enable", "catchUp"].includes(action)) {
      if (!["paused", "draft"].includes(r.state) || (action === "catchUp" && !r.gap))
        reject("This proposal cannot be enabled.");
      if (r.config.reader && !r.trusted) reject("Read and trust this exact revision before publication.");
      replacing(r);
    }
    if (action === "run" && r.state !== "enabled") reject("Enable the rule before checking it.");
    if (action === "delete" && r.state !== "disabled") reject("Withdraw before deleting.");
    if (action === "delete" && store.serverJobs(r.id).some(j => j.submitted))
      reject("Let the active T3 run finish or cancel it before deleting this definition.");
    if (action === "pause" && r.state !== "enabled") reject("This rule is already off.");
    if (action !== "delete" && terminal.includes(r.state)) reject("This rule has ended.");
    if (!["enable", "catchUp", "run", "pause", "disable", "delete", "test"].includes(action)) reject("Invalid rule action.");
    if (!r.receipt && ["disable", "delete"].includes(action)) {
      revoke(r, action === "disable" ? "disabled" : "deleted");
      return;
    }
    const payload = command(r, action);
    if (action === "test") return payload;
    const nonce = randomUUID();
    const attempt = { nonce, action, until: Date.now() + 120000, hash: hash(JSON.stringify(payload)) };
    store.saveRule({ ...r, attempt }, "Requested " + action);
    return { ...payload, nonce };
  }

  function seal(args) {
    const r = requireRule(args);
    const a = r.attempt;
    if (!a || a.nonce !== args.nonce || a.sent || a.until < Date.now()) reject("Approval expired or withdrawn.");
    assertAccess(r);
    const next = command(r, a.action);
    if (hash(JSON.stringify(next)) !== a.hash) reject("The original T3 target has changed.");
    const starts = ["enable", "run", "catchUp"].includes(a.action);
    if (starts && r.config.engine === "workflow") {
      desk.verify(r.config);
      const parent = replacing(r);
      if (parent) store.saveRule({ ...parent, cutover: { draft: r.id, until: a.until } });
    }
    store.saveRule({ ...r, attempt: { ...a, sent: true } }, "Sending " + a.action);
    return true;
  }
  async function finish(args) {
    let check;
    const rule = store.transaction(() => {
      const r = requireRule(args);
      const a = r.attempt;
      if (!a || a.nonce !== args.nonce) reject("Action withdrawn. Check the original T3 task.");
      const { action } = a;
      if (args.failure) {
        releaseParent(r);
        const uncertain = a.sent && !args.refused;
        const error = uncertain ? "T3 response unknown. Inspect the original run before retrying." : args.failure;
        return store.saveRule({ ...r, error, attempt: uncertain ? { ...a, until: 0 } : null }, error);
      }
      if (!a.sent) reject("Missing native authorization.");
      assertAccess(r);
      if (["disable", "pause", "delete"].includes(action)) {
        const receipt = action === "delete" ? null : args.receipt && r.config.engine !== "workflow" ?
          { ...r.receipt, ...args.receipt } : r.receipt;
        return revoke({ ...r, receipt }, action === "disable" ? "disabled" : action === "delete" ? "deleted" : "paused");
      }
      if (action === "run") return store.saveRule(initial(r), "Run requested");
      const engine = r.config.engine;
      const receipt = { ...args.receipt, engine, owner: currentOwner(owner), digest: r.digest,
        ...(engine === "workflow" && { ...flow.address(owner, r), owner: currentOwner(owner),
          file: flow.fingerprint(owner, r), node: process.execPath }),
        ...(a.proof && { proof: a.proof }) };
      const enabled = initial(r, { receipt, migration: false, state: controls.includes(engine) ? "finished" : "enabled" });
      if (r.base) {
        const p = replacing(r);
        if (p.cutover?.draft !== r.id || p.cutover.until <= Date.now())
          reject("The previous version changed during publication. Withdraw this draft before retrying.");
        enabled.namespace = store.switchSource(p, r, sourceKey);
        if (r.base.sameSource && p.identity) enabled.identity = p.identity;
        flow.retireVersions(home, owner, store, p);
        store.saveRule(initial(r, { state: "deleted" }), "Promoted to " + p.id);
        enabled.id = p.id;
        delete enabled.base;
        store.log(p.id, "Replaced v" + p.revision + " with v" + r.revision + " · " +
          (r.base.sameSource ? "continued progress" : "switched source"));
      }
      if (engine === "workflow" && r.config.adapter) {
        enabled.initializing = !store.cursor(enabled.id);
        check = true;
        if (r.gap) {
          enabled.reconcile = action === "catchUp";
          enabled.startFresh = !enabled.reconcile;
          enabled.gap = false;
        }
      }
      return store.saveRule(enabled, "T3 · " + enabled.state);
    });
    if (check) await start(rule, args.nonce);
  }
  async function start(r, id) {
    try { await flow.manual(home, options.cli || {}, r, id); }
    catch (e) {
      store.transaction(() => {
        const current = requireRule(r);
        const error = safeError(e);
        store.saveRule({ ...current, error }, error);
      });
    }
  }
  async function backgroundProof(rule, stamp) {
    const provider = require("./home-provider.cjs");
    const proof = provider.captureProvider(home, rule.config, stamp);
    if (rule.receipt?.proof && !isDeepStrictEqual(rule.receipt.proof, proof))
      reject("Provider settings changed. Withdraw and review a new proposal.");
    await provider.verifyProvider(home, rule.config, proof);
    return proof;
  }
  async function verifyTicket(args) {
    const r = requireRule(args);
    const { config: c, attempt } = r;
    let proof;
    if (["enable", "run", "catchUp"].includes(attempt?.action) &&
        ["workflow", "schedule"].includes(c.engine) && c.delivery !== "report") {
      proof = await backgroundProof(r, args.stamp);
    }
    return store.transaction(() => {
      seal(args);
      if (proof) {
        const latest = requireRule(args);
        store.saveRule({ ...latest, attempt: { ...latest.attempt, proof } });
      }
      return true;
    });
  }
  async function jobAction(args) {
    const j = store.job(args.id);
    const action = args.action;
    if (!j?.serverJob && !j?.migrated) return;
    const r = store.rule(j.ruleId);
    assertAccess(r);
    if (!store.visible()(j)) reject("Restore the original project.");
    const row = flow.nativeRun(scope, j);
    if (action === "approve" || action === "decline") {
      if (j.question !== args.question || !j.question || j.revision !== args.revision ||
          require("./home-store.cjs").batchId(j) !== args.batchId ||
          j.workflowRun !== args.workflowRun || row?.status !== "waiting" ||
          (action === "approve" && (j.revoked || r.state !== "enabled" || j.revision !== r.revision)))
        reject("The Workflow question changed. Review it in T3.");
      return { rpc: "answerWorkflowQuestion", input: { runId: j.workflowRun, name: "confirm", choice: action } };
    }
    if (action === "stop" && row && ["running", "waiting", "paused"].includes(row.status)) {
      store.transaction(() => store.saveJob({ ...j, revoked: true, state: "stopping" }, "Requested stop"));
      return { rpc: "cancelWorkflowRun", input: { runId: j.workflowRun } };
    }
    if (action === "retry" && r.state === "enabled" && !j.retryId && r.revision === j.revision) {
      if (row?.status === "paused" && j.resumable && !j.submitted)
        return { rpc: "resumeWorkflowRun", input: { runId: j.workflowRun } };
      if (r.config.engine !== "workflow" || !["failed", "cancelled", "interrupted"].includes(j.state) ||
          (row && !["completed", "cancelled", "stopped"].includes(row.status))) reject("Check the source thread before retrying.");
      const id = store.transaction(() => {
        const latest = store.job(j.id);
        if (latest.retryId || requireRule(r).state !== "enabled") reject("Already retried or paused.");
        const retry = store.queue(r, j.event, "retry:" + j.id, Date.now(), true);
        if (!retry) reject("Already retried.");
        store.saveJob({ ...retry, payload: j.payload, version: j.version + 1 }, "Explicit retry");
        store.saveJob({ ...latest, retryId: retry.id }, "Retry queued");
        return retry.id;
      });
      await start(r, id);
      return { done: true };
    }
    if (!row && j.run && j.threadId && action === "stop" && scope.observe(j)?.state === "running") {
      const plan = native().planNative(scope, owner, { trigger: "interrupt", title: "Stop", project: j.config.project, threadId: j.threadId });
      if (!("run" in plan) || plan.run !== j.run) reject("The current run changed. Check the original thread.");
      return { rpc: "interruptTurn", input: { threadId: j.threadId, runId: j.run, commandId: "home-stop-" + j.id } };
    }
    reject("The source has changed. Review this operation in T3.");
  }
  async function request(args, user = false) {
    const { action, id } = args;
    if (!user) {
      const r = store.rule(id);
      if (r && !store.visible()(r) || !r && !store.visible()(store.job(id))) reject("Restore this project first.");
      if (r && ["pause", "disable", "delete"].includes(action)) {
        return store.transaction(() => {
          const latest = requireRule(args);
          if (action !== "delete" && latest.config.engine === "workflow") {
            if (action === "pause" && latest.state !== "enabled" && !latest.attempt)
              reject("This rule is already off.");
            return revoke(latest, action === "pause" ? "paused" : "disabled");
          }
          return store.saveRule({ ...latest, request: action }, "Confirm " + action + " in Tasks");
        });
      }
      return desk.request(args);
    }
    if (action === "seal") return verifyTicket(args);
    if (action === "finish") return finish(args);
    if (action === "retired") {
      if (Array.isArray(args.files) && args.files.length) store.transaction(() => {
        for (const name of args.files) store.removed(name);
      });
      return;
    }
    if (action === "view" || action === "observe" || action === "refresh") {
      const command = await observe();
      const cleanup = maintenance();
      return { ...store.view(), ...(command && { command }), ...(cleanup && { cleanup }) };
    }
    if (action === "access") {
      const visible = store.visible();
      store.transaction(() => {
        for (const r of store.rules()) if (!visible(r) && (r.state === "enabled" || r.attempt)) revoke(r, "paused");
      });
      return;
    }
    if (action === "disconnect") {
      if (store.rules().some(r => r.config.engine === "watch" && (r.state === "enabled" || r.receipt?.watching)))
        reject("Pause the active T3 watch before disconnecting.");
      store.transaction(() => {
        for (const r of store.rules()) if (r.state === "enabled" || r.attempt) revoke(r, "paused");
      });
      return desk.request(args, true);
    }
    if (["stop", "retry", "approve", "decline"].includes(action)) {
      const remote = await jobAction(args);
      if (remote) return remote;
      const item = await desk.request(args, true);
      if (action === "stop") return observe(id);
      return desk.processJob(item);
    }
    if (["preflight", "connect", "report", "recover", "resolve", "authorize", "accepted", "refused", "uncertain"].includes(action))
      return desk.request(args, true);
    const rule = requireRule(args);
    if (args.digest !== rule.digest) reject("Review this version first.");
    assertAccess(rule);
    if (action === "trust") {
      if (!rule.config.reader || !["draft", "paused"].includes(rule.state)) reject("Review the proposed source first.");
      return store.transaction(() => store.saveRule({ ...requireRule(args), trusted: true }, "User trusted " + rule.config.readerHash));
    }
    if (action === "preview") return test(rule, args);
    if (action === "test" && !nativeEngines.includes(rule.config.engine)) return test(rule, args);
    if (rule.config.engine === "thread" || !rule.config.engine) {
      if (action === "delete" && rule.state === "disabled") return store.transaction(() => revoke(rule, "deleted"));
      if (action === "run") reject("Use a new proposal.");
      const current = await desk.request(args, true);
      if (action !== "enable") return;
      await desk.advance(current);
      const job = store.pendingFor(id).find(j => j.state === "queued" && j.revision === current.revision);
      if (job) return desk.processJob(job);
      return;
    }
    if (action === "run" && rule.config.engine === "workflow") {
      if (rule.state !== "enabled" || !rule.receipt) reject("Enable the Workflow first.");
      return start(rule, args.requestId);
    }
    return store.transaction(() => stage(requireRule(args), args));
  }
  return { ...desk, request, inspect(args) {
    if (["jobs", "rules", "history", "report"].includes(args.view)) refreshServer(desk);
    return desk.inspect(args);
  } };
}

module.exports = { openDesk, migrate, refreshServer };
