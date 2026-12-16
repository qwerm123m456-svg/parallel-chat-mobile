// Exercise the real panel and local-storage upgrade path with synthetic tasks.
// Allow only mock chat reads. No API, plugin, or real user data is needed.
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const {chromium}=createRequire(import.meta.url)('playwright');
const source=readFileSync(new URL('../runtime-low-memory.js',import.meta.url),'utf8');
const browser=await chromium.launch({headless:true,channel:process.argv[2]||undefined});
try {
    for (const mode of ['legacy','restart','changed','filter','missing','wrong-time','stale']) {
        const page=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:360,height:750}});
        const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        await page.route('**/*',r=>{
            if (r.request().url()==='https://test.invalid/') return r.fulfill({contentType:'text/html',body:'<div id="chat"></div><textarea id="send_textarea"></textarea>'});
            errors.push('unexpected external request');return r.abort();
        });
        await page.goto('https://test.invalid/');
        await page.addStyleTag({content:readFileSync(new URL('../low-memory.css',import.meta.url),'utf8')});
        const result=await page.evaluate(async ({mode,source})=>{
            const {start}=await import(URL.createObjectURL(new Blob([source],{type:'text/javascript'})));
            const check=(ok,label)=>{if(!ok)throw Error(mode+' '+label);};
            const sleep=ms=>new Promise(r=>setTimeout(r,ms));
            const until=async(fn,label)=>{for(let i=0;i<80;i++){if(fn())return;await sleep(25);}check(false,label);};
            const buttons=()=>[...document.querySelectorAll('#pt-panel button')];
            const find=prefix=>buttons().find(b=>b.getAttribute('aria-label')?.startsWith(prefix));
            const text='Water evaporates. It condenses into clouds.',key='cloud.png\nWeather',store='parallel-tavern.jobs.v1';
            const from=Date.now()-140000, end=from+55000, render=end+68000;
            const fields={gen_started:new Date(render).toISOString(),send_date:new Date(render+200).toISOString(),gen_finished:new Date(render+490).toISOString()};
            const history=Array.from({length:6},(_,i)=>'Old forecast '+i);
            const msg={is_user:false,mes:text,swipe_id:history.length,swipes:[...history,text],extra:{},...fields,
                swipe_info:[...history.map(()=>({extra:{}})),{extra:{},...fields}]};
            const chat=[{is_user:true,mes:'Weather?'},msg],before=JSON.stringify(chat);
            const file=structuredClone([{},...chat]);
            const frame=JSON.stringify({choices:[{delta:{content:text},finish_reason:mode==='filter'?'content_filter':'stop'}]});
            const job={id:'example',avatar:'cloud.png',key,chatId:'Weather',name:'Cloud',type:'swipe',sig:{hostStream:true,stream:true},
                head:{status:200,type:'text/event-stream'},status:'done',startedAt:from,finishedAt:end,baseLength:chat.length,swipeIndex:history.length,
                readbackPending:true,nativeReadbackOnly:true,created:true,body:'data: '+frame+'\n\ndata: [DONE]\n\n'};
            if(mode==='restart'||mode==='wrong-time')job.nativeStamp={task:job.id,index:1,swipe:history.length,genStarted:fields.gen_started,
                genFinished:fields.gen_finished,sendDate:mode==='wrong-time'?fields.gen_finished:fields.send_date};
            if(mode==='missing')file.pop();
            const unrelated={...job,id:'other',key:'rain.png\nOther',avatar:'rain.png',name:'Rain',chatId:'Other'};
            localStorage.setItem(store,JSON.stringify([job,unrelated]));
            let reads=0,writes=0;
            const listeners={};
            const ctx={characterId:0,characters:[{name:'Cloud',avatar:job.avatar,chat:job.chatId}],chatId:'Weather',chat,getRequestHeaders:()=>({}),
                eventTypes:{CHAT_CHANGED:'change'},eventSource:{on:(n,f)=>(listeners[n]??=[]).push(f),removeListener:()=>{}},
                generate:()=>writes++,saveChat:()=>writes++};
            window.SillyTavern={getContext:()=>ctx};
            window.fetch=async(url,init)=>{
                if(url!=='/api/chats/get'){writes++;throw Error('write attempted');}
                const body=JSON.parse(init.body);check(body.avatar_url===job.avatar&&body.file_name===job.chatId,'wrong chat read');reads++;
                if(mode==='stale'&&reads===2)ctx.chat=structuredClone(ctx.chat);
                return Response.json(file);
            };
            const rt=start({settings:{parallelEnabled:true,completionAlert:false},save:()=>{},nativeBusy:()=>false,nativeSaving:()=>false});
            const owner=()=>rt.diagnosticReport().sessions.find(s=>s.job?.task===job.id)?.job;
            rt.show();document.querySelector('.pt-active [aria-label="会话操作"]').click();
            check(owner()?.readbackPending&&!reads,'unexpected automatic read or drop');
            check(!find('丢弃回复')&&!find('直接写入')&&!find('保留未写入'),'unsafe pending control');
            const action=find('重新核对已有回复');check(action,'retry missing');action.click();action.click();
            await sleep(300);
            if (['legacy','changed','stale'].includes(mode)) {
                await until(()=>find('确认第 7 个分支'),'legacy confirmation missing');
                check(reads===1&&owner()?.readbackStage==='confirm_branch','missing first read or early release');
                if(mode==='changed')file.at(-1).swipes[0]='Edited forecast';
                const confirm=find('确认第 7 个分支');confirm.click();confirm.click();await sleep(300);
                check(reads===2,'duplicate read');
            }
            const ok=mode==='legacy'||mode==='restart';
            check(!writes&&JSON.stringify(ctx.chat)===before,'modified user data');
            check(ok?!owner():!!owner()?.readbackPending,'incorrect task status');
            const saved=JSON.parse(localStorage.getItem(store));
            check(saved.length===(ok?1:2)&&saved.some(j=>j.id===unrelated.id),'wrong local storage task removed');
            check(!JSON.stringify(rt.diagnosticReport()).includes(text),'reply leaked in diagnostics');
            check(reads===({legacy:2,restart:1,changed:2,filter:0,missing:1,'wrong-time':0,stale:2})[mode],'wrong read count');
            rt.dispose();return {reads,writes,released:ok};
        },{mode,source});
        assert.deepEqual(errors,[]);console.log('PASS',mode,result);await page.close();
    }
} finally {await browser.close();}
