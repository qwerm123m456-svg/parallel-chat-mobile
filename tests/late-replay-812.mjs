import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const js=readFileSync(new URL('../runtime-low-memory.js',import.meta.url),'utf8');
function part(a,b){
    const begin=js.indexOf(a), end=js.indexOf(b,begin+a.length);
    assert.ok(begin>=0&&end>begin);return js.slice(begin,end);
}
const api=new Function(part('function stableSwipeState(','function parseBody(')+part('function chatTimestamp(','// 聊天记录的时间：')
    +'return {completedReplayIndex,confirmedReplyIndex,taskDisplayOutcome,nativeMessageError};')();
let checks=0;
const check=(name,value)=>{assert.ok(value,name);checks++;};
const text='The rain has stopped.';
function fixture(delay=76000){
    const sent=1700000000000, eof=sent+6000, end=eof+delay;
    const job={id:'id',key:'chat',type:'swipe',head:{status:200},baseLength:2,swipeIndex:1,status:'done',
        startedAt:sent,finishedAt:eof,nativeEnded:true,replaySig:{stream:true}};
    const message={mes:text,swipe_id:1,swipes:['old',text],swipe_info:[{},{}],extra:{},
        gen_started:new Date(end-400),gen_finished:new Date(end),send_date:new Date(end)};
    const chat=[{is_user:true},message];
    const generation={replay:true,ended:true,jobId:job.id,info:{key:job.key},startedAt:end-500};
    const evidence={generation,ended:true,endedAt:end+10,message,index:1};
    return {job,message,chat,generation,evidence,match:()=>api.completedReplayIndex(job,chat,text,evidence)};
}
for(const delay of [30000,30001,62000,74000,76000,3600000]){
    const f=fixture(delay);
    check('original deadline unchanged',api.confirmedReplyIndex(f.job,f.chat,text)===(delay<=30000?1:-1));
    check('native attempts use their own clock',f.match()===1);
    check('missing event proof',api.completedReplayIndex(f.job,f.chat,text,null)===-1);
}
for (const update of [
    f=>f.generation.jobId='other', f=>f.generation.info.key='other', f=>f.generation.replay=false,
    f=>f.generation.ended=false, f=>f.evidence.ended=false, f=>f.evidence.message={...f.message},
    f=>f.evidence.index=0,f=>f.evidence.endedAt=0,f=>f.generation.startedAt=undefined,
    f=>f.job.replaySig=null,f=>f.job.nativeEnded=false,f=>f.job.restored=true,
    f=>f.job.truncated=true,f=>f.job.failure={},f=>f.job.status='stopped',f=>f.job.head.status=500,
    f=>f.job.replayStoppedAt=123,f=>f.job.swipeIndex=2,f=>f.job.commitUncertain=true,
    f=>f.message.is_user=true,f=>f.message.extra.pt_job='id',f=>f.message.extra.pt_bg='id',
    f=>f.message.extra.pt_finalized='other',f=>f.message.extra.pt_ended='other',
    f=>f.message.swipe_info.pop(),f=>f.message.mes='different',f=>f.message.swipes[1]='different',
    f=>f.message.gen_started=new Date(f.job.startedAt), f=>f.message.gen_finished=new Date(f.evidence.endedAt+31000),
]){
    const f=fixture();update(f);check('refuse invalid evidence: '+update.toString(),f.match()===-1);
}
for(const message of ['Connection reset by peer','connection reset by peer (os error 104)','ECONNRESET']){
    const error=api.nativeMessageError('[API 错误]\n'+message);
    check('explicit reset',api.taskDisplayOutcome({status:'done'},error).code==='connection_reset');
    check('ordinary discussion of errors',api.nativeMessageError('About '+message)===null);
}
console.log('PASS '+checks+' checks');
