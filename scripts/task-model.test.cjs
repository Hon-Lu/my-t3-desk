"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { taskMode, taskModels, isTaskModel } = require("../src/theo/task-model.cjs");

const provider=(driver,...models)=>({driver,instanceId:driver,enabled:true,models:models.map(slug=>({slug}))});
const codex=provider("codex","gpt-6.3-astra","gpt-6-luna");
const claude=provider("claudeAgent","claude-opus-5-6","claude-haiku-5-5");

test("follow uses the Home instance driver while pins stay fixed",()=>{
  const {resolve}=taskModels([codex,claude,{...claude,instanceId:"office"}],true);
  assert.deepEqual(resolve("follow","codex"),{mode:"follow",provider:"codex",model:"gpt-6-luna",label:"GPT-6 Luna"});
  assert.deepEqual(resolve("follow","office"),{mode:"follow",provider:"claude",model:"claude-haiku-5-5",label:"Claude Haiku 5.5"});
  assert.equal(resolve("codex","claudeAgent").model,"gpt-6-luna");
  assert.equal(resolve("claude","codex").model,"claude-haiku-5-5");
  for(const id of [undefined,"other","claude"]) assert.equal(resolve("follow",id).paused,"provider");
  assert.equal(taskModels([codex,claude],false).resolve("codex","codex").paused,"local");
});

test("missing settings remain manual, old providers stay pinned, and flagship IDs cannot reach a CLI",()=>{
  const {resolve}=taskModels([codex,provider("claudeAgent","claude-haiku-4-5","claude-haiku-5-5")],true);
  for(const value of [undefined,null,"off","auto",{},false,{provider:"codex"},{provider:"codex",model:3},
    {provider:"claude",model:" "},{provider:"other",model:"unknown"}]) {
    assert.equal(taskMode(value),"off");
    assert.deepEqual(resolve(value,"codex"),{mode:"off"});
  }
  const old={provider:"claude",model:"claude-haiku-4-5"};
  assert.equal(resolve(old,"codex").model,old.model);
  assert.equal(resolve({provider:"codex",model:"gpt-6.3-astra"},"claudeAgent").model,"gpt-6-luna");
  assert.equal(resolve({provider:"claude",model:"opus"},"codex").model,"claude-haiku-5-5");
  for(const slug of ["gpt-6.3-astra","gpt-6-luna-latest","claude-haiku-5-5","constructor","__proto__",["gpt-6-luna"]])
    assert.equal(isTaskModel("codex",slug),false);
  assert.equal(isTaskModel(["codex"],"gpt-6-luna"),false);
});

test("unavailable, hidden, stale, custom or missing light models never cause a fallback",()=>{
  for(const change of [{enabled:false},{installed:false},{auth:{status:"unauthenticated"}},
    {availability:"unavailable"},{status:"error"},{modelsRetained:true},{supportsTextGeneration:false},
    {models:[{slug:"gpt-6.3-astra"},{slug:"gpt-5.6-luna"}]},{instanceId:"office"},
    ...[{disabled:true},{hidden:true},{isCustom:true},{supportsTextGeneration:false}]
      .map(m=>({models:[{slug:"gpt-6-luna",...m}]}))]) {
    const source={...codex,...change};
    const {resolve}=taskModels([source,claude],true);
    for(const mode of ["follow","codex"]) {
      const result=resolve(mode,source.instanceId);
      assert.ok(result.paused,JSON.stringify(change));
      assert.equal(result.model,undefined);
      assert.equal(result.provider,undefined);
    }
  }
});
