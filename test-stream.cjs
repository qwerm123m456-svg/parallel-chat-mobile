'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const src=fs.readFileSync(path.join(__dirname,'runtime-low-memory.js'),'utf8');
const serveSource=src.slice(src.indexOf('    function releaseFront('),src.indexOf('    // 标成“未自动写入”'));
const jobs=new Map(), logs=[], dropped=[], kept=[];
const sandbox={host:{DOMException,ReadableStream,Response},jobs,log:(...a)=>logs.push(a),sid:k=>k,later:f=>f(),drop:j=>{dropped.push(j.id);jobs.delete(j.id)},keepStoppedReplay:j=>kept.push(j.id)};
vm.createContext(sandbox);vm.runInContext(serveSource+'\nthis.serve=serve; this.releaseFront=releaseFront;',sandbox);
const {serve,releaseFront}=sandbox;
let id=0;const makeJob=({head=true,bytes=0}={})=>{const job={id:String(++id),key:'test',head:head?{}:null,attached:true,detaching:false,status:'running',bytes,ac:new AbortController(),chunks:[]};jobs.set(job.id,job);return job;};
const response=j=>new Response(new ReadableStream({start(c){for(const v of j.chunks)c.enqueue(v);j.front=c;}}));
const push=(j,v)=>{const data=new TextEncoder().encode(v);j.chunks.push(data);j.bytes+=data.length;j.front?.enqueue(data);};
const next=async r=>new TextDecoder().decode((await r.read()).value);
(async()=>{
 // 2: normal streaming and explicit detach without a signal event
 const j=makeJob(), a=new AbortController();const r1=(await serve(j,a.signal,()=>response(j))).body.getReader();push(j,'思考');assert.equal(await next(r1),'思考');j.detaching=true;releaseFront(j,'detach-explicit');await assert.rejects(r1.read(),{name:'AbortError'});assert(!j.ac.signal.aborted);assert.equal(j.status,'running');console.log('PASS 2: detach without signal leaves upstream running');
 // 3: receive while detached and replay all existing chunks
 push(j,'正文A');j.detaching=false;const b=new AbortController();const r2=(await serve(j,b.signal,()=>response(j))).body.getReader();assert.equal(await next(r2),'思考');assert.equal(await next(r2),'正文A');push(j,'正文B');assert.equal(await next(r2),'正文B');console.log('PASS 3: buffered chunks + subsequent live data after reattach');
 // 4: old signal cannot abort new front or upstream
 a.abort();assert(!j.ac.signal.aborted);push(j,'正文C');assert.equal(await next(r2),'正文C');console.log('PASS 4: stale signal cannot abort new attachment');
 // 5: real current-user stop still works
 b.abort();await assert.rejects(r2.read(),{name:'AbortError'});assert(j.ac.signal.aborted);assert.equal(j.status,'stopped');assert(j.keepPartial);console.log('PASS 5: real user stop cancels upstream and preserves partial flag');
 // 6: detach before headers rejects old promise without aborting upstream
 const k=makeJob({head:false}), c=new AbortController();const pending=serve(k,c.signal,()=>response(k));const oldHead=k.onHead,oldFail=k.onFail;const check=assert.rejects(pending,{name:'AbortError'});k.detaching=true;c.abort();await check;assert(!k.ac.signal.aborted);console.log('PASS 6: detach before headers');
 // 7: late old callbacks cannot complete new promise
 k.detaching=false;const d=new AbortController();let completed=false;const fresh=serve(k,d.signal,()=>response(k)).then(r=>{completed=true;return r});oldHead();oldFail(Error('stale'));await Promise.resolve();assert(!completed);k.head={};k.onHead();const freshReader=(await fresh).body.getReader();push(k,'新');assert.equal(await next(freshReader),'新');releaseFront(k,'test-cleanup');console.log('PASS 7: stale callbacks cannot settle new attachment');
 // 8: pending detach not a real user stop
 const m=makeJob();const e=new AbortController();const mr=(await serve(m,e.signal,()=>response(m))).body.getReader();m.pendingDetach=true;e.abort();await assert.rejects(mr.read(),{name:'AbortError'});assert(!m.ac.signal.aborted);console.log('PASS 8: pending detach is isolated');
 // 9: replay stop retains completed response
 const n=makeJob({bytes:20});n.status='done';n.replaySig={stream:true};const f=new AbortController();const nr=(await serve(n,f.signal,()=>response(n))).body.getReader();f.abort();await assert.rejects(nr.read(),{name:'AbortError'});assert(kept.includes(n.id));assert(!n.ac.signal.aborted);console.log('PASS 9: stopping replay keeps completed response');
 // 10: no bytes, real user stop removes empty job
 const o=makeJob();const g=new AbortController();await serve(o,g.signal,()=>response(o));g.abort();assert(o.ac.signal.aborted);assert(dropped.includes(o.id));console.log('PASS 10: stop before first byte drops empty job');
})().catch(e=>{console.error(e);process.exitCode=1});
