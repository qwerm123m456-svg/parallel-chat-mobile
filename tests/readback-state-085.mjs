import { readFileSync } from 'node:fs';

async function run(source){
 const cut=(a,b)=>{const x=source.indexOf(a),y=source.indexOf(b,x+a.length);if(x<0||y<x)throw Error("missing "+a);return source.slice(x,y);};
 const helpers=cut("function stableSwipeState(","function confirmedReplyIndex(");
 const {taskPhase,taskDisplayOutcome,shouldShowPendingHandoff,preserveReadbackAfterSave}=new Function(helpers+";return {taskPhase,taskDisplayOutcome,shouldShowPendingHandoff,preserveReadbackAfterSave};")();
 let n=0;const check=(name,x)=>{if(!x)throw Error("FAIL "+name);n++;};
 const base={id:"A",key:"chatA",status:"done",attached:false,head:{status:200},type:"normal",readbackPending:true,saveFailed:true};
 check("independent phase",taskPhase(base)==="readback_pending");
 check("independent display",taskDisplayOutcome(base,"未收到正文").code==="readback_pending");
 check("display independent of save flag",taskDisplayOutcome({...base,saveFailed:false},null).code==="readback_pending");
 check("handoff blocked",!shouldShowPendingHandoff({...base,saveFailed:false},null));
 const j={...base,awaitingNativeSave:true};preserveReadbackAfterSave(j);
 check("native save cannot erase readback pending",j.saveFailed&&j.readbackPending&&!j.awaitingNativeSave);
 const ordinary={saveFailed:true,awaitingNativeSave:true};preserveReadbackAfterSave(ordinary);
 check("ordinary successful save clears flags",!ordinary.saveFailed&&!ordinary.awaitingNativeSave);
 const saveFn=cut("async function saveCurrentChat(","async function detach(");
 let writes=0;
 const saveBindings={disposed:false,current:()=>({key:base.key}),sessions:new Map([[base.key,{job:base}]]),ctx:()=>({saveChat:async()=>{writes++}}),nativeSaveChains:new Map(),nativeSaveFailures:new Map(),verifyChatMessage:async()=>{}};
 const save=new Function(...Object.keys(saveBindings),helpers+saveFn+"return saveCurrentChat;")(...Object.values(saveBindings));
 let threw=false;try{await save(base.key)}catch{threw=true}
 check("readback-only state cannot call native save",threw&&writes===0);
 const fnCode=cut("function requestExistingReadback(job) {","// Failed/stale detached tasks");
 async function simulate(mode){
   const job={...base},sessions=new Map([[job.key,{job}]]),manualSaveRetries=new Map(),notes=[];
   let calls=0,resolve,activeKey=job.key,rendered=0;
   const bindings={disposed:false,current:()=>({key:activeKey}),sessions,manualSaveRetries,switching:false,reattachBusy:false,isGenerating:()=>false,isSwiping:()=>false,nativeStream:()=>false,nativeSaving:()=>false,nativeSaveChains:new Map(),reconcileExisting:async()=>{calls++;await new Promise(r=>resolve=r);if(mode==="success")sessions.get(job.key).job=null;if(mode==="replace")sessions.get(job.key).job={id:"new"};return mode!=="replace";},notify:x=>notes.push(x),queueRender:()=>rendered++,shortError:e=>e.message};
   const run=new Function(...Object.keys(bindings),helpers+fnCode+"return requestExistingReadback;")(...Object.values(bindings));
   run(job);run(job);await Promise.resolve();
   const promise=manualSaveRetries.get(job.key);
   if(!promise)throw Error("missing flight");
   if(mode==="switch")activeKey="chatB";
   resolve();try{await promise}catch{}
   await Promise.resolve();await Promise.resolve();
   return {calls,notes,rendered,locked:manualSaveRetries.size,job:sessions.get(job.key).job};
 }
 let x=await simulate("success");check("duplicate verification single flight",x.calls===1);
 check("verified release reports completion",!x.job&&x.notes.some(t=>t==="已有回复核对完成。")&&x.rendered===1);
 check("lock released",x.locked===0);
 x=await simulate("fail");check("failure retained and no success",x.job?.id==="A"&&!x.notes.includes("已有回复核对完成。"));
 check("failure explains pending",x.notes.some(t=>t.includes("核对未完成")));
 x=await simulate("replace");check("replacement cannot report success",x.job?.id==="new"&&!x.notes.includes("已有回复核对完成。"));
 x=await simulate("switch");check("away chat no completion toast",!x.notes.includes("已有回复核对完成。"));
 return n;
}
const source=readFileSync(new URL('../runtime-low-memory.js', import.meta.url),'utf8');
console.log(`PASS ${await run(source)} checks`);
