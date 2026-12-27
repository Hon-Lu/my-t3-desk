"use strict";

// T3 0.1.17 omits the launch actor's thread id from its shell. Verify it
// against the initial message, never a title, path, tool argument or reply.
function fromHome(projection, env, owner, remote) {
  const first = projection?.messages?.find(m => m.role === "user");
  if (!first) return;
  if (first.createdBy !== "agent" || first.creationSource !== "mcp") return false;
  if (remote === env) return first.senderThreadId === owner;
  return first.linkedSender?.environmentId === env && first.linkedSender.threadId === owner;
}

function createReporter({env, registry, native, tools, active, warn, run, load, save, current, paused,
  locks = globalThis.navigator?.locks, timer = setTimeout, cancel = clearTimeout}) {
  const owner = current().threadId;
  const key = ref => tools.homeWatchKey(ref.environmentId,ref.threadId);
  const pending = new Map(), probes = new Map();
  const controller = new AbortController();
  let previous = new Map(), observed = new Set(), known, batch, release;
  let leader = false, sending = false, wake, queued = false;
  let snapshot, preference, connected;
  const valid = () => leader && !paused() && current()?.threadId === owner && load().threadId === owner && active();
  const live = () => new Set(registry.get(native.summaries.connectedEnvironmentIdsAtom)
    .filter(id => registry.get(native.threadCommands.snapshotAtom(id)) != null));
  const watched = (home,k) => home.watchAll || home.watches.some(w => key(w) === k);

  function probe(ref) {
    const k = key(ref);
    const atom = native.detail.quietThreadAtom(ref);
    let unsubscribe, timeout;
    function done() {
      cancel(timeout);
      probes.delete(k);
      unsubscribe?.();
    }
    function check() {
      const match = fromHome(registry.get(atom)?.projection,env,owner,ref.environmentId);
      if (match == null) return;
      done();
      if (!match || !valid()) return;
      const home = load();
      if (!home.watches.some(w => key(w) === k))
        save({...home,watches:[...home.watches,{...ref,reason:"launched"}]});
    }
    probes.set(k,done);
    timeout = timer(done,12000);
    unsubscribe = registry.subscribe(atom,check);
    check();
  }
  function later(ms) {
    if (!sending && wake == null && (batch || pending.size)) wake = timer(flush,ms);
  }
  async function flush() {
    wake = undefined;
    if (!leader) return;
    const thread = valid();
    if (!thread || !live().has(env) || thread.hasPendingApprovals || thread.hasPendingUserInput) return;
    const home = load();
    const relevant = e => watched(home,key(e)) && !previous.get(key(e))?.ended;
    if (batch && !batch.events.every(relevant)) {
      for (const e of batch.events) if (relevant(e) && !pending.has(key(e))) pending.set(key(e),e);
      batch = undefined;
    }
    if (!batch) {
      const events = [...pending.values()].filter(relevant);
      pending.clear();
      if (!events.length) return;
      // Reuse both ids on a retry. A lost response needn't wake the model twice.
      batch = {events,attempts:0,request:{
        commandId:crypto.randomUUID(),threadId:owner,runtimeMode:thread.runtimeMode,
        interactionMode:thread.interactionMode,dispatchMode:"auto",resendAfterSocketLoss:false,
        message:{messageId:"home-report:" + crypto.randomUUID(),role:"user",text:tools.formatWatchReport(events),attachments:[]},
      }};
    }
    sending = true;
    try {
      await run(native.threadCommands.startTurn,batch.request);
      batch = undefined;
    } catch(error) {
      if (++batch.attempts >= 3) {
        batch = undefined;
        if (leader) warn(error);
      }
    } finally {
      sending = false;
      if (leader) later(batch ? 5000 : 1500);
    }
  }
  function observe() {
    queued = false;
    if (!leader || paused() || current()?.threadId !== owner || !active()) return;
    const home = current();
    const liveEnvironmentIds = live();
    const threads = registry.get(native.shells.threadShellsAtom);
    const connections = registry.get(native.summaries.connectedEnvironmentIdsAtom);
    if (snapshot === threads && preference === home && connections === connected) {
      later(1500);
      return;
    }
    snapshot = threads;
    preference = home;
    connected = connections;
    // Only inspect newly arrived, top-level, MCP-created chats. On startup
    // establish a quiet baseline, without loading any past conversation.
    const seen = new Set();
    for (const t of threads) {
      if (t.source?.createdBy !== "agent" || t.source.creationSource !== "mcp" ||
          t.lineage?.relationshipToParent === "subagent" || t.archivedAt || t.id.startsWith("home:")) continue;
      const ref = {environmentId:t.environmentId,threadId:t.id};
      const k = key(ref);
      seen.add(k);
      if (known && Date.parse(t.createdAt) >= Date.parse(home.since) - 30000 &&
          !observed.has(k) && !probes.has(k) && liveEnvironmentIds.has(t.environmentId) &&
          !home.watches.some(w => key(w) === k)) probe(ref);
    }
    observed = seen;
    known ??= new Set(home.watches.map(key));
    const {next,events} = tools.diffWatchedThreads({home,threads,liveEnvironmentIds,previous,knownWatchKeys:known});
    previous = next;
    const ended = new Set();
    for (const event of events) {
      const k = key(event);
      if (event.kind === "ended") {
        ended.add(k);
        pending.delete(k);
      } else pending.set(k,event);
    }
    if (ended.size && valid()) {
      const fresh = load();
      save({...fresh,watches:fresh.watches.filter(w => !ended.has(key(w)))});
    }
    for (const k of pending.keys()) if (!watched(home,k)) pending.delete(k);
    later(1500);
  }
  function update() {
    if (!leader || queued) return;
    queued = true;
    queueMicrotask(() => {
      try { observe(); } catch(error) { warn(error); }
    });
  }
  function start() {
    leader = true;
    update();
  }
  // Only one window may submit reports on this installation.
  if (locks) locks.request("my-t3:home-reporter:" + env + ":" + owner,{signal:controller.signal},()=>{
    if (controller.signal.aborted) return;
    start();
    return new Promise(resolve => { release = resolve; });
  }).catch(error => { if (!controller.signal.aborted) warn(error); });
  else start();
  function dispose() {
    leader = false;
    controller.abort();
    release?.();
    cancel(wake);
    for (const stop of probes.values()) stop();
    pending.clear();
  }
  return {update,dispose};
}

module.exports = {createReporter,fromHome};
