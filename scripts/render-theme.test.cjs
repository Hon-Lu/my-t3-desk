const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { previewPalettes, patchThemeHook } = require("./render-theme.cjs");

const css = fs.readFileSync(path.join(__dirname, "..", "src", "codex.css"), "utf8");
const palettes = previewPalettes(css);

// A miniature version of the compiled hook, with its own local names.
const hook = [
  "function preview({resolvedTheme:m,colors:active,sans,mono}){",
  "const snapshot=()=>standard(m);",
  "const c=(0,react.useSyncExternalStore)(null,()=>active,snapshot);",
  "return render(Object.fromEntries(Object.entries(c).map(pair)),m,",
  "{sans:font(sans,base.sans),mono:font(mono,base.mono)})}",
].join("");

const base = { sans: "default sans", mono: "default mono" };
const standard = { canvas: "#000000" };
const preview = vm.runInNewContext(patchThemeHook(hook, palettes) + ";preview", {
  standard: () => standard,
  react: { useSyncExternalStore: (_, read) => read() },
  pair: (entry) => entry,
  base,
  font: (value, fallback) => value || fallback,
  render: (colors, appearance, fonts) => ({
    appearance,
    variables: {
      "--background": colors.canvas,
      "--font-sans": fonts.sans,
      "--font-mono": fonts.mono,
      "--radius": "0.625rem",
    },
  }),
});
const input = { colors: standard, resolvedTheme: "dark", sans: "", mono: "" };

test("default HTML previews follow the chat canvas and keep T3's other variables", () => {
  for (const [mode, background, ink] of [
    ["dark", "#181818", "#ffffff"],
    ["light", "#ffffff", "#1a1c1f"],
  ]) {
    const { variables, appearance } = preview({ ...input, resolvedTheme: mode });
    assert.equal(appearance, mode);
    assert.equal(variables["--background"], background);
    assert.equal(variables["--foreground"], ink);
    assert.equal(variables["--code-foreground"], ink);
    assert.equal(variables["--radius"], "0.625rem");
    // The final generic family lets Chrome select the CJK font for the document language.
    assert.match(variables["--font-sans"], /"Segoe UI", sans-serif$/);
    const series = Array.from({ length: 6 }, (_, i) => variables["--chart-" + (i + 1)]);
    assert.equal(new Set(series).size, 6);
    for (const color of series) assert.match(color, /^#[\da-f]{6}$/i);
  }
});

test("user font choices override the default separately", () => {
  const custom = preview({ ...input, sans: "Arial", mono: "Consolas" });
  assert.equal(custom.variables["--font-sans"], "Arial");
  assert.equal(custom.variables["--font-mono"], "Consolas");
  assert.equal(custom.variables["--chart-1"], palettes.dark["--chart-1"]);
});

test("a named theme with the same black canvas is left alone", () => {
  const { variables } = preview({ ...input, colors: { ...standard } });
  assert.equal(variables["--background"], "#000000");
  assert.equal(variables["--font-sans"], base.sans);
  assert.equal(variables["--chart-1"], undefined);
});

test("rejects missing, ambiguous or incompatible hooks and incomplete palettes", () => {
  for (const src of ["", hook + hook, hook.replace("standard(m)", "standard(other)")]) {
    assert.throws(() => patchThemeHook(src, palettes), /Unsupported/);
  }
  assert.throws(() => previewPalettes(css.replaceAll("--chart-4:", "--missing:")), /chart-4/);
});
