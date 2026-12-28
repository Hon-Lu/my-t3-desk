"use strict";

const assert=require("node:assert/strict");
const {execFileSync}=require("node:child_process");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const test=require("node:test");
const {pathToFileURL}=require("node:url");
const {styles}=require("./theo.cjs");

function runBrowser(t,scenario) {
  const chromium=[
    process.env.MY_T3_TEST_CHROMIUM,
    process.env.ProgramFiles && path.join(process.env.ProgramFiles,"Google/Chrome/Application/chrome.exe"),
    process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"],"Microsoft/Edge/Application/msedge.exe"),
  ].find(file=>file && fs.existsSync(file));
  if (!chromium) return t.skip("Set MY_T3_TEST_CHROMIUM to run the task archive checks.");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"desk-archive-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  const file=path.join(dir,"check.html");
  const read=name=>fs.readFileSync(path.join(__dirname,"../src",name),"utf8");
  fs.writeFileSync(file,`<!doctype html><meta charset="utf-8">
    <style>*{box-sizing:border-box}button{border:0;padding:0;background:none}
      main{width:220px;height:340px}${read("codex.css")}${styles()}</style>
    <main></main><output></output>
    <script>const module={};${read("theo/tasks.cjs")}</script>
    <script>
      const output=document.querySelector("output");
      (${scenario})( (${fixture})() ).then(()=>output.textContent="ok",e=>output.textContent=e.message);
    </script>`);
  const html=execFileSync(chromium,[
    "--headless=new","--disable-gpu","--disable-background-networking","--disable-sync",
    "--no-first-run","--no-default-browser-check","--user-data-dir="+path.join(dir,"profile"),
    "--dump-dom",pathToFileURL(file).href,
  ],{windowsHide:true,encoding:"utf8",stdio:["ignore","pipe","ignore"],timeout:20000});
  assert.equal(html.match(/<output>(.*?)<\/output>/)?.[1],"ok");
}

// These functions execute inside the isolated Chromium profile.
function fixture() {
  const pane=document.querySelector("main"), find=selector=>pane.querySelector(selector);
  const button=label=>find('button[aria-label="'+label+'"]');
  const check=(ok,label)=>{if(!ok)throw Error(label);};
  const input=()=>find("input");
  const type=value=>{input().value=value;input().dispatchEvent(new Event("input"));};
  const key=(key,isComposing=false)=>(input() || pane.firstChild).dispatchEvent(
    new KeyboardEvent("keydown",{key,bubbles:true,isComposing}));
  const flush=async()=>{await Promise.resolve();await Promise.resolve();};
  const click=label=>{check(button(label),"missing button "+label);button(label).click();};
  function fits(label) {
    for(const width of [220,268,520]) {
      pane.style.width=width+"px";
      for(const el of [pane,find(".mtw-top"),find(".mtw-area"),find(".mtw-bottom")])
        check(el.scrollWidth<=el.clientWidth+1,label+" overflow at "+width+" in "+el.className);
    }
  }
  const card=(n,status="done")=>({id:"t"+n,title:"Task "+n,number:n,at:Date.now(),threadId:"home:a",status,history:[]});
  const calls=[], warnings=[];
  const defer=(method,...args)=>new Promise((resolve,reject)=>calls.push({method,args,resolve,reject}));
  const work={list:()=>[],error:()=>""};
  const ctx={environmentId:"local",home:{id:"a",name:"A"},thread:{id:"home:a"},links:[],work,warn:e=>warnings.push(e.message)};
  const mount=(reading={})=>module.exports.renderTasks(pane,ctx,reading);
  return {pane,find,button,check,input,type,key,flush,click,fits,card,calls,warnings,defer,work,ctx,mount};
}

test("Archive loads on demand, preserves searches and pages, and ignores superseded reads",t=>{
  runBrowser(t,async ({pane,find,button,check,input,type,key,flush,click,fits,card,calls,warnings,defer,work,ctx,mount})=>{
    const tasks=[card(100,"review"),card(99)];
    let count=0;
    work.list=()=>tasks;
    const view=mount();
    check(!button("Archived tasks"),"older work providers still render");
    work.archiveCount=()=>count;
    work.archive=(...args)=>defer("archive",...args);
    view.sync(ctx);
    check(!button("Archived tasks"),"no entry for empty archive");
    count=32;
    view.sync(ctx);
    check(button("Archived tasks").textContent.includes("32") && !calls.length,"count without fetching");
    click("Search tasks");await flush();
    type("docs");
    const current=input();
    current.setSelectionRange(1,3);
    ctx.links=[{title:"Chat",environmentId:"local",threadId:"b",status:"ready"}];
    view.sync(ctx);
    check(document.activeElement===current && current.selectionStart===1 && current.selectionEnd===3,"live refresh moved caret");
    check(!calls.length && pane.textContent.includes("No matching tasks"),"local search only");
    click("Search archive");await flush();
    check(calls[0].args.join()==="docs,0" && input().value==="docs","carry local search");
    key("Enter");
    type("report");
    key("Enter",true);
    check(calls.length===1 && pane.textContent.includes("Loading archive"),"avoid duplicate and composing queries");
    key("Enter");
    check(calls[1].args.join()==="report,0","submit with Enter");
    const rows=Array.from({length:30},(_,i)=>card(i+1));
    rows[0]={...rows[0],threadId:"archived",legacy:{archived:true},summary:"<b>Imported</b>"+"X".repeat(240)};
    rows[1]={...rows[1],legacy:{missing:true},threadId:"missing"};
    rows[2].title="Very long title ".repeat(30);
    rows[2].threadId="open";
    const visits=[];
    ctx.visit=({threadId})=>visits.push(threadId);
    const page={cards:rows,total:32};
    calls[1].resolve(page);await flush();
    calls[0].reject(Error("outdated"));await flush();
    check(document.activeElement===input() && !find(".mtw-error") && !warnings.length,"stale failure or lost focus");
    check(button("Previous page").disabled && !button("Next page").disabled,"first page controls");
    fits("archive");
    find(".mtw-area").scrollTop=133;
    find(".mtw-row").click();
    check(pane.textContent.includes("<b>Imported</b>") && !find("b") && pane.textContent.includes("Archived chat") &&
      !button("Open original chat ↗") && !button("Accept"),"plain imported summary and archived source");
    fits("detail");
    click("Next");
    check(pane.textContent.includes("Chat unavailable") && !button("Open original chat ↗"),"missing chat");
    click("Next");
    click("Open original chat ↗");
    check(visits.join()==="open","live source target");
    const active=new Set(["archived"]);
    ctx.isThreadAvailable=id=>active.has(id);
    view.sync(ctx);
    check(!button("Open original chat ↗") && pane.textContent.includes("Chat unavailable"),"original closed after import");
    click("Previous");click("Previous");
    check(button("Open original chat ↗"),"restored chat overrides stale archived flag");
    active.clear();
    click("Open original chat ↗");
    check(visits.length===1 && pane.textContent.includes("Archived chat"),"recheck availability before navigation");
    click("Back to archive");
    check(input().value==="report" && find(".mtw-area").scrollTop===133 && calls.length===2,"restore query and scroll");
    click("Next page");
    check(calls[2].args.join()==="report,30","second page offset");
    calls[2].resolve({cards:[card(31),card(32)],total:32});await flush();
    check(button("Next page").disabled && !button("Previous page").disabled,"last page controls");
    find(".mtw-row").click();key("Escape");
    check(pane.textContent.includes("31–32 / 32") && input().value==="report","Escape restores active page");
    click("Previous page");
    check(calls[3].args.join()==="report,0","previous page offset");
    calls[3].reject(Error("read failed"));await flush();
    view.sync({...ctx,links:[]});view.sync(ctx);
    check(calls.length===4 && pane.textContent.includes("read failed"),"failure waits for explicit retry");
    click("Retry");
    calls[4].resolve(page);await flush();
    type("old");click("Search archive");
    check(calls[5].args.join()==="old,0","submit with button");
    click("Back to tasks");click("Search archive");
    calls[5].resolve(page);await flush();
    check(!find(".mtw-row") && input().value==="docs","Back invalidates previous page and restores local search");
    view.sync({...ctx,home:{id:"b",name:"B"},thread:{id:"home:b"},zh:true});
    calls[6].resolve(page);await flush();
    check(button("已归档工作") && !input() && pane.querySelectorAll(".mtw-row").length===2,"new Home is independent");
    click("已归档工作");
    calls[7].resolve({cards:[],total:0});await flush();
    check(pane.textContent.includes("没有匹配的工作"),"localized no matches");
    fits("empty archive");
    click("搜索归档");
    view.dispose();
    mount();
    calls[8].resolve(page);await flush();
    check(button("Archived tasks") && !input() && !warnings.length,"disposed response ignored");
  });
});

test("Task load and write failures allow explicit retries without dropping drafts or repeating actions",t=>{
  runBrowser(t,async ({pane,find,button,check,input,type,key,flush,click,fits,card,calls,warnings,defer,work,ctx,mount})=>{
    let loading=true, error="", rows=[];
    Object.assign(work,{list:()=>rows,loading:()=>loading,error:()=>error});
    for(const name of ["retry","track","pause","resume","accept"])work[name]=(...args)=>defer(name,...args);
    const reading={}, view=mount(reading);
    check(pane.textContent.includes("Loading tasks") && !find(".mtw-clear"),"initial loading");
    loading=false;error="Could not organize this turn";
    work.canRetry=()=>false;
    view.sync(ctx);
    check(pane.textContent.includes(error) && !button("Retry"),"model errors do not offer storage retry");
    error="Failed "+"X".repeat(250);
    work.canRetry=()=>true;
    view.sync(ctx);
    check(!find(".mtw-clear") && !calls.length,"read error with no automatic retry");
    fits("failure");
    click("Retry");click("Retry");
    check(calls.length===1 && calls[0].method==="retry","one retry");
    error="";calls[0].resolve();await flush();view.sync(ctx);
    check(find(".mtw-clear") && !button("Retry"),"recovered");
    click("Track a task");await flush();
    type("draft");key("Enter");key("Enter");click("Add");
    check(calls.length===2 && calls[1].method==="track" && calls[1].args[0]==="draft","one write");
    rows=[card(3,"review")];view.sync(ctx);
    check(input().readOnly && button("Add").disabled,"refresh cannot re-enable pending action");
    calls[1].reject(Error("write failed"));await flush();
    check(input().value==="draft" && !input().readOnly && warnings[0]==="write failed","failure retains draft");
    click("Add");calls[2].resolve(null);await flush();
    check(input().value==="draft" && warnings.length===2,"no card retains draft");
    click("Add");
    const task={...card(4,"discussion"),title:"draft",legacy:{archived:true}};
    rows=[task];calls[3].resolve(task);await flush();
    check(find(".mtw-name").textContent==="draft" && !reading.tasks.draft,"open only after success");
    check(find(".mtw-here") && !pane.textContent.includes("Archived chat"),"updated legacy task points to current Home");
    click("Later");click("Later");
    check(calls.length===5 && calls[4].method==="pause" && calls[4].args[0]==="t4","pause once");
    rows=[{...task,status:"paused"}];calls[4].resolve(rows[0]);await flush();
    find(".mtw-row").click();click("Resume");
    check(calls[5].method==="resume","resume");
    rows=[task];calls[5].resolve(task);await flush();
    find(".mtw-row").click();click("Accept");click("Accept and close");
    check(calls[6].method==="accept" && button("Accept and close").disabled,"accept awaits confirmation");
    calls[6].reject(Error("cannot accept"));await flush();
    check(button("Accept and close") && warnings.at(-1)==="cannot accept","stay on failed confirmation");
    click("Accept and close");
    rows=[{...task,status:"done"}];calls[7].resolve(rows[0]);await flush();
    check(button("Completed") && !find(".mtw-name"),"return after success");
    click("Track a task");type("another");click("Add");
    view.dispose();
    mount(reading);await flush();
    type("changed");
    calls[8].resolve(task);await flush();
    check(input().value==="changed" && reading.tasks.draft==="changed","disposed write cannot replace a later draft");
  });
});

test("Explicit Home cards refresh with automatic organization off and invalidate stale acceptance",t=>{
  runBrowser(t,async ({pane,find,button,check,click,card,calls,warnings,defer,work,ctx,mount})=>{
    let rows=[];
    ctx.organizer={mode:"off"};
    work.list=()=>rows;
    work.accept=id=>defer("accept",id);
    const view=mount();
    check(find(".mtw-clear") && !find(".mtw-row"),"empty manual list");
    const review={...card(56,"review"),title:"範例程式試用",summary:"已完成三份範例。"};
    rows=[review];
    view.sync(ctx);
    check(!find(".mtw-clear") && !find(".mtw-group") && find(".mtw-num").textContent==="#56","finished work is idle");
    check(find(".mtw-hint").textContent===review.summary && !/For review|Discussing/.test(pane.textContent),"row shows the outcome");
    click(review.title+" · Idle");
    check(find(".mtw-name").textContent===review.title && button("Accept"),"any open card allows acceptance");
    click("Accept");
    const stale=button("Accept and close");
    check(stale && !calls.length,"only the user can confirm");
    rows=[{...review,status:"decision",pending:"Which build?"}];
    view.sync(ctx);
    stale.click();
    check(pane.textContent.includes("Needs your answer · #56") && find(".mtw-pending").textContent==="Which build?",
      "same detail shows the new decision");
    check(button("Accept") && !button("Accept and close") && !calls.length && !warnings.length,"discard old confirmation");
    click("Back to tasks");
    check(pane.querySelectorAll(".mtw-row").length===1 && button(review.title+" · Needs your answer") &&
      find('.mtw-row[data-group="0"] .mtw-hint').textContent==="Which build?","one updated card says what to answer");
  });
});

test("Every row opens in the panel, chats show their source and working chats with live state",t=>{
  runBrowser(t,async ({pane,find,button,check,input,flush,click,fits,card,calls,warnings,defer,work,ctx,mount})=>{
    const ref=(threadId,environmentId="local")=>({environmentId,threadId});
    const status={import:"working",child:"stopped","peer-chat":"approval"}, gone=new Set(["old"]), visits=[];
    const summary="已匯出 <b>三份</b>範例。";
    const rows=[
      {...card(1,"discussion"),summary,source:ref("import"),
        threads:[ref("home:a"),ref("import"),ref("child"),{...ref("old"),title:"舊對話"}],
        history:[{at:Date.now(),user:"",summary,pending:"",report:"Completed: 匯入範例"}]},
      {...card(2,"discussion"),threads:[ref("peer-chat","peer")]},
      {...card(3,"paused")},{...card(4)},
    ];
    work.list=()=>rows;
    work.outcome=()=>({result:"failed",detail:"model",at:Date.now()});
    ctx.links=[{...ref("import"),title:"匯入範例",status:"working",at:1},{...ref("fresh"),title:"新對話",status:"ready",at:2,project:"範例"}];
    ctx.threadInfo=({threadId})=>status[threadId] && {title:"Chat "+threadId,status:status[threadId],at:1};
    ctx.isThreadAvailable=id=>!gone.has(id);
    ctx.visit=target=>visits.push(target);
    ctx.readThread=target=>defer("read",target);
    const view=mount();
    const listed=()=>[...pane.querySelectorAll(".mtw-row")].map(b=>b.getAttribute("aria-label")).join();
    rows.push({...card(5,"discussion"),threads:[ref("busy")]});status.busy="working";ctx.links[0].status="ready";
    view.sync(ctx);
    check(listed()==="Task 2 · Needs approval,Task 1 · Idle,新對話 · Idle,Task 3 · Later,Task 5 · Working","row order "+listed());
    const icons=[2,1,3,5].map(n=>pane.querySelector('.mtw-row[aria-label^="Task '+n+' "] path').getAttribute("d"));
    check(new Set(icons).size===4 && find(".mtw-state").title==="Needs approval","a different icon with a text label per state");
    check(pane.querySelectorAll(".mtw-group").length===1 && button("Completed").getAttribute("aria-expanded")==="false","only completed work folds");
    const zones=()=>[...pane.querySelectorAll(".mtw-zone")].map(e=>e.textContent).join();
    check(zones()==="Later1,Working1" && find(".mtw-area").firstElementChild.className==="mtw-row","headings start below the untitled part");
    check(getComputedStyle(find('.mtw-row[data-group="0"] .mtw-hint')).fontWeight!==getComputedStyle(find('.mtw-row[data-group="1"] .mtw-hint')).fontWeight,"what the user must do stands out");
    click("Search tasks");await flush();
    input().value="task";input().dispatchEvent(new Event("input"));
    check(listed().endsWith("Task 3 · Later,Task 5 · Working,Task 4 · Completed"),"search shows matching completed work "+listed());
    input().value="task 1";input().dispatchEvent(new Event("input"));
    check(!zones() && listed()==="Task 1 · Idle","no empty headings");
    click("Close search");
    rows.pop();ctx.links[0].status="working";
    view.sync(ctx);
    check(pane.querySelectorAll(".mtw-row").length===4 && !button("匯入範例 · Working"),"a chat with a card has no second row");
    check(find(".mtw-row .mtw-hint").textContent.includes("Chat peer-chat · Needs approval"),"merged approval stays visible");
    check(find('.mtw-outcome[data-result="failed"]').textContent.includes("failed"),"a failed turn is not silent");
    fits("list");
    click("新對話 · Idle");
    check(!visits.length && !find(".mtw-new") && pane.textContent.includes("Loading chat") && !button("Accept"),"a chat opens in place");
    await flush();
    check(calls.length===1 && calls[0].args[0].threadId==="fresh","read once");
    view.sync(ctx);
    calls[0].resolve({user:"整理 <i>範例</i>",summary:"已整理。"});await flush();await flush();
    check(find(".mtw-quote").textContent==="整理 <i>範例</i>" && find(".mtw-note").textContent==="已整理。" && calls.length===1,"plain request and reply");
    click("Open original chat ↗");
    check(visits.length===1 && visits[0].threadId==="fresh" && visits[0].environmentId==="local","only the link navigates");
    click("Back to tasks");click("新對話 · Idle");await flush();
    calls[1].resolve(null);await flush();await flush();
    check(pane.textContent.includes("Can’t read this chat"),"clear unreadable state");
    // Once recorded, the open page continues as the card.
    rows[0].threads.push(ref("fresh"));
    view.sync({...ctx,links:[...ctx.links]});
    check(find(".mtw-name").textContent==="Task 1","open chat follows its card");
    const text=pane.textContent;
    check(text.includes("This chat") && text.includes("Chat import") && text.includes("Stopped") && text.includes("舊對話") &&
      !button("舊對話 ↗") && text.includes("Chat unavailable") && text.includes("Report · Completed: 匯入範例"),"working chats");
    check(!find(".mtw-quote") && !find("b"),"a report is never shown as the user's words");
    click("Open original chat ↗");click("Chat child ↗");
    check(visits.slice(1).map(v=>v.threadId).join()==="import,child","source and subagent links");
    fits("detail");
    click("Back to tasks");click("Task 2 · Needs approval");click("Chat peer-chat ↗");
    check(visits[visits.length-1].environmentId==="peer","linked environment");
    view.sync({...ctx,zh:true});
    check(pane.textContent.includes("执行对话") && pane.textContent.includes("等待审批") && !warnings.length,"localized");
  });
});
