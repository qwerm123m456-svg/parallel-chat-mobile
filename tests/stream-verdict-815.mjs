// Exercise the actual reader, including the incremental parser and a split UTF-8 sequence.
// All fixtures use ordinary synthetic messages.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const source = readFileSync(new URL('../runtime-low-memory.js',import.meta.url),'utf8');
function cut(a,b) {
    const start=source.indexOf(a), end=source.indexOf(b,start+a.length);
    assert.ok(start>=0 && end>start);
    return source.slice(start,end);
}
const api=new Function(cut('const asText =','function needsNativeOutput(')
    +cut('function bodyText(job) {','// 本机备份合并写入')
    +'return {jobError,parsed,taskDisplayOutcome,taskPhase,archiveDiagnosticRecord,canAutoArchiveFailure,'
    +'nativeMessageError,recoveryReceiptIndex,shouldShowPendingHandoff};')();
let count=0;
const check=(name,value)=>{assert.ok(value,name);count++;};
const enc=new TextEncoder(), chunk=(content,finish_reason=null,index=0)=>({choices:[{index,delta:{content},finish_reason}]});
const done='data: [DONE]\n\n';
const rows=(...frames)=>frames.map(f=>'data: '+JSON.stringify(f)+'\n\n').join('');
const tag='[API 错误]\nOpenAI Responses response incomplete: content_filter';
const tool=(name,args,index=0)=>({choices:[{index:0,delta:{tool_calls:[{index,function:{name,arguments:args}}]},finish_reason:null}]});
const known='submit_story_output', fields=JSON.stringify({response:'Rain falls.',note:'PRIVATE_TEST'});
const terminal=chunk('','tool_calls');
const short=rows(chunk('Rain.'),chunk('','stop'));
const partial=rows(...Array.from({length:131},(_,i)=>chunk(i<91?'云':'')))+done;
const make=(body,attached=false,stream=true)=>{
    const bytes=enc.encode(body);
    return {id:'test',status:'done',sig:{stream,hostStream:stream},head:{status:200,type:stream?'text/event-stream':'application/json'},
        bytes:bytes.length,chunks:[bytes],attached,type:'normal',baseLength:1};
};
const tests=[
    ['done alone',partial,'stream_unconfirmed','missing_reason'],
    ['no finish or done',rows(chunk('Clouds')),'request_error','missing_terminal'],
    ['newline JSON',JSON.stringify(chunk('Clouds'))+'\n[DONE]\n','stream_unconfirmed','missing_reason'],
    ['empty finish',rows(chunk('Clouds','   '))+done,'stream_unconfirmed','missing_reason'],
    ['different choice ends',rows(chunk('Clouds'),chunk('','stop',1))+done,'stream_unconfirmed','missing_reason'],
    ['terminal after damaged row',short+'data: {broken\n\n'+done,'stream_unconfirmed','damaged'],
    ['usage does not finish',rows(chunk('Clouds'),{choices:[],usage:{total_tokens:1}})+done,'stream_unconfirmed','missing_reason'],
    ['ordinary stop',short+done,'response_ready'],
    ['stop without done',short,'response_ready'],
    ['non-chat stream',rows({choices:[{text:'Clouds.'}]})+done,'response_ready'],
    ['candidate stop',rows({candidates:[{finishReason:'STOP',content:{parts:[{text:'Rain.'}]}}]}),'response_ready'],
    ['message stop',rows({type:'content_block_delta',delta:{text:'Clouds.'}},{type:'message_stop'}),'response_ready'],
    ['late host error',rows(chunk('A'.repeat(125)),chunk(tag,'stop'))+done,'request_error',null,'provider_refusal'],
    ['filter more specific than missing reason',rows(chunk('A'),chunk(tag))+done,'request_error',null,'provider_refusal'],
    ['structured filter',rows(chunk('A','content_filter'))+done,'request_error',null,'provider_refusal'],
    ['nested filter',rows({type:'response.incomplete',response:{incomplete_details:{reason:'content_filter'}}}),'request_error',null,'provider_refusal'],
    ['refusal with stop',rows({choices:[{delta:{refusal:'PRIVATE_TEST'},finish_reason:'stop'}]})+done,'request_error',null,'provider_refusal'],
    ['no tool execution',rows({choices:[{delta:{tool_calls:[{function:{name:'weather',arguments:'PRIVATE_TEST'}}]},finish_reason:'tool_calls'}]})+done,'tool_call_no_text'],
    ['structured payload',rows(tool(known,fields),terminal)+done,'structured_pending',null,'structured_pending'],
    ['split payload',rows(tool(known,fields.slice(0,9)),tool(undefined,fields.slice(9)),terminal)+done,'structured_pending'],
    ['malformed payload',rows(tool(known,fields.slice(0,15)),terminal)+done,'tool_call_no_text'],
    ['different tool',rows(tool('other',fields),terminal)+done,'tool_call_no_text'],
    ['one-based index',rows(tool(known,fields,1),terminal)+done,'structured_pending'],
    ['invalid index',rows(tool(known,fields,-1),terminal)+done,'tool_call_no_text'],
    ['mixed index',rows(tool(known,fields.slice(0,9),1),tool(undefined,fields.slice(9),0),terminal)+done,'tool_call_no_text'],
    ['multiple tools',rows(tool(known,fields),tool('more','{}',1),terminal)+done,'tool_call_no_text'],
    ['incomplete structure',rows(tool(known,fields))+done,'stream_unconfirmed','missing_reason'],
    ['explicit filter wins',rows(tool(known,fields),chunk('','content_filter'))+done,'request_error',null,'provider_refusal'],
    ['quoted label',rows(chunk('A manual can mention [API 错误] or content_filter.','stop'))+done,'response_ready'],
    ['quoted example',rows(chunk('Example: "'+tag+'"','stop'))+done,'response_ready'],
    ['line after error',short+rows({error:{message:'PRIVATE_TEST'}})+done,'request_error'],
    ['literal refusal words are not evidence',rows(chunk('I cannot predict the weather.','stop'))+done,'response_ready'],
    ['cancelled',rows(chunk('Clouds','cancelled'))+done,'request_error'],
    ['blank reply',rows(chunk(' \n ','stop'))+done,'response_unconfirmed'],
];
for(const [name,body,code,issue,reason] of tests) {
    for(const attached of [false,true]) {
        const job=make(body,attached);
        const error=api.jobError(job), display=api.taskDisplayOutcome(job,error);
        check(name+' verdict '+attached,display.code===code);
        const review=['structured_pending','stream_unconfirmed'].includes(code);
        check(name+' phase',code==='response_ready' ? !error && api.taskPhase(job)!=='failed' : !!error && api.taskPhase(job)===(review?code:'failed'));
        if(code==='structured_pending')check(name+' only character count',job.protocolEvidence.structuredChars===11&&!api.parsed(job).text&&!JSON.stringify(job.protocolEvidence).includes('Rain falls.'));
        const record=api.archiveDiagnosticRecord(job,error,10);
        check(name+' bounded diagnostics',!JSON.stringify([display,record,job.protocolEvidence]).includes('PRIVATE_TEST'));
        if(issue) check(name+' issue',job.protocolEvidence.streamIssue===issue);
        if(reason) check(name+' reason',record.reason===reason);
        if(error) check(name+' no automatic release or handoff',!api.canAutoArchiveFailure(job,error)&&!api.shouldShowPendingHandoff(job,error));
    }
}
const j=make(partial), bytes=j.chunks[0];
const cutAt=bytes.indexOf(0xe4)+1;
check('split inside Chinese character',cutAt>1);
j.status='running';j.bytes=cutAt;j.chunks=[bytes.slice(0,cutAt)];
api.parsed(j);
check('running is not an error',api.jobError(j)===null);
j.status='done';j.bytes=bytes.length;j.chunks.push(bytes.slice(cutAt));
const error=api.jobError(j);
const unicode=make(rows(tool(known,JSON.stringify({response:'晴🌞'}),1),terminal)+done);
api.jobError(unicode);
check('code points in structured count',unicode.protocolEvidence.structuredChars===2);
check('full terminal evidence',j.protocolEvidence.doneMarker&&j.protocolEvidence.frames===131&&j.protocolEvidence.finishReasons.length===0);
check('actual received count',api.parsed(j).text.length===91);
check('new issue distinct from explicit refusal',error==='缺少结束原因');
check('no receipt override',api.recoveryReceiptIndex(j,[{mes:'Clouds',extra:{pt_finalized:'test',pt_ended:'test'}}],error)===-1);
check('no provider string in failure',!api.jobError({...make(''),failure:new Error('PRIVATE_TEST')}).includes('PRIVATE_TEST'));
check('non-streaming JSON',!api.jobError(make(JSON.stringify({choices:[{message:{content:'Clouds'}}]}),true,false)));
check('JSON error not exposed',api.jobError(make(JSON.stringify({error:{message:'PRIVATE_TEST'}}),false,false))==='接口返回错误');
check('body limit not a success',api.jobError(make('x'.repeat(4000001)))==='响应超过核验上限');
console.log('PASS '+count+' checks');
