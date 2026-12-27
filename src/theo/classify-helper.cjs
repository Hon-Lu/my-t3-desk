"use strict";

const fs=require("node:fs");
const path=require("node:path");
const {classify}=require("./work-runner.cjs");

async function main(id) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) return;
  const parts=[];
  for (let i=0;i<32;i++) {
    const part=process.env["MY_T3_WORK_"+i];
    if (part==null) break;
    parts.push(part);
    delete process.env["MY_T3_WORK_"+i];
  }
  const payload=JSON.parse(parts.join(""));
  if (payload.id!==id || !Number.isFinite(payload.at) || Math.abs(payload.at-Date.now())>30000) return;
  let result;
  try { result={id,value:await classify(payload.request)}; }
  catch { result={id,error:true}; }
  const file=path.join(__dirname,"work-"+id+".json");
  const remove=()=>{try {fs.unlinkSync(file);} catch {}};
  const finish=()=>{remove();process.exit(0);};
  const timer=setTimeout(finish,15000);
  process.stdin.once("data",finish);
  process.once("exit",remove);
  process.once("SIGINT",finish);
  process.once("SIGTERM",finish);
  const out=JSON.stringify(result);
  fs.writeFileSync(file+".tmp",out.length<=32768?out:JSON.stringify({id,error:true}),{flag:"wx",mode:0o600});
  fs.renameSync(file+".tmp",file);
}
main(process.argv[2]).catch(()=>process.exit(1));
