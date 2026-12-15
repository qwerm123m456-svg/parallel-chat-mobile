import { readFileSync } from 'node:fs';

async function run(source){
 const cut=(a,b)=>{const x=source.indexOf(a),y=source.indexOf(b,x+a.length);if(x<0||y<x)throw Error("missing "+a);return source.slice(x,y);};
 const helpers=cut("function stableSwipeState(","function confirmedReplyIndex("), snapshot=cut("function messageSnapshot(index, message) {","async function saveCurrentChat("), reconcile=cut("async function reconcileExisting(job) {","// Failed/stale detached tasks");
 let n=0;const check=(name,x)=>{if(!x)throw Error("FAIL "+name);n++;};
 async function simulate(mode){
   const job={id:"A",key:"chatA",status:"done",attached:false,head:{status:200},type:"normal"},msg={mes:"A normal reply.",extra:{pt_finalized:"A",pt_ended:"A"}};
   const sessions=new Map([[job.key,{job}]]),c={chat:[msg]};let reads=0,writes=0,drops=0,persists=0,error="未收到正文",fail=true;
   const bindings={disposed:false,current:()=>({key:"chatA"}),ctx:()=>c,nativeSaveChains:new Map(),nativeSaveFailures:new Map(),isGenerating:()=>false,isSwiping:()=>false,nativeStream:()=>false,nativeSaving:()=>false,jobError:()=>error,sessions,verifyChatMessage:async()=>{reads++;if(fail)throw Error("mock failure");if(mode==="mutate")msg.mes="Changed";if(mode==="replace")sessions.get(job.key).job={id:"B"};},log:()=>{},sid:x=>x,drop:()=>{drops++;sessions.get(job.key).job=null;},persist:()=>{persists++;},logError:()=>{},saveCurrentChat:()=>{writes++;throw Error("unexpected write");}};
   const fn=new Function(...Object.keys(bindings),helpers+snapshot+"let reattachBusy=false;\n"+reconcile+"\nreturn reconcileExisting;")(...Object.values(bindings));
   const first=await fn(job),initial=job.readbackPending&&job.saveFailed&&reads===1&&persists===1;
   const auto=await fn(job),autoReads=reads;
   fail=mode==="fail";
   if(mode==="filter")error="接口返回拒绝或过滤状态";
   if(mode==="noerror")error=null;
   if(mode==="noReceipt")msg.extra={};
   const retry=await fn(job,{retryReadback:true});
   return {first,initial,auto,autoReads,retry,reads,writes,drops,persists,job};
 }
 let s=await simulate("ok");check("initial readback failure kept",s.first&&s.initial);
 check("automatic repeat blocked",!s.auto&&s.autoReads===1);
 check("explicit retry verifies without writes",s.retry&&s.reads===2&&s.drops===1&&s.writes===0);
 s=await simulate("fail");check("repeat failure retained",s.reads===2&&s.drops===0&&s.writes===0&&s.job.readbackPending);
 for(const mode of ["filter","noerror","noReceipt"]){s=await simulate(mode);check("retry refused "+mode,!s.retry&&s.reads===1&&s.drops===0&&s.writes===0);}
 for(const mode of ["mutate","replace"]){s=await simulate(mode);check("changed identity "+mode,!s.retry&&s.reads===2&&s.drops===0&&s.writes===0);}
 const values=["host-trace_123",null,"bad header\nvalue","a".repeat(129), "a:b.c_1"];
 const logs=[],finished=[];
 const pump=new Function("NULL_BODY","log","sid","finish",cut("function pump(job, request) {","function buildResponse(")+"return pump;")([101,204,205,304],(event,info)=>logs.push({event,...info}),x=>x,(job,error)=>finished.push({job,error}));
 const jobs=values.map((_,i)=>({id:"T"+i,key:"chat"+i,status:"running",chunks:[],bytes:0,attached:false}));
 for(let i=0;i<jobs.length;i++)pump(jobs[i],Promise.resolve({status:200,statusText:"OK",headers:{get:k=>k==="x-tauritavern-trace-id"?values[i]:"application/json"},arrayBuffer:async()=>new Uint8Array([65]).buffer}));
 for(let i=0;i<20&&finished.length<jobs.length;i++)await Promise.resolve();
 check("all transport probes complete",finished.length===jobs.length&&finished.every(x=>!x.error));
 const want=[values[0],null,null,null,values[4]];
 for(let i=0;i<jobs.length;i++)check("trace association "+i,jobs[i].hostTrace===want[i]&&logs.some(e=>e.event==="transport:headers"&&e.task===jobs[i].id&&e.hostTrace===want[i]));
 return n;
}
const source=readFileSync(new URL('../runtime-low-memory.js', import.meta.url),'utf8');
console.log(`PASS ${await run(source)} checks`);
