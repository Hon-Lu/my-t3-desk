"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const child = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { key, reject } = require("./session.cjs");
const { safeName, hash } = require("./home-scope.cjs");

const limit = 8192;
const mismatch = "The GitLab host or path does not match the named connection.";
const missing = "Set up this GitLab connection in Home. Never paste tokens into chat.";
const invalid = "Check the GitLab connection in Home and its personal read_api token.";

// The old spelling mapped "-" and "_" to the same environment key. New
// connections use a separate namespace bound to the exact name and site.
const label = name => name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
const environmentName = (name, url) => "MY_T3_V2_GITLAB_" + label(name) + "_" +
  hash(JSON.stringify([name, new URL(url).href.replace(/\/+$/, "")])).slice(0, 24).toUpperCase() + "_TOKEN";

function target(home, config) {
  const { connection: name, url, repository: project, includeExisting } = config || {};
  if (!safeName(name) || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) reject("Invalid GitLab connection name.");
  if (typeof home !== "string" || !path.isAbsolute(home) ||
      (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(home))) reject("Invalid local Home path.");
  if (typeof url !== "string" || url.length > limit) reject(mismatch);
  let server;
  try { server = new URL(url); } catch { reject(mismatch); }
  const local = server.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(server.hostname);
  if ((!local && server.protocol !== "https:") || /[\\?#@\s]/.test(url) ||
      url !== server.href.replace(/\/+$/, "")) reject(mismatch);
  const dir = path.join(home, "my-t3-frontend", "gitlab");
  const tokenEnv = environmentName(name, url);
  return { home, file: path.join(dir, name + ".json"), name, tokenEnv, url, project, includeExisting };
}

const stat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const canonical = file => key(fs.realpathSync.native(file)) === key(file);
const sameFile = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;
const unchanged = (a, b) => sameFile(a, b) && a?.ctimeNs === b?.ctimeNs && a?.size === b?.size;

function checkFile(file) {
  const item = stat(file);
  if (item && (!item.isFile() || item.nlink !== 1n || item.size > limit || !canonical(file))) throw Error();
  return item;
}

// Walk one directory at a time. A recursive mkdir could create files beyond a junction.
function checkPath({ home, file }, create = false) {
  for (const dir of [home, path.join(home, "my-t3-frontend"), path.dirname(file)]) {
    let item = stat(dir);
    if (!item && dir !== home) {
      if (!create) return;
      fs.mkdirSync(dir, { mode: 0o700 });
      item = stat(dir);
    }
    if (!item?.isDirectory() || item.isSymbolicLink() || !canonical(dir)) throw Error();
  }
  return checkFile(file);
}

function read(site) {
  let before, data;
  try {
    before = checkPath(site);
    if (!before) return {};
    const fd = fs.openSync(site.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      if (!unchanged(before, fs.fstatSync(fd, { bigint: true }))) throw Error();
      const buf = Buffer.alloc(limit + 1);
      const n = fs.readSync(fd, buf);
      if (n !== Number(before.size) || !unchanged(before, checkPath(site))) throw Error();
      data = JSON.parse(buf.toString("utf8", 0, n).replace(/^\uFEFF/, ""));
    } finally { fs.closeSync(fd); }
  } catch { reject("Cannot read the local GitLab connection. Check its file and folder permissions."); }
  if (data?.url !== site.url) reject(mismatch);
  return { before, data };
}

function save(site, before, data) {
  const tmp = site.file + "." + randomUUID() + ".tmp";
  let created;
  try {
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) > limit || !unchanged(before, checkPath(site, true))) throw Error();
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      created = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (!unchanged(before, checkPath(site)) || !sameFile(created, checkFile(tmp))) throw Error();
    fs.renameSync(tmp, site.file);
  } catch {
    if (created) {
      try {
        if (sameFile(created, checkFile(tmp))) fs.unlinkSync(tmp);
      } catch { /* Already removed or inaccessible. */ }
    }
    reject("Could not save the GitLab connection. Check for changes or unsafe paths and retry.");
  }
}

// Only fixed code goes on the command line. The name, URL and encrypted bytes
// travel through redirected pipes. DPAPI binds the blob to this user, name and URL.
const setup = `
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or
    -not [Console]::IsInputRedirected -or -not [Console]::IsOutputRedirected) { exit 1 }
Add-Type -AssemblyName System.Security
$name = [Console]::ReadLine()
$url = [Console]::ReadLine()
$entropy = [Text.Encoding]::UTF8.GetBytes('my-t3-frontend/gitlab/' + $name + '|' + $url)
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
`;

const dialog = setup + `
Add-Type -AssemblyName System.Windows.Forms
[Windows.Forms.Application]::EnableVisualStyles()
$form = [Windows.Forms.Form]::new()
try {
  $form.Text = 'Home - GitLab - ' + $name
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.MaximizeBox = $form.MinimizeBox = $false
  $form.ClientSize = [Drawing.Size]::new(520, 220)

  $server = [Windows.Forms.TextBox]::new()
  $server.Multiline = $server.ReadOnly = $true
  $server.SetBounds(16, 16, 488, 78)
  $server.ScrollBars = 'Vertical'
  $server.TabStop = $false
  $server.Text = 'GitLab: ' + $url + [Environment]::NewLine + 'Connection: ' + $name

  $label = [Windows.Forms.Label]::new()
  $label.SetBounds(16, 106, 488, 20)
  $label.Text = 'Personal access token (read_api) - check the server above first.'
  $secret = [Windows.Forms.TextBox]::new()
  $secret.SetBounds(16, 130, 488, 24)
  $secret.UseSystemPasswordChar = $true

  $ok = [Windows.Forms.Button]::new()
  $ok.SetBounds(276, 174, 130, 30)
  $ok.Text = 'Verify and save'
  $ok.DialogResult = 'OK'
  $cancel = [Windows.Forms.Button]::new()
  $cancel.SetBounds(416, 174, 88, 30)
  $cancel.Text = 'Cancel'
  $cancel.DialogResult = 'Cancel'
  $form.Controls.AddRange(@($server, $label, $secret, $ok, $cancel))
  $form.AcceptButton = $ok
  $form.CancelButton = $cancel
  $form.ActiveControl = $secret
  if ($form.ShowDialog() -ne 'OK') { exit 2 }
  if ($secret.Text -cnotmatch '^[!-~]{1,1024}$') { exit 1 }
  $bytes = [Text.Encoding]::UTF8.GetBytes($secret.Text)
  $secret.Clear()
  try {
    $blob = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope)
    [Console]::Out.Write([Convert]::ToBase64String($blob))
  } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
} finally { $form.Dispose() }
`;

const unlock = setup + `
$blob = [Convert]::FromBase64String([Console]::ReadLine())
$bytes = [Security.Cryptography.ProtectedData]::Unprotect($blob, $entropy, $scope)
try {
  [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
} finally { [Array]::Clear($bytes, 0, $bytes.Length) }
`;

function powershell(site, script) {
  const root = process.env.SystemRoot;
  if (os.platform() !== "win32" || !/^[a-z]:\\/i.test(root))
    reject("Windows PowerShell 5.1 is required for this GitLab connection.");
  const cwd = path.win32.join(root, "System32", "WindowsPowerShell", "v1.0");
  const exe = path.win32.join(cwd, "powershell.exe");
  try {
    if (root !== path.win32.normalize(root) || !canonical(exe)) throw Error();
  } catch { reject("Cannot locate Windows PowerShell 5.1 in the system directory."); }
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden",
    "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
  const env = { SystemRoot: root, WINDIR: root, PSModulePath: path.win32.join(cwd, "Modules") };
  const options = { cwd, env, windowsHide: true, maxBuffer: limit };
  return { exe, args, options, input: site.name + "\n" + site.url + "\n" };
}

async function prompt(site) {
  const { exe, args, options, input } = powershell(site, dialog);
  try {
    return await new Promise((resolve, fail) => {
      const proc = child.execFile(exe, args, { ...options, timeout: 90000 }, (error, output) =>
        error ? fail(error) : resolve(output));
      proc.stdin.on("error", fail);
      proc.stdin.end(input);
    });
  } catch (error) {
    if (error?.code === 2) reject("GitLab connection setup cancelled.");
    reject("Could not set up GitLab with Windows PowerShell 5.1. Check the token and retry.");
  }
}

function unprotect(site, blob) {
  if (typeof blob !== "string" || !blob || Buffer.from(blob, "base64").toString("base64") !== blob) reject(invalid);
  const { exe, args, options, input } = powershell(site, unlock);
  let output;
  try {
    const result = child.spawnSync(exe, args, { ...options, timeout: 10000,
      input: input + blob + "\n", stdio: ["pipe", "pipe", "ignore"] });
    output = result.stdout;
    if (result.error || result.status !== 0) throw Error();
    return output.toString("utf8");
  } catch { reject("Cannot unlock this GitLab connection. Set it up again as the current Windows user."); }
  finally { output?.fill(0); }
}

// Honor only an existing, unambiguous legacy record. Never try a legacy
// variable during enrollment or send it to another site as a fallback.
function legacyBinding(site, variable) {
  if (variable !== "MY_T3_GITLAB_" + label(site.name) + "_TOKEN") return false;
  try {
    const aliases = fs.readdirSync(path.dirname(site.file)).filter(file =>
      /\.json$/i.test(file) && label(file.slice(0, -5)) === label(site.name));
    return aliases.length === 1 && aliases[0] === path.basename(site.file);
  } catch { return false; }
}

function resolve(site, data) {
  const { url, project, includeExisting, tokenEnv } = site;
  if (["tokenEnv", "token", "dpapi"].filter(field => Object.hasOwn(data, field)).length !== 1) reject(invalid);
  let token;
  if (Object.hasOwn(data, "tokenEnv")) {
    if (data.tokenEnv !== tokenEnv && !legacyBinding(site, data.tokenEnv)) reject(invalid);
    token = process.env[data.tokenEnv];
  } else if (Object.hasOwn(data, "dpapi")) token = unprotect(site, data.dpapi);
  else token = data.token; // Legacy files are read only. Never copy this value into a new record.
  if (typeof token !== "string" || !/^[!-~]{1,1024}$/.test(token)) reject(invalid);
  return { url, project, token, includeExisting };
}

function connection(home, config) {
  const site = target(home, config);
  const { data } = read(site);
  if (!data) reject(missing);
  return resolve(site, data);
}

async function configure(home, config, mode, verify) {
  if ((mode !== "windows" && mode !== "environment") || typeof verify !== "function")
    reject("Select a GitLab connection method in Home.");
  const site = target(home, config);
  const { before } = read(site);
  const data = mode === "windows" ? { url: site.url, dpapi: await prompt(site) }
    : { url: site.url, tokenEnv: site.tokenEnv };
  const credentials = resolve(site, data);
  const token = credentials.token;
  let result;
  try { result = await verify(credentials); }
  catch { reject("GitLab verification failed. Check the account, server, read_api token and project access."); }
  if (!result || (mode === "environment" && token !== process.env[site.tokenEnv])) reject(invalid);
  save(site, before, data);
  return result;
}

module.exports = { connection, configure, environmentName };
