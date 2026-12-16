// Native bindings are live. Only the user's exceptions belong to this extension.
const names = values => [...new Set((Array.isArray(values) ? values : []).filter(v => typeof v === 'string' && v.trim()))];

export function sources(c, wi) {
    const ch = c.characters?.[c.characterId];
    const id = ch?.avatar?.replace(/\.[^/.]+$/, '');
    const aux = wi?.world_info?.charLore?.find(item => item?.name === id)?.extraBooks;
    const character = names([ch?.data?.extensions?.world, ...names(aux)]);
    const chat = names([c.chatMetadata?.world_info]);
    const persona = names([c.powerUserSettings?.persona_description_lorebook]);
    return {
        global: names(wi?.selected_world_info), character, chat, persona,
        bound: new Set([...character, ...chat, ...persona]),
        catalog: names(c.getWorldInfoNames?.() ?? wi?.world_names),
    };
}

export function planBooks(src, selection) {
    const muted = names(selection?.muted).filter(n => src.global.includes(n) && !src.bound.has(n));
    const extra = names(selection?.extra).filter(n => !src.bound.has(n) && !src.global.includes(n));
    return { muted, extra, missing: extra.filter(n => !src.catalog.includes(n)) };
}

// The host awaits this event after loading all native sources and before
// scanning. Mutate only the transient arrays that belong to that scan.
export async function applyBooks({ payload, plan, load, valid }) {
    const { globalLore, characterLore, chatLore, personaLore } = payload ?? {};
    const arrays = [globalLore, characterLore, chatLore, personaLore];
    if (!arrays.every(Array.isArray) || arrays.some(Object.isFrozen)) return { status:'unsupported' };
    const has = name => arrays.some(items => items.some(entry => entry?.world === name));
    const prepared = new Map();
    let failed = 0;
    for (const name of plan.extra) {
        if (has(name)) continue;
        if (!valid()) return { status:'stale' };
        try {
            if (plan.missing.includes(name)) throw Error('Missing');
            const data = await load(name);
            if (!data?.entries || typeof data.entries !== 'object') throw Error('Invalid');
            // loadWorldInfo can return the same instance as an in-flight read.
            const rows = Object.values(structuredClone(data.entries));
            if (rows.some(row => !row || typeof row !== 'object' || row.uid == null)) throw Error('Invalid entry');
            prepared.set(name, rows.map(row => ({ ...row, world:name })));
        } catch { failed++; }
    }
    if (!valid()) return { status:'stale' };
    let added = 0, removed = 0;
    for (const [name, entries] of prepared) {
        if (has(name)) continue;
        for (const entry of entries) chatLore.push(entry);
        added += entries.length;
    }
    // Preserve the host's array identity and any unrelated plugin entries.
    if (plan.muted.length) {
        const kept = globalLore.filter(row => !plan.muted.includes(row?.world));
        removed = globalLore.length - kept.length;
        if (removed) {
            globalLore.length = 0;
            for (const row of kept) globalLore.push(row);
        }
    }
    return { status:failed ? 'partial' : 'ok', added, removed, failed };
}

const scopes = [
    ['global', '全局', '所有聊天共用', 'globe'],
    ['character', '角色', '这个角色的所有聊天', 'user'],
    ['persona', '我的身份', '跟随我使用的身份', 'badge'],
    ['chat', '本聊天', '仅这份聊天', 'chat'],
];

export function describeBooks(src, extra, muted) {
    const exists = new Set(src.catalog);
    const all = new Set([...src.global, ...src.character, ...src.persona, ...src.chat, ...extra, ...src.catalog]);
    return [...all].map(name => {
        const labels = scopes.filter(([key]) => src[key].includes(name)).map(([key]) => key);
        const pinned = src.bound.has(name);
        const global = labels.includes('global');
        const local = !labels.length && extra.has(name);
        if (local) labels.push('chat');
        const missing = !exists.has(name);
        const paused = global && !pinned && muted.has(name);
        return { name, labels, pinned, global, local, missing, paused, active:!!labels.length && !missing && !paused };
    });
}

export function importName(value, catalog) {
    const name = String(value || '').trim().replace(/\.(json|lorebook)$/i,'').trim();
    if (!name || name === '.' || name.endsWith('.') || /[<>:"/\\|?*\x00-\x1f]/.test(name)) throw Error('请输入有效的书名，不要包含路径。');
    const key = s => s.normalize('NFC').toLowerCase();
    if (catalog.some(n => key(n) === key(name))) throw Error('书库已有同名书，请换一个名字。');
    return name;
}

export function parseBook(text) {
    let data;
    try { data = JSON.parse(text.trim()); } catch { throw Error('无法解析 JSON，请检查粘贴内容。'); }
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        !(data.entries && typeof data.entries === 'object' || (data.type === 'risu' && Array.isArray(data.data)))) {
        throw Error('未识别到世界书格式。请使用世界书文件中的 JSON。');
    }
    const rows = Object.values(data.entries ?? data.data);
    if (rows.some(item => !item || typeof item !== 'object' || Array.isArray(item))) throw Error('条目格式错误，请检查世界书内容。');
    return data;
}

// Small line icons with separate, finger-sized button targets.
const iconPaths = {
    back:'M15 5l-7 7 7 7', next:'M9 5l7 7-7 7', add:'M12 5v14M5 12h14',
    more:'M5 12h.2M12 12h.2M19 12h.2', import:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
    globe:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2q-9 10 0 20 9-10 0-20',
    user:'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2c0-7 16-7 16 0v2',
    badge:'M3 5h18v14H3zM11 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0M6 16q3-5 6 0m3-6h3m-3 4h3',
    chat:'M20 15a3 3 0 0 1-3 3H9l-5 3V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3zM8 9h8m-8 4h5',
    edit:'M4 20l1-5L17 3l4 4L9 19zM14 6l4 4', book:'M5 19V5q0-2 2-2h12v14H7a2 2 0 0 0 0 4h12M9 3v14',
    search:'M17 10A7 7 0 1 1 3 10a7 7 0 1 1 14 0m-2 5 6 6',
    file:'M5 21V3h9l5 5v13zM14 3v6h5M9 13h6m-6 4h5',
    paste:'M8 5H5v16h14V5h-3M9 3h6v4H9zM9 12h6m-6 4h4',
    copy:'M8 8h12v13H8zM4 16V3h12', undo:'M3 10l5-5M3 10l5 5M3 10h12a5 5 0 0 1 0 10h-3',
};

export function installChatLore({ ctx, current, settings, save, isOn, events, on, worldInfo: wi,
    active, busy, notify, doc, button, element }) {
    const supported = !!(wi && events.WORLDINFO_ENTRIES_LOADED && (wi.loadWorldInfo || ctx().loadWorldInfo));
    const read = key => Object.hasOwn(settings.chatLoreSelections ?? {}, key) ? settings.chatLoreSelections[key] : null;
    let epoch = 0, last = null, warned = false;
    const refresh = () => { epoch++; last = null; warned = false; };
    on(events.CHAT_CHANGED, refresh);
    on(events.WORLDINFO_SETTINGS_UPDATED, refresh);
    on(events.WORLDINFO_UPDATED, refresh);
    const warn = () => {
        if (warned) return;
        warned = true;
        notify('部分世界书无法读取，请在世界书管理中检查选择。');
    };
    if (supported) on(events.WORLDINFO_ENTRIES_LOADED, async payload => {
        if (!isOn()) return;
        const { key } = current();
        if (!key || !active(key)) return;
        const selected = read(key);
        if (!selected) return;
        const start = epoch;
        const valid = () => start === epoch && isOn() && active(key) && read(key) === selected;
        try {
            const src = sources(ctx(), wi);
            const binding = ctx().chatMetadata?.world_info;
            const result = await applyBooks({
                payload, plan:planBooks(src, selected), load:name => (wi.loadWorldInfo ?? ctx().loadWorldInfo)(name),
                valid:() => valid() && ctx().chatMetadata?.world_info === binding,
            });
            if (!valid() || result.status === 'stale') return;
            last = result;
            if (result.status !== 'ok') warn();
            else warned = false;
        } catch { if (valid()) warn(); }
    });

    function show(picker, session, close) {
        const { key } = session;
        const src = sources(ctx(), wi);
        const original = read(key);
        const extra = new Set(names(original?.extra)), muted = new Set(names(original?.muted));
        const catalog = new Set(src.catalog);
        const openedAt = epoch;
        const valid = () => epoch === openedAt && isOn() && active(key) && read(key) === original;
        const ready = () => {
            if (!valid()) { close(); notify('对话或设置已变化，请重新打开世界书管理。'); return false; }
            if (busy(key)) { notify('请等当前对话完成生成和保存后再调整。'); return false; }
            return true;
        };
        const box = element('section', 'pt-books');
        const win = doc.defaultView;
        const byId = id => doc.getElementById(id);
        const supportedAction = (condition, run) => condition ? run : null;
        const currentCatalog = () => sources(ctx(),wi).catalog;
        const same = (a,b) => a.size === b.size && [...a].every(n => b.has(n));
        const originalExtra = new Set(extra), originalMuted = new Set(muted);
        const dirty = () => !same(extra, originalExtra) || !same(muted, originalMuted);
        let tab = 'current', filter = '', page = 0, scroll = 0;
        const note = text => element('div','pt-w-note',text);
        function icon(key) {
            const svg = doc.createElementNS('http://www.w3.org/2000/svg','svg');
            svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true');
            const path = doc.createElementNS(svg.namespaceURI,'path');
            path.setAttribute('d',iconPaths[key]); svg.append(path);
            if (key === 'more') path.setAttribute('stroke-width','3.5');
            return svg;
        }
        function action(label, fn, glyph, text = '', cls = '') {
            const b = button('',fn || (() => {}),label);
            b.className = 'pt-button pt-w-action ' + cls;
            if (glyph) b.append(icon(glyph));
            if (text) b.append(element('span','',text));
            b.disabled = !fn;
            return b;
        }
        function line(title, hint, glyph, fn, tone = '') {
            const b = action(title,fn,null,'','pt-w-line');
            const mark = element('span','pt-w-mark'); mark.dataset.tone = tone; mark.append(icon(glyph));
            const copy = element('span','pt-w-copy',title);
            if (hint) copy.append(element('small','',hint));
            b.append(mark,copy,icon('next')); return b;
        }
        function screen(title, back, sub = '', actions = []) {
            page++;
            const top = element('div','pt-w-head');
            const h = element('div','pt-w-caption',title);
            if (sub) h.append(element('small','',sub));
            top.append(action('返回',back,'back'),h,...actions);
            const area = element('div','pt-w-scroll');
            box.replaceChildren(top,area);
            return area;
        }
        const available = () => {
            if (dirty()) { notify('请先应用或撤销本聊天的选择。'); return false; }
            return ready();
        };
        // A native picker must open within the user's original click. Do not
        // dispatch synthetic upload events or auto-approve overwrite dialogs.
        const native = (fn, guard = () => true) => async () => {
            if (!box.isConnected || box.closest('[hidden]') || !available() || !guard()) return;
            close(true);
            try { await fn(); } catch { notify('酒馆未能执行此操作，请从原生面板检查。'); }
        };
        const bookExists = name => {
            if (currentCatalog().includes(name)) return true;
            notify('该书已移除或改名，请重新打开管理。'); return false;
        };
        const showGlobal = () => {
            if (!byId('WorldInfo')?.getClientRects().length) byId('WIDrawerIcon')?.click();
        };
        function sameCharacter(id) {
            const el = byId(id);
            const owner = el && win.jQuery?.(el)?.data('chid');
            if (owner != null && String(owner) === String(ctx().characterId) && Number(owner) >= 0) return true;
            notify('当前角色尚未加载完成，请先打开该角色的资料。'); return false;
        }
        const openBinding = {
            global: supportedAction(byId('WIDrawerIcon'),native(showGlobal)),
            character: supportedAction(byId('world_button'),native(() => {
                byId('world_button').dispatchEvent(new win.MouseEvent('click',{bubbles:true,shiftKey:true}));
            },()=>sameCharacter('set_character_world'))),
            persona: supportedAction(byId('persona_lore_button'),native(() => {
                byId('persona_lore_button').dispatchEvent(new win.MouseEvent('click',{bubbles:true,shiftKey:true}));
            })),
            chat: supportedAction(wi?.assignLorebookToChat,native(() => wi.assignLorebookToChat({shiftKey:true}))),
        };
        const newBook = supportedAction(byId('world_create_button'),native(() => { showGlobal(); byId('world_create_button').click(); }));
        function saveSelection(reset) {
            if (!ready() || (!reset && !supported)) return;
            const currentBooks = new Set(currentCatalog());
            if (!reset && [...extra].some(n => !currentBooks.has(n))) { notify('有附加书已不存在，请先移出。'); return; }
            const old = settings.chatLoreSelections;
            const next = { ...old };
            if (reset || (!extra.size && !muted.size)) delete next[key];
            else next[key] = { extra:[...extra], muted:[...muted] };
            try { settings.chatLoreSelections = next; save(); }
            catch { settings.chatLoreSelections = old; notify('设置保存失败，请重试。'); return; }
            refresh(); close();
            notify(next[key] ? '已应用到本聊天，下次生成生效。' : '已恢复自动选择，原有绑定保持不变。');
        }
        function resetDraft() {
            extra.clear(); muted.clear();
            for (const n of originalExtra) extra.add(n);
            for (const n of originalMuted) muted.add(n);
            main();
        }
        function back() {
            if (!dirty()) { close(); return; }
            const area = screen('有未应用的选择',main);
            area.append(line('应用到本聊天','下次生成生效','book',()=>saveSelection(false)),
                line('放弃这次选择','保留原设置','undo',()=>close()));
        }
        function manage() {
            const area = screen('管理绑定',main, session.name);
            for (const [scope,label,desc,glyph] of scopes) {
                const title = {global:'全局管理',character:'角色绑定',persona:'我的身份绑定',chat:'本聊天绑定'}[scope];
                area.append(line(title,desc,glyph,openBinding[scope],scope));
            }
            area.append(line('恢复自动','只清除本聊天的附加和暂停选择','undo',original || dirty() ? () => {
                const dialog = screen('恢复自动',manage,session.name);
                dialog.append(note('恢复全局书并移出手动附加的书。已有绑定与书库文件都会保留。'),
                    line('确认恢复自动','','undo',()=>saveSelection(true)));
            } : null),note('当前聊天 · ' + session.chatId));
        }
        function imports() {
            const area = screen('导入与新建',main,session.name);
            const file = byId('world_import_button') || byId('world_import_file');
            const embedded = !!ctx().characters?.[ctx().characterId]?.data?.character_book;
            area.append(line('导入文件','JSON、LOREBOOK 或带世界书数据的 PNG','file',
                    supportedAction(file,native(() => { showGlobal(); file.click(); })),'global'),
                line('粘贴 JSON','手动粘贴世界书内容','paste',wi?.importWorldInfo ? () => form() : null,'chat'),
                line('导入角色卡内置书',embedded ? '由酒馆确认关联方式' : '当前角色卡没有内置书','user',
                    supportedAction(embedded && wi?.importEmbeddedWorldInfo,native(() => wi.importEmbeddedWorldInfo(false),()=>sameCharacter('import_character_info'))),'character'),
                line('新建空白书','在酒馆编辑器中创建','add',newBook,'persona'),
                line('从书库添加','选择已有书，仅本聊天使用','book',()=>{tab='library';filter='';scroll=0;main();},'chat'),
                note('文件和粘贴导入后，请在书库中选择使用范围。同名书由酒馆询问是否覆盖。'));
        }
        function form(copyName = '') {
            const area = screen(copyName ? '另存副本' : '粘贴 JSON',copyName ? () => details(copyName) : imports);
            const token = page;
            const field = element('input','pt-w-field');
            field.placeholder = '新书名称'; field.setAttribute('aria-label',field.placeholder);
            if (copyName) field.value = copyName + ' 副本';
            const input = element('textarea','pt-w-field');
            input.placeholder = '粘贴世界书 JSON'; input.setAttribute('aria-label',input.placeholder);
            input.spellcheck = false;
            area.append(field,copyName ? note('副本会加入书库，原书和已有绑定保持不变。') : input);
            const warning = note(''); warning.setAttribute('role','alert');
            const confirm = action(copyName ? '创建副本' : '确认导入',async () => {
                if (!stillHere(token) || !available()) return;
                confirm.disabled = true; warning.textContent = '';
                try {
                    let name;
                    try { name = importName(field.value,currentCatalog()); }
                    catch (e) { warning.textContent = e.message; return; }
                    let data;
                    if (copyName) {
                        if (!bookExists(copyName)) return;
                        try { data = await load(copyName); }
                        catch { warning.textContent = '原书读取失败，请重试。'; return; }
                        if (!stillHere(token) || !ready() || !bookExists(copyName)) return;
                        if (!data?.entries) { warning.textContent = '无法识别原书。'; return; }
                        importName(name,currentCatalog());
                    } else {
                        try { data = parseBook(input.value); }
                        catch (e) { warning.textContent = e.message; return; }
                    }
                    const file = new win.File([JSON.stringify(data)],name+'.json',{type:'application/json'});
                    input.value = '';
                    await native(() => { showGlobal(); return wi.importWorldInfo(file); })();
                } catch { warning.textContent = '导入未完成，请检查书名或内容。'; }
                finally { confirm.disabled = false; }
            },'import',copyName ? '创建副本' : '确认导入','pt-w-primary');
            area.append(warning,confirm);
        }
        const load = name => (wi?.loadWorldInfo ?? ctx().loadWorldInfo)(name);
        const stillHere = token => page === token && valid() && box.isConnected && !box.closest('[hidden]');
        function searchField(label, value, fn) {
            const wrap = element('label','pt-w-search');
            const input = element('input'); input.type = 'search'; input.value = value;
            input.placeholder = label; input.setAttribute('aria-label',label);
            input.addEventListener('input',() => fn(input.value));
            wrap.append(icon('search'),input); return wrap;
        }
        async function entries(name) {
            if (!available() || !bookExists(name)) return;
            const area = screen('查找条目',()=>details(name),name);
            const token = page;
            area.append(note('正在读取条目…'));
            let data;
            try { data = await load(name); } catch { /* omit native paths and errors */ }
            if (!stillHere(token)) return;
            const rows = Object.values(data?.entries || {}).filter(e=>Number.isSafeInteger(Number(e?.uid)) && e?.uid != null);
            if (!rows.length) { area.replaceChildren(note(data?.entries ? '没有条目，请在原书编辑器中新建。' : '未能读取世界书。')); return; }
            function fill(value, limit = 50) {
                const q = value.trim().toLocaleLowerCase();
                area.replaceChildren();
                let count = 0;
                for (const e of rows) {
                    const keys = names(e.key).join('、');
                    const title = String(e.comment || keys || '未命名条目');
                    if (q && !(title + ' ' + keys + ' ' + e.uid).toLocaleLowerCase().includes(q)) continue;
                    if (++count > limit) { area.append(action('继续加载',()=>{const y=area.scrollTop;fill(value,limit+50);area.scrollTop=y;},null,'继续加载')); break; }
                    area.append(line(title,'#' + e.uid + (e.disable ? ' · 已停用' : ''),'edit',native(async () => {
                        if (await wi.openWorldInfoEntry(name,Number(e.uid)) === false) notify('条目已变化，请重新选择。');
                    },()=>bookExists(name))));
                }
                if (!count) area.append(note('没有匹配的条目。'));
            }
            area.before(searchField('搜索条目名、关键词或编号','',q=>{fill(q);area.scrollTop=0;}));
            fill('');
        }
        function details(name) {
            const row = rows().find(x=>x.name===name);
            if (!row) return main();
            const area = screen('书籍操作',main);
            const title = element('strong','pt-w-long',name);
            area.append(title, note(row.labels.map(tag=>scopes.find(s=>s[0]===tag)[1]).join(' · ') || '本聊天未使用'));
            if (row.missing) area.append(note('原书文件不存在，请检查绑定或重新导入。'));
            else {
                area.append(line('编辑原书','编辑、增删条目、重命名和导出','edit',
                        supportedAction(wi?.openWorldInfoEditor,native(()=>wi.openWorldInfoEditor(name),()=>bookExists(name))),'global'),
                    line('定位条目','搜索并打开指定条目','search',wi?.openWorldInfoEntry ? ()=>void entries(name) : null,'chat'),
                    line('另存副本','以新名称导入，不改原书','copy',wi?.importWorldInfo ? ()=>form(name) : null,'character'),
                    note('修改原书会影响所有使用它的聊天。'));
            }
            for (const [scope,label,desc,glyph] of scopes) {
                if (row.labels.includes(scope) && !(scope === 'chat' && row.local))
                    area.append(line('管理' + label + '绑定',desc,glyph,openBinding[scope],scope));
            }
        }
        function rows() { return describeBooks(src,extra,muted); }
        function main() {
            const area = screen('世界书',back,session.chatId === session.name ? session.name : session.name + ' · ' + session.chatId,[
                action('导入与新建',imports,'import','导入','pt-w-import'),
                action('管理绑定',manage,'more'),
            ]);
            const tabs = element('div','pt-w-tabs'); tabs.setAttribute('role','group');
            const footer = element('div','pt-w-footer');
            const setTab = value => { tab = value; filter = ''; scroll = 0; main(); };
            const activeTab = action('本聊天',()=>setTab('current'));
            const libraryTab = action('全部书库',()=>setTab('library'));
            tabs.append(activeTab,libraryTab);
            activeTab.setAttribute('aria-pressed',String(tab==='current'));
            libraryTab.setAttribute('aria-pressed',String(tab==='library'));
            area.before(tabs);
            area.addEventListener('scroll',() => { if (area.isConnected) scroll=area.scrollTop; });
            function renderRow(row) {
                const { name, local, global, pinned, paused, missing, labels } = row;
                const el = element('div','pt-w-row');
                const entry = action('管理 ' + name,()=>details(name),null,'','pt-w-entry');
                entry.append(element('span','pt-w-name',name));
                const info = element('span','pt-w-tags');
                for (const [tag,label] of scopes) {
                    if (!labels.includes(tag) || tab==='current' && labels.length===1 && tag!=='chat') continue;
                    const tagNode = element('small','',tag==='chat' ? (local?'本聊天 · 附加':'本聊天 · 绑定') : label);
                    tagNode.dataset.tone=tag; info.append(tagNode);
                }
                if (missing || paused) info.append(element('small','pt-w-off',missing?'文件缺失':'本聊天已暂停'));
                if (info.childElementCount) entry.append(info);
                el.append(action('编辑 '+name,()=>details(name),'edit', '', 'pt-w-pencil'),entry);
                if (!pinned && supported && (!missing || local)) {
                    const verb = global ? (paused?'恢复':'暂停') : (local?'移出':'添加');
                    const change = action(verb+' '+name,()=>{
                        if (global) {
                            if (paused) muted.delete(name); else muted.add(name);
                            extra.delete(name);
                        } else {
                            if (local) extra.delete(name); else extra.add(name);
                            muted.delete(name);
                        }
                        const y = area.scrollTop;
                        fill(); area.scrollTop=y; scroll=area.scrollTop;
                    },null,verb,'pt-w-choice');
                    change.dataset.add = String(paused || (!local && !global));
                    el.append(change);
                }
                return el;
            }
            function fill() {
                const all = rows();
                const selected = all.filter(r=>r.active).length;
                activeTab.textContent='本聊天 · '+selected;
                libraryTab.textContent='全部书库 · '+catalog.size;
                area.replaceChildren(); footer.replaceChildren();
                if (tab === 'current') {
                    for (const [id,label,desc,glyph] of scopes) {
                        const books = all.filter(r=>r.labels[0]===id);
                        const header = action('管理'+label,openBinding[id],null,'','pt-w-group');
                        header.dataset.tone=id;
                        const tag = element('span','pt-w-scope',label); tag.prepend(icon(glyph));
                        const other=all.some(r=>r.labels.includes(id));
                        header.append(tag,element('small','',desc));
                        if (!other) header.append(element('span','pt-w-empty','未绑定'));
                        if (openBinding[id]) header.append(icon('next'));
                        area.append(header);
                        for (const r of books) area.append(renderRow(r));
                    }
                    area.append(action('从书库添加',()=>setTab('library'),'add','从书库添加','pt-w-browse'));
                } else {
                    const query=filter.trim().toLocaleLowerCase();
                    const match = all.filter(r=>!r.missing && r.name.toLocaleLowerCase().includes(query));
                    for (const r of match) area.append(renderRow(r));
                    if (!match.length) area.append(note(query?'没有匹配的世界书。':'书库为空，点右上角导入。'));
                }
                if (!supported) area.append(note('当前宿主仅支持原生绑定。'));
                footer.hidden=!dirty();
                if (dirty()) footer.append(action('撤销选择',resetDraft,'undo','撤销'),
                    action('应用到本聊天',()=>saveSelection(false),null,'应用到本聊天','pt-w-primary'));
            }
            if (tab==='library') {
                area.before(searchField('搜索书名',filter,value=>{filter=value;fill();area.scrollTop=0;scroll=0;}));
            }
            area.after(footer);fill();area.scrollTop=scroll;
        }
        picker.replaceChildren(box); main();
    }
    return { show, report:() => ({ supported, custom:!!read(current().key), last }) };
}
