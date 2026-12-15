import { readFileSync } from 'node:fs';

async function run(source){
  const cut=(from,to)=>{const a=source.indexOf(from),b=source.indexOf(to,a+from.length);if(a<0||b<a)throw Error("missing "+from);return source.slice(a,b);};
  const helpers=cut("function stableSwipeState(","function confirmedReplyIndex(");
  const {archiveDiagnosticRecord:record,mergeDiagnosticArchive:merge,canAutoArchiveFailure:auto,singleFlight:flight,stillOwnsTask:owns}=new Function(helpers+";return {archiveDiagnosticRecord,mergeDiagnosticArchive,canAutoArchiveFailure,singleFlight,stillOwnsTask};")();
  const b={id:"task-A",status:"done",type:"normal",bytes:0,head:{status:500},finishedAt:10};let n=0;
  const check=(name,x)=>{if(!x)throw Error("FAIL "+name);n++;};
  const row=record({...b,key:"private chat",chunks:["private response"],failure:{message:"secret"}},"HTTP 500",20);
  check("metadata no chat or raw error",!JSON.stringify(row).includes("private")&&!JSON.stringify(row).includes("secret"));
  check("HTTP reason",row.http===500&&row.reason==="http_error");
  check("filter stays filter",record({...b,head:{status:200}},"接口返回拒绝或过滤状态",20).reason==="provider_refusal");
  check("unknown distinct",record({...b,head:{status:200}},"未收到正文",20).reason==="response_unconfirmed");
  check("stop distinct",record({...b,status:"stopped",head:{status:200}},"生成已停止",20).reason==="stopped");
  check("transport distinct",record({...b,truncated:true},"连接中断",20).reason==="transport_incomplete");
  const old=Array.from({length:200},(_,i)=>({id:"old"+i}));
  const next=merge(old,row);check("bounded 200",next.length===200&&next[0].id==="old1"&&next[199]===row);
  check("old unchanged",old.length===200&&old[0].id==="old0");
  check("deduplicate id",merge([row],row).length===1);
  let threw=false;try{merge({},row)}catch{threw=true}check("malformed rejected",threw);
  check("zero bytes error eligible",auto(b,"HTTP 500"));
  check("nonempty response needs explicit release",!auto({...b,bytes:12},"HTTP 500"));
  check("unknown never automatic",!auto(b,"未收到正文"));
  check("partial never automatic",!auto({...b,keepPartial:true},"HTTP 500"));
  check("truncated never automatic",!auto({...b,truncated:true},"HTTP 500"));
  check("no error not archived automatically",!auto(b,null));
  const map=new Map();let calls=0,release;
  const a=flight(map,"A",()=>{calls++;return new Promise(r=>release=r);});
  const dup=flight(map,"A",()=>{calls++;});
  check("same chat shares promise",a.started&&!dup.started&&a.promise===dup.promise&&map.size===1);
  const other=flight(map,"B",()=>{calls++;return 2;});
  check("independent chat lock",other.started&&map.size===2);
  await Promise.resolve();check("one operation per chat",calls===2);
  release(1);check("results preserved",await a.promise===1&&await other.promise===2);
  check("locks released",map.size===0);
  try{await flight(map,"A",()=>{throw Error("mock");}).promise}catch{}
  check("error releases lock",map.size===0);
  check("retry possible",await flight(map,"A",()=>3).promise===3);
  const sessions=new Map([["A",{job:b}]]);
  check("original owner",owns(sessions,"A",b));sessions.set("A",{job:{...b}});
  check("replaced identity blocked",!owns(sessions,"A",b));
  check("missing owner not matching new",!owns(sessions,"A",null));
  check("empty owner match",owns(sessions,"B",null));
  // Exercise exact saveCurrentChat source with fake native save and delayed readback.
  const saveFn=cut("async function saveCurrentChat(","async function detach(");
  async function simulate(mode){
    let key="A",saveCalls=0,verifyCalls=0;
    const owner={saveFailed:true,awaitingNativeSave:true},replacement={saveFailed:true,awaitingNativeSave:true};
    const sessions=new Map([["A",{job:owner}]]);
    const bindings={disposed:false,current:()=>({key}),ctx:()=>({saveChat:async()=>{saveCalls++;if(mode==="replace-save")sessions.get("A").job=replacement;if(mode==="switch")key="B";}}),nativeSaveChains:new Map(),nativeSaveFailures:new Map(),sessions,verifyChatMessage:async()=>{verifyCalls++;if(mode==="replace-read")sessions.get("A").job=replacement;if(mode==="read-error")throw Error("mock");}};
    const fn=new Function(...Object.keys(bindings),helpers+saveFn+"return saveCurrentChat;")(...Object.values(bindings));
    let ok=true;try{await fn("A",{index:0})}catch{ok=false}
    return {ok,owner,replacement,saveCalls,verifyCalls};
  }
  let s=await simulate("ok");check("owner flags clear after save+readback",s.ok&&!s.owner.saveFailed&&!s.owner.awaitingNativeSave&&s.verifyCalls===1);
  for(const mode of ["replace-save","switch","replace-read","read-error"]){s=await simulate(mode);check("stale/error flags unchanged "+mode,!s.ok&&s.owner.saveFailed&&s.replacement.saveFailed);}
  return n;
}
const source=readFileSync(new URL('../runtime-low-memory.js', import.meta.url),'utf8');
console.log(`PASS ${await run(source)} checks`);
