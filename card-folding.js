// Two independent renderers can attach frames to the same <pre>. Never
// remove a frame, edit a message, or compare text across separate blocks.
const COPY = 'data-pt-folded-copy';
const WIDTH = '--pt-copy-width', LIMIT = '--pt-copy-max-height';
const STABLE_MS = 180, IDLE_MS = 420;
const WRAPPER = '.xiaobaix-iframe-wrapper';
const HOST = '.TH-render';
const FRAME = 'iframe[id^="TH-message--"]';
const CANDIDATE = [HOST, WRAPPER, FRAME, 'iframe.xiaobaix-iframe'].join(',');
const KINDS = ['optionsList', 'sscBody'];

function cardInside(frame) {
    try {
        const doc = frame?.contentDocument;
        if (!doc || doc.readyState !== 'complete') return null;
        const raw = doc.getElementById('rawData')?.textContent?.trim();
        if (!raw) return null;
        for (const kind of KINDS) {
            const panel = doc.getElementById(kind);
            if (!panel?.childElementCount) continue;
            const visible = panel.textContent?.trim();
            if (visible) return { kind, raw, visible };
        }
    } catch { /* sandboxed or cross-origin: show both */ }
    return null;
}

function previousWrapper(node) {
    let prev = node?.previousElementSibling;
    if (prev?.matches('.TH-collapse-code-block-button')) prev = prev.previousElementSibling;
    return prev?.matches(WRAPPER) ? prev : null;
}

export function inspectCards(message, visible) {
    const copies = new Set(), watch = new Set(), targets = new Map();
    let pairs = 0, ordinal = 0;
    for (const block of message.querySelectorAll(HOST)) {
        const slot = ordinal++;
        const sources = block.querySelectorAll(':scope > pre');
        const helpers = block.querySelectorAll(':scope > ' + FRAME);
        if (sources.length !== 1 || helpers.length !== 1) continue;
        const pre = sources[0], helper = helpers[0];
        if (!pre.querySelector('code')) continue;
        const wrappers = [previousWrapper(pre), previousWrapper(block)];
        if (!wrappers.some(Boolean)) continue;
        const kept = cardInside(helper);
        for (const [side,wrapper] of wrappers.entries()) {
            if (!wrapper) continue;
            const frames = wrapper.querySelectorAll(':scope > iframe.xiaobaix-iframe');
            if (frames.length !== 1 || wrapper.childElementCount !== 1) continue;
            pairs++;
            const other = cardInside(frames[0]);
            if (!kept || !other || kept.kind !== other.kind || kept.raw !== other.raw || kept.visible !== other.visible) continue;
            const frame = frames[0];
            watch.add(helper); watch.add(frame); watch.add(wrapper);
            if (!visible(helper) || !frame.offsetHeight || !wrapper.offsetWidth || !wrapper.offsetHeight) continue;
            if (!wrapper.hasAttribute(COPY) && (!visible(frame) || !visible(wrapper))) continue;
            copies.add(wrapper);
            targets.set(wrapper,{ helper, frame, pre, slot:slot + '-' + side, width:wrapper.offsetWidth, limit:helper.offsetHeight,
                sizes:[wrapper.offsetWidth,wrapper.offsetHeight,frame.offsetHeight,helper.offsetWidth,helper.offsetHeight].join('/') });
        }
    }
    return { pairs, copies, watch, targets };
}

export function installCardFolding({ host, doc, on, events, isOn, settings, save }) {
    const enabled = () => settings.foldDuplicateCards !== false;
    const tracked = new Map();
    const pending = new Set();
    const localIds = new WeakMap(), guards = new Map();
    let nextId = 0, quietUntil = 0, timerDue = 0;
    let touching = false, resumeOnRelease = false;
    const changes = { folds:0, restores:0, deferred:0, unstable:0, anchored:0 };
    // This key lives only for the current chat. Survive replacement of a frame
    // or wrapper in the same slot without retaining its contents or URL.
    function slotKey(msg, slot) {
        const index = msg.closest('.mes[mesid]')?.getAttribute('mesid');
        if (/^\d{1,7}$/.test(index)) return index + '/' + slot;
        if (!localIds.has(msg)) localIds.set(msg, ++nextId);
        return 'local-' + localIds.get(msg) + '/' + slot;
    }
    // Count load events without retaining frames, IDs, URLs, text or page contents.
    // A message can repeatedly replace its frame, so count both nodes and loads.
    const activity = new WeakMap(), frames = new WeakSet();
    const lastLoad = new WeakMap(), visibilityChecks = new WeakMap();
    const stats = { loads:0, nodes:0, scans:0, coalesced:0, busiest:null };
    let root = null, timer = null, disposed = false;
    const live = () => !disposed && isOn() && enabled();
    const visible = frame => {
        const style = host.getComputedStyle(frame);
        const box = frame.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && style.visibility === 'visible' && style.opacity !== '0';
    };
    const resize = host.ResizeObserver && new host.ResizeObserver(entries => {
        for (const entry of entries) schedule(entry.target);
    });
    function observe(node) {
        resize?.observe(node);
        // A renderer can change opacity/visibility without resizing. Watch
        // only the surviving helper, never every style mutation in the chat.
        if (!node.matches(FRAME)) return;
        const state = () => [node.hidden, node.className, node.style.visibility, node.style.opacity, node.style.display].join('/');
        let last = state();
        const check = new host.MutationObserver(() => {
            const current = state();
            if (current !== last) { last = current; schedule(node); }
        });
        check.observe(node, { attributes:true, attributeFilter:['class','style','hidden'] });
        visibilityChecks.set(node, check);
    }
    function unobserve(node) {
        resize?.unobserve(node);
        visibilityChecks.get(node)?.disconnect();
        visibilityChecks.delete(node);
    }
    function reveal(wrapper, target, unstable = false) {
        if (!wrapper.hasAttribute(COPY)) return;
        wrapper.removeAttribute(COPY);
        wrapper.style.removeProperty(WIDTH);
        wrapper.style.removeProperty(LIMIT);
        changes.restores++;
        if (!target) return;
        const now = host.performance.now(), previous = guards.get(target.key);
        // One renderer may park or replace a frame after a fold. Do not try
        // to hide the newly mounted replacement over and over again.
        const paused = unstable || previous?.paused || (previous && now - previous.at < 8000);
        if (paused && !previous?.paused) changes.unstable++;
        guards.set(target.key, { at:now, paused:!!paused });
        if (guards.size > 256) guards.delete(guards.keys().next().value);
    }
    function restore(msg, showing) {
        const result = tracked.get(msg);
        if (!result) return;
        for (const [wrapper,target] of result.targets) {
            if (!wrapper.hasAttribute(COPY)) continue;
            if (showing) showing.push([wrapper,target]);
            else reveal(wrapper,target,!msg.isConnected);
        }
        for (const node of result.watch) unobserve(node);
        tracked.delete(msg);
    }
    function interaction(event) {
        // Scroll and touch handlers never read layout or modify a message.
        if (event.type === 'touchstart' || event.type === 'touchmove') touching = true;
        quietUntil = host.performance.now() + IDLE_MS;
    }
    function release(event) {
        if (!touching || event.touches?.length || (event.type === 'blur' && event.target !== host)) return;
        touching = false;
        quietUntil = host.performance.now() + IDLE_MS;
        if (resumeOnRelease) { resumeOnRelease = false; wake(0); }
    }
    function wake(delay) {
        const now = host.performance.now(), due = Math.max(now + delay, quietUntil);
        if (timer !== null && timerDue <= due) return;
        if (timer !== null) host.clearTimeout(timer);
        timerDue = due;
        timer = host.setTimeout(flush, Math.max(1, Math.ceil(due - now)));
    }
    function applyChanges(list, showing) {
        if (!list.length && !showing.length) return;
        if (!root?.isConnected) {
            for (const item of showing) reveal(...item);
            return;
        }
        const top = root.getBoundingClientRect().top + root.clientTop;
        let anchor = null, before = -Infinity;
        // Account for a copy above the viewport. Measure the same surviving
        // element again so native scroll anchoring is never applied twice.
        for (const [wrapper,target] of [...list,...showing]) {
            if (!root.contains(target.helper) || !target.helper.offsetHeight) continue;
            const y = target.helper.getBoundingClientRect().top;
            const edge = wrapper.hasAttribute(COPY) ? y : wrapper.getBoundingClientRect().bottom;
            if (edge > top) continue;
            if (y > before) { anchor = target.helper; before = y; }
        }
        for (const item of showing) reveal(...item);
        for (const [wrapper,target] of list) {
            if (guards.get(target.key)?.paused || !root.contains(wrapper) || !root.contains(target.helper)) continue;
            wrapper.style.setProperty(WIDTH, target.width + 'px');
            wrapper.style.setProperty(LIMIT, target.limit + 'px');
            wrapper.setAttribute(COPY, '');
            changes.folds++;
        }
        if (anchor?.isConnected) {
            const delta = anchor.getBoundingClientRect().top - before;
            if (Math.abs(delta) > 1 && Number.isFinite(delta)) {
                root.scrollBy({ top:delta, behavior:'instant' });
                changes.anchored++;
            }
        }
    }
    function flush() {
        timer = null;
        if (!live()) return;
        if (touching) { resumeOnRelease = true; changes.deferred++; return; }
        if (host.performance.now() < quietUntil) { changes.deferred++; wake(0); return; }
        const deferred = [], ready = [], showing = [];
        for (const msg of tracked.keys()) if (!root?.contains(msg)) restore(msg);
        for (const msg of pending) {
            pending.delete(msg);
            if (!root?.contains(msg)) continue;
            const active = activity.get(msg);
            if (active) {
                const now = host.performance.now();
                if (active.loads > 5 && now - active.start < 1000 && now - active.scan < 250) {
                    stats.coalesced++;
                    // Only defer our own comparison. Never block the original load.
                    wake(250 - (now - active.scan));
                    deferred.push(msg);
                    continue;
                }
                active.scan = now;
            }
            const old = tracked.get(msg);
            stats.scans++;
            const next = inspectCards(msg, visible);
            for (const [wrapper,target] of old?.targets ?? []) {
                const current = next.targets.get(wrapper);
                if (!current || current.frame !== target.frame || current.helper !== target.helper || current.pre !== target.pre) {
                    const replaced = !wrapper.isConnected || !target.frame.isConnected || !target.helper.isConnected
                        || !wrapper.offsetHeight || !target.frame.offsetHeight || !!current;
                    if (wrapper.hasAttribute(COPY)) showing.push([wrapper,target,replaced]);
                }
            }
            const now = host.performance.now();
            let remaining = Infinity;
            for (const [wrapper,target] of next.targets) {
                target.key = slotKey(msg,target.slot);
                const previous = old?.targets.get(wrapper);
                if (wrapper.hasAttribute(COPY)) {
                    // An absolute box can still extend the scrollable end of a chat.
                    if (previous?.limit !== target.limit) wrapper.style.setProperty(LIMIT, target.limit + 'px');
                    continue;
                }
                if (guards.get(target.key)?.paused) continue;
                const stable = previous?.frame === target.frame && previous.helper === target.helper
                    && previous.pre === target.pre && previous.sizes === target.sizes;
                target.since = stable ? Math.max(previous.since ?? now,
                    lastLoad.get(target.frame) ?? 0, lastLoad.get(target.helper) ?? 0) : now;
                const wait = target.since + STABLE_MS - now;
                if (wait > 0) remaining = Math.min(remaining,wait);
                else ready.push([wrapper,target]);
            }
            if (remaining !== Infinity) { deferred.push(msg); wake(remaining); }
            for (const frame of old?.watch ?? []) if (!next.watch.has(frame)) unobserve(frame);
            for (const frame of next.watch) if (!old?.watch.has(frame)) observe(frame);
            if (next.pairs) tracked.set(msg, next);
            else tracked.delete(msg);
        }
        for (const msg of deferred) pending.add(msg);
        applyChanges(ready, showing);
    }
    function schedule(node) {
        if (!live()) return;
        const msg = node?.closest?.('.mes_text');
        if (msg) pending.add(msg);
        wake(40);
    }
    // No token-by-token text scan, no polling, no cross-window messaging.
    const observer = new host.MutationObserver(records => {
        for (const record of records) {
            if (record.target.matches?.(HOST + ',' + WRAPPER)) schedule(record.target);
            for (const node of record.addedNodes) {
                if (node.nodeType !== 1) continue;
                if (node.matches(CANDIDATE)) schedule(node);
                else for (const child of node.querySelectorAll(CANDIDATE)) schedule(child);
            }
            if (!tracked.size || !record.removedNodes.length) continue;
            for (const node of record.removedNodes) {
                if (node.nodeType === 1 && (node.matches(CANDIDATE) || node.querySelector(CANDIDATE))) {
                    schedule(record.target); break;
                }
            }
        }
    });
    const loaded = event => {
        const frame = event.target;
        if (!live() || !frame?.matches?.('iframe')) return;
        const msg = frame.closest('.mes_text');
        if (!msg) return;
        const now = host.performance.now();
        let entry = activity.get(msg);
        if (!entry || now - entry.start >= 1000) {
            entry = { start:now, loads:0, scan:entry?.scan ?? -Infinity, seen:new WeakSet(), nodes:0, helper:0, xiaobai:0, other:0 };
            activity.set(msg,entry);
        }
        if (!frames.has(frame)) { frames.add(frame); stats.nodes++; }
        if (!entry.seen.has(frame)) { entry.seen.add(frame); entry.nodes++; }
        const kind = frame.matches(FRAME) ? 'helper' : frame.matches('.xiaobaix-iframe') ? 'xiaobai' : 'other';
        entry[kind]++; entry.loads++; stats.loads++;
        if (entry.loads >= (stats.busiest?.loads ?? 0)) {
            const index = msg.closest('.mes[mesid]')?.getAttribute('mesid');
            stats.busiest = { at:Date.now(), windowMs:1000, message:/^\d{1,7}$/.test(index) ? Number(index) : null,
                loads:entry.loads, nodes:entry.nodes, helper:entry.helper, xiaobai:entry.xiaobai, other:entry.other };
        }
        if (kind !== 'other') { lastLoad.set(frame, now); schedule(msg); }
    };
    const inputs = ['scroll','wheel','touchstart','touchmove'];
    const releases = ['touchend','touchcancel','blur'];
    function reset(keepPosition = false) {
        observer.disconnect(); resize?.disconnect();
        root?.removeEventListener('load', loaded, true);
        for (const name of inputs) root?.removeEventListener(name, interaction, true);
        for (const name of releases) host.removeEventListener(name, release, true);
        touching = resumeOnRelease = false;
        const showing = keepPosition ? [] : null;
        for (const msg of tracked.keys()) restore(msg, showing);
        if (showing) applyChanges([], showing);
        if (timer !== null) host.clearTimeout(timer);
        pending.clear(); guards.clear(); quietUntil = timerDue = 0; timer = null; root = null;
    }
    function attach() {
        const chat = doc.getElementById('chat');
        if (!live() || root !== chat) reset();
        if (!live() || !chat) return;
        if (!root) {
            root = chat;
            root.addEventListener('load', loaded, true);
            for (const name of inputs) root.addEventListener(name, interaction, {capture:true, passive:true});
            for (const name of releases) host.addEventListener(name, release, {capture:true, passive:true});
            observer.observe(root, { childList:true, subtree:true });
        }
        for (const block of root.querySelectorAll(HOST)) schedule(block);
    }
    function report() {
        let pairs = 0, matches = 0, folded = 0;
        for (const entry of tracked.values()) {
            pairs += entry.pairs; matches += entry.copies.size;
            for (const wrapper of entry.copies) if (wrapper.hasAttribute(COPY)) folded++;
        }
        const paused = [...guards.values()].filter(v => v.paused).length;
        return { enabled:enabled(), pairs, matches, folded, paused, changes:{...changes}, frameLoads:{ ...stats, busiest:stats.busiest && { ...stats.busiest } } };
    }
    on(events.APP_READY, attach);
    on(events.CHAT_CHANGED, () => { reset(); attach(); });
    on(events.GENERATION_ENDED, attach);
    host.addEventListener('pt-parallel-enabled', attach);
    attach();
    return {
        enabled, report,
        toggle() {
            settings.foldDuplicateCards = !enabled();
            save(); reset(true); attach();
        },
        summary() {
            if (!enabled()) return '保留所有渲染结果，已停止检查重复卡片。';
            const { folded, paused } = report();
            return '停稳后自动折叠，已折叠 ' + folded + ' 份重复卡片。'
                + (paused ? '有 ' + paused + ' 组反复变化，已暂时保留两份。' : '');
        },
        dispose() {
            disposed = true;
            host.removeEventListener('pt-parallel-enabled', attach);
            reset();
        },
    };
}
