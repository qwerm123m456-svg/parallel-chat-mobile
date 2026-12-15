import { readFileSync } from 'node:fs';

async function run(source){
 const cut=(a,b)=>{const x=source.indexOf(a),y=source.indexOf(b,x+a.length);if(x<0||y<x)throw Error("missing "+a);return source.slice(x,y);};
 const helpers=cut("function stableSwipeState(","function parseBody(")+cut("function chatTimestamp(","// 聊天记录的时间：");
 const actualRead=cut("async function verifyChatMessage(key, expected) {","async function saveCurrentChat(");
 const actualReview=cut("async function verifyStoppedReplay(job, retry) {","async function reconcileExisting(job) {");
 let n=0;const check=(name,x)=>{if(!x)throw Error("FAIL "+name);n++;};
 async function trial(mode){
   const start=1797373944000,end=1797373958000,replay=1797374005900;
   const job={id:"A",key:"chatA",status:"done",type:"swipe",baseLength:3,swipeIndex:1,startedAt:start,finishedAt:end,replayStoppedAt:replay+28,head:{status:200},mismatch:true};
   const msg={mes:"The sky is blue.",swipe_id:1,swipes:["Old reply","The sky is blue."],swipe_info:[{},{}],extra:{},gen_started:new Date(replay-40),gen_finished:new Date(replay+50),send_date:new Date(replay).toISOString()};
   const c={chat:[{is_user:true,mes:"Hello"},{is_user:true,mes:"Weather?"},msg]};
   const sessions=new Map([[job.key,{job}]]),ev=new WeakMap();
   if(mode!=="restart")ev.set(job,{ended:true,startedAt:replay,message:msg,index:2});
   let reads=0,drops=0,key=job.key;const logs=[];
   const bindings={disposed:false,switching:false,current:()=>({key}),ctx:()=>c,sessions,stoppedReplayEvidence:ev,jobError:()=>mode==="provider_error"?"接口返回拒绝或过滤状态":null,parsed:()=>({text:msg.mes}),nativeSaveChains:new Map(),nativeSaveFailures:new Map(),isGenerating:()=>false,isSwiping:()=>false,nativeStream:()=>false,nativeSaving:()=>false,
    chatFile:async(info,url)=>{reads++;if(url!=="/api/chats/get")throw Error("unexpected write");const disk=JSON.parse(JSON.stringify([{},...c.chat]));if(mode==="timestamp")disk[3].gen_finished=new Date(replay+51).toISOString();if(mode==="body")disk[3].mes="Changed";if(mode==="marker")disk[3].extra.pt_job="B";if(mode==="switch")key="chatB";if(mode==="replace")sessions.get(job.key).job={id:"B"};if(mode==="mutate")msg.gen_finished.setTime(replay+51);return {ok:true,json:async()=>disk};},
    log:(event,detail)=>logs.push({event,detail}),logError:(where,e)=>logs.push({event:where,error:e.message}),sid:x=>x,drop:()=>{drops++;sessions.get(job.key).job=null;}};
   const fn=new Function(...Object.keys(bindings),helpers+actualRead+"let reattachBusy=false;\n"+actualReview+"return verifyStoppedReplay;")(...Object.values(bindings));
   const ok=await fn(job,false);return {ok,reads,drops,logs};
 }
 let x=await trial("ok");check("actual review and actual readback integrated with JSON round trip",x.ok&&x.reads===1&&x.drops===1&&x.logs.some(l=>l.event==="save:readback-confirmed"));
 for(const mode of ["timestamp","body","marker","switch","replace","mutate"]){x=await trial(mode);check("reject "+mode,!x.ok&&x.reads===1&&x.drops===0);}
 for(const mode of ["restart","provider_error"]){x=await trial(mode);check("no proof or provider error: no read/drop "+mode,!x.ok&&x.reads===0&&x.drops===0);}
 return n;
}
const source=readFileSync(new URL('../runtime-low-memory.js', import.meta.url),'utf8');
console.log(`PASS ${await run(source)} checks`);
