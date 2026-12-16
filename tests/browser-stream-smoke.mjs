// Optional offline integration smoke test. Run with Playwright available to Node:
// node tests/browser-stream-smoke.mjs           (bundled Chromium)
// node tests/browser-stream-smoke.mjs chrome    (installed Chrome)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const source = readFileSync(new URL('../runtime-low-memory.js',import.meta.url),'utf8');
const browser = await chromium.launch({channel:process.argv[2] || undefined, headless:true});
const errors = [];
try {
    for (const mode of ['switch', 'save-error', 'manual-change', 'supersede', 'plain-three', 'readback-changed', 'plain-replay', 'tool-terminal', 'profile-change', 'reader-change']) {
        const page = await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:390,height:800}});
        page.on('pageerror', e=>errors.push(e.message));
        await page.route('https://test.invalid/', route=>route.fulfill({
            contentType:'text/html', body:'<html><body><div id="chat"></div><textarea id="send_textarea"></textarea></body></html>',
        }));
        await page.goto('https://test.invalid/');
        const result = await page.evaluate(async ({source,mode})=>{
            const sleep = ms=>new Promise(resolve=>setTimeout(resolve,ms));
            const {start} = await import(URL.createObjectURL(new Blob([source],{type:'text/javascript'})));
            const toolOnly=mode==='tool-terminal', guarded=mode==='reader-change'||mode==='profile-change';
            const replay=mode==='plain-replay'||guarded;
            const names = ['GENERATION_STARTED','GENERATE_AFTER_DATA','GENERATION_ENDED','GENERATION_STOPPED','CHAT_CHANGED','CHARACTER_MESSAGE_RENDERED'];
            const listeners = new Map(), requests=[], selections=[];
            const emit = (event,...args)=>[...listeners.get(event)||[]].forEach(fn=>fn(...args));
            let busy=false, active, save, stops=0, reads=0, writes=0, saved;
            const chars = ['A','B','C'].map(name=>({name,avatar:name+'.png',chat:name}));
            const userChat = ()=>[{is_user:true,mes:'Explain rain.'}];
            const ctx = {
                chat:userChat(), chatId:'A', characterId:0, characters:chars, getRequestHeaders:()=>({}),
                eventTypes:Object.fromEntries(names.map(name=>[name,name])),
                eventSource:{
                    on:(name,fn)=>listeners.set(name,[...listeners.get(name)||[],fn]),
                    removeListener:(name,fn)=>listeners.set(name,listeners.get(name).filter(item=>item!==fn)),
                },
                stopGeneration(){
                    stops++; active.abort(); busy=false;
                    emit('GENERATION_STOPPED'); emit('GENERATION_ENDED');
                },
                selectCharacterById(id){
                    ctx.characterId=id; ctx.chatId=chars[id].chat; selections.push(id);
                    ctx.chat=userChat(); emit('CHAT_CHANGED');
                },
            };
            window.SillyTavern={getContext:()=>ctx};
            // Entirely synthetic host. There is no upstream transport or model.
            window.fetch=async (path,options)=>{
                if(path==='/api/chats/save'){
                    writes++;
                    saved=JSON.parse(JSON.stringify([{},...ctx.chat]));
                    return new Promise(resolve=>{save=ok=>resolve(new Response('{}',{status:ok?200:500}));});
                }
                if(path==='/api/chats/get'){
                    reads++;
                    if(mode==='readback-changed' && reads===1){
                        const mismatch=structuredClone(saved);
                        mismatch.at(-1).mes='Changed';
                        return Response.json(mismatch);
                    }
                    return Response.json(saved);
                }
                if(path!=='/api/backends/chat-completions/generate') throw Error('unexpected path');
                const entry={signal:options.signal};
                requests.push(entry);
                return new Promise(resolve=>{
                    const frame=toolOnly
                        ? {delta:{reasoning_content:'thinking',tool_calls:[{function:{name:'weather',arguments:'{}'}}]},finish_reason:'tool_calls'}
                        : {delta:{content:'Rain.'},finish_reason:'stop'};
                    entry.finish=()=>resolve(new Response('data: '+JSON.stringify({choices:[frame]})+'\n\ndata: [DONE]\n\n',
                        {headers:{'content-type':'text/event-stream'}}));
                });
            };
            let preset='test-profile';
            const runtime=start({
                settings:{parallelEnabled:true,completionAlert:false,safeNativeCommit:!guarded},
                save:()=>{},nativeBusy:()=>busy,nativeSaving:()=>false,
                installProfiles:()=>({activate:async()=>{},prepareSend:()=>({api:'test',preset,model:'fixture'})}),
            });
            const base=window.fetch;
            const outer=(...args)=>base(...args);
            window.fetch=outer;
            const send = withOutput=>{
                active=new AbortController(); busy=true; emit('GENERATION_STARTED','normal'); emit('GENERATE_AFTER_DATA',{});
                const body={stream:true, messages:[{role:'user',content:'Explain rain.'}]};
                if(withOutput)body.tools=[{type:'function',function:{name:'submit_story_output',
                    parameters:{properties:{response:{type:'string'}},required:['response']}}}];
                return window.fetch('/api/backends/chat-completions/generate',
                    {method:'POST',body:JSON.stringify(body),signal:active.signal}).then(r=>r.text()).catch(err=>err.name);
            };
            const select=id=>runtime.openSession({avatar:chars[id].avatar,chatId:chars[id].chat});
            const ordinary=mode==='plain-three'||mode==='readback-changed';
            const first=send(!ordinary && !replay && !toolOnly);
            await select(1);
            if(replay || toolOnly){
                requests[0].finish();
                await sleep(50);
                let replays=0, received=false;
                ctx.generate=async ()=>{
                    replays++;
                    const text=await send(false);
                    received=text.includes('Rain.');
                    active.abort(Object.assign(new DOMException('done','AbortError'),{twintailRelease:true}));
                    const time=new Date();
                    ctx.chat.push({is_user:false,mes:'Rain.',gen_started:time,gen_finished:time,send_date:time,extra:{}});
                    emit('CHARACTER_MESSAGE_RENDERED',1);
                    const saving=window.fetch('/api/chats/save',{method:'POST',body:'{}'});
                    await sleep(10); save(true); await saving;
                    busy=false;emit('GENERATION_ENDED');
                };
                if(mode==='profile-change')preset='different';
                if(mode==='reader-change')window.fetch=(...args)=>base(...args);
                await select(0); await sleep(200);
                const paused=runtime.diagnosticReport().sessions.find(s=>s.here)?.job?.displayCode;
                const beforeResume=[replays,reads,writes,requests.length];
                if(guarded){
                    preset='test-profile'; window.fetch=outer;
                    await select(0);
                }
                await sleep(750);
                const report=runtime.diagnosticReport(), here=report.sessions.find(s=>s.here);
                const summary={paused,beforeResume,replays,received,reads,writes,stops,selections,count:requests.length,
                    errors:report.errors.map(e=>e.where),state:here.job?.displayCode ?? null,
                    verified:report.log.some(s=>s.includes('replay:existing-save-verified'))};
                runtime.dispose();
                return summary;
            }
            if(ordinary) send(false);
            await select(2);
            const before=[...selections], last=ordinary?send(false):first;
            const countAtIssue=requests.length;
            for(const req of requests)req.finish();
            const text=await last;
            if(ordinary){
                active.abort(Object.assign(new DOMException('done','AbortError'),{twintailRelease:true}));
                const time=new Date();
                ctx.chat.push({is_user:false,mes:'Rain.',gen_started:time,gen_finished:time,send_date:time,extra:{}});
                emit('CHARACTER_MESSAGE_RENDERED',1);
            }
            const saving=window.fetch('/api/chats/save',{method:'POST',body:'{}'});
            await sleep(10);
            busy=false; emit('GENERATION_ENDED'); emit('GENERATION_ENDED');
            if(mode==='manual-change')ctx.selectCharacterById(1);
            if(mode==='supersede'){busy=true;emit('GENERATION_STARTED','normal');}
            await sleep(90);
            const during=[...selections];
            save(mode!=='save-error'); await saving;
            await sleep(500);
            const report=runtime.diagnosticReport(), jobs=report.sessions.map(s=>s.job);
            if(mode==='readback-changed'){
                const button=document.createElement('button');
                button.id='send_but'; document.body.append(button); button.click();
                await sleep(100);
            }
            const summary={before,during,selections,stops,reads,writes,countAtIssue,count:requests.length,
                aborted:requests.filter(r=>r.signal.aborted).length,
                received:text.includes('Rain.'), errors:report.errors.map(e=>e.where),
                cleared:!runtime.diagnosticReport().sessions.find(s=>s.here)?.job,
                jobs:jobs.map(j=>j?.displayCode ?? null)};
            runtime.dispose();
            return summary;
        },{source,mode});
        console.log(mode,JSON.stringify(result));
        assert.deepEqual(result.errors,[]);
        if(['plain-replay','tool-terminal','profile-change','reader-change'].includes(mode)){
            const plain=mode!=='tool-terminal';
            if(mode==='profile-change'||mode==='reader-change'){
                assert.equal(result.paused,'context_pending');
                assert.deepEqual(result.beforeResume,[0,0,0,1]);
            }
            assert.deepEqual(result.selections,[1,0]);
            assert.equal(result.count,1);
            assert.equal(result.replays,plain?1:0);
            assert.equal(result.reads,plain?1:0);
            assert.equal(result.writes,plain?1:0);
            assert.equal(result.received,plain);
            assert.equal(result.verified,plain);
            assert.equal(result.state,plain?null:'tool_call_no_text');
            await page.close();
            continue;
        }
        assert.equal(result.received,true);
        assert.equal(result.aborted,0);
        assert.equal(result.count,result.countAtIssue);
        assert.equal(result.writes,1);
        assert.equal(result.cleared,true);
        if(mode==='plain-three'||mode==='readback-changed'){
            assert.equal(result.count,3);
            assert.equal(result.stops,2);
            assert.equal(result.reads,mode==='plain-three'?1:2);
            assert.deepEqual(result.selections,[1,2]);
            assert.deepEqual(result.jobs,['response_ready','response_ready',mode==='plain-three'?null:'readback_pending']);
        } else {
            assert.equal(result.count,1);
            assert.equal(result.stops,0);
            assert.deepEqual(result.before,[]);
            assert.deepEqual(result.during,mode==='manual-change'?[1]:[]);
            assert.deepEqual(result.selections,mode==='switch'?[2]:mode==='manual-change'?[1]:[]);
            assert.ok(result.jobs.every(x=>x===null));
        }
        await page.close();
    }
    assert.deepEqual(errors,[]);
    console.log('PASS offline browser, simulated host only');
} finally { await browser.close(); }
