"use strict";

// One database per desktop environment and Home, outside the checkout,
// native chat DB, renderer profile and replaceable helper/asset directories.
const fs=require("node:fs");
const path=require("node:path");
const {randomUUID}=require("node:crypto");
const {DatabaseSync}=require("node:sqlite");

const month=30*86400000;
const statuses=new Set(["discussion","review","decision","paused","done"]);
const editable=c=>c && c.status!=="paused" && c.status!=="done";
const key=s=>s.normalize("NFKC").toLowerCase().replace(/[\p{Cc}\p{Cf}]/gu," ").trim()
  .replace(/[\s\p{Pd}]+/gu,"").replace(/[。.!?]+$/gu,"");
const safe=id=>typeof id==="string" && /^[a-z0-9_-]{1,128}$/i.test(id);
function location({t3,env,homeId},create) {
  if (!path.isAbsolute(t3) || !safe(env) || !safe(homeId)) throw Error("Invalid Home identity");
  let dir=t3;
  for (const part of ["my-t3-frontend","home-work",env]) {
    dir=path.join(dir,part);
    if (create) {
      try {fs.mkdirSync(dir,{mode:0o700});} catch(e){if(e.code!=="EEXIST")throw e;}
    }
    const st=fs.lstatSync(dir,{throwIfNoEntry:false});
    if (st && !st.isDirectory()) throw Error("Unexpected Home directory");
  }
  const file=path.join(dir,homeId+".sqlite");
  for (const suffix of ["","-journal","-wal","-shm"]) {
    const st=fs.lstatSync(file+suffix,{throwIfNoEntry:false});
    if (st && (!st.isFile() || st.nlink!==1)) throw Error("Unexpected Home database path");
  }
  return file;
}

function transact(db,fn,write=true) {
  db.exec(write?"BEGIN IMMEDIATE":"BEGIN");
  try {
    const result=fn();
    db.exec("COMMIT");
    return result;
  } catch(e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
}

function openStore(scope,readOnly=false) {
  const file=location(scope,!readOnly);
  const db=new DatabaseSync(file,{readOnly});
  try {
    db.exec("PRAGMA busy_timeout=4000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL");
    const version=()=>db.prepare("PRAGMA user_version").get().user_version;
    if (!readOnly && !version()) transact(db,()=>{
      if (version()) return;
      if (db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) throw Error("Unexpected database");
      db.exec("CREATE TABLE owner(env TEXT, home TEXT, seeded INTEGER DEFAULT 0);" +
        "CREATE TABLE cards(number INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, status TEXT NOT NULL," +
        " at INTEGER NOT NULL, title_key TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL);" +
        "CREATE INDEX card_age ON cards(status,at DESC);" +
        "CREATE INDEX card_title ON cards(title_key);" +
        "CREATE TABLE claims(seq INTEGER PRIMARY KEY, receipt TEXT NOT NULL UNIQUE);" +
        "PRAGMA user_version=1");
      db.prepare("INSERT INTO owner(env,home) VALUES(?,?)").run(scope.env,scope.homeId);
    });
    if (version()!==1 || !db.prepare("SELECT 1 FROM owner WHERE env=? AND home=?").get(scope.env,scope.homeId))
      throw Error("Wrong Home or unsupported database version");
    return db;
  } catch(e) { db.close(); throw e; }
}

// source is where the work began. threads are the chats doing it. Cards saved
// by an older Desk have neither.
const linked=ref=>["environmentId","threadId"].every(k=>typeof ref?.[k]==="string" && ref[k].length>0 && ref[k].length<=500) &&
  (ref.title==null || (typeof ref.title==="string" && ref.title.length<=120));
function origin(db,card) {
  card.source??={environmentId:db.prepare("SELECT env FROM owner").get().env,threadId:card.threadId};
}
function validate(c) {
  if (!c?.id || !c.threadId || !c.title || !Number.isSafeInteger(c.at) || !statuses.has(c.status) ||
      !["id","threadId","title","origin","summary","pending"].every(k=>typeof c[k]==="string") ||
      !Array.isArray(c.history) || c.history.length>10 || c.history.some(e=>!e || !Number.isSafeInteger(e.at) ||
        typeof e.summary!=="string" || typeof e.user!=="string") ||
      (c.source!=null && !linked(c.source)) || (c.threads!=null && (!Array.isArray(c.threads) || c.threads.length>12 || !c.threads.every(linked))) ||
      (c.beforePause!=null && !["discussion","decision","review"].includes(c.beforePause))) throw Error("Invalid Home task");
}

function decode(row) {
  if (!row) return;
  const card={...JSON.parse(row.body),number:row.number,rev:row.revision};
  validate(card);
  return card;
}
function insert(db,card,preferred=null) {
  validate(card);
  const {number,rev,...body}=card;
  if (preferred) {
    // A CLI import may precede the first renderer migration. Legacy cards
    // have no Home number yet. Preserve existing Home references by moving
    // only a provisional imported card, never a previous Home task.
    const conflict=db.prepare("SELECT id FROM cards WHERE number=?").get(preferred);
    if (conflict) {
      if (!conflict.id.startsWith("legacy:")) throw Error("Duplicate Home task number");
      db.prepare("UPDATE cards SET number=(SELECT max(number)+1 FROM cards) WHERE number=?").run(preferred);
    }
  }
  db.prepare("INSERT INTO cards(number,id,status,at,title_key,revision,body) VALUES(?,?,?,?,?,1,?)")
    .run(preferred,card.id,card.status,card.at,key(card.title),JSON.stringify(body));
}
function replace(db,card) {
  validate(card);
  const {number,rev,...body}=card;
  db.prepare("UPDATE cards SET status=?,at=?,body=?,revision=revision+1 WHERE id=? AND revision=?")
    .run(body.status,body.at,JSON.stringify(body),body.id,rev);
}
function existing(db,id) {
  return decode(db.prepare("SELECT * FROM cards WHERE id=?").get(id));
}
function snapshot(db,now) {
  const cutoff=now-month;
  const cards=db.prepare("SELECT * FROM cards WHERE status!='done' OR at>? ORDER BY at DESC,number DESC")
    .all(cutoff).map(decode);
  const archived=db.prepare("SELECT count(*) AS n FROM cards WHERE status='done' AND at<=?").get(cutoff).n;
  const first=db.prepare("SELECT min(at) AS at FROM cards WHERE status='done' AND at>?").get(cutoff).at;
  const outcome=hasOutcomes(db) ? {...db.prepare("SELECT at,result,detail FROM outcomes ORDER BY seq DESC LIMIT 1").get()} : {};
  return {cards,archived,outcome:outcome.result ? outcome : null,expires:first==null ? null : first+month,seeded:!!db.prepare("SELECT seeded FROM owner").get().seeded};
}
function archive(db,{query="",offset=0},now) {
  if (!Number.isSafeInteger(offset) || offset<0 || typeof query!=="string") throw Error("Invalid archive page");
  const needle=query.trim().toLowerCase();
  const where=" FROM cards WHERE status='done' AND at<=?"+(needle?" AND matches_task(number,body)":"");
  if (needle) db.function("matches_task",(number,body)=>{
    const c=JSON.parse(body);
    return Number(["#"+number,c.title,c.origin,c.summary,...c.history.map(h=>h.summary)]
      .some(s=>s?.toLowerCase().includes(needle)));
  });
  const cutoff=now-month;
  const total=db.prepare("SELECT count(*) AS n"+where).get(cutoff).n;
  const cards=db.prepare("SELECT *"+where+" ORDER BY at DESC,number DESC LIMIT 30 OFFSET ?").all(cutoff,offset).map(decode);
  return {cards,total};
}

// One result per organized turn: updated, none or failed. It starts as running,
// so a turn cut off by a reload or crash never looks like nothing to record.
const hasOutcomes=db=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='outcomes'").get();
function settle(db,receipt,result,detail,at) {
  if (!["running","updated","none","failed"].includes(result) || typeof detail!=="string" || detail.length>40)
    throw Error("Invalid organizer result");
  db.exec("CREATE TABLE IF NOT EXISTS outcomes(seq INTEGER PRIMARY KEY, receipt TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, result TEXT NOT NULL, detail TEXT NOT NULL)");
  db.prepare("INSERT INTO outcomes(receipt,at,result,detail) VALUES(?,?,?,?) "+
    "ON CONFLICT(receipt) DO UPDATE SET at=excluded.at,result=excluded.result,detail=excluded.detail").run(receipt,at,result,detail);
  db.exec("DELETE FROM outcomes WHERE seq<=(SELECT max(seq)-512 FROM outcomes)");
}

function claim(db,receipt) {
  if (typeof receipt!=="string" || !receipt) throw Error("Invalid Home receipt");
  const accepted=db.prepare("INSERT OR IGNORE INTO claims(receipt) VALUES(?)").run(receipt).changes===1;
  if (accepted) db.exec("DELETE FROM claims WHERE seq<=(SELECT max(seq)-128 FROM claims)");
  return accepted;
}

// Seeding may span several small transfers. Each batch commits once by id.
// A restart after any batch can replay the original without replacing edits.
function seed(db,{cards,receipts,last}) {
  if (db.prepare("SELECT seeded FROM owner").get().seeded) return;
  const seen=new Set();
  for (const card of cards) {
    if (seen.has(card.id) || card.id?.startsWith("legacy:")) throw Error("Duplicate Home task");
    seen.add(card.id);
    if (!Number.isSafeInteger(card.number) || card.number<1) throw Error("Invalid Home task number");
    if (!existing(db,card.id)) insert(db,card,card.number);
  }
  if (last) {
    for (const receipt of receipts.slice(0,128).reverse()) claim(db,receipt);
    db.exec("UPDATE owner SET seeded=1");
  }
}

function add(db,threadId,title,entry,status,now,links={}) {
  const id=randomUUID();
  insert(db,{id,title,status,threadId,origin:entry?.user || title,at:entry?.at || now,
    summary:entry?.summary || "",pending:entry?.pending || "",history:entry?[entry]:[],...links});
  return id;
}

// A Home can start fresh or be removed without archiving its old native
// thread. Only the desktop binds a live session. A delayed list from another
// window cannot grant access again after retirement.
function bind(db,threadId,retire) {
  if (!threadId?.startsWith("home:")) throw Error("Invalid Home session");
  db.exec("CREATE TABLE IF NOT EXISTS home_sessions(thread TEXT PRIMARY KEY, retired INTEGER NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS handled(receipt TEXT, card TEXT, message TEXT, quote TEXT, start INTEGER, rev INTEGER, PRIMARY KEY(receipt,card))");
  if (retire) db.prepare("INSERT OR REPLACE INTO home_sessions VALUES(?,1)").run(threadId);
  else {
    db.prepare("INSERT OR IGNORE INTO home_sessions VALUES(?,0)").run(threadId);
    if (!db.prepare("SELECT 1 FROM home_sessions WHERE thread=? AND retired=0").get(threadId))
      throw Error("Retired Home");
  }
}

function handled(db,receipt) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='handled'").get()) return [];
  return db.prepare("SELECT card,message,quote,start,rev FROM handled WHERE receipt=?").all(receipt);
}

// Only the installed Home CLI calls this, never model output or renderer
// payloads. Recheck native ownership *after* acquiring the same write lock
// as claim/apply. Either the card and its coverage both commit, or neither.
function explicit(db,verify,{number,title,status,note}) {
  return transact(db,()=>{
    const {threadId,runId,ordinal,message,quote,start}=verify();
    if (!db.prepare("SELECT 1 FROM home_sessions,owner WHERE thread=? AND retired=0 AND seeded=1").get(threadId))
      throw Error("Home not ready");
    if (!["discussion","decision","review"].includes(status) || !quote || !message ||
        (status==="decision" && !note)) throw Error("Invalid request");
    const receipt=JSON.stringify([threadId,runId]);
    const rows=number ? db.prepare("SELECT * FROM cards WHERE number=?").all(number) :
      db.prepare("SELECT * FROM cards WHERE title_key=? LIMIT 2").all(key(title));
    if (rows.length>1 || (number && !rows.length)) throw Error("Unknown or ambiguous card");
    const card=decode(rows[0]);
    const previous=handled(db,receipt);
    const same=previous.find(e=>e.message===message && e.quote===quote);
    if (same && card?.id===same.card && card.rev===same.rev && status===card.status &&
        note===(status==="decision" ? card.pending : card.history[0]?.summary))
      return {number:card.number,title:card.title,status,replay:true};
    if (same || previous.some(e=>e.card===card?.id || (e.message===message &&
        start<e.start+e.quote.length && e.start<start+quote.length)) ||
        db.prepare("SELECT 1 FROM claims WHERE receipt=?").get(receipt))
      throw Error("Conflicting operation");
    if (card && !editable(card)) throw Error("Protected card");
    const at=Date.now();
    const entry={threadId,runId,ordinal,at,user:quote.slice(0,400),
      summary:status==="decision" ? "" : note,pending:status==="decision" ? note : ""};
    let id;
    if (card) {
      id=card.id;
      origin(db,card);
      card.history=[entry,...card.history].slice(0,10);
      Object.assign(card,{at,threadId,status,pending:entry.pending,summary:entry.summary || card.summary});
      replace(db,card);
    } else id=add(db,threadId,title,entry,status,at);
    const saved=existing(db,id);
    db.prepare("INSERT INTO handled VALUES(?,?,?,?,?,?)").run(receipt,id,message,quote,start,saved.rev);
    // Keep recent explicit actions even when automatic organization is off.
    db.exec("DELETE FROM handled WHERE receipt IN (SELECT receipt FROM handled GROUP BY receipt ORDER BY max(rowid) DESC LIMIT -1 OFFSET 128)");
    return {number:saved.number,title:saved.title,status};
  });
}

function apply(db,{rows,threadId,runId,ordinal,at,origin:asked}) {
  const receipt=JSON.stringify([threadId,runId]);
  if (!db.prepare("SELECT 1 FROM claims WHERE receipt=?").get(receipt)) return 0;
  let changes=0;
  const covered=handled(db,receipt);
  const prior=db.prepare("SELECT * FROM cards WHERE status!='done' OR at>?").all(at-month).map(decode);
  for (const row of rows) {
    const {user,summary,pending,status,report,threads,source}=row;
    if (!editable(row) || !statuses.has(status)) throw Error("Invalid automatic task status");
    if (covered.some(e=>e.card===row.id || e.quote===user)) continue;
    const entry={threadId,runId,ordinal,at,user,summary,pending,...(report ? {report} : {})};
    if (row.id) {
      const card=existing(db,row.id);
      if (!editable(card) || card.rev!==row.rev) continue;
      // A delayed turn can claim *after* a newer edit, reading its latest
      // revision. Order by the native run within a thread, time across starts.
      const last=card.history[0];
      if (last?.threadId===threadId && last.ordinal && ordinal ?
          last.ordinal>=ordinal : last?.at>at) continue;
      origin(db,card);
      card.history=[entry,...card.history].slice(0,10);
      Object.assign(card,{at,threadId,pending,status,summary:summary||card.summary});
      if (threads) card.threads=threads;
      replace(db,card);
      changes++;
    } else if (!db.prepare("SELECT 1 FROM cards WHERE title_key=?").get(key(row.title)) &&
        !prior.some(c=>user && (c.origin===user || (c.history[0]?.runId===runId && c.origin===asked)))) {
      add(db,threadId,row.title,entry,status,at,{...(threads ? {threads} : {}),...(source ? {source} : {})});
      changes++;
    }
  }
  return changes;
}

// An explicit Home edit covers the whole turn. Attach the chats it started
// without touching the text, status or order of the card.
function attach(db,{card:id,refs}) {
  const card=existing(db,id);
  if (!editable(card) || !Array.isArray(refs) || !refs.length) return;
  const all=[...(card.threads || []),...refs];
  card.threads=all.filter((ref,i)=>all.findIndex(r=>r.environmentId===ref.environmentId && r.threadId===ref.threadId)===i).slice(-12);
  replace(db,card);
}

function act(db,r,now) {
  if (r.op==="track") {
    const same=db.prepare("SELECT id FROM cards WHERE title_key=? AND status!='done' ORDER BY at DESC LIMIT 1").get(key(r.title));
    if (same) return same.id;
    if (r.entry) {
      const linked=db.prepare("SELECT * FROM cards WHERE status!='done'").all().map(decode)
        .find(c=>c.history.some(h=>h.threadId===r.threadId && h.runId===r.entry.runId));
      if (linked) return linked.id;
    }
    return add(db,r.threadId,r.title,r.entry,"discussion",now);
  }
  const c=existing(db,r.id);
  if (!c || c.status==="done" || c.rev!==r.rev) return null;
  if (r.op==="resume" && c.status==="paused") {
    c.status=c.beforePause || "discussion";
    delete c.beforePause;
  } else if (r.op==="pause" && c.status!=="paused") {
    c.beforePause=c.status;
    c.status="paused";
  } else if (r.op==="accept") {
    c.status="done";
    c.pending="";
    delete c.beforePause;
  } else return null;
  c.at=now;
  replace(db,c);
  return c.id;
}

function execute(db,r,now=Date.now()) {
  return transact(db,()=>{
    if (r.op==="archive") return archive(db,r,now);
    if (r.op==="seed") {
      seed(db,r);
      if (!r.last) return {};
    }
    if (r.op==="retire") {
      bind(db,r.threadId,true);
      return {};
    }
    if (r.op==="list" && r.threadId) bind(db,r.threadId,false);
    let id,claimed,coverage;
    if (r.op==="claim") {
      const receipt=JSON.stringify([r.threadId,r.runId]);
      claimed=claim(db,receipt);
      if (claimed) {
        coverage=handled(db,receipt);
        settle(db,receipt,"running","",now);
      }
    }
    else if (r.op==="apply") {
      const changes=apply(db,r);
      settle(db,JSON.stringify([r.threadId,r.runId]),changes ? "updated" : "failed",changes ? r.partial || changes<r.rows.length ? "partial" : "" : "conflict",now);
    }
    else if (r.op==="outcome") {
      if (r.threads) attach(db,r.threads);
      settle(db,JSON.stringify([r.threadId,r.runId]),r.result,r.detail,now);
    }
    else if (["track","pause","resume","accept"].includes(r.op)) id=act(db,r,now);
    else if (!["list","seed"].includes(r.op)) throw Error("Unknown task operation");
    return {...snapshot(db,now),id,claimed,coverage};
  },r.op!=="archive" && (r.op!=="list" || !!r.threadId));
}

function check(db) {
  if (db.prepare("PRAGMA quick_check").get().quick_check!=="ok") throw Error("Home task database failed validation");
}
function importLegacy({t3,env,homeId,cards,apply=false}) {
  const scope={t3,env,homeId}, file=location(scope,false);
  for (const c of cards) {
    validate(c);
    if (!c.id.startsWith("legacy:") || !["done","paused"].includes(c.status)) throw Error("Invalid legacy task");
  }
  const unique=new Map(cards.map(c=>[c.id,c]));
  if (unique.size!==cards.length) throw Error("Duplicate legacy task");
  const exists=fs.existsSync(file);
  if (!exists && !apply) return {file,added:cards.length,skipped:0,total:cards.length};
  const db=openStore(scope,!apply);
  try {
    return transact(db,()=>{
      check(db);
      const count=()=>db.prepare("SELECT count(*) AS n FROM cards").get().n;
      const has=db.prepare("SELECT 1 FROM cards WHERE id=?");
      const add=cards.filter(c=>!has.get(c.id)).sort((a,b)=>a.at-b.at);
      const total=count()+add.length;
      let backup;
      if (apply && add.length) {
        if (exists) {
          // DELETE journal mode. The writer reservation holds the committed
          // file stable until the verified copy is complete, before any edit.
          if (db.prepare("PRAGMA journal_mode").get().journal_mode!=="delete") throw Error("Unexpected journal mode");
          backup=file+".before-import-"+Date.now()+".sqlite";
          fs.copyFileSync(file,backup,fs.constants.COPYFILE_EXCL);
          const copy=new DatabaseSync(backup,{readOnly:true});
          try { check(copy); } finally { copy.close(); }
        }
        for (const c of add) insert(db,c);
        if (count()!==total || add.some(c=>!has.get(c.id))) throw Error("Incomplete import");
        check(db);
      }
      return {file,backup,added:add.length,skipped:cards.length-add.length,total};
    },apply);
  } finally { db.close(); }
}

module.exports={openStore,execute,importLegacy,explicit};

// A local terminal only carries a UUID in its command line. Resolve the
// database from this helper's installation, never from a caller-supplied path.
// T3 only allows its Files API to write to registered projects. Keep the
// one-time acknowledgement next to the local request, outside the project.
function acknowledgement({env,homeId,request}) {
  const {id,ok,reason,created,excluded,skills}=request.receipt;
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw Error("Invalid transfer");
  const plan=JSON.parse(fs.readFileSync(path.join(__dirname,"adopt-"+id+".json"),"utf8"));
  if (plan.env!==env || plan.homeId!==homeId || plan.id!==id || !Number.isFinite(plan.at) ||
      Math.abs(Date.now()-plan.at)>60000) throw Error("Expired transfer");
  const result=ok===true ? {id,ok:true,created,excluded,skills} :
    {id,ok:false,reason:safe(reason)?reason:"failed"};
  return ()=>{
    fs.writeFileSync(path.join(__dirname,"adopted-"+id+".json"),JSON.stringify(result),{flag:"wx",mode:0o600});
  };
}

function handle(id) {
  const parts=[];
  for (let i=0;i<64;i++) {
    const name="MY_T3_DB_"+i;
    if (process.env[name]==null) break;
    parts.push(process.env[name]);
    delete process.env[name];
  }
  const data=JSON.parse(Buffer.from(parts.join(""),"base64").toString("utf8"));
  const {env,homeId,threadId,request,at}=data;
  const t3=path.resolve(__dirname,"../../..");
  const userdata=path.join(t3,"userdata");
  if (data.id!==id || !Number.isFinite(at) || Math.abs(Date.now()-at)>30000 ||
      env!==fs.readFileSync(path.join(userdata,"environment-id"),"utf8").trim() ||
      (request.threadId!=null && threadId!==request.threadId))
    throw Error("Invalid Home request");
  if (request.op==="adoption") return acknowledgement(data);
  if (!threadId?.startsWith("home:")) throw Error("Invalid Home thread");
  const native=new DatabaseSync(path.join(userdata,"statev2.sqlite"),{readOnly:true});
  try {
    if (!native.prepare("SELECT 1 FROM orchestration_v2_projection_threads WHERE project_id=? AND thread_id=? "+
      "AND deleted_at IS NULL AND archived_at IS NULL").get(homeId,threadId)) throw Error("Inactive Home");
  } finally { native.close(); }
  const db=openStore({t3,env,homeId});
  try { return execute(db,request); } finally { db.close(); }
}

function serve(id) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) return;
  const files=[];
  function remove() {
    for (const file of files) try {fs.unlinkSync(file);} catch {}
  }
  const done=()=>process.exit(0);
  process.once("exit",remove);
  process.once("SIGTERM",done);
  process.once("SIGINT",done);
  setTimeout(done,15000);
  const write=(index,body)=>{
    const pathOut=path.join(__dirname,"db-"+id+(index?"-"+index:"")+".json");
    fs.writeFileSync(pathOut+".tmp",JSON.stringify({id,...body}),{flag:"wx",mode:0o600});
    files.push(pathOut+".tmp");
    fs.renameSync(pathOut+".tmp",pathOut);
    files[files.length-1]=pathOut;
  };
  let receipt;
  try {
    const result=handle(id);
    if (typeof result==="function") receipt=result;
    const data=require("node:zlib").gzipSync(JSON.stringify(receipt ? {} : result)).toString("base64");
    const parts=data.match(/.{1,48000}/g);
    // The first file is the completion signal, even for a multi-file page.
    for (let n=parts.length-1;n>=0;n--) write(n,{part:parts[n],count:parts.length});
  } catch { write(0,{error:true}); }
  process.stdin.once("data",()=>{ receipt?.(); done(); });
}
if (require.main===module) serve(process.argv[2]);
