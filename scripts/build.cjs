const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { closeScript } = require("./close-confirmation.cjs");
const { patchComposerUsage } = require("./composer-usage.cjs");
const theo = require("./theo.cjs");
const panel = require("./panel.cjs");
const skills = require("./skills.cjs");
const { patchSidebar, patchDefaultProject, patchThreadAction } = require("./theo-sidebar.cjs");
const { preparePreview } = require("./render-theme.cjs");

const root = path.resolve(__dirname, "..");
const output = process.env.MY_T3_OUTPUT ? path.resolve(process.env.MY_T3_OUTPUT) : path.join(root, "dist");

// Electron's filesystem can read the installed client directly from server.asar.
function installedClient() {
  const hint = "Pass a T3 web build folder with npm run build -- <path>.";
  if (!process.env.LOCALAPPDATA) throw new Error(hint);
  const install = path.join(process.env.LOCALAPPDATA, "Programs", "t3code");
  const desktop = ["T3 Code (Beta).exe", "T3 Code.exe", "T3 Code (Nightly).exe"]
    .map((name) => path.join(install, name))
    .find((file) => fs.existsSync(file));
  if (!desktop) throw new Error(hint);
  if (!process.versions.electron) {
    execFileSync(desktop, [__filename], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: "inherit",
      windowsHide: true,
    });
    process.exit(0);
  }

  const server = path.join(install, "resources", "server.asar");
  const manifest = JSON.parse(fs.readFileSync(path.join(server, "package.json"), "utf8"));
  console.log("T3 Code", manifest.version);
  return path.join(server, "apps", "server", "dist", "client");
}

const source = process.argv[2] ? path.resolve(process.argv[2]) : installedClient();
if (source === output || source.startsWith(output + path.sep) || output.startsWith(source + path.sep)) {
  throw new Error("The source and output folders must be separate.");
}
const html = fs.readFileSync(path.join(source, "index.html"), "utf8");
if (!html.includes("<head>") || !html.includes("</head>") || !html.includes("t3code:theme") ||
    html.includes("/codex.css") || html.includes('type="importmap"')) {
  throw new Error("Expected an unmodified T3 Code web build.");
}

// Validate all client hooks before touching the active desktop frontend.
const css = fs.readFileSync(path.join(root, "src", "codex.css"), "utf8");
const tabs = fs.readFileSync(path.join(root, "src", "native-tabs.css"), "utf8");
const assets = fs.readdirSync(path.join(source, "assets"));
function asset(prefix, patch) {
  const files = assets.filter(f => f.startsWith(prefix + "-") && f.endsWith(".js"));
  if (files.length !== 1) throw new Error("Expected one T3 " + prefix + " asset.");
  const name = path.join("assets", files[0]);
  return { name, js: patch(fs.readFileSync(path.join(source, name), "utf8")) };
}
const helpers=skills.prepareSkills();
const main=assets.find(name=>/^main-[\w-]+\.js$/.test(name));
const modules = [
  preparePreview(source, css),
  asset("ChatView", js=>patchComposerUsage(skills.patchChat(js,main))),
  asset("PierreEntryIcon",js=>panel.patchStore(skills.patchStore(js))),
  asset("RightPanelTabs",panel.patchTabs),
  asset("main", js => skills.patchMain(panel.patchMain(patchSidebar(theo.patchHome(theo.bindHome(js)))),helpers.manifest)),
  asset("_chat.settings", theo.settingsIcon),
  asset("ownerWindow", patchThreadAction),
  asset("sourceControlAppAccessToast", patchDefaultProject),
  asset("ReadOnlyThreadTimeline", js=>skills.patchMessage(theo.timeline(js))),
];
// A second writer would silently replace the first, even if both patches passed.
const patches = new Map();
for (const { name, js } of modules) {
  if (patches.has(name)) throw new Error("Duplicate T3 asset patch: " + name);
  patches.set(name, js);
}

const close = closeScript(patches);

// Electron supports reading individual ASAR files but not recursive fs.cpSync.
fs.mkdirSync(output, { recursive: true });
for (const name of fs.readdirSync(source, { recursive: true })) {
  if (name === "index.html") continue;
  const from = path.join(source, name);
  const to = path.join(output, name);
  if (fs.statSync(from).isDirectory()) fs.mkdirSync(to, { recursive: true });
  else fs.writeFileSync(to, patches.get(name) ?? fs.readFileSync(from));
}

const version = (contents) => createHash("sha256").update(contents).digest("hex").slice(0, 16);
const stylesheet = css + "\n" + tabs + "\n" + theo.styles();
fs.writeFileSync(path.join(output, "codex.css"), stylesheet);
// Desktop reloads on index.html changes, so publish it last.
const newline = html.includes("\r\n") ? "\r\n" : "\n";
const link = '<link rel="stylesheet" href="/codex.css?my-t3=' + version(stylesheet) + '" />';
// Desktop enables code caching on its application protocol. The original Vite
// filenames identify the upstream code, so give each patched module its own URL.
const imports = {};
for (const [name, js] of patches) {
  const url = "/" + name.split(path.sep).join("/");
  imports[url] = url + "?my-t3=" + version(js);
}
const map = '<script type="importmap">' + JSON.stringify({ imports }) + "</script>";
const build = randomUUID();
const guard = '<meta name="my-t3-migration" content="1">' + newline + '  <script data-desk-build="' + build + '">' + close + '</script>';
const page = html.replace("<head>", "<head>" + newline + "    " + map)
  .replace("</head>", () => "  " + link + newline + "    " + guard + newline + "  </head>");
helpers.install();
if (helpers.manifest) {
  for (const name of ["task-model.cjs","work-runner.cjs","classify-helper.cjs","work.cjs","home-store.cjs","home-task.cjs"]) {
    const file=path.join(helpers.manifest.dir,name);
    const temp=file+"."+process.pid+".tmp";
    fs.copyFileSync(path.join(__dirname,"../src",name.startsWith("home-")?"tools":"theo",name),temp);
    fs.renameSync(temp,file);
  }
}
fs.writeFileSync(path.join(output, "index.html"), page);
console.log("Custom frontend:", output);
