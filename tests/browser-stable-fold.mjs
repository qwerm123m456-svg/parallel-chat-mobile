// Real plugin, synthetic offline frames. The renderer below models a lifecycle
// hazard, not the implementation of a specific Android extension.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)('playwright');
const baseline = process.argv.includes('--measure-815');
const rootDir = fileURLToPath(new URL('../',import.meta.url));
const read = (name, blob) => baseline
    ? execFileSync('git',['cat-file','blob',blob],{cwd:rootDir,encoding:'utf8'})
    : readFileSync(new URL('../'+name,import.meta.url),'utf8');
const code = read('card-folding.js','a3a27be29b6b2e02f0bc3b4a5deea7f197bde471');
const style = read('low-memory.css','231e3a3eb3124661f066dbc8b92595f2b108b4c9');
const browser = await chromium.launch({channel:process.argv.slice(2).find(s=>!s.startsWith('--')),headless:true});
const cases = ['off','unmount','control'];
if (!baseline) cases.push('touch','parking','end','anchor','reload','visibility','cancel','long-chat','cleanup');
try {
    for (const mode of cases) {
        const page = await browser.newPage({viewport:{width:360,height:720},isMobile:true,hasTouch:true,offline:true,serviceWorkers:'block'});
        const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        await page.route('**/*', route=>{ errors.push('unexpected network request');return route.abort(); });
        await page.setContent('<!DOCTYPE html><meta name="viewport" content="width=device-width, initial-scale=1"><style>'+
            'body{margin:0}#chat{position:relative;overflow:auto;height:640px;width:100%}.mes{position:relative}'+
            'iframe{display:block;width:100%;border:0}pre{display:none}#reader{height:40px}#tail{height:900px}'+
            '</style><main id="chat"><div style="height:600px"></div><div id="reader">Today</div><div id="tail"></div></main>');
        await page.addStyleTag({content:style});
        const result = await page.evaluate(async ({mode,code,baseline})=>{
            const {installCardFolding} = await import(URL.createObjectURL(new Blob([code],{type:'text/javascript'})));
            const attr=baseline?'data-pt-card-copy':'data-pt-folded-copy';
            const wait=ms=>new Promise(r=>setTimeout(r,ms));
            const check=(v,label)=>{if(!v)throw Error(mode+' '+label);};
            async function until(f,label) {
                for(let i=0;i<100;i++){ if(f())return; await wait(30); }
                throw Error(mode+' '+label+' '+JSON.stringify(cards.report()));
            }
            const chat=document.getElementById('chat'),reader=document.getElementById('reader');
            if(mode!=='anchor')chat.style.overflowAnchor='none';
            const listeners={}, events={APP_READY:'ready',CHAT_CHANGED:'chat',GENERATION_ENDED:'end'};
            const settings={foldDuplicateCards:mode!=='off'};
            let saves=0,remounts=0,folds=0,restores=0;
            const source='<div id="rawData" hidden>wind</div><div id="optionsList"><button onclick="parent.taps++">Wind</button></div>';
            window.taps=0;
            function mount(wrap) {
                const f=document.createElement('iframe');f.className='xiaobaix-iframe';f.srcdoc=source;wrap.append(f);return f;
            }
            function add(id,height=824,kept=824) {
                const msg=document.createElement('div');msg.className='mes';msg.setAttribute('mesid',id);
                msg.innerHTML='<div class="mes_text"><div class="xiaobaix-iframe-wrapper"></div><div class="TH-render"><pre><code>Wind</code></pre><iframe id="TH-message--'+id+'--0"></iframe></div></div>';
                const wrap=msg.querySelector('.xiaobaix-iframe-wrapper'),helper=msg.querySelector('.TH-render iframe');
                const frame=mount(wrap);frame.style.height=height+'px';helper.srcdoc=source;helper.style.height=kept+'px';
                reader.before(msg);
                return {msg,wrap,helper,frame,folded:()=>wrap.hasAttribute(attr)};
            }
            const a=mode==='end'?add(1,1240,240):add(1);
            const b=mode==='parking'?add(2,200,200):null;
            const codeBefore=a.msg.querySelector('code').outerHTML;
            if(mode==='long-chat') {
                // Five ordinary pairs with a combined extra height of 19,404 CSS pixels.
                [4200,7600,2800,3980].forEach((h,i)=>add(i+2,h,h));
                chat.style.display='flex';chat.style.flexDirection='column';
                for(const child of chat.children)child.style.flex='none';
            }
            if(mode==='end')document.getElementById('tail').remove();
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            const y=()=>reader.getBoundingClientRect().top;
            if(mode!=='end')chat.scrollTop=y()-80;
            await wait(60);
            const startY=y(),startTop=chat.scrollTop;
            let prevTop=startTop,prevY=startY,moves=0,readerJumps=0,minY=startY,maxY=startY;
            const sample=()=>{
                const top=chat.scrollTop,value=y();
                if(Math.abs(top-prevTop)>1)moves++;
                if(Math.abs(value-prevY)>1)readerJumps++;
                minY=Math.min(value,minY);maxY=Math.max(value,maxY);prevTop=top;prevY=value;
            };
            // A renderer may release a collapsed frame, then recreate it once
            // its parent becomes visible. Do not remove a frame in plugin code.
            const watcher=new MutationObserver(()=>{
                if(a.folded())folds++;else restores++;
                if(!['unmount','off','parking'].includes(mode))return;
                if(a.folded()&&(mode==='parking'||a.wrap.getBoundingClientRect().height===0)) {
                    a.wrap.querySelector('iframe')?.remove();
                } else if(!a.folded()&&!a.wrap.childElementCount) {
                    remounts++;mount(a.wrap).style.height='824px';
                }
            });
            watcher.observe(a.wrap,{attributes:true,attributeFilter:[attr]});
            const cards=installCardFolding({host:window,doc:document,settings,save:()=>saves++,
                events,on:(e,f)=>{listeners[e]=f;},isOn:()=>true});
            if(['off','unmount','control','anchor'].includes(mode)) {
                const ticker=setInterval(sample,15);
                await wait(1350);clearInterval(ticker);sample();
                if(!baseline||mode==='off') {
                    check(remounts===0&&restores===0,'renderer cycled');
                    check(folds===(mode==='off'?0:1),'fold count');
                    check(readerJumps===0&&maxY-minY<=1,'reading line moved');
                    check(moves<=1,'scroll oscillation');
                    if(mode!=='off')check(Math.abs(startTop-chat.scrollTop-824)<=1,'wrong scroll compensation');
                }
            } else if(mode==='touch') {
                const touch=type=>chat.dispatchEvent(new TouchEvent(type,{bubbles:true}));
                touch('touchstart');await wait(740);
                check(!a.folded(),'folded with finger down');
                touch('touchend');
                for(let i=0;i<6;i++){chat.scrollTop+=i%2?30:-30;await wait(115);check(!a.folded(),'fold during scroll');}
                await wait(160);check(!a.folded(),'fold before quiet period');
                await until(a.folded,'idle retry missing');
                check(folds===1&&restores===0,'idle churn');
                chat.scrollTop+=a.helper.getBoundingClientRect().top-40;
            } else if(mode==='parking') {
                await until(()=>remounts>0&&b.folded(),'independent fold missing');
                await wait(900);
                check(folds===1&&remounts===1&&!a.folded()&&b.folded()&&cards.report().paused===1,'repeated forced unload');
                watcher.disconnect();listeners.chat();
                await until(()=>a.folded()&&b.folded(),'guard leaked across chats');
                check(cards.report().paused===0,'paused after chat change');
            } else if(mode==='end') {
                await until(a.folded,'tail fold');
                const gap=()=>chat.scrollHeight-(y()+chat.scrollTop+reader.offsetHeight);
                check(Math.abs(gap())<2,'extra space at end '+gap());
                a.helper.style.height='180px';a.frame.style.height='1520px';chat.style.width='300px';
                await wait(650);
                check(Math.abs(gap())<2&&chat.scrollWidth===chat.clientWidth,'resized copy overflow '+gap());
                check(a.frame.offsetHeight===1520&&a.wrap.offsetHeight>0&&folds===1,'lost hidden frame');
            } else if(mode==='reload') {
                // Same DOM nodes and sizes, changing documents. No fold until
                // both frames have finished loading and remained quiet.
                for(let i=0;i<7;i++) {
                    await wait(95);
                    check(!a.folded(),'fold while document kept loading');
                    a.frame.srcdoc=source+'<!--'+i+'-->';
                }
                await until(a.folded,'stable reloaded frame missed');
                await wait(500);
                check(folds===1&&restores===0,'unexpected re-fold after load');
            } else if(mode==='visibility') {
                await until(a.folded,'initial fold');
                const before=y();
                a.helper.style.visibility='hidden';
                await until(()=>!a.folded(),'both copies hidden');
                check(Math.abs(y()-before)<=1,'unfold moved reader');
                a.helper.style.visibility='visible';await until(a.folded,'did not resume after transient hide');
                a.helper.style.opacity='0';await until(()=>!a.folded(),'opacity loss missed');
                a.helper.style.opacity='1';await wait(850);
                check(!a.folded()&&cards.report().paused===1,'unstable helper loop');
            } else if(mode==='cancel') {
                chat.dispatchEvent(new TouchEvent('touchstart',{bubbles:true}));
                await wait(580);check(!a.folded(),'fold before cancel');
                chat.dispatchEvent(new TouchEvent('touchcancel',{bubbles:true}));
                await until(a.folded,'cancel blocked fold');
                cards.toggle();check(Math.abs(y()-startY)<=1,'manual toggle moved reader');
                cards.toggle();await until(a.folded,'re-enable blocked fold');
                check(Math.abs(y()-startY)<=1,'re-enable moved reader');
            } else if(mode==='long-chat') {
                const ticker=setInterval(sample,15);
                await until(()=>cards.report().folded===5,'multi-card fold incomplete');
                chat.style.scrollBehavior='smooth';
                listeners.end();await wait(650);
                const scans=cards.report().frameLoads.scans;
                // Unrelated style writes to a helper must not trigger more scans.
                for(let i=0;i<8;i++){a.helper.style.setProperty('--tick',String(i));await wait(65);}
                clearInterval(ticker);sample();
                check(cards.report().frameLoads.scans===scans,'style noise triggered comparisons');
                check(cards.report().changes.folds===5&&cards.report().changes.restores===0,'repeated fold');
                check(maxY-minY<=1&&Math.abs(startTop-chat.scrollTop-19404)<=1,'long chat moved');
                cards.toggle();check(Math.abs(y()-startY)<=1,'multi-card restore moved reader');
                return {copies:5,removedHeight:19404,readerJumps,readerRange:maxY-minY};
            } else if(mode==='cleanup') {
                await until(a.folded,'initial fold');
                cards.toggle();await wait(100);check(!a.folded()&&saves===1,'manual off ignored');
                listeners.end();await wait(550);check(!a.folded(),'reactivated while off');
                cards.toggle();await until(a.folded,'manual on ignored');
                a.helper.remove();await until(()=>!a.folded(),'no fallback after helper loss');
                check(a.frame.isConnected&&a.wrap.offsetHeight>0,'blank fallback');
                a.msg.remove();listeners.chat();const next=add(1);
                await until(next.folded,'same slot in another chat blocked');
                check(!a.folded(),'detached copy leaked');
                cards.dispose();check(!next.folded()&&!next.wrap.style.getPropertyValue('--pt-copy-width')&&!next.wrap.style.getPropertyValue('--pt-copy-max-height'),'dispose left styles');
            }
            watcher.disconnect();
            check(a.msg.querySelector('code').outerHTML===codeBefore,'source mutated');
            check(!JSON.stringify(cards.report()).includes('Wind'),'diagnostics leaked content');
            return ['off','unmount','control','anchor'].includes(mode)
                ? {folds,restores,remounts,moves,readerJumps,readerRange:maxY-minY}
                : {folds,restores,remounts};
        },{mode,code,baseline});
        if(mode==='touch') {
            await page.frameLocator('.TH-render iframe').getByRole('button',{name:'Wind'}).tap({timeout:3000});
            assert.equal(await page.evaluate(()=>window.taps),1);
        }
        assert.deepEqual(errors,[]);
        console.log(baseline?'MEASURE 0.8.15':'PASS',mode,JSON.stringify(result));
        await page.close();
    }
} finally { await browser.close(); }
