import { readFileSync } from 'node:fs';

async function run(source){
  const cut=(a,b)=>{const x=source.indexOf(a),y=source.indexOf(b,x+a.length);if(x<0||y<x)throw Error("missing "+a);return source.slice(x,y);};
  const helpers=cut("function stableSwipeState(","function confirmedReplyIndex(");
  const {saveCallbackDisposition:d,snapshotStillMatches:match}=new Function(helpers+";return {saveCallbackDisposition,snapshotStillMatches};")();
  let n=0;const check=(name,x)=>{if(!x)throw Error("FAIL "+name);n++;};
  const A={id:"A"},B={id:"B"},sessions=new Map([["chat",{job:A}]]),seq=new Map([["chat",2]]);
  check("same owner success",d(sessions,"chat",A,seq,2,false,null)==="saved");
  check("same owner error",d(sessions,"chat",A,seq,2,false,Error())==="failed");
  check("superseded success",d(sessions,"chat",A,seq,1,false,null)==="superseded");
  check("superseded failure",d(sessions,"chat",A,seq,1,false,Error())==="superseded");
  check("metadata success not evidence",d(sessions,"chat",A,seq,null,true,null)==="metadata_only");
  check("metadata failure retained",d(sessions,"chat",A,seq,null,true,Error())==="failed");
  sessions.set("chat",{job:B});
  check("stale success",d(sessions,"chat",A,seq,2,false,null)==="stale_owner");
  check("stale failure",d(sessions,"chat",A,seq,2,false,Error())==="stale_owner");
  check("stale metadata failure",d(sessions,"chat",A,seq,null,true,Error())==="stale_owner");
  check("unowned save cannot update new task",d(sessions,"chat",null,seq,2,false,null)==="stale_owner");
  check("other chat unaffected",d(sessions,"other",null,new Map([["other",1]]),1,false,null)==="saved");
  const m={mes:"A normal reply.",extra:{pt_finalized:"A",pt_ended:"A"}};
  const expected={text:m.mes,swipe:null,swipeValues:null,receipt:"A",ended:"A"};
  check("same snapshot",match(m,expected));
  check("changed body",!match({...m,mes:"Different reply"},expected));
  check("changed receipt",!match({...m,extra:{...m.extra,pt_finalized:"B"}},expected));
  check("changed ended marker",!match({...m,extra:{...m.extra,pt_ended:"B"}},expected));
  check("missing message",!match(null,expected));
  const swipe={...m,swipes:["first",m.mes],swipe_info:[{},{}],swipe_id:1};
  const e2={...expected,swipe:1,swipeValues:[...swipe.swipes]};
  check("same swipe",match(swipe,e2));
  check("changed inactive swipe",!match({...swipe,swipes:["changed",m.mes]},e2));
  check("invalid swipe info",!match({...swipe,swipe_info:[{}]},e2));
  check("changed selected swipe",!match({...swipe,mes:"first",swipe_id:0},e2));
  // Run the exact pump against controlled transport promises. No real API request.
  const logEntries=[],finished=[];
  const jobs=["A","B","C"].map(id=>({id,key:id,status:"running",chunks:[],bytes:0,attached:id==="C",head:null}));
  const pump=new Function("NULL_BODY","log","sid","finish",cut("function pump(job, request) {","function buildResponse(")+"return pump;")([101,204,205,304],(event,info)=>logEntries.push({event,...info}),x=>x,(job,error)=>{finished.push({id:job.id,error:error?.name||null});job.status="done";});
  const responses=jobs.map((job,i)=>{
    let count=0;return {status:200,statusText:"OK",headers:{get:()=>"text/event-stream"},body:{getReader:()=>({read:async()=>{if(i===1&&count===1)throw new Error("mock network failure");if(count++===0)return {done:false,value:new Uint8Array([65+i])};return {done:true};}})}};
  });
  for(let i=0;i<jobs.length;i++)pump(jobs[i],Promise.resolve(responses[i]));
  for(let i=0;i<20&&finished.length<3;i++)await Promise.resolve();
  check("all three finish independently",finished.length===3);
  check("three headers",logEntries.filter(x=>x.event==="transport:headers").length===3);
  check("three first data events",logEntries.filter(x=>x.event==="transport:first-data").length===3);
  check("two EOF events",logEntries.filter(x=>x.event==="transport:eof").length===2);
  check("one rejection belongs to B",logEntries.filter(x=>x.event==="transport:rejected").length===1&&logEntries.some(x=>x.event==="transport:rejected"&&x.task==="B"));
  check("A and C normal",finished.filter(x=>x.id!=="B").every(x=>!x.error));
  check("no byte cross assignment",jobs.every((j,i)=>j.bytes===1&&j.chunks[0][0]===65+i));
  check("background visibility recorded",logEntries.some(x=>x.event==="transport:eof"&&x.task==="A"&&!x.attached));
  check("foreground visibility recorded",logEntries.some(x=>x.event==="transport:eof"&&x.task==="C"&&x.attached));
  // Observe reader cancellation, preserving the existing native cancellation semantics.
  let entries=[];class MockStream{constructor(options){this.options=options;this.controller={enqueue(){},close(){},error(){}};options.start(this.controller);}}
  class MockResponse{constructor(body,init){this.body=body;this.init=init;}}
  const host={ReadableStream:MockStream,Response:MockResponse};
  const build=new Function("host","NULL_BODY","log","sid",cut("function buildResponse(job, bytes = null) {","// 交给酒馆的那一端")+"return buildResponse;")(host,[101,204,205,304],(event,info)=>entries.push({event,...info}),x=>x);
  const j={id:"D",key:"D",head:{status:200,type:"text/event-stream"},status:"running",chunks:[],detaching:false};
  const first=build(j),second=build(j);first.body.options.cancel();
  check("old reader cancel cannot clear new front",j.front===second.body.controller);
  check("stale reader cancellation labeled",entries[0].event==="transport:reader-cancel"&&!entries[0].currentConsumer);
  second.body.options.cancel();check("current reader cancellation clears front",j.front===null&&entries[1].currentConsumer);
  return n;
}
const source=readFileSync(new URL('../runtime-low-memory.js', import.meta.url),'utf8');
console.log(`PASS ${await run(source)} checks`);
