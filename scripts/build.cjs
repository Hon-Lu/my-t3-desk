const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { preparePreview } = require("./render-theme.cjs");

const root = path.resolve(__dirname, "..");
const output = path.join(root, "dist");

// Electron's filesystem can read the installed client directly from server.asar.
function installedClient() {
  const hint = "Pass a T3 web build folder with npm run build -- <path>.";
  if (!process.env.LOCALAPPDATA) throw new Error(hint);
  const install = path.join(process.env.LOCALAPPDATA, "Programs", "t3code");
  const desktop = ["T3 Code (Nightly).exe", "T3 Code.exe"]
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
if (!html.includes("</head>") || !html.includes("t3code:theme") || html.includes("/codex.css")) {
  throw new Error("Expected an unmodified T3 Code web build.");
}

// Validate the preview bridge before touching the active desktop frontend.
const css = fs.readFileSync(path.join(root, "src", "codex.css"), "utf8");
const preview = preparePreview(source, css);

// Electron supports reading individual ASAR files but not recursive fs.cpSync.
fs.mkdirSync(output, { recursive: true });
for (const name of fs.readdirSync(source, { recursive: true })) {
  if (name === "index.html") continue;
  const from = path.join(source, name);
  const to = path.join(output, name);
  if (fs.statSync(from).isDirectory()) fs.mkdirSync(to, { recursive: true });
  else fs.writeFileSync(to, name === preview.name ? preview.js : fs.readFileSync(from));
}

fs.writeFileSync(path.join(output, "codex.css"), css);
// Desktop reloads on index.html changes, so publish it last.
const newline = html.includes("\r\n") ? "\r\n" : "\n";
const link = '<link rel="stylesheet" href="/codex.css" />';
const page = html.replace("</head>", "  " + link + newline + "  </head>");
fs.writeFileSync(path.join(output, "index.html"), page);
console.log("Custom frontend:", output);
