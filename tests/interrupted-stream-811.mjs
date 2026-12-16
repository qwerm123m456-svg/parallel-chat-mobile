// Synthetic, offline SSE fixtures: progress is independent of transport heartbeats.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../runtime-low-memory.js',import.meta.url),'utf8');
function part(a,b) {
    const start=source.indexOf(a),end=source.indexOf(b,start+a.length);
    assert.ok(start>=0&&end>start);
    return source.slice(start,end);
}
const api=new Function(part('const asText =','function needsNativeOutput(')
    +part('function chatTimestamp(','// 聊天记录的时间：')
    +part('function bodyText(job) {','// 本机备份合并写入')
    +'return {jobError,parsed,progressWait,receiptIndex,confirmedReplyIndex,nativeReplyCandidate,taskDisplayOutcome,archiveDiagnosticRecord};')();
let count=0;
const check=(name,value)=>{assert.ok(value,name);count++;};
const encoder=new TextEncoder();
const frame=(delta,finish_reason=null,id='sample')=>'data: '+JSON.stringify({id,choices:[{delta,finish_reason}]})+'\n\n';
const begin=Date.now()-400000;
const make=()=>({id:'test',status:'running',sig:{stream:true},startedAt:begin,head:{status:200,type:'text/event-stream'},
    attached:false,bytes:0,chunks:[],arrivals:[],type:'normal',baseLength:1});
function add(j,s,t){
    const bytes=encoder.encode(s);
    j.lastDataAt=t;j.arrivals.push(t);j.chunks.push(bytes);j.bytes+=bytes.length;
}
const makeIdle=()=>{
    const j=make();
    for(let i=0;i<40;i++)add(j,frame({reasoning_content:'Clouds over a hill.'}),begin+i*100);
    for(let i=1;i<=21;i++)add(j,': keepalive\n\n',begin+3900+i*15000);
    return j;
};
const finish=(j,s)=>{
    add(j,s,begin+340000);j.status='done';j.finishedAt=begin+340000;
    const error=api.jobError(j);return api.taskDisplayOutcome(j,error)?.code;
};
const tag='[API 错误]\n响应读取中断：连接断开\nhttps://example.invalid/PRIVATE_ADDRESS';
const done='data: [DONE]\n\n';
{
    const j=makeIdle();api.parsed(j);
    check('last content time is not last packet',j.lastContentAt===begin+3900&&j.lastDataAt-j.lastContentAt===315000);
    check('notice after idle',api.progressWait(j,j.lastDataAt).includes('315 秒'));
    check('before threshold',api.progressWait(j,begin+33899)===null);
    check('threshold is informational',api.progressWait(j,begin+33900).includes('30 秒')&&j.status==='running'&&!api.jobError(j));
    add(j,frame({content:'Rain.'}),begin+324000);api.parsed(j);
    check('recover without retry',!api.progressWait(j,begin+325000));
    check('late normal completion',finish(j,frame({},'stop')+done)==='response_ready');
    check('finished no warning',!api.progressWait(j,begin+399000));
}
{
    const j=make();add(j,': keepalive\n\n',begin+40900);api.parsed(j);
    check('no first content',api.progressWait(j,begin+41000).includes('41 秒'));
    check('non-stream unaffected',!api.progressWait({...j,sig:{stream:false}},begin+41000));
}
for(const id of ['tauritavern-error-synthetic','sample']){
    const j=makeIdle();check('marker not at start',j.bytes>600);
    add(j,frame({content:'[API '},null,id),begin+330000);
    const code=finish(j,frame({content:tag.slice(5)},'stop',id)+done);
    check('late or normalized error',code==='response_interrupted');
    check('cached result identical',api.jobError(j)==='响应读取中断');
    check('no address copied to status or archive',!JSON.stringify([api.taskDisplayOutcome(j,api.jobError(j)),api.archiveDiagnosticRecord(j,api.jobError(j),begin)]).includes('PRIVATE_ADDRESS'));
    check('retained response',j.bytes>600&&!j.nativeSaveConfirmed);
    const m={mes:tag,extra:{pt_finalized:j.id,pt_ended:j.id},gen_started:begin,gen_finished:j.finishedAt};
    const chat=[{is_user:true},m];
    check('no success receipt',api.receiptIndex(j,chat)===-1);
    check('not a native reply',!api.nativeReplyCandidate(j,chat,1));
    check('no matching success',api.confirmedReplyIndex(j,chat,tag)===-1);
}
check('late failure id with nonstandard text',finish(makeIdle(),frame({content:'Failed.'},'stop','tauritavern-error-fixture')+done)==='request_error');
check('id in ordinary text is safe',finish(makeIdle(),frame({content:'An example of [API 错误] and tauritavern-error.'},'stop')+done)==='response_ready');
check('real filter remains a filter',finish(makeIdle(),frame({content:tag},'content_filter')+done)==='request_error');
check('incomplete does not pass',finish(makeIdle(),frame({content:'Half'}))==='request_error');
check('no text tool outcome unchanged',finish(makeIdle(),frame({tool_calls:[{function:{name:'weather',arguments:'{}'}}]},'tool_calls')+done)==='tool_call_no_text');
console.log('PASS '+count+' checks');
