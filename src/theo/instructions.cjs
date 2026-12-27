"use strict";

// Keep each Home's draft in the renderer only. A settings redraw (e.g. a
// watch count changing) must not replace the focused textarea or its undo stack.
function createEditors(withRules,tr) {
  const cache=new Map();
  function mount(h,zh) {
    let view=cache.get(h.threadId);
    if (!view || (!view.pending() && (view.zh!==zh || !view.root.isConnected))) {
      view=editor(h,zh,withRules,tr);
      cache.set(h.threadId,view);
    } else if (!view.root.isConnected) view.root.open=false;
    return view.root;
  }
  function prune(homes) {
    for (const id of cache.keys()) if (!homes.some(h=>h.threadId===id)) cache.delete(id);
  }
  function checkDraft(h) {
    if (cache.get(h.threadId)?.pending())
      throw Error(tr("Finish saving or discard your Home instructions first.","请先保存或放弃 Home 指令的修改。"));
  }
  return {mount,prune,checkDraft};
}

function node(tag,cls,text) {
  const n=document.createElement(tag);
  n.className="mth-"+cls;
  if (text!=null) n.textContent=text;
  return n;
}

// Show the section hierarchy without interpreting HTML, remote images or links.
// Use a single text node for unusually large notes.
function outline(text) {
  const body=node("div","outline");
  if (text.length>64000) {
    body.textContent=text;
    return body;
  }
  let fenced=false, last=0;
  for (const match of text.matchAll(/^(#{1,6}[ \t]+|`{3,}|~{3,}|[-*] )([^\r\n]*)/gm)) {
    const [line,mark,label]=match;
    if (/^[`~]/.test(mark)) { fenced=!fenced; continue; }
    if (fenced) continue;
    if (match.index>last) body.append(text.slice(last,match.index));
    if (mark.startsWith("#")) {
      const title=node("strong","outline-title",label);
      title.dataset.level=mark.trim().length;
      body.append(title);
    } else body.append("• "+label);
    last=match.index+line.length;
  }
  body.append(text.slice(last));
  return body;
}

function editor(home,zh,withRules,t) {
  const root=node("details","instructions");
  const title=t("Home instructions","Home 指令");
  const summary=node("summary","settings-label",title);
  const hint=node("span","instruction-hint");
  summary.append(hint);
  root.append(summary);
  const columns=node("div","instruction-grid"), left=node("div","instruction-pane"), right=node("div","instruction-pane");
  const preview=node("div","preview");
  preview.tabIndex=0;
  preview.setAttribute("role","region");
  preview.setAttribute("aria-label",t("AGENTS.md preview","AGENTS.md 预览"));
  const fields=node("div","drafts");
  const status=node("span","instruction-status");
  status.setAttribute("role","status");
  let doc,repair=false,busy=false,error="",message="",discard=false,raw=false,expanded=false;
  let inputs={},lastField;
  const dirty=()=>!!doc && doc.keys.some(k=>inputs[k].value!==inputs[k].defaultValue);
  function button(label,handler,cls) {
    const b=node("button",cls,label);
    b.type="button";
    b.onclick=handler;
    return b;
  }
  function icon(label,d,click) {
    const b=button("",click,"instruction-tool");
    b.title=label;
    b.setAttribute("aria-label",label);
    b.innerHTML='<svg viewBox="0 0 20 20" aria-hidden="true"><path d="'+d+'"/></svg>';
    return b;
  }
  const heading=icon(t("Insert heading","插入标题"),"M4 4v12M13 4v12M4 10h9M16 8h2m-1-1v2",()=>prefix("## "));
  const list=icon(t("Insert list","插入列表"),"M3 5h.5M3 10h.5M3 15h.5M7 5h10M7 10h10M7 15h10",()=>prefix("- "));
  const source=icon(t("Show full source","查看完整原文"),"M6 6l-4 4 4 4M14 6l4 4-4 4M12 3L8 17",()=>{
    raw=!raw;
    source.setAttribute("aria-pressed",String(raw));
    preview.scrollTop=0;
    paint();
  });
  source.setAttribute("aria-pressed","false");
  const save=button(t("Save","保存"),commit,"settings-button");
  save.classList.add("mth-settings-primary","mth-save");
  save.title=t("Save (Ctrl+S)","保存 (Ctrl+S)");
  const reload=button("",()=>{
    if (dirty() && !discard) {discard=true;update();return;}
    load();
  },"settings-button");
  reload.classList.add("mth-reset");
  const restore=button(t("Add missing rules","补齐缺少的规则"),()=>load(true),"settings-button");
  const bar=node("div","instruction-bar"), label=node("div","instruction-bar");
  bar.append(node("span","instruction-file",t("Edit","编辑")),heading,list);
  label.append(node("span","instruction-file","AGENTS.md"),node("span","preview-label",t("Preview","预览")),source);
  left.append(bar,fields);
  right.append(label,preview);
  columns.append(left,right);
  const footer=node("div","instruction-actions");
  footer.append(status,restore,reload,save);

  function prefix(mark) {
    const el=lastField;
    if (!el || busy) return;
    const start=el.selectionStart,end=el.selectionEnd;
    const from=start ? el.value.lastIndexOf("\n",start-1)+1 : 0;
    const selected=el.value.slice(from,end);
    el.focus();
    el.setSelectionRange(from,end);
    const text=mark+selected.replace(/\n(?!$)/g,"\n"+mark);
    // Chromium's editing command preserves native Ctrl+Z.
    if (!document.execCommand("insertText",false,text)) {
      el.setRangeText(text,from,end,"end");
      changed();
    }
  }
  const draft=()=>Object.fromEntries(doc.keys.map(k=>[k,inputs[k].value]));
  function paint() {
    if (!doc) { preview.replaceChildren(); return; }
    const {before,block,after}=doc.compose(draft());
    const scroll=preview.scrollTop;
    if (raw) preview.replaceChildren(node("pre","instruction-source",before+block+after));
    else {
      const details=node("details","managed");
      details.open=expanded;
      details.ontoggle=()=>{if (details.parentNode===preview) expanded=details.open;};
      details.append(node("summary","managed-summary",t("Home · Built-in rules","Home · 内置规则")),
        node("pre","instruction-source",block));
      preview.replaceChildren(details);
      if (before.trim()) preview.prepend(outline(before.trimEnd()));
      if (after.trim()) preview.append(outline(after.replace(/^(?:[ \t]*\r?\n){0,2}/,"")));
    }
    preview.scrollTop=scroll;
  }
  function update() {
    const edited=dirty();
    heading.disabled=list.disabled=!doc || busy;
    source.disabled=!doc || !!error;
    for (const input of Object.values(inputs)) input.readOnly=busy;
    save.disabled=busy || !edited || !!error;
    save.hidden=!doc;
    restore.hidden=!repair;
    restore.disabled=busy || edited;
    reload.hidden=!edited && !error;
    reload.disabled=busy;
    reload.textContent=discard ? t("Discard and reload","放弃修改并重新载入") :
      edited ? error ? t("Reload…","重新载入…") : t("Discard","放弃修改") : t("Retry","重试");
    root.classList.toggle("mth-no-doc",!doc);
    hint.textContent=error || repair ? t("Needs attention","请检查") : edited ? t("Unsaved changes","尚未保存") : "";
    status.dataset.error=!!error;
    status.textContent=message || (discard ? t("Discard your draft?","放弃未保存的修改？") : error) || (
      edited ? t("Unsaved changes","尚未保存") :
      repair ? t("Missing Home rules or Claude import. Add them to existing files?","缺少 Home 规则或 Claude 引用，是否追加到已有文件？") :
      t("Shared by Claude and Codex. Built-in rules update automatically.","Claude 和 Codex 共用，内置规则自动更新。"));
  }
  function changed() {
    message="";error="";discard=false;
    try { paint(); } catch {
      preview.replaceChildren();
      error=t("Remove the reserved Home marker or invalid character.","请移除保留的 Home 标记或无效字符。");
    }
    update();
  }
  function fill() {
    fields.replaceChildren();
    inputs={};lastField=null;
    for (const k of doc?.keys || []) {
      const input=node("textarea","instruction-input");
      const label=doc.keys.length===1 ? title : k==="before" ?
        t("Before built-in rules","内置规则之前") : t("After built-in rules","内置规则之后");
      input.setAttribute("aria-label",label);
      input.placeholder=doc.keys.length>1 ? label : t("How should this Home work?\n\nUse ## to start a new section.",
        "你希望这个 Home 如何工作？\n\n使用 ## 添加新章节。");
      input.spellcheck=false;
      input.defaultValue=doc.initial[k];
      if (doc.starter) input.setSelectionRange(input.value.length,input.value.length);
      input.oninput=changed;
      input.onscroll=()=>{
        if (raw || expanded || doc.keys.length!==1) return;
        const range=input.scrollHeight-input.clientHeight;
        if (range>0) preview.scrollTop=input.scrollTop/range*(preview.scrollHeight-preview.clientHeight);
      };
      input.onfocus=()=>{lastField=input;};
      input.onkeydown=e=>{
        if (!e.isComposing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase()==="s") {
          e.preventDefault();e.stopPropagation();
          if (!save.disabled) commit();
        }
      };
      fields.append(input);inputs[k]=input;lastField=input;
    }
    paint();
  }
  async function load(append=false) {
    if (busy) return;
    busy=true;discard=false;
    message=t("Loading…","正在载入…");
    update();
    try {
      const data=await withRules(home,async rules=>{
        if (append) await rules.setup(true);
        return rules.load();
      });
      ({doc,repair}=data);
      error="";
      fill();
    } catch(e) { error=e.message; }
    finally { busy=false;message="";update(); }
  }
  async function commit() {
    if (save.disabled || busy) return;
    busy=true;discard=false;message=t("Saving…","正在保存…");update();
    try {
      const next=await withRules(home,rules=>rules.save(doc.text,draft()));
      const same=next.keys.join()===doc.keys.join();
      doc=next;
      if (!same) fill();
      else {
        for (const k of doc.keys) {
          const input=inputs[k];
          if (input.value!==doc.original[k]) input.value=doc.original[k];
          input.defaultValue=doc.original[k];
        }
        paint();
      }
      message=t("Saved","已保存");
    } catch(e) {message="";error=e.message;}
    finally {busy=false;update();}
  }
  // Only read on first expansion. Keep the same fields and undo history on collapse.
  root.ontoggle=()=>{
    if (!root.open || columns.parentNode) return;
    root.append(columns,footer);
    load();
  };
  return {root,zh,pending:()=>busy || dirty()};
}

module.exports={createEditors};
