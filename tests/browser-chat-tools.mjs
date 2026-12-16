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
    for (const width of [320, 360, 412]) {
        const page = await browser.newPage({viewport:{width,height:width===320?580:780},offline:true,serviceWorkers:'block'});
        page.on('pageerror',e=>errors.push(e.message));
        await page.route('**/*',route=>{
            if (route.request().url()==='https://test.invalid/') return route.fulfill({
                contentType:'text/html',body:'<div id="chat"></div><textarea id="send_textarea"></textarea><button id="WIDrawerIcon"></button><button id="world_create_button"></button><button id="world_import_button"></button><button id="world_button"></button><button id="persona_lore_button"></button><div id="import_character_info"></div><div id="set_character_world"></div>',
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
            const wi={ world_names:['Shared','Rain','Cloud','Local','River','Identity','<b>Safe name</b>','雨'.repeat(80)],selected_world_info:['Shared'],world_info:{},
                loadWorldInfo:async name=>({entries:{0:{uid:0,comment:'Weather',world:'wrong',key:[name]},1:{uid:1,comment:'Lake',key:['water']}}}),
                openWorldInfoEntry:(name,uid)=>{entry=[name,uid];},importWorldInfo:async file=>{imported.push([file.name,JSON.parse(await file.text())]);},
                importEmbeddedWorldInfo:arg=>{embedded=arg;},
                openWorldInfoEditor:name=>{opened=name;},assignLorebookToChat:({shiftKey})=>{assigned=shiftKey;},
            };
            let opened,assigned,created=0,global=0,saves=0,busy=false,owner=0,character=false,persona=false,pickers=0,embedded,entry;
            const imported=[];
            window.jQuery=()=>({data:()=>owner});
            $('#world_button').onclick=e=>character=e.shiftKey;
            $('#persona_lore_button').onclick=e=>persona=e.shiftKey;
            $('#world_import_button').onclick=()=>pickers++;
            $('#WIDrawerIcon').onclick=()=>global++;
            $('#world_create_button').onclick=()=>created++;
            const ctx={eventTypes,eventSource,chat:[{mes:'Weather',is_user:false,extra:{}}],characterId:0,chatId:'First',
                characters:[{name:'A',chat:'First',avatar:'a.png',data:{extensions:{world:'Rain'},character_book:{entries:[]}}}],chatMetadata:{world_info:'Cloud'},powerUserSettings:{persona_description_lorebook:'Identity'}};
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
            const has=label=>[...document.querySelectorAll('#pt-panel button')].some(x=>x.getAttribute('aria-label')===label);
            const type=(selector,value)=>{const n=$(selector);n.value=value;n.dispatchEvent(new Event('input',{bubbles:true}));};
            const layout=()=>{
                const frame=$('#pt-panel'),area=$('.pt-w-scroll');
                check(frame.clientWidth+1>=frame.scrollWidth&&area.clientWidth+1>=area.scrollWidth,'horizontal overflow');
                check(area.getBoundingClientRect().height>50&&area.getBoundingClientRect().bottom<=innerHeight,'book list cannot scroll');
                check([...frame.querySelectorAll('.pt-w-action')].every(x=>x.closest('[hidden]')||x.offsetHeight>=40&&x.offsetWidth>=40),'small button');
                check(frame.getBoundingClientRect().top>=0&&frame.getBoundingClientRect().bottom<=innerHeight,'invisible controls');
            };
            const scan=async()=>{
                const p={globalLore:[{world:'Shared'}],characterLore:[{world:'Rain'}],chatLore:[{world:'Cloud'}],personaLore:[{world:'Identity'}]};
                for(const f of listeners.WORLDINFO_ENTRIES_LOADED)await f(p);
                return p;
            };
            if(innerWidth>400)runtime.setNightMode(true);
            manager();layout();
            check([...document.querySelectorAll('.pt-w-scope')].map(n=>n.textContent).join(',')==='全局,角色,我的身份,本聊天','scope groups');
            check(has('管理 Rain')&&has('管理 Identity')&&has('管理 Cloud')&&!has('移出 Rain')&&!has('移出 Cloud'),'automatic binding');
            check(has('暂停 Shared')&&!has('管理 Local')&&$('.pt-w-footer').hidden,'only active books by default');
            click('暂停 Shared');click('全部书库');layout();
            check(has('管理 <b>Safe name</b>')&&!$('.pt-books b'),'book names must be inert');
            type('.pt-w-search input','loc');check(has('添加 Local')&&!has('管理 Cloud'),'filter');
            click('添加 Local');click('本聊天');layout();
            check($('.pt-w-footer').getBoundingClientRect().bottom<=innerHeight&&!$('.pt-w-footer').hidden,'apply reachable');
            await emit('GENERATION_ENDED');await wait(180);
            check(has('恢复 Shared')&&has('移出 Local'),'lost selection on panel refresh');
            click('应用到本聊天');
            check(saves===1&&wi.selected_world_info.join()==='Shared','global selection changed');
            const first=await scan();
            check(first.globalLore.length===0&&first.chatLore.at(-1).world==='Local','per-chat override');
            ctx.chatId='Second';await emit('CHAT_CHANGED');
            const second=await scan();
            check(second.globalLore.length===1&&second.chatLore.length===1,'selection leaked to second chat');
            ctx.chatId='First';await emit('CHAT_CHANGED');
            manager();check(has('移出 Local'),'preference lost');
            click('编辑 Rain');check($('.pt-books').textContent.includes('所有使用它的聊天'),'shared change warning');
            click('编辑原书');check(opened==='Rain','editor delegation');
            manager();click('管理绑定');click('本聊天绑定');check(assigned===true,'binding delegation');
            manager();click('管理绑定');owner=1;click('角色绑定');check(!character,'foreign character edited');
            owner=0;click('角色绑定');check(character,'character binding');
            manager();click('管理我的身份');check(persona,'persona binding');
            manager();click('导入与新建');layout();click('新建空白书');check(created===1&&global===1,'creation delegation');
            manager();click('导入与新建');click('导入文件');check(pickers===1,'file picker delegation');
            manager();click('导入与新建');owner=1;click('导入角色卡内置书');check(embedded===undefined,'wrong card imported');
            owner=0;click('导入角色卡内置书');check(embedded===false,'embedded import delegation');
            manager();click('导入与新建');click('粘贴 JSON');layout();
            type('input.pt-w-field','rain.json');type('textarea.pt-w-field','{}');click('确认导入');
            check(!imported.length&&$('[role=alert]').textContent.includes('同名'),'duplicate name accepted');
            type('input.pt-w-field','Spring');click('确认导入');check(!imported.length&&$('[role=alert]').textContent.includes('格式'),'invalid import');
            type('textarea.pt-w-field','{"entries":{"0":{"uid":0}}}');click('确认导入');await until(()=>imported.length===1,'paste missing');
            check(imported[0][0]==='Spring.json'&&imported[0][1].entries[0].uid===0,'paste payload');
            manager();click('管理 Rain');click('另存副本');click('创建副本');await until(()=>imported.length===2,'copy missing');
            check(imported[1][0]==='Rain 副本.json'&&imported[1][1].entries[0].key[0]==='Rain','copy source');
            manager();click('管理 Rain');click('定位条目');await until(()=>has('Lake'),'entry search missing');
            type('.pt-w-search input','water');check(has('Lake')&&!has('Weather'),'key filter');click('Lake');
            check(entry[0]==='Rain'&&entry[1]===1,'entry editor target');
            manager();click('全部书库');click('添加 River');busy=true;click('应用到本聊天');busy=false;
            check(saves===1,'mid-generation changes must not apply');
            click('撤销选择');check(has('添加 River')&&$('.pt-w-footer').hidden,'draft undo');
            click('添加 River');click('返回');click('放弃这次选择');check(saves===1,'unwanted save');
            manager();click('管理绑定');click('恢复自动');click('确认恢复自动');check((await scan()).chatLore.length===1,'automatic mode');
            check(!JSON.stringify(report().lore).includes('Cloud'),'diagnostics contain a title');
            manager();click('暂停 Shared');await emit('WORLDINFO_UPDATED');click('应用到本聊天');check(saves===2,'stale draft applied');
            const before=wi.loadWorldInfo;let deferred;
            wi.loadWorldInfo=()=>new Promise(r=>deferred=r);
            manager();click('编辑 Rain');click('另存副本');click('创建副本');click('返回');deferred({entries:{}});await wait(50);
            check(imported.length===2,'copy continued after leaving');wi.loadWorldInfo=before;
            click('返回');click('返回');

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
            const shown=wrapper=>wrapper.getBoundingClientRect().height>0&&getComputedStyle(wrapper).visibility==='visible'&&getComputedStyle(wrapper).opacity!=='0';
            await until(()=>report().cards.folded===2,'expected two exact pairs');
            check(report().cards.pairs===4,'pair count');
            check(!shown(a.wrap)&&!shown(b.wrap)&&shown(a.th)&&shown(b.th),'shared source fold');
            check([a,b].every(p=>p.wrap.offsetHeight>0&&p.xb.offsetHeight>0&&getComputedStyle(p.wrap).pointerEvents==='none'),'hidden renderer lost its box or accepts input');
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
