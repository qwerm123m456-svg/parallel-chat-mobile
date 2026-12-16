// Two independent renderers can attach frames to the same <pre>. Never
// remove a frame, edit a message, or compare text across separate blocks.
const COPY = 'data-pt-card-copy';
const WRAPPER = '.xiaobaix-iframe-wrapper';
const HOST = '.TH-render';
const FRAME = 'iframe[id^="TH-message--"]';
const CANDIDATE = HOST + ',' + WRAPPER + ',iframe';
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
    const copies = new Set(), watch = new Set();
    let pairs = 0;
    for (const block of message.querySelectorAll(HOST)) {
        const sources = block.querySelectorAll(':scope > pre');
        const helpers = block.querySelectorAll(':scope > ' + FRAME);
        if (sources.length !== 1 || helpers.length !== 1) continue;
        const pre = sources[0], helper = helpers[0];
        if (!pre.querySelector('code')) continue;
        const wrappers = [previousWrapper(pre), previousWrapper(block)].filter(Boolean);
        if (!wrappers.length) continue;
        const kept = cardInside(helper);
        for (const wrapper of wrappers) {
            const frames = wrapper.querySelectorAll(':scope > iframe.xiaobaix-iframe');
            if (frames.length !== 1 || wrapper.childElementCount !== 1) continue;
            pairs++;
            const other = cardInside(frames[0]);
            if (!kept || !other || kept.kind !== other.kind || kept.raw !== other.raw || kept.visible !== other.visible) continue;
            watch.add(helper);
            if (visible(helper)) copies.add(wrapper);
        }
    }
    return { pairs, copies, watch };
}

export function installCardFolding({ host, doc, on, events, isOn, settings, save }) {
    const enabled = () => settings.foldDuplicateCards !== false;
    const tracked = new Map();
    const pending = new Set();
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
    function restore(msg) {
        const result = tracked.get(msg);
        if (!result) return;
        for (const wrapper of result.copies) wrapper.removeAttribute(COPY);
        for (const frame of result.watch) resize?.unobserve(frame);
        tracked.delete(msg);
    }
    function flush() {
        timer = null;
        if (!live()) return;
        for (const msg of tracked.keys()) if (!root?.contains(msg)) restore(msg);
        for (const msg of pending) {
            if (!root?.contains(msg)) continue;
            const old = tracked.get(msg);
            const next = inspectCards(msg, visible);
            for (const wrapper of old?.copies ?? []) if (!next.copies.has(wrapper)) wrapper.removeAttribute(COPY);
            for (const wrapper of next.copies) if (!wrapper.hasAttribute(COPY)) wrapper.setAttribute(COPY, '');
            for (const frame of old?.watch ?? []) if (!next.watch.has(frame)) resize?.unobserve(frame);
            for (const frame of next.watch) if (!old?.watch.has(frame)) resize?.observe(frame);
            if (next.pairs) tracked.set(msg, next);
            else tracked.delete(msg);
        }
        pending.clear();
    }
    function schedule(node) {
        if (!live()) return;
        const msg = node?.closest?.('.mes_text');
        if (msg) pending.add(msg);
        if (timer == null) timer = host.setTimeout(flush, 40);
    }
    // No token-by-token text scan, no polling, no cross-window messaging.
    const observer = new host.MutationObserver(records => {
        for (const record of records) {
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
    const loaded = event => { if (event.target?.matches?.('iframe')) schedule(event.target); };
    function reset() {
        observer.disconnect(); resize?.disconnect();
        root?.removeEventListener('load', loaded, true);
        for (const msg of tracked.keys()) restore(msg);
        if (timer !== null) host.clearTimeout(timer);
        pending.clear(); timer = null; root = null;
    }
    function attach() {
        const chat = doc.getElementById('chat');
        if (!live() || root !== chat) reset();
        if (!live() || !chat) return;
        if (!root) {
            root = chat;
            root.addEventListener('load', loaded, true);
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
        return { enabled:enabled(), pairs, matches, folded };
    }
    on(events.APP_READY, attach);
    on(events.CHAT_CHANGED, attach);
    on(events.GENERATION_ENDED, attach);
    host.addEventListener('pt-parallel-enabled', attach);
    attach();
    return {
        enabled, report,
        toggle() {
            settings.foldDuplicateCards = !enabled();
            save(); reset(); attach();
        },
        summary() {
            if (!enabled()) return '保留所有渲染结果，已停止检查重复卡片。';
            const { pairs, folded } = report();
            return '当前页面有 ' + pairs + ' 组双重渲染，已折叠 ' + folded + ' 份相同卡片。原消息保持不变。';
        },
        dispose() {
            disposed = true;
            host.removeEventListener('pt-parallel-enabled', attach);
            reset();
        },
    };
}
