// Real ReadableStreams in a single offline browser document, simulated ST events.
// NODE_PATH must contain Playwright. No model, Android device or third-party code.
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
const {chromium}=createRequire(import.meta.url)('playwright');
const src=readFileSync(new URL('../runtime-low-memory.js',import.meta.url),'utf8');
const lore=readFileSync(new URL('../chat-lore.js',import.meta.url),'utf8');
const cards=readFileSync(new URL('../card-folding.js',import.meta.url),'utf8');
const browser=await chromium.launch({headless:true,channel:process.argv[2]||undefined});
try {
    for(const mode of ['before-headers','mid-stream','late-reader','changed-preset','tool-only','stop-card','replaced-instance','swipe','interrupted','late-swipe','reset','no-reason','tail-filter']){
        const page=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:390,height:800}});
        const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        await page.route('https://test.invalid/',r=>r.fulfill({contentType:'text/html',body:'<div id="chat"></div><textarea id="send_textarea"></textarea>'}));
        await page.goto('https://test.invalid/');
        const result=await page.evaluate(async ({src,lore,cards,mode})=>{
            const {start}=await import(URL.createObjectURL(new Blob([src],{type:'text/javascript'})));
            const {installChatLore}=await import(URL.createObjectURL(new Blob([lore],{type:'text/javascript'})));
            const {installCardFolding}=await import(URL.createObjectURL(new Blob([cards],{type:'text/javascript'})));
            const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
            const check=(ok,label)=>{if(!ok)throw Error(label+' ['+mode+']');};
            async function until(test,label){
                for(let i=0;i<150;i++){if(test())return;await wait(20);}
                check(false,label);
            }
            const doc=document, companion={}, encoder=new TextEncoder(), endpoint='/api/backends/chat-completions/generate';
            const chars=['A','B','C'].map(name=>({name,avatar:name+'.png',chat:name}));
            const chats=chars.map(()=>[{mes:'Describe clouds.',is_user:true}]);
            const swipe=mode==='swipe'||mode==='late-swipe';
            if(swipe)for(const chat of chats)chat.push({mes:'Old',is_user:false,extra:{},swipe_id:0,
                swipes:['Old'],swipe_info:[{extra:{test:true}}]});
            const events={}, listeners={}, calls=[], views=[], writes=[], saved=[], turns=[];
            events.WORLDINFO_ENTRIES_LOADED='scan';
            for(const name of ['GENERATION_STARTED','GENERATE_AFTER_DATA','GENERATION_STOPPED','GENERATION_ENDED','CHARACTER_MESSAGE_RENDERED','CHAT_CHANGED','CHAT_COMPLETION_SETTINGS_READY'])events[name]=name;
            const emit=(name,...args)=>[...listeners[name]||[]].forEach(handler=>handler(...args));
            let busy=false,stops=0,processor=null,adapterCalls=0,unrelated=0,aborts=0;
            const presets=['a','new','c'];
            const c={mainApi:'openai',characters:chars,characterId:0,chatId:'A',chat:chats[0],getRequestHeaders:()=>({}),eventTypes:events,
                eventSource:{on(n,h){(listeners[n]??=[]).push(h);},removeListener(n,h){listeners[n]=listeners[n].filter(x=>x!==h);}},
                get streamingProcessor(){return processor;},
                stopGeneration(){stops++;emit('GENERATION_STOPPED');},
                async saveChat(){await window.fetch('/api/chats/save',{method:'POST',body:'{}'});},
                deleteLastMessage(){c.chat.pop();},
                selectCharacterById(i){
                    c.characterId=i;c.chat=chats[i];c.chatId=chars[i].chat;views.push(i);emit('CHAT_CHANGED');
                },
                generate:()=>startTurn(),
                swipe:{right:()=>startTurn()},
            };
            window.SillyTavern={getContext:()=>c};
            window.fetch=async(path,init)=>{
                const id=c.characterId;
                if(path==='/api/chats/save'){saved[id]=structuredClone(c.chat);writes.push(id);return Response.json({});}
                if(path==='/api/chats/get')return Response.json([{},...saved[id]]);
                if(path==='/version'){unrelated++;return Response.json({});}
                if(path!==endpoint)throw Error('unexpected fetch');
                check(init.body===turns.at(-1).body,'original request changed');
                const stream={id,signal:init.signal};
                calls.push(stream);
                init.signal.addEventListener('abort',()=>aborts++);
                return new Promise(resolve=>{
                    stream.headers=()=>{
                        const body=new ReadableStream({start(remote){stream.remote=remote;}});
                        resolve(new Response(body,{headers:{'content-type':'text/event-stream'}}));
                    };
                    stream.chunk=t=>stream.remote.enqueue(encoder.encode(t));
                    stream.finish=()=>{stream.chunk('end');stream.remote.close();};
                });
            };
            const books=['cloud','river','lake'];
            const worldInfo={selected_world_info:['shared'],world_names:['shared',...books],
                loadWorldInfo:async()=>({entries:{1:{uid:1,key:['weather']}}})};
            const chatLoreSelections=Object.fromEntries(chars.map((ch,id)=>[ch.avatar+'\n'+ch.chat,{extra:[books[id]],muted:id===1?['shared']:[]}]));
            const runtime=start({settings:{parallelEnabled:true,completionAlert:false,chatLoreSelections},nativeBusy:()=>busy,nativeSaving:()=>false,save:()=>{},
                worldInfo,installChatLore,installCardFolding,
                installProfiles:()=>({activate:async()=>{},prepareSend:()=>({api:'demo',source:'local',model:'fixture',preset:presets[c.characterId]})})});
            const inner=window.fetch;
            // Stand-in for a public response reader. It transforms ordinary data
            // incrementally. Tool results remain tool results. No tool is invoked.
            async function reader(path,init){
                if(path!==endpoint)return inner(path,init);
                const id=c.characterId, preset=presets[id]; adapterCalls++;
                const r=await inner(path,init);
                const transform=new TransformStream({transform(bytes,ctrl){
                    const chunk=new TextDecoder().decode(bytes);
                    const finish=chunk==='end', tools=mode==='tool-only'&&id===0;
                    if(id===0 && mode==='no-reason' && finish){
                        ctrl.enqueue(encoder.encode('data: [DONE]\n\n'));
                        return;
                    }
                    if((mode==='interrupted'||mode==='reset') && id===0){
                        const error=mode==='reset'?'Connection reset by peer (os error 104)':'响应读取中断：连接断开';
                        const frame=finish
                            ? {id:'normalized',choices:[{delta:{content:'[API 错误]\n'+error},finish_reason:'stop'}]}
                            : {id:'normalized',choices:[{delta:{reasoning_content:'Clouds over water.'},finish_reason:null}]};
                        const data='data: '+JSON.stringify(frame)+'\n\n';
                        ctrl.enqueue(encoder.encode(finish?data+'data: [DONE]\n\n':data.repeat(40)+': keepalive\n\n'.repeat(20)));
                        return;
                    }
                    const delta=tools?{tool_calls:[{function:{name:'weather',arguments:'{}'}}]}:finish?{}:{content:preset+chunk};
                    if(mode==='tail-filter'&&id===0&&finish)delta.content='[API 错误]\nOpenAI Responses response incomplete: content_filter';
                    const f={choices:[{delta,finish_reason:finish?(tools?'tool_calls':'stop'):null}]};
                    ctrl.enqueue(encoder.encode('data: '+JSON.stringify(f)+'\n\n'+(finish?'data: [DONE]\n\n':'')));
                }});
                return new Response(r.body.pipeThrough(transform),{headers:r.headers});
            }
            window.__twintailPlugin__=companion;window.fetch=reader;
            async function startTurn(){
                const id=c.characterId, time=new Date(), turn={id};
                turns.push(turn);busy=true;
                if(swipe)c.chat[1].swipe_id=1;
                emit('GENERATION_STARTED',swipe?'swipe':'normal');
                const scan={globalLore:[{world:'shared'}],chatLore:[],personaLore:[],characterLore:[]};
                for(const hook of listeners.scan)await hook(scan);
                check(scan.chatLore.length===1&&scan.chatLore[0].world===books[id],'wrong book during generation or replay');
                check(scan.globalLore.length===(id===1?0:1)&&worldInfo.selected_world_info.join()==='shared','shared selection leaked');
                emit('GENERATE_AFTER_DATA',{});
                const live=processor={abortController:new AbortController(),isStopped:false};
                const signal=live.abortController.signal;
                turn.body=JSON.stringify({stream:true,model:'fixture',messages:[{role:'user',content:'Describe clouds.'}]});
                emit('CHAT_COMPLETION_SETTINGS_READY',JSON.parse(turn.body));
                try{
                    if(mode==='late-reader')await window.fetch('/version');
                    const response=await window.fetch(endpoint,{method:'POST',body:turn.body,signal});
                    const incoming=response.body.getReader();
                    let text='';
                    for(;;){
                        const packet=await incoming.read();
                        if(packet.done)break;
                        for(const line of new TextDecoder().decode(packet.value).split('\n')){
                            if(line.startsWith('data: {'))text+=JSON.parse(line.slice(6)).choices[0].delta.content||'';
                        }
                        turn.partial=text;
                    }
                    check(c.characterId===id,'wrong render target');
                    const end=new Date();
                    const reply={is_user:false,mes:text,gen_started:time,gen_finished:end,send_date:end,extra:{}};
                    if(swipe){
                        const old=c.chat[1];
                        check(old.swipes.length===1 && old.swipes[0]==='Old' && old.swipe_info[0].extra.test,'old branch lost');
                        Object.assign(old,reply);old.swipes.push(text);old.swipe_info.push({extra:{}});old.swipe_id=1;
                    }else c.chat.push(reply);
                    emit('CHARACTER_MESSAGE_RENDERED',1);
                    await c.saveChat();turn.complete=true;
                }catch(e){
                    if(e.name!=='AbortError')throw e;
                    live.isStopped=true; live.abortController.abort();turn.released=true;
                }finally{
                    if(processor===live){busy=false;processor=null;emit('GENERATION_ENDED');}
                }
            }
            async function select(id){
                await runtime.openSession({avatar:chars[id].avatar,chatId:chars[id].chat});
                check(c.characterId===id,'switch did not take effect');
                check(doc===document&&companion===window.__twintailPlugin__&&window.fetch===reader,'reader replaced');
            }
            const details=()=>runtime.diagnosticReport().sessions;
            const run=i=>{void startTurn();return until(()=>calls.length===i+1,'request missing');};
            await run(0);
            if(mode==='mid-stream'){
                calls[0].headers();calls[0].chunk('1');
                await until(()=>turns[0].partial==='a1','no first partial');
            }
            await select(1);
            check(turns[0].released&&!calls[0].signal.aborted,'original stopped by switch');
            await run(1);await select(2);await run(2);
            check(details().filter(s=>s.job?.status==='running').length===3,'three live jobs');
            check(calls.length===3&&adapterCalls===3&&!stops&&!aborts,'extra request or global stop');
            if(mode==='stop-card'){
                runtime.show();
                const card=[...document.querySelectorAll('.pt-card')].at(-1);
                card.querySelector('[aria-label="会话操作"]').click();
                [...document.querySelectorAll('.pt-actions button')].find(x=>x.textContent==='停止生成').click();
                await until(()=>aborts===1,'target stop missing');
                check(calls[2].signal.aborted&&!calls[0].signal.aborted&&!calls[1].signal.aborted&&!stops,'stop leaked');
                return {cancelled:1,unaffected:2,stops};
            }
            for(const n of [2,0,1]){
                if(!calls[n].remote)calls[n].headers();
                calls[n].chunk('2');
            }
            // Switch repeatedly while all three streams are still open.
            for(const id of [0,1,2]){
                await select(id);
                await until(()=>busy&&turns.at(-1).id===id,'live replay missing');
            }
            for(const n of [1,0,2])calls[n].finish();
            await until(()=>!busy&&details().every(x=>x.job?.status!=='running'),'streams never ended');
            await wait(400);
            if(mode==='late-swipe'){
                // Advance the isolated test document clock after network EOF.
                const RealDate=Date;
                window.Date=class extends RealDate {
                    static now(){return RealDate.now()+76000;}
                    constructor(...args){super(...(args.length?args:[RealDate.now()+76000]));}
                };
            }
            if(mode==='changed-preset')presets[0]='other';
            if(mode==='replaced-instance'){
                window.__twintailPlugin__={};
                await runtime.openSession({avatar:chars[0].avatar,chatId:'A'});
                await wait(250);
                check(details()[0].job?.displayCode==='context_pending'&&!saved[0]&&calls.length===3,'changed instance reused');
                window.__twintailPlugin__=companion;
            }
            await select(0);
            await wait(250);
            if(mode==='changed-preset'){
                check(details()[0].job?.displayCode==='context_pending'&&!saved[0],'preset drift accepted');
                presets[0]='a';await select(0);
            }
            if(mode==='tool-only')check(!saved[0]&&details()[0].job?.displayCode==='tool_call_no_text','tool classified as text');
            else if(mode==='interrupted')check(!saved[0]&&details()[0].job?.displayCode==='response_interrupted','interruption written as text');
            else if(mode==='reset')check(!saved[0]&&details()[0].job?.displayCode==='connection_reset','reset written as text');
            else if(mode==='no-reason'||mode==='tail-filter'){
                const expected=mode==='no-reason'?'stream_unconfirmed':'request_error';
                check(!saved[0]&&details()[0].job?.displayCode===expected&&details()[0].job?.phase===(mode==='no-reason'?'stream_unconfirmed':'failed'),'unsafe fragment accepted');
                check(turns.at(-1).id===2 && turns.length===6,'unexpected host generation');
                check(chats[0].length===1&&!writes.includes(0),'invalid task edited the chat');
            }
            else await until(()=>!details()[0].job,'A readback missing');
            await select(1);await until(()=>!details()[1].job,'B readback missing');
            await select(2);await until(()=>!details()[2].job,'C readback missing');
            for(let n=0;n<3;n++){
                if(['tool-only','interrupted','reset','no-reason','tail-filter'].includes(mode)&&!n)continue;
                const expected=(mode==='mid-stream'&&n===0?'a1':'')+presets[n]+'2';
                check(saved[n]?.[1].mes===expected&&saved[n].length===2,'mismatched message or duplicate');
                if(swipe){
                    const m=saved[n][1];
                    check(m.swipe_id===1 && m.swipes.length===2 && m.swipes[0]==='Old' && m.swipes[1]===expected
                        && m.swipe_info.length===2 && m.swipe_info[0].extra.test,'invalid stored swipe');
                }else check(writes.filter(i=>i===n).length===1,'duplicate save');
            }
            if(mode==='late-swipe'){
                const log=runtime.diagnosticReport().log;
                check(log.filter(x=>x.includes('reply:native-readback-confirmed')&&x.includes('"replay":true')).length>=2,'late readback proof missing');
                check(writes.length===8,'unexpected second commit');
            }
            check(!stops&&!aborts&&calls.length===3&&adapterCalls===3,'duplicate request or aborted transport');
            check(mode!=='late-reader'||unrelated===turns.length,'unrelated request consumed');
            runtime.dispose();
            return {views:views.length,requests:calls.length,adapterCalls,stops,aborts,finalWrites:writes.length};
        },{src,lore,cards,mode});
        assert.deepEqual(errors,[]);
        console.log('PASS',mode,JSON.stringify(result));
        await page.close();
    }
}finally{await browser.close();}
