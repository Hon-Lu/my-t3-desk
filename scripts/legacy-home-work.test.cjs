"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { gzipSync } = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");
const { revision } = require("./legacy-journal.cjs");
const { readLegacy, openReadOnly } = require("./legacy-home-work.cjs");

function fixture(t,agent="old") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"legacy-work-"));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const root = path.join(dir,".my-t3-agents","env",agent), events = path.join(root,"events");
  const dbFile = path.join(root,"tasks.sqlite"), stateFile = path.join(dir,"userdata","statev2.sqlite");
  fs.mkdirSync(events,{recursive:true});
  fs.mkdirSync(path.dirname(stateFile));
  const put = event => fs.writeFileSync(path.join(events,event.token+".json"),JSON.stringify(event));
  function pack(events,hash) {
    const db = new DatabaseSync(dbFile);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS packs(seq INTEGER PRIMARY KEY, hash TEXT, data BLOB)");
      const data = gzipSync(JSON.stringify(events));
      db.prepare("INSERT INTO packs(hash,data) VALUES(?,?)").run(hash || createHash("sha256").update(data).digest("hex"),data);
    } finally { db.close(); }
  }
  function native() {
    const db = new DatabaseSync(stateFile);
    db.exec("PRAGMA journal_mode=WAL;" +
      "CREATE TABLE orchestration_v2_projection_threads(thread_id,archived_at,deleted_at);" +
      "CREATE TABLE orchestration_v2_projection_messages(thread_id,run_id,message_id,role,streaming,payload_json)");
    const thread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES(?,?,?)");
    const msg = db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES(?,?,?,?,?,?)");
    return {
      thread:(id,archived=null,deleted=null) => thread.run(id,archived,deleted),
      message:(id,text,threadId="chat",extra={}) => {
        const m = {id,text,threadId,role:"assistant",runId:"run-"+id,...extra};
        msg.run(threadId,m.runId,id,m.role,Number(!!m.streaming),JSON.stringify(m));
      },
      close:() => db.close(),
    };
  }
  function snapshot() {
    return fs.readdirSync(dir,{recursive:true}).sort().map(name => {
      const file = path.join(dir,name), stat = fs.statSync(file);
      return [name,stat.mtimeMs,stat.isFile() ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null];
    });
  }
  return {root,dbFile,stateFile,events,put,pack,native,snapshot};
}

const version = (id,text,at=5) => ({id,at,rev:revision(text),acceptedAt:null});
function create(id,at=10,more={}) {
  const task = {id,threadId:"chat",threadTitle:"Original conversation",title:"Task "+id,updatedAt:at,
    state:"active",versions:[],...more};
  return {token:"new-"+id,by:"import",id,threadId:task.threadId,before:null,at,task};
}
function stop(event,at) {
  return {token:"stop-"+event.id,by:"user",id:event.id,threadId:event.threadId,before:event.at,at,task:null};
}

test("packs and loose receipts merge once, respecting user stops, exact resumes, sealed closures and time", t => {
  const d = fixture(t);
  const restore = create("restore"), hide = create("hide"), old = create("done");
  const close = {...old,token:"close",by:"user",before:10,at:30,
    task:{...old.task,state:"done",updatedAt:30,closedAt:30}};
  const removed = stop(restore,20);
  d.pack([hide,restore,old]);
  d.pack([removed,close]);
  d.put({...removed,token:"resume",resume:true,at:40,before:20});
  d.put(stop(hide,45));
  d.put(close);
  d.put({...old,token:"stale",before:30,at:50,task:{...old.task,updatedAt:50}});
  const before = d.snapshot(), result = readLegacy(d);
  assert.deepEqual(result.stats,{packs:2,events:8,duplicates:1,conflicts:1,stopped:1,done:1,paused:1,versions:0,excerpts:0});
  assert.deepEqual(result.cards.map(c=>[c.title,c.status,c.at]),[["Task restore","paused",40],["Task done","done",30]]);
  assert.deepEqual(readLegacy(d),result);
  assert.deepEqual(d.snapshot(),before);
});

test("loose-only tasks need no database; moving the agent preserves ids and different agents remain distinct", t => {
  const a = fixture(t), b = fixture(t), c = fixture(t,"other");
  for (const d of [a,b,c]) {
    d.put(create("A",90,{state:"ask",note:"Waiting"}));
    d.put(create("B",80,{state:"check"}));
    d.put(create("C",70));
  }
  const before = a.snapshot(), {cards} = readLegacy(a);
  assert.deepEqual(cards,readLegacy(b).cards);
  assert.notEqual(cards[0].id,readLegacy(c).cards[0].id);
  assert.equal(new Set(cards.map(c=>c.id)).size,3);
  assert.ok(cards.every(c=>c.id.startsWith("legacy:") && !("number" in c) && c.status==="paused" &&
    c.pending==="" && c.origin==="Original conversation" && c.threadId==="chat"));
  assert.equal(cards[0].summary,"Waiting");
  assert.deepEqual(cards[0].legacy,{versions:0,archived:null,missing:false});
  assert.deepEqual(a.snapshot(),before);
});

test("only verified local assistant replies become short excerpts, newest ten first", t => {
  const d = fixture(t), db = d.native();
  const versions = [];
  try {
    db.thread("chat","2026-04-02");
    for (let i=1;i<=12;i++) {
      const id = "m"+i, text = "成果 "+i+"。".repeat(300)+"\nprivate second line";
      versions.push(version(id,text,i));
      db.message(id,text);
    }
  } finally { db.close(); }
  d.put(create("a",31,{versions}));
  const before = d.snapshot(), {cards:[card],stats} = readLegacy(d);
  assert.equal(card.history.length,10);
  assert.deepEqual(card.history.map(h=>h.user),Array.from({length:10},(_,i)=>"v"+(12-i)));
  assert.deepEqual(card.legacy,{versions:12,archived:true,missing:false});
  assert.equal(stats.versions,12);
  assert.equal(stats.excerpts,10);
  assert.equal(card.summary,card.history[0].summary);
  assert.match(card.summary,/^成果 12。+…$/);
  assert.equal(card.summary.length,240);
  assert.equal(card.history[0].runId,"run-m12");
  assert.equal(card.history[0].replyId,"m12");
  assert.equal(card.history[0].at,12);
  assert.doesNotMatch(JSON.stringify(card),/private|payload_json|acceptedAt/);
  assert.deepEqual(d.snapshot(),before);
});

test("changed, wrong-chat, suppressed and missing replies retain references without falling back to other turns", t => {
  const d = fixture(t), db = d.native();
  const ids = ["edited","elsewhere","user","notification","stream","missing"];
  try {
    db.thread("chat");
    db.message("edited","changed text");
    db.message("elsewhere","private","different");
    db.message("user","private","chat",{role:"user"});
    db.message("notification","private","chat",{notification:true});
    db.message("stream","private","chat",{streaming:true});
  } finally { db.close(); }
  d.put(create("task",99,{versions:ids.map((id,i)=>version(id,"private",i+1)),runId:"later",
    runs:[{id:"delivery",at:6,version:6},{id:"later",at:7}]}));
  const {cards:[card],stats} = readLegacy(d);
  assert.equal(stats.excerpts,0);
  assert.equal(card.legacy.archived,false);
  assert.deepEqual(card.history[0],{threadId:"chat",runId:"delivery",at:6,user:"v6",summary:"",pending:"",replyId:"missing"});
  assert.equal(card.history[1].runId,"");
  assert.doesNotMatch(JSON.stringify(card),/private|changed text|later/);
});

test("mask credentials, hidden context, transport markers and attachment paths in both notes and replies", t => {
  const d = fixture(t), db = d.native();
  const text = "<t3_context>private</t3_context>\n[Attached file: private]\n::browser-complete{title=\"private\"}\n" +
    "成果 [report](file:///private) Bearer private\n<oai-mem-citation>private</oai-mem-citation>";
  try {
    db.thread("chat");
    db.message("m",text);
  } finally { db.close(); }
  d.put(create("a",10,{title:"Task <system>private",threadTitle:"Title <environment_context>private",
    note:"Note token=private",versions:[version("m",text)]}));
  const {cards:[card]} = readLegacy(d);
  assert.equal(card.title,"Task");
  assert.equal(card.origin,"Title");
  assert.equal(card.summary,"Note [redacted]");
  assert.equal(card.history[0].summary,"成果 report [redacted]");
  assert.doesNotMatch(JSON.stringify(card),/private|t3_context|citation|browser-complete/);
});

test("deleted or unknown threads, wrong environment and unavailable state never leak unrelated messages", t => {
  const d = fixture(t), db = d.native();
  try {
    db.thread("gone",null,"yesterday");
    for (const id of ["gone","absent","chat"]) {
      if (id==="chat") db.thread(id);
      d.put(create(id,10,{threadId:id,versions:[version("m","private")]}));
      db.message("m","private",id);
    }
  } finally { db.close(); }
  const {cards} = readLegacy(d);
  assert.equal(cards.filter(c=>c.legacy.missing).length,2);
  assert.ok(cards.every(c=>c.legacy.missing ? !c.summary : c.summary==="private"));
  const marker = path.join(path.dirname(d.stateFile),"environment-id");
  fs.writeFileSync(marker,"another");
  for (const result of [readLegacy(d),readLegacy({root:d.root}),readLegacy({...d,stateFile:d.dbFile})]) {
    assert.ok(result.cards.every(c=>!c.legacy.missing && !c.summary && c.history[0].replyId==="m"));
  }
});

test("verification fails closed on corrupt packs, conflicting retries, missing archives and incomplete spool", t => {
  const damaged = fixture(t), duplicate = fixture(t), missing = fixture(t), partial = fixture(t);
  damaged.pack([create("a")],"broken");
  duplicate.pack([create("a")]);
  duplicate.put(create("a",11));
  fs.writeFileSync(path.join(missing.root,"tasks.json"),"{}");
  partial.put({...create("a"),id:"wrong"});
  for (const [d,error] of [[damaged,/checksum/],[duplicate,/Conflicting/],[missing,/Missing/],[partial,/Incomplete/]]) {
    const before = d.snapshot();
    assert.throws(()=>readLegacy(d),error);
    assert.deepEqual(d.snapshot(),before);
  }
});

test("an open WAL is visible without accepting writes; closing the database leaves an offline copy untouched", t => {
  const d = fixture(t), db = d.native();
  try {
    db.thread("chat");
    db.message("m","live");
    d.put(create("a",10,{versions:[version("m","live")]}));
    assert.equal(readLegacy(d).cards[0].summary,"live");
    const source = openReadOnly(d.stateFile);
    try { assert.throws(()=>source.exec("CREATE TABLE unwanted(x)"),/readonly/i); }
    finally { source.close(); }
  } finally { db.close(); }
  const before = d.snapshot();
  assert.equal(readLegacy(d).cards[0].summary,"live");
  assert.deepEqual(d.snapshot(),before);
});

test("late user receipts cannot remove a task already accepted in a committed pack", t => {
  const d = fixture(t), first = create("A");
  const update = {...first,token:"update",by:"agent",before:10,at:20,task:{...first.task,updatedAt:20}};
  const done = {...update,token:"close",by:"user",before:20,at:30,
    task:{...update.task,updatedAt:30,state:"done",closedAt:30}};
  d.pack([first,update,done]);
  d.put(stop(first,40));
  const {cards,stats} = readLegacy(d);
  assert.equal(cards[0].status,"done");
  assert.equal(cards[0].at,30);
  assert.equal(stats.stopped,0);
  assert.equal(stats.conflicts,1);
  d.pack([stop(first,40)]);
  assert.deepEqual(readLegacy(d).cards,cards);
});

test("a multi-pack flush replays receipts in event order across the pack boundary", t => {
  const d = fixture(t), first = create("A");
  const update = {...first,token:"update",by:"agent",before:10,at:20,task:{...first.task,updatedAt:20}};
  const others = Array.from({length:63},(_,i)=>create(String(i)));
  d.pack([update,...others]);
  d.pack([first]);
  const {cards,stats} = readLegacy(d);
  assert.equal(cards.length,64);
  assert.equal(cards[0].at,20);
  assert.equal(stats.conflicts,0);
  indexCards(d,[update.task,...others.map(e=>e.task)]);
  assert.deepEqual(readLegacy(d),{cards,stats});
});

test("a stop evicted from the three-card resume menu still blocks a new import", t => {
  const d = fixture(t);
  const batch = [];
  for (let i=1;i<=4;i++) {
    const first = create("card"+i);
    batch.push(first,stop(first,20+i));
  }
  d.pack(batch);
  d.put({...create("card1",40),token:"reimport"});
  const {cards,stats} = readLegacy(d);
  assert.deepEqual(cards,[]);
  assert.equal(stats.stopped,4);
  assert.equal(stats.conflicts,1);
});

function indexCards(d,tasks) {
  const db = new DatabaseSync(d.dbFile);
  try {
    db.exec("CREATE TABLE cards(id TEXT PRIMARY KEY, data BLOB); BEGIN");
    const insert = db.prepare("INSERT INTO cards VALUES (?,?)");
    for (const task of tasks) insert.run(task.id,gzipSync(JSON.stringify(task)));
    db.exec("COMMIT");
  } finally { db.close(); }
}

test("an exact 64-event commit keeps a sealed task when a later pack has a stale stop", t => {
  const d = fixture(t), first = create("A");
  const update = {...first,token:"update",by:"agent",before:10,at:20,task:{...first.task,updatedAt:20}};
  const done = {...update,token:"close",by:"user",before:20,at:30,
    task:{...update.task,updatedAt:30,state:"done",closedAt:30}};
  const others = Array.from({length:61},(_,i)=>create(String(i)));
  d.pack([first,update,done,...others]);
  d.pack([stop(first,40)]);
  assert.throws(()=>readLegacy(d),/ambiguous/i);
  indexCards(d,[done.task,...others.map(e=>e.task)]);
  const before = d.snapshot(), {cards,stats} = readLegacy(d);
  assert.equal(cards.length,62);
  assert.equal(cards[0].title,"Task A");
  assert.equal(cards[0].status,"done");
  assert.equal(stats.conflicts,1);
  assert.equal(stats.stopped,0);
  assert.deepEqual(d.snapshot(),before);
  d.put(stop(others[0],50));
  const result = readLegacy(d);
  assert.equal(result.cards.length,61);
  assert.equal(result.stats.stopped,1);
  assert.equal(result.stats.done,1);
});

test("an ambiguous packed history cannot override a conflicting checkpoint with the same row count", t => {
  const d = fixture(t);
  const first = Array.from({length:64},(_,i)=>create(String(i)));
  const last = create("last");
  d.pack(first);
  d.pack([last]);
  indexCards(d,[...first.map(e=>e.task),{...last.task,state:"done"}]);
  const before = d.snapshot();
  assert.throws(()=>readLegacy(d),/checkpoint/i);
  assert.deepEqual(d.snapshot(),before);
});
