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

// Only observe known card fields. A renderer can populate them after load
// without resizing the outer frame. Do not retain text in the tracked state.
function cardInside(frame, fields) {
    try {
        const doc = frame.contentDocument;
        if (!doc) return { issue:'unreadable' };
        if (doc.readyState !== 'complete') return { issue:'waiting' };
        const source = doc.getElementById('rawData');
        const raw = source?.textContent?.trim();
        if (source) fields.add(source);
        for (const kind of KINDS) {
            const panel = doc.getElementById(kind);
            if (!panel) continue;
            fields.add(panel);
            const visible = panel.childElementCount && panel.textContent?.trim();
            if (raw && visible) return { kind, raw, visible };
            return { issue:'waiting' };
        }
        return { issue:source ? 'waiting' : 'unsupported' };
    } catch { return { issue:'unreadable' }; }
}

function placeholder(node) {
    return node?.hasAttribute('inert') && node.getAttribute('aria-hidden') === 'true'
        && Number(node.dataset.ttRuntimePlaceholderHeight) > 0 && Number(node.dataset.ttRuntimeIframeHeight) > 0;
}

function emptyIssues() {
    return { waiting:0, unreadable:0, unsupported:0, different:0, invisible:0, placeholder:0 };
}

function previousWrapper(node) {
    let prev = node?.previousElementSibling;
    if (prev?.matches('.TH-collapse-code-block-button')) prev = prev.previousElementSibling;
    return prev?.matches(WRAPPER) ? prev : null;
}

export function inspectCards(message, visible) {
    const copies = new Set(), watch = new Set(), targets = new Map(), fields = new Set();
    const issues = emptyIssues();
    let pairs = 0, ordinal = 0;
    for (const block of message.querySelectorAll(HOST)) {
        const slot = ordinal++;
        const sources = block.querySelectorAll(':scope > pre');
        const helpers = block.querySelectorAll(':scope > ' + FRAME);
        if (sources.length !== 1) continue;
        const pre = sources[0], helper = helpers[0];
        if (!pre.querySelector('code')) continue;
        const wrappers = [previousWrapper(pre), previousWrapper(block)];
        if (!wrappers.some(Boolean)) continue;
        if (placeholder(block)) { issues.placeholder++; continue; }
        if (helpers.length !== 1) continue;
        const kept = cardInside(helper,fields);
        for (const [side,wrapper] of wrappers.entries()) {
            if (!wrapper) continue;
            if (placeholder(wrapper)) { issues.placeholder++; continue; }
            const frames = wrapper.querySelectorAll(':scope > iframe.xiaobaix-iframe');
            if (frames.length !== 1 || wrapper.childElementCount !== 1) continue;
            pairs++;
            const frame = frames[0], other = cardInside(frame,fields);
            if (kept.issue || other.issue) { issues[kept.issue || other.issue]++; continue; }
            if (kept.kind !== other.kind || kept.raw !== other.raw || kept.visible !== other.visible) {
                issues.different++; continue;
            }
            watch.add(helper); watch.add(frame); watch.add(wrapper);
            if (!visible(helper) || !frame.offsetHeight || !wrapper.offsetWidth || !wrapper.offsetHeight
                || (!wrapper.hasAttribute(COPY) && (!visible(frame) || !visible(wrapper)))) {
                issues.invisible++; continue;
            }
            copies.add(wrapper);
            targets.set(wrapper,{ helper, frame, pre, slot:slot + '-' + side, width:wrapper.offsetWidth, limit:helper.offsetHeight,
                sizes:[wrapper.offsetWidth,wrapper.offsetHeight,frame.offsetHeight,helper.offsetWidth,helper.offsetHeight].join('/') });
        }
    }
    const helpers = message.querySelectorAll(FRAME).length;
    const boxes = message.querySelectorAll('iframe.xiaobaix-iframe').length;
    return { pairs, copies, watch, fields, targets, issues, helpers, boxes };
}

export function installCardFolding({ host, doc, on, events, isOn, settings, save }) {
    const enabled = () => settings.foldDuplicateCards !== false;
    const tracked = new Map();
    const pending = new Set();
    const localIds = new WeakMap(), guards = new Map();
    let nextId = 0, gesture = 0, quietUntil = 0, timerDue = 0;
    let touching = false, resumeOnRelease = false;
    const changes = { folds:0, restores:0, deferred:0, unstable:0, anchored:0, parked:0, rechecked:0 };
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
    function trackFields(msg, old, next) {
        if (old && old.fields.size === next.fields.size && [...old.fields].every(field => next.fields.has(field))) {
            next.observer = old.observer;
            return;
        }
        old?.observer?.disconnect();
        if (!next.fields.size) return;
        next.observer = new host.MutationObserver(() => schedule(msg));
        for (const field of next.fields) {
            next.observer.observe(field,{ subtree:true, childList:true, characterData:true });
        }
    }
    function reveal(wrapper, target, unstable = false) {
        if (!wrapper.hasAttribute(COPY)) return;
        wrapper.removeAttribute(COPY);
        wrapper.style.removeProperty(WIDTH);
        wrapper.style.removeProperty(LIMIT);
        changes.restores++;
        if (!target) return;
        const now = host.performance.now(), previous = guards.get(target.key);
        // An actual user gesture can bring another lease into view. Scroll
        // events from layout or our own compensation must not reset the guard.
        const paused = unstable || previous?.paused || (previous?.gesture === gesture && now - previous.at < 8000);
        if (paused && !previous?.paused) changes.unstable++;
        guards.set(target.key, { at:now, gesture, paused:!!paused });
        if (guards.size > 256) guards.delete(guards.keys().next().value);
    }
    function restore(msg, showing) {
        const result = tracked.get(msg);
        if (!result) return;
        for (const [wrapper,target] of result.targets) {
            if (!wrapper.hasAttribute(COPY)) continue;
            if (showing) showing.push([wrapper,target]);
            else reveal(wrapper,target);
        }
        result.observer?.disconnect();
        for (const node of result.watch) unobserve(node);
        tracked.delete(msg);
    }
    function interaction(event) {
        // Scroll and touch handlers never read layout or modify a message.
        if (event.type === 'touchstart' || event.type === 'wheel') gesture++;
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
            const keeper = target.helper?.isConnected ? target.helper : target.pre.closest(HOST);
            if (!root.contains(keeper) || !keeper.offsetHeight || !root.contains(wrapper)) continue;
            const y = keeper.getBoundingClientRect().top;
            const edge = wrapper.hasAttribute(COPY) ? y : wrapper.getBoundingClientRect().bottom;
            if (edge > top) continue;
            if (y > before) { anchor = keeper; before = y; }
        }
        for (const item of showing) reveal(...item);
        for (const [wrapper,target] of list) {
            if (guards.get(target.key)?.paused || !root.contains(wrapper) || !root.contains(target.helper)) continue;
            wrapper.style.setProperty(WIDTH, target.width + 'px');
            wrapper.style.setProperty(LIMIT, target.limit + 'px');
            target.gesture = gesture;
            wrapper.setAttribute(COPY, '');
            changes.folds++;
        }
        // Check the loaded CSS once per new fold, not on every panel tick.
        for (const [wrapper,target] of list) {
            if (!wrapper.hasAttribute(COPY)) continue;
            const style = host.getComputedStyle(wrapper);
            target.styleMissing = style.visibility !== 'hidden' || style.position !== 'absolute';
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
                if (!wrapper.hasAttribute(COPY)) continue;
                const current = next.targets.get(wrapper);
                if (current) {
                    // Replacing one or both frames during a drag is normal. The
                    // *new* pair just passed the full content and visibility test.
                    if (current.frame !== target.frame || current.helper !== target.helper) changes.rechecked++;
                    current.gesture = target.gesture;
                    current.styleMissing = target.styleMissing;
                    continue;
                }
                const block = target.pre.closest(HOST);
                const sameSource = msg.contains(target.pre) && block
                    && (previousWrapper(target.pre) === wrapper || previousWrapper(block) === wrapper);
                if (sameSource && placeholder(wrapper) && !wrapper.childElementCount) {
                    // This empty spacer belongs to an already folded copy. Giving
                    // it its full height again would insert a blank card above the
                    // reader. Never carry detached frames or documents forward.
                    if (!target.parked) changes.parked++;
                    next.targets.set(wrapper,{ ...target, parked:true, helper:null, frame:null });
                    continue;
                }
                // If the keeper disappears, show the other live card. A single
                // managed release or message recycle must not poison this slot.
                const managed = target.parked || placeholder(block) || placeholder(wrapper);
                const hasReplacement = sameSource && wrapper.querySelector(':scope > iframe.xiaobaix-iframe')
                    && block.querySelector(':scope > ' + FRAME);
                const forced = !managed && sameSource && target.gesture === gesture
                    && (!hasReplacement || (target.frame?.isConnected && (!wrapper.offsetHeight || !target.frame.offsetHeight)));
                showing.push([wrapper,target,forced]);
            }
            const now = host.performance.now();
            let remaining = Infinity;
            for (const [wrapper,target] of next.targets) {
                if (target.parked) continue;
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
            if (!next.pairs) next.fields.clear();
            trackFields(msg, old, next);
            if (next.helpers || next.boxes || next.targets.size || next.issues.placeholder) tracked.set(msg, next);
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
        pending.clear(); guards.clear(); gesture = quietUntil = timerDue = 0; timer = null; root = null;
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
        for (const block of root.querySelectorAll(HOST + ',' + WRAPPER)) schedule(block);
    }
    function report() {
        let pairs = 0, matches = 0, folded = 0, styleMissing = 0, helpers = 0, boxes = 0;
        const issues = emptyIssues();
        for (const entry of tracked.values()) {
            pairs += entry.pairs; matches += entry.copies.size;
            helpers += entry.helpers; boxes += entry.boxes;
            for (const key of Object.keys(issues)) issues[key] += entry.issues[key];
            for (const wrapper of entry.copies) {
                const target = entry.targets.get(wrapper);
                if (!wrapper.hasAttribute(COPY) || !target.frame?.isConnected || !target.helper?.isConnected) continue;
                if (target.styleMissing) styleMissing++;
                else folded++;
            }
        }
        const paused = [...guards.values()].filter(v => v.paused).length;
        return { enabled:enabled(), pairs, matches, folded, paused, styleMissing, issues, helpers, boxes, changes:{...changes}, frameLoads:{ ...stats, busiest:stats.busiest && { ...stats.busiest } } };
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
            const { pairs, matches, folded, paused, issues, styleMissing, helpers, boxes } = report();
            let note = '';
            if (styleMissing) note = '折叠样式未生效。';
            else if (paused) note = '有 ' + paused + ' 组反复变化，已暂时保留两份。';
            else if (matches > folded || pending.size) note = '正在等滑动或卡片加载结束。';
            else if (issues.waiting || issues.placeholder) note = '部分卡片还在加载或占位。';
            else if (issues.different) note = '内容不同的卡片已保留。';
            else if (issues.unreadable) note = '部分卡片无法读取。';
            else if (issues.invisible) note = '部分卡片尚不可见。';
            else if (!pairs) note = '未找到同一代码块的两份卡片（助手 ' + helpers + '，小白 X ' + boxes + '）。';
            else if (!folded && issues.unsupported) note = '未识别出行动选项或场景特写。';
            return '已折叠 ' + folded + ' 份重复卡片。' + note;
        },
        dispose() {
            disposed = true;
            host.removeEventListener('pt-parallel-enabled', attach);
            reset();
        },
    };
}
