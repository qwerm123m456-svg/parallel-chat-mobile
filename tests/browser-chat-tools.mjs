// Run with NODE_PATH pointing at Playwright. No server, Android IPC, live
// presets, external resources or model calls. Uses synthetic local frames.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)('playwright');
const read = name => readFileSync(new URL('../' + name,import.meta.url),'utf8');
const browser = await chromium.launch({channel:process.argv[2] || undefined,headless:true});
const errors = [], requests = [];
try {
    for (const width of [360, 412]) {
        const page = await browser.newPage({viewport:{width,height:780},offline:true,serviceWorkers:'block'});
        page.on('pageerror',e=>errors.push(e.message));
        await page.route('**/*',route=>{
            if (route.request().url()==='https://test.invalid/') return route.fulfill({
                contentType:'text/html',body:'<div id="chat"></div><textarea id="send_textarea"></textarea><button id="WIDrawerIcon"></button><button id="world_create_button"></button>',
            });
            requests.push(route.request().resourceType()); return route.abort();
        });
        await page.goto('https://test.invalid/');
        await page.addStyleTag({content:read('low-memory.css')});
        const result = await page.evaluate(async files=>{
            const load = code=>import(URL.createObjectURL(new Blob([code],{type:'text/javascript'})));
            const [{start},{installChatLore},{installCardFolding}] = await Promise.all(files.map(load));
            let checks=0;
            const check=(v,label)=>{if(!v)throw Error(label);checks++;};
            const wait = ms=>new Promise(resolve=>setTimeout(resolve,ms));
            async function until(f,label) {
                for(let i=0;i<90;i++){if(f())return;await wait(30);}
                throw Error(label);
            }
            const $=s=>document.querySelector(s);
            const listeners = {};
            const eventTypes=Object.fromEntries(['CHAT_CHANGED','WORLDINFO_ENTRIES_LOADED','WORLDINFO_UPDATED','GENERATION_ENDED','APP_READY','CHARACTER_MESSAGE_RENDERED'].map(n=>[n,n]));
            const eventSource={on(n,f){(listeners[n]??=[]).push(f);},removeListener(n,f){listeners[n]=listeners[n].filter(x=>x!==f);}};
            const emit=async n=>{for(const f of listeners[n]||[])await f();};
            const wi={ world_names:['Shared','Rain','Cloud','Local','River','<b>Safe name</b>'],selected_world_info:['Shared'],world_info:{},
                loadWorldInfo:async name=>({entries:{0:{uid:0,world:'wrong',key:[name]}}}),
                openWorldInfoEditor:name=>{opened=name;},assignLorebookToChat:({shiftKey})=>{assigned=shiftKey;},
            };
            let opened,assigned,created=0,global=0,saves=0,busy=false;
            $('#WIDrawerIcon').onclick=()=>global++;
            $('#world_create_button').onclick=()=>created++;
            const ctx={eventTypes,eventSource,chat:[{mes:'Weather',is_user:false,extra:{}}],characterId:0,chatId:'First',
                characters:[{name:'A',chat:'First',avatar:'a.png',data:{extensions:{world:'Rain'}}}],chatMetadata:{world_info:'Cloud'}};
            const old=JSON.stringify(ctx.chat);
            const settings={parallelEnabled:true,completionAlert:false};
            window.SillyTavern={getContext:()=>ctx};
            const runtime=start({settings,save:()=>saves++,nativeBusy:()=>busy,nativeSaving:()=>false,worldInfo:wi,installCardFolding,installChatLore});
            const report=()=>runtime.diagnosticReport();
            const panel=()=>runtime.show();
            function click(label){
                const b=[...document.querySelectorAll('#pt-panel button')].find(x=>x.getAttribute('aria-label')===label);
                check(!!b&&!b.disabled,'missing button '+label); b.click();
            }
            const manager=()=>{
                panel();
                if(!$('#pt-panel .pt-actions'))click('会话操作');
                click('世界书管理');
            };
            const input=name=>[...document.querySelectorAll('.pt-book-label')].find(x=>x.querySelector('.pt-book-title').firstChild.textContent===name)?.querySelector('input');
            const scan=async()=>{
                const p={globalLore:[{world:'Shared'}],characterLore:[{world:'Rain'}],chatLore:[{world:'Cloud'}],personaLore:[]};
                for(const f of listeners.WORLDINFO_ENTRIES_LOADED)await f(p);
                return p;
            };
            if(innerWidth>400)runtime.setNightMode(true);
            manager();
            check(input('Rain').disabled&&input('Rain').checked&&input('Cloud').disabled,'automatic binding');
            check(input('Shared').checked&&!input('Local').checked,'default selection');
            check(input('<b>Safe name</b>')&&!$('.pt-books b'),'book names must be inert');
            check($('#pt-panel').scrollWidth<=$('#pt-panel').clientWidth+1,'horizontal overflow');
            check($('.pt-book-footer').getBoundingClientRect().bottom<=innerHeight,'apply not reachable');
            input('Shared').click();input('Local').click();
            await emit('GENERATION_ENDED');await wait(180);
            check(!input('Shared').checked&&input('Local').checked,'lost selection on panel refresh');
            click('应用到本对话');
            check(saves===1&&wi.selected_world_info.join()==='Shared','global selection changed');
            const first=await scan();
            check(first.globalLore.length===0&&first.chatLore.at(-1).world==='Local','per-chat override');
            ctx.chatId='Second';await emit('CHAT_CHANGED');
            const second=await scan();
            check(second.globalLore.length===1&&second.chatLore.length===1,'selection leaked to second chat');
            ctx.chatId='First';await emit('CHAT_CHANGED');
            manager();check(input('Local').checked,'preference lost');
            click('编辑 Rain');check(opened==='Rain','editor delegation');
            manager();click('绑定或解绑');check(assigned===true,'binding delegation');
            manager();click('新建书');check(created===1&&global===1,'creation delegation');
            manager();input('River').click();busy=true;click('应用到本对话');busy=false;
            check(saves===1,'mid-generation changes must not apply');
            click('恢复自动');check((await scan()).chatLore.length===1,'automatic mode');
            check(!JSON.stringify(report().lore).includes('Cloud'),'diagnostics contain a title');

            // Independent renderers wrap a <pre> in either order.
            const msg=document.createElement('div');msg.className='mes';msg.setAttribute('mesid','0');
            const area=document.createElement('div');area.className='mes_text';msg.append(area);$('#chat').append(msg);
            const cardHTML=(kind,text)=>'<html><body><div id="rawData" hidden>'+text+'</div><div id="'+kind+'"><button>'+text+'</button></div></body></html>';
            let seq=0;
            const frames=[];
            function insert(kind,outer,first='Rain',second='Rain') {
                const host=document.createElement('div');host.className='TH-render';
                const pre=document.createElement('pre'),code=document.createElement('code');code.textContent=cardHTML(kind,first);pre.append(code);
                const th=document.createElement('iframe');th.id='TH-message--0--'+seq++;
                th.srcdoc=cardHTML(kind,first);
                const wrap=document.createElement('div');wrap.className='xiaobaix-iframe-wrapper';
                const xb=document.createElement('iframe');xb.className='xiaobaix-iframe';
                xb.src=URL.createObjectURL(new Blob([cardHTML(kind,second)],{type:'text/html'}));wrap.append(xb);
                host.append(pre,th);
                if(outer)area.append(wrap);else host.insertBefore(wrap,pre);
                area.append(host);
                frames.push({wrap,th,xb,host,pre});
                return frames.at(-1);
            }
            const a=insert('optionsList',true),b=insert('sscBody',false),c=insert('optionsList',false,'Day','Night');
            const d=insert('unrelated',true);
            const shown=wrapper=>wrapper.getBoundingClientRect().height>0;
            await until(()=>report().cards.folded===2,'expected two exact pairs');
            check(report().cards.pairs===4,'pair count');
            check(!shown(a.wrap)&&!shown(b.wrap)&&shown(a.th)&&shown(b.th),'shared source fold');
            check(shown(c.wrap)&&shown(d.wrap),'unrelated iframe hidden');
            check(area.querySelectorAll('iframe').length===8,'frame removed');
            let taps=0;
            const control=a.th.contentDocument.querySelector('button');
            control.onclick=()=>taps++;control.click();check(taps===1,'remaining control disabled');
            a.th.remove();
            await until(()=>shown(a.wrap),'secondary not restored on unmount');
            check(report().cards.folded===1,'unmount accounting');
            b.th.style.display='none';
            await until(()=>shown(b.wrap),'secondary not restored on resize');
            b.th.style.display='block';
            await until(()=>!shown(b.wrap),'fold not reinstated');
            b.th.srcdoc=cardHTML('sscBody','New');
            await until(()=>shown(b.wrap),'secondary stayed hidden for changed data');
            const e=insert('optionsList',false);
            await until(()=>!shown(e.wrap),'lost observer');
            panel();click('设置');click('折叠重复卡片');
            await until(()=>shown(e.wrap),'toggle did not restore');
            check(report().cards.enabled===false,'off switch not remembered');
            click('折叠重复卡片');
            await until(()=>!shown(e.wrap),'toggle did not reapply');
            runtime.setEnabled(false);check(shown(e.wrap),'exit did not restore');
            runtime.setEnabled(true);await until(()=>!shown(e.wrap),'enable did not reapply');
            check(old===JSON.stringify(ctx.chat),'message contents changed');
            runtime.dispose();check(shown(e.wrap),'dispose did not restore');
            return {checks,frames:area.querySelectorAll('iframe').length};
        },['runtime-low-memory.js','chat-lore.js','card-folding.js'].map(read));
        await page.close();
        console.log('PASS',width,result);
    }
    assert.deepEqual(errors,[]);
    assert.deepEqual(requests,[]);
}finally{await browser.close();}
