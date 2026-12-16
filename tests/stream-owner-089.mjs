// Exercise the actual low-memory functions with ordinary fixtures. No host or network.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const source = readFileSync(new URL('../runtime-low-memory.js', import.meta.url), 'utf8');
const cut = (start, end) => {
    const i = source.indexOf(start), j = source.indexOf(end, i + start.length);
    assert.ok(i >= 0 && j > i, 'missing source anchor ' + start);
    return source.slice(i, j);
};
const helpers = cut('const asText =', '// 聊天记录的时间：');
let checks = 0;
function check(name, value) { assert.ok(value, name); checks++; }

const key = 'test';
const endpoint = '/api/backends/chat-completions/generate';
const output = { name: 'submit_story_output', parameters: {
    type: 'object', properties: { response: { type:'string' } }, required: ['response'],
} };
const nested = { type:'function', function:output };
const flat = { type:'function', ...output };
const hostResponse = Object.freeze({status:200});
const plain = {stream:true, messages:[{role:'user', content:'Explain rain.'}]};
function send(body, {outer=true, pending=false, replay=false} = {}) {
    const calls = [], logs = [], jobs = new Map();
    const session = {job:pending ? {id:'old'} : null}, generation = {type:'normal',info:{key}};
    const ac = new AbortController();
    const init = Object.freeze({method:'POST',body:JSON.stringify(body),signal:ac.signal});
    const wrapper = () => {throw Error('recursive wrapper');};
    const bindings = {
        location:{href:'https://example.invalid/'}, host:{fetch:outer ? () => {} : wrapper}, parallelFetch:wrapper,
        profile:null, current:()=>({key}), ctx:()=>({chat:[{}]}), ensureSession:()=>session, jobs, building:null,
        log:(event,detail)=>logs.push({event,detail}), sid:()=>1, queueRender:()=>{},
        nativeFetch:(input,options)=>{calls.push({input,options});return hostResponse;},
        pump:()=>{}, serve:()=> 'tracked', replay:()=> 'cached',
    };
    const intercept = new Function(...Object.keys(bindings), helpers
        + cut('function intercept(arm, input, init)', 'function replay(job, sig, signal)')
        + 'return intercept;')(...Object.values(bindings));
    const result = intercept({gen:generation, replay:replay ? {} : null},endpoint,init);
    return {result,calls,logs,jobs,session,generation,ac,init};
}
for (const tool of [nested,flat]) {
    const r = send({...plain,tools:[tool],tool_choice:'auto'});
    check('native response remains owned by its reader',r.result === hostResponse && r.generation.nativeOutput);
    check('one identical request including the original cancellation signal',
        r.calls.length===1 && r.calls[0].input===endpoint && r.calls[0].options===r.init);
    check('no detached placeholder or callback for native-only request',!r.jobs.size && !r.session.job);
    check('no tool or user text in diagnostic events',!JSON.stringify(r.logs).match(/submit_story|Explain rain/));
    r.ac.abort();
    check('real cancellation reaches the original reader',r.calls[0].options.signal.aborted);
}
const special = {...plain,tools:[nested]};
check('forced declaration',send({...special,tool_choice:{type:'function',function:{name:output.name}}}).result===hostResponse);
check('ordinary tool remains detachable',send({...plain,tools:[{...flat,name:'weather'}]}).result==='tracked');
check('request without output schema remains detachable',send({...plain,tools:[{type:'function',name:output.name}]}).result==='tracked');
check('same tool name in user text is not a declaration',send({...plain,messages:[{content:output.name}]}).result==='tracked');
check('disabled tools',send({...special,tool_choice:'none'}).result==='tracked');
check('no outer reader',send(special,{outer:false}).result==='tracked');
check('non-streaming path unaffected',send({...special,stream:false}).result==='tracked');
const cached = send(special,{replay:true});
check('cached replay never falls through to network', cached.result==='cached' && !cached.calls.length);
assert.throws(()=>send(special,{pending:true}),/重复请求/); checks++;
const normal = send(plain);
check('ordinary stream remains tracked once',normal.result==='tracked' && normal.jobs.size===1 && normal.calls.length===1);
check('ordinary stream keeps independent cancellation',normal.calls[0].options.signal!==normal.ac.signal);
check('normal body unchanged',normal.calls[0].options.body===normal.init.body);
{
    const {selection,registry,same,native} = new Function(helpers+
        'return {selection:profileSelection,registry:deliveryContexts,same:sameDeliveryContext,native:needsHostProcessing};')();
    const reader=()=>{}, job={};
    const profile={api:'a',source:'s',preset:'p',model:'m',proxy:{preset:'local',secret:'must-not-store'}};
    const snapshot=selection(profile);
    check('capture only profile selection',!snapshot.includes('must-not-store'));
    registry.set(job,{reader,outer:true,selection:snapshot});
    const adapter=value=>({prepareSend:({stage})=>{assert.equal(stage,'request');return value;}});
    check('same profile and reader',same(job,reader,adapter(profile)));
    check('new reader cannot replay',!same(job,()=>{},adapter(profile)));
    for (const change of [{preset:'other'},{model:'other'},{source:'other'},{api:'other'},{proxy:{preset:'other'}}]) {
        check('reject changed delivery context',!same(job,reader,adapter({...profile,...change})));
    }
    check('failed profile restoration',!same(job,reader,{prepareSend(){throw Error('unavailable');}}));
    check('busy profile',!same(job,reader,{...adapter(profile),blocked:true}));
    check('unverified restored job',!same({},reader,adapter(profile)));
    check('no direct write with outside reader',native(job));
    registry.set(job,{reader,outer:false,selection:snapshot});
    check('no direct write with selected profile',native(job));
    registry.set(job,{reader,outer:false,selection:null});
    check('preserve ordinary explicit fast path',!native(job));
}

function streamHarness() {
    const logs = [], drops = [], jobs = new Map(), sessions = new Map();
    const bindings = {
        host:{DOMException, Response, ReadableStream}, jobs, sessions, sid:()=>1, NULL_BODY:[204],
        log:(event,detail)=>logs.push({event,detail}), drop:job=>drops.push(job.id),
        persist:()=>{}, queueRender:()=>{}, later:fn=>fn(), scheduleReattach:()=>{},
        jobError:job=>job.errorText || null,
    };
    const api = new Function(...Object.keys(bindings), helpers
        + cut('function buildResponse(job, bytes = null)', 'function intercept(arm, input, init)')
        + 'return {serve,buildResponse,taskDisplayOutcome,shouldShowPendingHandoff};')(...Object.values(bindings));
    const start = (extra={})=>{
        const chunk = new TextEncoder().encode('Rain.');
        const job = {key,id:'job',head:{status:200,type:'text/event-stream'},status:'done',attached:true,
            finishedAt:Date.now(),ac:new AbortController(), chunks:[chunk],bytes:chunk.length, ...extra};
        jobs.set(job.id,job); sessions.set(key,{job});
        return job;
    };
    const attach = async job=>{
        const ac=new AbortController();
        const response=await api.serve(job,ac.signal,()=>api.buildResponse(job));
        return {ac,response};
    };
    return {...api, start, attach, logs, drops, jobs};
}
function release() { return Object.assign(new DOMException('done','AbortError'),{twintailRelease:true}); }
{
    const h=streamHarness(),job=h.start({errorText:'缺少结束原因'}),a=await h.attach(job);
    await a.response.text(); a.ac.abort();
    check('reader cleanup cannot drop retained partial bytes',!h.drops.length&&h.jobs.get(job.id)===job);
}
{
    const h=streamHarness(), job=h.start(), a=await h.attach(job);
    check('finished foreground bytes',await a.response.text()==='Rain.');
    a.ac.abort(release());
    check('reader cleanup keeps task until storage proof',!h.drops.length && job.attached && !job.nativeSaveConfirmed);
    check('release is not cancellation',h.logs.some(l=>l.event==='transport:consumer-abort' && l.detail.interpretedAsStop===false && l.detail.completedRelease));
}
{
    const h=streamHarness(), job=h.start({replaySig:{}}), a=await h.attach(job);
    await a.response.text(); a.ac.abort(release());
    check('complete replay enters read-only review',job.replayReleasedAt && !job.replayStoppedAt && !job.mismatch && !h.drops.length);
    check('no stopped or success label before readback', h.taskDisplayOutcome(job,null).code==='replay_readback_pending');
    check('no second handoff during readback',!h.shouldShowPendingHandoff(job,null));
}
for (const reason of [undefined, new DOMException('done','AbortError'), {name:'AbortError',twintailRelease:'true'}, {twintailRelease:true}]) {
    const h=streamHarness(), job=h.start({replaySig:{}}), a=await h.attach(job);
    a.ac.abort(reason);
    check('explicit or unrecognized abort keeps stopped replay',job.replayStoppedAt && !job.replayReleasedAt && job.mismatch);
}
for (const extra of [{status:'running',finishedAt:null},{status:'running',finishedAt:null,bytes:0,chunks:[]}]) {
    const h=streamHarness(), job=h.start(extra), a=await h.attach(job);
    a.ac.abort(release());
    check('early abort cannot claim terminal cleanup', job.status==='stopped' && job.ac.signal.aborted && !job.replayReleasedAt);
}
{
    const h=streamHarness(), job=h.start({status:'running',finishedAt:null}), a=await h.attach(job);
    job.detaching=true; a.ac.abort();
    check('transfer preserves underlying request',job.status==='running' && !job.ac.signal.aborted);
}
{
    const h=streamHarness(), job=h.start({replaySig:{}}), old=await h.attach(job), active=await h.attach(job);
    old.ac.abort();
    check('stale cancelled reader cannot stop current replay',job.attached && !job.mismatch && !job.replayStoppedAt);
    active.ac.abort();
    check('active consumer can still stop replay',job.mismatch && job.replayStoppedAt);
}
for(const extra of [{truncated:true},{failure:Error('read failed')},{head:{status:503}},{finishedAt:null},{bytes:0},{pendingDetach:true}]) {
    const h=streamHarness(), job=h.start({replaySig:{},...extra}), a=await h.attach(job);
    a.ac.abort(release());
    check('unfinished or failed response never counts as complete release',!job.replayReleasedAt && !h.logs.some(l=>l.detail.completedRelease));
}
console.log('PASS '+checks+' checks');
