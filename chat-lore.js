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
        const valid = () => isOn() && active(key) && read(key) === original;
        const ready = () => {
            if (!valid()) { close(); notify('对话或设置已变化，请重新打开世界书管理。'); return false; }
            if (busy(key)) { notify('请等当前对话完成生成和保存后再调整。'); return false; }
            return true;
        };
        const box = element('div', 'pt-books');
        const header = element('div', 'pt-row');
        header.append(element('strong', '', '世界书管理'), button('返回', () => close()));
        const intro = element('div', 'pt-book-intro');
        intro.append(element('strong', '', session.name), element('div', 'pt-book-sub', session.chatId));
        const tip = message => element('p', 'pt-book-note', message);
        const actions = element('div', 'pt-book-actions');
        const list = element('div', 'pt-book-list');
        const search = element('input', 'pt-book-search');
        search.type = 'search'; search.placeholder = '搜索世界书'; search.setAttribute('aria-label', search.placeholder);
        const footer = element('div', 'pt-book-footer');
        const count = element('span', 'pt-book-count');
        let dirty = false;
        function store(reset) {
            if (!ready()) return;
            const next = reset ? null : { extra:[...extra], muted:[...muted] };
            if (next && !supported) return;
            const available = new Set(sources(ctx(), wi).catalog);
            if (next && next.extra.some(n => !available.has(n))) {
                notify('有附加书已不存在，请取消勾选或恢复自动。'); return;
            }
            const map = { ...settings.chatLoreSelections };
            if (!next || (!next.extra.length && !next.muted.length)) delete map[key];
            else map[key] = next;
            const old = settings.chatLoreSelections;
            try { settings.chatLoreSelections = map; save(); }
            catch { settings.chatLoreSelections = old; notify('设置保存失败，请重试。'); return; }
            refresh(); close();
            notify(map[key] ? '选择仅用于这份对话，从下次生成生效。' : '已恢复自动关联，原有绑定保持不变。');
        }
        const accept = button('应用到本对话', () => store(false));
        accept.classList.add('pt-book-apply');
        const auto = button('恢复自动', () => store(true));
        footer.append(count, auto, accept);
        function update() {
            const plan = planBooks(src, { extra:[...extra], muted:[...muted] });
            count.textContent = '附加 ' + plan.extra.length + ' · 暂停 ' + plan.muted.length;
            accept.disabled = !supported || !dirty;
            auto.disabled = !original && !dirty;
        }
        const native = callback => async () => {
            if (dirty) { notify('有未应用的选择，请先应用或返回。'); return; }
            if (!ready()) return;
            close(true);
            try { await callback(); } catch { notify('酒馆未能打开这项功能，请从原生世界书面板操作。'); }
        };
        const openGlobal = () => {
            const drawer = doc.querySelector('#WorldInfo');
            if (!drawer?.getClientRects().length) doc.getElementById('WIDrawerIcon')?.click();
        };
        if (doc.getElementById('WIDrawerIcon')) actions.append(button('全局管理', native(openGlobal)));
        if (wi?.assignLorebookToChat) actions.append(button('绑定或解绑', native(() => wi.assignLorebookToChat({ shiftKey:true }))));
        if (doc.getElementById('world_create_button')) actions.append(button('新建书', native(() => {
            openGlobal(); doc.getElementById('world_create_button').click();
        })));
        function fill() {
            list.replaceChildren();
            const query = search.value.trim().toLocaleLowerCase();
            const all = new Set([...src.bound, ...src.global, ...extra, ...src.catalog]);
            for (const name of all) {
                if (query && !name.toLocaleLowerCase().includes(query)) continue;
                const global = src.global.includes(name), bound = src.bound.has(name);
                const row = element('div','pt-book-line');
                const label = element('label','pt-book-label');
                const check = element('input'); check.type = 'checkbox';
                check.checked = bound || (global ? !muted.has(name) : extra.has(name));
                check.disabled = bound || !supported || (!catalog.has(name) && !extra.has(name));
                const badges = [];
                if (src.chat.includes(name)) badges.push('本聊天');
                if (src.character.includes(name)) badges.push('角色');
                if (src.persona.includes(name)) badges.push('用户角色');
                if (global) badges.push('全局');
                const hint = element('span','pt-book-sub');
                const mark = () => {
                    hint.textContent = !catalog.has(name) ? '未找到文件' :
                        (badges.join(' · ') || (check.checked ? '仅本对话' : '可附加')) +
                        (bound ? ' · 自动' : global && !check.checked ? ' · 本对话暂停' : '');
                };
                check.addEventListener('change', () => {
                    if (global) {
                        if (check.checked) muted.delete(name); else muted.add(name);
                        extra.delete(name);
                    } else {
                        if (check.checked) extra.add(name); else extra.delete(name);
                        muted.delete(name);
                    }
                    dirty = true; mark(); update();
                });
                mark();
                const title = element('span','pt-book-title', name);
                title.append(hint); label.append(check, title); row.append(label);
                if (catalog.has(name) && wi?.openWorldInfoEditor) row.append(button('编辑', native(() => {
                    if (!sources(ctx(), wi).catalog.includes(name)) { notify('该书已移除或改名，请重新选择。'); return; }
                    wi.openWorldInfoEditor(name);
                }), '编辑 ' + name));
                list.append(row);
            }
            if (!list.childElementCount) list.append(tip('没有找到可用的世界书。'));
        }
        search.addEventListener('input', fill);
        box.append(header, intro, actions, tip('角色书和聊天书自动跟随。勾选可附加多本书，取消全局书只在本对话暂停。'));
        box.append(tip('编辑会修改共享的原书。新建后请回来绑定或勾选。恢复自动仅清除本对话的手动选择。'));
        if (!supported) box.append(tip('当前宿主不支持附加选择，继续使用原生绑定。'));
        if (src.chat.length === 0) box.append(tip('本聊天尚未单独绑定世界书。'));
        box.append(search, list, footer);
        picker.replaceChildren(box); fill(); update();
    }
    return { show, report:() => ({ supported, custom:!!read(current().key), last }) };
}
