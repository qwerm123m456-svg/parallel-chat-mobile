// Local, synthetic 0.8.14 task records. Block every real request and keep drafts and branches intact.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
const { chromium }=createRequire(import.meta.url)('playwright');
// Optional baseline measurement requires a checkout with this exact release commit.
const measure=process.argv.includes('--measure-814');
const read=name=>measure
    ? execFileSync('git',['show','66f1f5a36845fb4231e3844e0e63481f39ef9277:'+name],{encoding:'utf8'})
    : readFileSync(new URL('../'+name,import.meta.url),'utf8');
const source=read('runtime-low-memory.js'), cards=read('card-folding.js');
const browser=await chromium.launch({headless:true,channel:process.argv[2]||undefined});
try {
    for(const mode of (measure ? ['idle','docked'] : ['idle','docked','filter','fragment','structured','quota','remove-failed','stale','protected','burst'])) {
        const width=mode==='filter'?320:mode==='docked'?412:360;
        const page=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width,height:720}});
        const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        await page.route('**/*',r=>{
            if(r.request().url()==='https://test.invalid/')return r.fulfill({contentType:'text/html',body:
                '<div id="chat"><div class="mes" mesid="7"><div class="mes_text"></div></div></div><textarea id="send_textarea"></textarea><button id="send_but">Go</button>'});
            errors.push('external request');return r.abort();
        });
        await page.goto('https://test.invalid/');
        await page.addStyleTag({content:read('low-memory.css')});
        const result=await page.evaluate(async ({source,cards,mode,measure})=>{
            const load=s=>import(URL.createObjectURL(new Blob([s],{type:'text/javascript'})));
            const {start}=await load(source), {installCardFolding}=await load(cards);
            const $=s=>document.querySelector(s), wait=ms=>new Promise(r=>setTimeout(r,ms));
            const check=(ok,label)=>{if(!ok)throw Error(mode+' '+label);};
            const store='parallel-tavern.jobs.v1', archive=store+'.diagnostic-history.v1';
            const tag='[API 错误]\nOpenAI Responses response incomplete: content_filter';
            const frame=(content,finish_reason=null)=>'data: '+JSON.stringify({choices:[{index:0,delta:{content},finish_reason}]})+'\n\n';
            const output={index:1,function:{name:'submit_story_output',arguments:JSON.stringify({response:'PRIVATE_FIXTURE'})}};
            const body=(mode==='structured'?'data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:[output]},finish_reason:'tool_calls'}]})+'\n\n'
                :frame('PRIVATE_FIXTURE')+(mode==='filter'?frame(tag,'stop'):''))+'data: [DONE]\n\n';
            const job={id:'rain',key:'rain.png\nWeather',chatId:'Weather',avatar:'rain.png',name:'Rain',sig:{stream:true,hostStream:true},
                head:{status:200,type:'text/event-stream'},status:'done',type:'swipe',body,created:true,baseLength:2,swipeIndex:1,finishedAt:Date.now()-10000};
            const others=['Sun','Cloud'].map(name=>({...job,id:name,key:name+'.png\n'+name,chatId:name,avatar:name+'.png',name}));
            localStorage.setItem(store,JSON.stringify([...others,job]));
            if(mode==='docked')localStorage.setItem('parallel-tavern.launcher-dock',JSON.stringify({side:'right',ratio:.8}));
            let writes=0, sends=0, prepares=0;
            const chat=[{is_user:true,mes:'Describe clouds.'},{mes:'...',swipes:['Sunny.','...'],swipe_info:[{extra:{}},{extra:{}}],swipe_id:1,
                extra:mode==='protected'?{pt_bg:job.id}:{pt_job:job.id}}];
            const original=JSON.stringify(chat);
            const ctx={chat,characterId:0,chatId:job.chatId,characters:[{avatar:job.avatar,chat:job.chatId,name:job.name}],
                eventTypes:{CHAT_CHANGED:'change'},eventSource:{on(){},removeListener(){}},getRequestHeaders:()=>({}),
                saveChat:()=>writes++,generate:()=>writes++,deleteLastMessage:()=>writes++};
            window.SillyTavern={getContext:()=>ctx};
            window.fetch=async()=>{writes++;throw Error('unexpected request');};
            $('#send_but').onclick=()=>sends++;
            const rt=start({settings:{parallelEnabled:true,completionAlert:false},installCardFolding,save(){},nativeBusy:()=>false,nativeSaving:()=>false,
                installProfiles:()=>({prepareSend:()=>{prepares++;}})});
            const state=()=>rt.diagnosticReport(), task=()=>state().sessions.find(x=>x.here)?.job;
            const launch=$('#pt-launcher'), badge=$('#pt-completion-badge');
            const draft=$('#send_textarea');draft.value='Keep this draft.';
            const assertSafe=()=>{
                check(!sends&&!writes&&!prepares,'send, profile preparation, chat write or network');
                check(JSON.stringify(chat)===original&&draft.value==='Keep this draft.','chat, swipe or draft changed');
            };
            if(mode==='idle'||mode==='docked') {
                await wait(1100);
                let mutations=0,reads=0;
                const observer=new MutationObserver(rows=>mutations+=rows.length);
                for(const el of [launch,badge])observer.observe(el,{subtree:true,attributes:true,childList:true,characterData:true});
                const rect=Element.prototype.getBoundingClientRect;
                Element.prototype.getBoundingClientRect=function(){
                    if(launch.contains(this)||badge.contains(this))reads++;
                    return rect.call(this);
                };
                await wait(2120);observer.disconnect();Element.prototype.getBoundingClientRect=rect;
                if(!measure) {
                    check(mutations===0&&reads===0,'idle floating churn');
                    check(launch.dataset.state==='attention'&&launch.title.includes('需处理'),'false success');
                    check(badge.hidden===(mode==='docked'),'badge visibility');
                    rt.setLauncherVisible(false);check(launch.hidden&&badge.hidden,'hide failed');
                    rt.setLauncherVisible(true);check(!launch.hidden&&badge.hidden===(mode==='docked'),'restore failed');
                    rt.show();check(!badge.hidden&&!launch.dataset.side,'expand did not update badge');
                    check(!$('#pt-panel').textContent.includes('PRIVATE_FIXTURE'),'fragment preview');
                }
                assertSafe();rt.dispose();return {mutations,reads};
            }
            if(mode==='burst') {
                const area=$('.mes_text'), frame=document.createElement('iframe');
                frame.id='TH-message--PRIVATE_FIXTURE';
                frame.srcdoc='<p>Rain.</p>';
                const loaded=new Promise(r=>frame.onload=r);area.append(frame);await loaded;
                await wait(80);
                const initial=state().cards.frameLoads;
                let observed=0;
                frame.addEventListener('load',()=>observed++);
                for(let i=0;i<10;i++){
                    for(let k=0;k<6;k++)frame.dispatchEvent(new Event('load'));
                    await wait(50);
                }
                await wait(400);
                const stats=state().cards.frameLoads, scans=stats.scans-initial.scans;
                check(stats.loads===initial.loads+60&&observed===60&&frame.isConnected,'lost host event or frame');
                check(stats.busiest.nodes===1&&stats.busiest.message===7&&stats.busiest.helper>=54,'wrong frame attribution');
                check(scans>0&&scans<=4&&stats.coalesced>0,'burst not coalesced');
                check(!JSON.stringify(stats).includes('PRIVATE_FIXTURE'),'frame metadata leak');
                rt.dispose();return {observed,scans};
            }
            await wait(130);
            check(task()?.displayCode===(mode==='filter'?'request_error':mode==='structured'?'structured_pending':'stream_unconfirmed'),'bad verdict');
            $('#send_but').click();
            const button=label=>[...document.querySelectorAll('.pt-active button')].find(b=>b.textContent===label);
            check(!$('#pt-panel').hidden&&!!button('仅留诊断并释放'),'no actionable send warning');
            check(!button('丢弃回复')&&!button('直接写入原消息')&&!button('复制回复'),'unsafe operation offered');
            check(!$('#pt-panel').textContent.includes('PRIVATE_FIXTURE'),'partial preview');
            const first=button('仅留诊断并释放').getBoundingClientRect();
            check(first.left>=0&&first.right<=innerWidth&&first.top>=0&&first.bottom<=innerHeight&&first.height>=42,'release not accessible');
            button('暂时保留').click();assertSafe();check(task()&&!localStorage.getItem(archive),'dismissal released task');
            $('#send_but').click();
            button('仅留诊断并释放').click();
            check(task()&&!localStorage.getItem(archive),'one tap released task');
            const expired=button('确认释放此任务');
            button('暂时保留').click();
            expired.click();
            $('.pt-active [aria-label="会话操作"]').click();
            check(!!task()&&!!button('仅留诊断并释放')&&!button('确认释放此任务'),'cancelled confirmation survived');
            button('仅留诊断并释放').click();
            const confirm=button('确认释放此任务');
            check(!!confirm,'confirmation missing');
            const setItem=Storage.prototype.setItem;
            Storage.prototype.setItem=function(k,v){
                if((mode==='quota'&&k===archive)||(mode==='remove-failed'&&k===store))throw new DOMException('test','QuotaExceededError');
                return setItem.call(this,k,v);
            };
            if(mode==='stale')ctx.chatId='Elsewhere';
            confirm.click();
            Storage.prototype.setItem=setItem;
            if(mode==='stale')ctx.chatId='Weather';
            const held=!['filter','fragment','structured'].includes(mode);
            check(!!task()===held,'wrong release decision');
            const list=JSON.parse(localStorage.getItem(store));
            check(list.length===(held?3:2)&&list[0].body===others[0].body&&list[1].id===others[1].id,'unrelated backup changed');
            if(held)check(!$('#pt-toast').hidden&&$('#pt-toast').textContent.length>0,'silent refusal');
            else {
                const diag=localStorage.getItem(archive);
                const reason=mode==='filter'?'provider_refusal':mode==='structured'?'structured_pending':'missing_reason';
                check(!diag.includes('PRIVATE_FIXTURE')&&!diag.includes(job.chatId)&&JSON.parse(diag)[0].reason===reason,'diagnostic not anonymous');
                check(!localStorage.getItem(store+'.archived.v1'),'raw archive');
                await wait(1000);
                document.dispatchEvent(new Event('visibilitychange'));
                await wait(450);
                check(!task(),'old task came back');
            }
            assertSafe();
            if(!held){
                $('#send_but').click();
                check(sends===1&&!writes&&draft.value==='Keep this draft.','manual send still blocked');
            }
            rt.dispose();return {held,manualClicks:sends,writes};
        },{source,cards,mode,measure});
        assert.deepEqual(errors,[]);
        console.log(measure?'MEASURE':'PASS',mode,result);
        await page.close();
    }
}finally{await browser.close();}
