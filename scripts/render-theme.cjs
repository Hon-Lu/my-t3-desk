const fs = require("node:fs");
const path = require("node:path");

// T3 sends a palette to sandboxed HTML, including on the first paint. Use
// the same CSS as the host without inspecting a frame or injecting scripts.
function previewPalettes(css) {
  const declarations = (block) => Object.fromEntries(
    [...block.matchAll(/(--[\w-]+):\s*([^;{}]+);/g)].map(([, key, value]) => [key, value]),
  );
  const blocks = [...css.matchAll(/html:root(\.dark)?:not\(\[data-theme-id\]\)[^{]*\{([^{}]*--chart-1:[^{}]*)\}/g)];
  if (blocks.length !== 2 || blocks[0][1] || !blocks[1][1]) {
    throw new Error("Expected light and dark chart palettes in codex.css.");
  }
  const light = declarations(blocks[0][2]);
  const dark = { ...light, ...declarations(blocks[1][2]) };
  const fonts = declarations(css);

  function palette(colors, isDark) {
    const result = {};
    for (const name of [
      "background", "foreground", "muted", "muted-foreground", "card", "popover", "secondary",
      "border", "input", "ring", "info", "info-foreground", "success", "success-foreground",
      "warning", "warning-foreground", "code-background",
      "chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "chart-6",
    ]) {
      result["--" + name] = colors["--" + name];
    }
    const surface = (name) => {
      const color = colors[name];
      if (!/^#[\da-f]{6}$/i.test(color)) throw new Error("Expected a hex color for " + name);
      return color + (isDark ? "29" : "14"); // 16% or 8%, matching T3's surface opacity.
    };
    const ink = colors["--foreground"];
    const paper = colors["--background"];
    Object.assign(result, {
      "--card-foreground": ink,
      "--popover-foreground": ink,
      "--secondary-foreground": ink,
      "--code-foreground": ink,
      "--primary": ink,
      "--primary-foreground": paper,
      // HTML uses --accent as a control color. T3's shell uses it for hover.
      "--accent": colors["--chart-1"],
      "--accent-foreground": paper,
      "--accent-surface": colors["--secondary"],
      "--accent-surface-foreground": ink,
      "--destructive": colors["--error"],
      "--destructive-foreground": colors["--error-foreground"],
      "--destructive-surface": surface("--error"),
      "--warning-surface": surface("--warning"),
      "--font-sans": fonts["--font-sans"],
      "--font-mono": fonts["--font-mono"],
    });
    for (const [name, value] of Object.entries(result)) {
      if (!value || value.includes("var(")) throw new Error("Missing standalone CSS value for " + name);
    }
    return result;
  }
  return { light: palette(light, false), dark: palette(dark, true) };
}

// This function runs in the copied client. T3 owns the theme, protocol,
// radius and any explicit font overrides, even when a custom theme is edited.
function withPreviewColors(theme, palette, sans, mono) {
  if (!palette) return theme;
  const variables = { ...theme.variables, ...palette };
  if (sans.trim()) variables["--font-sans"] = theme.variables["--font-sans"];
  if (mono.trim()) variables["--font-mono"] = theme.variables["--font-mono"];
  return { ...theme, variables };
}

function patchThemeHook(js, palettes) {
  // Match the htmlRenderTheme call in apps/web/src/hooks/useHtmlRenderTheme.ts.
  // Asset hashes and the names of minified locals change between builds.
  const calls = [...js.matchAll(/[\w$]+\(Object\.fromEntries\(Object\.entries\(([\w$]+)\)\.map\([\w$]+\)\),([\w$]+),\{sans:[\w$]+\(([\w$]+),[\w$]+\.sans\),mono:[\w$]+\(([\w$]+),[\w$]+\.mono\)\}\)/g)];
  const incompatible = "Unsupported T3 useHtmlRenderTheme build. Check the preview hook before rebuilding.";
  if (calls.length !== 1) throw new Error(incompatible);
  const [call, colors, mode, sans, mono] = calls[0];
  const start = calls[0].index;
  const hook = js.slice(js.lastIndexOf("function ", start), start);
  // The server snapshot calls getStandardThemeColors(mode). Its result
  // is cached by identity, unlike named themes that can share its colors.
  const fallback = hook.match(/\(\)=>([\w$]+\(([\w$]+)\))/);
  if (
    !hook.includes(".useSyncExternalStore)") ||
    !hook.includes("resolvedTheme:" + mode + ",") ||
    !fallback || fallback[2] !== mode
  ) throw new Error(incompatible);
  const selected = `${colors}===${fallback[1]}?${JSON.stringify(palettes)}[${mode}]:null`;
  const apply = withPreviewColors.toString().replace(/\r?\n/g, js.includes("\r\n") ? "\r\n" : "\n");
  const replacement = `(${apply})(${call},${selected},${sans},${mono})`;
  return js.slice(0, start) + replacement + js.slice(start + call.length);
}

function preparePreview(source, css) {
  const assets = path.join(source, "assets");
  let patch;
  for (const file of fs.readdirSync(assets)) {
    if (!file.endsWith(".js")) continue;
    const js = fs.readFileSync(path.join(assets, file), "utf8");
    if (!js.includes("html-preview-theme:enabled:")) continue;
    if (patch) throw new Error("Ambiguous T3 preview theme bundle.");
    patch = { name: path.join("assets", file), js: patchThemeHook(js, previewPalettes(css)) };
  }
  if (!patch) throw new Error("T3 preview theme bundle not found. Check the installed version.");
  return patch;
}

module.exports = { preparePreview, patchThemeHook, previewPalettes };
