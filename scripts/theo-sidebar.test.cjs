"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { patchSidebar, patchDefaultProject, patchThreadAction } = require("./theo-sidebar.cjs");

const shelves =
  "function render(s){let h=(0,Z.useSyncExternalStore)(NX.subscribe,NX.getSnapshot);" +
  "return partition({threads:s,scopedProjectKeys:r,delegatedUnderParent:c,serverConfigs:i," +
  "connectedEnvironmentIds:a,optimisticDrop:o,workingShelfEnabled:m,sortActiveBySend:d!==null,clockKey:h})}";
const choose =
  "function pick(e,t,n,r=!0,i){let a=e.find(e=>e.archivedAt==null&&key(ref(e.environmentId,e.id))===n);" +
  "if(a)return ref(a.environmentId,a.id);if(!r)return null;let o=e.filter(e=>e.archivedAt==null);" +
  "return o.length?ref(o[0].environmentId,o[0].id):null}";
const action =
  "function target(e){return e.activeThread?ref(e.activeThread.environmentId,e.activeThread.projectId):" +
  "e.activeDraftThread?ref(e.activeDraftThread.environmentId,e.activeDraftThread.projectId):e.defaultProjectRef}";

function setup() {
  const events = new EventTarget();
  const local = {
    window: events,
    partition: input => input.threads,
    r: null, c: null, i: null, a: null, o: null, m: true, d: null,
    NX: { subscribe() {}, getSnapshot() {} },
    Z: { useSyncExternalStore(subscribe, snapshot) {
      if (subscribe !== local.NX.subscribe && !local.unsubscribe) {
        local.unsubscribe = subscribe(() => { local.result = local.render(local.threads); });
      }
      return snapshot();
    } },
    ref: (env, id) => env + "/" + id,
    key: value => value,
    myT3Home: {
      isActiveThread: (env, id) => env === "local" && id === local.current,
      isHomeProject: (env, id) => env === "local" && id === "managed",
    },
  };
  vm.runInNewContext([patchSidebar(shelves), patchDefaultProject(choose), patchThreadAction(action)].join("\n"), local);
  return local;
}

test("only the active Home leaves native shelves, including a settings-only disable and fresh start", () => {
  const ctx = setup();
  const a = { id: "home:a", environmentId: "local" };
  const b = { id: "home:b", environmentId: "local" };
  const peer = { id: a.id, environmentId: "peer" };
  const worker = { id: "home-launched:worker", environmentId: "local" };
  const threads = ctx.threads = Object.freeze([a, b, peer, worker]);
  ctx.current = a.id;
  assert.deepEqual(ctx.render(threads), [b, peer, worker]);
  ctx.current = b.id;
  ctx.window.dispatchEvent(new Event("my-t3-home-change"));
  assert.deepEqual(ctx.result, [a, peer, worker]);
  ctx.current = null;
  ctx.window.dispatchEvent(new Event("my-t3-home-change"));
  assert.equal(ctx.result, threads);
  ctx.unsubscribe();
  ctx.current = a.id;
  ctx.window.dispatchEvent(new Event("my-t3-home-change"));
  assert.equal(ctx.result, threads);
});

test("default project ignores Home for both last-used and fallback, respecting environment and readiness", () => {
  const ctx = setup();
  const home = { id: "managed", environmentId: "local" };
  const peer = { id: "managed", environmentId: "peer" };
  const app = { id: "app", environmentId: "local" };
  const projects = Object.freeze([home, app, peer]);
  assert.equal(ctx.pick(projects, [], "local/managed"), "local/app");
  assert.equal(ctx.pick(projects, [], "local/managed", false), null);
  assert.equal(ctx.pick(projects, [], "peer/managed", false), "peer/managed");
  assert.equal(ctx.pick([home], [], null), null);
  assert.equal(ctx.pick([home, { ...app, archivedAt: "now" }, peer], [], null), "peer/managed");
});

test("new local thread actions fall back for Home and drafts without redirecting ordinary threads", () => {
  const ctx = setup();
  const base = { defaultProjectRef: "local/app" };
  const home = { id: "home:old", projectId: "managed", environmentId: "local" };
  assert.equal(ctx.target({ ...base, activeThread: home }), "local/app");
  assert.equal(ctx.target({ ...base, activeDraftThread: { threadId: "home:a" } }), "local/app");
  assert.equal(ctx.target({ ...base, activeThread: { ...home, id: "legacy" } }), "local/app");
  assert.equal(ctx.target({ ...base, activeThread: { ...home, id: "work", environmentId: "peer" } }), "peer/managed");
  assert.equal(ctx.target({ ...base, activeDraftThread: { environmentId: "local", projectId: "other" } }), "local/other");
  assert.equal(ctx.target(base), "local/app");
});

test("unsupported or ambiguous chunks fail before output is written", () => {
  for (const [patch, js] of [[patchSidebar, shelves], [patchDefaultProject, choose], [patchThreadAction, action]]) {
    assert.throws(() => patch(""), /Unsupported T3 Home/);
    assert.throws(() => patch(js + js), /Unsupported T3 Home/);
    assert.throws(() => patch(patch(js)), /Unsupported T3 Home/);
  }
});
