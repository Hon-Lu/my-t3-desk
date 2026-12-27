"use strict";

// A separate label lets long names truncate without hiding the picker arrow.
// The browser keeps selectedcontent in sync with the native option.
function setPickerOptions(select, options) {
  const trigger=document.createElement("button");
  trigger.type="button";
  trigger.append(document.createElement("selectedcontent"));
  select.replaceChildren(trigger,...options);
}

// Keep edits and an open model menu intact across live shell updates.
const views=new WeakMap();
function renderSettings(container, options) {
  let v=views.get(container);
  if (!v) {
    v={id:options.selected?.id || "", create:!options.homes.length, form:{}};
    views.set(container,v);
  }
  const {homes,zh,organizers}=options;
  const hadHomes=v.options?.homes.length>0;
  // The Memory panel's deep link is consumed once, not on subsequent picker changes.
  const reveal=options.openMemorySources && homes.find(h=>h.id===options.selected?.id);
  v.options=options.openMemorySources ? {...options,openMemorySources:false} : options;
  // A Home can disappear or start fresh in another window. A pending
  // confirmation and name draft must never move to its replacement.
  const home=reveal || homes.find(h=>h.id===v.id) || options.selected || homes[0];
  if ((reveal && (v.create || v.id!==home.id)) || hadHomes!==Boolean(home) ||
      (home && !v.create && v.threadId!==home.threadId)) {
    v.key=null;
    v.create=!home;
    v.id=home?.id || "";
    v.form={}; v.confirm=""; v.error="";
  }
  v.threadId=home?.threadId;
  const removable=homes.length>1 && options.canRemove(home);
  const key=JSON.stringify([zh,homes.map(h=>[h.id,h.name,h.path,h.threadId,h.watchAll,h.classifier]),
    home && options.modelLabel(home),home && options.rulesReady(home),home && options.homeInstance(home),
    organizers.key,options.changing,removable,
    options.setupNotice,options.setupError]);
  // Source changes must not remount an instruction editor, a pending skill selection or an open picker.
  if (!home || v.create || !options.memorySources) v.sources=null;
  else {
    if (v.sources?.threadId!==home.threadId || v.sources.zh!==zh) v.sources=sourcePicker();
    v.sources.update(home,options.memorySources(home));
  }
  if (v.key!==key) {
    v.key=key;
    v.draw=draw;
    draw();
  } else if (v.watchHelp?.isConnected) {
    const text=watchDescription();
    if (text!==v.watchHelp.textContent) v.watchHelp.textContent=text;
  }
  if (reveal) v.sources?.show();
  function el(tag,cl,text) {
    const node=document.createElement(tag);
    node.className="mth-"+cl;
    if (text!=null) node.textContent=text;
    return node;
  }
  function t(en,cn){return zh ? cn : en;}
  function watchDescription() {
    const current=v.options.homes.find(h=>h.id===v.id);
    return (current?.watches.length ?? 0)+t(" watched individually. Home automatically watches its own launches."," 个单独监看的对话。Home 自动监看自己发起的工作。");
  }
  function sourcePicker() {
    const panel=el("details","memory-sources");
    const summary=el("summary","settings-label",t("Memory sources","记忆来源"));
    const count=el("span","source-count");
    const hint=el("p","settings-description",t(
      "This Home is always included. Linked folders and projects you launch from this Home appear automatically. Unchecked projects stay hidden across launches. Native memories are kept.",
      "始终显示此 Home 的记忆。关联文件夹和此 Home 派工的项目会自动加入。取消勾选后，即使再次派工也会保持隐藏，原生记忆不会被删除。"));
    const search=el("input","settings-input");
    search.type="search";
    search.placeholder=t("Search projects or paths","搜索项目或路径");
    search.setAttribute("aria-label",search.placeholder);
    const list=el("div","source-list"), empty=el("p","settings-description");
    const error=el("p","settings-error");
    error.setAttribute("role","alert");
    summary.append(count);
    panel.append(summary,hint,search,list,empty,error);
    const kinds={tracked:t("Linked","已关联"),discovered:t("Discovered","自动发现"),
      launched:t("Launched","已派工"),manual:t("Added","手动添加"),available:t("Available","可添加")};
    const items=new Map();
    let owner,rows,drawn;
    function filter() {
      const query=search.value.trim().toLowerCase();
      let visible=0;
      for (const {label,row} of items.values()) {
        label.hidden=!!query && ![row.name,row.path].some(s=>s.toLowerCase().includes(query));
        if (!label.hidden) visible++;
      }
      search.hidden=rows.length<6 && !search.value;
      list.hidden=!visible;
      empty.hidden=!!visible;
      empty.textContent=rows.length ? t("No matching projects.","没有匹配的项目。")
        : t("No other local T3 projects yet.","暂无其他本机 T3 项目。");
    }
    search.oninput=()=>{filter();list.scrollTop=0;};
    function render() {
      if (!panel.open || drawn===rows) return;
      drawn=rows;
      const paths=new Set(rows.map(r=>r.path));
      for (const [path,item] of items) if (!paths.has(path)) {
        item.label.remove();
        items.delete(path);
      }
      rows.forEach((row,index)=>{
        let item=items.get(row.path);
        if (!item) {
          const label=el("label","source-row"), name=el("span","source-title");
          const kind=el("span","source-kind"), box=el("input","source-check");
          box.type="checkbox";
          const path=el("span","source-path",row.path);
          label.title=row.path;
          label.append(name,path,kind,box);
          item={label,name,kind,box};
          items.set(row.path,item);
          box.onchange=()=>{
            if (!box.isConnected || panel.inert) return;
            error.textContent="";
            try { v.options.setMemorySource(owner,item.row,box.checked); }
            catch (e) { box.checked=item.row.enabled;error.textContent=e.message || String(e); }
          };
        }
        item.row=row;
        item.name.textContent=row.name;
        item.kind.textContent=kinds[row.kind];
        item.box.checked=row.enabled;
        if (list.children[index]!==item.label) list.insertBefore(item.label,list.children[index] ?? null);
      });
      filter();
    }
    panel.ontoggle=render;
    return {panel,threadId:home.threadId,zh,
      update(h,next) {
        owner=h;
        if (rows===next) return;
        rows=next;
        const n=rows.filter(r=>r.enabled).length;
        count.textContent=n+t(n===1 ? " project" : " projects"," 个项目");
        render();
      },
      show() {
        panel.open=true;
        render();
        summary.focus({preventScroll:true});
        panel.scrollIntoView({block:"start"});
      }};
  }
  function draw() {
    const focus=container.contains(document.activeElement) ? document.activeElement : null;
    const scroll=container.scrollTop;
    let confirmation;
    const page=el("section","settings");
    page.setAttribute("aria-label","Home");
    const head=el("div","settings-heading");
    const group=el("div","settings-group");
    page.append(head,group);
    const current=()=>page.parentNode===container;
    function button(label,fn,style="") {
      const b=el("button","settings-button",label);
      b.type="button";
      b.disabled=!!v.busy;
      if (style) b.classList.add("mth-settings-"+style);
      b.onclick=()=>{ if (current()&&!v.busy) fn(); };
      return b;
    }
    function row(title,help,...controls) {
      const line=el("div","settings-row");
      const copy=el("div","settings-copy"), right=el("div","settings-control");
      copy.append(el("h3","settings-label",title));
      if (help) copy.append(el("p","settings-description",help));
      right.append(...controls);
      line.append(copy,right);
      group.append(line);
      return line;
    }
    const select=(label,values,value,fn)=>{
      const node=el("select","settings-picker");
      node.setAttribute("aria-label",label);
      setPickerOptions(node,values.map(item=>new Option(item.label,item.id)));
      node.value=values.some(i=>i.id===value) ? value : values[0]?.id;
      node.disabled=!!v.busy;
      // Let Escape dismiss just the picker, not T3's settings dialog.
      node.onkeydown=e=>{ if(e.key==="Escape" && node.matches(":open")) e.stopPropagation(); };
      node.onchange=()=>{
        if (!current()) return;
        fn(node.value);
        // Switching Home or saving a classifier replaces the focused select.
        if (!node.isConnected) requestAnimationFrame(()=>{
          const same=[...container.querySelectorAll(".mth-settings-picker")].find(p=>p.ariaLabel===label);
          same?.focus({preventScroll:true});
        });
      };
      return node;
    };
    function taskModel(h,creating=false) {
      const label=t("Organize tasks automatically","自动整理工作");
      const choices=[
        {id:"follow",label:t("Follow Home","跟随主对话")},
        {id:"claude",label:"Claude"},{id:"codex",label:"Codex"},
        {id:"off",label:t("Off","关闭")},
      ];
      const resolve=()=>organizers.resolve(h.classifier,creating ? undefined : options.homeInstance(h));
      const target=select(label,choices,resolve().mode,value=>{
        const classifier=value==="off" ? null : value;
        if (creating) { h.classifier=classifier; describe(); }
        else run(()=>options.patch(h,{classifier}));
      });
      const line=row(label,"",target);
      const help=el("p","settings-description");
      help.setAttribute("aria-live","polite");
      line.firstChild.append(help);
      function describe() {
        const choice=resolve();
        if (choice.mode==="off") help.textContent=t("Track tasks with +. Home still watches the work it launches.",
          "用 ＋ 手动记录工作。Home 仍会监看自己发起的工作。");
        else if (choice.paused==="local") help.textContent=t("Paused. Automatic organization requires local CLI access.",
          "自动整理已暂停，需要本机 CLI 访问权限。");
        else if (creating && choice.mode==="follow") help.textContent=t(
          "A lightweight model from the Home provider organizes chat excerpts and tasks using additional local CLI quota.",
          "按主对话的提供商选用轻量模型，整理对话摘录和工作摘要，额外使用本机默认 CLI 账号的额度。");
        else if (choice.paused==="provider") help.textContent=t("Paused. Select an available Claude or Codex provider.",
          "自动整理已暂停，请选择可用的 Claude 或 Codex 提供商。");
        else if (choice.paused) help.textContent=t("Paused. "+choice.label+" is unavailable. No other model will be used.",
          "自动整理已暂停。"+choice.label+" 不可用，不会改用其他模型。");
        else help.textContent=t(choice.label+" organizes new Home exchanges and recent task summaries using the default local CLI account. Uses additional quota.",
          "使用 "+choice.label+" 整理新对话摘录和近期工作摘要，额外使用本机默认 CLI 账号的额度。");
      }
      describe();
    }
    const input=(label,value,onchange)=>{
      const node=el("input","settings-input");
      node.setAttribute("aria-label",label);
      node.value=value;
      node.disabled=!!v.busy;
      node.oninput=()=>onchange(node.value);
      return node;
    };
    async function run(op) {
      if (v.busy) return;
      v.busy=true; v.error=""; v.confirm="";
      draw();
      try { await op(); }
      catch(e) {v.error=e.message || String(e);}
      finally {v.busy=false;v.draw();}
    }
    function switchTo(id) {
      v.id=id;v.create=!id;v.error="";v.confirm="";v.key=null;v.form={};
      renderSettings(container,v.options);
    }
    function confirm(name,title,help,warning,handler,style="") {
      if (v.confirm===name) {
        confirmation=row(title,warning,
          button(t("Cancel","取消"),()=>{v.confirm="";draw();}),
          button(t("Confirm","确认"),()=>run(handler),style || "primary"));
        return;
      }
      return row(title,help,button(title,()=>{v.confirm=name;draw();},style));
    }
    head.append(el("h2","settings-title","Home"));
    if (homes.length) {
      const list=homes.map(h=>({id:h.id,label:h.name}));
      list.push({id:"",label:t("New Home","新建 Home")});
      head.append(select(t("Configure Home","选择 Home"),list,v.create?"":home.id,switchTo));
      if (!v.create) head.append(button(t("+ New Home","＋ 新建 Home"),()=>switchTo("")));
    }
    if (!homes.length && options.setupNotice) {
      row("Home",options.setupNotice);
    } else if (v.create) {
      const form=v.form;
      form.name??=homes.length?"":"Home";
      form.path??=homes.length?"":options.defaultPath;
      const field=input(t("Name","名称"),form.name,x=>form.name=x);
      field.maxLength=60;
      row(t("Name","名称"),t("Each Home has its own chat and tasks. It uses T3’s default model with full access. Watch reports may use quota.",
        "每个 Home 都有独立的对话和工作清单，沿用 T3 默认模型，以完全访问模式运行。接收派工回报可能消耗额度。"),field);
      const path=input(t("Home folder","Home 文件夹"),form.path,x=>form.path=x);
      path.placeholder=options.defaultPath;
      const browse=options.browse ? [button(t("Browse…","浏览…"),async()=>{
        const picked=await options.browse();
        if (picked && current()) form.path=path.value=picked;
      })] : [];
      row(t("Home folder","Home 文件夹"),t("A dedicated local folder for instructions and memory. Home can still launch work in any available project.",
        "指令和记忆所属的本机文件夹。Home 仍可前往任意可用项目派工。"),path,...browse).classList.add("mth-settings-wide");
      const check=el("input","merge-check");
      check.type="checkbox";check.checked=!!form.merge;check.disabled=!!v.busy;
      check.onchange=()=>form.merge=check.checked;
      const label=el("label","merge");
      label.append(check,t("Allow appending rules to existing files","允许在已有文件末尾追加规则"));
      row(t("Home instructions","Home 指令"),t("After creation, edit instructions here for both Claude and Codex. Existing instructions are kept.",
        "创建后可在此填写 Claude 和 Codex 共用的指令。已有指令会保留。"),label);
      if (form.classifier===undefined) form.classifier="follow";
      taskModel(form,true);
      const submit=button(t("Create Home","创建 Home"),()=>run(async()=>{
        await options.create({...form});
        v.create=false;v.form={};v.id="";
      }),"primary");
      const actions=el("div","settings-actions");
      if (homes.length) actions.append(button(t("Cancel","取消"),()=>switchTo(home.id)));
      actions.append(submit);
      group.append(actions);
    } else {
      const h=home;
      row(h.name,h.path,el("span","settings-value",options.modelLabel(h)),
        button(t("Open Home","打开 Home"),()=>run(()=>options.open(h)),"primary"));
      const name=input(t("Display name","显示名称"),v.form.name??h.name,x=>v.form.name=x);
      name.maxLength=60;
      row(t("Display name","显示名称"),"",name,button(t("Rename","重命名"),()=>run(()=>{
        const value=name.value.trim();
        if (!value || homes.some(other=>other.id!==h.id && other.name.toLowerCase()===value.toLowerCase()))
          throw Error(t("Choose a unique name.","请输入不同的名称。"));
        options.patch(h,{name:value});
        v.form={};
      })));
      if (options.rulesReady(h)) {
        const instructions=options.editors.mount(h,zh);
        instructions.inert=!!(v.busy || options.changing);
        group.append(instructions);
      } else row(t("Home instructions","Home 指令"),
        t("Instructions are available when this Home is connected.","连接此 Home 后即可编辑指令。"));
      if (v.sources) {
        v.sources.panel.inert=!!(v.busy || options.changing);
        group.append(v.sources.panel);
      }
      const skills=el("div","skill-area");
      group.append(skills);
      options.skills.mount(skills,h);
      taskModel(h);
      const watchRow=confirm("all",h.watchAll?t("Stop watching all","停止全局监看"):t("Watch all threads","监看所有对话"),
        watchDescription(),
        h.watchAll?t("Keep individual watches only?","仅保留单独监看的对话？"):
          t("All projects, including other Homes’ launches, can wake this Home and use quota.","所有项目（含其他 Home 的派工）都可能唤醒此 Home 并使用额度。"),
        ()=>options.patch(h,{watchAll:!h.watchAll}));
      v.watchHelp=watchRow?.querySelector("p");
      confirm("fresh",t("Start fresh","重新开始"),t("Keep tasks, folder and model.","保留工作、文件夹和模型。"),
        t("Interrupt the current run and start a fresh thread? Its history is kept.","中断当前运行并开始新对话？原对话会保留。"),()=>options.startFresh(h));
      const remove=t("Remove Home","移除 Home");
      if (!removable) {
        if (v.confirm==="remove") v.confirm="";
        const disabled=button(remove);
        disabled.disabled=true;
        row(remove,homes.length===1 ? t("Keep at least one Home. Create another before removing this one.",
          "至少保留一个 Home。新建另一个 Home 后可移除此项。") :
          t("Another Home must be available before you remove this one.","请先确认另一个 Home 可以正常打开。"),disabled);
      } else confirm("remove",remove,t("Chats, files and shared skill links are kept. Unused chats move to Settled.",
        "保留对话、文件和共享技能链接。未使用的空对话会收入已结束。"),
        t("Remove “"+h.name+"” and stop its current run? Chats and files are kept.",
          "移除「"+h.name+"」并停止其当前运行？对话和文件会保留。"),
        ()=>options.remove(h),"danger");
    }
    const problem=v.error || (!homes.length && options.setupError);
    if (problem) {
      const error=el("p","settings-error",problem);
      error.setAttribute("role","alert");
      head.after(error);
    }
    page.onkeydown=e=>{if(e.key==="Escape" && v.confirm){e.preventDefault();e.stopPropagation();v.confirm="";draw();}};
    container.replaceChildren(page);
    container.scrollTop=scroll;
    if (focus && page.contains(focus)) focus.focus({preventScroll:true});
    if (v.error) page.querySelector(".mth-settings-error").scrollIntoView({block:"nearest"});
    if (confirmation) {
      confirmation.scrollIntoView({block:"nearest"});
      confirmation.querySelector("button").focus({preventScroll:true});
    }
  }
}

module.exports={renderSettings,setPickerOptions};
