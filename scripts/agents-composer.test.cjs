const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

// Exercise the actual writer, not two independent patches of the original file.
// On machines without Desktop, pass the same unpacked client as npm run build.
test("shipped ChatView contains both skill pickers, the model's limits and the thread's context", t => {
  const client = process.env.MY_T3_TEST_CLIENT;
  const install = path.join(process.env.LOCALAPPDATA || "", "Programs", "t3code");
  if (!client && !fs.existsSync(path.join(install, "resources", "server.asar"))) {
    return t.skip("Set MY_T3_TEST_CLIENT or install T3 Desktop for the packaged client check.");
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-composer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, "dist");
  execFileSync(process.execPath, [path.join(__dirname, "build.cjs"), ...(client ? [client] : [])], {
    windowsHide: true,
    env: { ...process.env, MY_T3_OUTPUT: output, MY_T3_HOME: path.join(dir, "empty-home") },
  });

  const html = fs.readFileSync(path.join(output, "index.html"), "utf8");
  const { imports } = JSON.parse(html.match(/<script type="importmap">(.+?)<\/script>/)[1]);
  function asset(prefix) {
    const files = Object.keys(imports).filter(name => name.startsWith("/assets/" + prefix + "-") && name.endsWith(".js"));
    assert.equal(files.length, 1, prefix + " import");
    const [file] = files;
    const js = fs.readFileSync(path.join(output, file), "utf8");
    const version = createHash("sha256").update(js).digest("hex").slice(0, 16);
    assert.equal(imports[file], file + "?my-t3=" + version);
    return js;
  }
  const main = asset("main");
  assert.ok(main.includes("catalog: api.skills.catalog"), "skill catalog bridge");
  assert.ok(main.includes("api.skills.prepare(target)"), "skill validation at send time");
  assert.ok(asset("ReadOnlyThreadTimeline").includes("text:myT3SkillMessage("), "skill in sent messages");
  const js = asset("ChatView");
  execFileSync(process.execPath, ["--input-type=module", "--check"], { input: js, windowsHide: true });
  assert.equal(js.split("myT3SkillOwner.catalog(").length - 1, 2, "skill picker and mentions");
  assert.equal(js.split("myT3Usage.Indicator,{picker:").length - 1, 1, "usage trigger before the model");
  assert.equal(js.split("myT3Usage.wrap(").length - 1, 1, "context provider");
  assert.ok(js.includes(".renderComposerSummary("), "native limit readings");
  assert.ok(js.includes("data-composer-usage-panel"), "usage popup");
  const css = fs.readFileSync(path.join(output, "codex.css"), "utf8");
  assert.ok(/\.composer-usage\s*\{[^}]*display:\s*inline-flex/.test(css), "usage styles");
});
