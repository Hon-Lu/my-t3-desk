"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseArgs } = require("node:util");

const usage = "node scripts/import-home-work.cjs --home PATH [--source PATH] [--agent ID] [--apply]";
const validId = id => typeof id === "string" && /^[a-z0-9_-]{1,128}$/i.test(id);
const key = dir => process.platform === "win32" ? path.resolve(dir).toLowerCase() : path.resolve(dir);
const absolute = dir => typeof dir === "string" && (process.platform === "win32" ? /^[a-z]:[\\/]/i.test(dir) : path.isAbsolute(dir));
class InputError extends Error {}

function options(args, {help = usage, allowSource = true} = {}) {
  const value = {type:"string"};
  const flags = {home:value, agent:value, apply:{type:"boolean"}};
  if (allowSource) flags.source = value;
  let parsed;
  try {
    parsed = parseArgs({ args, tokens:true, options:flags });
  } catch { throw new InputError(help); }
  const { home, source = home, agent, apply = false } = parsed.values;
  if (!absolute(home) || !absolute(source) || parsed.tokens.length !== Object.keys(parsed.values).length ||
      (agent !== undefined && !validId(agent))) throw new InputError(help + "\nUse absolute paths and specify each option once.");
  return { home, source, agent, apply };
}

function directory(dir, label) {
  const full = path.resolve(dir);
  if (!fs.lstatSync(full, {throwIfNoEntry:false})?.isDirectory() || key(fs.realpathSync.native(full)) !== key(full))
    throw new InputError("Expected an existing directory without links for " + label + ".");
  return full;
}

function findHome(file, home, requireHome = true) {
  const db = require("./legacy-home-work.cjs").openReadOnly(file);
  try {
    const projects = db.prepare(
      "SELECT p.project_id,p.workspace_root,EXISTS (" +
      "SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.project_id=p.project_id " +
      "AND t.thread_id GLOB 'home:*' AND t.archived_at IS NULL AND t.deleted_at IS NULL) AS active " +
      "FROM projection_projects p WHERE p.archived_at IS NULL AND p.deleted_at IS NULL"
    ).all().filter(p => (!requireHome || p.active) && absolute(p.workspace_root) && key(p.workspace_root) === key(home));
    if (projects.length !== 1 || !validId(projects[0].project_id))
      throw new InputError("Expected exactly one active " + (requireHome ? "Home " : "") + "project at --home. Check the folder in T3.");
    return projects[0].project_id;
  } finally { db.close(); }
}

function findAgent(source, env, agent, allowMissing = false) {
  let parent = source;
  for (const segment of [".my-t3-agents", env]) {
    parent = path.join(parent, segment);
    if (allowMissing && agent && !fs.lstatSync(parent, {throwIfNoEntry:false})) return null;
    directory(parent, "the local legacy environment");
  }
  const agents = fs.readdirSync(parent, {withFileTypes:true})
    .filter(entry => validId(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()))
    .map(entry => entry.name);
  if (!agents.length && allowMissing && agent && !fs.lstatSync(path.join(parent, agent), {throwIfNoEntry:false})) return null;
  if (!agents.length) throw new InputError("No local legacy agents found. Check --source.");
  if (agent ? !agents.includes(agent) : agents.length !== 1)
    throw new InputError("Choose one --agent ID from " + agents.sort().join(", "));
  return directory(path.join(parent, agent || agents[0]), "the selected agent");
}

function localT3(vars) {
  const t3 = directory(vars.MY_T3_HOME || vars.T3CODE_HOME || path.join(os.homedir(), ".t3"), "T3");
  const data = directory(path.join(t3, "userdata"), "T3 userdata");
  const marker = path.join(data, "environment-id"), stateFile = path.join(data, "statev2.sqlite");
  const env = fs.lstatSync(marker, {throwIfNoEntry:false})?.isFile() && fs.readFileSync(marker, "utf8").trim();
  if (!validId(env)) throw new InputError("Missing or invalid T3 environment-id.");
  return { t3, data, env, stateFile };
}

function run(args, vars = process.env) {
  if (args.length === 1 && args[0] === "--help") return usage;
  const { home, source, agent, apply } = options(args);
  const { t3, env, stateFile } = localT3(vars);
  const homeId = findHome(stateFile, directory(home, "--home"));
  const root = findAgent(directory(source, "--source"), env, agent);
  const { cards, stats } = require("./legacy-home-work.cjs").readLegacy({root, stateFile});
  const { importLegacy } = require("../src/tools/home-store.cjs");
  const result = importLegacy({t3, env, homeId, cards, apply});
  const status = apply ? "Applied. Legacy files kept. Reload Desk to see the changes." : "Preview only. Run again with --apply to write.";
  return status + "\n" + report(root, homeId, stats, result);
}

function report(root, homeId, stats, {file, backup, added, skipped, total}) {
  return [
    "Source  " + root,
    "Target  Home " + homeId + " (" + file + ")",
    "Legacy  " + Object.entries(stats).map(([k, v]) => k + "=" + v).join(" "),
    "Home    added=" + added + " skipped=" + skipped + " total=" + total,
    ...(backup ? ["Backup  " + backup] : []),
  ].join("\n");
}

if (require.main === module) {
  try { console.log(run(process.argv.slice(2))); }
  catch (error) {
    // Never echo a malformed receipt or a snippet of its contents.
    const code = validId(error.code) ? " (" + error.code + ")" : "";
    console.error(error instanceof InputError ? error.message :
      "Import failed" + code + ". Check the local T3 database, legacy files and Home store.");
    process.exitCode = 1;
  }
}
module.exports = { run, options, localT3, directory, findHome, findAgent, report, absolute, validId, InputError };
