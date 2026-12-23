"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { Script } = require("node:vm");
const { hash, safeName } = require("./home-scope.cjs");
const { reject, key } = require("./session.cjs");

const guideHash = "2f50bb374270b022239cbc961d51873b7b5673cb3f486ffdb1f4d24b2559f786";
const bytes = value => Buffer.byteLength(JSON.stringify(value), "utf8");
const secret = /(?:glpat-|PRIVATE-TOKEN\s*[:=]|Authorization\s*:|[a-z][a-z\d+.-]*:\/\/[^\s/]*@|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;
const sensitive = value => secret.test(value) ||
  /(?:\b(?:gh[pousr]_|github_pat_|sk-|AKIA|Bearer[ \t]+)[A-Za-z0-9_.-]{8,}|(?:password|access[_-]?token|api[_-]?key|secret|authorization|private[_-]token)["']?\s*[:=]\s*\S)/i.test(value);
const regular = (file, limit) => {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size <= limit && key(fs.realpathSync(file)) === key(path.resolve(file));
};

// This is a reference, never a provider-wide installation or an executor.
// A mismatched guide must not teach a provider APIs missing on its server.
function guide(version, offset = 0, appData = process.env.APPDATA) {
  const file = appData && path.join(appData, "skillshare", "skills", "t3-workflows", "SKILL.md");
  if (version === "0.1.17" && file && regular(file, 96000)) {
    const text = fs.readFileSync(file, "utf8");
    if (hash(text) === guideHash)
      return { source: "Skillshare · t3-workflows", version, text: text.slice(offset, offset + 4800),
        next: text.length > offset + 4800 ? offset + 4800 : null };
  }
  return { version, source: "Home contract", text: "No matching installed guide. Use the reviewed Home proposal interface. " +
    "Use a normal thread now, a native watch for a linked PR, a scheduled task for an unconditional prompt, " +
    "or a Workflow with a reader for conditional events. Do not write or load workflow files directly." };
}

function resources(scope, project, offset = 0) {
  const { path: root } = scope.target(project);
  if (key(fs.realpathSync(root)) !== key(root)) reject("Open the canonical project folder.");
  const file = path.join(root, "package.json");
  let scripts = [];
  if (regular(file, 524288)) {
    try {
      scripts = Object.keys(JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")).scripts || {})
        .filter(k => /^[\w.:-]{1,90}$/.test(k)).slice(0, 60);
    } catch { /* A package manifest is optional. */ }
  }
  const entries = fs.readdirSync(root, { withFileTypes: true })
    .filter(e => !e.isSymbolicLink() && !e.name.startsWith(".") && !/secret|keychain|password|credential|node_modules/i.test(e.name))
    .map(e => e.name.slice(0, 120) + (e.isDirectory() ? "/" : "")).sort();
  return { project, entries: entries.slice(offset, offset + 40), scripts, next: entries.length > offset + 40 ? offset + 40 : null };
}

// No evaluation during proposal, list, test, trust, or module validation.
// Syntax checking is intentionally not a claim that a reader is safe to run.
function readerConfig(args, store, target) {
  const { readerName, sample, access } = args;
  let reader = args.reader;
  if (!reader && readerName) {
    const reusable = store.reader(target.id, target.path, readerName);
    if (!reusable) reject("No trusted reader of that name in this Home and project. Supply a new draft.");
    reader = reusable.config.reader;
    if (access && access !== reusable.config.access) reject("Reader permissions changed. Submit its full source for review.");
    args = { ...args, sourceId: args.sourceId ?? reusable.config.sourceId, access: reusable.config.access, file: args.file ?? reusable.config.file };
  }
  if (!safeName(readerName) || !args.access || !reader || !/^\s*async\s+function\s+read\s*\(/.test(reader))
    reject("Provide readerName, access and an async function read({cwd,cursor,sample}) returning {cursor,events:[{key,text}]}.");
  if (sensitive(reader) || sensitive(args.access)) reject("Keep credentials out of reader drafts.");
  try { new Script("(\n" + reader + "\n)"); } catch { reject("Reader syntax error. Supply one JavaScript function."); }
  let example;
  if (sample) {
    try { example = JSON.parse(sample); } catch { reject("Sample must be synthetic JSON {events:[{key,text}]}."); }
    validateBatch(example);
  }
  const file = args.file;
  if (file && (!/^[\w/ .-]+\.json$/i.test(file) || file.split("/").some(p => !p || p.startsWith(".") || p.trim() !== p)))
    reject("Use a relative, non-hidden JSON export in the target project.");
  if (args.sourceId && (!safeName(args.sourceId) || file)) reject("Use a stable sourceId for non-file sources only.");
  return { reader, readerName, readerHash: hash(reader), access: args.access, sample, file, sourceId: args.sourceId };
}

function validateBatch(value) {
  if (!Array.isArray(value?.events) || value.events.length > 100 || bytes(value) > 262144 ||
      bytes(value.cursor ?? null) > 16384 || secret.test(JSON.stringify(value)))
    reject("Reader returned an incomplete, unsafe or oversized batch. Cursor unchanged.");
  const unique = new Map();
  for (const e of value.events) {
    if (typeof e?.key !== "string" || e.key.length > 256 || !e.key.trim() || typeof e.text !== "string" ||
        !e.text.trim() || e.text.length > 24000 || sensitive(e.key) || sensitive(e.text) || (unique.has(e.key) && unique.get(e.key).text !== e.text))
      reject("Each reader event needs a stable key and bounded text. Cursor unchanged.");
    unique.set(e.key, { key: e.key, text: e.text });
  }
  return { cursor: value.cursor ?? null, events: [...unique.values()] };
}

// A trusted reader is a local program. Keep it out of T3's process, avoid
// shell interpolation and inherited provider credentials, bound time/output.
// This is isolation for reliability, not a security boundary for hostile code.
const harness = String.raw`
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", b => input += b);
  process.stdin.on("end", async () => {
    try {
      const { source, args } = JSON.parse(input);
      const read = Function("require", '"use strict";return (\n' + source + '\n)')(require);
      const result = JSON.stringify(await read(args));
      process.stdout.write(result);
    } catch { process.exitCode = 1; }
  });
`;
function runReader(config, cursor, node) {
  if (!path.isAbsolute(node) || key(fs.realpathSync(config.path)) !== key(config.path) ||
      hash(config.reader) !== config.readerHash)
    reject("Check the approved reader, project and Node runtime.");
  let sample = null;
  if (config.file) {
    const relative = config.file, file = path.resolve(config.path, relative);
    if (path.relative(config.path, file).startsWith("..") || !regular(file, 1048576)) reject("Check the approved local export path and size.");
    try { sample = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
    catch { reject("Cannot parse the project export. Cursor unchanged."); }
  }
  const env = { PATH: path.dirname(node), SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP };
  return new Promise((resolve, fail) => {
    const child = execFile(node, ["--no-warnings", "-e", harness], {
      windowsHide: true, cwd: config.path, env, timeout: 30000, maxBuffer: 262144, encoding: "utf8",
    }, (error, stdout) => {
      try {
        if (error) reject("Reader failed or timed out. Check its paths and access. Cursor unchanged.");
        resolve(validateBatch(JSON.parse(stdout)));
      } catch (e) { fail(e.public ? e : Object.assign(Error("Reader returned invalid JSON. Cursor unchanged."), { public: true })); }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ source: config.reader, args: { cwd: config.path, cursor, sample } }));
  });
}

module.exports = { guide, resources, readerConfig, validateBatch, runReader, secret, sensitive };
