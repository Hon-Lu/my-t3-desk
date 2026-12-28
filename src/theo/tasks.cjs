"use strict";

// Idle and Later wait for the user to come back, running work does not.
const NEEDS=0, IDLE=1, LATER=2, WORKING=3, COMPLETED=4;
// Saved cards from an older Desk also use discussion and review. Neither
// waits for the user. Only the live chats tell whether anything is running.
const states={
  decision:[NEEDS,"Needs your answer","等你回答"],
  approval:[NEEDS,"Needs approval","等待审批"],input:[NEEDS,"Question","等你回答"],
  action:[NEEDS,"Needs attention","需要处理"],failed:[NEEDS,"Failed","运行失败"],limited:[NEEDS,"Limit reached","额度不足"],
  request:[NEEDS,"Guest message","访客消息"],working:[WORKING,"Working","执行中"],
  discussion:[IDLE,"Idle","闲置"],review:[IDLE,"Idle","闲置"],ready:[IDLE,"Idle","闲置"],stopped:[IDLE,"Stopped","已停止"],
  paused:[LATER,"Later","稍后"],done:[COMPLETED,"Completed","已完成"],
};
const refKey=ref=>JSON.stringify([ref.environmentId,ref.threadId]);
const attention=status=>states[status]?.[0]===NEEDS;

// One row per card, plus watched chats no card accounts for. Later and
// Completed are the user's decision and stay put, so a chat below such a card
// gets its own row again once it needs the user or moves on.
function board(cards,links,{threads=()=>[],info=()=>undefined}={}) {
  const live=new Map(links.map(item=>[refKey(item),item]));
  const hidden=new Set(), extra=new Map();
  const rows=cards.filter(c=>states[c.status]).map(c=>{
    const manual=c.status==="paused" || c.status==="done";
    // Home's own activity does not tell which card it is working on.
    const chats=threads(c).filter(ref=>!ref.threadId.startsWith("home:"))
      .map(ref=>({...ref,...(live.get(refKey(ref)) || info(ref))}));
    for(const chat of chats) {
      const key=refKey(chat);
      if(!manual || (!attention(chat.status) && (c.status==="paused" || (chat.status!=="working" && !(chat.at>c.at)))))hidden.add(key);
      else if(attention(chat.status) && !live.has(key))extra.set(key,chat);
    }
    const alert=manual ? undefined : chats.find(chat=>attention(chat.status));
    const running=manual ? undefined : chats.find(chat=>chat.status==="working");
    const state=manual || c.status==="decision" ? c.status : alert ? alert.status : running ? "working" : "discussion";
    return {...c,state,alert,running};
  });
  // An open card takes precedence over a paused or completed one.
  const chats=[...links,...[...extra].filter(([key])=>!hidden.has(key)).map(([,chat])=>chat)]
    .filter(item=>states[item.status] && !hidden.has(refKey(item)))
    .map(item=>({...item,link:true,id:refKey(item),state:item.status}));
  return [...rows,...chats];
}
const byState=(a,b)=>states[a.state][0]-states[b.state][0] || b.at-a.at;

function ordered(cards, links, query="", options) {
  const q=query.trim().toLowerCase();
  return board(cards,links,options).filter(c=>
    !q || [c.title,c.number && "#"+c.number,c.summary,c.project,c.pending,c.origin]
      .some(text=>text && text.toLowerCase().includes(q))).sort(byState);
}

// Merging a chat into a card must never lower the count: a question on the
// card and an approval in its chat are two things for the user.
function needsCount(cards,links,options) {
  const rows=board(cards,links,options), waiting=new Set();
  for(const item of links)if(attention(item.status))waiting.add(refKey(item));
  for(const row of rows) {
    if(row.link) { if(attention(row.state))waiting.add(row.id); }
    else {
      if(row.status==="decision")waiting.add(row.id);
      if(row.alert)waiting.add(refKey(row.alert));
    }
  }
  return waiting.size;
}

function renderTasks(node,initial,reading) {
  const fresh=()=>({closed:true,scroll:0,query:""});
  const owner=c=>JSON.stringify([c.environmentId,c.home.id,c.home.path,c.thread?.id]);
  let identity=owner(initial), state=reading.tasks??=fresh();
  let ctx=initial, version, cards, disposed=false, archive, busy, toolbar, chat;
  const archiveSize=30;
  const t=(en,cn)=>ctx.zh?cn:en;
  const icon={
    search:"M17 17l4 4 M18 10.5a7.5 7.5 0 1 1-15 0a7.5 7.5 0 1 1 15 0", plus:"M5 12h14M12 5v14",
    back:"m10 5-7 7 7 7M3 12h18",up:"m6 15 6-6 6 6",down:"m6 9 6 6 6-6",right:"m9 6 6 6-6 6",left:"m15 6-6 6 6 6",
    link:"M5 19 19 5M6 5h13v13",close:"M5 5l14 14M5 19 19 5",
    yes:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3 3 7-7",
    ask:"M3 4h18v13H9l-6 4z M7 8h10M7 12h6",pause:"M8 5v14M16 5v14",
    live:"M7 4.5v15l12-7.5z",idle:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 12h8",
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
  function badge(status) {
    const group=states[status][0];
    const i=el("span","state");
    i.dataset.group=group;
    i.append(svg(["ask","idle","pause","live","yes"][group]));
    i.title=t(...states[status].slice(1));
    return i;
  }
  const options=()=>({threads:c=>ctx.threadsOf?.(c) ?? c.threads ?? [],info:ref=>ctx.threadInfo?.(ref)});
  const stateText=status=>t(...states[status].slice(1));
  // Needs you says what to do. The other rows show the outcome so far.
  function hint(c) {
    const flat=text=>text?.replace(/\s+/g," ").trim();
    if(c.link)return stateText(c.state)+(c.project?" · "+c.project:"");
    const alert=c.alert && c.alert.title+" · "+stateText(c.alert.status);
    if(states[c.state][0]===NEEDS)return [alert,flat(c.pending)].filter(Boolean).join(" · ") || stateText(c.state);
    return flat(c.summary) || (c.running ? c.running.title+" · "+stateText("working") : stateText(c.state));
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
    if(id && state.adding) {state.query="";state.search=false;}
    page.detail=id;
    state.confirm=false;state.adding=false;
    draw();
  }
  function back() {
    if(archive && !archive.detail) {archive=null;draw();}
    else enter(null);
  }
  function heading(text) { const title=el("strong","title",text);top.append(title); }
  // What waits for the user comes first without a heading. Later and Working
  // are labelled, and only completed work folds away.
  function taskRows(rows,showClear) {
    const open=rows.filter(c=>states[c.state][0]!==COMPLETED), closed=rows.slice(open.length);
    if(!open.length && showClear) {
      const empty=el("div","clear");
      empty.append(svg("yes"),t("No open tasks","目前没有进行中的工作"));
      area.append(empty);
    }
    appendRows(open.filter(c=>states[c.state][0]<=IDLE));
    for(const [group,title] of [[LATER,t("Later","稍后")],[WORKING,t("Working","执行中")]]) {
      const sub=open.filter(c=>states[c.state][0]===group);
      if(!sub.length)continue;
      const head=el("h3","zone",title);
      head.append(el("small","total",sub.length));
      area.append(head);
      appendRows(sub);
    }
    if(!closed.length)return;
    const title=t("Completed","已完成");
    const toggle=button(title,()=>{
      const scroll=area.scrollTop;
      state.closed=!state.closed;
      draw(scroll);
    },"group",state.closed?"right":"down");
    toggle.setAttribute("aria-expanded",String(!state.closed));
    toggle.append(title,el("small","total",closed.length));
    area.append(toggle);
    if(!state.closed)appendRows(closed);
  }
  function appendRows(rows) {
    for(const c of rows) {
      const b=button(c.title+" · "+stateText(c.state),()=>enter(c.id),"row");
      const copy=el("span","copy");
      copy.append(el("span","label",c.title),el("span","hint",hint(c)));
      b.replaceChildren(badge(c.state),c.link?el("small","new",t("New","新")):el("small","num","#"+c.number),copy,el("small","age",age(c.at)));
      b.dataset.group=states[c.state][0];
      if(!c.link)drag(b,c);
      area.append(b);
    }
  }
  // Imported flags describe the original chat at import time. The live shell
  // takes precedence, especially once a resumed task moves to this Home.
  const sourceRef=c=>c.link?c:c.source || {environmentId:ctx.environmentId,threadId:c.threadId};
  function sourceStatus(c) {
    const {threadId,environmentId}=sourceRef(c);
    if(!threadId)return "missing";
    if(threadId===ctx.thread.id && environmentId===ctx.environmentId)return "current";
    const legacy=c.source && c.source.threadId!==c.threadId ? undefined : c.legacy;
    const available=ctx.isThreadAvailable?.(threadId,environmentId) ?? !(legacy?.archived || legacy?.missing);
    return available?"open":c.legacy?.archived?"archived":"missing";
  }
  // Read a chat only while its page is open. A newer state of the same chat
  // reads it once more, and leaving the page drops a late answer.
  function readChat(c) {
    const key=JSON.stringify([c.id,c.status,c.at]);
    if(chat?.key===key)return chat;
    const page=chat={key,id:c.id,loading:true,value:chat?.id===c.id?chat.value:undefined};
    Promise.resolve().then(()=>ctx.readThread?.(sourceRef(c))).catch(()=>null).then(value=>{
      if(disposed || chat!==page)return;
      page.loading=false;page.value=value;
      draw(area.scrollTop);
    });
    return page;
  }
  function section(title) { area.append(el("h3","sub",title)); }
  function chatBody(c) {
    const {loading,value}=readChat(c);
    if(!value)return area.append(el("div","empty",loading ? t("Loading chat…","正在读取对话…") :
      t("Can’t read this chat. Open it from Source.","无法读取此对话，请从来源对话打开。")));
    section(t("Latest request","最近的需求"));
    area.append(value.user ? el("blockquote","quote",value.user) : el("div","empty",t("No message from you yet","还没有你发出的消息")));
    section(t("Latest reply","最近的回复"));
    area.append(value.summary ? el("div","note",value.summary) : el("div","empty",t("No reply yet","还没有回复")));
  }
  // The chats doing the work, each with its live state.
  function execution(c) {
    const {threads,info}=options();
    let refs=threads(c);
    if(!refs.length && c.threadId?.startsWith("home:"))refs=[{environmentId:ctx.environmentId,threadId:c.threadId}];
    if(!refs.length)return;
    section(t("Working chats","执行对话"));
    for(const ref of refs) {
      const line=el("div","chat"), live=info(ref);
      if(ref.threadId===ctx.thread.id && ref.environmentId===ctx.environmentId) {
        line.append(el("span","here",ctx.home.name+t(" · This chat"," · 当前对话")));
      } else {
        const title=live?.title || ref.title || t("Untitled","未命名");
        const open=()=>ctx.isThreadAvailable?.(ref.threadId,ref.environmentId) ?? true;
        if(live?.status)line.append(badge(live.status));
        if(open())line.append(button(title+" ↗",()=>open()?go(ref.threadId,ref.environmentId):draw(area.scrollTop),"plain"));
        else line.append(el("span","here",title));
        line.append(el("small","meta",live?.status ? stateText(live.status) : t("Chat unavailable","对话不可用")));
      }
      area.append(line);
    }
  }
  let shownSource, shownStatus;
  function detail(c,rows) {
    const items=rows, at=items.indexOf(c);
    const prev=button(t("Previous","上一项"),()=>enter(items[at-1].id),"btn","up");
    const next=button(t("Next","下一项"),()=>enter(items[at+1].id),"btn","down");
    prev.disabled=at<1;
    next.disabled=at>=items.length-1;
    top.append(button(archive?t("Back to archive","返回归档"):t("Back to tasks","返回工作列表"),back,"btn","back"));
    heading(archive?t("Archive","归档"):t("Tasks","工作"));
    top.append(el("span","meta",(at+1)+" / "+items.length),prev,next);
    const line=el("div","line"), title=el("h2","name",c.title);
    line.append(title);
    if(!c.link) {
      drag(title,c);
      const atButton=button(t("Reference in Home","引用到 Home 草稿"),()=>ctx.reference(refText(c)));
      atButton.textContent="@";
      line.append(atButton);
    }
    const desc=el("div","meta");
    desc.append(badge(c.state),stateText(c.state)+" · "+(c.link?t("New","新"):"#"+c.number)+" · "+age(c.at));
    const source=el("div","meta",t("Source","来源对话"));
    shownSource=c;
    shownStatus=sourceStatus(c);
    if(shownStatus==="current") source.append(el("span","here",ctx.home.name+t(" · Current"," · 当前")));
    else if(shownStatus==="archived") source.append(t("Archived chat","已归档对话"));
    else if(shownStatus==="missing") source.append(t("Chat unavailable","对话不可用"));
    else source.append(button(t("Open original chat ↗","打开来源对话 ↗"),()=>
      sourceStatus(c)==="open"?go(sourceRef(c).threadId,sourceRef(c).environmentId):draw(area.scrollTop),"plain"));
    area.append(line,desc,source);
    if(c.link)return chatBody(c);
    if(c.legacy && c.summary) {
      section(t("Summary","摘要"));
      area.append(el("div","note",c.summary));
    }
    if(c.pending && c.status!=="done") {
      section(t("Pending","待确认"));
      area.append(el("div","pending",c.pending));
    }
    execution(c);
    const history=c.history || [];
    if(history.length) {
      section(t("Conversation excerpts","对话摘录"));
      for (const e of history) {
        const article=el("article","note");
        article.append(el("small","meta",age(e.at)));
        if(e.report)article.append(el("small","meta",t("Report · ","回报 · ")+e.report));
        if(e.user)article.append(el("blockquote","quote",e.user));
        if(e.summary)article.append(el("p","answer",e.summary));
        area.append(article);
      }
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
      page.cards=result.cards.map(c=>({...c,state:c.status}));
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
  function closeSearch() {state.search=false;state.query="";state.closed=true;back();}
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
        state.query=search.value;state.scroll=0;state.closed=!state.query.trim();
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
      taskRows(rows,!state.query && !loading && !error);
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
    // Tell a turn that needed no change apart from one that failed.
    const last=ctx.work.outcome?.();
    if(last && !state.query && !loading && !error) {
      const text={updated:t("updated","已更新"),none:t("nothing to record","无需记录"),failed:t("failed","失败"),
        running:t("not finished","未完成")}[last.result];
      const line=el("div","outcome",t("Last organized turn: ","最近一次整理：")+text+" · "+age(last.at));
      line.dataset.result=last.result;
      area.append(line);
    }
  }
  function draw(scroll) {
    area.replaceChildren();bottom.replaceChildren();
    const page=archive || state;
    const all=archive ? archive.cards : ordered(ctx.work.list(),ctx.links,"",options());
    const rows=archive || !state.query.trim() ? all : ordered(ctx.work.list(),ctx.links,state.query,options());
    // A chat that just moved into a card continues there.
    const item=rows.find(r=>r.id===page.detail) || (page.detail?.startsWith("[") &&
      rows.find(r=>!r.link && options().threads(r).some(ref=>refKey(ref)===page.detail)));
    if(item)page.detail=item.id;
    if(item) {
      toolbar=null;top.replaceChildren();
      detail(item,rows);
    } else {
      shownSource=chat=null;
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
      archive=toolbar=version=chat=null;
      busy=false;
    }
    ctx=next;
    const key=JSON.stringify([ctx.zh,ctx.home.name,ctx.organizer,ctx.links,ctx.work.outcome?.(),
      ctx.work.list().map(c=>options().threads(c).map(ref=>[ref,options().info(ref)])),ctx.work.error(),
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
module.exports={renderTasks,ordered,needsCount};
