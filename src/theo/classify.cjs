"use strict";

// Use the same short-lived, permission-checked local T3 terminal as skill sync.
// Never interpolate a model, a message, a Home path or a task into shell input.
async function classifyLocal(native, run, environment, request) {
  const {runtime,skillTerminal:terminal,files}=native;
  const fail=()=>new Error("Local task model unavailable.");
  if (!runtime || !environment || runtime.environment!==environment || !native.canOperate(environment) ||
      !/^[A-Z]:[\\/][\p{L}\p{N}_. /\\()-]+$/iu.test(runtime.dir)) throw fail();
  const id=crypto.randomUUID();
  const session={threadId:"home-work-"+id,terminalId:id};
  const cwd=runtime.dir;
  const parts=JSON.stringify({id,at:Date.now(),request}).match(/.{1,3800}/gsu);
  if (parts.length>32) throw fail();
  const env=Object.fromEntries(parts.map((part,i)=>["MY_T3_WORK_"+i,part]));
  const relativePath="work-"+id+".json";
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const read=()=>run(files.readFile,{cwd,relativePath,allowMissing:true},true);
  try {
    await run(terminal.open,{...session,cwd,env});
    await run(terminal.write,{...session,data:'node "' + cwd.replaceAll("\\","/") + '/classify-helper.cjs" '+id+"\r"});
    const deadline=Date.now()+100000;
    for (let i=0;Date.now()<deadline;i++) {
      await delay(i<5?350:1100);
      const f=await read();
      if (!f.exists && f.contents==null) continue;
      if (f.exists===false) continue;
      if (f.truncated || !f.contents) throw fail();
      const result=JSON.parse(f.contents);
      if (result.id!==id) throw fail();
      // Let the helper remove its own reply before releasing this terminal.
      await run(terminal.write,{...session,data:"\r"});
      for (let tries=0; tries<8; tries++) {
        await delay(75);
        if ((await read()).exists===false) break;
      }
      if (result.error) throw fail();
      return result.value;
    }
    throw fail();
  } finally {
    await run(terminal.close,{...session,deleteHistory:true}).catch(()=>{});
  }
}
module.exports={classifyLocal};
