const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { composerLimit, createComposerUsage } = require("../src/composer-usage.cjs");
const { patchChatView } = require("./agents.cjs");
const { patchComposerUsage } = require("./composer-usage.cjs");

const five = { kind: "session", id: "primary", windowDurationMins: 300 };
const week = { kind: "weekly", id: "secondary", windowDurationMins: 10080 };
function group(...windows) {
  const limits = windows.map(([window, displayed]) => ({ reading: { window, displayed } }));
  return { limits, weeklyLimits: limits.filter(({ reading }) => reading.window.kind === "weekly") };
}

test("prefer 5h even when the weekly group is first or the session is exhausted", () => {
  const reading = composerLimit([group([week, 65]), group([five, 0])]);
  assert.equal(reading.label, "5h");
  assert.equal(reading.displayed, 0);
});

test("use T3's displayed percentage and general weekly limit for weekly-only plans", () => {
  const weekly = group([week, 65]);
  assert.equal(composerLimit([weekly]).label, "7d");
  assert.equal(composerLimit([weekly]).displayed, 65);
  assert.equal(composerLimit([{ ...weekly, weeklyLimits: [] }]), undefined);
  const pooled = { members: [{ window: five }], usedPercent: 80 };
  assert.equal(composerLimit([group([pooled, 20])]).displayed, 20);
  assert.equal(composerLimit([group([pooled, 80])]).displayed, 80);
});

test("do not invent a 5h or 7d label for missing or unrelated limits", () => {
  assert.equal(composerLimit([]), undefined);
  const other = group([{ ...five, windowDurationMins: 180 }, 42], [{ kind: "monthly" }, 55]);
  assert.equal(composerLimit([other]), undefined);
  assert.equal(composerLimit([other, group([week, 80])]).label, "7d");
  assert.equal(composerLimit([group([{ id: "five_hour" }, 50])]).label, "5h");
});

test("keep the trigger in an empty draft and use the model picker's account", () => {
  const snapshot = { instanceId: "claudeAgent" };
  const picker = {
    environmentId: "local", selectedInstanceId: snapshot.instanceId, selectedModel: "haiku",
    providerInstanceEntries: [{ snapshot }], composerControlsHidden: false,
  };
  let scope = null;
  const React = {
    createContext: () => ({}), useContext: () => scope, useId: () => "id", useRef: () => ({}),
    createElement: (type, props, ...children) => ({ type, props, children }),
  };
  const { Indicator } = createComposerUsage(React, "root", "button", "panel", "usage", "context", composerLimit);
  const draft = Indicator({ picker });
  assert.deepEqual(draft.props.providers, [snapshot]);
  const empty = draft.props.renderComposerSummary([], false, false);
  assert.equal(empty.children[0].props["aria-label"], "Usage not reported yet");
  assert.equal(empty.children[0].props.disabled, false);
  assert.equal(empty.children[1].children[0].children[0], "Usage not reported yet");
  scope = { providerInstanceId: "codex", model: "gpt", providers: [snapshot] };
  const active = Indicator({ picker });
  assert.equal(active.props.providerInstanceId, "claudeAgent");
  assert.equal(active.props.model, "haiku");
  const ready = active.props.renderComposerSummary([group([five, 25], [week, 70])], false, true);
  assert.equal(ready.children[0].props["aria-label"], "5h 25% left");
  assert.equal(ready.children[1].children[2].type, "usage");
  globalThis.document = {documentElement:{lang:"zh"}};
  try {
    const chinese = active.props.renderComposerSummary([group([five, 25])], false, true);
    assert.equal(chinese.children[0].props["aria-label"], "5h 剩余 25%");
  } finally {
    delete globalThis.document;
  }
});

// Exercise the bridge with local names different from the installed client.
const bundle = [
  'function Limits(p){let ref=(0,R.useRef)(null),g=Object.entries({}).map(x=>({reading:read(x,t,used),weeklyLimits:[]}));',
  'if(!available&&quotas.length===0)return null;',
  'return {open:!(saved[key]??!!week),onOpenChange:toggle,headingId:`thread-details-usage-heading`}}',
  'function Tokens(t){return {headingId:`thread-details-context-heading`}}',
  'function card(){return {usage:v.usage?(0,J.jsx)(Limits,{...p.usage,environmentId:p.environmentId}):null,',
  'context:v.context&&p.usage.contextWindow?(0,J.jsx)(Tokens,{usage:p.usage.contextWindow}):null}}',
  'function objective(){return {title:(0,J.jsxs)(Root,{children:[(0,J.jsxs)(Trigger,{openOnHover:!0,children:text}),',
  '(0,J.jsx)(Popup,{side:`top`,width:`md`,padding:`compact`,"aria-label":tr(m(`Goal objective`))})]})}}',
  'function controls(c){let {selectedInstanceId:si,selectedModel:sm,composerControlsHidden:h,restingHiddenBlockCount:b}=c;',
  'return disabled?(0,J.jsx)(Unavailable,{"data-chat-provider-unavailable":`true`,children:text}):',
  '(0,J.jsxs)(J.Fragment,{children:[picker,(0,J.jsxs)(J.Fragment,{children:[make({"data-resting-block":key})]})]})}',
  'function chat(){let dlg=[(0,J.jsx)(Card,{usage:{providerInstanceId:pid,model:m,providers:list,',
  'sources:config?.usageLimitSources??empty,contextWindow:ctx},taskList:tasks}),(0,J.jsx)(Host,{threadKey:thread,environmentId:env,cwd})];',
  'return(0,J.jsx)(Parent,{checkpointScopes:data?.checkpointScopes,children:children})}function end(){}',
].join("");

test("one ChatView renders native skill suggestions, selection, model limits and thread context together", () => {
  const catalogs = [
    'function menu(p,cwd,env){let x,s=p?.snapshot??null,a=s?skills(s,cwd):empty,b;',
    'return {environmentId:env,gitCwd:cwd,instanceId:p.id,rows:a}}',
    'function mentions(s,cwd,env){let m=store.skillMentionsAtom(env).value,r=s?skills(s,cwd,m):empty;return r}',
  ].join("");
  const js = patchChatView(bundle + catalogs, "main-fixture.js");
  const [header, ...body] = js.split("\n");
  assert.equal(header, 'import{myT3Agents as myT3SkillOwner}from"./main-fixture.js";');
  const calls = [];
  const snapshot = { driver: "codex" }, cwd = "C:/Home", env = "local";
  const ctx = { usedTokens: 6664, usedPercentage: 83.3, maxTokens: 8000 };
  let scope;
  const jsx = (type, props) => ({ type, props });
  const { menu, mentions, chat, controls } = vm.runInNewContext(body.join("\n") + "\n({menu,mentions,chat,controls})", {
    myT3SkillOwner: { catalog(...args) { calls.push(args); return "project skills"; } },
    store: { skillMentionsAtom: () => ({ value: [] }) }, skills: () => "native",
    R: { createContext: () => ({}), useContext: () => scope, useId: () => "test", useRef: () => ({}),
      createElement: (type, props, ...children) => ({ type, props, children }) },
    J: { jsx, jsxs: jsx }, Trigger: "trigger", Root: "popover", Popup: "panel",
    Card: "card", Host: "host", Parent: "parent", pid: "codex", m: "model", list: [snapshot],
    config: null, empty: [], ctx, tasks: [], thread: "one", env, cwd, children: [], data: null,
    disabled: false, picker: "picker", make: () => null, key: "key",
  });
  assert.equal(menu({ snapshot }, cwd, env).rows, "project skills");
  assert.equal(mentions(snapshot, cwd, env), "project skills");
  assert.deepEqual(calls, Array(2).fill(["native", snapshot, cwd, env]));

  scope = chat().props.children.props.value;
  const [indicator, picker] = controls({ selectedInstanceId: "codex", selectedModel: "model" }).props.children;
  assert.equal(picker, "picker");
  const { renderComposerSummary } = indicator.type(indicator.props).props;
  for (const [window, label] of [[five, "5h"], [week, "7d"]]) {
    const [button, popup] = renderComposerSummary([group([window, 24])], false, true).children;
    assert.equal(button.props["aria-label"], "Context 83% used · " + label + " 24% left");
    const [ring, quota] = button.children;
    assert.equal(ring.children[1].props.strokeDasharray, "83 100");
    assert.equal(quota.children.map(c => c.children?.join("") ?? c).join(""), label + " 24%");
    assert.equal(popup.children[1].props.usage, ctx);
    assert.equal(popup.children[2].props.model, "model");
  }
  assert.throws(() => patchChatView(bundle, "main.js"), /skill catalog/);
  assert.throws(() => patchChatView(bundle + catalogs.replace("skillMentionsAtom", "missing"), "main.js"), /skill mentions/);
});

test("wire native readings, popup sections and the per-thread scope without fixed bundle aliases", () => {
  const js = patchComposerUsage(bundle);
  new vm.Script(js);
  assert.match(js, /myT3Usage\.wrap\(children,env,thread,\{providerInstanceId:pid/);
  assert.match(js, /myT3Usage\.Indicator,\{picker:c\}\),picker/);
  assert.match(js, /p\.renderComposerSummary\(g,used,!!available\|\|quotas\.length>0\)/);
  assert.match(js, /\(R,Root,Trigger,Popup,Limits,Tokens,/);
  assert.throws(() => patchComposerUsage(js), /already patched/);
});

test("Beta uses the details working directory to resolve the catalog for this thread", () => {
  const beta = bundle.replace("environmentId:p.environmentId", "environmentId:p.environmentId,cwd:p.gitCwd")
    .replace("Card,{usage:", "Card,{gitCwd:workspace,usage:")
    .replace("providers:list,", "");
  const patched = patchComposerUsage(beta);
  new vm.Script(patched);
  assert.ok(patched.includes("myT3Usage.wrap(children,env,thread,{cwd:workspace,providerInstanceId:pid,model:m,sources:"));
  assert.throws(() => patchComposerUsage(beta.replace("gitCwd:workspace,", "")), /working directory/);
  assert.throws(() => patchComposerUsage(beta.replace("sources:config", "providers:list,sources:config")), /catalog/);
});

test("reject ambiguous or incomplete builds before publishing", () => {
  for (const js of ["", bundle + bundle, bundle.replace("weeklyLimits:", "other:"),
    bundle.replace("thread-details-context-heading", "missing")]) {
    assert.throws(() => patchComposerUsage(js), /Unsupported T3 ChatView/);
  }
});
