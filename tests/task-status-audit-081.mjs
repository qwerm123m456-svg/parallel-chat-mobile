import { readFileSync } from 'node:fs';

async function run(source) {
  const cut=(from,to)=>{const a=source.indexOf(from),b=source.indexOf(to,a+from.length);if(a<0||b<a)throw Error("missing source anchor "+from);return source.slice(a,b);};
  new Function(source.replace("export function start(", "function start("));
  const helpers=cut("function stableSwipeState(","function confirmedReplyIndex(");
  const {taskDisplayOutcome:out,shouldShowPendingHandoff:pending,recoveryReceiptIndex:recover}=new Function(helpers+";return {taskDisplayOutcome,shouldShowPendingHandoff,recoveryReceiptIndex};")();
  const base={id:"task1",key:"chatA",status:"done",attached:false,head:{status:200},type:"normal"};
  const message={mes:"The sky is blue.",extra:{pt_finalized:"task1",pt_ended:"task1"}};
  const unc="未收到正文";let count=0;
  function check(name, value){if(!value)throw Error("FAIL "+name);count++;}
  check("receipt valid",recover(base,[message],unc)===0);
  check("missing receipt",recover(base,[{...message,extra:{}}],unc)===-1);
  check("wrong owner",recover(base,[{...message,extra:{pt_finalized:"other",pt_ended:"other"}}],unc)===-1);
  check("duplicate receipt",recover(base,[message,message],unc)===-1);
  check("not last",recover(base,[message,{mes:"next",is_user:true}],unc)===-1);
  for(const body of [" ","...","…","[API 错误] test"])check("invalid body "+body,recover(base,[{...message,mes:body}],unc)===-1);
  check("pending marker",recover(base,[{...message,extra:{...message.extra,pt_job:"task1"}}],unc)===-1);
  for(const error of ["接口返回拒绝或过滤状态","HTTP 500","连接中断：响应未完整接收","接口返回未完成状态"])check("real error "+error,recover(base,[message],error)===-1);
  for(const change of [{failure:true},{truncated:true},{head:{status:500}},{status:"stopped"},{commitUncertain:true}])check("unsafe "+JSON.stringify(change),recover({...base,...change},[message],unc)===-1);
  check("invalid swipe",recover({...base,type:"swipe",swipeIndex:1},[message],unc)===-1);
  check("valid swipe",recover({...base,type:"swipe",swipeIndex:1},[{...message,swipe_id:1,swipes:["a",message.mes],swipe_info:[{},{}]}],unc)===0);
  check("running",out({...base,status:"running"},null)===null);
  check("stop",out({...base,status:"stopped"},"生成已停止").code==="stopped");
  check("save pending",out({...base,saveFailed:true},null).code==="save_pending");
  check("commit uncertain",out({...base,commitUncertain:true},null).code==="commit_uncertain");
  check("unknown",out(base,unc).code==="response_unconfirmed");
  check("filter",out(base,"接口返回拒绝或过滤状态").code==="request_error");
  check("HTTP",out(base,"HTTP 500").label.includes("HTTP 500"));
  check("saved error remains error",out({...base,nativeSaveConfirmed:true,nativeEnded:true},"接口返回拒绝或过滤状态").code==="request_error");
  check("mismatch",out({...base,mismatch:true},null).code==="ownership_conflict");
  check("confirmed",out({...base,nativeSaveConfirmed:true,nativeEnded:true},null).code==="native_saved");
  check("save flag alone",out({...base,nativeSaveConfirmed:true},null).code==="response_ready");
  check("bg written",out({...base,bgWritten:true},null).code==="postprocess_pending");
  check("response ready",out(base,null).code==="response_ready");
  check("running handoff",pending({...base,status:"running"},null));
  check("response handoff",pending(base,null));
  check("error handoff hidden",!pending(base,"HTTP 500"));
  for(const change of [{status:"stopped"},{mismatch:true},{awaitingNativeSave:true},{commitUncertain:true},{attached:true}])check("no handoff "+JSON.stringify(change),!pending({...base,...change},null));
  const reconcile=cut("async function reconcileExisting(job) {","// Failed/stale detached tasks");
  const snapshot=cut("function messageSnapshot(index, message) {","async function saveCurrentChat(");
  async function simulate(mode){
    const job={...base};const msg=JSON.parse(JSON.stringify(message));const chat=[msg],c={chat};let key=job.key,reads=0,drops=0,writes=0,persists=0;
    const sessions=new Map([[key,{job}]]);
    const bindings={disposed:false,current:()=>({key}),ctx:()=>c,nativeSaveChains:new Map(),nativeSaveFailures:new Map(),isGenerating:()=>false,isSwiping:()=>false,nativeStream:()=>false,nativeSaving:()=>false,jobError:()=>mode==="filter"?"接口返回拒绝或过滤状态":unc,sessions,verifyChatMessage:async()=>{reads++;if(mode==="fail")throw Error("mock readback failure");if(mode==="switch")key="chatB";if(mode==="mutate")msg.mes="Changed";if(mode==="replace")sessions.get(key).job={id:"new"};},log:()=>{},sid:x=>x,drop:()=>{drops++;},persist:()=>{persists++;},logError:()=>{},saveCurrentChat:()=>{writes++;throw Error("unexpected write");}};
    const fn=new Function(...Object.keys(bindings),helpers+snapshot+"let reattachBusy=false;\n"+reconcile+"\nreturn reconcileExisting;")(...Object.values(bindings));
    const result=await fn(job);return {result,reads,drops,writes,persists,job};
  }
  let s=await simulate("success");check("durable readback releases",s.result&&s.reads===1&&s.drops===1&&s.writes===0);
  s=await simulate("fail");check("readback failure preserves task",s.result&&s.job.saveFailed&&s.drops===0&&s.persists===1&&s.writes===0);
  s=await simulate("filter");check("real filter stays unchanged",!s.result&&s.reads===0&&s.drops===0&&s.writes===0);
  for(const mode of ["switch","mutate","replace"]){s=await simulate(mode);check("stale callback "+mode,!s.result&&s.drops===0&&s.writes===0);}
  return count;
}
const source=readFileSync(new URL('../runtime-low-memory.js', import.meta.url),'utf8');
const count=await run(source);
console.log(`PASS ${count} checks`);
