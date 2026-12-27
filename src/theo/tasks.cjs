"use strict";

const sections=[
  ["Needs you","需要你"], ["In progress","进行中"], ["Later","稍后"], ["Completed","已完成"],
];
const states={
  decision:[0,"Needs input","等你决定"],review:[0,"For review","待验收"],
  approval:[0,"Needs approval","等待审批"],input:[0,"Question","等你回答"],
  action:[0,"Needs attention","需要处理"],failed:[0,"Failed","运行失败"],limited:[0,"Limit reached","额度不足"],
  request:[0,"Guest message","访客消息"],working:[1,"Running","执行中"],discussion:[1,"Discussing","讨论中"],
  paused:[2,"Paused","已暂缓"],done:[3,"Accepted","已验收"],ready:[3,"Finished","已结束"],
};

function ordered(cards, links, query="") {
  const q=query.trim().toLowerCase();
  const children=links.map(item=>({...item,link:true,id:JSON.stringify([item.environmentId,item.threadId])}));
  return [...cards,...children].filter(c=>states[c.status] &&
    (!q || [c.title,c.number && "#"+c.number,c.summary,c.project,c.pending,c.origin]
      .some(text=>text && text.toLowerCase().includes(q))))
    .sort((a,b)=>states[a.status][0]-states[b.status][0] || b.at-a.at);
}

function renderTasks(node,initial,reading) {
  const fresh=()=>({closed:[false,false,false,true],scroll:0,query:""});
  const owner=c=>JSON.stringify([c.environmentId,c.home.id,c.home.path,c.thread?.id]);
  let identity=owner(initial), state=reading.tasks??=fresh();
  let ctx=initial, version, cards, disposed=false, archive, busy, toolbar;
  const archiveSize=30;
  const t=(en,cn)=>ctx.zh?cn:en;
  const icon={
    search:"M17 17l4 4 M18 10.5a7.5 7.5 0 1 1-15 0a7.5 7.5 0 1 1 15 0", plus:"M5 12h14M12 5v14",
    back:"m10 5-7 7 7 7M3 12h18",up:"m6 15 6-6 6 6",down:"m6 9 6 6 6-6",right:"m9 6 6 6-6 6",left:"m15 6-6 6 6 6",
    link:"M5 19 19 5M6 5h13v13",close:"M5 5l14 14M5 19 19 5",
    yes:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3 3 7-7",
    ask:"M3 4h18v13H9l-6 4z M7 8h10M7 12h6",pause:"M8 5v14M16 5v14",
    live:"M12 2a10 10 0 1 0 10 10M12 7v5l3 2",review:"M4 4h16v16H4zM8 12l3 3 5-6",
    settings:"M3 6h18M3 12h18M3 18h18M8 4v4M15 10v4M10 16v4",
  };
  const el=(tag,name,text)=>{
    const e=document.createElement(tag);
    e.className="mtw-"+name;
    if (text!=null) e.textContent=text;
    return e;
  };
  function svg(name) {
    const ns="http://www.w3.org/2000/svg", e=document.createElementNS(ns,"svg"),p=document.createElementNS(ns,"path");
    p.setAttribute("d",icon[name]); e.setAttribute("viewBox","0 0 24 24");e.setAttribute("aria-hidden","true");
    e.append(p);
    return e;
  }
  const button=(label,fn,kind="btn",glyph)=>{
    const b=el("button",kind);
    b.type="button";
    b.title=label;
    b.setAttribute("aria-label",label);
    b.onclick=async()=>{
      if(disposed || busy || !b.isConnected) return;
      const current=state;
      try { await fn(); } catch(e) { if(!disposed && current===state)ctx.warn(e); }
    };
    b.append(glyph ? svg(glyph) : label);
    return b;
  };
  const root=el("div","desk");
  const top=el("div","top"), area=el("div","area"), bottom=el("div","bottom");
  root.append(top,area,bottom);
  node.replaceChildren(root);
  function age(at) {
    if(!Number.isFinite(at))return "";
    const n=Math.max(0,Math.floor((Date.now()-at)/60000));
    return n<1?t("now","刚刚"):n<60?n+t("m"," 分"):n<1440?Math.floor(n/60)+t("h"," 小时"):Math.floor(n/1440)+t("d"," 天");
  }
  function badge(c) {
    const group=states[c.status][0];
    const i=el("span","state");
    i.dataset.group=group;
    i.append(svg(c.status==="review"?"review":["ask","live","pause","yes"][group]));
    i.title=t(...states[c.status].slice(1));
    return i;
  }
  const refText=c=>t("[Task #","[任务 #")+c.number+"] "+c.title;
  function drag(b,c) {
    b.draggable=true;
    b.ondragstart=e=>{
      e.dataTransfer.effectAllowed="copy";
      e.dataTransfer.setData("text/plain",refText(c));
    };
  }
  function go(threadId,environmentId=ctx.environmentId) {
    return ctx.visit({environmentId,threadId});
  }
  function enter(id) {
    const page=archive || state;
    if(!page.detail) page.scroll=area.scrollTop;
    if(id && state.adding) {state.query="";state.search=false;state.closed[1]=false;}
    page.detail=id;
    state.confirm=false;state.adding=false;
    draw();
  }
  function back() {
    if(archive && !archive.detail) {archive=null;draw();}
    else enter(null);
  }
  function heading(text) { const title=el("strong","title",text);top.append(title); }
  function groupRows(rows,idx,showClear) {
    const sub=rows.filter(c=>states[c.status][0]===idx);
    if(!sub.length) {
      if(idx===0 && showClear) {
        const hint=el("div","clear");
        hint.append(svg("yes"),t("Nothing needs your attention","目前没有需要你处理的工作"));
        area.append(hint);
      }
      return;
    }
    const title=t(...sections[idx]);

    const toggle=button(title,()=>{
      const scroll=area.scrollTop;
      state.closed[idx]=!state.closed[idx];
      draw(scroll);
    },"group",state.closed[idx]?"right":"down");
    toggle.setAttribute("aria-expanded",String(!state.closed[idx]));
    toggle.append(title,el("small","total",sub.length));
    area.append(toggle);
    if(state.closed[idx]) return;
    appendRows(sub);
  }
  function appendRows(rows) {
    for(const c of rows) {
      const desc=t(...states[c.status].slice(1));
      const b=button(c.title+" · "+desc,()=>c.link ? go(c.threadId,c.environmentId) : enter(c.id),"row");
      const copy=el("span","copy");
      copy.append(el("span","label",c.title));
      if(states[c.status][0]===0)copy.append(el("span","hint",c.pending || desc));
      b.replaceChildren(badge(c),c.link?svg("link"):el("small","num","#"+c.number),copy,el("small","age",age(c.at)));
      if(!c.link)drag(b,c);
      area.append(b);
    }
  }
  // Imported flags describe the original chat at import time. The live shell
  // takes precedence, especially once a resumed task moves to this Home.
  function sourceStatus(c) {
    if(!c.threadId)return "missing";
    if(c.threadId===ctx.thread.id)return "current";
    const available=ctx.isThreadAvailable?.(c.threadId) ?? !(c.legacy?.archived || c.legacy?.missing);
    return available?"open":c.legacy?.archived?"archived":"missing";
  }
  let shownSource, shownStatus;
  function detail(c,rows) {
    const items=rows.filter(row=>!row.link), at=items.indexOf(c);
    const prev=button(t("Previous","上一项"),()=>enter(items[at-1].id),"btn","up");
    const next=button(t("Next","下一项"),()=>enter(items[at+1].id),"btn","down");
    prev.disabled=at<1;
    next.disabled=at>=items.length-1;
    top.append(button(archive?t("Back to archive","返回归档"):t("Back to tasks","返回工作列表"),back,"btn","back"));
    heading(archive?t("Archive","归档"):t("Tasks","工作"));
    top.append(el("span","meta",(at+1)+" / "+items.length),prev,next);
    const line=el("div","line"), title=el("h2","name",c.title);
    drag(title,c);
    const atButton=button(t("Reference in Home","引用到 Home 草稿"),()=>ctx.reference(refText(c)));
    atButton.textContent="@";
    line.append(title,atButton);
    const desc=el("div","meta");
    desc.append(badge(c),t(...states[c.status].slice(1))+" · #"+c.number+" · "+age(c.at));
    const source=el("div","meta",t("Source","来源对话"));
    shownSource=c;
    shownStatus=sourceStatus(c);
    if(shownStatus==="current") source.append(el("span","here",ctx.home.name+t(" · Current"," · 当前")));
    else if(shownStatus==="archived") source.append(t("Archived chat","已归档对话"));
    else if(shownStatus==="missing") source.append(t("Chat unavailable","对话不可用"));
    else source.append(button(t("Open original chat ↗","打开来源对话 ↗"),()=>
      sourceStatus(c)==="open"?go(c.threadId):draw(area.scrollTop),"plain"));
    area.append(line,desc,source);
    function section(title) { area.append(el("h3","sub",title)); }
    if(c.legacy && c.summary) {
      section(t("Summary","摘要"));
      area.append(el("div","note",c.summary));
    }
    if(c.pending && c.status!=="done") {
      section(t("Pending","待确认"));
      area.append(el("div","pending",c.pending));
    }
    const history=c.history || [];
    if(history.length) {
      section(t("Conversation excerpts","对话摘录"));
      for (const e of history) {
        const article=el("article","note");
        article.append(el("small","meta",age(e.at)));
        if(e.user)article.append(el("blockquote","quote",e.user));
        if(e.summary)article.append(el("p","answer",e.summary));
        area.append(article);
      }
    }
    const related=ctx.links.filter(w=>history.some(e=>[e.user,e.summary].some(text=>
      text?.includes("/"+w.environmentId+"/"+w.threadId+")"))));
    if(related.length) {
      section(t("Related chats","相关对话"));
      for(const w of related) area.append(button(w.title+" ↗",()=>go(w.threadId,w.environmentId),"plain"));
    }
    if(archive || c.status==="done") return;
    if(state.confirm) {
      bottom.append(el("span","meta",t("Close this task?","确认验收此工作？")),
        button(t("Cancel","取消"),()=>{state.confirm=false;draw(area.scrollTop);}),
        button(t("Accept and close","验收并完成"),()=>change("accept",c.id),"primary"));
    } else {
      const paused=c.status==="paused";
      bottom.append(button(paused?t("Resume","继续"):t("Later","稍后"),()=>change(paused?"resume":"pause",c.id)),
        button(t("Accept","验收完成"),()=>{state.confirm=true;draw(area.scrollTop);},"primary"));
    }
  }
  async function change(method,arg) {
    const current=state;
    busy=true;
    draw(area.scrollTop);
    let card;
    try {
      card=await ctx.work[method](arg);
      if(!card && method!=="retry")throw Error(method==="track"
        ? t("Enter a name or wait for a reply.","请输入名称，或等待对话回复。")
        : t("This task has changed. Check its current status.","工作已变更，请检查当前状态。"));
    } finally {
      if(!disposed && current===state) {
        busy=false;
        if(!card || method==="retry")draw(area.scrollTop);
        else if(method==="track") {state.draft="";enter(card.id);}
        else back();
      }
    }
  }
  function failure(message,retry) {
    area.append(el("div","error",message));
    if(retry)area.append(button(t("Retry","重试"),retry));
  }
  // Only explicit navigation or submission reads older tasks. A later request,
  // Back or switching Home invalidates the previous page, including errors.
  async function loadArchive(query,offset=0) {
    query=query.trim();
    if(archive?.loading && archive.query===query && archive.offset===offset)return;
    if(!archive)state.scroll=area.scrollTop;
    const page=archive={query,text:archive?.text ?? query,offset,cards:[],scroll:0,loading:true};
    draw();
    try {
      const result=await ctx.work.archive(query,offset);
      if(disposed || archive!==page)return;
      page.cards=result.cards;
      page.total=result.total;
    } catch(error) {
      if(disposed || archive!==page)return;
      page.error=error.message || t("Archive unavailable","无法读取归档");
    }
    page.loading=false;
    draw();
  }
  function archivedList(page) {
    const {query,offset,cards,total}=page;
    if(page.loading)return area.append(el("div","empty",t("Loading archive…","正在读取归档…")));
    if(page.error)return failure(page.error,()=>loadArchive(query,offset));
    appendRows(cards);
    if(!cards.length)area.append(el("div","empty",t("No matching tasks","没有匹配的工作")));
    const prev=button(t("Previous page","上一页"),()=>loadArchive(query,offset-archiveSize),"btn","left");
    const next=button(t("Next page","下一页"),()=>loadArchive(query,offset+archiveSize),"btn","right");
    prev.disabled=!offset;
    next.disabled=offset+archiveSize>=total;
    const range=cards.length?(offset+1)+"–"+(offset+cards.length)+" / "+total:String(total);
    bottom.append(el("span","range",t("Archive","归档")+" · "+range),prev,next);
  }
  function closeSearch() {state.search=false;state.query="";state.closed[3]=true;back();}
  function submitOnEnter(text,submit) {
    text.onkeydown=e=>{
      if(e.key!=="Enter" || e.isComposing || e.repeat)return;
      e.preventDefault();submit.click();
    };
  }
  function listToolbar() {
    const mode=t("en","zh")+(archive?"archive":state.adding?"add":state.search?"search":"list");
    // Keep the actual input (including IME composition, focus and selection)
    // while data changes underneath it or a previous search finishes.
    if(toolbar===mode)return;
    toolbar=mode;
    top.replaceChildren();
    if(archive) {
      const search=el("input","input");
      search.placeholder=t("Search archive","搜索归档");search.setAttribute("aria-label",search.placeholder);
      search.value=archive.text;
      search.oninput=()=>archive.text=search.value;
      const submit=button(t("Search archive","搜索归档"),()=>loadArchive(search.value),"btn","search");
      submitOnEnter(search,submit);
      top.append(button(t("Back to tasks","返回工作列表"),back,"btn","back"),search,submit);
    } else if(state.adding) {
      const text=el("input","input");
      text.placeholder=t("Task name or leave blank for latest reply","输入名称或留空以追踪最新回复");
      text.setAttribute("aria-label",text.placeholder);text.maxLength=100;
      text.value=state.draft || "";
      text.oninput=()=>state.draft=text.value;
      const add=button(t("Add","添加"),()=>change("track",text.value.trim()),"primary");
      submitOnEnter(text,add);
      top.append(text,add,button(t("Cancel","取消"),back,"btn","close"));
    } else if(state.search) {
      const search=el("input","input");
      search.placeholder=t("Search tasks","搜索工作");search.setAttribute("aria-label",search.placeholder);
      search.value=state.query;search.oninput=()=>{
        state.query=search.value;state.scroll=0;state.closed=state.query ? [false,false,false,false] : [false,false,false,true];
        draw();
      };
      top.append(search,button(t("Close search","关闭搜索"),closeSearch,"btn","close"));
    } else {
      heading(t("Tasks","工作"));
      top.append(button(t("Search tasks","搜索工作"),()=>{state.search=true;draw();},"btn","search"),
        button(t("Track a task","记录工作"),()=>{state.adding=true;draw();},"btn","plus"),
        button(t("Automatic task settings","自动整理工作设置"),()=>ctx.settings(),"btn","settings"));
    }
    const input=top.querySelector("input");
    if(input)queueMicrotask(()=>input.focus());
  }
  function fill(rows) {
    const error=ctx.work.error(), loading=ctx.work.loading?.();
    if(loading)area.append(el("div","empty",t("Loading tasks…","正在读取工作…")));
    else if(error)failure(error,ctx.work.retry && ctx.work.canRetry?.()!==false ? ()=>change("retry") : null);
    else if(ctx.organizer?.paused)area.append(button(
      t("Automatic organization paused · Check settings","自动整理已暂停 · 查看设置"),()=>ctx.settings(),"error"));
    if(!rows.length && state.query && !loading && !error)area.append(el("div","empty",t("No matching tasks","没有匹配的工作")));
    else {
      sections.forEach((_,i)=>groupRows(rows,i,!state.query && !loading && !error));
      if (!rows.length && !loading && !error && ctx.organizer?.mode==="off")
        area.append(button(t("Track with + or turn on automatic organization","用 ＋ 记录工作，或开启自动整理"),()=>ctx.settings(),"empty"));
    }
    const count=ctx.work.archiveCount?.();
    if(count>0 && !state.adding) {
      const label=state.query.trim()?t("Search archive","搜索归档"):t("Archived tasks","已归档工作");
      const open=button(label,()=>loadArchive(state.query),"group","right");
      open.append(label,el("small","total",count));
      area.append(open);
    }
  }
  function draw(scroll) {
    area.replaceChildren();bottom.replaceChildren();
    const page=archive || state;
    const rows=archive ? archive.cards : ordered(ctx.work.list(),ctx.links,state.query);
    const item=rows.find(r=>r.id===page.detail);
    if(item) {
      toolbar=null;top.replaceChildren();
      detail(item,rows);
    } else {
      shownSource=null;
      page.detail=null;
      listToolbar();
      const field=top.querySelector("input");
      if(field)field.readOnly=!!busy;
      for(const b of top.querySelectorAll("button"))b.disabled=false;
      if(archive)archivedList(archive);
      else fill(rows);
    }
    if(busy)for(const b of root.querySelectorAll("button"))b.disabled=true;
    area.scrollTop=scroll??(item?0:page.scroll);
  }
  function sync(next) {
    if(disposed)return;
    const nextOwner=owner(next);
    if(nextOwner!==identity) {
      identity=nextOwner;
      state=reading.tasks=fresh();
      archive=toolbar=version=null;
      busy=false;
    }
    ctx=next;
    const key=JSON.stringify([ctx.zh,ctx.home.name,ctx.organizer,ctx.links,ctx.work.error(),
      ctx.work.canRetry?.(),ctx.work.loading?.(),ctx.work.archiveCount?.()]);
    const latest=ctx.work.list();
    if(key===version && latest===cards && (!shownSource || shownStatus===sourceStatus(shownSource)))return;
    if(cards!==latest && !busy)state.confirm=false;
    cards=latest;
    const prior=version;
    version=key;
    draw(prior?area.scrollTop:undefined);
  }
  root.onkeydown=e=>{
    if(e.key!=="Escape"||e.isComposing)return;
    if(busy) { e.preventDefault();e.stopPropagation();return; }
    if(state.confirm){state.confirm=false;draw(area.scrollTop);}
    else if(archive||state.detail||state.adding)back();
    else if(state.search)closeSearch();
    else return;
    e.preventDefault(); e.stopPropagation();
  };
  sync(ctx);
  return {sync,dispose(){
    disposed=true;state.confirm=false;
    if(!archive && !state.detail)state.scroll=area.scrollTop;
    root.remove();
  }};
}
module.exports={renderTasks,ordered};
