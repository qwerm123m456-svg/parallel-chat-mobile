import { readFileSync } from 'node:fs';

async function run(source){
 const cut=(a,b)=>{const x=source.indexOf(a),y=source.indexOf(b,x+a.length);if(x<0||y<x)throw Error("missing "+a);return source.slice(x,y);};
 const helpers=cut("function stableSwipeState(","function parseBody(")+cut("function chatTimestamp(","// 聊天记录的时间：");
 const {stoppedReplayIndex:index,stoppedReplaySnapshotMatches:matches,taskDisplayOutcome:display}=new Function(helpers+";return {stoppedReplayIndex,stoppedReplaySnapshotMatches,taskDisplayOutcome};")();
 let n=0;const check=(name,x)=>{if(!x)throw Error("FAIL "+name);n++;};
 const start=1797373944000,end=1797373958000,replay=1797374005900,stop=replay+28;
 const job={id:"A",key:"chatA",status:"done",type:"swipe",baseLength:3,swipeIndex:1,startedAt:start,finishedAt:end,replayStoppedAt:stop,head:{status:200},mismatch:true};
 const message={mes:"The sky is blue.",swipe_id:1,swipes:["Old reply","The sky is blue."],swipe_info:[{},{}],extra:{},gen_started:new Date(replay-40).toISOString(),gen_finished:new Date(replay+50).toISOString(),send_date:new Date(replay).toISOString()};
 const chat=[{is_user:true,mes:"Hello"},{is_user:true,mes:"Weather?"},message],evidence={ended:true,startedAt:replay,message,index:2};
 check("stopped replay identified",display(job,null).code==="stopped_replay_review");
 check("provider refusal preserved",display(job,"接口返回拒绝或过滤状态").code==="request_error");
 check("transport error preserved",display(job,"连接中断").code==="request_error");
 check("native attempt time independent of original EOF",index(job,chat,message.mes,evidence)===2);
 for(const [name,e] of [["no evidence",null],["not ended",{...evidence,ended:false}],["wrong message",{...evidence,message:{...message}}],["wrong index",{...evidence,index:1}],["old native attempt",{...evidence,startedAt:replay+20000}]])check(name,index(job,chat,message.mes,e)===-1);
 check("wrong body",index(job,chat,"Different",evidence)===-1);
 for(const patch of [{swipeIndex:0},{failure:Error("network")},{truncated:true},{status:"running"},{commitUncertain:true},{head:{status:500}}])check("reject "+Object.keys(patch)[0],index({...job,...patch},chat,message.mes,evidence)===-1);
 for(const extra of [{pt_job:"A"},{pt_bg:"A"},{pt_commit_uncertain:true},{pt_finalized:"B"},{pt_ended:"B"}]){const m={...message,extra};check("unfinished or wrong owner "+JSON.stringify(extra),index(job,[...chat.slice(0,2),m],m.mes,{...evidence,message:m})===-1);}
 const receipt={...message,extra:{pt_finalized:"A",pt_ended:"A"}};
 check("existing finalized receipt after restart",index(job,[...chat.slice(0,2),receipt],receipt.mes,null)===2);
 const expected={text:message.mes,swipe:1,swipeValues:[...message.swipes],receipt:null,ended:null,genStarted:message.gen_started,genFinished:message.gen_finished,sendDate:message.send_date};
 check("strict saved snapshot",matches(message,expected));
 for(const patch of [{gen_started:"changed"},{gen_finished:"changed"},{send_date:"changed"},{extra:{pt_job:"A"}},{swipes:["Changed",message.mes]}])check("changed saved record "+Object.keys(patch)[0],!matches({...message,...patch},expected));
 const fnCode=cut("async function verifyStoppedReplay(job, retry) {","async function reconcileExisting(job) {"),snapshot=cut("function messageSnapshot(index, message) {","async function saveCurrentChat(");
 async function simulate(mode){
   const j={...job},m=JSON.parse(JSON.stringify(message)),c={chat:[...chat.slice(0,2),m]},sessions=new Map([[j.key,{job:j}]]),ev=new WeakMap([[j,{...evidence,message:m}]]);
   let reads=0,drops=0,key=j.key;
   const bindings={disposed:false,switching:false,current:()=>({key}),ctx:()=>c,sessions,stoppedReplayEvidence:ev,jobError:()=>mode==="filter"?"接口返回拒绝或过滤状态":null,parsed:()=>({text:message.mes}),nativeSaveChains:new Map(),nativeSaveFailures:new Map(),isGenerating:()=>false,isSwiping:()=>false,nativeStream:()=>false,nativeSaving:()=>false,verifyChatMessage:async(k,e)=>{reads++;if(!e.stoppedReplay)throw Error("wrong proof");if(mode==="fail")throw Error("mock readback failure");if(mode==="mutate")m.mes="Changed";if(mode==="switch")key="B";if(mode==="replace")sessions.get(j.key).job={id:"new"};},log:()=>{},logError:()=>{},sid:x=>x,drop:()=>{drops++;sessions.get(j.key).job=null;}};
   const fn=new Function(...Object.keys(bindings),helpers+snapshot+"let reattachBusy=false;\n"+fnCode+"return verifyStoppedReplay;")(...Object.values(bindings));
   const ok=await fn(j,false);
   if(mode==="fail"){await fn(j,false);await fn(j,true);}
   return {ok,reads,drops};
 }
 let x=await simulate("ok");check("existing stored message releases task",x.ok&&x.reads===1&&x.drops===1);
 x=await simulate("fail");check("readback failure retained, no auto repeat",!x.ok&&x.reads===2&&x.drops===0);
 x=await simulate("filter");check("refusal not reconciled",!x.ok&&x.reads===0&&x.drops===0);
 for(const mode of ["mutate","switch","replace"]){x=await simulate(mode);check("stale proof "+mode,!x.ok&&x.reads===1&&x.drops===0);}
 return n;
}
const source=readFileSync(new URL('../runtime-low-memory.js', import.meta.url),'utf8');
console.log(`PASS ${await run(source)} checks`);
