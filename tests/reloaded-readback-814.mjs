// Real reconciliation and JSON readback with synthetic host dependencies only.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const src=readFileSync(new URL('../runtime-low-memory.js',import.meta.url),'utf8');
function cut(a,b){const i=src.indexOf(a),j=src.indexOf(b,i+1);assert.ok(i>=0&&j>i,a);return src.slice(i,j);}
const body=cut('function stableSwipeState(','function parseBody(')+cut('function chatTimestamp(','// 聊天记录的时间：')+
    cut('async function verifyChatMessage(key, expected) {','async function saveCurrentChat(')+
    cut('async function reconcileExisting(job) {','function requestExistingReadback(job) {');
let checks=0;
function check(test,label){assert.ok(test,label);checks++;}
const clone=o=>JSON.parse(JSON.stringify(o));
const key='a.png\nWeather', text='Rain returns to the river.', start=1700000000000, eof=start+6000, replay=eof+68000;
function fixture(){
    let onWait=()=>{}, currentKey=key, busy=false, reads=0, writes=0, drops=0, duringRead=()=>{}, providerError=null;
    const job={id:'example',key,avatar:'a.png',chatId:'Weather',type:'swipe',head:{status:200},sig:{stream:true,hostStream:true},
        baseLength:2,swipeIndex:1,status:'done',startedAt:start,finishedAt:eof,nativeEnded:true,replaySig:{stream:true},attached:true};
    const dates={gen_started:new Date(replay),gen_finished:new Date(replay+600),send_date:new Date(replay+250)};
    const msg={mes:text,swipe_id:1,swipes:['Old reply',text],swipe_info:[{}, {...dates,extra:{}}],extra:{},...dates};
    const c={chat:[{mes:'Tell me about rain.',is_user:true},msg]};
    const disk=clone([{},...c.chat]),sessions=new Map([[key,{job}]]),logs=[];
    const generation={replay:true,ended:true,jobId:job.id,info:{key},startedAt:replay+1};
    const proof={generation,message:msg,index:1,ended:true,endedAt:replay+650};
    const helpers={disposed:false,switching:false,current:()=>({key:currentKey}),ctx:()=>c,sessions,stoppedReplayEvidence:new WeakMap([[job,proof]]),
        renderObserved:new WeakMap(),nativeSaveChains:new Map(),nativeSaveSequence:new Map(),nativeSaveFailures:new Map(),
        isGenerating:()=>false,isSwiping:()=>false,nativeStream:()=>false,nativeSaving:()=>busy,
        parsed:()=>({text}),jobError:()=>providerError, waitFor:async fn=>{onWait();return fn();},
        chatFile:async(info,url)=>{if(url!=='/api/chats/get'){writes++;throw Error('write');}reads++;duringRead();return {ok:true,json:async()=>clone(disk)};},
        log:(step,detail)=>logs.push({step,...detail}),persist:()=>{},queueRender:()=>{},sid:()=>1,saveCurrentChat:()=>{writes++;throw Error('unexpected save');},
        drop:()=>{drops++;sessions.get(key).job=null;}};
    const run=new Function(...Object.keys(helpers),'let reattachBusy=false;\n'+body+'return reconcileExisting;')(...Object.values(helpers));
    const retry=(review)=>run(job,{retryReadback:true,review});
    const reload=()=>{c.chat=clone(c.chat);};
    const failAfterRead=async()=>{duringRead=()=>{busy=true;};await run(job);busy=false;duringRead=()=>{};reload();};
    const restore=()=>{delete job.nativeSnapshot;delete job.replaySig;delete job.nativeEnded;job.restored=true;job.attached=false;job.mismatch=true;job.saveFailed=true;job.readbackPending=true;job.nativeReadbackOnly=true;reload();};
    return {c,disk,job,helpers,proof,logs,run,restore,retry,reload,failAfterRead,counts:()=>({reads,writes,drops}),during:f=>{duringRead=f;},onWait:f=>{onWait=f;},
        switch:()=>{currentKey='other';},replace:()=>{sessions.get(key).job={id:'other'};},filter:()=>{providerError='接口返回拒绝或过滤状态';}};
}
{
    const f=fixture();await f.failAfterRead();
    check(f.job.readbackPending&&f.logs.some(l=>l.step==='save:readback-confirmed')&&f.logs.at(-1).index===1,'initial read matches, save still busy');
    await f.run(f.job);check(f.counts().reads===1,'no automatic polling');
    await f.retry();check(f.counts().drops===1&&f.counts().reads===2&&f.counts().writes===0,'retry after chat reload must re-read the original branch and clear only the verified task, got index '+f.logs.at(-1).index);
    check(!JSON.stringify(f.logs).includes(text),'no content in logs');
}
for(const [label,mutate] of Object.entries({
    text:m=>{m.mes=m.swipes[1]='Edited';},other:m=>m.swipes[0]='Edited',swipe:m=>m.swipe_id=0,info:m=>m.swipe_info.pop(),
    marker:m=>m.extra.pt_job='example',bg:m=>m.extra.pt_bg='example',uncertain:m=>m.extra.pt_commit_uncertain=true,
    receipt:m=>m.extra.pt_finalized='other',ended:m=>m.extra.pt_ended='other',user:m=>m.is_user=true,system:m=>m.is_system=true,
    start:m=>m.gen_started=new Date(replay+1).toISOString(),end:m=>m.gen_finished=new Date(replay+599).toISOString(),date:m=>m.send_date=null,
})){
    for(const source of ['memory','file']){
        const f=fixture();await f.failAfterRead();mutate((source==='memory'?f.c.chat:f.disk).at(-1));await f.retry();
        check(f.counts().drops===0&&f.counts().writes===0,source+' change rejected: '+label);
    }
}
for(const mode of ['switch','replace','mutate','append','save','provider','sequence','swap']){
    const f=fixture();await f.failAfterRead();f.during(()=>{
        if(mode==='switch')f.switch();if(mode==='replace')f.replace();if(mode==='mutate')f.c.chat.at(-1).mes='Changed';
        if(mode==='append')f.c.chat.push({is_user:true});if(mode==='save')f.helpers.nativeSaveFailures.set(key,Error());
        if(mode==='provider')f.filter();if(mode==='sequence')f.helpers.nativeSaveSequence.set(key,1);if(mode==='swap')f.reload();
    });await f.retry();check(f.counts().drops===0&&f.counts().writes===0,'changed during read '+mode);
}
{
    const f=fixture();await f.failAfterRead();check(!!f.job.nativeStamp&&!JSON.stringify(f.job.nativeStamp).includes(text),'time-only restart proof');
    f.restore();await f.retry();check(f.counts().drops===1&&f.counts().writes===0,'restart with saved proof');
}
{
    const f=fixture();await f.failAfterRead();f.restore();f.job.nativeStamp.index++;await f.retry();
    check(!f.counts().drops&&!f.job.legacyReview,'invalid new proof cannot fall back to legacy mode');
}
{
    const f=fixture();f.restore();await f.retry();const review=f.job.legacyReview;
    check(!!review&&f.counts().reads===1&&!f.counts().drops,'old pending job needs explicit branch confirmation');
    await f.retry();check(!f.counts().drops,'a second ordinary retry cannot confirm an old job');
    await f.retry(f.job.legacyReview);check(f.counts().drops===1&&!f.counts().writes&&f.counts().reads>=2,'old job verified twice, zero writes');
}
for(const [label,change] of Object.entries({
    duplicate:f=>f.c.chat[1].swipes[0]=text, missing:f=>delete f.c.chat[1].swipe_info[1].gen_finished,
    older:f=>f.job.finishedAt=replay+3000, wrongSlot:f=>f.job.swipeIndex=2, prior:f=>f.c.chat[1].swipes.push('another'),
    wrongAvatar:f=>f.job.avatar='b.png',wrongChat:f=>f.job.chatId='Other',marker:f=>f.c.chat[1].swipe_info[1].extra.pt_job='other',
    wrongKey:f=>f.job.key='other',truncated:f=>f.job.truncated=true,stopped:f=>f.job.status='stopped',http:f=>f.job.head.status=403,
    foreign:f=>f.c.chat[1].extra.pt_ended='other',file:f=>f.disk.at(-1).swipe_info[1].send_date='wrong',
    changed:f=>f.c.chat[1].swipe_info[1].gen_started='different',noEnd:f=>delete f.job.finishedAt,
})){
    const f=fixture();f.restore();change(f);await f.retry();check(!f.job.legacyReview&&!f.counts().drops&&!f.counts().writes,'old job rejected '+label);
}
{
    const f=fixture();f.restore();await f.retry();const review=f.job.legacyReview;
    f.disk.at(-1).swipes[0]='Changed';await f.retry(review);
    check(!f.counts().drops&&!f.counts().writes,'legacy confirmation re-reads file');
}
{
    const f=fixture();f.restore();f.job.finishedAt=replay-2000;
    await f.retry();check(f.counts().drops===1&&f.counts().writes===0,'normal on-time restored reply still works');
}
{
    const f=fixture();let first=true;
    f.during(()=>{if (first) {first=false;f.helpers.nativeSaveChains.set(key,Promise.resolve());}});
    // The wait hook in this fixture does not advance time. A busy save stays pending.
    await f.run(f.job);check(f.job.readbackStage==='saving'&&!f.counts().drops,'in-flight native save');
    f.helpers.nativeSaveChains.clear();f.reload();await f.retry();check(f.counts().drops===1&&!f.counts().writes,'recheck after native save');
}
{
    const f=fixture();f.during(()=>f.helpers.nativeSaveChains.set(key,Promise.resolve()));
    f.onWait(()=>{f.helpers.nativeSaveChains.clear();f.during(()=>{});});
    await f.run(f.job);check(f.counts().reads===2&&f.counts().drops===1&&!f.counts().writes,'one fresh read after native save settles');
}
console.log('PASS '+checks+' checks');
