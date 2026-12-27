"use strict";

// T3 Beta 0.1.17's lightweight text-generation defaults. Match exact model
// IDs in the provider catalog and in the CLI helper, never the display name.
// Older lightweight IDs remain valid only for explicit pre-upgrade choices.
const models={
  codex:{driver:"codex",current:"gpt-6-luna",labels:{
    "gpt-6-luna":"GPT-6 Luna","gpt-5.6-luna":"GPT-5.6 Luna",
  }},
  claude:{driver:"claudeAgent",current:"claude-haiku-5-5",labels:{
    "claude-haiku-5-5":"Claude Haiku 5.5","claude-haiku-4-5":"Claude Haiku 4.5",
    "claude-haiku-4-5-20251001":"Claude Haiku 4.5",
  }},
};

function isTaskModel(provider,slug) {
  return typeof provider==="string" && Object.hasOwn(models,provider) && typeof slug==="string" && Object.hasOwn(models[provider].labels,slug);
}

function taskMode(value) {
  if (value==="follow") return value;
  // The old picker persisted {provider, model}. Keep its provider fixed,
  // but never run a flagship or interpret a missing field as opt-in.
  const fixed=typeof value==="string" ? value :
    typeof value?.model==="string" && value.model.trim() && value.provider;
  return fixed==="claude" || fixed==="codex" ? fixed : "off";
}

function taskModels(providers,local) {
  const drivers=new Map(),available=new Set();
  for (const p of providers) {
    if (!p?.instanceId || !p.enabled || p.installed===false || p.availability==="unavailable" ||
        ["error","disabled","unavailable"].includes(p.status) || p.auth?.status==="unauthenticated") continue;
    const provider=p.driver==="claudeAgent" ? "claude" : p.driver==="codex" ? "codex" : null;
    if (!provider) continue;
    drivers.set(p.instanceId,provider);
    // The organizer uses the default local CLI account only.
    if (p.instanceId!==models[provider].driver || p.modelsRetained || p.supportsTextGeneration===false) continue;
    for (const m of p.models || []) {
      if (isTaskModel(provider,m?.slug) && !m.disabled && !m.hidden && !m.isCustom && m.supportsTextGeneration!==false)
        available.add(m.slug);
    }
  }
  function resolve(value,instanceId) {
    const mode=taskMode(value);
    if (mode==="off") return {mode};
    if (!local) return {mode,paused:"local"};
    const provider=mode==="follow" ? drivers.get(instanceId) : mode;
    if (!provider) return {mode,paused:"provider"};
    const slug=isTaskModel(provider,value?.model) ? value.model : models[provider].current;
    const label=models[provider].labels[slug];
    if (!available.has(slug)) return {mode,paused:"model",label};
    return {mode,provider,model:slug,label};
  }
  return {resolve,key:JSON.stringify([local,[...drivers],[...available]])};
}

module.exports={taskMode,taskModels,isTaskModel};
