"use strict";

// Use T3's local terminal permission and the installed helper. No persistent
// process, arbitrary command arguments, network listener or extra model tool.
function createTaskStore(native,run,env,homeId,threadId) {
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const fail=()=>new Error("Local Home storage unavailable.");
  return async request=>{
    const {runtime,skillTerminal:terminal,files}=native;
    if (!runtime || !env || runtime.environment!==env || !native.canOperate(env) ||
        !/^[A-Z]:[\\/][\p{L}\p{N}_. /\\()-]+$/iu.test(runtime.dir)) throw fail();
    const cwd=runtime.dir, id=crypto.randomUUID();
    const session={threadId:"home-db-"+id,terminalId:id};
    const payload=JSON.stringify({id,env,homeId,threadId,at:Date.now(),request});
    const bytes=new TextEncoder().encode(payload);
    if (bytes.length>160000) throw fail();
    let raw="";
    for (let i=0;i<bytes.length;i+=8192) raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
    const input=Object.fromEntries(btoa(raw).match(/.{1,3600}/g).map((v,i)=>["MY_T3_DB_"+i,v]));
    const read=n=>run(files.readFile,{cwd,relativePath:"db-"+id+(n?"-"+n:"")+".json",allowMissing:true},true);
    const parse=f=>{
      if (f.truncated || !f.contents) throw fail();
      const body=JSON.parse(f.contents);
      if (body.id!==id) throw fail();
      return body;
    };
    let received=false;
    try {
      await run(terminal.open,{...session,cwd,env:input});
      await run(terminal.write,{...session,data:'node "' + cwd.replaceAll("\\","/") + '/home-store.cjs" '+id+"\r"});
      const deadline=Date.now()+12000;
      for (let i=0;Date.now()<deadline;i++) {
        await sleep(i<4?80:180);
        const file=await read(0);
        if (file.exists===false || (!file.exists && file.contents==null)) continue;
        received=true;
        const body=parse(file);
        if (body.error || !Number.isSafeInteger(body.count) || body.count<1 || body.count>1024) throw fail();
        const parts=[body.part];
        for (let n=1;n<body.count;n++) parts.push(parse(await read(n)).part);
        const data=Uint8Array.from(atob(parts.join("")),c=>c.charCodeAt(0));
        const stream=new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"));
        return await new Response(stream).json();
      }
      throw fail();
    } finally {
      if (received) {
        try {
          await run(terminal.write,{...session,data:"\r"});
          for (let tries=0;tries<5;tries++) {
            await sleep(45);
            if ((await read(0)).exists===false) break;
          }
        } catch {}
      }
      await run(terminal.close,{...session,deleteHistory:true}).catch(()=>{});
    }
  };
}
module.exports={createTaskStore};
