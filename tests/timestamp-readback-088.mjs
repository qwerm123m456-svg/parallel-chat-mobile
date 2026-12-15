import { readFileSync } from 'node:fs';

async function run(source){
 const cut=(a,b)=>{const x=source.indexOf(a),y=source.indexOf(b,x+a.length);if(x<0||y<x)throw Error("missing "+a);return source.slice(x,y);};
 const helpers=cut("function stableSwipeState(","function parseBody(");
 const {persistedTimestamp:norm,samePersistedTimestamp:eq,stoppedReplaySnapshotMatches:match,stoppedReplaySnapshotDifferences:diff}=new Function(helpers+";return {persistedTimestamp,samePersistedTimestamp,stoppedReplaySnapshotMatches,stoppedReplaySnapshotDifferences};")();
 let n=0;const check=(name,x)=>{if(!x)throw Error("FAIL "+name);n++;};
 const t=new Date("2026-12-15T22:44:23.003Z"),end=new Date("2026-12-15T22:44:23.060Z"),sent="2026-12-15T22:44:23.037Z";
 const m={mes:"A neutral test reply.",swipe_id:1,swipes:["Old reply","A neutral test reply."],swipe_info:[{},{}],extra:{},gen_started:t,gen_finished:end,send_date:sent};
 const expected={index:2,text:m.mes,swipe:1,swipeValues:[...m.swipes],receipt:null,ended:null,stoppedReplay:true,genStarted:norm(t),genFinished:norm(end),sendDate:sent};
 const saved=JSON.parse(JSON.stringify(m));
 check("Date canonicalizes exactly to ISO",norm(t)===saved.gen_started);
 check("same timestamps across JSON serialization",match(saved,expected));
 check("same in-memory snapshot",match(m,expected));
 check("two Dates with equal instant",eq(t,new Date(t.getTime())));
 check("one millisecond difference rejected",!eq(t,new Date(t.getTime()+1)));
 check("invalid Date rejected",!eq(new Date(NaN),new Date(NaN)));
 check("invalid object rejected",!eq({toJSON:()=>sent},sent));
 check("null not equal to valid date",!eq(null,t));
 check("unchanged numeric timestamp",eq(123,123));
 check("numeric type coercion not allowed",!eq(123,"123"));
 check("changed date field identified",diff({...saved,gen_finished:"2026-12-15T22:44:23.061Z"},expected).join(",")==="gen_finished");
 check("changed send date identified",diff({...saved,send_date:"changed"},expected).join(",")==="send_date");
 check("pending marker not ignored",diff({...saved,extra:{pt_job:"A"}},expected).includes("pending_task_marker"));
 check("wrong receipt not ignored",diff({...saved,extra:{pt_finalized:"B"}},expected).includes("message_snapshot"));
 check("old swipe changes not ignored",!match({...saved,swipes:["Changed",m.mes]},expected));
 check("body changes not ignored",!match({...saved,mes:"Different"},expected));
 // Exercise actual readback function with serialized chat file, not a stub returning success.
 const verify=cut("async function verifyChatMessage(key, expected) {","function messageSnapshot(");
 async function trial(mode){
   let key="chatA",reads=0;const logs=[];
   const record=mode==="date"?{...saved,gen_finished:"2026-12-15T22:44:23.061Z"}:mode==="marker"?{...saved,extra:{pt_bg:"A"}}:mode==="body"?{...saved,mes:"Other"}:saved;
   const bindings={disposed:false,current:()=>({key}),chatFile:async(info,url)=>{reads++;if(url!=="/api/chats/get")throw Error("unexpected write");if(mode==="switch")key="chatB";return {ok:true,json:async()=>[{}, {is_user:true},{is_user:true},record]};},log:(event,detail)=>logs.push({event,detail}),sid:x=>x};
   const fn=new Function(...Object.keys(bindings),helpers+verify+"return verifyChatMessage;")(...Object.values(bindings));
   let error=null;try{await fn("chatA",expected)}catch(e){error=e.message}
   return {error,reads,logs};
 }
 let x=await trial("ok");check("actual readback succeeds across serialization",!x.error&&x.reads===1&&x.logs.some(l=>l.event==="save:readback-confirmed"));
 x=await trial("date");check("actual readback rejects timestamp mismatch",x.error?.includes("gen_finished")&&x.logs.some(l=>l.event==="save:readback-mismatch-fields"));
 x=await trial("marker");check("actual readback rejects marker",x.error?.includes("background_marker"));
 x=await trial("body");check("actual readback rejects changed body",!!x.error&&!x.logs.some(l=>l.event==="save:readback-confirmed"));
 x=await trial("switch");check("actual readback rejects wrong chat",!!x.error&&!x.logs.some(l=>l.event==="save:readback-confirmed"));
 return n;
}
const source=readFileSync(new URL('../runtime-low-memory.js', import.meta.url),'utf8');
console.log(`PASS ${await run(source)} checks`);
