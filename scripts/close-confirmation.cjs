"use strict";

const path = require("node:path");
const { language } = require("../src/agents/locale.cjs");
const { installCloseConfirmation } = require("../src/close-confirmation.cjs");

// Use the exported requestConfirmDialog(message, options, view) behind
// LocalApi.dialogs.confirm. Its default view can be a detached chat.
function closeScript(patches) {
  const owners = [...patches].filter(([name]) => /^ownerWindow-[\w-]+\.js$/.test(path.basename(name)));
  if (owners.length !== 1) throw new Error("Expected one T3 owner window module.");
  const [[name, js]] = owners;
  const requests = [...js.matchAll(
    /function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+)=[\w$]+\(\)\)\{if\(!\4\?\.closed\)return [\w$]+\(\4\)\.request\(\2,\3\)\}/g
  )];
  const bindings = [...js.matchAll(/\bexport\{([^}]+)\}/g)]
    .flatMap(([, list]) => list.split(",").map(entry => entry.split(" as ")))
    .filter(([local, exported]) => local === requests[0]?.[1] && /^[\w$]+$/.test(exported));
  if (requests.length !== 1 || bindings.length !== 1) throw new Error("Unsupported T3 confirmation dialog.");
  const url = JSON.stringify("/" + name.split(path.sep).join("/"));
  // The import map resolves this to the exact module and queue mounted by T3.
  const load = "()=>import(" + url + ").then(m=>m." + bindings[0][1] + ")";
  return "(" + installCloseConfirmation + ")(window,document.currentScript.dataset.deskBuild," + load + "," + language + ")";
}

module.exports = { closeScript };
