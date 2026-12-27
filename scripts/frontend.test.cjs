const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

// Exercise the actual writer, not two independent patches of the original file.
// On machines without Desktop, pass the same unpacked client as npm run build.
test("packaged frontend keeps native panels, model limits and thread context without project extensions", t => {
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
  assert.ok(!Object.keys(imports).some(name => name.startsWith("/assets/RightPanelTabs-")));
  for (const file of Object.keys(imports)) {
    const js = fs.readFileSync(path.join(output, file), "utf8");
    for (const token of ["myT3Agents", "my_t3_agents", "myT3AgentKey", "myT3Skill", "myT3Pins", "my-t3:agents:v1:"]) {
      assert.ok(!js.includes(token), file + " contains " + token);
    }
  }
  assert.ok(!fs.existsSync(path.join(dir, "empty-home", "my-t3-frontend")));
  const js = asset("ChatView");
  execFileSync(process.execPath, ["--input-type=module", "--check"], { input: js, windowsHide: true });
  assert.ok(js.includes(".skillMentionsAtom("), "native skill mentions");
  assert.equal(js.split("myT3Usage.Indicator,{picker:").length - 1, 1, "usage trigger before the model");
  assert.equal(js.split("myT3Usage.wrap(").length - 1, 1, "context provider");
  assert.ok(js.includes(".renderComposerSummary("), "native limit readings");
  assert.ok(js.includes("data-composer-usage-panel"), "usage popup");
  const css = fs.readFileSync(path.join(output, "codex.css"), "utf8");
  assert.ok(css.includes(String.raw`.group\/tab > button.group\/close { order: 1; }`), "close button on right");
  assert.ok(!css.includes(".mta-"), "no project panels");
  assert.ok(/\.composer-usage\s*\{[^}]*display:\s*inline-flex/.test(css), "usage styles");
});
