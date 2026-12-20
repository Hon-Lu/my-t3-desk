const fs = require("node:fs");
const path = require("node:path");
const { composerLimit, createComposerUsage } = require("../src/composer-usage.cjs");

// The packaged client has no composer extension point. Match the shipped component
// boundaries and recover local names on each build, before writing anything to dist.
function one(source, pattern, name) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw new Error("Unsupported T3 ChatView build: " + name);
  return matches[0];
}

function patchComposerUsage(js) {
  if (js.includes("myT3Usage")) throw new Error("ChatView is already patched.");
  const card = one(js,
    /usage:[\w$]+\.usage\?\(0,[\w$]+\.jsx\)\(([\w$]+),\{\.\.\.[\w$]+\.usage,environmentId:[\w$]+\.environmentId(?:,cwd:[\w$]+\.gitCwd)?\}\):null,context:[\w$]+\.context&&[\w$]+\.usage\.contextWindow\?\(0,[\w$]+\.jsx\)\(([\w$]+),\{usage:[\w$]+\.usage\.contextWindow\}/g,
    "ThreadDetailsUsage and ThreadDetailsContext");
  const [, Usage, Context] = card;
  // ThreadActivityBanners' goal objective uses T3's own Popover, Trigger and Popup.
  const [, Popover, Trigger, Popup] = one(js,
    /title:\(0,[\w$]+\.jsxs\)\(([\w$]+),\{children:\[\(0,[\w$]+\.jsxs\)\(([\w$]+),\{openOnHover:!0,.{1,240}?\(0,[\w$]+\.jsx\)\(([\w$]+),\{side:\x60top\x60,width:\x60md\x60,padding:\x60compact\x60,"aria-label":.{1,32}?\x60Goal objective\x60/g,
    "T3 popover");

  // Each ChatView provides precisely the snapshot passed to its own details card.
  // Wrap the final output, outside the React Compiler's cached composer subtree.
  const snapshot = one(js,
    /usage:(\{providerInstanceId:[\w$]+,model:[\w$]+,(?:providers:[\w$]+,)?sources:[\w$]+\?\.usageLimitSources\?\?[\w$]+,contextWindow:[\w$]+\}),taskList:[\w$]+\}\),\(0,[\w$]+\.jsx\)\([\w$]+,\{threadKey:([\w$]+),environmentId:([\w$]+),/g,
    "thread usage snapshot");
  const [, usage, key, env] = snapshot;
  // Beta resolves the provider catalog from the details card's working directory.
  // Earlier clients supply their catalog directly in the usage snapshot.
  const scoped = card[0].includes(",cwd:");
  if (scoped === usage.includes(",providers:")) throw new Error("Unsupported T3 usage catalog.");
  const cwd = scoped && one(js.slice(js.lastIndexOf("(0,", snapshot.index), snapshot.index),
    /[{,]gitCwd:([\w$]+),/g, "usage working directory")[1];
  const readings = scoped ? "{cwd:" + cwd + "," + usage.slice(1) : usage;
  const root = one(js, /checkpointScopes:[\w$]+\?\.checkpointScopes,children:([\w$]+)\}\)\}function /g, "ChatView root");
  const controls = one(js,
    /"data-chat-provider-unavailable":\x60true\x60,.{1,450}?:\(0,([\w$]+)\.jsxs\)\(\1\.Fragment,\{children:\[(?=[\w$]+,\(0,\1\.jsxs\)\(\1\.Fragment,\{children:\[.{1,190}?"data-resting-block")/g,
    "composer model picker");
  const bar = js.slice(js.lastIndexOf("function ", controls.index), controls.index);
  const [, picker] = one(bar, /^function [\w$]+\(([\w$]+)\)\{/g, "composer controls props");
  one(bar, /selectedInstanceId:[\w$]+,selectedModel:[\w$]+,/g, "picker selection");
  one(bar, /composerControlsHidden:[\w$]+,restingHiddenBlockCount:/g, "hidden controls");

  // Expose the readings after T3 has selected the account, model and available
  // limits. Normal invocations still render the unmodified native sections.
  const start = js.indexOf("function " + Usage + "(");
  const body = js.slice(start, js.indexOf("thread-details-usage-heading", start));
  const [, props] = one(body, /^function [\w$]+\(([\w$]+)\)\{/g, "usage props");
  const [, React] = one(body, /\(0,([\w$]+)\.useRef\)\(null\)/g, "React");
  const [, groups, showUsed] = one(body,
    /([\w$]+)=Object\.entries\(.{1,260}?reading:[\w$]+\([\w$]+,[\w$]+,([\w$]+)\).{1,130}?weeklyLimits:/g,
    "grouped readings");
  const branch = one(body, /if\(!([\w$]+)&&([\w$]+)\.length===0\)return null;/g, "limits availability");
  const collapse = one(body, /open:!\(([\w$]+\[[\w$]+\])\?\?!!([\w$]+)\)(?=,onOpenChange:)/g, "usage group");
  const contextProps = one(js.slice(js.indexOf("function " + Context + "(")),
    /^function [\w$]+\(([\w$]+)\)\{/g, "context props")[1];

  const changes = [
    [controls.index + controls[0].length, "(0," + controls[1] + ".jsx)(myT3Usage.Indicator,{picker:" + picker + "}),"],
    // Expand both periods on first open, respecting explicit T3 collapse choices.
    [start + collapse.index, "open:!(" + collapse[1] + "??(!myT3Panel&&!!" + collapse[2] + "))", collapse[0].length],
    [start + branch.index, "const myT3Panel=!!" + props + ".composerHeading;if(" + props + ".renderComposerSummary)return " + props +
      ".renderComposerSummary(" + groups + "," + showUsed + ",!!" + branch[1] + "||" + branch[2] + ".length>0);"],
    [root.index + root[0].indexOf("children:") + 9,
      "myT3Usage.wrap(" + root[1] + "," + env + "," + key + "," + readings + ")", root[1].length],
    // A pinned details card and the popup can both be on screen.
    [one(js, /headingId:\x60thread-details-usage-heading\x60/g, "usage heading").index + 10, props + ".composerHeading??"],
    [one(js, /headingId:\x60thread-details-context-heading\x60/g, "context heading").index + 10, contextProps + ".composerHeading??"],
  ];
  for (const [offset, text, length = 0] of changes.sort((a, b) => b[0] - a[0])) {
    js = js.slice(0, offset) + text + js.slice(offset + length);
  }
  const args = [React, Popover, Trigger, Popup, Usage, Context, composerLimit.toString()];
  return js + "\nconst myT3Usage=(" + createComposerUsage.toString() + ")(" + args.join(",") + ");\n";
}

function prepareComposerUsage(source) {
  const files = fs.readdirSync(path.join(source, "assets")).filter((file) => /^ChatView-[\w-]+\.js$/.test(file));
  if (files.length !== 1) throw new Error("Expected one T3 ChatView asset.");
  const name = path.join("assets", files[0]);
  return { name, js: patchComposerUsage(fs.readFileSync(path.join(source, name), "utf8")) };
}

module.exports = { patchComposerUsage, prepareComposerUsage };
