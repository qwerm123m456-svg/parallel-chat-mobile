// Request ownership gate. Exercise the runtime functions without a live host.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const source=readFileSync(new URL('../runtime-low-memory.js',import.meta.url),'utf8');
const start=source.indexOf('function matchesGeneration(');
const end=source.indexOf('let fetchHooked =',start);
assert.ok(start>0 && end>start);
let count=0;
function check(label,value){assert.ok(value,label);count++;}
const path='/api/backends/chat-completions/generate';
const factory=new Function('host','processor','intercept','timers','signal','gen','current',
    'const GEN_URL='+source.match(/const GEN_URL = (.*);/)[1]+';\n'+
    'const nativeStream=()=>processor,parallelFetch=()=>{},disposed=false;'+
    'const later=fn=>{timers.add(fn);return fn},cancelLater=fn=>timers.delete(fn);'+
    'const log=()=>{},releaseReplay=()=>{},persist=()=>{},queueRender=()=>{};'+
    'let armed={generation:gen,until:Date.now()+8000};\n'+source.slice(start,end)+
    'return {arm:armed,apply:()=>bindHostReader(armed),clear:clearArm};');
function fixture(){
    const processor={abortController:new AbortController()}, signal=processor.abortController.signal;
    const init={method:'POST',body:'{}',signal},timers=new Set(),state={calls:0,tracked:0};
    const reader=(url,opts)=>{state.calls++;return {url,opts};};
    const host={location:new URL('https://test.invalid/'),fetch:reader,__twintailPlugin__:{}};
    const gen={info:{key:'one'}},current=()=>({key:'one'});
    const harness=factory(host,processor,(arm,url,opts)=>{
        state.tracked++;
        check('identity of live processor',arm.processor===processor);
        check('reader restored before delivery',host.fetch===reader && arm.reader===reader);
        return arm.reader(url,opts);
    },timers,signal,gen,current);
    return {...harness,host,reader,timers,state,init,processor,gen};
}
{
    const f=fixture();f.apply();
    check('scoped while armed',f.host.fetch!==f.reader&&f.timers.size===1);
    const result=f.host.fetch(path,f.init);
    check('identity of request input',result.opts===f.init&&result.url===path);
    check('exactly one request',f.state.calls===1&&f.state.tracked===1&&!f.timers.size);
    f.host.fetch(path,f.init);
    check('not bound twice',f.state.calls===2&&f.state.tracked===1);
}
for(const which of ['foreign','other route','cross origin','wrong method','stale key','aborted','expired']){
    const f=fixture(); f.apply();
    const options={...f.init}; let url=path;
    if(which==='foreign')options.signal=new AbortController().signal;
    if(which==='other route')url='/api/chats/get';
    if(which==='cross origin')url='https://other.invalid'+path;
    if(which==='wrong method')options.method='GET';
    if(which==='stale key')f.gen.info.key='two';
    if(which==='aborted')f.processor.abortController.abort();
    if(which==='expired')f.arm.until=0;
    f.host.fetch(url,options);
    check(which+' not assigned',!f.state.tracked&&f.state.calls===1);
    f.clear();check(which+' cleanup',f.host.fetch===f.reader&&!f.timers.size);
}
{
    const f=fixture();f.apply();
    const next=()=>{};f.host.fetch=next;
    f.clear();check('preserve later extension',f.host.fetch===next);
}
{
    const f=fixture();f.apply();[...f.timers][0]();
    check('timeout releases generation slot',f.host.fetch===f.reader&&!f.timers.size);
}
{
    const f=fixture();let writes=0;
    Object.defineProperty(f.host,'fetch',{get:()=>f.reader,set:()=>{writes++;}});
    f.apply();check('do not replace another accessor',!writes&&!f.timers.size);
}
{
    const f=fixture();f.arm.replay={};f.apply();
    assert.throws(()=>f.host.fetch(path,{...f.init,signal:new AbortController().signal}),/身份不符/);
    check('mismatched replay never sends',!f.state.calls&&f.arm.replay.mismatch&&f.host.fetch===f.reader);
}
console.log('PASS '+count+' checks');
