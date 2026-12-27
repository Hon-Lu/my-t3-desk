"use strict";

// One local handoff to the installed Desk. Only the renderer can confirm
// the old Agent record, register its Home and preserve user preferences.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { isDeepStrictEqual } = require("node:util");
const { options, directory, findHome, findAgent, localT3, absolute, validId, report, InputError } = require("./import-home-work.cjs");

const help = "node scripts/migrate-agent.cjs --home PATH [--agent ID] [--apply]";
const meta = '<meta name="my-t3-migration" content="1">';
const exclusive = {flag:"wx", mode:0o600};

function read(file, optional = false) {
  directory(path.dirname(file), "migration files");
  const stat = fs.lstatSync(file, {throwIfNoEntry:false});
  if (optional && !stat) return null;
  if (!stat?.isFile() || stat.nlink !== 1) throw new InputError("Missing or linked " + path.basename(file) + ".");
  return fs.readFileSync(file);
}

function desktop({data, t3}, id) {
  const settings = JSON.parse(read(path.join(data, "desktop-settings.json")).toString().replace(/^\uFEFF/, ""));
  const dir = settings?.customFrontend?.directory;
  if (!absolute(dir)) throw new InputError("Select the new Desk custom frontend in T3 Desktop first.");
  const index = path.join(directory(dir, "the Desk frontend"), "index.html");
  const before = read(index), html = before.toString();
  const build = /<script data-desk-build="[a-z0-9_-]+">/gi;
  if (!before.equals(Buffer.from(html)) || html.match(build)?.length !== 1 ||
      html.match(/<meta name="my-t3-migration"/g)?.length !== 1 || !html.includes(meta))
    throw new InputError("Expected an idle, migration-ready Desk build. Check the custom frontend.");
  const tools = directory(path.join(t3, "my-t3-frontend", "runtime", "tools"), "Desk tools");
  const normalize = bytes => bytes.toString("latin1").replaceAll("\r\n", "\n");
  const installed = read(path.join(tools, "home-store.cjs"));
  if (normalize(installed) !== normalize(fs.readFileSync(require.resolve("../src/tools/home-store.cjs"))))
    throw new InputError("Desk tools differ from this package. Install the matching Desk build first.");
  // Keep both identifiers in sync so the normal Desktop reload guard
  // recognizes both publication and restoration. Never inject executable code.
  const after = Buffer.from(html.replace(build, '<script data-desk-build="' + id + '">')
    .replace(meta, '<meta name="my-t3-migration" content="' + id + '">'));
  return {index, before, after, tools};
}

function backupFiles(t3, home, before, id) {
  const files = [["index.html", before], ...["AGENTS.md","CLAUDE.md"].map(name => [name, read(path.join(home, name), true)])];
  const base = path.join(t3, "my-t3-frontend", "home-work");
  if (!fs.existsSync(base)) fs.mkdirSync(base, {mode:0o700});
  const backup = path.join(directory(base, "Home storage"), "before-adoption-" + id);
  fs.mkdirSync(backup, {mode:0o700});
  for (const [name, content] of files) {
    if (content !== null) fs.writeFileSync(path.join(backup, name), content, exclusive);
  }
  return backup;
}

function removeOwn(file, bytes) {
  if (read(file, true)?.equals(bytes)) fs.unlinkSync(file);
}

function publish(index, before, after, id) {
  const temp = index + "." + id + ".tmp";
  fs.writeFileSync(temp, after, exclusive);
  try {
    if (!read(index).equals(before)) throw new InputError("Desk index changed. The newer file was kept. Check the backup.");
    fs.renameSync(temp, index);
  } finally { removeOwn(temp, after); }
}

async function waitForReceipt(reply, id, timeout, signal) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const raw = read(reply, true);
    if (raw) {
      // A receipt can momentarily be incomplete while Desk publishes it.
      let receipt;
      try { receipt = JSON.parse(raw); } catch {}
      if (receipt) {
        if (receipt.id !== id) throw new InputError("Unexpected migration receipt.");
        if (receipt.ok === false)
          throw new InputError("Desk rejected the migration (" + (validId(receipt.reason) ? receipt.reason : "unknown") + ").");
        if (receipt.ok !== true || typeof receipt.created !== "boolean" || typeof receipt.skills !== "boolean" ||
            !Number.isSafeInteger(receipt.excluded) || receipt.excluded < 0) throw new InputError("Invalid migration receipt.");
        return receipt;
      }
    }
    await delay(Math.min(150, end - Date.now()), undefined, {signal});
  }
  throw new InputError("Timed out waiting for Desk. Keep T3 Desktop open and retry with the same Home.");
}

function legacy(root, stateFile) {
  if (root) return require("./legacy-home-work.cjs").readLegacy({root, stateFile});
  // An Agent with no turns may only exist in the renderer's index.
  return {cards:[], stats:{events:0,done:0,paused:0}};
}

async function migrate(args, vars = process.env, {timeout = 60000, signal, log = console.log} = {}) {
  if (args.length === 1 && args[0] === "--help") return help;
  const input = options(args, {help, allowSource:false});
  const home = directory(input.home, "--home");
  const local = localT3(vars), {t3, env, stateFile} = local;
  const homeId = findHome(stateFile, home, false);
  const root = findAgent(home, env, input.agent, true);
  const agentId = root ? path.basename(root) : input.agent;
  const source = root || ("Agent " + agentId + " (no legacy folder, needs Desk confirmation)");
  const {cards, stats} = legacy(root, stateFile);
  const { importLegacy, openStore } = require("../src/tools/home-store.cjs");
  const scope = {t3, env, homeId, cards};
  const preview = importLegacy({...scope, apply:false});
  if (!input.apply) return "Preview only. Desk checks Agent settings on --apply.\n" + report(source, homeId, stats, preview);

  const id = randomUUID(), {index, before, after, tools} = desktop(local, id);
  const request = path.join(tools, "adopt-" + id + ".json"), reply = path.join(tools, "adopted-" + id + ".json");
  const lock = path.join(tools, "adopt.lock");
  if (read(lock, true)) throw new InputError("Another migration holds adopt.lock. Check Desk before retrying.");
  fs.writeFileSync(lock, id, exclusive);
  let published = false, payload;
  try {
    const backup = backupFiles(t3, home, before, id);
    log("Original files backed up in " + backup + "\nWaiting for T3 Desktop to register the Home...");
    payload = Buffer.from(JSON.stringify({id, at:Date.now(), env, homeId, agentId, path:home}));
    fs.writeFileSync(request, payload, exclusive);
    publish(index, before, after, id);
    published = true;
    const result = await waitForReceipt(reply, id, timeout, signal);
    if (!read(index).equals(after) || localT3(vars).env !== env || findHome(stateFile, home) !== homeId ||
        findHome(stateFile, home, false) !== homeId ||
        findAgent(directory(home, "--home"), env, agentId, true) !== root ||
        !isDeepStrictEqual(cards, legacy(root, stateFile).cards))
      throw new InputError("Migration source or destination changed. Preview again.");
    // A valid renderer receipt follows the Home's own one-time storage migration.
    // Never create an empty replacement when that database is missing.
    if (!fs.existsSync(preview.file)) throw new InputError("Desk has not prepared the Home task database.");
    const db = openStore(scope, true);
    try {
      if (!db.prepare("SELECT seeded FROM owner WHERE env=? AND home=?").get(env, homeId)?.seeded)
        throw new InputError("Desk has not finished preparing the Home task database.");
    } finally { db.close(); }
    const applied = importLegacy({...scope, apply:true});
    const verified = importLegacy({...scope, apply:false});
    if (verified.added || verified.skipped !== cards.length || verified.total !== applied.total)
      throw new InputError("Could not verify Home tasks. Check Desk before retrying.");
    return (result.created ? "Home created." : "Existing Home reused.") +
      " Excluded folders=" + result.excluded + " skills=" + result.skills + "\n" +
      report(source, homeId, stats, applied) + "\nVerified. Original Agent files kept.";
  } finally {
    try {
      if (payload) removeOwn(request, payload);
      const raw = read(reply, true);
      let receipt;
      try { receipt = raw && JSON.parse(raw); } catch {}
      if (receipt?.id === id) removeOwn(reply, raw);
    } finally {
      try { if (published) publish(index, after, before, id); }
      finally { removeOwn(lock, Buffer.from(id)); }
    }
  }
}

if (require.main === module) {
  const controller = new AbortController();
  for (const event of ["SIGINT","SIGTERM"]) process.once(event, () => controller.abort());
  migrate(process.argv.slice(2), process.env, {signal:controller.signal}).then(console.log, error => {
    const code = validId(error.code) ? " (" + error.code + ")" : "";
    console.error(error instanceof InputError ? error.message : "Migration failed" + code + ". Check Desk and local files.");
    process.exitCode = 1;
  });
}

module.exports = { migrate };
