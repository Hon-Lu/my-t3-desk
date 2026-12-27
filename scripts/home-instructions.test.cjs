"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {instructions,instructionDraft,ruleFiles}=require("../src/theo/rules.cjs");

const agents="AGENTS.md", claude="CLAUDE.md";
const fresh=instructions(null);
function workspace(text=fresh) {
  const disk={[agents]:text,[claude]:"@AGENTS.md\r\n"};
  const writes=[],reads=[];
  const state={active:true};
  const files=ruleFiles({
    cwd:"C:\\Home",alias:"C:/Home",files:{readFile:"read",writeFile:"write"},
    validate:()=>{if (!state.active) throw Error("unavailable");},
    conflict:name=>name+" changed.",
    overlay:f=>state.overlay?.(f),
    run:async(op,{cwd,relativePath,contents,allowMissing},reading)=>{
      assert.equal(cwd,"C:\\Home");
      if (op==="read") {
        assert.ok(reading && allowMissing);
        reads.push(relativePath);
        const result={exists:disk[relativePath]!=null,contents:disk[relativePath],...state.flags};
        state.onRead?.();
        return result;
      }
      assert.equal(op,"write");
      writes.push(relativePath);
      disk[relativePath]=contents;
      state.afterWrite?.();
    }
  });
  return {disk,files,writes,reads,state};
}

test("new Homes start with one editable Project Instructions heading outside managed rules",async()=>{
  const {disk,writes,files}=workspace(null);
  await files.setup(false);
  const base=fresh+"## Project Instructions\r\n";
  assert.equal(disk[agents],base);
  const {doc}=await files.load();
  assert.deepEqual(doc.keys,["after"]);
  assert.equal(doc.initial.after,"## Project Instructions\n");
  assert.equal(doc.serialize(doc.original),base);
  assert.equal(await files.refresh(),base);
  assert.deepEqual(writes,[agents]);
});

test("a blank or old starter is prefilled without writing until the user saves",async()=>{
  for (const line of [""," \n","## Your instructions","## Your instructions\n"]) {
    const base="\uFEFF"+fresh.replaceAll("\r\n","\n")+line;
    const {disk,writes,files}=workspace(base);
    const {doc}=await files.load();
    assert.equal(doc.initial.after,"## Project Instructions\n");
    assert.equal(doc.serialize(doc.original),base);
    assert.equal(disk[agents],base);
    assert.deepEqual(writes,[]);
    const draft={after:doc.initial.after+"工作方式\n\n## Project Notes\n- Test"};
    const saved=await files.save(base,draft);
    assert.equal(saved.text,base.slice(0,base.length-line.length)+draft.after);
    assert.equal(saved.initial.after,draft.after);
    assert.equal(await files.refresh(),saved.text);
    assert.deepEqual(writes,[agents]);
  }
});

test("custom sections on either side of Home never get an extra heading",()=>{
  for (const note of ["## Project Instructions\n我的規則","## Your instructions\nAlready edited",
    "## Notes","Plain text","---\ntitle: custom\n---"]) {
    for (const text of [fresh+note,note+"\n"+fresh,note+"\n"+fresh+note]) {
      const doc=instructionDraft(text);
      assert.deepEqual(doc.initial,doc.original);
      assert.equal(doc.serialize(doc.initial),text);
    }
  }
});

test("startup reads one file, updates only managed lines, then leaves a current Home untouched",async()=>{
  const before="\uFEFF## Notes\n  - 保持  \n\n",after="\t  # personal\nfinal";
  const expected=before+fresh.replaceAll("\r\n","\n")+after;
  const {disk,files,writes,reads}=workspace(expected.replace("t3_thread_launch","old"));
  assert.equal(await files.refresh(),expected);
  assert.deepEqual(writes,[agents]);
  reads.length=0;
  await files.refresh();
  assert.equal(disk[agents],expected);
  assert.deepEqual(writes,[agents]);
  assert.deepEqual(reads,[agents]);
});

test("no automatic append, creation or Claude import recovery without explicit consent",async()=>{
  for (const text of [null,"","# My guidelines\n"]) {
    const {disk,files,writes}=workspace(text);
    disk[claude]="team\n";
    assert.equal(await files.refresh(),null);
    const result=await files.load();
    assert.equal(result.doc,null);
    assert.ok(result.repair);
    assert.deepEqual(writes,[]);
    await files.setup(false);
    assert.deepEqual(writes,[]);
    await files.setup(true);
    assert.ok(disk[agents].startsWith(text || ""));
    assert.equal(disk[claude],"team\n@AGENTS.md\n");
    assert.equal((await files.load()).repair,false);
  }
});

test("markers must be unique, complete and on separate lines",async()=>{
  for (const value of [fresh+fresh,fresh.slice(18),fresh.slice(0,62),"my own text "+fresh,
      fresh.replace("<!-- t3-home:end -->","<!-- t3-home:en -->"),"<!-- t3-home:end -->\n"+fresh]) {
    const {files,writes}=workspace(value);
    await assert.rejects(files.refresh());
    await assert.rejects(files.setup(true));
    assert.deepEqual(writes,[]);
  }
});

test("editor preserves BOM, line endings, untouched content and the exact source preview",async()=>{
  for (const nl of ["\r\n","\n"]) {
    const base="\uFEFF"+fresh.replaceAll("\r\n",nl)+"## Notes"+nl+nl;
    const {disk,files,writes}=workspace(base);
    const {doc}=await files.load();
    assert.deepEqual(doc.keys,["after"]);
    assert.equal(doc.serialize(doc.original),base);
    const draft={after:"## A\n\n- 測試\n\n### B"};
    const preview=doc.serialize(draft);
    const result=await files.save(base,draft);
    assert.equal(result.text,preview);
    assert.equal(disk[agents],preview);
    assert.equal(preview,"\uFEFF"+fresh.replaceAll("\r\n",nl)+draft.after.replaceAll("\n",nl));
    assert.deepEqual(writes,[agents]);
    assert.equal(result.serialize(result.original),preview);
  }
});

test("earlier Homes can have personal text on either side of the block",()=>{
  const legacy="\uFEFF# Older\r\n\r\n"+fresh;
  const a=instructionDraft(legacy);
  assert.deepEqual(a.keys,["before"]);
  assert.equal(a.serialize({before:"# Changed"}),legacy.replace("Older","Changed"));
  const b=instructionDraft(legacy+"## After\n\n  text  ");
  assert.deepEqual(b.keys,["before","after"]);
  assert.equal(b.serialize({...b.original,after:"## Updated"}),legacy+"## Updated");
  assert.equal(b.serialize({...b.original,before:""}),"\uFEFF"+fresh+"## After\n\n  text  ");
});

test("the editor rejects marker injection, NUL and notes that would be truncated on reload",async()=>{
  const {files,writes}=workspace();
  for (const value of ["test\n<!-- t3-home:end -->","<!--t3-home:start -->","# A\0B","漢".repeat(350000)]) {
    await assert.rejects(files.save(fresh,{after:value}));
  }
  assert.deepEqual(writes,[]);
});

test("native unsaved edits and unsafe read results block writes even when T3 uses another separator",async()=>{
  const {files,state,writes}=workspace();
  state.overlay=f=>f.cwd==="C:/Home" ? {data:{contents:""},saved:false} : null;
  await assert.rejects(files.save(fresh,{after:"a"}),/Save your changes/);
  state.overlay=()=>({data:{contents:"saved"},saved:true});
  for (const flags of [{truncated:true},{readOnly:true},{contents:undefined}]) {
    state.flags=flags;
    await assert.rejects(files.save(fresh,{after:"test"}),/safely read/);
  }
  assert.deepEqual(writes,[]);
  state.flags={};
  await files.save(fresh,{after:"test"});
  assert.deepEqual(writes,[agents]);
});

test("a changed file, a new editor draft or a removed Home cancels a queued write",async()=>{
  const {files,disk,writes,state}=workspace();
  const {doc}=await files.load();
  disk[agents]+="external";
  await assert.rejects(files.save(doc.text,{after:"mine"}),/changed/);
  assert.equal(disk[agents],fresh+"external");
  disk[agents]=fresh.replace("t3_thread_launch","old");
  state.onRead=()=>{disk[agents]+="external";};
  await assert.rejects(files.refresh(),/changed/);
  disk[agents]=fresh;
  state.onRead=()=>{state.overlay=()=>({data:{contents:"unsaved"}});};
  await assert.rejects(files.save(fresh,{after:"mine"}),/Save your changes/);
  state.overlay=null;
  state.onRead=()=>{state.active=false;};
  await assert.rejects(files.save(fresh,{after:"mine"}),/unavailable/);
  assert.deepEqual(writes,[]);
});

test("a failed write verification does not claim success or retry the write",async()=>{
  const {files,disk,writes,state}=workspace();
  state.afterWrite=()=>{disk[agents]="external";};
  await assert.rejects(files.save(fresh,{after:"mine"}),/changed/);
  assert.equal(disk[agents],"external");
  assert.deepEqual(writes,[agents]);
});

test("mixed endings do not cause a second sync or change neighboring personal lines",async()=>{
  const {disk,files,writes}=workspace("# Note\nBody\r\nThird\r\nLast\n");
  await files.setup(true);
  const initial=disk[agents];
  const {doc}=await files.load();
  assert.equal(disk[agents],initial);
  assert.deepEqual(writes,[agents]);
  assert.equal(doc.serialize({before:doc.original.before.replace("Body","New")}),initial.replace("Body","New"));
});
