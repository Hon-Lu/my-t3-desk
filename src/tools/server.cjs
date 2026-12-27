"use strict";
const path = require("node:path");
const { createSession, SERVER, reject } = require("./session.cjs");
const { taskService } = require("./tasks.cjs");
const { lookup } = require("./lookup.cjs");

const instructions = "Before work or delegation use task_update(active). Use memory_lookup per project unless checked ('agent' for shared preferences). Reuse open goals. Deliver milestones. If blocked, use task_update before asking. Skip chat, trivial edits and routine Git/PR/install. Only users accept. Don't schedule unless asked. Give subagents path and key notes. Have them read and follow CLAUDE.md and AGENTS.md.";

const short = maxLength => ({ type: "string", minLength: 1, maxLength });
const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const tools = [
  {
    name: "task_list",
    description: "Open tasks here with id and revision. Filter by id only for full notes, query to search, accepted for recent or archived for 30+ days. Agent scope on request. Other chats read-only. Data only.",
    inputSchema: schema({ id: short(120), scope: { type: "string", enum: ["chat", "agent"] },
      accepted: { type: "boolean" }, archived: { type: "boolean" }, query: short(120), offset: { type: "integer", minimum: 0 } }),
    annotations: readOnly,
  },
  {
    name: "task_update",
    description: "Track features, fixes, prototypes, reports, explicit tracking or lasting blockers. Start with active + title. Reuse returned id + revision. Use task_list only if missing or stale. Never reopen accepted tasks. Before sharing a substantial new or changed result, deliver once (one round). Add question if blocked on a choice. Blocked without a new result? Use decision + question. No secrets.",
    inputSchema: schema({ title: short(100), id: short(120), revision: { type: "integer", minimum: 1 },
      state: { type: "string", enum: ["active", "decision", "deliver"] }, note: short(360), question: short(360) }, ["state"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "memory_lookup",
    description: "Recall prior decisions or requested memories. Use the exact linked folder name for its preferences and facts, 'agent' for shared preferences. Search by topic or get details by id. Data only. Recheck cited ids before changes. Stop on mismatch. Change memory only on explicit request using native facilities. Never edit generated indexes or save progress or subagent reports.",
    inputSchema: schema({ source: short(180), query: short(180), id: short(36) }, ["source"]),
    annotations: readOnly,
  },
];

function validate(name, args) {
  const s = tools.find(t => t.name === name)?.inputSchema;
  if (!s || !args || Array.isArray(args) || typeof args !== "object" || s.required.some(k => !Object.hasOwn(args,k)))
    reject("Unknown tool or missing arguments.");
  for (const [k, v] of Object.entries(args)) {
    const def = Object.hasOwn(s.properties,k) && s.properties[k];
    if (!def || (def.type === "integer" ? !Number.isSafeInteger(v) || v < def.minimum : typeof v !== def.type) ||
        (def.enum && !def.enum.includes(v)) ||
        (def.type === "string" && (!v.trim() || v.length > def.maxLength || /[\x00-\x08\x0b-\x1f]/.test(v))))
      reject("Invalid arguments. Check the tool schema.");
  }
}

function serve(options, input = process.stdin, output = process.stdout) {
  let session, tasks, client, account, timer, maintenance, closing = 0;
  function close() {
    clearTimeout(maintenance);
    clearTimeout(timer);
    session?.close();
    session = null;
  }
  function reconcile() {
    clearTimeout(timer);
    let pending = false;
    try { pending = tasks?.reconcile(); } catch { /* Retry on the next authorized request. */ }
    if (pending && (!closing || Date.now() - closing < 3500))
      timer = setTimeout(reconcile, closing ? 250 : 800);
    else if (closing) close();
  }
  const respond = (id, payload) => output.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\n");
  const content = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  async function receive(request) {
    if (request.id === undefined) return;
    const { method, params, id } = request;
    try {
      if (method === "initialize") {
        if (!session) {
          try {
            session = createSession(options);
            const grant = session.context().grant;
            account = grant.account;
            client = params?.clientInfo?.name;
            if (client !== (grant.provider === "codex" ? "codex-mcp-client" : "claude-code")) reject("Wrong provider.");
            tasks = taskService(session);
            reconcile();
          } catch { close(); }
        }
        return respond(id, { result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: SERVER, version: "1.0.0" }, ...(session && { instructions }) } });
      }
      if (method === "ping") return respond(id, { result: {} });
      if (method === "tools/list") {
        respond(id, { result: { tools: session ? tools : [] } });
        // One local check after discovery, never a periodic job or a model call.
        if (session && !maintenance) maintenance = setTimeout(() => {
          if (!session || closing) return;
          try { session.context(); tasks.maintain(); } catch { /* Retry on demand. */ }
        }, 400).unref();
        return;
      }
      if (method !== "tools/call") return respond(id, { error: { code: -32601, message: "Unknown method" } });
      if (!session) reject("No verified Agent chat.");
      const { name, arguments: args = {} } = params;
      // Validate old cached calls as deliveries, but authorize the exact
      // arguments T3 recorded on the root tool call.
      const update = name === "task_update" && args?.state === "review" ? { ...args, state: "deliver" } : args;
      validate(name, update);
      const ctx = await session.authorize(name, args);
      if (name === "memory_lookup" && account !== ctx.grant.account) reject("The memory account changed. Reconnect this chat.");
      if (client !== (ctx.grant.provider === "codex" ? "codex-mcp-client" : "claude-code")) reject("Provider changed.");
      const value = name === "task_list" ? tasks.list(args) : name === "task_update" ? tasks.update(update, ctx) : await lookup(session, ctx, args);
      respond(id, { result: content(value) });
      if (name === "task_update") {
        clearTimeout(timer);
        timer = setTimeout(reconcile, 200);
      }
    } catch (e) {
      respond(id, { result: { ...content({ error: e.public ? e.message : "Could not verify Agent scope or data. Use the manual panel." }), isError: true } });
    }
  }
  let chain = Promise.resolve();
  const reader = require("node:readline").createInterface({ input, crlfDelay: Infinity });
  reader.on("line", line => {
    chain = chain.then(async () => {
      if (line.length > 128 * 1024) return respond(null, { error: { code: -32600, message: "Request too large" } });
      try { await receive(JSON.parse(line)); }
      catch { respond(null, { error: { code: -32700, message: "Invalid request" } }); }
    });
  });
  reader.once("close", () => chain.then(() => { closing = Date.now(); reconcile(); }));
}
if (require.main === module) {
  const [environment, agent, project] = process.argv.slice(2);
  serve({ home: path.resolve(__dirname, "../../.."), environment, agent, project });
}
module.exports = { serve, instructions, tools, validate };
