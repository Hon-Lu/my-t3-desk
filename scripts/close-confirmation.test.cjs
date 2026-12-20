"use strict";

const assert = require("node:assert/strict");
const { setImmediate: settle } = require("node:timers/promises");
const test = require("node:test");
const { closeScript } = require("./close-confirmation.cjs");
const { installCloseConfirmation } = require("../src/close-confirmation.cjs");
const { language } = require("../src/agents/locale.cjs");

function fixture(overrides = {}, load) {
  const events = new Map();
  const prompts = [];
  const calls = [];
  const listen = (name, fn) => events.set(name, fn);
  const view = {
    desktopBridge: { getClientPlatform: () => "win32" },
    document: { documentElement: { lang: "en" } },
    navigation: { addEventListener: listen },
    location: { reload: () => calls.push("reload") },
    addEventListener: listen,
    setTimeout() {},
    close: () => calls.push("close"),
    async fetch(url) {
      calls.push(url);
      return new Response('<head><script data-desk-build="current"></script></head>');
    },
  };
  view.top = view;
  Object.assign(view, overrides);
  const confirm = (message, options, owner) => {
    const { promise, resolve } = Promise.withResolvers();
    prompts.push({ message, options, owner, resolve });
    return promise;
  };
  installCloseConfirmation(view, "current", load ?? (async () => confirm), language);
  const send = (name, event) => events.get(name)?.(event);
  function blocked() {
    const event = { preventDefault() { this.prevented = true; } };
    send("beforeunload", event);
    return event.prevented === true && event.returnValue === false;
  }
  return { view, events, calls, prompts, blocked, send };
}

test("resolve the native dialog export from T3, never guess a renamed or ambiguous handler", () => {
  const fn = "function x$(a,b,c=w()){if(!c?.closed)return queue(c).request(a,b)}";
  const bind = code => closeScript(new Map([["assets/ownerWindow-42.js", code]]));
  const script = bind(fn + "export{a as b,x$ as D2};");
  assert.match(script, /import\("\/assets\/ownerWindow-42\.js"\)\.then\(m=>m\.D2\)/);
  assert.throws(() => bind(fn + "import{a as b,x$ as D2}from'./other.js';"), /confirmation dialog/);
  assert.throws(() => bind(fn + fn + "export{x$ as D2};"), /confirmation dialog/);
});

test("only the main Windows desktop window registers the guard", () => {
  for (const overrides of [{ desktopBridge: undefined }, { desktopBridge: { getClientPlatform: () => "darwin" } },
    { top: {} }, { opener: {} }]) {
    assert.equal(fixture(overrides).events.size, 0);
  }
});

test("repeated close asks once in the main window, defaults to Cancel and grants one exit", async () => {
  const { view, calls, prompts, blocked } = fixture();
  assert.deepEqual(calls, []);
  assert.equal(blocked(), true);
  assert.equal(blocked(), true);
  await settle();
  assert.deepEqual(calls, ["/index.html"]);
  assert.equal(prompts[0].owner, view);
  assert.deepEqual(prompts[0].options, { variant: "destructive", initialFocus: "cancel" });
  assert.match(prompts[0].message, /^Quit T3 Code\?\n.*agents and terminal processes/);
  assert.equal(blocked(), true);
  prompts[0].resolve(false);
  await settle();
  assert.equal(prompts.length, 1);
  assert.ok(!calls.includes("close"));
  view.document.documentElement.lang = "zh-CN";
  assert.equal(blocked(), true);
  await settle();
  assert.match(prompts[1].message, /^退出 T3 Code？\n/);
  prompts[1].resolve(true);
  await settle();
  assert.equal(calls.at(-1), "close");
  assert.equal(blocked(), false);
  assert.equal(blocked(), true);
});

test("a replaced build reloads, an unreadable entry still requires confirmation", async () => {
  const { view, blocked, calls, prompts } = fixture();
  view.fetch = async () => new Response('<head><script data-desk-build="next"></script></head>');
  assert.equal(blocked(), true);
  await settle();
  assert.deepEqual(calls, ["reload"]);
  assert.equal(prompts.length, 0);
  view.fetch = async () => { throw new Error("offline"); };
  assert.equal(blocked(), true);
  await settle();
  assert.equal(prompts.length, 1);
  assert.deepEqual(calls, ["reload"]);
});

test("SPA changes cannot disable X and a renderer reload bypass lasts one call stack", async () => {
  const { send, blocked } = fixture();
  send("navigate", { navigationType: "reload" });
  assert.equal(blocked(), false);
  await settle();
  send("navigate", { navigationType: "push", destination: { sameDocument: false } });
  assert.equal(blocked(), false);
  await settle();
  send("navigate", { navigationType: "push", destination: { sameDocument: true } });
  assert.equal(blocked(), true);
});

test("a menu reload passes, closing after dismissing the menu still asks", async () => {
  const { send, blocked, prompts, view } = fixture();
  let active = false;
  view.document.body = { append() {} };
  view.document.createElement = () => ({
    contentWindow: { navigator: { userActivation: { get hasBeenActive() { return active; } } } },
    remove() {},
  });
  send("keydown", { isTrusted: true, code: "KeyR", ctrlKey: true });
  assert.equal(blocked(), false);
  send("keydown", { isTrusted: true, key: "Alt" });
  active = true;
  assert.equal(blocked(), true);
  await settle();
  assert.equal(prompts.length, 1);
});

test("updating the frontend can reload even with a pending confirmation", async () => {
  const { view, blocked, calls, prompts } = fixture();
  assert.equal(blocked(), true);
  await settle();
  view.fetch = async () => new Response("<head><title>Bundled T3</title></head>");
  assert.equal(blocked(), true);
  await settle();
  assert.equal(calls.at(-1), "reload");
  assert.equal(prompts.length, 1);
  prompts[0].resolve(false);
  await settle();
  assert.ok(!calls.includes("close"));
});

test("startup without a mounted T3 host still prompts, including before a previous close event fires", async () => {
  const { view, blocked, calls } = fixture({}, async () => () => undefined);
  const mounted = new Set();
  view.document.body = { append: el => mounted.add(el) };
  view.document.createElement = tag => {
    assert.equal(tag, "dialog");
    const cancel = {}, quit = {};
    return {
      setAttribute() {},
      querySelector: selector => selector === "[autofocus]" ? cancel : quit,
      showModal() { this.open = true; },
      close() { this.open = false; },
      remove() { mounted.delete(this); },
      cancel, quit,
    };
  };
  assert.equal(blocked(), true);
  await settle();
  const [first] = mounted;
  assert.equal(first.open, true);
  first.cancel.onclick();
  assert.equal(blocked(), true);
  await settle();
  first.onclose();
  const [second] = mounted;
  assert.equal(second.open, true);
  assert.ok(!calls.includes("close"));
  second.quit.onclick();
  assert.equal(calls.at(-1), "close");
});
