"use strict";

const assert=require("node:assert/strict");
const {execFileSync}=require("node:child_process");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const test=require("node:test");
const {pathToFileURL}=require("node:url");
const {styles}=require("./theo.cjs");

function checkRows(t,source,checks) {
  const chromium=[
    process.env.MY_T3_TEST_CHROMIUM,
    process.env.ProgramFiles && path.join(process.env.ProgramFiles,"Google/Chrome/Application/chrome.exe"),
    process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"],"Microsoft/Edge/Application/msedge.exe"),
  ].find(file=>file && fs.existsSync(file));
  if (!chromium) return t.skip("Set MY_T3_TEST_CHROMIUM to run the Home rows check.");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"desk-rows-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  const file=path.join(dir,"check.html");
  const read=name=>fs.readFileSync(path.join(__dirname,"../src",name),"utf8");
  fs.writeFileSync(file, `<!doctype html><meta charset="utf-8">
    <style>*{box-sizing:border-box}button{border:none;padding:0;background:none}
      aside{display:flex;flex-direction:column}${read("codex.css")}${styles()}</style>
    <aside data-app-sidebar></aside><main></main><output></output>
    <script>const module={};${read(source)}</script>
    <script>
    const output=document.querySelector("output");
    (async()=>{try {
      const check=(ok,label)=>{if (!ok) throw Error(label);};
${checks}
      output.textContent="ok";
    } catch (error) { output.textContent=error.message; }})();
    </script>`);
  const html=execFileSync(chromium,[
    "--headless=new","--disable-gpu","--disable-background-networking","--disable-sync",
    "--no-first-run","--no-default-browser-check","--user-data-dir="+path.join(dir,"profile"),
    "--dump-dom",pathToFileURL(file).href,
  ],{windowsHide:true,encoding:"utf8",stdio:["ignore","pipe","ignore"],timeout:20000});
  assert.equal(html.match(/<output>(.*?)<\/output>/)?.[1],"ok");
}

test("Home shortcuts keep names, status, focus and settings scoped to each sidebar row", t=>{
  checkRows(t,"theo/home.cjs",`
      const calls=[], sidebar=document.querySelector("aside");
      const {element,render}=createHomeRows(async h=>calls.push("open "+h.threadId),
        async h=>calls.push("settings "+h.threadId),en=>en);
      sidebar.append(element);
      const a={id:"a",threadId:"home:a",name:"Home"};
      const b={id:"b",threadId:"home:b",name:"專案 <b>Agent</b> "+"Long name ".repeat(4)};
      const rows=()=>[...element.querySelectorAll(".mth-entry")];
      const active=h=>h.id==="a" ? {runtime:{activeRunId:"running"}} : {hasPendingUserInput:true};
      render([a,b],b,a,active);
      const [first,second]=rows();
      check(rows().length===2 && !element.querySelector("select"),"one row per Home");
      check(first.dataset.status==="busy" && second.dataset.status==="input","separate indicators");
      check(!first.querySelector('[aria-current="page"]') &&
        second.querySelector('.mth-open[aria-current="page"]'),"highlight only the open Home");
      const open=first.querySelector(".mth-open"), settings=second.querySelector(".mth-gear");
      check(open.querySelector("svg") && second.textContent.includes(b.name) && !second.querySelector("b"),"plain names");
      settings.focus();
      check(document.activeElement===settings && getComputedStyle(settings).visibility!=="hidden","keyboard settings");
      for (const width of [220,380]) {
        sidebar.style.width=width+"px";
        const box=sidebar.getBoundingClientRect(), gear=settings.getBoundingClientRect();
        check(first.getBoundingClientRect().bottom<=second.getBoundingClientRect().top,"vertical shortcuts");
        check(sidebar.scrollWidth<=width+1 && gear.right<=box.right+1 && gear.width>0 &&
          gear.left>=second.querySelector(".mth-open").getBoundingClientRect().right-1,"long name at "+width);
      }
      settings.click(); open.click();
      const renamed={...b,name:"New name",threadId:"home:fresh"};
      render([renamed],undefined,renamed,()=>({}));
      check(rows().length===1 && rows()[0].textContent.includes(renamed.name) &&
        rows()[0].dataset.status==="idle" && !element.querySelector('[aria-current="page"]'),"ordinary chat after removal");
      rows()[0].querySelector(".mth-open").click();
      rows()[0].querySelector(".mth-gear").click();
      check(calls.join(",")==="settings home:b,open home:a,open home:fresh,settings home:fresh","shortcut targets");
      render([],undefined,undefined,()=>undefined);
      check(!element.textContent.includes(renamed.name),"empty state removed obsolete row");
      render([a],a,a,()=>({hasPendingApprovals:true}));
      check(rows().length===1 && rows()[0].dataset.status==="input","recovery with pending approval");
      const many=Array.from({length:12},(_,n)=>({id:"h"+n,name:"Desk "+n,threadId:"home:"+n}));
      const last=many.at(-1);
      render(many,last,last,()=>({}));
      const target=rows().at(-1).querySelector(".mth-open");
      check(element.scrollTop>0 && target.getBoundingClientRect().bottom<=element.getBoundingClientRect().bottom+1,
        "selecting a distant Home scrolls just its list");
      check(target.title.includes("Ctrl+Shift+0") && !rows()[0].querySelector(".mth-open").title.includes("Ctrl+Shift+0"),
        "only selected Home has a shortcut hint");
      target.focus();
      element.scrollTop=0;
      render(many,last,last,()=>({source:{activeRunId:"changed"},hasPendingApprovals:true}));
      check(element.scrollTop===0 && document.activeElement===target && rows().at(-1).dataset.status==="input",
        "status refresh preserves focus and scroll, approvals take priority");
  `);
});

test("Memory source badges fit Chinese Home names, project initials and emoji in all views", t=>{
  checkRows(t,"theo/memory.cjs",`
      const pane=document.querySelector("main");
      const names=["專案 Agent","my-t3-desk","OverTranslate","herdr-threads","測試專案","👩‍💻 工作","WWW"];
      const records=names.map((name,n)=>({name,path:"D:/"+n,entries:[
        {path:"note-"+n+".md",title:"Example "+n,body:"Note",createdAt:Date.now()}]}));
      let managed=0;
      const ctx={manageSources:()=>managed++,environmentId:"local",agent:{id:"a",name:names[0],path:records[0].path,folders:records.slice(1)},
        thread:{id:"home:a",title:"Home",provider:"codex"}};
      const view=createMemoryView({current:()=>ctx,locale:()=>"zh",alternateMemory:()=>null,
        memories:async()=>records,store(){},changed(){},toast:message=>{throw Error(message)}});
      view.render(pane);
      await Promise.resolve();
      pane.querySelector(".mta-p-manage").click();
      check(managed===1,"source settings callback");
      const badges=()=>[...pane.querySelectorAll(".mta-p-badge")];
      const fits=badge=>badge.offsetWidth===16 && badge.offsetHeight===16 &&
        badge.scrollHeight<=badge.clientHeight && badge.scrollWidth<=badge.clientWidth;
      for (const width of [268,520]) {
        pane.style.width=width+"px";
        check(badges().length===names.length,"source count");
        for (const [i,badge] of badges().entries()) check(fits(badge),"source overflow "+names[i]+" @ "+width);
      }
      const home=badge=>badge?.querySelector("svg path") && fits(badge);
      check(home(badges()[0]),"Home icon");
      check(badges().slice(1).map(b=>b.textContent).join(",")==="MT,OV,HT,測,👩‍💻,WW","project initials");
      pane.querySelector(".mta-p-source").click();
      check(home(pane.querySelector("header .mta-p-badge")),"source header");
      pane.querySelector(".mta-p-item").click();
      check(home(pane.querySelector("article .mta-p-badge")),"memory details");
      view.suspend();
      view.observe(null);
  `);
});

test("changing sources drops stale reads without changing the selected memory provider",t=>{
  checkRows(t,"theo/memory.cjs",`
    const pane=document.querySelector("main"), reading={}, calls=[];
    const home={name:"Desk",path:"C:/Desk"}, project={name:"Repo",path:"C:/Repo"};
    const ctx={environmentId:"local",agent:{...home,id:"a",folders:[project]},
      thread:{id:"home:a",title:"Home",provider:"codex",instanceId:"codex"}};
    let finish;
    const view=createMemoryView({
      current:()=>ctx,locale:()=>"en",store(){},changed(){},toast:message=>{throw Error(message)},
      alternateMemory:live=>({...live,thread:{...live.thread,provider:"claude",instanceId:"claude"}}),
      memories(signal,target){
        const provider=target.thread.provider;
        calls.push(provider);
        const rows=[home,...target.agent.folders].map(r=>({...r,entries:[
          {path:r.path+"/note.md",title:r.name+" "+provider,body:r.name,createdAt:Date.now()}]}));
        if (calls.length===2) return new Promise(resolve=>{finish=()=>resolve(rows);});
        return Promise.resolve(rows);
      }
    });
    view.render(pane,reading);
    await Promise.resolve();
    check(pane.textContent.includes("Repo codex"),"initial source");
    pane.querySelector(".mta-p-provider").click();
    ctx.agent.folders=[];
    view.observe(ctx);
    view.render(pane,reading);
    await Promise.resolve();
    finish();
    await Promise.resolve();
    check(calls.join(",")==="codex,claude,claude","provider retained");
    check(pane.textContent.includes("Desk claude") && !pane.textContent.includes("Repo"),"no stale read");
    ctx.agent.folders=[project];
    view.observe(ctx);
    view.render(pane,reading);
    await Promise.resolve();
    check(pane.textContent.includes("Repo claude"),"source restored");
    view.suspend();
    view.observe(null);
  `);
});
