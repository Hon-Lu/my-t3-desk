"use strict";

function timeOf(value) {
  const raw = value?.epochMilliseconds ?? value;
  return (typeof raw === "number" ? raw : Date.parse(raw)) || 0;
}

// Display names (and provider thread ids shared with the parent) are not
// identities. Keep an unidentifiable assignment without guessing a person.
function memberId(agent, child) {
  const local = agent?.childThreadId || child?.id;
  if (local) return "thread:" + local;
  const remote = agent?.remoteChild;
  if (remote) return JSON.stringify(["remote", remote.environmentId, remote.threadId]);
  const ref = agent?.nativeTaskRef;
  if (ref?.strength === "strong" && ref.nativeId)
    return JSON.stringify(["native", agent.driver, agent.providerInstanceId, ref.nativeId]);
}

// A native worker can have a parent node without a child thread.
function familyRows(overview, request, shells = []) {
  const rows = [];
  let byId;
  function add(row, offset = 0) {
    const agent = row.subagent, child = row.childShell;
    const fork = child?.forkedFrom;
    const message = child?.latestVisibleMessage;
    const attention = child && request(child);
    const status = attention || (row.status === "idle" && agent?.parked ? "waiting" : row.status);
    const item = {
      key: row.key, depth: row.depth + offset, nodeId: agent?.id || row.key,
      member: memberId(agent, child), local: agent?.childThreadId || child?.id,
      started: timeOf(agent?.startedAt ?? child?.createdAt),
      updated: timeOf(agent?.result ? agent.completedAt ?? agent.updatedAt : child?.updatedAt ?? agent?.updatedAt),
      group: !!row.workflowGroup, shellOnly: !agent,
      runId: agent?.runId ?? (fork?.type === "run" ? fork.runId : null),
      title: row.workflowGroup?.workflow.workflowName || child?.title || agent?.title ||
        agent?.prompt?.trim().split("\n", 1)[0].slice(0, 100),
      provider: agent?.driver || child?.providerInstanceId || agent?.providerInstanceId,
      readOnly: agent?.origin === "provider_native" || child?.creationSource === "provider",
      childId: child?.id,
      status,
      text: agent?.result || (status === "failed" && child?.lastError) || agent?.progress ||
        (message?.role === "assistant" && message.text) || "",
    };
    rows.push(item);
    const group = row.workflowGroup;
    if (!group) return;
    byId ??= new Map(shells.map(shell => [shell.id, shell]));
    const members = group.phases.flatMap(p => p.members).concat(group.unphasedMembers);
    for (const member of members) {
      add({ key: "member:" + member.id, depth: item.depth + 1, subagent: member,
        childShell: byId.get(member.childThreadId), status: member.status });
      // T3 starts the descendants of a workflow member at depth one.
      for (const nested of overview.workflowMemberDescendants.get(member.childThreadId) || [])
        add(nested, item.depth + 1);
    }
  }
  for (const row of overview.rows) add(row);
  return rows;
}

// Thread Details chooses one node per child. Restore earlier assignments
// without letting the child's latest shell answer for an earlier run. The
// native selector still handles parentNodeId, workflow groups and rollbacks.
function timelineRows(native, input) {
  const { projection, shells } = input;
  let overview = native.overview(input);
  const projected = projection?.subagents || [];
  const seen = new Set(overview.rows.map(row => row.subagent?.id));
  const visible = new Set(overview.rows.map(row => memberId(row.subagent, row.childShell)));
  const previous = new Map();
  const subagents = projected.map(agent => {
    if (!agent.id || seen.has(agent.id) || !visible.has(memberId(agent)) || agent.workflow ||
        (!agent.childThreadId && !agent.remoteChild) ||
        (agent.childThreadId && input.isThreadHidden(agent.childThreadId))) return agent;
    previous.set(agent.id, agent);
    const { remoteChild, ...historical } = agent;
    return { ...historical, childThreadId: null };
  });
  if (previous.size) {
    overview = native.overview({ ...input, projection: { ...projection, subagents } });
    overview = { ...overview, rows: overview.rows.map(row => {
      const agent = previous.get(row.subagent?.id);
      return agent ? { ...row, subagent: agent, key: "node:" + agent.id } : row;
    }) };
  }
  return familyRows(overview, native.subagentRequest, shells);
}

// Resolve legacy links only through the same completed message and revision
// that the Tasks panel would show. Never infer ownership from time or titles.
function associations(task, rules, reply) {
  const runs = rules.taskRuns(task).slice();
  if (!reply || !task.versions?.length) return runs;
  const linked = new Set(runs.map(run => run.version));
  for (const [index, version] of task.versions.entries()) {
    if (linked.has(index + 1)) continue;
    const id = reply(task, version)?.runId;
    if (!id) continue;
    const found = runs.findIndex(run => run.id === id);
    if (found < 0) runs.push({ id, at: version.at, version: index + 1, recovered: true });
    else if (!runs[found].version) runs[found] = { ...runs[found], version: index + 1 };
  }
  return runs;
}

const attention = new Set(["approval", "user_input", "failed"]);
const live = new Set(["pending", "running", "waiting", "user_input", "approval"]);
const mainInFlight = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const mainStopped = new Set(["failed", "interrupted", "cancelled"]);
function signalsFor(matches) {
  // The same child can receive a second assignment. Status chatter, historical
  // hydration, reordering and expanding a report must not create new dots.
  const signals = [];
  for (const row of matches) {
    const id = row.nodeId || row.key;
    signals.push(id);
    if (!row.resolved && attention.has(row.status)) signals.push(row.status + ":" + id);
  }
  if (matches.length && matches.every(r => r.status === "completed" || r.resolved)) signals.push("completed");
  return signals.sort();
}

function snapshotRows(round, deadline) {
  const saved = new Map(round.nodes?.map(n => [n.id, n]));
  const rows = [];
  let skip = Infinity;
  for (const row of round.rows) {
    if (row.depth > skip) continue;
    skip = Infinity;
    const node = saved.get(row.nodeId);
    if (!node && row.started && row.started > deadline) { skip = row.depth; continue; }
    // A newer result (including the latest message of a reused child) is
    // never evidence of what that child had reported at delivery time.
    const later = row.updated > deadline;
    const status = node?.status || (later ? "unknown" : row.status);
    rows.push({ ...row, status, resolved: false, text: later || status !== row.status ? "" : row.text });
  }
  return rows;
}

function isTaskUpdate(item) {
  return item.type === "dynamic_tool" && item.status === "completed" &&
    (item.toolName === "my_t3_agents.task_update" || item.toolName === "mcp__my_t3_agents__task_update");
}

// Never infer a delivery from the most recent message in the chat.
function completedReply(projection, task, runId) {
  const { threadId } = task;
  const run = projection?.runs?.find(r => r.id === runId && r.threadId === threadId);
  // The native turn can finish before its delivery reaches the card.
  // Let the receipt settle into either a delivery or an explicit manual link.
  if (!run || projection.turnItems?.some(item => item.runId === runId && isTaskUpdate(item) &&
      ["deliver", "review"].includes(item.input?.state) && item.input.id === task.id)) return;
  return finalReply(projection, run);
}

function finalReply(projection, run) {
  if (run.status !== "completed" || !run.rootNodeId || !run.providerThreadId) return;
  const { threadId, id: runId } = run;
  const items = projection.turnItems?.filter(item =>
    item.type === "assistant_message" && item.threadId === threadId && item.runId === runId &&
    item.providerThreadId === run.providerThreadId && !item.parentItemId && item.status === "completed" &&
    !item.streaming && item.delivery !== "async" && item.messageId &&
    (item.phase === "final_answer" || (!item.phase && run.providerInstanceId &&
      run.modelSelection?.instanceId === run.providerInstanceId)));
  if (!items?.length) return;
  const answers = items.filter(item => projection.nodes?.some(n => n.id === item.nodeId &&
    n.threadId === threadId && n.runId === runId && n.parentNodeId === run.rootNodeId));
  if (answers.length !== 1) return;
  const [answer] = answers;
  return projection.messages?.find(m => m.id === answer.messageId && m.role === "assistant" &&
    m.threadId === threadId && m.runId === runId && m.nodeId === answer.nodeId &&
    !m.streaming && !m.notification && !m.delegatedCompletion && !m.workflowScript &&
    !m.idleCompaction && m.text?.trim() && timeOf(m.createdAt));
}

// Index only the requested, already-associated main turns. Excerpts are a
// presentation detail, never evidence for linking a reply or accepting work.
function roundDetails(projection, threadId, rounds) {
  const missing = new Map(rounds.filter(r => r.id).map(r => [r.id, r]));
  const turns = new Map();
  if (!missing.size || !projection) return turns;
  for (const run of projection.runs || []) {
    if (!missing.delete(run.id)) continue;
    if (run.threadId === threadId && !run.delegatedTaskId && run.status !== "rolled_back")
      turns.set(run.id, { run, nodes: [], messages: [], turnItems: [] });
  }
  // A paged timeline contains local items and messages but no historical
  // runs or node tree. Use them for the prompt and timing only. Never infer
  // assignment, task state or an acceptance target from a visible item.
  const paged = new Map();
  for (const [id, round] of missing) {
    if (round.version) paged.set(id, { history: round.history, starts: [], ends: [] });
  }
  if (paged.size) for (const { item, visibility, sourceThreadId } of projection.visibleTurnItems || []) {
    const part = paged.get(item.runId);
    if (!part || visibility !== "local" || sourceThreadId !== threadId || item.threadId !== threadId ||
        item.parentItemId || item.status !== "completed" || item.streaming) continue;
    if (item.type === "user_message" && item.inputIntent === "turn_start" && item.createdBy === "user" &&
        item.creationSource === "web" && !item.textOmitted &&
        (!part.history?.userMessageId || item.messageId === part.history.userMessageId)) part.starts.push(item);
    if (item.type === "assistant_message" && item.phase === "final_answer" && item.delivery !== "async")
      part.ends.push(item);
  }
  for (const key of ["nodes", "messages", "turnItems"]) {
    for (const row of projection[key] || []) {
      if (key === "turnItems" && row.type !== "assistant_message" && row.type !== "todo_list") continue;
      if (row.threadId !== threadId) continue;
      turns.get(row.runId)?.[key].push(row);
      if (key === "messages" && row.role === "user" && row.createdBy === "user" &&
          row.creationSource === "web" && !row.textOmitted) {
        const part = paged.get(row.runId);
        if (part?.history?.userMessageId && row.id === part.history.userMessageId) part.request = row.text;
      }
    }
  }
  for (const [id, turn] of turns) {
    const { run, nodes, messages, turnItems } = turn;
    const user = messages.find(m => m.id === run.userMessageId && m.role === "user" && m.createdBy === "user" &&
      m.creationSource === "web" && !m.textOmitted);
    const plan = run.providerThreadId && run.rootNodeId && turnItems.findLast(item =>
      item.type === "todo_list" && !item.parentItemId && item.providerThreadId === run.providerThreadId &&
      nodes.some(n => n.id === item.nodeId && n.parentNodeId === run.rootNodeId));
    const steps = Array.isArray(plan?.steps) ? plan.steps : [];
    // Completed plans often bookend the work with setup and deployment.
    // Prefer an interior step, without language-specific verb lists.
    const completed = steps.filter(s => s.status === "completed" && s.text?.trim());
    const step = steps.find(s => s.status === "running" && s.text?.trim()) ??
      (completed.length > 2 ? completed[1] : completed.at(-1));
    const reply = finalReply(turn, run);
    turns.set(id, { request: user?.text, step: step?.text, reply: reply?.textOmitted ? undefined : reply,
      start: timeOf(run.startedAt), end: timeOf(run.completedAt) });
  }
  for (const [id, { history, starts, ends, request }] of paged) {
    const prompt = starts.length === 1 ? starts[0] : undefined;
    const final = ends.length === 1 ? ends[0] : undefined;
    if (!history && !prompt) continue;
    const start = history?.start ?? timeOf(prompt?.startedAt);
    const end = history?.end ?? (prompt?.providerThreadId && final?.providerThreadId === prompt.providerThreadId
      ? timeOf(final.completedAt) : 0);
    turns.set(id, { request: request ?? prompt?.text, start, end: start && end > start ? end : 0,
      status: history?.status, messageSpan: !history && !!end });
  }
  return turns;
}

function taskFamily(task, runs, rows, projection, shared, hidden) {
  if (!runs.length && !(task.versions?.length > 1)) return { rows, scope: "chat" };
  const source = new Map(projection?.runs?.map(r => [r.id, r]));
  const rounds = [], groups = new Map(), extra = [];
  const unknown = { scope: "chat", rows: [] };
  let main, unlinked;
  for (const run of runs) {
    const turn = source.get(run.id);
    if (turn?.status === "rolled_back") continue;
    const round = { ...run, rows: [], at: timeOf(turn?.startedAt) || run.at, title: turn?.title,
      status: turn?.status, unavailable: !!projection?.runs && !turn };
    groups.set(run.id, round);
    if (shared.has(JSON.stringify([task.threadId, run.id]))) {
      extra.push({ scope: "run", shared: true, rows: round.rows });
      continue;
    }
    rounds.push(round);
    // An active card can outlive a turn. Only its own unlinked, unambiguous
    // run can supply the main agent's status, never the chat's latest run.
    if (task.state === "active" && run.id === task.runId && !run.version && !run.recovered &&
        turn && (!turn.threadId || turn.threadId === task.threadId)) {
      if ((mainInFlight.has(turn.status) && !turn.completedAt) || mainStopped.has(turn.status))
        main = { id: run.id, status: turn.status, startedAt: timeOf(turn.startedAt) };
      else if (turn.status === "completed" && !run.legacy && !task.manualLink) unlinked = round;
    }
  }
  // Grandchildren from the shell tree do not carry their assignment id.
  // Reconcile only an exact child + parent pair. A reused parent must not
  // inherit a grandchild recorded under its previous assignment.
  const known = new Map(), ancestry = [];
  for (const group of groups.values()) {
    for (const node of group.nodes || []) {
      if (!node.child) continue;
      const list = known.get(node.child) || [];
      list.push({ node, group });
      known.set(node.child, list);
    }
  }
  let target, skip = Infinity;
  for (const row of rows) {
    if (row.depth > skip) continue;
    skip = Infinity;
    if (!row.depth) target = row.runId && runs.length ? groups.get(row.runId) : unknown;
    if (!target) continue;
    let item = row;
    const records = row.shellOnly && known.get(row.local);
    if (records) {
      const match = records.findLast(r => r.group === target &&
        (!row.depth || r.node.parent === ancestry[row.depth - 1]));
      if (match) item = { ...row, nodeId: match.node.id };
      else if (row.depth && target !== unknown) { skip = row.depth; continue; }
    }
    ancestry[row.depth] = item.nodeId;
    target.rows.push(item);
  }
  if (unknown.rows.length) extra.push(unknown);
  const others = extra.filter(part => part.rows.length);
  // Older deliveries can predate run tracking. Reserve a place in the display
  // until the exact reply loads, without creating a run id, signal or assignment.
  // Count excluded runs too so a shared or rolled-back run cannot reappear here.
  const linked = new Set(runs.map(run => run.version));
  for (const [index, version] of (task.versions || []).entries()) {
    if (!linked.has(index + 1))
      rounds.push({ at: version.at, version: index + 1, deliveryOnly: true, rows: [] });
  }
  // Keep receipt order within each delivery. A retry can start before an
  // earlier attempt finishes, and missing timestamps hydrate out of order.
  const next = (task.versions?.length || 0) + 1;
  rounds.sort((a, b) => (a.version || next) - (b.version || next));
  const byMember = new Map(), finished = new Set(), matches = [], notify = [];
  // One delivery can cover retries and several assignments. Unlinked work
  // belongs to the next round without reserving a version in the journal.
  for (const round of rounds) {
    round.number = round.version || next;
    if (round.deliveryOnly) continue;
    const parents = [], seen = new Set();
    round.rows = round.rows.map(row => {
      seen.add(row.nodeId);
      const parent = parents[row.depth - 1];
      const item = { ...row, round: round.number, parent: parent?.nodeId, parentTitle: parent?.title };
      parents[row.depth] = item;
      return item;
    });
    // T3 may have pruned a result or replaced a node. Retain the recorded
    // assignment, but never reconstruct hidden titles, text or navigation.
    const saved = new Map(round.nodes?.map(n => [n.id, n]));
    function restore(node) {
      if (!node || seen.has(node.id)) return;
      seen.add(node.id);
      if (node.child && hidden(node.child)) return;
      restore(saved.get(node.parent));
      const parent = round.rows.find(r => r.nodeId === node.parent);
      if (!parent && saved.has(node.parent)) return;
      const item = { nodeId: node.id, key: "saved:" + node.id, round: round.number,
        member: node.child ? "thread:" + node.child : undefined, local: node.child,
        depth: parent ? parent.depth + 1 : 0, parent: parent?.nodeId, parentTitle: parent?.title,
        status: node.status, missing: true };
      round.rows.splice(parent ? round.rows.indexOf(parent) + 1 : round.rows.length, 0, item);
    }
    for (const node of saved.values()) restore(node);
    const version = task.versions?.[round.version - 1];
    if (version) round.delivery = snapshotRows(round, version.acceptedAt || version.at);
    for (const row of round.rows) {
      matches.push(row);
      if (!round.recovered && !row.missing) notify.push(row);
      if (!row.member || row.group) continue;
      const work = byMember.get(row.member) || [];
      work.push(row);
      byMember.set(row.member, work);
    }
  }
  for (const round of [...rounds].reverse()) {
    for (const row of round.rows) {
      if (row.status === "failed" && finished.has(row.member)) row.resolved = true;
      if (row.member && row.status === "completed") finished.add(row.member);
    }
    round.active = round.rows.some(row => live.has(row.status) || (row.status === "failed" && !row.resolved));
  }
  if (!main && !unlinked && !matches.length && others.length && !rounds.some(r => r.version || r.status))
    return { ...others[0], others: others.slice(1) };
  return { rows: matches, rounds, byMember, others, main, unlinked, scope: "run", signals: signalsFor(notify) };
}

function createTaskActivity(native, changed, rules = require("./journal.cjs")) {
  const { registry, shells, families, detail } = native;
  const flow = rules.continuation ? rules : require("./workflow.cjs");
  const sources = new Map(), settled = new Map();
  let scope, version = 0;
  function watch(environmentId, threadId) {
    const ref = { environmentId, threadId };
    const family = families.familyAtom(environmentId, threadId);
    const children = shells.descendantSubagentsAtom(ref);
    const projection = detail.subagentsSourceAtom(ref);
    const error = detail.errorAtom(ref);
    const quiet = detail.quietThreadAtom?.(ref);
    const stop = [families.mount(registry, environmentId, threadId)];
    for (const atom of [family, children, projection, error, shells.hiddenThreadKeysAtom])
      stop.push(registry.subscribe(atom, changed));
    if (quiet) stop.push(registry.subscribe(quiet, changed));
    let previous, rows = [], pending = true, failed = false, projectionData, isHidden, transcript, latest, waiting;
    const byTask = new Map();
    return {
      release: () => stop.forEach(off => off()),
      update(chat) {
        const result = registry.get(family);
        const nested = registry.get(children), source = registry.get(projection);
        const hidden = registry.get(shells.hiddenThreadKeysAtom);
        const detailError = registry.get(error);
        transcript = quiet && registry.get(quiet)?.projection;
        latest = chat.latestRun;
        waiting = chat.pending && (chat.question ? "user_input" : "approval");
        const state = [result, nested, source, hidden, detailError, transcript, latest?.runId, latest?.status, waiting];
        if (previous && state.every((v, i) => v === previous[i])) return;
        previous = state;
        version++;
        byTask.clear();
        failed = !!detailError || (result._tag === "Failure" && !result.waiting);
        pending = !failed && (!source || result.waiting || result._tag !== "Success");
        projectionData = source;
        isHidden = id => hidden.has(environmentId + "\0" + id);
        rows = timelineRows(native, { currentThreadId: threadId, projection: source,
          shells: nested, isThreadHidden: isHidden });
      },
      follow(cards, claimed) {
        if (!latest?.runId || claimed.has(JSON.stringify([threadId, latest.runId]))) return;
        const run = transcript?.runs?.find(r => r.id === latest.runId && r.threadId === threadId);
        if (!run || run.status === "rolled_back" || run.delegatedTaskId ||
            transcript.turnItems?.some(item => item.runId === run.id && isTaskUpdate(item) &&
              item.input?.id && !cards.some(t => t.id === item.input.id && t.state !== "done"))) return;
        const user = transcript.messages?.find(m => m.id === run.userMessageId);
        const id = flow.continuation(cards, run, user, timeOf(user?.createdAt));
        if (id) return { id, run: { id: run.id, at: timeOf(user.createdAt) } };
      },
      read(task, runs, follow) {
        const key = JSON.stringify([task.id, task.updatedAt, task.runId, task.state, follow?.id, runs.map(r => [r.id, r.version,
          shared.has(JSON.stringify([task.threadId, r.id]))])]);
        const cached = byTask.get(task.id);
        if (cached?.key === key) return cached.value;
        const subject = follow ? { ...task, runId: follow.id, state: "active" } : task;
        const value = taskFamily(subject, follow ? [...runs, follow] : runs, rows, projectionData, shared, isHidden);
        if (pending || failed) {
          delete value.signals;
          delete value.main;
          delete value.unlinked;
        }
        const runId = subject.runId;
        const current = latest?.runId === runId && runId;
        if (runId && task.state !== "done" && !shared.has(JSON.stringify([threadId, runId]))) {
          const run = transcript?.runs?.find(r => r.id === runId && r.threadId === threadId);
          const status = current ? latest.status : run?.status;
          if (status && status !== "rolled_back") {
            const startedAt = timeOf(run?.startedAt || (current && latest.startedAt));
            const turn = { id: runId, status, startedAt, pending: !!(current && waiting), followup: !!follow };
            if (mainInFlight.has(status) || mainStopped.has(status)) {
              value.main = { id: runId, status: turn.pending ? waiting : status, startedAt };
              for (const item of transcript?.turnItems || []) {
                if (item.runId !== runId || item.threadId !== threadId) continue;
                turn.activityAt = Math.max(turn.activityAt || 0, timeOf(item.updatedAt || item.completedAt || item.startedAt));
              }
            } else if (status === "completed") {
              delete value.main;
              turn.completedAt = timeOf(run?.completedAt || (current && latest.completedAt));
              if (run && subject.state === "active" && !subject.manualLink &&
                  (follow || runs.some(r => r.id === runId && !r.version && !r.legacy))) {
                turn.reply = completedReply(transcript, task, runId);
              }
            }
            value.turn = turn;
          }
        }
        if (latest?.runId && task.state !== "done" && !follow && latest.runId !== task.runId &&
            timeOf(latest.requestedAt || latest.startedAt) > task.updatedAt &&
            !transcript?.messages?.some(m => m.runId === latest.runId && m.role === "user"))
          value.unverified = true;
        value.pending = pending;
        value.failed = failed;
        byTask.set(task.id, { key, value });
        return value;
      },
      retry() {
        families.refresh(registry, environmentId, threadId);
        changed();
      },
      details: rounds => roundDetails((detail.threadAtom && registry.get(detail.threadAtom(ref))?.projection) ?? transcript,
        threadId, rounds),
      historyRuns: () => transcript?.runs || [],
      get working() {
        return rows.some(r => live.has(r.status));
      },
    };
  }

  // Only mount visible cards, the current chat and live work. Multiple tasks
  // in a chat share the same family and stream, including across tab changes.
  const shared = new Set();
  let resolveReply, links = new Map();
  function sync(ctx, tasks, visible, reply) {
    resolveReply = reply;
    const id = ctx && JSON.stringify([ctx.environmentId, ctx.agent.id]);
    const wanted = new Set(), runs = new Set(), keys = new Set();
    const chats = new Map(ctx?.threads.filter(t => !t.draftId).map(t => [t.id, t]));
    if (ctx) {
      // Archive pages are loaded separately and never enter the live task list.
      for (const key of visible || []) if (chats.has(key)) wanted.add(key);
      for (const task of tasks) {
        const chat = chats.get(task.threadId);
        if (!chat || task.state === "done") continue;
        if (chat.id === ctx.thread.id || chat.running || chat.pending || mainInFlight.has(chat.latestRun?.status) ||
            (scope === id && sources.get(chat.id)?.working)) wanted.add(chat.id);
      }
    }
    // Remember the disposition of offscreen chats, not their messages or
    // subscriptions. Otherwise a completed follow-up reverts to its old state
    // when the user switches chats or the card scrolls out of view.
    if (scope !== id) settled.clear();
    const open = new Map(tasks.filter(t => t.state !== "done").map(t => [t.id, t]));
    for (const [key, entry] of sources) {
      if (scope === id && wanted.has(key)) continue;
      const chat = chats.get(key);
      if (scope === id && chat?.latestRun) {
        entry.update(chat);
        for (const task of open.values()) {
          if (task.threadId !== key) continue;
          const saved = links.get(task.id);
          if (!saved || saved.at !== task.updatedAt) continue;
          const { turn } = entry.read(task, saved.refs, saved.follow);
          if (!turn || turn.id !== chat.latestRun.runId) continue;
          const { reply: omitted, ...summary } = turn;
          settled.set(task.id, { at: task.updatedAt, turn: summary, rows: [], unverified: !!omitted });
        }
      }
      entry.release();
      sources.delete(key);
      version++;
    }
    for (const [key, saved] of settled) {
      const task = open.get(key), latest = task && chats.get(task.threadId)?.latestRun;
      if (!task || task.updatedAt !== saved.at || latest?.runId !== saved.turn.id || latest.status !== saved.turn.status)
        settled.delete(key);
    }
    scope = id;
    for (const key of wanted) {
      if (!sources.has(key)) sources.set(key, watch(ctx.environmentId, key));
      sources.get(key).update(chats.get(key));
    }
    const next = new Map();
    for (const task of tasks) {
      if (!wanted.has(task.threadId)) continue;
      const refs = associations(task, rules, reply);
      const signature = JSON.stringify(refs.map(r => [r.id, r.version]));
      if (task.id) {
        if (links.get(task.id)?.signature !== signature) version++;
        next.set(task.id, { signature, refs, at: task.updatedAt });
      }
      for (const run of refs) {
        const key = JSON.stringify([task.threadId, run.id]);
        if (runs.has(key)) keys.add(key);
        runs.add(key);
      }
    }
    // Claim an implicit continuation only after all explicit associations
    // have been considered, including receipts on other cards in this chat.
    for (const [thread, source] of sources) {
      const follow = source.follow(tasks.filter(t => t.threadId === thread), runs);
      if (follow && next.has(follow.id)) next.get(follow.id).follow = follow.run;
    }
    links = next;
    if (shared.size !== keys.size || [...keys].some(key => !shared.has(key))) {
      shared.clear();
      for (const key of keys) shared.add(key);
      version++;
    }
  }
  function read(task, { history = false } = {}) {
    const source = sources.get(task.threadId);
    if (!source) {
      const cached = settled.get(task.id);
      const summary = cached?.at === task.updatedAt ? cached : undefined;
      if (!history) return summary;
      // A detail view can open before the visibility observer mounts the chat.
      // Show receipts only. Never expose workers without the native hidden list.
      const runs = rules.taskRuns(task).map(({ nodes, ...run }) => run);
      const { rounds } = taskFamily(task, runs, [], { runs: [] }, shared, () => true);
      return { ...summary, rows: [], rounds };
    }
    const saved = links.get(task.id);
    if (saved && saved.at === task.updatedAt) {
      saved.family ??= source.read(task, saved.refs, saved.follow);
      return saved.family;
    }
    return source.read(task, associations(task, rules, resolveReply));
  }
  function chatProjection(ctx) {
    const ref = { environmentId: ctx.environmentId, threadId: ctx.thread.id };
    return native.registry.get(native.detail.quietThreadAtom(ref))?.projection;
  }
  // The manual picker can include older replies with incomplete metadata.
  // Filter out known progress, child results, and turns still in flight.
  function excludedReplies(ctx) {
    const projection = chatProjection(ctx);
    const excluded = new Set();
    const runs = new Map(projection?.runs?.map(r => [r.id, r]));
    const nodes = new Map(projection?.nodes?.map(n => [n.id, n]));
    for (const item of projection?.turnItems || []) {
      if (item.type !== "assistant_message") continue;
      const run = runs.get(item.runId), node = nodes.get(item.nodeId);
      if (item.streaming || item.delivery === "async" || item.parentItemId || item.status !== "completed" ||
          (item.phase && item.phase !== "final_answer") || (run && run.status !== "completed") ||
          (node && run?.rootNodeId && node.parentNodeId !== run.rootNodeId)) excluded.add(item.messageId);
    }
    return excluded;
  }
  function candidate(ctx, task) {
    const round = read(task)?.unlinked;
    if (!round || round.active || task.threadId !== ctx.thread.id) return;
    const reply = completedReply(chatProjection(ctx), task, round.id);
    if (reply) return { number: round.number, reply };
  }
  function capture(task) {
    const family = read(task);
    if (!family?.rounds || family.pending || family.failed) return;
    const version = task.versions.length;
    const byId = new Map(family.rounds.map(run => [run.id, run]));
    task.runs = associations(task, rules, resolveReply).map(({ recovered, ...run }) => {
      const round = byId.get(run.id);
      if (!round || round.version !== version || !round.delivery?.length) return run;
      const nodes = new Map(run.nodes?.map(node => [node.id, node]));
      for (const row of round.delivery) {
        if (row.missing || nodes.has(row.nodeId)) continue;
        nodes.set(row.nodeId, { id: row.nodeId, parent: row.parent, child: row.local, status: row.status });
      }
      return { ...run, nodes: [...nodes.values()] };
    });
    const source = sources.get(task.threadId);
    if (source) rules.captureRunHistory?.(task, source.historyRuns);
  }
  function open(ctx, task, child) {
    const family = read(task);
    if (ctx.thread.draftId || !family || ![family, ...(family.others || [])]
      .some(group => group.rows.some(row => row.childId === child))) return;
    native.right.getState().openThread({ environmentId: ctx.environmentId, threadId: ctx.thread.id }, child);
  }
  function refreshTask(ctx, task, tasks) {
    const chat = ctx.threads?.find(t => t.id === task.threadId);
    if (chat) sync(ctx, tasks, new Set([...sources.keys(), chat.id]), resolveReply);
  }
  const details = (task, rounds) => sources.get(task.threadId)?.details(rounds);
  return { sync, read, details, refreshTask, capture, candidate, excludedReplies, open, retry: task => sources.get(task.threadId)?.retry(), get version() { return version; } };
}

module.exports = { createTaskActivity, familyRows, taskFamily, roundDetails, timelineRows, associations, finalReply, isTaskUpdate, timeOf };
