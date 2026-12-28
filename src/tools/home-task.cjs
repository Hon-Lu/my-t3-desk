"use strict";

// Installed beside home-store.cjs and the renderer's work.cjs. The caller
// supplies no paths, environment ids, thread ids, run ids or historical turns.
const fs=require("node:fs");
const path=require("node:path");
const {DatabaseSync}=require("node:sqlite");
const {openStore,explicit}=require("./home-store.cjs");

// A running Home may still hold the earlier instructions with review,
// discussion and decision. Those words keep working.
const words={"needs-user":"decision",update:"discussion",decision:"decision",discussion:"discussion",review:"review"};
const usage='home-task.cjs update|needs-user "Title or #number" "exact user request or clause" ["note (required for needs-user)"]';
function check(ok) {
  if (!ok) throw Error("Invalid live Home request");
}
function canonical(folder) {
  check(path.isAbsolute(folder));
  const real=fs.realpathSync.native(folder);
  return process.platform==="win32" ? real.toLowerCase() : real;
}

function current(native,threadId) {
  const rows=native.prepare(
    "SELECT t.project_id,t.payload_json AS thread,p.workspace_root,r.run_id,r.payload_json AS run "+
    "FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id=t.project_id "+
    "JOIN orchestration_v2_projection_runs r ON r.thread_id=t.thread_id "+
    "WHERE t.thread_id=? AND t.deleted_at IS NULL AND t.archived_at IS NULL "+
    "AND p.deleted_at IS NULL AND p.archived_at IS NULL AND t.interaction_mode='default' "+
    "AND t.runtime_mode='full-access' AND t.active_provider_thread_id=r.provider_thread_id "+
    "AND r.status='running' AND r.completed_at IS NULL LIMIT 2"
  ).all(threadId);
  check(rows.length===1);
  const row=rows[0], thread=JSON.parse(row.thread), run=JSON.parse(row.run);
  check(thread.id===threadId && thread.projectId===row.project_id && !thread.lineage?.parentThreadId &&
    !thread.delegatedFrom && !thread.worktreePath && canonical(row.workspace_root)===canonical(process.cwd()) &&
    run.id===row.run_id && run.threadId===threadId && run.userMessageId && !run.delegatedTaskId &&
    Number.isSafeInteger(run.ordinal) && run.ordinal>0);
  return {homeId:row.project_id,run};
}

function main(args) {
  if (args.length===1 && args[0]==="--help") return usage;
  const threadId=process.env.T3CODE_THREAD_ID;
  check(/^home:[\w-]+$/.test(threadId) && !process.env.T3CODE_MCP_SERVER);
  const [word,target,raw,note=""]=args;
  const status=Object.hasOwn(words,word) ? words[word] : undefined;
  const {requestsFor,excerpt}=require("./work.cjs");
  check((args.length===3 || args.length===4) && status);
  const quote=raw.replaceAll("\r\n","\n").trim();
  check(quote.length<=3200 && /[\p{L}\p{N}]/u.test(quote) && excerpt(quote,Infinity)===quote &&
    note.length<=640 && note===excerpt(note,Infinity));
  const title=target.trim();
  const number=title.startsWith("#") ? Number(title.slice(1)) : undefined;
  check(number===undefined ? title===excerpt(title,Infinity) && title.length<=100 &&
    !/[\p{Cc}\p{Cf}]/u.test(title) && /[\p{L}\p{N}]/u.test(title) :
    Number.isSafeInteger(number) && number>0 && title==="#"+number);

  const t3=path.resolve(__dirname,"../../.."), data=path.join(t3,"userdata");
  const env=fs.readFileSync(path.join(data,"environment-id"),"utf8").trim();
  const native=new DatabaseSync(path.join(data,"statev2.sqlite"),{readOnly:true});
  try {
    const {homeId,run}=current(native,threadId);
    const db=openStore({t3,env,homeId});
    try {
      return explicit(db,()=>{
        const latest=current(native,threadId);
        check(latest.homeId===homeId && latest.run.id===run.id && latest.run.userMessageId===run.userMessageId);
        const messages=native.prepare(
          "SELECT message_id,payload_json FROM orchestration_v2_projection_messages "+
          "WHERE thread_id=? AND run_id=? AND role='user' AND streaming=0"
        ).all(threadId,run.id).map(row=>{
          const m=JSON.parse(row.payload_json);
          check(m.id===row.message_id);
          return m;
        });
        const matches=requestsFor(messages,run).filter(m=>m.text.includes(quote));
        check(matches.length===1 && matches[0].text.indexOf(quote)===matches[0].text.lastIndexOf(quote));
        return {threadId,runId:run.id,ordinal:run.ordinal,message:matches[0].id,quote,start:matches[0].text.indexOf(quote)};
      },{status,title,number,note});
    } finally { db.close(); }
  } finally { native.close(); }
}

if (require.main===module) {
  try {
    const result=main(process.argv.slice(2));
    console.log(typeof result==="string" ? result : JSON.stringify(result));
  } catch {
    console.error("Home task not saved. Check the active Home folder, unique current user quote and editable card. "+usage);
    process.exitCode=1;
  }
}
