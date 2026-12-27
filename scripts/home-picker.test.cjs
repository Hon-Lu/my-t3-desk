"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const { styles } = require("./theo.cjs");

// Inspect the real option elements in Chromium. A stylesheet selector can
// survive a build even after the option factory stops assigning its class.
test("Home settings keep instruction drafts and readable picker options in both themes", t => {
  const chromium = [
    process.env.MY_T3_TEST_CHROMIUM,
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
    process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  ].find(file => file && fs.existsSync(file));
  if (!chromium) return t.skip("Set MY_T3_TEST_CHROMIUM to run the Home picker check.");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-picker-"));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true, maxRetries:5}));
  const file = path.join(dir, "check.html");
  const read = name => fs.readFileSync(path.join(__dirname, "../src", name), "utf8");
  fs.writeFileSync(file, `<!doctype html><meta charset="utf-8">
    <style>${read("codex.css")}\n${styles()}</style>
    <main></main><div id="palette" style="color:var(--popover-foreground);background:var(--popover)"></div>
    <output></output><script>
    window.addEventListener("unhandledrejection",e=>{document.querySelector("output").textContent=e.reason.message});
    const module = {};
    ${read("theo/task-model.cjs")}
    ${read("theo/settings.cjs")}
    ${read("theo/rules.cjs")}
    ${read("theo/instructions.cjs")}
    const home = {id:"1",threadId:"home:office",name:"Office",path:"D:/Office",watches:[]};
    const editors=createEditors(async (_home,op)=>op({load:()=>({doc:instructionDraft(instructions(null))})}),x=>x);
    const container=document.querySelector("main");
    const settings = {
      selected:home,homes:[home],modelLabel:()=>"Codex",homeInstance:()=>"codex",skills:{mount(){}},
      rulesReady:()=>true,editors,
      organizers:taskModels(["codex","claudeAgent"].map(driver=>({driver,instanceId:driver,enabled:true,
        models:[{slug:driver==="codex"?"gpt-6-luna":"claude-haiku-5-5"}]})),true),
      canRemove:()=>true
    };
    renderSettings(container,{...settings,homes:[],selected:null,setupNotice:"Preparing Home"});
    const waiting=container.textContent.includes("Preparing Home") && !container.querySelector("input");
    renderSettings(container,settings);
    window.addEventListener("load",async()=>{
    const issues = [];
    const organizer=()=>document.querySelector('[aria-label="Organize tasks automatically"]');
    const removal=()=>container.querySelector(".mth-settings-group > .mth-settings-row:last-child");
    if (!waiting || !removal().textContent.includes("Keep at least one Home") ||
        !removal().querySelector("button").disabled || container.textContent.includes("Turn off")) issues.push("last Home");
    if (organizer().value!=="off") issues.push("old Home opted in");
    async function toggle(panel) {
      const done=new Promise(resolve=>panel.addEventListener("toggle",resolve,{once:true}));
      panel.querySelector("summary").click();
      await done;
      await flush();
    }
    const flush=async()=>{for(let n=0;n<5;n++) await Promise.resolve();};
    const instructionsRow=container.querySelector("details.mth-instructions");
    if (!instructionsRow || instructionsRow.open || instructionsRow.querySelector("textarea") ||
        instructionsRow.querySelector("summary").textContent!=="Home instructions") issues.push("instructions start closed");
    await toggle(instructionsRow);
    const editor = document.querySelector(".mth-instruction-input");
    const starter="## Project Instructions\\n";
    if (editor.value!==starter || editor.selectionStart!==starter.length ||
        document.querySelector(".mth-preview strong")?.textContent!=="Project Instructions" ||
        !document.querySelector(".mth-save").disabled || !document.querySelector(".mth-reset").hidden)
      issues.push("editable starter");
    editors.checkDraft(home);
    editor.value+="A first rule";
    editor.dispatchEvent(new Event("input"));
    if (document.querySelector(".mth-save").disabled ||
        !document.querySelector(".mth-preview").textContent.includes("A first rule")) issues.push("new rule");
    editor.value=starter;
    editor.dispatchEvent(new Event("input"));
    if (!document.querySelector(".mth-save").disabled) issues.push("undo starter edits");
    editor.value = "## Goal\\n- Test <b>text</b>";
    editor.dispatchEvent(new Event("input"));
    const preview = document.querySelector(".mth-preview");
    if (preview.querySelector("strong")?.textContent!=="Goal" || preview.querySelector("b") ||
        document.querySelector(".mth-save").disabled) issues.push("preview");
    document.querySelector(".mth-instruction-bar [aria-pressed]").click();
    if (!preview.textContent.includes("t3_thread_launch") ||
        !preview.textContent.replaceAll("\\r\\n","\\n").endsWith(editor.value)) issues.push("source");
    editor.setSelectionRange(2,5);
    const beforeFold=preview.textContent;
    await toggle(instructionsRow);
    if (instructionsRow.open || !instructionsRow.querySelector("summary").innerText.includes("Unsaved changes"))
      issues.push("closed draft hint");
    await toggle(instructionsRow);
    if (instructionsRow.querySelector("textarea")!==editor || editor.selectionStart!==2 || editor.selectionEnd!==5 ||
        preview.textContent!==beforeFold || !preview.querySelector("pre") ||
        instructionsRow.querySelector("summary").innerText.includes("Unsaved changes")) issues.push("unfold draft and source");
    const configure = document.querySelector(".mth-settings-heading select");
    configure.value = "";
    configure.dispatchEvent(new Event("change"));
    const picker=organizer();
    const caption=()=>picker.closest(".mth-settings-row").querySelector("p").textContent;
    const select=(node,value)=>{node.value=value;node.dispatchEvent(new Event("change"));};
    if ([...picker.options].map(o=>o.value).join()!=="follow,claude,codex,off" ||
        picker.value!=="follow" || !caption().includes("lightweight model") ||
        !container.textContent.includes("T3’s default model") || !container.textContent.includes("full access") ||
        document.querySelector('[aria-label="Home model"]')) issues.push("new default");
    select(picker,"claude");
    if (!caption().includes("Claude Haiku 5.5")) issues.push("pinned Claude");
    select(picker,"codex");
    if (!caption().includes("GPT-6 Luna")) issues.push("pinned");
    select(picker,"off");
    if (!caption().includes("Track tasks")) issues.push("off");
    for (const dark of [true,false]) {
      document.documentElement.classList.toggle("dark",dark);
      const palette = getComputedStyle(document.getElementById("palette"));
      const pickers = document.querySelectorAll("select");
      if (pickers.length !== 2) issues.push("missing picker");
      for (const select of pickers) {
        const name = select.ariaLabel;
        if (select.options.length < 2 || select.scrollWidth > select.clientWidth + 1)
          issues.push(name + " layout");
        for (const option of select.options) {
          const {color,backgroundColor} = getComputedStyle(option);
          if (color !== palette.color || backgroundColor !== palette.backgroundColor ||
              color === backgroundColor || backgroundColor === "rgba(0, 0, 0, 0)")
            issues.push(name + " " + color + " on " + backgroundColor);
        }
      }
    }
    const back=document.querySelector(".mth-settings-heading select");
    back.value="1";
    back.dispatchEvent(new Event("change"));
    if (document.querySelector(".mth-instruction-input")!==editor || !editor.value.startsWith("## Goal") ||
        instructionsRow.open || !instructionsRow.querySelector("summary").textContent.includes("Unsaved changes")) issues.push("draft");
    const second={...home,id:"2",threadId:"home:b",name:"Personal"};
    const third={...home,id:"3",threadId:"home:c",name:"Lab"};
    renderSettings(container,{...settings,homes:[home,second,third]});
    removal().querySelector("button").click();
    if (!removal().textContent.includes("Remove “Office”") || !removal().textContent.includes("Confirm")) issues.push("confirm target");
    renderSettings(container,{...settings,homes:[second,third],selected:second});
    if (removal().textContent.includes("Confirm") ||
        container.querySelector('[aria-label="Display name"]').value!=="Personal") issues.push("stale confirmation");
    renderSettings(container,{...settings,homes:[second],selected:second});
    if (!removal().querySelector("button").disabled) issues.push("last custom Home");
    // Exercise an actual edit, save, clear and reopen without touching the user's files.
    let disk=instructions(null)+"## Your instructions", writes=0;
    const sandbox=createEditors(async (_,op)=>op({
      load:()=>({doc:instructionDraft(disk)}),
      save:(base,draft)=>{
        if (base!==disk) throw Error("stale editor");
        disk=instructionDraft(base).serialize(draft);
        writes++;
        return instructionDraft(disk);
      }
    }),x=>x);
    const view=sandbox.mount(home,false);
    document.body.append(view);
    await toggle(view);
    const field=view.querySelector("textarea"), save=view.querySelector(".mth-save");
    const change=value=>{field.value=value;field.dispatchEvent(new Event("input"));};
    if (field.value!==starter || !save.disabled || writes) issues.push("old empty template");
    change(starter+"My rule");
    save.click();
    await flush();
    if (writes!==1 || !save.disabled || !disk.endsWith("## Project Instructions\\r\\nMy rule"))
      issues.push("save starter");
    sandbox.checkDraft(home);
    change("");
    save.click();
    await flush();
    if (writes!==2 || field.value || !save.disabled || disk!==instructions(null)) issues.push("clear starter");
    view.remove();
    const reopened=sandbox.mount(home,false);
    document.body.append(reopened);
    if (reopened.open || reopened.querySelector("textarea")) issues.push("reopen closed");
    await toggle(reopened);
    if (reopened.querySelector("textarea").value!==starter || writes!==2) issues.push("reopen starter");
    // A live Home can add sources without discarding edits elsewhere in Settings.
    let rows=["tracked","discovered","launched","manual",...Array(10).fill("available")].map((kind,i)=>
      ({kind,enabled:i<4,name:i===0?"<Demo>":"Repo "+i,path:"D:/Projects/"+i}));
    const writesToSources=[];
    const config={...settings,homes:[home,second],rulesReady:()=>false,
      skills:{mount(node){node.append(document.createElement("input"));}},
      memorySources:h=>h===home ? rows : [],
      setMemorySource(h,row,enabled) {
        if (row===rows[2]) throw Error("Failed to save");
        writesToSources.push([h.id,row.path,enabled]);
        rows=rows.map(r=>r===row ? {...r,enabled} : r);
        renderSettings(container,config);
      }};
    renderSettings(container,{...config,homes:[home]});
    renderSettings(container,config);
    const sources=()=>container.querySelector(".mth-memory-sources");
    const selector=()=>container.querySelector(".mth-settings-heading select");
    if (sources().open) issues.push("sources start closed");
    const skill=container.querySelector(".mth-skill-area input");
    skill.value="draft";
    renderSettings(container,{...config,openMemorySources:true});
    renderSettings(container,config);
    const panel=sources(), boxes=()=>[...panel.querySelectorAll('input[type="checkbox"]')];
    const count=()=>panel.querySelector("summary").textContent;
    if (!panel.open || boxes().length!==14 || !count().includes("4 projects") ||
        panel.querySelector("demo") || !panel.textContent.includes("<Demo>")) issues.push("source labels");
    const list=panel.querySelector(".mth-source-list"), search=panel.querySelector('input[type="search"]');
    if (list.scrollHeight<=list.clientHeight) issues.push("source height");
    const hidden=boxes()[1];
    hidden.focus();
    hidden.click();
    if (hidden.checked || document.activeElement!==hidden || !count().includes("3 projects")) issues.push("hide source");
    boxes()[2].click();
    if (!boxes()[2].checked || !panel.textContent.includes("Failed to save")) issues.push("source rollback");
    search.value="projects/13";
    search.dispatchEvent(new Event("input"));
    const shown=()=>boxes().filter(b=>b.getClientRects().length>0);
    if (shown().length!==1 || shown()[0]!==boxes()[13]) issues.push("source search");
    boxes()[13].click();
    if (!count().includes("4 projects") || shown().length!==1 || !shown()[0].checked ||
        !skill.isConnected || skill.value!=="draft" || panel.textContent.includes("Failed to save") ||
        JSON.stringify(writesToSources)!=='[["1","D:/Projects/1",false],["1","D:/Projects/13",true]]')
      issues.push("add source in place");
    search.value="";
    search.dispatchEvent(new Event("input"));
    const end=boxes().at(-1);
    end.focus();
    list.scrollTop=list.scrollHeight;
    const beforeLaunch=list.scrollTop;
    home.watches.push({threadId:"launched"});
    rows=[{kind:"launched",enabled:true,path:"D:/"+ "很长的目录".repeat(12),name:"很长的项目名".repeat(8)},...rows];
    renderSettings(container,config);
    if (!skill.isConnected || boxes().length!==15 || document.activeElement!==end ||
        !count().includes("5 projects") || list.scrollTop<beforeLaunch || !container.textContent.includes("1 watched individually"))
      issues.push("source update on dispatch");
    for (const width of [280,720]) {
      panel.style.width=width+"px";
      if (panel.scrollWidth>panel.clientWidth+1 || list.scrollWidth>list.clientWidth+1) issues.push("source width "+width);
    }
    select(selector(),"2");
    if (sources().open || selector().value!=="2" || sources().textContent.includes("<Demo>")) issues.push("separate Home");
    renderSettings(container,{...config,selected:home,openMemorySources:true,zh:true});
    if (selector().value!=="1" || !sources().open || !sources().textContent.includes("记忆来源")) issues.push("open source target");
    select(selector(),"");
    if (sources()) issues.push("sources on creation");
    document.querySelector("output").textContent = JSON.stringify(issues);
    });
    </script>`);
  const result = execFileSync(chromium, [
    "--headless=new", "--disable-gpu", "--disable-background-networking", "--disable-sync",
    "--no-first-run", "--no-default-browser-check", "--user-data-dir=" + path.join(dir,"profile"),
    "--virtual-time-budget=1500","--dump-dom", pathToFileURL(file).href,
  ], {windowsHide:true, encoding:"utf8", stdio:["ignore","pipe","ignore"], timeout:20000});
  assert.equal(result.match(/<output>(.*?)<\/output>/)?.[1], "[]");
});
