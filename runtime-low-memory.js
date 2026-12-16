/* 并行对话 0.8.15 — 低内存单页面后台生成（基于 0.6.8-r7）。
 *
 * 不再为每个会话启动第二个酒馆页面（iframe）。切换对话时，只把正在进行的
 * 生成请求留在后台继续接收；切回该对话后，由酒馆原生流程把保存下来的响应
 * 重新走一遍（正则、变量脚本、保存都是原生逻辑）。不自行拼接提示词，不直接
 * 写聊天文件，不保存 API 密钥。
 */
const VERSION = '0.8.15';
const KEY = '__PARALLEL_TAVERN_V2__';
const MAX_SESSIONS = 3;
const STORE = 'parallel-tavern.jobs.v1';
const ARCHIVE = STORE + '.archived.v1';
const DIAGNOSTIC_ARCHIVE = STORE + '.diagnostic-history.v1';
const STORE_LIMIT = 1500000;
const GEN_URL = /\/api\/(?:backends\/(?:chat-completions|text-completions|kobold)\/generate|novelai\/generate(?:-stream)?)(?:[?#]|$)/;
const TYPES = ['normal', 'regenerate', 'swipe', 'continue'];
const NULL_BODY = [101, 204, 205, 304];

// ---------------------------------------------------------------------------
// 响应解析：用于面板预览、复制文本及完整性判断；不伪造接口响应。
// 正常切回时直接回放原始字节，由酒馆自己解析。
// ---------------------------------------------------------------------------
const asText = value => typeof value === 'string' ? value
    : Array.isArray(value) ? value.map(part => typeof part === 'string' ? part : (part?.type === 'text' || part?.text) && !part.thought ? part.text || '' : '').join('') : '';
function pick(data, out) {
    if (!data || typeof data !== 'object') return;
    const choice = data.choices?.[0];
    const parts = data.candidates?.[0]?.content?.parts;
    out.text += asText(choice?.delta?.content ?? choice?.message?.content ?? choice?.text)
        || (typeof data.delta?.text === 'string' ? data.delta.text : '')
        || (Array.isArray(parts) ? parts.filter(p => !p.thought).map(p => p.text || '').join('') : '')
        || (Array.isArray(data.content) ? data.content.filter(p => p?.type === 'text').map(p => p.text || '').join('') : '')
        || asText(data.results?.[0]?.text ?? data.token ?? data.output ?? data.response ?? (typeof data.content === 'string' ? data.content : ''))
        || (typeof data.text === 'string' ? data.text : '');
    out.reasoning += asText(choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? choice?.message?.reasoning_content ?? choice?.message?.reasoning)
        || (typeof data.delta?.thinking === 'string' ? data.delta.thinking : '')
        || (Array.isArray(parts) ? parts.filter(p => p.thought).map(p => p.text || '').join('') : '');
}
// Pure, conservative structural checks; do not turn an incomplete response into success.
// Read each frame once. Only export counters and fixed categories, never arbitrary provider strings.
function inspectCompletionEvidence(body) {
    const out = { format:'unknown', frames:0, invalidFrames:0, finishReasons:[], toolFrames:0, doneMarker:false, toolOnlyTerminal:false, limited:false };
    if (typeof body !== 'string' || !body.trim()) return out;
    if (body.length > 4000000) { out.limited = true; return out; }
    const known = new Set(['stop','length','tool_calls','function_call','content_filter','end_turn','max_tokens','tool_use','stop_sequence','completed','failed','incomplete','cancelled']);
    const reasons = new Set();
    let hasText = false, hasRefusal = false, hasError = false, hostError = false, incomplete = false;
    let knownStream = false, terminal = false, chatDelta = false, primaryFinished = false;
    // Observe only the host's single declared output envelope. Never run the tool,
    // put its arguments in diagnostics or use its string to render/replay a reply.
    let envelope = true, named = false, toolIndex = null, argumentsText = '';
    const observeEnvelope = choice => {
        if (!envelope) return;
        const value = choice.delta ?? choice.message;
        const calls = value?.tool_calls;
        if (value?.function_call) envelope = false;
        if (!Array.isArray(calls) || !calls.length) return;
        const call = calls[0], fn = call?.function, index = call?.index ?? 0;
        // A single output call can use index 1. A second, different index is ambiguous.
        if (calls.length !== 1 || (choice.index ?? 0) !== 0 || !Number.isSafeInteger(index) || index < 0 || !fn
            || (toolIndex !== null && toolIndex !== index)
            || (fn.name && (named || fn.name !== 'submit_story_output')) || (fn.arguments != null && typeof fn.arguments !== 'string')) {
            envelope = false; argumentsText = ''; return;
        }
        toolIndex = index;
        if (fn.name) named = true;
        if (named && fn.arguments) argumentsText += fn.arguments;
    };
    const reason = value => { if (typeof value === 'string' && value) reasons.add(known.has(value) ? value : 'other'); };
    const inspect = data => {
        if (!data || typeof data !== 'object' || Array.isArray(data)) return;
        out.frames++;
        if (typeof data.id === 'string' && data.id.startsWith('tauritavern-error')) hostError = true;
        if (data.error || data.type === 'error' || data.type === 'response.failed' || data.status === 'failed' || data.response?.status === 'failed') hasError = true;
        if (['response.incomplete','response.cancelled'].includes(data.type) || [data.status,data.response?.status].some(s => s === 'incomplete' || s === 'cancelled')) incomplete = true;
        if (data.promptFeedback?.blockReason || /refusal/.test(String(data.type || '')) || (data.response?.incomplete_details ?? data.incomplete_details)?.reason === 'content_filter' || data.error?.code === 'content_filter') hasRefusal = true;
        if (Array.isArray(data.choices) || Array.isArray(data.candidates) || /^response\./.test(data.type || '')
            || ['message_start','content_block_start','content_block_delta','content_block_stop','message_delta','message_stop'].includes(data.type)) knownStream = true;
        if (data.type === 'response.completed' || data.type === 'message_stop') terminal = true;
        for (const candidate of Array.isArray(data.candidates) ? data.candidates : []) {
            if (candidate?.finishReason) terminal = true;
            if (['SAFETY','PROHIBITED_CONTENT','BLOCKLIST','SPII','RECITATION'].includes(candidate?.finishReason)) hasRefusal = true;
        }
        let tools = false;
        for (const choice of Array.isArray(data.choices) ? data.choices : []) {
            if (!choice || typeof choice !== 'object') continue;
            reason(choice.finish_reason);
            if (choice.delta && typeof choice.delta === 'object') chatDelta = true;
            if (typeof choice.finish_reason === 'string' && choice.finish_reason.trim()) {
                terminal = true;
                if ((choice.index ?? 0) === 0) primaryFinished = true;
                if (['incomplete','cancelled','failed','error'].includes(choice.finish_reason)) incomplete = true;
            }
            if (choice.finish_reason === 'content_filter' || choice.delta?.refusal || choice.message?.refusal) hasRefusal = true;
            if (asText(choice.delta?.content ?? choice.message?.content ?? choice.text).trim()) hasText = true;
            if (choice.delta?.tool_calls?.length || choice.message?.tool_calls?.length || choice.delta?.function_call || choice.message?.function_call) {
                tools = true;
                observeEnvelope(choice);
            }
        }
        if (tools) out.toolFrames++;
    };
    try {
        const whole = JSON.parse(body);
        out.format = 'json'; inspect(whole);
    } catch {
        let sawSse = false, sawJson = false;
        for (const line of body.split(/\r?\n/)) {
            const raw = line.trim();
            if (!raw || raw.startsWith(':') || /^(event|id|retry):/.test(raw)) continue;
            const sse = raw.startsWith('data:');
            if (sse) sawSse = true;
            const value = sse ? raw.slice(5).trim() : raw;
            if (value === '[DONE]') { out.doneMarker = true; continue; }
            if (!value.startsWith('{')) { if (sse) out.invalidFrames++; continue; }
            if (!sse) sawJson = true;
            try { inspect(JSON.parse(value)); } catch { out.invalidFrames++; }
        }
        out.format = sawSse && sawJson ? 'mixed' : sawSse ? 'sse' : sawJson ? 'ndjson' : 'unknown';
    }
    out.finishReasons = [...reasons].sort();
    if (hasRefusal) out.failure = 'filtered';
    else if (incomplete) out.failure = 'incomplete';
    else if (hostError) out.failure = 'host';
    else if (hasError) out.failure = 'provider';
    // A reader can append [DONE] even though the upstream response never finished.
    // Only require a choice finish reason for Chat Completions deltas.
    if (knownStream && out.invalidFrames) out.streamIssue = 'damaged';
    else if (chatDelta && !primaryFinished && (out.doneMarker || terminal)) out.streamIssue = 'missing_reason';
    else if (knownStream && !terminal && !out.doneMarker) out.streamIssue = 'missing_terminal';
    out.toolOnlyTerminal = out.frames > 0 && out.invalidFrames === 0 && out.toolFrames > 0
        && reasons.size > 0 && [...reasons].every(v => v === 'tool_calls' || v === 'function_call')
        && !hasText && !out.failure && !out.streamIssue;
    if (out.toolOnlyTerminal && envelope && named && reasons.size === 1 && reasons.has('tool_calls')) {
        try {
            const value = JSON.parse(argumentsText)?.response;
            if (typeof value === 'string' && value.trim() && !nativeMessageError(value)) {
                let length = 0;
                for (const _ of value) length++;
                out.structuredChars = length;
            }
        } catch { /* incomplete or unsupported tool payload */ }
    }
    return out;
}

// Read-only consistency check. Never repair or delete another plugin's swipe data.
// Transient native placeholders are allowed during generation, not as proof of a completed save.
function stableSwipeState(message, required = false) {
    if (!message || typeof message.mes !== 'string') return false;
    const swipes = message.swipes, info = message.swipe_info;
    if (swipes == null && info == null && message.swipe_id == null) return !required;
    const index = message.swipe_id;
    if (!Array.isArray(swipes) || !Array.isArray(info) || !Number.isInteger(index) || index < 0 || index >= swipes.length || swipes.length !== info.length) return false;
    for (let i = 0; i < swipes.length; i++) {
        if (typeof swipes[i] !== 'string' || !info[i] || typeof info[i] !== 'object' || Array.isArray(info[i])) return false;
    }
    return swipes[index] === message.mes;
}
function nativeMessageError(text) {
    // A reader may normalize away the frame id. Keep the status generic:
    // the native message can contain the provider address and other private details.
    if (typeof text !== 'string') return null;
    // Normalized host errors may follow ordinary deltas, even without a separating newline.
    if (/\[API\s*错误\]\s*OpenAI Responses response incomplete:\s*content_filter\s*$/i.test(text.slice(-256))) return '接口返回拒绝或过滤状态';
    if (!/^\s*\[API\s*错误\]/.test(text)) return null;
    if (connectionReset(text)) return '连接被对端重置';
    return /^\s*\[API\s*错误\]\s*响应读取中断/.test(text) ? '响应读取中断' : '宿主返回 API 错误';
}
function connectionReset(value) {
    return /\bconnection reset by peer\b|\bos error 104\b|\bECONNRESET\b/i.test(String(value || '').slice(0,1024));
}
function progressWait(job, now = Date.now()) {
    if (job?.status !== 'running' || !job.sig?.stream || !job.startedAt) return null;
    const seconds = Math.floor((now - (job.lastContentAt || job.startedAt)) / 1000);
    if (seconds < 30) return null;
    return job.lastContentAt ? `已 ${seconds} 秒没有新增正文或思考 · 仍在等待` : `等待首段内容已 ${seconds} 秒`;
}
function receiptIndex(job, chat) {
    if (!job || !Array.isArray(chat) || !job.id) return -1;
    const matches = [];
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_user || m.is_system || !stableSwipeState(m, job.type === 'swipe') || m.extra?.pt_finalized !== job.id || m.extra?.pt_ended !== job.id || m.extra?.pt_commit_uncertain) continue;
        if (job.type === 'swipe' && Number(m.swipe_id) !== job.swipeIndex) continue;
        if (m.extra?.pt_bg && m.extra.pt_bg !== job.id) continue;
        matches.push(i);
    }
    return matches.length === 1 && matches[0] === chat.length - 1 && !nativeMessageError(chat[matches[0]].mes) ? matches[0] : -1;
}
function nativeReplyCandidate(job, chat, index) {
    if (!job || !Array.isArray(chat) || !Number.isInteger(index) || index !== chat.length - 1) return false;
    const m = chat[index];
    if (nativeMessageError(m?.mes)) return false;
    if (!m || m.is_user || m.is_system || !stableSwipeState(m, job.type === 'swipe') || (m.extra?.pt_job && m.extra.pt_job !== job.id) || m.extra?.pt_bg) return false;
    if (job.type === 'normal' || job.type === 'regenerate') {
        if (chat.length !== job.baseLength + 1) return false;
    } else if (job.type === 'swipe') {
        if (chat.length !== job.baseLength || Number(m.swipe_id) !== job.swipeIndex || !Array.isArray(m.swipes)) return false;
    } else if (job.type === 'continue') {
        if (chat.length !== job.baseLength || typeof job.cont?.mes !== 'string') return false;
    } else return false;
    const start = chatTimestamp(m.gen_started), end = chatTimestamp(m.gen_finished);
    return !!start && !!end && start >= job.startedAt - 10000 && end >= start && end >= job.startedAt && (!job.finishedAt || end <= job.finishedAt + 30000);
}
function replayReviewAt(job) {
    return job?.replayStoppedAt || job?.replayReleasedAt || null;
}
function taskPhase(job) {
    if (job.detaching || job.pendingDetach) return 'detaching';
    if (job.commitUncertain) return 'commit_uncertain';
    if (job.contextPending && !job.errorText && !job.failure && !job.truncated) return 'context_pending';
    if (job.status === 'running') return job.attached ? 'foreground_running' : 'background_running';
    if (job.readbackPending) return 'readback_pending';
    if (job.saveFailed || job.awaitingNativeSave) return 'save_pending';
    if (job.errorText === '结构化回复待核对') return 'structured_pending';
    if (['缺少结束原因','流式数据损坏','响应超过核验上限'].includes(job.errorText)) return 'stream_unconfirmed';
    if (job.failure || job.errorText || job.truncated || job.status === 'stopped' || job.head?.status >= 400) return 'failed';
    if (job.bgWritten) return 'postprocess_pending';
    if (job.replayStoppedAt) return 'stopped_replay_review';
    if (job.replayReleasedAt) return 'replay_readback_pending';
    if (job.mismatch) return 'ownership_conflict';
    return job.attached ? 'native_finalize_pending' : 'response_ready';
}
// Presentation only: do not use this classification to retry, replay, or override provider errors.
function isUnconfirmedResponse(error) {
    return ['未收到正文','接口没有返回内容','响应解析失败，无法确认完整回复','结构化回复待核对'].includes(error);
}
// Only read an existing, finalized receipt. Never replay or write a response on this path.
function recoveryReceiptIndex(job, chat, error) {
    if (!job || job.status !== 'done' || job.failure || job.truncated || job.head?.status >= 400
        || job.commitUncertain || !isUnconfirmedResponse(error)) return -1;
    const index = receiptIndex(job, chat);
    const message = chat?.[index];
    const text = typeof message?.mes === 'string' ? message.mes.trim() : '';
    if (!text || /^\.{3}$|^…$|^\[API 错误\]/.test(text) || message.extra?.pt_job) return -1;
    return index;
}
function taskDisplayOutcome(job, error) {
    if (!job) return null;
    if (job.contextPending && !error) return { state:'idle', code:'context_pending', label:'原预设或处理流程未就绪 · 暂缓接回' };
    if (job.status === 'running') return null;
    if (job.commitUncertain) return { state: 'error', code: 'commit_uncertain', label: '后处理结果待确认 · 禁止重复执行' };
    if (job.readbackPending) return { state: 'error', code: 'readback_pending', label: '已有回复待核对 · 不重复写入' };
    if (job.saveFailed || job.awaitingNativeSave) return { state: 'error', code: 'save_pending', label: '聊天保存待确认 · 已保留任务' };
    if (job.status === 'stopped') return { state: 'idle', code: 'stopped', label: '已主动停止 · 可查看任务记录' };
    if (error) {
        const reason = String(error).slice(0, 160);
        if (reason === '结构化回复待核对') return { state:'review', code:'structured_pending', label:'已收到结构化回复 · 聊天保存待核对' };
        if (reason === '缺少结束原因' || reason === '流式数据损坏' || reason === '响应超过核验上限') return { state:'review', code:'stream_unconfirmed', label:reason + ' · 回复完整性未确认' };
        if (reason === '接口返回拒绝或过滤状态') return { state:'error', code:'request_error', label:'接口拒绝或过滤了回复 · 未自动重试' };
        if (reason === '响应读取中断') return {state:'error', code:'response_interrupted', label:'响应读取中断 · 未收到完整回复'};
        if (reason === '连接被对端重置') return {state:'error', code:'connection_reset', label:'连接被对端重置 · 未收到完整回复'};
        if (job.protocolEvidence?.toolOnlyTerminal && ['未收到正文','接口没有返回内容'].includes(reason)) return { state: 'error', code: 'tool_call_no_text', label: '接口以工具调用结束 · 常规正文为空（未执行工具）' };
        const uncertain = isUnconfirmedResponse(reason);
        const label = uncertain ? '响应待确认：' + reason : '请求异常：' + reason;
        return { state: 'error', code: uncertain ? 'response_unconfirmed' : 'request_error', label: label + (job.bgWritten || job.nativeSaveConfirmed ? ' · 聊天已有保存记录' : '') };
    }
    if (job.replayStoppedAt) return { state: 'error', code: 'stopped_replay_review', label: '接回已停止 · 已有回复待核对' };
    if (job.replayReleasedAt) return { state: 'idle', code: 'replay_readback_pending', label: '接回已收完 · 等待核对原生保存' };
    if (job.mismatch) return { state: 'error', code: 'ownership_conflict', label: '任务归属待核对 · 可查看记录' };
    if (job.nativeSaveConfirmed && job.nativeEnded) return { state: 'done', code: 'native_saved', label: '已完成 · 原生保存已确认' };
    if (job.bgWritten) return { state: 'done', code: 'postprocess_pending', label: '回复已写入 · 等待原生收尾' };
    return { state: 'done', code: 'response_ready', label: job.attached ? '响应已接收 · 等待原生保存确认' : '响应已接收 · 切回查看' };
}
function shouldShowPendingHandoff(job, error) {
    return !!job && !job.contextPending && !job.mismatch && !replayReviewAt(job) && !job.commitUncertain && !job.readbackPending && !job.saveFailed && !job.awaitingNativeSave
        && job.status !== 'stopped' && !error && (!job.attached || job.pendingDetach);
}

// Only bounded diagnostic metadata, never model responses or request payloads.
const DIAGNOSTIC_ARCHIVE_LIMIT = 200;
function archiveDiagnosticRecord(job, error, now) {
    const http = Number.isInteger(job.head?.status) ? job.head.status : null;
    const code = taskDisplayOutcome(job, error)?.code || 'unknown';
    const reason = code === 'structured_pending' ? 'structured_pending'
        : isUnconfirmedResponse(error) ? 'response_unconfirmed'
        : code === 'stream_unconfirmed' ? job.protocolEvidence?.streamIssue || 'inspection_limit'
        : job.status === 'stopped' ? 'stopped'
        : job.truncated || error === '响应读取中断' || error === '连接被对端重置' ? 'transport_incomplete'
        : http >= 400 ? 'http_error'
        : error === '接口返回拒绝或过滤状态' ? 'provider_refusal'
        : error === '接口返回未完成状态' ? 'provider_incomplete'
        : 'request_error';
    return { id:job.id, archivedAt:now, finishedAt:job.finishedAt || null, status:job.status,
        type:job.type, code, reason, http, bytes:Math.max(0, Number(job.bytes) || 0) };
}
function mergeDiagnosticArchive(old, record) {
    if (!Array.isArray(old)) throw new Error('诊断归档格式异常');
    return [...old.filter(item => item?.id !== record.id), record].slice(-DIAGNOSTIC_ARCHIVE_LIMIT);
}
function canAutoArchiveFailure(job, error) {
    return !!error && !!job && !job.bytes && !job.keepPartial && !job.truncated && !isUnconfirmedResponse(error);
}
// The map is populated synchronously before the operation begins.
function singleFlight(map, key, operation) {
    if (map.has(key)) return { started:false, promise:map.get(key) };
    const promise = Promise.resolve().then(operation).finally(() => {
        if (map.get(key) === promise) map.delete(key);
    });
    map.set(key, promise);
    return { started:true, promise };
}
function stillOwnsTask(sessions, key, owner) {
    return (sessions.get(key)?.job || null) === (owner || null);
}

// Read-only classification for completed saves. Never use metadata-only success as proof of message persistence.
function saveCallbackDisposition(sessions, key, owner, sequenceMap, sequence, metaOnly, error) {
    if (!metaOnly && sequenceMap.get(key) !== sequence) return 'superseded';
    if (!stillOwnsTask(sessions, key, owner)) return 'stale_owner';
    if (metaOnly && !error) return 'metadata_only';
    return error ? 'failed' : 'saved';
}
function snapshotStillMatches(message, expected) {
    return !!message && !!expected && stableSwipeState(message, expected.swipe !== null)
        && message.mes === expected.text && (message.swipe_id ?? null) === expected.swipe
        && (!expected.swipeValues || (Array.isArray(message.swipes) && message.swipes.length === expected.swipeValues.length && expected.swipeValues.every((v,i)=>message.swipes[i]===v)))
        && (message.extra?.pt_finalized || null) === expected.receipt
        && (message.extra?.pt_ended || null) === expected.ended;
}

function preserveReadbackAfterSave(job) {
    if (!job) return;
    if (!job.readbackPending) job.saveFailed = false;
    job.awaitingNativeSave = false;
}
// Neither a stopped replay nor a released reader proves the reply was saved.
// This check only authorizes readback of an already-existing message. Never emit or replay a response.
function stoppedReplayIndex(job, chat, text, evidence) {
    if (!replayReviewAt(job) || job.status !== 'done' || job.failure || job.truncated || job.head?.status >= 400
        || job.commitUncertain || job.bgWritten || !text || !Array.isArray(chat)) return -1;
    const index = chat.length - 1, message = chat[index];
    if (!message || message.is_user || message.is_system || message.extra?.pt_job || message.extra?.pt_bg || message.extra?.pt_commit_uncertain
        || (message.extra?.pt_finalized && message.extra.pt_finalized !== job.id)
        || (message.extra?.pt_ended && message.extra.pt_ended !== job.id)) return -1;
    const full = job.type === 'continue' && typeof job.cont?.mes === 'string' ? job.cont.mes + text : text;
    if (message.mes !== full) return -1;
    if (receiptIndex(job, chat) === index) return index;
    if (!evidence?.ended || !evidence.startedAt || evidence.message !== message || evidence.index !== index) return -1;
    // The host's final render can occur long after the original network EOF.
    // Apply the existing exact-match, swipe and timestamp checks to the observed native attempt.
    const view = {...job, startedAt:evidence.startedAt, finishedAt:replayReviewAt(job)};
    return confirmedReplyIndex(view, chat, text);
}
// Network EOF and a later native replay are separate timelines. Only use the
// replay clock when this very attempt both rendered the message and ended.
// A match authorizes a read of the existing file, never a save or generation.
function completedReplayIndex(job, chat, text, evidence) {
    if (!job?.nativeEnded || !job.replaySig || replayReviewAt(job) || job.status !== 'done'
        || job.failure || job.truncated || job.commitUncertain || job.detaching || job.pendingDetach
        || job.bgWritten || job.restored || !text || !Array.isArray(chat)
        || !(job.head?.status >= 200 && job.head.status < 300)) return -1;
    const g = evidence?.generation, i = chat.length - 1, message = chat[i];
    if (!g?.replay || !g.ended || !evidence.ended || g.jobId !== job.id || g.info?.key !== job.key
        || !message || evidence.message !== message || evidence.index !== i
        || message.extra?.pt_job || message.extra?.pt_bg || message.extra?.pt_commit_uncertain
        || (message.extra?.pt_finalized && message.extra.pt_finalized !== job.id)
        || (message.extra?.pt_ended && message.extra.pt_ended !== job.id)) return -1;
    const start = g.startedAt, end = evidence.endedAt;
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(job.startedAt)
        || start < job.startedAt || end < start) return -1;
    return confirmedReplyIndex({...job, startedAt:start, finishedAt:end}, chat, text);
}
// Native timestamps may be Date objects in memory and ISO strings in JSON.
// Normalize only the lossless Date serialization; do not add a time tolerance,
// coerce arbitrary values, or accept an invalid timestamp as proof.
function persistedTimestamp(value) {
    if (value == null) return null;
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) return value;
    if (typeof value !== 'object') return undefined;
    try {
        const time = Date.prototype.getTime.call(value);
        return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
    } catch { return undefined; }
}
function samePersistedTimestamp(actual, expected) {
    const a = persistedTimestamp(actual), b = persistedTimestamp(expected);
    return a !== undefined && b !== undefined && a === b;
}
function stoppedReplaySnapshotDifferences(message, expected) {
    if (!message || !expected) return ['missing_snapshot'];
    const differences = [];
    if (!snapshotStillMatches(message, expected)) differences.push('message_snapshot');
    if (message.extra?.pt_job) differences.push('pending_task_marker');
    if (message.extra?.pt_bg) differences.push('background_marker');
    if (message.extra?.pt_commit_uncertain) differences.push('uncertain_commit_marker');
    if (!samePersistedTimestamp(message.gen_started, expected.genStarted)) differences.push('gen_started');
    if (!samePersistedTimestamp(message.gen_finished, expected.genFinished)) differences.push('gen_finished');
    if (!samePersistedTimestamp(message.send_date, expected.sendDate)) differences.push('send_date');
    return differences;
}
function stoppedReplaySnapshotMatches(message, expected) {
    return stoppedReplaySnapshotDifferences(message, expected).length === 0;
}

// A chat switch replaces the message object. Only carry the original
// render's identity and timestamps across restarts, never a copy of chat.
function readbackStamp(job, expected) {
    const {index, swipe, genStarted, genFinished, sendDate} = expected;
    return {task:job.id, index, swipe, genStarted, genFinished, sendDate};
}
function readbackReason(code) {
    return ({
        location:'原消息或分支已切换，请回到生成时的最后一条回复。',
        snapshot:'正文、分支或生成时间与原记录不同。',
        storage:'聊天文件与当前回复不一致，或暂时无法读取。',
        changed:'核对时聊天或任务发生了变化。',
        saving:'酒馆仍在保存或生成，请等它结束后再核对。',
        save_failed:'酒馆报告保存失败，已保留原任务。',
        legacy:'旧版任务缺少回放记录，无法安全确认这条分支。',
        incomplete:'响应没有完整结束，不能确认存档。',
    })[code] || '尚未确认已有回复的保存记录';
}
function legacySwipeMatches(m, expected) {
    const slot = m?.swipe_info?.[expected.swipe];
    if (!slot || m.swipes?.length !== expected.swipe + 1 || m.swipes.indexOf(expected.text) !== expected.swipe) return false;
    const start = chatTimestamp(expected.genStarted), end = chatTimestamp(expected.genFinished), sent = chatTimestamp(expected.sendDate);
    return start > 0 && start <= sent && sent <= end && end <= Date.now()
        && samePersistedTimestamp(slot.gen_started, expected.genStarted) && samePersistedTimestamp(slot.gen_finished, expected.genFinished)
        && samePersistedTimestamp(slot.send_date, expected.sendDate)
        && [m.extra,slot.extra].every(x => !x?.pt_job && !x?.pt_bg && !x?.pt_commit_uncertain && !x?.pt_finalized && !x?.pt_ended);
}
function pendingNativeIndex(job, chat, text) {
    if (!job?.readbackPending || !job.nativeReadbackOnly || !job.id || !job.avatar || !job.chatId || job.key !== `${job.avatar}\n${job.chatId}`
        || job.status !== 'done' || job.failure || job.truncated || job.commitUncertain || job.bgWritten || replayReviewAt(job)
        || !(job.head?.status >= 200 && job.head.status < 300) || !Array.isArray(chat)
        || !Number.isFinite(job.startedAt) || !Number.isFinite(job.finishedAt) || job.startedAt <= 0 || job.finishedAt < job.startedAt) return -1;
    const index = chat.length - 1, m = chat[index], snapshot = job.nativeSnapshot;
    if (!m || m.is_user || m.is_system || m.extra?.pt_job || m.extra?.pt_bg || m.extra?.pt_commit_uncertain || nativeMessageError(m.mes)) return -1;
    const stamp = job.nativeStamp;
    if (stamp) {
        if (stamp.task !== job.id || stamp.index !== index || stamp.swipe !== (m.swipe_id ?? null)
            || !samePersistedTimestamp(m.gen_started,stamp.genStarted) || !samePersistedTimestamp(m.gen_finished,stamp.genFinished)
            || !samePersistedTimestamp(m.send_date,stamp.sendDate)) return -1;
        if (snapshot) {
            if ((!job.nativeEnded && !job.restored) || snapshot.index !== index || !stoppedReplaySnapshotMatches(m,snapshot)) return -1;
        } else if (!job.restored) return -1;
        // A live snapshot includes exact post-processed text and every swipe.
        // After restart require exact reader output plus the saved timestamps.
        const view = {...job, finishedAt:chatTimestamp(stamp.genFinished)};
        if (!view.finishedAt || !nativeReplyCandidate(view,chat,index)) return -1;
        return snapshot && !job.restored ? index : confirmedReplyIndex(view,chat,text);
    }
    // Old builds did not store a replay clock. Only a unique final swipe with
    // matching per-swipe timestamps is eligible for a human-confirmed second read.
    if (!job.restored || job.type !== 'swipe' || !job.sig?.hostStream || !job.sig.stream || !text?.trim()
        || !Number.isInteger(job.swipeIndex) || job.swipeIndex < 1 || chatTimestamp(m.gen_started) < job.finishedAt
        || !stableSwipeState(m,true)) return -1;
    const expected = {swipe:job.swipeIndex,text,genStarted:m.gen_started,genFinished:m.gen_finished,sendDate:m.send_date};
    if (!legacySwipeMatches(m,expected)) return -1;
    return confirmedReplyIndex({...job,finishedAt:chatTimestamp(m.gen_finished)},chat,text);
}

function confirmedReplyIndex(job, chat, text) {
    if (!job || job.status !== 'done' || job.truncated || !text || !Array.isArray(chat)) return -1;
    const index = chat.length - 1, m = chat[index];
    if (nativeMessageError(m?.mes) || nativeMessageError(text)) return -1;
    if (!m || m.is_user || m.is_system || !stableSwipeState(m, job.type === 'swipe') || m.extra?.pt_bg || (m.extra?.pt_job && m.extra.pt_job !== job.id)) return -1;
    if (!Number.isInteger(job.baseLength) || !Number.isFinite(job.startedAt) || job.startedAt <= 0) return -1;
    const finished = chatTimestamp(m.gen_finished), started = chatTimestamp(m.gen_started);
    if (!finished || !started || started < job.startedAt - 10000 || finished < job.startedAt || finished < started) return -1;
    if (job.finishedAt && finished > job.finishedAt + 30000) return -1;
    if (job.type === 'swipe') {
        if (chat.length !== job.baseLength || !Number.isInteger(job.swipeIndex) || Number(m.swipe_id) !== job.swipeIndex || m.swipes?.[job.swipeIndex] !== text) return -1;
    } else if (job.type === 'continue') {
        if (chat.length !== job.baseLength || typeof job.cont?.mes !== 'string') return -1;
        text = job.cont.mes + text;
    } else if (['normal','regenerate'].includes(job.type)) {
        if (chat.length !== job.baseLength + 1) return -1;
    } else return -1;
    if (String(m.mes ?? '') !== text) return -1;
    return index;
}
function parseBody(body) {
    const out = { text: '', reasoning: '' };
    if (/^\s*[[{"]/.test(body)) {
        try { const data = JSON.parse(body); if (typeof data === 'string') out.text = data; else pick(data, out); return out; } catch { /* 可能是被截断的流 */ }
    }
    for (const line of body.split(/\r?\n/)) {
        const trimmed = line.trim();
        const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed.startsWith('{') ? trimmed : '';
        if (!payload || payload === '[DONE]') continue;
        try { pick(JSON.parse(payload), out); } catch { /* 不完整的最后一行 */ }
    }
    return out;
}
// This output format needs its existing outer stream reader. Inspect only the
// declaration, never the input text, arguments, response or other extensions' settings.
function needsNativeOutput(body) {
    if (!Array.isArray(body?.tools) || body.tool_choice === 'none') return false;
    const choice = body.tool_choice?.function?.name || body.tool_choice?.name;
    return body.tools.some(tool => {
        const fn = tool?.function ?? tool;
        return tool?.type === 'function' && fn.name === 'submit_story_output'
            && (!choice || choice === fn.name)
            && fn.parameters?.properties?.response?.type === 'string'
            && Array.isArray(fn.parameters.required) && fn.parameters.required.includes('response');
    });
}
// Kept only in memory for the lifetime of a live task. No settings, names
// or functions from this map enter the task store or diagnostics.
const deliveryContexts = new WeakMap();
function profileSelection(value) {
    if (!value) return null;
    return JSON.stringify([value.api,value.source,value.preset,value.model,value.proxy?.preset]);
}
function sameDeliveryContext(job, reader, profile, companion) {
    const sent = deliveryContexts.get(job);
    if (!sent || sent.reader !== reader || sent.companion !== companion || profile?.blocked) return false;
    try { return sent.selection === profileSelection(profile?.prepareSend?.({stage:'request'})); }
    catch { return false; }
}
function needsHostProcessing(job) {
    const sent = deliveryContexts.get(job);
    return !sent || sent.outer || sent.selection !== null || job.sig?.nativeOutput;
}
function signature(input, init) {
    let path = '';
    try { path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname; } catch { /* keep empty */ }
    const sig = { path, src: '', stream: false };
    try {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        if (body) { sig.src = String(body.chat_completion_source || body.api_type || ''); sig.stream = body.stream === true || body.streaming === true; sig.model = typeof body.model === 'string' ? body.model : ''; }
        if (needsNativeOutput(body)) sig.nativeOutput = true;
    } catch { /* 非 JSON 请求体按原样处理 */ }
    if (/generate-stream/.test(path)) sig.stream = true;
    return sig;
}
// ----- 纯函数：排序、时间解析、回车发送判断 -----
function chatTimestamp(value) {
    if (value == null || value === '') return 0;
    const number = Number(value);
    let time = Number.isFinite(number) ? number : Date.parse(value);
    // 酒馆旧格式“June 1, 2024 3:04pm”：上下午前补空格后才能解析。
    if (!Number.isFinite(time) && typeof value === 'string') time = Date.parse(value.replace(/(\d)\s*([ap]m)\s*$/i, '$1 $2'));
    return Number.isFinite(time) && time > 0 ? time : 0;
}
// 聊天记录的时间：先看最后一条消息的时间，解析不了再看文件名里的“2024-6-1@15h04m05s”。
function historyTime(chat) {
    const time = chatTimestamp(chat?.last_mes);
    if (time) return time;
    const m = /(\d{4})-(\d{1,2})-(\d{1,2})\s*@\s*(\d{1,2})h\s*(\d{1,2})m\s*(\d{1,2})s/.exec(String(chat?.file_name || ''));
    return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
}
const SORT_MODES = [['recent', '最近'], ['newest', '最新'], ['fav', '收藏'], ['most-chat', '最多聊天'], ['least-chat', '最少聊天']];
const isFav = c => c?.fav === true || c?.fav === 'true';
// 每次筛选只算一遍排序键；相同时按最近聊天排，保证结果稳定。
function sortCharacters(characters, mode) {
    const keys = new Map();
    for (const c of characters) {
        const recent = chatTimestamp(c.date_last_chat), size = Number(c.chat_size) || 0;
        const main = mode === 'newest' ? chatTimestamp(c.date_added) || chatTimestamp(c.create_date)
            : mode === 'fav' ? (isFav(c) ? 1 : 0) : mode === 'most-chat' ? size : mode === 'least-chat' ? -size : recent;
        keys.set(c, [main, recent]);
    }
    return characters.sort((a, b) => { const x = keys.get(a), y = keys.get(b); return (y[0] - x[0]) || (y[1] - x[1]); });
}
// 与酒馆 send_on_enter 一致：-1 关闭、0 自动（手机上回车换行）、1 总是发送。Ctrl/Alt+回车是酒馆别的快捷键，不算发送。
function enterSends(event, mode, mobile) {
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.isComposing) return false;
    if (mode == null || mode === '') return !mobile;
    const value = Number(mode);
    return value === 1 ? true : value === 0 ? !mobile : false;
}

export function start({ settings, save, installProfiles, nativeBusy, nativeSaving, nativeCore, regexEngine, worldInfo, installChatLore, installCardFolding }) {
    const host = window, doc = document;
    if (host[KEY]) return host[KEY];
    const ctx = () => host.SillyTavern.getContext();
    const emitter = ctx().eventSource;
    const events = ctx().eventTypes || ctx().event_types || {};
    const teardown = [];
    const encoder = new TextEncoder();
    let disposed = false;
    const timers = new Set(), sleepResolvers = new Set();
    function later(fn, ms = 0) {
        if (disposed) return null;
        const id = host.setTimeout(() => { timers.delete(id); if (!disposed) fn(); }, ms);
        timers.add(id); return id;
    }
    function cancelLater(id) { host.clearTimeout(id); timers.delete(id); }
    const delay = ms => new Promise(resolve => {
        if (disposed) { resolve(); return; }
        sleepResolvers.add(resolve);
        later(() => { sleepResolvers.delete(resolve); resolve(); }, ms);
    });
    async function waitFor(test, timeout, step = 50) {
        const end = Date.now() + timeout;
        while (!disposed && Date.now() < end) { if (test()) return true; await delay(step); }
        return !disposed && test();
    }



    // ----- 状态 -----
    const sessions = new Map();   // key -> { key, avatar, name, chatId, job, unread, touched }
    const jobs = new Map();       // id  -> job
    let curKey = null;
    let gen = null;               // 最近一次原生生成的类型与所在对话
    let quietPending = 0;
    let armed = null;             // 下一条生成请求由本扩展接管
    let replayArm = null;         // 切回后等待原生流程发起的那次请求
    let switching = false, pendingSwitch = null, deferredSwitch = null, reattachBusy = false, reattachTimer = null;
    let profile = null;
    // 并行开关：关闭时本扩展不接管任何请求、不建会话、不动草稿和滚动，就是普通聊天。
    const isOn = () => settings.parallelEnabled === true;
    let switchingSince = 0;
    let fullLoggedFor = null;
    let building = null;          // 原生生成已开始、请求尚未发出
    let lastGenStart = 0, dryActiveUntil = 0, sendIntentAt = 0;
    let fgFinishedKey = null, lastStoppedAt = 0;   // 前台生成刚结束（侧边小条显示绿色用）
    const finalizedMessages = new WeakMap();
    const endedMessages = new WeakMap();
    const renderObserved = new WeakMap();
    const stoppedReplayEvidence = new WeakMap();
    const nativeSaveFailures = new Map();
    const nativeSaveChains = new Map(), nativeSaveSequence = new Map();
    const manualSaveRetries = new Map();
    const drafts = new Map();                       // 每个会话各自的未发送草稿
    let storageStatus = { state: 'empty', omitted: 0 };
    // 后台写入聊天文件
    let bgBlocked = null;                      // 本次页面内判定“这台宿主不支持后台写入”的原因
    let bgChain = Promise.resolve(), bgActive = 0, bgFailures = 0;
    let hideTimer = null;
    let chatSeenAt = 0;                        // 最近一次发现“当前聊天变了”的时间
    let navIntentAt = 0;                       // 最近一次点了聊天区以外的地方（可能是在换聊天）
    const hideStyle = document.createElement('style');
    hideStyle.id = 'pt-pending-reply-style';
    document.head.append(hideStyle);

    // ----- 诊断记录：只记步骤、状态和报错位置，不记聊天内容、角色名或密钥 -----
    const startedAt = Date.now();
    const logs = [], errors = [];
    const ids = new Map();
    const sid = key => { if (!key) return '-'; if (!ids.has(key)) ids.set(key, 'S' + (ids.size + 1)); return ids.get(key); };
    function log(step, detail) {
        logs.push(detail === undefined ? [Date.now() - startedAt, step] : [Date.now() - startedAt, step, detail]);
        if (logs.length > 150) logs.shift();
    }
    function logError(where, error) {
        const stack = String(error?.stack || '').split('\n').slice(1, 4).map(line => line.trim().replace(/https?:\/\/[^/]+\//g, '').slice(0, 120));
        errors.push({ at: Date.now() - startedAt, where, name: String(error?.name || 'Error'), message: String(error?.message || error).slice(0, 200), stack });
        if (errors.length > 12) errors.shift();
        log('error', where);
    }
    const onWindowError = event => { if (/parallel|runtime(-low-memory)?\.js/i.test(String(event.filename || event.error?.stack || ''))) logError('window', event.error || event.message); };
    const onRejection = event => { if (/runtime(-low-memory)?\.js|character-profiles\.js/.test(String(event.reason?.stack || ''))) logError('promise', event.reason); };
    host.addEventListener('error', onWindowError);
    host.addEventListener('unhandledrejection', onRejection);
    teardown.push(() => { host.removeEventListener('error', onWindowError); host.removeEventListener('unhandledrejection', onRejection); });
    const withTimeout = (promise, ms, label) => {
        let timer;
        return Promise.race([Promise.resolve(promise), new Promise((_, reject) => { timer = later(() => reject(new Error(label + '超时')), ms); })])
            .finally(() => cancelLater(timer));
    };

    function on(name, fn) {
        if (!name || !emitter?.on) return;
        emitter.on(name, fn);
        teardown.push(() => emitter.removeListener ? emitter.removeListener(name, fn) : emitter.off?.(name, fn));
    }
    function current() {
        try {
            const c = ctx();
            if (c.groupId) return { key: null, group: true };
            const character = c.characters?.[c.characterId];
            const chatId = c.chatId ?? c.getCurrentChatId?.();
            if (!character?.avatar || !chatId) return { key: null };
            return { key: `${character.avatar}\n${chatId}`, avatar: character.avatar, name: character.name, chatId: String(chatId) };
        } catch { return { key: null }; }
    }
    // 酒馆自己的“正在生成”标志。发出消息到请求真正发出之间（组装提示词，手机上可能好几秒）
    // 界面上还看不出在生成，但酒馆此时会拒绝切换聊天，所以必须读这个标志而不是只看停止按钮。
    function pressFlag() {
        try { const value = nativeBusy?.(); return typeof value === 'boolean' ? value : null; } catch { return null; }
    }
    function domGenerating() {
        if (doc.body.dataset.generating === 'true') return true;
        const stop = doc.getElementById('mes_stop');
        return !!stop && host.getComputedStyle(stop).display !== 'none';
    }
    // 生成已开始但酒馆的忙碌标志还没立起来（它要先跑事件、连通性检查），这一小段也算忙。
    function buildingNow() {
        if (!building) return false;
        const age = Date.now() - building.since, flag = pressFlag();
        const valid = flag === true ? age < 120000 : flag === false ? age < 3000 : age < 20000;
        if (!valid) building = null;
        return valid;
    }
    const isGenerating = () => pressFlag() === true || domGenerating() || buildingNow();
    function unstick(reason) {
        log('unstick', { reason, ...genState() });
        try { ctx().stopGeneration(); } catch { /* ignore */ }
        try { ctx().activateSendButtons?.(); } catch { /* ignore */ }
    }
    function genState() {
        const stop = doc.getElementById('mes_stop');
        return { press: pressFlag(), building: building ? Date.now() - building.since : null, gen: doc.body.dataset.generating ?? null, stop: stop ? host.getComputedStyle(stop).display : 'missing', swiping: doc.body.dataset.swiping ?? null };
    }
    // 滑动生成被中断后，酒馆还要把滑动状态收尾；这期间不能切换聊天。
    const isSwiping = () => doc.body.dataset.swiping === 'true';
    // Some hosts release the send button before streamed-message hooks and the
    // final save finish. The processor is cleared only after those steps return.
    // 流式中途出错时酒馆把处理器标为 isStopped，之后不再清空（直到下一次生成）：不能当作仍在收尾。
    const nativeStream = () => { try { const p = ctx().streamingProcessor || nativeCore?.streamingProcessor; return p && !(p.isStopped && pressFlag() !== true) ? p : null; } catch { return null; } };
    const foregroundJob = () => [...jobs.values()].find(job => job.attached && job.key === current().key) || null;
    function ensureSession(info) {
        let session = sessions.get(info.key);
        if (!session) {
            // 满了就不再加卡，也绝不自动挤掉已有的卡；只有用户手动“关闭会话”才会腾出位置。
            if (sessions.size >= MAX_SESSIONS) { if (fullLoggedFor !== info.key) { fullLoggedFor = info.key; log('session:full'); } return null; }
            session = { key: info.key, avatar: info.avatar, name: info.name, chatId: info.chatId, job: null, unread: false, touched: 0 };
            sessions.set(info.key, session);
            log('session:add', { s: sid(info.key), total: sessions.size });
        }
        session.name = info.name || session.name; session.touched = Date.now();
        return session;
    }
    // 通知里统一使用卡位序号，与面板顺序一致。
    function cardLabel(key, name) {
        const index = [...sessions.keys()].indexOf(key);
        return `${index >= 0 ? `卡${index + 1}` : ''}「${name || sessions.get(key)?.name || '角色'}」`;
    }
    // 同一角色在原卡里“开始新聊天”时，原地改写卡的 key，保持卡位不变。
    function rekeySession(oldKey, info) {
        const old = sessions.get(oldKey);
        if (!old || old.job || old.avatar !== info.avatar || sessions.has(info.key)) return false;
        // 旧聊天还有保存链或保存失败记录时不改写，避免跳过等待和重试。
        if (nativeSaveChains.has(oldKey) || manualSaveRetries.has(oldKey) || nativeSaveFailures.has(oldKey)) return false;
        // 只有刚开的新聊天才原地替换；从历史打开的旧聊天仍新建一张卡。
        let length = Infinity; try { length = ctx().chat?.length ?? Infinity; } catch { /* ignore */ }
        if (length > 1) return false;
        drafts.delete(oldKey); readings.delete(oldKey);
        const rebuilt = new Map();
        for (const [key, value] of sessions) {
            if (key === oldKey) { value.key = info.key; value.chatId = info.chatId; value.unread = false; rebuilt.set(info.key, value); }
            else rebuilt.set(key, value);
        }
        sessions.clear();
        for (const [key, value] of rebuilt) sessions.set(key, value);
        log('session:rekey', { s: sid(info.key) });
        return true;
    }
    function syncCurrent() {
        const info = current();
        const previousKey = curKey;
        curKey = info.key;
        if (info.key && previousKey && previousKey !== info.key && !switching && isOn()) rekeySession(previousKey, info);
        // 切换途中酒馆可能先短暂打开该角色的另一份聊天，那不是用户要的会话，不建卡。
        if (info.key && !switching && isOn()) ensureSession(info);
    }

    // ----- 后台任务 -----
    // Decode only newly received chunks. Previously every preview copied the
    // entire byte buffer and reparsed the entire stream once per second.
    function bodyText(job) {
        job.bodyDecoder ||= new TextDecoder();
        job.bodyChunkIndex ||= 0;
        job.decoded ||= '';
        while (job.bodyChunkIndex < job.chunks.length) {
            job.decoded += job.bodyDecoder.decode(job.chunks[job.bodyChunkIndex++], { stream: true });
        }
        if (job.status !== 'running' && !job.bodyFlushed) {
            job.decoded += job.bodyDecoder.decode(); job.bodyFlushed = true;
        }
        return job.decoded;
    }
    const wholeBody = job => job.previewFormat === 'json' || (!job.sig?.stream && !/event-stream/i.test(job.head?.type || ''));
    function parsed(job) {
        if (job.head?.status >= 400) return { text: '', reasoning: '' };
        if (!job.previewFormat && job.chunks.length) {
            const first = new TextDecoder().decode(job.chunks[0]).trimStart();
            if (first) job.previewFormat = /^[[{"]/.test(first) ? 'json' : 'stream';
        }
        if (wholeBody(job)) {
            // 非流式回复在收完前是半截 JSON，解析不出内容；收完再整体解析一次，避免每秒全量重解码。
            if (job.status === 'running') return job.parsed || { text: '', reasoning: '' };
            if (job.parsedAt !== job.bytes || !job.parsed) { job.parsed = parseBody(bodyText(job)); job.parsedAt = job.bytes; }
            return job.parsed;
        }
        const state = job.previewState ||= { decoder: new TextDecoder(), index: 0, pending: '', out: { text: '', reasoning: '' } };
        const consume = line => {
            const trimmed = line.trim();
            const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed.startsWith('{') ? trimmed : '';
            if (!payload || payload === '[DONE]') return;
            try { pick(JSON.parse(payload), state.out); } catch { /* incomplete/malformed event */ }
        };
        while (state.index < job.chunks.length) {
            const before = state.out.text.length + state.out.reasoning.length;
            state.pending += state.decoder.decode(job.chunks[state.index++], { stream: true });
            // 按偏移扫描，最后只切一次，避免大块数据时反复复制字符串造成卡顿。
            let start = 0, end;
            while ((end = state.pending.indexOf('\n', start)) >= 0) {
                consume(state.pending.slice(start, end).replace(/\r$/, ''));
                start = end + 1;
            }
            if (start) state.pending = state.pending.slice(start);
            // SSE comments and keepalives count as bytes, not visible progress.
            // Use arrival time even if the panel is opened long after this chunk.
            if (state.out.text.length + state.out.reasoning.length > before) {
                job.lastContentAt = job.arrivals?.[state.index - 1] || job.lastDataAt || job.startedAt;
            }
        }
        if (job.status !== 'running' && !state.flushed) {
            state.pending += state.decoder.decode(); consume(state.pending); state.pending = ''; state.flushed = true;
        }
        if (job.status !== 'running' && !state.out.text && !state.out.reasoning) {
            const body = bodyText(job);
            if (/^\s*[[{"]/.test(body)) return job.parsed ||= parseBody(body);
        }
        return state.out;
    }
    // 这次后台请求是否以失败告终。酒馆的后端常把上游错误包成“HTTP 200 + error 字段”，所以不能只看状态码。
    function jobError(job) {
        if (!job || job.status === 'running') return null;
        if (job.status === 'stopped') return '生成已停止';
        if (job.failure) return connectionReset(job.failure.message || job.failure)
            ? '连接被对端重置' : '请求失败，未确认完整回复';
        if (job.truncated) return '连接中断：响应未完整接收';
        // A restored receipt may contain only a durable-chat pointer, not the original bytes.
        if (job.bgWritten && !job.bytes) return null;
        if (job.head?.status >= 400) return `HTTP ${job.head.status}`;
        if (job.errorChecked === job.bytes) return job.errorText;
        let text = null;
        try {
            const body = bodyText(job);
            const evidence = job.protocolEvidence = inspectCompletionEvidence(body);
            if (evidence.limited) text = '响应超过核验上限';
            else if (evidence.failure === 'filtered') text = '接口返回拒绝或过滤状态';
            else if (evidence.failure === 'incomplete') text = '接口返回未完成状态';
            else if (evidence.failure === 'provider') text = '接口返回错误';
            else {
                const got = parsed(job);
                text = nativeMessageError(got.text) || (evidence.failure === 'host' ? '宿主返回 API 错误' : null);
                if (!text && (job.sig?.stream || job.sig?.hostStream || evidence.format === 'sse') && evidence.streamIssue) text = evidence.streamIssue === 'missing_reason' ? '缺少结束原因'
                    : evidence.streamIssue === 'damaged' ? '流式数据损坏' : '已知流式协议未收到结束信号';
                if (!text && !got.text.trim()) text = evidence.structuredChars ? '结构化回复待核对' : got.reasoning ? '未收到正文' : '接口没有返回内容';
            }
        } catch { text = '响应解析失败，无法确认完整回复'; }
        job.errorChecked = job.bytes; job.errorText = text;
        return text;
    }
    // 本机备份合并写入：短时间内多次变化只序列化一次；页面隐藏/关闭前立即写完。
    let persistTimer = null;
    function persist() {
        if (persistTimer !== null || disposed) { if (disposed) flushPersist(); return; }
        persistTimer = later(flushPersist, 100);
    }
    function flushPersist() {
        if (persistTimer !== null) { cancelLater(persistTimer); persistTimer = null; }
        const list = [];
        let size = 0, omitted = 0;
        try {
            for (const job of jobs.values()) {
                if (job.status === 'running' || (!job.head && !job.failure)) continue;
                // 已经写进聊天文件的回复不必再在本机存一份全文，只留一条记录用来显示“待查看”。
                const body = job.bgWritten ? '' : bodyText(job);
                if (size + body.length > STORE_LIMIT) { omitted++; continue; }
                size += body.length;
                list.push({ id: job.id, key: job.key, avatar: job.avatar, name: job.name, chatId: job.chatId, type: job.type, sig: job.sig,
                    replayReleasedAt:job.replayReleasedAt || null, nativeReadbackOnly:!!job.nativeReadbackOnly, nativeStamp:job.nativeStamp || null,
                    head: job.head || {status: 0, type: 'application/json'}, commitUncertain: !!job.commitUncertain, status: job.status, created: job.created, mismatch: !!job.mismatch, failure: job.failure ? { message: String(job.failure.message || job.failure).slice(0,160) } : null, saveFailed: !!job.saveFailed, readbackPending: !!job.readbackPending, replayStoppedAt: job.replayStoppedAt || null, awaitingNativeSave: !!job.awaitingNativeSave, baseLength: job.baseLength, cont: job.bgWritten ? null : job.cont, regenOld: job.regenOld, swipeIndex: job.swipeIndex, finishedAt: job.finishedAt, truncated: !!job.truncated, bgWritten: !!job.bgWritten, bgIndex: job.bgIndex, startedAt: job.startedAt, body });
            }
            if (list.length) host.localStorage.setItem(STORE, JSON.stringify(list));
            else host.localStorage.removeItem(STORE);
            storageStatus = { state: omitted ? 'limited' : list.length ? 'saved' : 'empty', omitted };
        } catch {
            // Keep the last known persisted snapshot intact. Do not discard old recovery data on quota failure.
            storageStatus = { state: 'failed', omitted: omitted + list.length };
        }
        // Keep this warning in the panel so a completion toast cannot hide it.
        if (storageStatus.state === 'limited' || storageStatus.state === 'failed') queueRender();
    }
    const flushHidden = () => { if (doc.hidden && persistTimer !== null) flushPersist(); };
    const flushNow = () => { if (persistTimer !== null) flushPersist(); };
    host.addEventListener('pagehide', flushNow);
    host.addEventListener('beforeunload', flushNow);
    doc.addEventListener('visibilitychange', flushHidden);
    teardown.push(() => { host.removeEventListener('pagehide', flushNow); host.removeEventListener('beforeunload', flushNow); doc.removeEventListener('visibilitychange', flushHidden); flushNow(); });
    function restore() {
        try {
            const list = JSON.parse(host.localStorage.getItem(STORE) || '[]');
            for (const item of Array.isArray(list) ? list : []) {
                if (!item?.id || !item.key || !item.head || typeof item.body !== 'string' || sessions.size >= MAX_SESSIONS || jobs.has(item.id) || sessions.get(item.key)?.job) continue;
                const chunk = encoder.encode(item.body);
                const job = { ...item, status: item.status === 'stopped' ? 'stopped' : 'done', chunks: [chunk], bytes: chunk.byteLength, attached: false, detaching: false, front: null, ac: new AbortController(), restored: true };
                delete job.body;
                // Recovery records may be stale after a crash or failed localStorage write. Require identity reconciliation before any replay.
                if (!job.bgWritten) job.mismatch = true;
                if (job.readbackPending) job.saveFailed = true;
                jobs.set(job.id, job);
                sessions.set(job.key, { key: job.key, avatar: job.avatar, name: job.name, chatId: job.chatId, job, unread: true, touched: job.finishedAt || 0 });
            }
        } catch { /* 损坏的记录直接忽略 */ }
    }
    function drop(job, { abort = false, storageUpdated = false } = {}) {
        job.retireConsumer?.();
        if (abort && job.status === 'running') { job.status = 'stopped'; try { job.ac.abort(); } catch { /* already finished */ } }
        jobs.delete(job.id);
        const session = sessions.get(job.key);
        if (session?.job === job) { session.job = null; session.unread = false; }
        if (replayArm?.job === job) releaseReplay();
        // 删除必须立刻落盘：旧记录多留一刻，刷新后就可能把已处理的回复再写一遍。
        if (!storageUpdated) flushPersist();
        queueRender();
    }
    // 前台已接回、已收完且确认保存过的任务才算处理完；保存失败或等待保存的必须留着。
    const handled = job => !job.commitUncertain && !job.readbackPending && !replayReviewAt(job) && job.attached && !job.detaching && !job.pendingDetach && job.status !== 'running' && !!job.nativeEnded && !!job.nativeSaveConfirmed && !nativeSaveChains.has(job.key) && !nativeSaveFailures.has(job.key) && !job.saveFailed && !job.awaitingNativeSave && !jobError(job);
    function settle() {
        if (isGenerating() || nativeStream() || nativeSaving?.() === true || reattachBusy || switching) return;
        for (const job of [...jobs.values()]) if (handled(job)) drop(job);
        const job = sessions.get(current().key)?.job;
        if (job?.readbackPending) return;
        if (job?.attached && job.status !== 'running' && jobError(job) && recoveryReceiptIndex(job, ctx().chat, jobError(job)) < 0 && !job.detaching && !job.pendingDetach && !job.commitUncertain && !nativeSaveChains.has(job.key) && !nativeSaveFailures.has(job.key) && !job.saveFailed && !job.awaitingNativeSave) { job.attached = false; job.mismatch = true; persist(); queueRender(); return; }
        if (job?.attached && job.status !== 'running' && (recoveryReceiptIndex(job, ctx().chat, jobError(job)) >= 0 || job.nativeEnded || (job.finishedAt && Date.now() - job.finishedAt > 1200)) && !job.detaching && !job.pendingDetach && !job.commitUncertain && !nativeSaveChains.has(job.key) && !job.saveFailed && !job.awaitingNativeSave) {
            // A save not seen by this hook is not proof. Try normal reconciliation, without re-emitting events.
            if (!job.settlePending) { job.settlePending = true; void reconcileExisting(job).then(done => { if (!done && jobs.has(job.id) && !job.saveFailed) { job.attached = false; job.mismatch = true; persist(); queueRender(); } }).catch(error => logError('settle', error)).finally(() => { job.settlePending = false; }); }
        }
    }
    function finish(job, error) {
        if (job.finishedAt) return;
        if (job.status === 'running') job.status = 'done';
        job.finishedAt = Date.now();
        if (job.sig?.hostStream) {
            const owner = deliveryContexts.get(job);
            log('reader:finish', {s:sid(job.key),task:job.id,attached:!!job.attached,
                sameInstance:owner?.companion ? owner.companion === host.__twintailPlugin__ : null});
        }
        log('job:finish', { s: sid(job.key), task:job.id, status: job.status, http: job.head?.status ?? null, bytes: job.bytes, attached: job.attached, error: error ? String(error.name || 'Error') : null });
        const front = job.front; job.front = null;
        if (front) { try { error ? front.error(error) : front.close(); } catch { /* 原生端已取消读取 */ } }
        if (error) { job.failure = error; job.truncated = true; if (!job.head) job.onFail?.(error); }
        if (disposed) return;
        persist();
        if (job.status === 'stopped' && !job.keepPartial) { drop(job); return; }
        if (!job.attached && !job.detaching) announce(job);
        queueRender(); later(settle, 300);
    }
    function announce(job) {
        const session = sessions.get(job.key);
        if (!session || session.job !== job) return;
        persist();
        if (job.key === curKey && !switching) { if (doc.hidden) completionAlert(job); scheduleReattach(50); return; }
        session.unread = true;
        pumpBgWrites();
        if (switching) return;
        completionSound();
        completionAlert(job);
        const outcome = taskDisplayOutcome(job, jobError(job));
        notify(`${cardLabel(job.key, job.name)} · ${outcome?.label || '任务状态待查看'}`);
    }
    function pump(job, request) {
        request.then(async response => {
            job.head = { status: response.status, statusText: response.statusText, type: response.headers.get('content-type') || 'application/json' };
            // Documented host trace header, read-only; never add or modify request headers.
            let trace = null;
            try {
                const value = response.headers.get('x-tauritavern-trace-id');
                if (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value)) trace = value;
            } catch { /* optional diagnostic */ }
            job.hostTrace = trace;
            log('transport:headers', {s:sid(job.key), task:job.id, http:response.status, attached:!!job.attached, hostTrace:trace});
            job.onHead?.();
            const add = value => {
                if (!value?.byteLength || job.status !== 'running') return;
                if (!job.bytes) log('transport:first-data', {s:sid(job.key), task:job.id, attached:!!job.attached});
                job.lastDataAt = Date.now();
                (job.arrivals ||= []).push(job.lastDataAt);
                job.chunks.push(value); job.bytes += value.byteLength;
                if (job.front) { try { job.front.enqueue(value.slice()); } catch { job.front = null; } }
            };
            if (NULL_BODY.includes(response.status)) { /* no body */ }
            else if (response.body?.getReader) {
                const reader = response.body.getReader();
                for (;;) { const { done, value } = await reader.read(); if (done) break; add(value); }
            } else add(new Uint8Array(await response.arrayBuffer()));
            log('transport:eof', {s:sid(job.key), task:job.id, bytes:job.bytes, attached:!!job.attached, status:job.status});
            finish(job);
        }).catch(error => { log('transport:rejected', {s:sid(job.key), task:job.id, name:String(error?.name || 'Error'), bytes:job.bytes, attached:!!job.attached}); finish(job, error); });
    }
    function buildResponse(job, bytes = null) {
        const head = job.head;
        const init = { status: head.status >= 200 && head.status <= 599 ? head.status : 200, statusText: head.statusText || '', headers: { 'Content-Type': bytes ? (job.replaySig?.stream ? 'text/event-stream' : 'application/json') : head.type } };
        if (NULL_BODY.includes(init.status)) return new host.Response(null, init);
        if (bytes) return new host.Response(bytes, { ...init, status: 200 });
        let controller;
        const body = new host.ReadableStream({
            start(c) {
                controller = c;
                for (const chunk of job.chunks) c.enqueue(chunk.slice());
                if (job.status !== 'running') { if (job.failure || job.truncated) c.error(new Error('响应连接中断')); else c.close(); } else job.front = c;
            },
            cancel() { log('transport:reader-cancel', {s:sid(job.key), task:job.id, currentConsumer:job.front === controller, detaching:!!job.detaching, status:job.status}); if (job.front === controller) job.front = null; },
        });
        return new host.Response(body, init);
    }
    // 交给酒馆的那一端：它的中止信号只在“不是转入后台”时才真正取消网络请求。
    function serve(job, signal, makeResponse) {
        // One consumer per attachment. A late abort from an old reader must
        // never terminate the network pump or the next replay.
        job.retireConsumer?.();
        return new Promise((resolve, reject) => {
            let settled = false;
            const abortError = () => new host.DOMException('The operation was aborted.', 'AbortError');
            const retire = () => {
                signal?.removeEventListener('abort', onAbort);
                if (job.retireConsumer === retire) { job.retireConsumer = null; job.detachConsumer = null; }
                if (!settled) { settled = true; reject(abortError()); }
            };
            const onAbort = () => {
                if (job.retireConsumer !== retire) return;
                const reason = signal?.reason;
                const completedRelease = settled && reason?.name === 'AbortError' && reason.twintailRelease === true
                    && job.attached && !job.detaching && !job.pendingDetach && job.status === 'done'
                    && !!job.finishedAt && job.bytes > 0 && job.head?.status >= 200 && job.head.status < 300
                    && !job.failure && !job.truncated && !job.keepPartial;
                retire();
                if (jobs.get(job.id) !== job) return;
                const userStop = !job.detaching && !completedRelease;
                log('transport:consumer-abort', {s:sid(job.key), task:job.id, detaching:!!job.detaching, pendingDetach:!!job.pendingDetach, attached:!!job.attached, transportStatus:job.status, bytes:job.bytes, interpretedAsStop:userStop, completedRelease});
                if (completedRelease) {
                    // EOF is not a save receipt. Foreground replies follow normal
                    // reconciliation. Replays must only read back the existing reply.
                    if (job.replaySig && !jobError(job)) {
                        job.replayReleasedAt = Date.now();
                        job.attached = false; job.replaySig = null;
                        persist(); queueRender(); scheduleReattach(350);
                    } else if (!job.replaySig && !jobError(job)) {
                        job.nativeReadbackOnly = true;
                        persist();
                    }
                    return;
                }
                if (userStop && job.status === 'running') {
                    job.keepPartial = job.bytes > 0; job.awaitingNativeSave = job.keepPartial;
                    job.status = 'stopped'; try { job.ac.abort(); } catch { /* ignore */ }
                }
                // 回放一份早已收完的回复时用户点了停止：完整原文不能丢，改为留在面板里待处理。
                const replayStop = userStop && !!job.replaySig && job.status !== 'running' && !job.keepPartial && jobs.has(job.id);
                const front = job.front; job.front = null;
                try { front?.error(abortError()); } catch { /* already closed */ }
                if (replayStop) keepStoppedReplay(job);
                else if (userStop) { later(() => {
                    if (jobs.get(job.id) !== job || job.retireConsumer || job.status === 'running' || job.keepPartial) return;
                    if (job.status === 'done' && job.bytes && jobError(job)) { persist(); queueRender(); return; }
                    drop(job);
                }, 0); }
            };
            job.retireConsumer = retire;
            // Release only this UI reader. The caller's stop button still has
            // its original signal. The request and all its transforms keep theirs.
            job.detachConsumer = () => {
                if (!job.detaching || job.retireConsumer !== retire || job.status !== 'running') return false;
                onAbort();
                return true;
            };
            if (signal?.aborted) { onAbort(); return; }
            signal?.addEventListener('abort', onAbort);
            const deliver = () => {
                if (settled) return;
                settled = true;
                try { resolve(makeResponse()); } catch (error) { reject(error); }
            };
            job.onFail = error => { if (!settled) { settled = true; reject(error); } };
            if (job.failure && !job.head) { job.onFail(job.failure); return; }
            job.onHead = deliver;
            if (job.head) deliver();
        });
    }
    // 标成“未自动写入”：不再自动接回（不会循环），面板里可复制、写入或丢弃。
    function keepStoppedReplay(job) {
        job.attached = false; job.replaySig = null; job.mismatch = true;
        job.replayStoppedAt = Date.now();
        const session = sessions.get(job.key); if (session?.job === job) session.unread = true;
        log('replay:stopped-kept', { s: sid(job.key), task:job.id, review:true });
        persist(); queueRender();
    }
    function intercept(arm, input, init) {
        const signal = init?.signal || (typeof input === 'object' ? input.signal : null);
        const sig = signature(input, init);
        const dispatch = arm.reader || nativeFetch;
        if (arm.processor) sig.hostStream = true;
        log(arm.replay ? 'fetch:replay' : 'fetch:track', { src: sig.src, stream: sig.stream, builtMs: building ? Date.now() - building.since : null });
        building = null;
        if (arm.replay) return replay(arm.replay, sig, signal);
        // The host has already built this request. Validate ownership/readiness
        // without changing the settings used to construct its body.
        const selection = profileSelection(profile?.prepareSend?.({ stage: 'request' }));
        for (const old of [...jobs.values()]) if (handled(old)) drop(old);
        const info = arm.gen.info;
        if (current().key !== info.key) throw new Error('生成请求所属聊天已改变，已阻止发送');
        const session = ensureSession(info);
        if (!session) return dispatch.call(host, input, init);
        if (session.job) throw new Error('该会话仍有未确认的生成任务，未发出重复请求');
        // If we could only see an inner transport, its bytes are not the
        // public result of the original reader. Never decode its tool data here.
        const reader = host.fetch;
        if (!arm.reader && sig.stream && sig.nativeOutput && reader !== parallelFetch) {
            arm.gen.nativeOutput = true;
            log('fetch:native-output', {s:sid(info.key), type:arm.gen.type});
            return nativeFetch.call(host, input, init);
        }
        const job = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, key: info.key, avatar: info.avatar, name: info.name, chatId: info.chatId,
            type: arm.gen.type, cont: arm.gen.cont, sig, status: 'running', chunks: [], bytes: 0, head: null, attached: true, detaching: false, front: null,
            ac: new AbortController(), baseLength: ctx().chat.length, created: false, startedAt: Date.now() };
        deliveryContexts.set(job, {reader, outer:!!arm.processor || reader !== parallelFetch, selection,
            processor:arm.processor, companion:host.__twintailPlugin__});
        if (job.type === 'regenerate') job.regenOld = arm.gen.regenOld || null;
        // 滑动生成：此刻 swipe_id 指向即将生成的那一格。
        if (job.type === 'swipe') job.swipeIndex = Number(ctx().chat[job.baseLength - 1]?.swipe_id) || 0;
        jobs.set(job.id, job); session.job = job; session.unread = false; arm.gen.jobId = job.id;
        log('job:created', {s:sid(job.key), task:job.id, type:job.type, hostStream:!!sig.hostStream});
        let request;
        try { request = dispatch.call(host, input, { ...(init || {}), signal: job.ac.signal }); }
        catch (error) { drop(job); throw error; }
        pump(job, request); queueRender();
        return serve(job, signal, () => buildResponse(job));
    }
    function replay(job, sig, signal) {
        if (current().key !== job.key) throw new Error('回复所属聊天已改变，已阻止回放');
        releaseReplay();
        // The stream may have ended while the native host was preparing its reader.
        if (!stillOwnsTask(sessions, job.key, job) || jobError(job)) {
            queueRender();
            throw new host.DOMException('回复状态已改变，已停止接回', 'AbortError');
        }
        job.attached = true; job.replaySig = sig; job.nativeEnded = false; job.nativeSaveConfirmed = false; job.nativeSaveObserved = false; if (gen) gen.jobId = job.id;
        const session = sessions.get(job.key); if (session) session.unread = false;
        queueRender();
        const same = job.sig.path === sig.path && job.sig.src === sig.src && job.sig.stream === sig.stream
            && !!job.sig.hostStream === !!sig.hostStream
            && job.sig.model === sig.model && !!job.sig.nativeOutput === !!sig.nativeOutput
            && sameDeliveryContext(job, host.fetch, profile, host.__twintailPlugin__);
        if (same) {
            if (sig.hostStream) deliveryContexts.get(job).processor = nativeStream();
            if (gen?.jobId === job.id && gen.info.key === job.key) stoppedReplayEvidence.set(job, {generation:gen, startedAt:Date.now(), ended:false, message:null, index:-1});
            return serve(job, signal, () => buildResponse(job));
        }
        // Never translate a captured reply into a synthetic successful protocol response.
        job.attached = false; job.replaySig = null; job.mismatch = true;
        persist(); queueRender();
        throw new Error('原请求与当前接口格式不一致，已保留回复；请恢复原连接配置后处理。');
    }
    function releaseReplay() {
        const arm = replayArm; replayArm = null;
        if (!arm) return;
        if (armed?.replay === arm.job) clearArm();
        host.clearInterval(arm.watch);
        if (arm.draft) {
            const input = doc.getElementById('send_textarea');
            const merge = value => !value || value === arm.draft ? arm.draft : arm.draft + '\n' + value;
            if (current().key !== arm.job.key) { drafts.set(arm.job.key, merge(drafts.get(arm.job.key))); return; }
            if (input) { input.value = merge(input.value); input.dispatchEvent(new host.Event('input', { bubbles: true })); }
        }
    }

    // ----- 阅读位置：切走时记住读到哪一楼，切回后恢复 -----
    const readings = new Map();   // key -> { bottom } | { mesid, offset }
    let restoringUntil = 0, readingTimer = null, cancelRestore = () => {};
    const scroller = () => doc.getElementById('chat');
    function recordReading() {
        if (disposed || Date.now() < restoringUntil || !curKey) return;
        const el = scroller();
        // 聊天正在清空或加载另一份时不记录，避免把旧位置覆盖掉。
        if (!el || current().key !== curKey) return;
        const nodes = el.querySelectorAll('.mes[mesid]');
        if (!nodes.length) return;
        readings.delete(curKey);
        if (el.scrollHeight - el.clientHeight - el.scrollTop < 8) { readings.set(curKey, { bottom: true }); }
        else {
            const top = el.getBoundingClientRect().top + el.clientTop;
            for (const node of nodes) {
                const r = node.getBoundingClientRect();
                if (r.bottom > top && r.height > 0) { readings.set(curKey, { bottom: false, mesid: node.getAttribute('mesid'), offset: r.top - top }); break; }
            }
        }
        if (readings.size > 40) readings.delete(readings.keys().next().value);
    }
    let readingAt = 0, readingDirty = true, readingKey = null;
    const onChatScroll = () => { readingDirty = true; if (readingTimer === null) readingTimer = later(() => { readingTimer = null; recordReading(); }, 150); };
    scroller()?.addEventListener('scroll', onChatScroll, { passive: true });
    // 点聊天区以外的任何东西（角色列表、历史记录、关闭聊天…）之前先记一次，不依赖滚动事件。
    // 连续点击时没滚动过就不必重量一遍所有楼层；最多 500ms 一次。
    const onOutsideClick = event => {
        if (event.target?.closest?.('#chat')) return;
        navIntentAt = Date.now();
        if (!readingDirty && readingKey === curKey && Date.now() - readingAt < 500) return;
        readingDirty = false; readingKey = curKey; readingAt = Date.now(); recordReading();
    };
    doc.addEventListener('click', onOutsideClick, true);
    teardown.push(() => { scroller()?.removeEventListener('scroll', onChatScroll); doc.removeEventListener('click', onOutsideClick, true); cancelLater(readingTimer); cancelRestore(); });
    const pendingWrite = key => { const job = sessions.get(key)?.job; return !!job && !job.mismatch; };
    function restoreReading(key) {
        cancelRestore();
        const saved = key && readings.get(key);
        // 有后台回复要接回时也按楼层恢复：新回复追加在末尾，不影响正在读的位置。
        if (!saved || saved.bottom || saved.mesid == null) return;
        const span = pendingWrite(key) ? 4000 : 2600;
        restoringUntil = Date.now() + span;
        let cancelled = false;
        const timers = [], inputs = ['wheel', 'touchmove', 'keydown'];
        const cancel = () => {
            if (cancelled) return;
            cancelled = true; restoringUntil = 0;
            timers.forEach(id => cancelLater(id));
            for (const name of inputs) host.removeEventListener(name, cancel, true);
        };
        for (const name of inputs) host.addEventListener(name, cancel, { capture: true, passive: true });
        const apply = () => {
            if (cancelled || curKey !== key) return;
            const el = scroller();
            const anchor = el && [...el.querySelectorAll('.mes[mesid]')].find(node => node.getAttribute('mesid') === saved.mesid);
            if (!anchor) return;
            const top = el.getBoundingClientRect().top + el.clientTop;
            const delta = anchor.getBoundingClientRect().top - top - saved.offset;
            if (Math.abs(delta) > 1) el.scrollTop += delta;
        };
        // 酒馆加载完会滚到底，图片加载还会改变高度：短时间内多校正几次，用户一操作就停。
        // 手机上长聊天渲染更慢，接回回复时酒馆还会再滚一次，校正时间相应放宽。
        for (const ms of [0, 120, 350, 800, 1400, 2200, ...(span > 2600 ? [3000, 3800] : [])]) timers.push(later(apply, ms));
        timers.push(later(cancel, span));
        cancelRestore = cancel;
    }

    const nativeFetch = host.fetch;
    function parallelFetch(input, init) {
        let saveKey = null, metaOnly = false;
        try {
            const url = new URL(typeof input === 'string' ? input : input?.url || String(input), host.location.href);
            const route = /\/api\/chats\/(save|save-metadata)$/.exec(url.pathname);
            if (route && String(init?.method || input?.method || 'GET').toUpperCase() === 'POST') {
                saveKey = current().key; metaOnly = route[1] === 'save-metadata';
                if (typeof init?.body === 'string') {
                    try { const body = JSON.parse(init.body); if (typeof body.avatar_url === 'string' && typeof body.file_name === 'string') saveKey = body.avatar_url + '\n' + body.file_name; } catch { /* compressed body uses native current-chat snapshot */ }
                }
            }
        } catch { /* no route */ }
        if (saveKey && !disposed) {
            // 只保存元数据的请求不含消息：成功不算“回复已保存”，也不打断消息保存的先后判断；失败照样记下。
            const sequence = metaOnly ? null : (nativeSaveSequence.get(saveKey) || 0) + 1;
            if (!metaOnly) nativeSaveSequence.set(saveKey, sequence);
            const owner = sessions.get(saveKey)?.job;
            const completedAtSave = !!owner && owner.attached && !owner.detaching && !owner.pendingDetach && owner.status !== 'running' && !jobError(owner) && current().key === saveKey && renderObserved.get(ctx().chat[ctx().chat.length - 1]) === owner.id && stableSwipeState(ctx().chat[ctx().chat.length - 1], owner.type === 'swipe');
            const saveMessage = current().key === saveKey ? ctx().chat[ctx().chat.length - 1] : null;
            const note = error => {
                const disposition = saveCallbackDisposition(sessions, saveKey, owner, nativeSaveSequence, sequence, metaOnly, error);
                if (disposition === 'superseded' || disposition === 'stale_owner') {
                    log('save:ignored-stale-callback', {s:sid(saveKey), task:owner?.id || null, sequence, disposition, failed:!!error});
                    return;
                }
                if (disposition === 'metadata_only') return;
                const job = owner;
                if (error) {
                    nativeSaveFailures.set(saveKey, error);
                    if (job) {
                        job.saveFailed = true; job.nativeSaveConfirmed = false; job.nativeSaveObserved = false;
                        if (current().key === saveKey) {
                            const chat = ctx().chat, last = chat[chat.length - 1];
                            if (last && last === saveMessage && !last.is_user && !last.is_system && (!last.extra?.pt_job || last.extra.pt_job === job.id) && !last.extra?.pt_finalized && (job.type === 'continue' || job.type === 'swipe' || chat.length > job.baseLength)) { (last.extra ||= {}).pt_job = job.id; job.created = true; }
                        }
                        persist();
                    }
                } else { nativeSaveFailures.delete(saveKey); if (job) { preserveReadbackAfterSave(job); if (!metaOnly && completedAtSave) job.nativeSaveObserved = true; } }
            };
            const previous = nativeSaveChains.get(saveKey) || Promise.resolve();
            const request = previous.catch(() => {}).then(() => nativeFetch.call(host, input, init)).then(response => {
                note(response.ok ? null : new Error('聊天保存失败（HTTP ' + response.status + '）')); return response;
            }, error => { note(error); throw error; });
            nativeSaveChains.set(saveKey, request);
            return request.finally(() => { if (nativeSaveChains.get(saveKey) === request) nativeSaveChains.delete(saveKey); });
        }
        if (!disposed && typeof init?.body === 'string') {
            try {
                // 只有确实在换聊天时才提前隐藏；别的扩展读取聊天文件不应影响当前显示。
                const waiting = switching || Date.now() - navIntentAt < 5000 ? [...jobs.values()].filter(job => job.bgWritten && Number.isInteger(job.bgIndex)) : [];
                if (waiting.length && /\/api\/chats\/get$/.test(new URL(typeof input === 'string' ? input : input?.url || String(input), host.location.href).pathname)) {
                    const body = JSON.parse(init.body);
                    const job = waiting.find(item => item.avatar === body.avatar_url && item.chatId === String(body.file_name));
                    if (job) hidePending(job.bgIndex);
                }
            } catch { /* 只是为了提前隐藏原文，失败无妨 */ }
        }
        const arm = armed;
        if (arm && !arm.restore && matchesGeneration(arm,input,init)) {
            // The host may have loaded its reader before this extension.
            if (host.fetch === parallelFetch && (nativeFetch.__twintailFetchWrapper__ || host.__twintailPlugin__)) {
                const processor = nativeStream();
                if (processor && processor.abortController?.signal === (init?.signal || input?.signal)
                    && gen === arm.generation && current().key === gen.info.key) arm.processor = processor;
            }
            clearArm();
            return intercept(arm, input, init);
        }
        return nativeFetch.apply(host, arguments);
    }
    function matchesGeneration(arm,input,init) {
        if (disposed || armed !== arm || Date.now() >= arm.until) return false;
        try {
            const url = new URL(typeof input === 'string' ? input : input?.url || String(input), host.location.href);
            return url.origin === host.location.origin && GEN_URL.test(url.pathname)
                && String(init?.method || input?.method || 'GET').toUpperCase() === 'POST';
        } catch { return false; }
    }
    function clearArm() {
        const old = armed;
        armed = null;
        old?.restore?.();
    }
    // Extensions may have installed their public reader after Parallel loaded.
    // For the next *owned* streaming request only, sample at the host-facing
    // boundary. Restore first, then call the unchanged reader exactly once. Its
    // inner call sees no arm. A cached replay never calls the reader again.
    function bindHostReader(arm) {
        const reader = host.fetch;
        const descriptor = Object.getOwnPropertyDescriptor(host,'fetch');
        if (typeof reader !== 'function' || reader === parallelFetch
            || !(host.__twintailPlugin__ || reader.__twintailFetchWrapper__)) return;
        if (descriptor?.get || descriptor?.set || descriptor?.writable === false) {
            log('reader:protected-accessor');
            return;
        }
        let timeout;
        const restore = () => {
            if (timeout !== undefined) cancelLater(timeout);
            if (host.fetch === once) host.fetch = reader;
        };
        function once(input,init) {
            if (!matchesGeneration(arm,input,init)) return reader.apply(this, arguments);
            const processor = nativeStream();
            const signal = init?.signal || input?.signal;
            const owned = processor && signal && signal === processor.abortController?.signal
                && !signal.aborted && arm.generation === gen && gen?.info.key === current().key;
            if (!owned) {
                log('reader:unmatched', {processor:!!processor, signal:!!signal, replay:!!arm.replay});
                // Quiet/extension requests and foreign signals have no claim on
                // a pending foreground slot. Fail closed on a replay mismatch.
                if (arm.replay && arm.generation === gen) {
                    clearArm(); releaseReplay();
                    arm.replay.mismatch = true; persist(); queueRender();
                    throw new Error('接回请求的原生读流身份不符，已保留任务，未发出新请求');
                }
                return reader.apply(this, arguments);
            }
            clearArm();
            arm.reader = reader; arm.processor = processor;
            return intercept(arm,input,init);
        }
        try {
            host.fetch = once;
            if (host.fetch !== once) return;
            arm.restore = restore;
            timeout = later(() => { if (armed === arm) clearArm(); }, Math.max(0,arm.until-Date.now()));
        } catch { if (host.fetch===once) restore(); }
    }
    let fetchHooked = true;
    try {
        host.fetch = parallelFetch;
        if (host.fetch !== parallelFetch) Object.defineProperty(host, 'fetch', { value: parallelFetch, configurable: true, writable: true });
    } catch (error) { fetchHooked = false; console.warn('[并行对话] 无法接管 fetch，后台生成不可用', error); }
    teardown.push(() => { clearArm(); if (host.fetch === parallelFetch) host.fetch = nativeFetch; });

    on(events.GENERATION_STARTED, (type, _options, dryRun) => {
        if (dryRun) { dryActiveUntil = Date.now() + 5000; return; }
        lastGenStart = Date.now();
        if (type === 'quiet') { quietPending++; return; }
        clearArm();
        deferredSwitch = null;
        quietPending = 0;
        const info = current(), chat = ctx().chat, last = chat[chat.length - 1];
        gen = { type, info, startedAt:Date.now(), replay: !!replayArm, cont: type === 'continue' && last ? { mes: String(last.mes ?? '') } : null,
            // 重新生成：酒馆只在页面里删掉旧回复、不存盘。记下它的特征，之后在文件里还能认出它。
            regenOld: type === 'regenerate' && last && !last.is_user ? { date: last.send_date ?? null, len: String(last.mes ?? '').length, head: String(last.mes ?? '').slice(0, 60) } : null };
        fgFinishedKey = null;
        building = info.key && TYPES.includes(type) ? { key: info.key, type, since: Date.now() } : null;
        log('gen:start', { type, s: sid(info.key) });
        // 很旧的宿主没有“提示词已就绪”事件：只能从生成开始就等下一条生成请求。
        if (!events.GENERATE_AFTER_DATA) armNext(90000);
        queueRender();
    });
    on(events.GENERATE_AFTER_DATA, (_data, dryRun) => {
        if (dryRun) { dryActiveUntil = 0; if (isOn()) scheduleReattach(50); return; }
        if (quietPending > 0) { quietPending--; return; }
        if (!gen) return;
        armNext(8000);
    });
    function armNext(ms) {
        if (!isOn()) return;
        if (!gen) return;
        clearArm();
        if (replayArm && replayArm.job.key === gen.info.key) armed = { replay: replayArm.job, until: Date.now() + ms };
        else if (gen.info.key && TYPES.includes(gen.type)) armed = { gen, until: Date.now() + ms };
        if (armed) {
            armed.generation = gen;
            if (!events.CHAT_COMPLETION_SETTINGS_READY || ctx().mainApi !== 'openai') bindHostReader(armed);
        }
    }
    // TauriTavern creates the processor after GENERATE_AFTER_DATA. Bind as
    // late as possible on its chat-completions path, before the native fetch.
    on(events.CHAT_COMPLETION_SETTINGS_READY, data => {
        const arm = armed;
        if (!isOn() || !arm || arm.restore || arm.generation !== gen || !nativeStream()
            || data?.stream !== true || current().key !== gen.info.key) return;
        arm.until = Date.now() + 8000;
        bindHostReader(arm);
    });
    on(events.CHARACTER_MESSAGE_RENDERED, index => {
        const job = sessions.get(current().key)?.job, message = ctx().chat[Number(index)];
        if (job && job.attached && gen?.jobId === job.id && gen.info.key === job.key && !job.detaching && !job.pendingDetach && job.status !== 'running' && !jobError(job) && nativeReplyCandidate(job, ctx().chat, Number(index))) renderObserved.set(message, job.id);
        const evidence = job && stoppedReplayEvidence.get(job);
        if (evidence && evidence.generation === gen && gen?.jobId === job.id && gen.info.key === job.key && message && !jobError(job)) {
            evidence.message = message; evidence.index = Number(index);
            if (stoppedReplayIndex(job, ctx().chat, parsed(job).text, evidence) >= 0) {
                log('replay:existing-render-observed', {s:sid(job.key), task:job.id, index:Number(index)});
                scheduleReattach(350);
            }
        }
    });
    const generationOver = () => { later(() => { settle(); queueRender(); }, 150); };
    on(events.GENERATION_ENDED, () => {
        building = null; if (armed?.generation === gen) clearArm(); log('gen:ended'); generationOver(); runDeferredSwitch();
        const finished = gen;
        const owner = sessions.get(current().key)?.job;
        if (owner && owner.attached && !owner.detaching && !owner.pendingDetach && finished?.jobId === owner.id && finished.info.key === owner.key) { owner.nativeEnded = true; log('native:ended', {s:sid(owner.key), phase:taskPhase(owner)}); }
        const review = owner && stoppedReplayEvidence.get(owner);
        if (review && review.generation === finished && finished?.jobId === owner.id && finished.info.key === owner.key) {
            review.ended = true; review.endedAt ??= Date.now(); scheduleReattach(350);
        }
        if (!finished || finished.ended) return;
        finished.ended = true;
        later(() => {
            if (disposed || finished !== gen || finished.replay || Date.now() - lastStoppedAt < 1500 || isGenerating()) return;
            if (finished.info.key && finished.info.key === curKey && !jobError(owner)) { fgFinishedKey = curKey; queueRender(); }
        }, 300);
    });
    on(events.GENERATION_STOPPED, () => { if (armed?.generation === gen) clearArm(); building = null; lastStoppedAt = Date.now(); fgFinishedKey = null; log('gen:stopped', {s:sid(current().key), task:gen?.jobId || null, detaching:!!sessions.get(current().key)?.job?.detaching, switching}); generationOver(); runDeferredSwitch(); });
    function runDeferredSwitch() {
        const request = deferredSwitch;
        if (!request || request.waiting || disposed) return;
        request.waiting = true;
        // A later click, generation or native chat change supersedes this intent.
        // Recheck identity after awaiting save and stream cleanup, even on timeout.
        const valid = () => !disposed && isOn() && request === deferredSwitch && request.generation === gen
            && curKey === request.fromKey && current().key === request.fromKey;
        void waitFor(() => !valid() || (!isGenerating() && !isSwiping() && !nativeStream()
            && nativeSaving?.() !== true && !nativeSaveChains.has(request.fromKey)), 15000).then(ok => {
            if (!valid()) return;
            deferredSwitch = null;
            if (!ok) { notify('生成收尾超时，请再点一次要打开的角色。'); return; }
            if (nativeSaveFailures.has(request.fromKey)) { notify('当前回复保存失败，已取消自动切换。'); return; }
            void openSession(request.target);
        });
    }
    on(events.CHAT_CHANGED, () => { chatSeenAt = Date.now(); fgFinishedKey = null; gen = null; deferredSwitch = null; clearArm(); building = null; syncCurrent(); log('chat:changed', { s: sid(curKey) }); if (isOn()) restoreReading(curKey);
        const waiting = sessions.get(curKey)?.job;
        if (waiting?.bgWritten && Number.isInteger(waiting.bgIndex)) hidePending(waiting.bgIndex); else showPending();
        updateHandoff(); queueRender(); scheduleReattach(50); later(pumpBgWrites, 400);
    });
    // 酒馆对 APP_READY 的“晚到订阅者”会在 on() 里立刻同步回调；扩展加载得比酒馆就绪晚时，
    // 那一刻本函数后面的变量还没初始化，所以这里一律推迟到下一个任务再处理。
    on(events.APP_READY, () => later(() => { if (disposed) return; syncCurrent(); queueRender(); scheduleReattach(600); }, 0));

    // ----- 转入后台 / 切回 -----
    async function verifyChatMessage(key, expected) {
        if (!expected) return;
        const info = current();
        if (info.key !== key) throw new Error('聊天在核对前已改变');
        const response = await chatFile(info, '/api/chats/get');
        if (!response.ok) throw new Error('无法核对聊天保存结果（HTTP ' + response.status + '）');
        const data = await response.json();
        const saved = Array.isArray(data) ? data[expected.index + 1] : null;
        if (disposed || current().key !== key || !saved || saved.is_user || saved.is_system || !stableSwipeState(saved, expected.swipe !== null) || String(saved.mes ?? '') !== expected.text || (expected.swipeValues && (saved.swipes.length !== expected.swipeValues.length || expected.swipeValues.some((value, i) => saved.swipes[i] !== value))) || (expected.swipe !== null && Number(saved.swipe_id) !== expected.swipe) || (expected.receipt && saved.extra?.pt_finalized !== expected.receipt) || (expected.ended && saved.extra?.pt_ended !== expected.ended)) throw new Error('未确认回复已保存，原任务仍保留');
        if (expected.stoppedReplay || expected.nativeReadback) {
            const differences = stoppedReplaySnapshotDifferences(saved, expected);
            if (expected.legacy && !legacySwipeMatches(saved, expected)) differences.push('swipe_metadata');
            if (differences.length) {
                log('save:readback-mismatch-fields', {s:sid(key), index:expected.index, fields:differences});
                throw new Error('持久化记录与原消息不一致：' + differences.join(', '));
            }
        }
        if (expected.nativeReadback && data.length !== expected.index + 2) throw new Error('已保存的最后一条消息发生变化');
        log('save:readback-confirmed', {s:sid(key), index:expected.index});
    }
    function messageSnapshot(index, message) { if (!stableSwipeState(message)) throw new Error('回复分支尚不完整，不能确认保存'); return {index, text:message.mes, swipe:message.swipe_id == null ? null : message.swipe_id, swipeValues:Array.isArray(message.swipes) ? message.swipes.slice() : null, receipt:message.extra?.pt_finalized || null, ended:message.extra?.pt_ended || null}; }
    async function saveCurrentChat(key, expected = null) {
        if (disposed || current().key !== key) throw new Error('聊天在保存前已改变');
        const owner = sessions.get(key)?.job || null;
        if (owner?.readbackPending) throw new Error('已有回复待核对，不执行重复保存');
        await ctx().saveChat();
        while (nativeSaveChains.has(key)) await nativeSaveChains.get(key);
        if (nativeSaveFailures.has(key)) throw nativeSaveFailures.get(key);
        if (disposed || current().key !== key || !stillOwnsTask(sessions, key, owner)) throw new Error('聊天或任务在保存途中已改变');
        if (expected) await verifyChatMessage(key, expected);
        if (disposed || current().key !== key || !stillOwnsTask(sessions, key, owner)) throw new Error('聊天或任务在核对途中已改变');
        preserveReadbackAfterSave(owner);
    }
    async function detach(job) {
        if (!job.attached || job.detaching) return false;
        const processor = nativeStream();
        const scoped = job.sig?.hostStream && !job.pendingDetach;
        if (scoped && (!processor || deliveryContexts.get(job)?.processor !== processor ||
            !job.detachConsumer || job.status !== 'running' || !stillOwnsTask(sessions,current().key,job))) {
            log('detach:reader-unavailable',{s:sid(job.key),task:job.id});
            notify('原生读流正在收尾或已变化，未停止其他任务，请稍后再切换。');
            return false;
        }
        job.detaching = true; job.nativeEnded = false; job.nativeSaveConfirmed = false; job.nativeSaveObserved = false;
        let completed = false;
        log('detach:start', { s: sid(job.key), task:job.id, type: job.type, bytes: job.bytes });
        let ended = false;
        const onEnded = () => { ended = true; };
        emitter.on(events.GENERATION_ENDED, onEnded);
        try {
            if (scoped) {
                // stopGeneration broadcasts GENERATION_STOPPED to every active
                // plugin run. Detaching is strictly local to this UI response.
                if (!job.detachConsumer()) throw new Error('读流所属任务已改变');
                log('detach:reader-only',{s:sid(job.key),task:job.id});
            } else if (!job.sig?.hostStream) ctx().stopGeneration();
            await waitFor(() => ended || (pressFlag() === false && !domGenerating()), 1200);
            if (disposed) return false;
            const idle = await waitFor(() => !isGenerating() && !isSwiping() && (!processor || nativeStream() !== processor) && nativeSaving?.() !== true, 8000);
            if (!idle) {
                log('detach:still-busy', genState());
                notify('酒馆还在处理这份回复，后台接收会继续；收尾完成后可再切换。');
                return false;
            }
            if (job.type === 'swipe') { await delay(150); await waitFor(() => !isSwiping(), 5000); }
            const c = ctx(), chat = c.chat, last = chat[chat.length - 1];
            if (current().key === job.key && last && !last.is_user) {
                let own = job.type === 'continue' || chat.length > job.baseLength;
                if (job.type === 'swipe' && Array.isArray(last.swipes) && last.swipes.length) {
                    // 首个字到达前中断时，酒馆把 swipe_id 留在尚不存在的那一格；存盘前先拨回。
                    if ((Number(last.swipe_id) || 0) >= last.swipes.length) { last.swipe_id = last.swipes.length - 1; last.mes = last.swipes[last.swipe_id]; }
                    own = job.swipeIndex >= 1 && last.swipes.length >= job.swipeIndex;
                }
                if (own) {
                    if (!stableSwipeState(last, job.type === 'swipe')) { log('detach:invalid-swipe-state', {s:sid(job.key), type:job.type}); throw new Error('回复分支暂未同步，保留任务等待原生处理'); }
                    job.created = true;
                    (last.extra ||= {}).pt_job = job.id;
                    await saveCurrentChat(job.key);
                }
            }
            if (nativeSaveFailures.has(job.key)) throw nativeSaveFailures.get(job.key);
            completed = true;
            job.detachedAt = Date.now();
        } catch (error) {
            job.saveFailed = true;
            logError('detach-save', error); persist();
            notify('这份回复尚未保存，已保留后台数据。请恢复保存后再切换。');
            return false;
        } finally {
            emitter.removeListener ? emitter.removeListener(events.GENERATION_ENDED, onEnded) : emitter.off?.(events.GENERATION_ENDED, onEnded);
            // If native finalization timed out, retain ownership of this chat.
            // A later attempt must mark the partial reply before replaying it.
            job.retireConsumer?.();
            const delivery = deliveryContexts.get(job);
            if (delivery) delivery.processor = null;
            job.pendingDetach = !completed;
            job.attached = !completed; job.detaching = false; job.front = null; job.onHead = null; job.onFail = null;
        }
        if (job.status !== 'running') { const session = sessions.get(job.key); if (session?.job === job) session.unread = true; persist(); }
        log('detach:done', { s: sid(job.key), task:job.id, created: job.created, status: job.status });
        queueRender();
        return true;
    }
    function scheduleReattach(ms) {
        cancelLater(reattachTimer);
        reattachTimer = later(() => void tryReattach(), ms);
    }
    function setEnabled(value) {
        value = value === true;
        if (value === isOn()) return true;
        if (value) {
            settings.parallelEnabled = true; save();
            log('parallel:on');
            restore(); syncCurrent();
            notify('已开启并行。发出消息后可以切到别的角色，回复会在后台继续。');
        } else {
            // 已经存进聊天文件的回复不算“没处理”：退出后打开那份聊天时仍会补做收尾。
            const pending = [...sessions.values()].filter(session => session.job && !session.job.bgWritten);
            if (pending.length || foregroundJob()) {
                panelOpen = true; pickerOpen = false; render();
                notify(`还有 ${pending.length || 1} 个会话在生成或待处理，请先切回对应聊天，在会话操作中核对。`);
                return false;
            }
            if (drafts.size) { notify('其他会话还有未发送草稿，请先切回处理后再退出并行。'); return false; }
            settings.parallelEnabled = false; save();
            log('parallel:off');
            for (const job of [...jobs.values()]) if (job.bgWritten) jobs.delete(job.id);
            persist();
            sessions.clear(); drafts.clear(); readings.clear(); clearArm(); deferredSwitch = null;
            notify('已退出并行，现在是普通聊天。');
        }
        host.dispatchEvent(new host.CustomEvent('pt-parallel-enabled', { detail: isOn() }));
        render();
        return true;
    }
    async function tryReattach() {
        if (disposed || reattachBusy || switching) return;
        const info = current();
        if (!info.key) return;
        const session = sessions.get(info.key), job = session?.job;
        if (!job) {
            // Do not clean up a placeholder after an explicit diagnostic-only release.
            // Delayed callbacks and later visibility events must leave that message intact.
            const chat = ctx().chat, last = chat[chat.length - 1];
            const pending = last?.extra?.pt_job;
            if (pending && !jobs.has(pending)) {
                try {
                    const history = JSON.parse(host.localStorage.getItem(DIAGNOSTIC_ARCHIVE) || '[]');
                    if (Array.isArray(history) && !history.some(row => row?.id === pending)) delete last.extra.pt_job;
                } catch { /* Do not touch ambiguous records. */ }
            }
            const orphan = orphanIndex();
            if (orphan < 0) { showPending(); return; }
            if (!chat.length || isGenerating() || isSwiping() || nativeStream() || nativeSaving?.() === true || bgActive || doc.getElementById('curEditTextarea')?.offsetParent) { scheduleReattach(250); return; }
            reattachBusy = true; updateHandoff();
            try { await finalizeInPlace(null, null, orphan); }
            finally { reattachBusy = false; showPending(); updateHandoff(); render(); }
            return;
        }
        if (job.readbackPending) return;
        if (job.pendingDetach) {
            if (job.detaching || isGenerating() || isSwiping() || nativeStream() || nativeSaving?.() === true) { scheduleReattach(doc.hidden ? 800 : 150); return; }
            reattachBusy = true;
            try { if (!(await detach(job))) { scheduleReattach(800); return; } }
            finally { reattachBusy = false; }
            if (disposed || switching || current().key !== job.key || session.job !== job) return;
        }
        if (job.attached || job.detaching || replayArm) return;
        // 聊天还在加载（消息数组暂时是空的）时先不判断，免得把“还没加载完”当成“聊天被改过”。
        if (!ctx().chat.length && job.baseLength > 0 && Date.now() - chatSeenAt < 15000) { scheduleReattach(300); return; }
        if (isGenerating() || isSwiping() || nativeStream() || nativeSaving?.() === true || Date.now() - sendIntentAt < 1500) { scheduleReattach(doc.hidden ? 800 : 150); return; }
        if (doc.getElementById('curEditTextarea')?.offsetParent) { scheduleReattach(1500); return; }
        // 后台写入还没落盘时先等它，再按“页面里实际加载到的版本”决定怎么收尾。
        if (bgActive) { scheduleReattach(120); return; }
        if (await reconcileExisting(job)) { render(); return; }
        if (job.commitUncertain || job.nativeReadbackOnly || replayReviewAt(job)) return;
        if (job.mismatch || job.saveFailed || job.awaitingNativeSave || jobError(job)) return;
        const written = markedIndex(job, 'pt_bg');
        if (written >= 0) {
            reattachBusy = true; updateHandoff();
            try { await finalizeInPlace(job, session, written); }
            finally { reattachBusy = false; showPending(); updateHandoff(); render(); }
            return;
        }
        if (job.bgWritten) {
            // 页面加载到的不是写入后的版本。本机还留着回复全文就按原来的方式写回；
            // 没留（记录是刷新后恢复的）说明回复早已进过聊天文件，这条记录没有可写的内容了。
            job.bgWritten = false; showPending();
            if (!job.bytes) { job.bgWritten = true; job.mismatch = true; persist(); log('reattach:receipt-unverified', { s: sid(job.key) }); render(); return; }
        }
        // 聊天刚加载完酒馆会做一两次“试算提示词”，避开它正在进行的时刻。
        if (Date.now() < dryActiveUntil && !canFastWrite(job)) { scheduleReattach(250); return; }
        reattachBusy = true;
        try {
            const quick = canFastWrite(job);
            // Validate before touching a partial swipe, message or draft. A
            // failed profile restore cannot silently fall back to another chat.
            let ready = true;
            if (!quick) { try { await profile?.activate?.(); } catch { ready = false; } }
            if (disposed || current().key !== job.key || isGenerating() || session.job !== job || job.attached || jobError(job)) return;
            if (!ready || !sameDeliveryContext(job, host.fetch, profile, host.__twintailPlugin__)) {
                if (!job.contextPending) {
                    const sent = deliveryContexts.get(job);
                    log('reattach:context-pending', {s:sid(job.key),task:job.id,
                        sameInstance:sent?.companion === host.__twintailPlugin__, sameReader:sent?.reader === host.fetch});
                    notify('原预设或处理流程未恢复，已保留任务。恢复后请重新打开该会话。');
                }
                job.contextPending = true;
                return;
            }
            job.contextPending = false;
            const c = ctx(), chat = c.chat, last = chat[chat.length - 1];
            const marked = !!last && !last.is_user && last.extra?.pt_job === job.id;
            let mode = null;
            if (job.type === 'swipe') {
                const index = job.swipeIndex;
                if (marked && index >= 1 && Array.isArray(last.swipes) && (last.swipes.length === index || last.swipes.length === index + 1)) {
                    // 去掉中断时留下的半截滑动，再让原生流程生成同一格。
                    last.swipes.length = index;
                    if (Array.isArray(last.swipe_info) && last.swipe_info.length > index) last.swipe_info.length = index;
                    last.swipe_id = index - 1; last.mes = last.swipes[index - 1];
                    delete last.extra.pt_job; mode = 'swipe';
                }
            } else if (job.type === 'continue') {
                if (marked && job.cont) {
                    last.mes = job.cont.mes;
                    if (Array.isArray(last.swipes) && last.swipes.length) last.swipes[Number(last.swipe_id) || 0] = job.cont.mes;
                    delete last.extra.pt_job; mode = 'continue';
                }
            } else if (marked && chat.length === job.baseLength + 1) {
                // 半截回复由这里直接删掉：酒馆“重新生成”自带的删除有渐隐动画，页面不渲染时
                // （切到后台、窗口被遮住）动画不走完，生成会一直卡在那一步。
                if (typeof c.deleteLastMessage === 'function') {
                    await c.deleteLastMessage();
                    if (disposed || current().key !== job.key || session.job !== job) return;
                    job.created = false;
                    const now = ctx().chat;
                    if (now.length === job.baseLength) mode = now[now.length - 1]?.is_user ? 'regenerate' : 'normal';
                } else mode = 'regenerate';
            } else if (!marked && chat.length === job.baseLength + 1 && isOldReply(job, last)) {
                // 文件里还是被重新生成的那条旧回复（切走时还没有新内容，酒馆也没存盘）。
                if (typeof c.deleteLastMessage === 'function') {
                    await c.deleteLastMessage();
                    if (disposed || current().key !== job.key || session.job !== job) return;
                    const now = ctx().chat;
                    if (now.length === job.baseLength) mode = now[now.length - 1]?.is_user ? 'regenerate' : 'normal';
                } else mode = 'regenerate';
            } else if (chat.length === job.baseLength && !last?.extra?.pt_job) mode = last?.is_user ? 'regenerate' : 'normal';
            log('reattach', { s: sid(job.key), type: job.type, mode, created: job.created, marked, len: chat.length, base: job.baseLength, status: job.status });
            if (!mode) {
                job.mismatch = true; session.unread = true;
                notify(`${cardLabel(job.key, job.name)}的聊天内容已有变化，后台回复没有自动写入。可在并行面板里点“…”直接写入原消息、复制或丢弃。`);
                render(); return;
            }
            session.unread = false;
            if (quick && (mode === 'regenerate' || mode === 'normal') && await fastWrite(job)) { render(); return; }
            if (disposed || current().key !== job.key || session.job !== job || job.mismatch || job.saveFailed || jobError(job)) return;
            const arm = replayArm = { job, draft: '', watch: null };
            const armedAt = Date.now();
            // 盯住这次原生生成：请求发出即成功；酒馆中途放弃或卡死则收拾现场，不让切换一直被挡住。
            arm.watch = host.setInterval(() => {
                if (replayArm !== arm || job.attached) { host.clearInterval(arm.watch); return; }
                const elapsed = Date.now() - armedAt, flag = pressFlag();
                const busy = flag === null ? domGenerating() : flag;
                if (elapsed < (flag === null ? 8000 : 1500) || (busy && elapsed < 45000)) return;
                host.clearInterval(arm.watch);
                replayFailed(job, session, busy ? 'hung' : 'bailed');
            }, 500);
            trigger(mode);
            queueRender();
        } finally { reattachBusy = false; }
    }
    // ===== 已收完的回复：直接走酒馆“收到回复”的原生流程，不重新组装提示词 =====
    function nativeClean(text, isContinue) {
        const clean = nativeCore?.cleanUpMessage;
        if (typeof clean !== 'function') return text;
        return clean.length >= 2 ? clean(text, false, isContinue, false)
            : clean({ getMessage: text, isImpersonate: false, isContinue, displayIncompleteSentences: false });
    }
    function nativeReasoning(text) {
        if (!text) return '';
        try { if (regexEngine?.getRegexedString) text = regexEngine.getRegexedString(text, regexEngine.regex_placement.REASONING); } catch { /* 正则不可用时保留原文 */ }
        return String(text).trim();
    }
    function canFastWrite(job) {
        return !needsHostProcessing(job) && settings.safeNativeCommit === false && settings.fastWriteBack !== false && (job.type === 'normal' || job.type === 'regenerate')
            && job.status !== 'running' && !jobError(job)
            && typeof nativeCore?.saveReply === 'function' && typeof nativeCore?.cleanUpMessage === 'function';
    }
    async function fastWrite(job) {
        const got = parsed(job);
        if (!got.text && !got.reasoning) return false;
        const c = ctx(), before = c.chat.length;
        let nativeProcessed = false;
        try {
            const clean = nativeClean(got.text, false), reasoning = nativeReasoning(got.reasoning);
            if (nativeCore.saveReply.length >= 2) await nativeCore.saveReply('normal', clean, false, '', [], reasoning);
            else await nativeCore.saveReply({ type: 'normal', getMessage: clean, reasoning });
            nativeProcessed = true;
            await saveCurrentChat(job.key);
            log('reattach:fast', { s: sid(job.key), len: ctx().chat.length });
            job.saveFailed = false; drop(job);
            // 原生流程在回复结束时会发出“生成结束”，依赖它的脚本（变量更新等）照常触发。
            try { await emitter.emit(events.GENERATION_ENDED, ctx().chat.length); } catch { /* 监听者自己的错误不影响写回 */ }
            return true;
        } catch (error) {
            logError('fast-write', error);
            // 没写进去就退回重放；写了一半则交给“直接写入/复制”处理。
            if (current().key === job.key && ctx().chat.length !== before) {
                const last = ctx().chat[ctx().chat.length - 1];
                if (last && !last.is_user) {
                    (last.extra ||= {}).pt_bg = job.id; last.extra.pt_bg_type = job.type;
                    job.created = true; job.saveFailed = true;
                    if (nativeProcessed) { job.finalizedMessage = last; job.finalizationKey = job.key; last.extra.pt_finalized = job.id; }
                    else job.mismatch = true;
                } else job.mismatch = true;
                const session = sessions.get(job.key); if (session) session.unread = true; persist(); render();
            }
            return false;
        }
    }

    // ===== 后台写入：回复收完（以及生成途中定时）直接存进那份没打开的聊天文件 =====
    const bgEnabled = () => isOn() && settings.safeNativeCommit === false && settings.backgroundWrite !== false && !bgBlocked;
    function bgEligible(job, final) {
        if (disposed || !bgEnabled() || !jobs.has(job.id) || job.bgSkip || needsHostProcessing(job) || job.contextPending) return false;
        if (job.attached || job.detaching || job.pendingDetach || job.mismatch || job.readbackPending || job.nativeReadbackOnly || replayReviewAt(job)) return false;
        if (job.key === curKey || switching) return false;            // 打开着的聊天由酒馆自己写
        if (!job.head || job.failure || job.head.status >= 400 || (final && jobError(job))) return false;
        // 生成途中的进度保存默认关闭，需要在扩展设置里单独开启。
        return final ? job.status !== 'running' && !job.bgWritten : settings.backgroundProgress === true && job.status === 'running' && !job.bgNoProgress;
    }
    function chatFile(job, url, extra) {
        return withTimeout(nativeFetch.call(host, url, { method: 'POST', cache: 'no-cache', headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ ch_name: job.name, file_name: job.chatId, avatar_url: job.avatar, ...extra }) }), 25000, '读写聊天文件');
    }
    // data = [文件头, ...消息]。只改属于这次回复的那一条；找不到位置就抛出 changed，不乱写。
    function applyToFile(job, data, final) {
        const changed = message => Object.assign(new Error(message), { changed: true });
        if (!data.length || typeof data[0] !== 'object' || data[0] === null) throw changed('聊天文件缺少文件头');
        const got = parsed(job), now = new Date().toISOString();
        let at = -1;
        for (let i = data.length - 1; i >= 1; i--) if (data[i]?.extra?.pt_job === job.id || data[i]?.extra?.pt_bg === job.id) { at = i; break; }
        let message;
        if (job.type === 'swipe') {
            message = data[at];
            if (!message || !Array.isArray(message.swipes) || !(job.swipeIndex >= 1) || message.swipes.length < job.swipeIndex) throw changed('找不到这次滑动的位置');
            message.swipes[job.swipeIndex] = got.text;
            message.swipe_id = job.swipeIndex; message.mes = got.text;
            if (Array.isArray(message.swipe_info)) message.swipe_info[job.swipeIndex] ||= { send_date: now, gen_started: new Date(job.startedAt || Date.now()).toISOString(), gen_finished: now, extra: {} };
        } else if (job.type === 'continue') {
            message = data[at];
            if (!message || !job.cont) throw changed('找不到要继续的那条消息');
            message.mes = job.cont.mes + got.text;
            if (Array.isArray(message.swipes) && message.swipes.length) message.swipes[Number(message.swipe_id) || 0] = message.mes;
        } else if (at >= 1) {
            message = data[at];
            message.mes = got.text;
            if (Array.isArray(message.swipes) && message.swipes.length) message.swipes[Number(message.swipe_id) || 0] = got.text;
        } else {
            // 切走时还没有任何输出，聊天里没有占位消息。
            // 重新生成的情况下文件末尾还是那条旧回复：用新回复顶替它，和酒馆原生的结果一致。
            if (data.length - 1 === job.baseLength + 1 && isOldReply(job, data[data.length - 1])) data.pop();
            // 其余情况只有消息数没变才在末尾新建。
            if (data.length - 1 !== job.baseLength) throw changed('聊天内容已变化');
            const started = new Date(job.startedAt || Date.now()).toISOString();
            message = { name: job.name, is_user: false, send_date: now, mes: got.text, title: '', gen_started: started, gen_finished: now,
                extra: { api: job.sig?.src || undefined, model: job.sig?.model || undefined }, swipe_id: 0, swipes: [got.text],
                swipe_info: [{ send_date: now, gen_started: started, gen_finished: now, extra: {} }] };
            data.push(message); at = data.length - 1;
        }
        if (message.is_user) throw changed('标记落在了用户消息上');
        message.extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
        if (got.reasoning) { message.extra.reasoning = got.reasoning; message.extra.pt_bg_r = 1; }
        if (final) {
            delete message.extra.pt_job; message.extra.pt_bg = job.id; message.gen_finished = now;
            message.extra.pt_bg_type = job.type;
            if (job.type === 'swipe') message.extra.pt_bg_swipe = job.swipeIndex;
        } else message.extra.pt_job = job.id;
        return at - 1;
    }
    async function bgWrite(job, final) {
        if (!bgEligible(job, final)) return false;
        const got = parsed(job), length = got.text.length + got.reasoning.length;
        if (!length) { if (final) job.bgSkip = true; return false; }
        if (!final && length - (job.bgLength || 0) < 40) return false;
        bgActive++;
        try {
            const read = await chatFile(job, '/api/chats/get');
            if (!read.ok) throw Object.assign(new Error(`读取聊天失败（HTTP ${read.status}）`), { unsupported: [404, 405, 501].includes(read.status) });
            const raw = await read.text();
            let data;
            try { data = JSON.parse(raw); } catch { throw Object.assign(new Error('读取到的聊天不是有效数据'), { unsupported: true }); }
            if (!Array.isArray(data)) throw Object.assign(new Error('聊天文件不存在或为空'), { changed: true });
            if (raw.length > 6000000) job.bgNoProgress = true;      // 聊天很大时不做途中保存，只在收完时写一次
            const index = applyToFile(job, data, final);
            if (!bgEligible(job, final)) return false;             // 读取期间这份聊天被打开了，或任务状态变了
            const write = await chatFile(job, '/api/chats/save', { chat: data, force: false });
            if (!write.ok) {
                let reason = '';
                try { reason = (await write.json())?.error || ''; } catch { /* no body */ }
                if (reason === 'integrity') throw Object.assign(new Error('聊天文件在别处被改动'), { changed: true });
                throw Object.assign(new Error(`保存聊天失败（HTTP ${write.status}）`), { unsupported: [404, 405, 501].includes(write.status) });
            }
            job.bgLength = length; job.bgIndex = index; job.created = true; job.bgFails = 0; bgFailures = 0;
            if (final) { job.bgWritten = true; persist(); }
            log(final ? 'bg:written' : 'bg:progress', { s: sid(job.key), index, chars: length, type: job.type });
            queueRender();
            return true;
        } catch (error) {
            if (error.changed) { job.bgSkip = true; log('bg:skip', { s: sid(job.key), why: String(error.message).slice(0, 60) }); }
            else {
                logError('bg-write', error);
                job.bgFails = (job.bgFails || 0) + 1;
                if (job.bgFails >= 2) job.bgSkip = true;
                if (error.unsupported || ++bgFailures >= 3) { bgBlocked = String(error.message).slice(0, 120); log('bg:blocked', { why: bgBlocked }); }
            }
            return false;
        } finally { bgActive--; }
    }
    function pumpBgWrites() {
        if (disposed || !bgEnabled() || (doc.hidden && settings.backgroundProgress === true && ![...jobs.values()].some(job => job.status !== 'running'))) return;
        for (const job of jobs.values()) {
            const final = job.status !== 'running';
            if (job.bgQueued || !bgEligible(job, final)) continue;
            if (!final && Date.now() - (job.bgAt || job.detachedAt || Date.now()) < 20000) { job.bgAt ||= job.detachedAt || Date.now(); continue; }
            job.bgQueued = true; job.bgAt = Date.now();
            bgChain = bgChain.then(() => bgWrite(job, final)).catch(() => false).then(() => {
                job.bgQueued = false;
                if (!final && job.status !== 'running') later(pumpBgWrites, 30);   // 途中保存期间正好收完：马上补最终那次
            });
        }
    }
    const bgTimer = host.setInterval(pumpBgWrites, 5000);
    teardown.push(() => { host.clearInterval(bgTimer); cancelLater(hideTimer); hideStyle.remove(); });

    // 打开聊天时回复已经在里面了：用当前角色的规则做清理和正则，再补发原生事件，最后保存。
    function hidePending(index, ms = 2500) {
        hideStyle.textContent = `#chat .mes[mesid="${Number(index)}"] :is(.mes_text,.mes_reasoning_details){visibility:hidden!important}`;
        cancelLater(hideTimer); hideTimer = later(showPending, ms);
    }
    function showPending() { cancelLater(hideTimer); if (hideStyle.textContent) hideStyle.textContent = ''; }
    // job 可以为空：插件里的记录已经没有了（清过浏览器数据、超出本机存储、换了设备、已退出并行），
    // 这时只凭消息上的标记和消息里现有的文字完成收尾。
    async function finalizeInPlace(job, session, index) {
        const c = ctx(), message = c.chat[index], isLast = index === c.chat.length - 1, key = current().key;
        const meta = { ...(message?.extra || {}) };
        const type = job?.type || meta.pt_bg_type || 'normal';
        const swipeIndex = Number.isInteger(job?.swipeIndex) ? job.swipeIndex : Number(meta.pt_bg_swipe);
        const kind = type === 'swipe' ? 'swipe' : type === 'continue' ? 'continue' : 'normal';
        const who = job ? sid(job.key) : sid(key);
        const finalizeId = job?.id || meta.pt_bg;
        const emitEnded = async () => { if (isLast && endedMessages.get(message) !== finalizeId && message.extra?.pt_ended !== finalizeId) { endedMessages.set(message, finalizeId); await emit(events.GENERATION_ENDED, ctx().chat.length); (message.extra ||= {}).pt_ended = finalizeId; } };
        const assertOwner = () => { if (disposed || current().key !== key || c.chat[index] !== message || (job && job.key !== key)) throw new Error('聊天在后处理途中被切换'); };
        const emit = async (name, ...args) => { if (!name) return; try { assertOwner(); await emitter.emit(name, ...args); assertOwner(); } catch (error) { if (job) job.commitUncertain = true; if (message && c.chat[index] === message && current().key === key) (message.extra ||= {}).pt_commit_uncertain = finalizeId; logError('finalize:' + name, error); throw error; } };
        let touched = false;
        try {
            if (!message || message.is_user) throw new Error('找不到要收尾的消息');
            assertOwner();
            if (job?.commitUncertain || (finalizeId && meta.pt_commit_uncertain === finalizeId)) throw new Error('上次后处理结果不确定，已停止重复执行');
            if ((job?.finalizedMessage === message && job.finalizationKey === key) || (finalizeId && finalizedMessages.get(message) === finalizeId) || (finalizeId && meta.pt_finalized === finalizeId)) {
                const retryMeta = { ...message.extra };
                for (const field of ['pt_bg', 'pt_job', 'pt_bg_type', 'pt_bg_swipe', 'pt_bg_r']) delete message.extra[field];
                try { await emitEnded(); await saveCurrentChat(key, messageSnapshot(index, message)); }
                catch (error) { Object.assign(message.extra, retryMeta); throw error; }
                if (job) { job.saveFailed = false; if (session) session.unread = false; drop(job); } showPending();
                return;
            }
            hidePending(index, 10000);
            const got = job ? parsed(job) : { text: '', reasoning: '' };
            const inSwipe = kind === 'swipe' && Array.isArray(message.swipes) && Number.isInteger(swipeIndex) && message.swipes.length > swipeIndex;
            // 原文优先用插件里保存的那份；没有（记录已不在）就用聊天里这条消息现有的文字。
            const stored = String((inSwipe ? message.swipes[swipeIndex] : message.mes) ?? '');
            const raw = got.text ? (kind === 'continue' && job?.cont ? job.cont.mes + got.text : got.text) : stored;
            let text = nativeClean(raw, kind === 'continue');
            if (c.powerUserSettings?.trim_spaces !== false) text = String(text).trim();
            message.extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
            const wroteReasoning = !!message.extra.pt_bg_r;
            for (const field of ['pt_bg', 'pt_job', 'pt_bg_type', 'pt_bg_swipe', 'pt_bg_r']) delete message.extra[field];
            touched = true;
            if (inSwipe) { message.swipes[swipeIndex] = text; if (Number(message.swipe_id) === swipeIndex) message.mes = text; }
            else message.mes = text;
            if (got.reasoning) message.extra.reasoning = nativeReasoning(got.reasoning);
            else if (wroteReasoning && message.extra.reasoning) message.extra.reasoning = nativeReasoning(message.extra.reasoning);
            try { message.extra.api ||= nativeCore?.getGeneratingApi?.(); message.extra.model ||= nativeCore?.getGeneratingModel?.(message); } catch { /* optional */ }
            try {
                if (c.powerUserSettings?.message_token_count_enabled && typeof c.getTokenCountAsync === 'function') {
                    message.extra.token_count = await c.getTokenCountAsync((message.extra.reasoning || '') + message.mes, 0);
                }
            } catch { /* 计数失败不影响收尾 */ }
            // 顺序与酒馆收到一条回复时相同：先“收到消息”（脚本可在此改内容），再渲染，再“已渲染”。
            assertOwner();
            if (isLast) await emit(events.MESSAGE_RECEIVED, index, kind);
            if (disposed || current().key !== key || c.chat[index] !== message) throw new Error('聊天在处理途中被切换');
            try { c.updateMessageBlock?.(index, message); } catch (error) { if (job) job.commitUncertain = true; message.extra.pt_commit_uncertain = finalizeId; throw error; }
            await emit(isLast ? events.CHARACTER_MESSAGE_RENDERED : events.MESSAGE_UPDATED, ...(isLast ? [index, kind] : [index]));
            // 脚本可能在上面的事件里改了正文：把当前这一格滑动和它的附加信息同步成最终内容。
            if (Array.isArray(message.swipes) && message.swipes.length) {
                const at = Number(message.swipe_id) || 0;
                if (at < message.swipes.length) message.swipes[at] = message.mes;
                if (Array.isArray(message.swipe_info)) message.swipe_info[at] = { send_date: message.send_date, gen_started: message.gen_started, gen_finished: message.gen_finished, extra: structuredClone(message.extra) };
            }
            showPending();
            if (finalizeId) finalizedMessages.set(message, finalizeId);
            if (finalizeId) message.extra.pt_finalized = finalizeId;
            if (job) { job.finalizedMessage = message; job.finalizationKey = key; }
            await emitEnded();
            if (Array.isArray(message.swipe_info) && Number.isInteger(Number(message.swipe_id)) && message.swipe_info[Number(message.swipe_id)]) message.swipe_info[Number(message.swipe_id)].extra = structuredClone(message.extra);
            if (disposed || current().key !== key || c.chat[index] !== message) throw new Error('聊天在收尾途中被切换');
            await saveCurrentChat(key, messageSnapshot(index, message));
            log('bg:finalized', { s: who, index, last: isLast, type, orphan: !job });
            if (job) { if (session) session.unread = false; drop(job); }
        } catch (error) {
            logError('bg-finalize', error);
            if (touched && job && (disposed || current().key !== key || c.chat[index] !== message)) job.commitUncertain = true;
            showPending();
            // Keep the response until its final save is confirmed. Native saveChat
            // may resolve after swallowing a failed HTTP request.
            if (job && jobs.has(job.id)) {
                job.saveFailed = true; if (session) session.unread = true;
                if (touched && current().key === key && c.chat[index] === message) {
                    (message.extra ||= {}).pt_bg = job.id;
                    message.extra.pt_bg_type = type;
                    if (type === 'swipe') message.extra.pt_bg_swipe = swipeIndex;
                }
                persist();
            } else if (touched && current().key === key && c.chat[index] === message) {
                Object.assign(message.extra ||= {}, meta);
            }
            notify(`${job ? cardLabel(job.key, job.name) + '的' : '这条'}回复数据已保留，但收尾或保存尚未完成，可重试：${shortError(error)}`);
        }
    }
    function replayFailed(job, session, reason) {
        log('reattach:failed', { reason, s: sid(job.key), ...genState() });
        releaseReplay();
        if (reason === 'hung') unstick('replay-hung');
        try {
            // 重新生成可能已经把半截回复删掉了：按现在的聊天状态重新判断写回方式。
            if (current().key === job.key && job.type !== 'swipe' && job.type !== 'continue' && ctx().chat.length === job.baseLength) job.created = false;
        } catch { /* keep as is */ }
        job.retries = (job.retries || 0) + 1;
        if (job.retries >= 1 || job.type === 'swipe' || job.type === 'continue') {
            job.mismatch = true; session.unread = true;
            notify(`${cardLabel(job.key, job.name)}的后台回复没能自动写入。可在并行面板里点“…”直接写入原消息、复制或丢弃。`);
        } else scheduleReattach(1500);
        render();
    }
    function trigger(mode) {
        const c = ctx();
        const click = id => { const node = doc.getElementById(id); if (node) { node.click(); return true; } return false; };
        const run = type => Promise.resolve().then(() => c.generate(type)).catch(error => console.warn('[并行对话] 回放失败', error));
        if (mode === 'regenerate') { if (!click('option_regenerate')) void run('regenerate'); }
        else if (mode === 'continue') { if (!click('option_continue')) void run('continue'); }
        else if (mode === 'swipe') {
            if (typeof c.swipe?.right === 'function') Promise.resolve().then(() => c.swipe.right()).catch(() => {});
            else doc.querySelector('#chat .last_mes .swipe_right')?.click();
        } else {
            // 末尾不是用户消息的普通生成：先收起输入框草稿，避免被当成新消息发出。
            const input = doc.getElementById('send_textarea');
            if (input?.value) { replayArm.draft = input.value; input.value = ''; }
            void run('normal');
        }
    }
    async function openSession(target) {
        if (disposed) return;
        if (switching) {
            // One native chat switch at a time, including slow save/replay.
            pendingSwitch = target; log('switch:queued'); return;
        }
        deferredSwitch = null;
        let originKey = null, draftNode = null, priorReadOnly = false;
        switching = true; switchingSince = Date.now(); updateHandoff();
        const known = target.chatId ? target.avatar + '\n' + target.chatId : [...sessions.keys()].find(key => key.startsWith(target.avatar + '\n'));
        log('switch:start', { to: known ? sid(known) : 'new', chat: !!target.chatId, ...genState() });
        try {
            recordReading();
            const now = current();
            if (now.avatar === target.avatar && (!target.chatId || now.chatId === target.chatId)) { log('switch:already-here'); panelOpen = false; pickerOpen = false; render(); scheduleReattach(50); return; }
            if (manualSaveRetries.has(now.key)) {
                log('switch:manual-save-in-flight', {s:sid(now.key)});
                notify('当前聊天正在确认保存，请保存结束后再切换。'); return;
            }
            const character = ctx().characters.find(item => item?.avatar === target.avatar);
            const wantedChat = target.chatId || character?.chat;
            if (character && wantedChat && !sessions.has(target.avatar + '\n' + wantedChat) && sessions.size >= MAX_SESSIONS) {
                log('switch:refused-full');
                panelOpen = true; pickerOpen = false; render();
                notify(`已经有 ${MAX_SESSIONS} 个会话了。请先在面板里点会话右侧的“…”关闭一个，再打开新的。`);
                return;
            }
            if (bgActive) {
                log('switch:wait-bg');
                const ready = await waitFor(() => disposed || !bgActive, 26000);
                if (!ready) { notify('后台回复仍在保存，请稍后再切换。'); return; }
                if (disposed) return;
            }
            if (reattachBusy || replayArm) {
                // Keep this selection while the previous chat is preparing its
                // native replay. Once attached, detach that same live response
                // normally; never start a second request or change chat mid-save.
                log('switch:wait-replay');
                const ready = await waitFor(() => disposed || (!reattachBusy && !replayArm), 47000);
                if (disposed) return;
                if (!ready) { log('switch:replay-timeout'); notify('酒馆仍在接回后台回复，请稍后再切换。后台生成会继续。'); return; }
            }
            if (Date.now() - sendIntentAt < 1500 && !isGenerating()) {
                // 刚按下发送：等酒馆把这次生成立起来，否则消息会被发到切换后的聊天里。
                log('switch:wait-send');
                await waitFor(() => isGenerating(), 1500, 30);
            }
            // 当前对话还不是会话卡但有空位时，请求发出时会自动补卡，同样可以等它转入后台。
            if (isGenerating() && !foregroundJob() && building && building.key === curKey && (sessions.has(curKey) ? !sessions.get(curKey).job : sessions.size < MAX_SESSIONS)) {
                // 请求还没发出：等它发出再转入后台，而不是硬切（酒馆会拒绝）。
                log('switch:wait-request', genState());
                notify('这条消息的请求还没发出，发出后会自动转入后台并切换，请稍等…');
                await waitFor(() => !!foregroundJob() || !isGenerating() || !building, 30000, 100);
                log('switch:wait-over', genState());
            }
            if (isGenerating() || foregroundJob()?.pendingDetach) {
                const job = foregroundJob();
                if ((!job || job.nativeReadbackOnly || (job.sig?.hostStream && job.status !== 'running')) && !ctx().groupId) {
                    // 这次生成转不进后台（卡满、该卡已有未处理回复或不支持的接口）：
                    // 先记下目标，等生成结束后自动切过去，而不是直接拒绝。
                    log('switch:deferred', {...genState(), nativeOutput:!!gen?.nativeOutput});
                    deferredSwitch = { target, fromKey: curKey, generation:gen };
                    const why = gen?.nativeOutput ? '这次结构化输出需要在前台处理' : job?.nativeReadbackOnly ? '正在核对这次回复的保存结果'
                        : sessions.get(curKey)?.job ? '这张卡还有一条未处理的后台回复' : curKey && !sessions.has(curKey) ? `当前对话不在 ${MAX_SESSIONS} 个会话里` : '这次生成不支持转入后台';
                    notify(`${why}，已记下要打开的角色，当前回复结束后会自动切换。`);
                    if (gen?.ended) runDeferredSwitch();
                    panelOpen = false; pickerOpen = false; render();
                    return;
                }
                if (!job) { log('switch:blocked-untracked', genState()); notify(sessions.get(curKey)?.job ? '这个对话还有一条没处理的后台回复（在面板里复制或丢弃它），所以这次新的生成不能转入后台。请等待完成或先停止。' : curKey && !sessions.has(curKey) ? `当前对话不在 ${MAX_SESSIONS} 个并行会话里，这次生成不能转入后台。请等待完成或先停止。` : '当前这次生成无法转入后台（群聊、扩展自己的请求或不支持的接口）。请等待完成或先停止。'); return; }
                if (!(await detach(job))) { log('switch:detach-refused'); return; }
            }
            if (nativeStream() || nativeSaving?.() === true) {
                log('switch:wait-save');
                const idle = await waitFor(() => !isGenerating() && !isSwiping() && !nativeStream() && nativeSaving?.() !== true, 8000);
                if (!idle) { notify('酒馆还在处理这份回复，请等收尾完成后再切换。后台生成会继续。'); return; }
            }
            if (disposed) return;
            if (profile?.blocked) {
                const ready = await waitFor(() => !profile?.blocked, 8000);
                if (disposed) return;
                if (!ready) { notify('角色配置正在恢复或尚未恢复，请先确认预设和代理后再切换。'); return; }
            }
            profile?.flush?.();
            const leavingKey = current().key;
            if (nativeSaveChains.has(leavingKey)) {
                try { while (nativeSaveChains.has(leavingKey)) await nativeSaveChains.get(leavingKey); }
                catch { notify('当前聊天保存失败，请恢复连接后再切换。'); return; }
                if (disposed) return;
            }
            if (nativeSaveFailures.has(current().key) || sessions.get(current().key)?.job?.awaitingNativeSave) {
                try { await saveCurrentChat(current().key); settle(); }
                catch { notify('当前聊天保存重试失败，回复已保留，请恢复连接后再切换。'); return; }
            }
            const leaving = sessions.get(leavingKey)?.job;
            if (leaving?.nativeReadbackOnly && leaving.attached && !leaving.readbackPending) {
                await reconcileExisting(leaving);
                if (disposed || current().key !== leavingKey || isGenerating()) return;
            }
            const c = ctx();
            const index = c.characters.findIndex(character => character?.avatar === target.avatar);
            if (index < 0) { log('switch:no-character'); notify('没有找到这个角色，请先刷新角色列表。'); return; }
            panelOpen = false; pickerOpen = false; render();
            originKey = current().key;
            draftNode = doc.getElementById('send_textarea');
            if (draftNode && originKey) {
                if (draftNode.value) drafts.set(originKey, String(draftNode.value)); else drafts.delete(originKey);
                priorReadOnly = draftNode.readOnly;
                // Avoid keystrokes landing in an intermediate native chat while loading.
                draftNode.readOnly = true;
            }
            const select = () => Promise.resolve(ctx().selectCharacterById(index, { switchMenu: false }));
            if (c.groupId || String(c.characterId) !== String(index)) {
                log('switch:select');
                await select();
                if (current().avatar !== target.avatar && !isGenerating()) {
                    // 酒馆正在保存聊天时会拒绝切换，稍等再试一次。
                    log('switch:retry', genState());
                    await delay(900);
                    await select();
                }
            }
            if (current().avatar !== target.avatar) { log('switch:not-switched', genState()); notify('酒馆没有完成切换（可能还在保存或生成），请稍后再试。'); return; }
            if (target.chatId && current().chatId !== target.chatId) {
                if (!(await chatExists(character, target.chatId))) {
                    log('switch:chat-missing');
                    notify('这份聊天记录已经不在该角色的历史里了（可能被改名或删除），没有打开，也没有新建。可在面板里关闭这个会话。');
                    return;
                }
                log('switch:open-chat');
                await c.openCharacterChat(target.chatId);
            }
            log('switch:done', { ms: Date.now() - switchingSince });
        } catch (error) {
            logError('switch', error);
            notify(`切换失败：${shortError(error)}`);
        } finally {
            if (draftNode) {
                const arrived = current().key;
                const input = doc.getElementById('send_textarea') || draftNode;
                if (arrived && originKey) {
                    const next = drafts.get(arrived) || '';
                    drafts.delete(arrived);
                    if (input.value !== next) { input.value = next; input.dispatchEvent(new host.Event('input', { bubbles: true })); }
                }
                draftNode.readOnly = priorReadOnly; input.readOnly = priorReadOnly;
            }
            switching = false;
            if (disposed) return;
            syncCurrent(); render();
            const next = pendingSwitch; pendingSwitch = null;
            if (next && !disposed) void openSession(next);
            else { scheduleReattach(50); later(pumpBgWrites, 400); }
        }
    }
    async function chatExists(character, chatId) {
        try {
            const response = await withTimeout(host.fetch('/api/characters/chats', {
                method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ avatar_url: character.avatar, ch_name: character.name }),
            }), 10000, '读取聊天列表');
            if (!response.ok) return false;
            const data = await response.json();
            if (!data || data.error) return false;
            return Object.values(data).some(item => item && typeof item.file_name === 'string' && item.file_name.replace(/\.jsonl$/i, '') === chatId);
        } catch (error) { logError('chat-list', error); return false; }
    }
    function closeSession(session) {
        if (session.job) {
            if (jobError(session.job) || session.job.readbackPending || session.job.commitUncertain || session.job.saveFailed || session.job.awaitingNativeSave) { notify('请切回这份聊天处理待确认的任务。'); return; }
            if (session.job.attached && isGenerating()) { notify('这个对话正在前台生成，请先停止或等待完成。'); return; }
            drop(session.job, { abort: true });
        }
        drafts.delete(session.key);
        if (session.key !== curKey) { sessions.delete(session.key); log('session:close', { s: sid(session.key) }); }
        // 腾出位置后，当前对话若还不是会话就补进来。
        syncCurrent();
        controlsKey = null; render();
    }
    // 自动写回做不了时的补救：把完整文本直接填进当初那条半截回复（不经过酒馆的生成流程）。
    // 这条消息是不是“正在被重新生成、但文件里还没删掉”的那条旧回复
    function isOldReply(job, message) {
        const old = job?.regenOld;
        if (!old || !message || message.is_user) return false;
        const text = String(message.mes ?? '');
        return (message.send_date ?? null) === old.date && text.length === old.len && text.startsWith(old.head);
    }
    // 带着“后台已写入、等待收尾”标记、但插件里已经没有对应记录的消息（只看最近几条）
    function orphanIndex() {
        try { const chat = ctx().chat; for (let i = chat.length - 1; i >= Math.max(0, chat.length - 5); i--) { const id = chat[i]?.extra?.pt_bg; if (id && !jobs.has(id)) return i; } } catch { /* not ready */ }
        return -1;
    }
    function markedIndex(job, field = 'pt_job') {
        try { const chat = ctx().chat; for (let i = chat.length - 1; i >= 0; i--) if (chat[i]?.extra?.[field] === job.id) return i; } catch { /* not ready */ }
        return -1;
    }
    async function verifyStoppedReplay(job, retry) {
        if (reattachBusy || switching || jobError(job) || job.awaitingNativeSave || job.saveFailed || job.readbackPending || (job.replayReviewAttempted && !retry)) return false;
        const c = ctx(), evidence = stoppedReplayEvidence.get(job);
        const index = stoppedReplayIndex(job, c.chat, parsed(job).text, evidence);
        if (index < 0) return false;
        const message = c.chat[index];
        const expected = {...messageSnapshot(index,message), stoppedReplay:true, genStarted:persistedTimestamp(message.gen_started), genFinished:persistedTimestamp(message.gen_finished), sendDate:persistedTimestamp(message.send_date)};
        if ([expected.genStarted, expected.genFinished, expected.sendDate].includes(undefined)) {
            log('save:readback-invalid-timestamp', {s:sid(job.key),task:job.id,index});
            return false;
        }
        job.replayReviewAttempted = true;
        reattachBusy = true;
        try {
            await verifyChatMessage(job.key, expected);
            if (disposed || current().key !== job.key || !stillOwnsTask(sessions,job.key,job) || ctx().chat !== c.chat || c.chat[index] !== message
                || !stoppedReplaySnapshotMatches(message,expected) || jobError(job) || nativeSaveChains.has(job.key) || nativeSaveFailures.has(job.key)
                || isGenerating() || isSwiping() || nativeStream() || nativeSaving?.() === true) return false;
            log('replay:existing-save-verified', {s:sid(job.key),task:job.id,index});
            drop(job); return true;
        } catch (error) {
            logError('replay-readback',error);
            return false;
        } finally { reattachBusy = false; }
    }
    async function reconcileExisting(job) {
        const retryReadback = arguments[1]?.retryReadback === true;
        const review = arguments[1]?.review;
        if (retryReadback) job.readbackStage = nativeSaveFailures.has(job.key) ? 'save_failed' : 'saving';
        if (disposed || current().key !== job.key || job.status === 'running' || job.detaching || job.pendingDetach || nativeSaveChains.has(job.key) || nativeSaveFailures.has(job.key) || isGenerating() || isSwiping() || nativeStream() || nativeSaving?.() === true) return false;
        if (retryReadback) job.readbackStage = 'location';
        if (replayReviewAt(job)) return verifyStoppedReplay(job, retryReadback);
        const c = ctx(), error = jobError(job);
        if (job.readbackPending && !retryReadback) return false;
        if (retryReadback && (!job.readbackPending || (!error && !job.nativeReadbackOnly))) return false;
        if (error) {
            if (retryReadback) job.readbackStage = isUnconfirmedResponse(error) ? 'location' : 'incomplete';
            const recovered = recoveryReceiptIndex(job, c.chat, error);
            if (recovered < 0 || (!retryReadback && (job.receiptReadbackAttempted || job.saveFailed)) || job.awaitingNativeSave || reattachBusy) return false;
            const existing = c.chat[recovered];
            job.receiptReadbackAttempted = true;
            reattachBusy = true;
            try {
                const expected = messageSnapshot(recovered, existing);
                await verifyChatMessage(job.key, expected);
                if (disposed || current().key !== job.key || c.chat[recovered] !== existing || sessions.get(job.key)?.job !== job
                    || recoveryReceiptIndex(job, c.chat, error) !== recovered
                    || !snapshotStillMatches(existing, expected)) return false;
                log('reply:existing-receipt-verified', {s:sid(job.key), index:recovered, parserOutcome:'unconfirmed'});
                drop(job); return true;
            } catch (cause) {
                if (!disposed && current().key === job.key && stillOwnsTask(sessions, job.key, job)) {
                    job.saveFailed = true; job.readbackPending = true; job.readbackStage = 'storage'; persist();
                }
                logError('reply-existing-receipt', cause); return true;
            } finally { reattachBusy = false; }
        }
        const receipt = receiptIndex(job, c.chat), last = c.chat.length - 1;
        const observed = job.nativeEnded && renderObserved.get(c.chat[last]) === job.id && nativeReplyCandidate(job, c.chat, last);
        const evidence = job.replaySig && job.nativeEnded ? stoppedReplayEvidence.get(job) : null;
        const replayed = evidence ? completedReplayIndex(job, c.chat, parsed(job).text, evidence) : -1;
        const direct = replayed >= 0 ? replayed : receipt >= 0 ? receipt : observed ? last : confirmedReplyIndex(job, c.chat, parsed(job).text);
        const oldReplyUncertain = job.restored && receipt < 0 && (direct < 0 || !!job.legacyReview
            || !Number.isFinite(job.finishedAt) || job.finishedAt < job.startedAt || (job.type === 'swipe' && chatTimestamp(c.chat[last]?.gen_finished) < job.finishedAt));
        const retryNative = retryReadback && job.nativeReadbackOnly && (!!job.nativeStamp || oldReplyUncertain);
        const legacy = retryNative && !job.nativeStamp;
        const index = retryNative ? pendingNativeIndex(job,c.chat,parsed(job).text) : direct;
        // A release or a successful native save is never permission to write.
        // On a failed readback keep this path read-only, including explicit retries.
        if (replayed >= 0 || job.nativeReadbackOnly || (observed && job.nativeSaveObserved && !c.chat[last].extra?.pt_job)) {
            if (reattachBusy || job.commitUncertain || job.awaitingNativeSave || job.pendingDetach || !stillOwnsTask(sessions,job.key,job)) return false;
            job.nativeReadbackOnly = true;
            reattachBusy = true;
            let stage = legacy ? 'legacy' : retryNative ? 'snapshot' : 'location';
            try {
                const message = c.chat[index];
                if (index < 0 || !message || (!job.nativeEnded && !job.restored && receipt < 0)
                    || typeof message.mes !== 'string' || !message.mes.trim() || /^(?:\.{3}|…)$|^\[API 错误\]/.test(message.mes.trim())
                    || (message.extra?.pt_finalized && message.extra.pt_finalized !== job.id)
                    || (message.extra?.pt_ended && message.extra.pt_ended !== job.id)) throw new Error(stage);
                stage = 'snapshot';
                const expected = job.nativeSnapshot ?? job.legacyReview ?? {
                    ...messageSnapshot(index,message), nativeReadback:true, legacy:!!legacy,
                    genStarted:persistedTimestamp(message.gen_started), genFinished:persistedTimestamp(message.gen_finished),
                    sendDate:persistedTimestamp(message.send_date),
                };
                if (expected.index !== index || !stoppedReplaySnapshotMatches(message,expected)) throw new Error(stage);
                if (!legacy) {
                    job.nativeSnapshot = expected;
                    job.nativeStamp ??= readbackStamp(job,expected);
                }
                const owns = () => !disposed && current().key === job.key && stillOwnsTask(sessions,job.key,job);
                const saving = () => nativeSaveChains.has(job.key) || nativeSaving?.() === true;
                const busy = () => isGenerating() || isSwiping() || nativeStream();
                // A successful file read can race the host's own trailing save.
                // Wait briefly and re-read once. Never replay, save, or poll on failure.
                for (let attempt = 0; attempt < 2; attempt++) {
                    stage = 'storage';
                    const seq = nativeSaveSequence.get(job.key);
                    await verifyChatMessage(job.key, expected);
                    if (!owns()) return false;
                    stage = 'changed';
                    if (replayed >= 0 && (stoppedReplayEvidence.get(job) !== evidence
                        || completedReplayIndex(job,ctx().chat,parsed(job).text,evidence) !== index)) throw new Error(stage);
                    if (ctx().chat[index] !== message || index !== ctx().chat.length - 1 || !stoppedReplaySnapshotMatches(message,expected)
                        || message.is_user || message.is_system || jobError(job) || job.commitUncertain || job.detaching || job.pendingDetach
                        || (retryNative && pendingNativeIndex(job,ctx().chat,parsed(job).text) !== index)) throw new Error(stage);
                    if (nativeSaveFailures.has(job.key)) { stage='save_failed'; throw new Error(stage); }
                    stage = 'saving';
                    if (busy() || nativeSaveSequence.get(job.key) !== seq) throw new Error(stage);
                    if (!saving()) break;
                    if (attempt || !await waitFor(()=>!owns() || !saving(),1200) || !owns() || busy() || nativeSaveFailures.has(job.key)) throw new Error(stage);
                }
                if (legacy && (!review || review !== job.legacyReview)) {
                    job.legacyReview = expected;
                    job.readbackStage = 'confirm_branch'; queueRender();
                    log('reply:legacy-branch-review', {s:sid(job.key),index});
                    return true;
                }
                job.nativeSaveConfirmed = true;
                log('reply:native-readback-confirmed', {s:sid(job.key), index, replay:replayed>=0, retry:!!retryNative, legacy:!!legacy});
                drop(job); return true;
            } catch {
                if (!disposed && current().key === job.key && stillOwnsTask(sessions,job.key,job)) {
                    job.readbackPending = true; job.readbackStage = stage; job.legacyReview = null; persist(); queueRender();
                    log('reply:native-readback-pending', {s:sid(job.key), task:job.id, index, stage});
                }
                return true;
            } finally { reattachBusy = false; }
        }
        if (index < 0) return false;
        const message = c.chat[index], marked = message.extra?.pt_job === job.id;
        // A detached partial marker is not proof of rendering; do not skip its post-processing.
        if (job.commitUncertain || message.extra?.pt_commit_uncertain || (marked && receipt < 0 && renderObserved.get(message) !== job.id && job.finalizedMessage !== message)) return false;
        const oldExtra = message.extra?.pt_job;
        reattachBusy = true;
        try {
            if (observed) { (message.extra ||= {}).pt_finalized = job.id; message.extra.pt_ended = job.id; }
            if (marked) delete message.extra.pt_job;
            await saveCurrentChat(job.key, messageSnapshot(index, message));
            if (disposed || current().key !== job.key || c.chat[index] !== message || sessions.get(job.key)?.job !== job) return false;
            log('reply:already-present', { s: sid(job.key), index });
            drop(job); return true; // Never emit generation/render events again for this message.
        } catch (error) {
            if (marked && c.chat[index] === message) (message.extra ||= {}).pt_job = oldExtra;
            job.saveFailed = true; persist(); logError('reply-reconcile', error); return true;
        } finally { reattachBusy = false; }
    }
    function requestExistingReadback(job) {
        const review = arguments[1];
        const key = job?.key;
        if (!key || disposed || current().key !== key || !stillOwnsTask(sessions, key, job) || (!job.readbackPending && !replayReviewAt(job))) return;
        if (manualSaveRetries.has(key)) return;
        if (switching || reattachBusy || isGenerating() || isSwiping() || nativeStream() || nativeSaving?.() === true || nativeSaveChains.has(key)) {
            notify('原生流程尚未结束，暂不核对已有记录。'); return;
        }
        const flight = singleFlight(manualSaveRetries, key, async () => {
            if (disposed || current().key !== key || !stillOwnsTask(sessions, key, job) || switching || reattachBusy || isGenerating() || isSwiping() || nativeStream() || nativeSaving?.() === true) throw new Error('会话状态已改变');
            const confirmed = await reconcileExisting(job, {retryReadback:true, review});
            if (confirmed && stillOwnsTask(sessions,key,job) && job.legacyReview) return 'review';
            if (!confirmed || sessions.get(key)?.job) throw new Error(readbackReason(job.readbackStage));
        });
        if (!flight.started) return;
        notify('正在核对已有记录，不会重新生成或保存。');
        void flight.promise.then(result => {
            if (!disposed && current().key === key) {
                queueRender();
                if (result === 'review') notify('旧版记录已匹配，请在会话操作中确认分支和时间。');
                else if (!sessions.get(key)?.job) notify('已有回复核对完成。');
            }
        }, error => {
            if (!disposed && current().key === key && stillOwnsTask(sessions, key, job)) notify('核对未完成，任务仍保留：' + shortError(error));
        });
    }
    // Failed/stale detached tasks may be acknowledged without changing native chat.
    // Remove only the acknowledged record. Preserve unrelated backups even when the store is full.
    function removeArchivedTask(job) {
        const old = JSON.parse(host.localStorage.getItem(STORE) || '[]');
        if (!Array.isArray(old)) throw new Error('恢复记录格式异常');
        const rest = old.filter(entry => entry?.id !== job.id || entry.key !== job.key);
        if (rest.length === old.length) return;
        const next = rest.length ? JSON.stringify(rest) : null;
        if (next === null) host.localStorage.removeItem(STORE);
        else host.localStorage.setItem(STORE, next);
        if (host.localStorage.getItem(STORE) !== next) throw new Error('更新待处理记录失败');
    }
    function archiveDetached(job, confirmedFailure = false) {
        const refuse = reason => { if (confirmedFailure || !canAutoArchiveFailure(job, jobError(job))) notify(reason); return false; };
        if (!job || disposed || jobs.get(job.id) !== job || !stillOwnsTask(sessions,job.key,job) || current().key !== job.key)
            return refuse('会话或任务已变化，请重新打开对应会话。');
        if (job.commitUncertain || job.readbackPending || job.bgWritten || job.saveFailed || job.awaitingNativeSave
            || nativeSaveFailures.has(job.key) || nativeSaveChains.has(job.key) || manualSaveRetries.has(job.key) || markedIndex(job, 'pt_bg') >= 0)
            return refuse('聊天保存或后处理仍待确认，已保留任务。');
        if (job.status === 'running' || job.attached || job.detaching || job.pendingDetach || job.bgQueued || bgActive || switching
            || reattachBusy || job.settlePending || replayArm || isGenerating() || isSwiping() || nativeStream() || nativeSaving?.() === true
            || !ctx().chat.length || doc.getElementById('curEditTextarea')?.offsetParent)
            return refuse('酒馆仍在处理聊天或编辑消息，请稍后再点。');
        try {
            const error = jobError(job);
            if (confirmedFailure && !error) return refuse('任务状态已改变，请重新查看。');
            if (error && !confirmedFailure && !canAutoArchiveFailure(job, error)) return false;
            // A detached placeholder can retain pt_job. Never edit the placeholder or any swipe.
            const index = markedIndex(job);
            if (index >= 0) {
                const chat = ctx().chat, m = chat[index];
                if (!confirmedFailure || index !== chat.length - 1 || m.is_user || m.is_system || m.extra.pt_bg || m.extra.pt_commit_uncertain
                    || m.extra.pt_finalized || m.extra.pt_ended || chat.some((msg,i) => i !== index && msg?.extra?.pt_job === job.id))
                    return refuse('聊天中还有待核对的消息标记，已保留任务。');
            }
            const key = error ? DIAGNOSTIC_ARCHIVE : ARCHIVE;
            const old = JSON.parse(host.localStorage.getItem(key) || '[]');
            if (!Array.isArray(old)) throw new Error('备份格式异常');
            const records = error ? mergeDiagnosticArchive(old, archiveDiagnosticRecord(job, error, Date.now()))
                : [...old.filter(x => x.id !== job.id), { id:job.id, key:job.key, finishedAt:job.finishedAt, archivedAt:Date.now(), error:null, body:bodyText(job) }];
            const next = JSON.stringify(records);
            if (next.length > STORE_LIMIT) throw new Error('备份空间已满');
            host.localStorage.setItem(key, next);
            if (host.localStorage.getItem(key) !== next) throw new Error('备份校验失败');
            removeArchivedTask(job);
            if (confirmedFailure) { cancelLater(reattachTimer); reattachTimer = null; }
            drop(job, { storageUpdated:true });
            log('reply:archived', { s: sid(job.key), failed: !!error, metadataOnly:!!error }); return true;
        } catch {
            log('reply:archive-failed', { s:sid(job.key) });
            notify('无法更新本机记录，任务未释放。请检查可用空间。'); return false;
        }
    }
    async function writeDirect(job) {
        let writtenIndex = -1;
        try {
            if (current().key !== job.key) { notify('请先切到这份聊天再写入。'); return; }
        if (job.commitUncertain || job.readbackPending || job.nativeReadbackOnly || replayReviewAt(job) || jobError(job)) { notify('请求失败、未完成或上次提交结果不确定，不能重复写入。'); return; }
            if (await reconcileExisting(job)) return;
            if (isGenerating() || nativeStream() || nativeSaving?.() === true || job.pendingDetach) { notify('酒馆正在生成或处理回复，请等它结束再写入。'); return; }
            const c = ctx(), index = markedIndex(job), got = parsed(job), text = String(got.text || '').trim();
            if (index < 0 || !text) { notify('没有找到可写入的位置或文本，可以改用“复制回复”。'); return; }
            writtenIndex = index;
            const message = c.chat[index];
            if (message.extra?.pt_finalized === job.id) { await saveCurrentChat(job.key, messageSnapshot(index, message)); drop(job); return; }
            const full = job.type === 'continue' && job.cont ? job.cont.mes + got.text : text;
            if (job.type === 'swipe' && Array.isArray(message.swipes)) {
                const slot = message.swipes.length > job.swipeIndex ? job.swipeIndex : message.swipes.push(full) - 1;
                message.swipes[slot] = full;
                if (Number(message.swipe_id) === slot) message.mes = full;
            } else {
                message.mes = full;
                if (Array.isArray(message.swipes) && message.swipes.length) message.swipes[Number(message.swipe_id) || 0] = full;
            }
            message.extra ||= {};
            if (got.reasoning && !message.extra.reasoning) message.extra.reasoning = got.reasoning;
            delete message.extra.pt_job;
            try { c.updateMessageBlock?.(index, message); } catch (error) { job.commitUncertain = true; throw error; }
            try { if (events.MESSAGE_UPDATED) await emitter.emit(events.MESSAGE_UPDATED, index); } catch (error) { job.commitUncertain = true; throw error; }
            message.extra.pt_finalized = job.id;
            await saveCurrentChat(job.key, messageSnapshot(index, message));
            log('write-direct', { s: sid(job.key), index, type: job.type });
            drop(job);
            notify('已把完整回复写入原来那条消息。');
        } catch (error) {
            job.saveFailed = true;
            if (current().key === job.key) {
                const message = writtenIndex >= 0 ? ctx().chat[writtenIndex] : null;
                if (message && !message.is_user) (message.extra ||= {}).pt_job = job.id;
            }
            persist(); logError('write-direct', error); notify(`写入失败，回复已保留，可重试：${shortError(error)}`);
        }
    }
    function stopSession(session) {
        const job = session.job;
        // A stop explicitly requested on one panel card belongs to that
        // task alone, even if another extension has a global stop listener.
        if (job?.sig?.hostStream && job.attached && job.status === 'running' && !job.detaching
            && !job.pendingDetach && session.key === current().key) {
            const processor = nativeStream();
            if (processor && deliveryContexts.get(job)?.processor === processor) {
                processor.abortController.abort();
            } else notify('当前读流已变化，未停止其他会话。');
            return;
        }
        if (session.key === current().key && (!job || (job.attached && !job.pendingDetach))) { try { ctx().stopGeneration(); } catch (error) { notify(`停止失败：${shortError(error)}`); } return; }
        if (job?.status === 'running') {
            if (!job.head) { job.status = 'stopped'; job.failure = new Error('用户停止生成'); job.finishedAt = Date.now(); try { job.ac.abort(); } catch {} persist(); queueRender(); notify('已停止，这次回复还没有收到内容。'); return; }
            // 保留已收到的部分，切回后照常写入。
            job.keepPartial = true; job.status = 'stopped';
            try { job.ac.abort(); } catch { /* ignore */ }
        }
        queueRender();
    }
    async function copyText(value, done) {
        try { await host.navigator.clipboard.writeText(value); notify(done); }
        catch {
            const area = element('textarea'); area.id = 'pt-diagnostic-text'; area.value = value; area.readOnly = true; area.style.cssText = 'width:calc(100% - 40px);height:180px';
            picker.replaceChildren(element('p', 'pt-muted', '浏览器不允许自动复制，请长按下面的文字全选后复制。'), area, button('返回', () => { pickerOpen = false; render(); }));
            pickerOpen = true; panelOpen = true; render(); area.focus(); area.select();
        }
    }
    function copyJob(job) {
        if (jobError(job)) { notify('请求未完整成功，请查看错误记录。'); return; }
        const { text, reasoning } = parsed(job);
        return copyText(text || reasoning || bodyText(job), '已复制回复文本。');
    }
    function diagnosticReport() {
        let appVersion = null;
        try { appVersion = doc.querySelector('#version_display, #version_display_welcome')?.textContent?.trim().slice(0, 80) || null; } catch { /* optional */ }
        return {
            plugin: VERSION, time: new Date().toISOString(), uptimeMs: Date.now() - startedAt,
            userAgent: host.navigator.userAgent, tauri: !!(host.__TAURI__ || host.__TAURI_INTERNALS__), app: appVersion,
            viewport: [host.innerWidth, host.innerHeight], visible: doc.visibilityState,
            hostContract: { abiVersion: Number.isInteger(host.__TAURITAVERN__?.abiVersion) ? host.__TAURITAVERN__.abiVersion : null, publicLogIndex: typeof host.__TAURITAVERN__?.api?.dev?.llmApiLogs?.index === 'function' },
            mainApi: (() => { try { return ctx().mainApi; } catch { return null; } })(),
            group: !!current().group, current: sid(curKey),
            lore: lore?.report(), cards: cards?.report(), floating: { ...floatingStats },
            state: { ...genState(), switching, switchingForMs: switching ? Date.now() - switchingSince : 0, reattachBusy, replayArmed: !!replayArm, fetchArmed: !!armed, parallelOn: isOn(), fetchHooked: host.fetch === parallelFetch, hasPromptEvent: !!events.GENERATE_AFTER_DATA, launcherSide, panelOpen, drafts: drafts.size },
            replyStorage: { ...storageStatus, manualSaveRetries: manualSaveRetries.size },
            backgroundWrite: { safeNativeCommit: settings.safeNativeCommit !== false, enabled: bgEnabled(), progress: settings.backgroundProgress === true, blocked: bgBlocked, active: bgActive, fast: settings.safeNativeCommit === false && settings.fastWriteBack !== false },
            sessions: [...sessions.values()].map(s => ({ s: sid(s.key), here: s.key === curKey, unread: s.unread,
                job: s.job ? { task: s.job.id, hostTrace: s.job.hostTrace || null, replayReleasedAt: s.job.replayReleasedAt || null, replayStoppedAt: s.job.replayStoppedAt || null, protocolEvidence: (jobError(s.job), s.job.protocolEvidence || null), readbackPending: !!s.job.readbackPending, readbackStage:s.job.readbackStage || null, type: s.job.type, phase: taskPhase(s.job), displayCode: taskDisplayOutcome(s.job, jobError(s.job))?.code ?? null, nativeEnded: !!s.job.nativeEnded, nativeSaveObserved: !!s.job.nativeSaveObserved, nativeSaveConfirmed: !!s.job.nativeSaveConfirmed, bgWritten: !!s.job.bgWritten, saveFailed: !!s.job.saveFailed, awaitingNativeSave: !!s.job.awaitingNativeSave, truncated: !!s.job.truncated, status: s.job.status, commitUncertain: !!s.job.commitUncertain, attached: s.job.attached, detaching: s.job.detaching, http: s.job.head?.status ?? null, bytes: s.job.bytes, created: s.job.created, mismatch: !!s.job.mismatch } : null })),
            errors, log: logs.map(entry => entry.length > 2 ? `${entry[0]} ${entry[1]} ${JSON.stringify(entry[2])}` : `${entry[0]} ${entry[1]}`),
        };
    }
    const exportDiagnostics = () => copyText(JSON.stringify(diagnosticReport(), null, 1), '诊断记录已复制，可以直接粘贴发送。');

    // ----- 提示音 -----
    const soundKey = 'parallel-tavern.completion-sound';
    let nightMode = false, soundEnabled = true, audioContext = null;
    try { nightMode = host.localStorage.getItem('parallel-tavern.night-mode') === 'on'; } catch { /* default */ }
    try { soundEnabled = host.localStorage.getItem(soundKey) !== 'off'; } catch { /* default */ }
    function unlockSound() {
        if (!soundEnabled || disposed) return;
        try {
            const Audio = host.AudioContext || host.webkitAudioContext;
            if (!Audio) return;
            audioContext ||= new Audio();
            if (audioContext.state === 'suspended') void audioContext.resume().catch(() => {});
        } catch { /* 音频限制不能影响聊天 */ }
    }
    function completionSound() {
        if (!soundEnabled || disposed || audioContext?.state !== 'running') return;
        try {
            const at = audioContext.currentTime;
            const gain = audioContext.createGain(); gain.connect(audioContext.destination);
            gain.gain.setValueAtTime(0, at);
            gain.gain.linearRampToValueAtTime(0.10, at + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.001, at + 0.6);
            const tone = audioContext.createOscillator(); tone.type = 'sine';
            tone.frequency.setValueAtTime(660, at); tone.frequency.setValueAtTime(880, at + 0.16);
            tone.connect(gain);
            tone.onended = () => { tone.disconnect(); gain.disconnect(); };
            tone.start(at); tone.stop(at + 0.65);
        } catch { /* 没有输出设备 */ }
    }
    host.addEventListener('pointerdown', unlockSound, true);
    host.addEventListener('keydown', unlockSound, true);
    teardown.push(() => {
        host.removeEventListener('pointerdown', unlockSound, true); host.removeEventListener('keydown', unlockSound, true);
        if (audioContext) void audioContext.close().catch(() => {});
    });
    // ----- 完成提醒：振动、系统通知、标题未读数。只针对后台会话（静默生成不会建任务）。 -----
    const alertOn = () => settings.completionAlert !== false;
    const notices = new Map();
    function completionAlert(job) {
        if (!alertOn() || disposed) return;
        const away = doc.hidden || job.key !== curKey;
        if (!away) return;
        try { host.navigator.vibrate?.([120, 60, 120]); } catch { /* 不支持振动 */ }
        if (settings.completionNotify !== true || !doc.hidden) return;
        try {
            if (host.Notification?.permission !== 'granted') return;
            const key = job.key;
            const outcome = taskDisplayOutcome(job, jobError(job));
            const note = new host.Notification('并行对话', { body: `${job.name || '角色'} · ${outcome?.label || '任务状态待查看'}`, tag: 'pt-' + key });
            notices.get(key)?.close?.(); notices.set(key, note);
            note.onclick = () => {
                try { host.focus(); } catch { /* ignore */ }
                try { note.close(); } catch { /* ignore */ }
                notices.delete(key);
                const session = sessions.get(key);
                if (session && !disposed) void openSession(session);
            };
            note.onclose = () => { if (notices.get(key) === note) notices.delete(key); };
        } catch { /* 通知不可用 */ }
    }
    const TITLE_MARK = /^\(\d+\) /;
    function updateTitle(count) {
        try {
            const base = doc.title.replace(TITLE_MARK, '');
            const next = !disposed && alertOn() && isOn() && count > 0 ? `(${count}) ${base}` : base;
            if (doc.title !== next) doc.title = next;
        } catch { /* ignore */ }
    }
    teardown.push(() => {
        try { doc.title = doc.title.replace(TITLE_MARK, ''); } catch { /* ignore */ }
        for (const note of notices.values()) { try { note.close(); } catch { /* ignore */ } }
        notices.clear();
    });

    // ----- 界面 -----
    let launcherVisible = settings.showLauncher !== false;
    const floatingStats = { dockUpdates:0, layouts:0, badgeMeasurements:0 };
    let panelOpen = false, pickerOpen = false, menuOpen = false, controlsKey = null;
    let launcherSide = null, launcherSignature = '', badgeSignature = '', titleSignature = '';
    let launcherRatio = 0.5;
    try {
        const dock = JSON.parse(host.localStorage.getItem('parallel-tavern.launcher-dock') || 'null');
        if (['left', 'right'].includes(dock?.side)) launcherSide = dock.side;
        if (Number.isFinite(dock?.ratio)) launcherRatio = Math.max(0, Math.min(1, dock.ratio));
    } catch { /* default position */ }
    let renderPending = false, pointerActive = false, toastTimer;
    const element = (tag, className, text) => {
        const node = doc.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    };
    const button = (text, fn, label = text) => {
        const node = element('button', 'pt-button', text);
        node.type = 'button'; node.title = label; node.setAttribute('aria-label', label);
        node.addEventListener('click', fn);
        return node;
    };
    const shortError = error => String(error?.message || error || '未知错误').slice(0, 240);
    function iconButton(label, name, action) {
        const node = button('', action, label); node.classList.add('pt-icon-button');
        const paths = { minus: 'M5 12h14', more: 'M5 12h.01M12 12h.01M19 12h.01' };
        const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'pt-icon'); svg.setAttribute('aria-hidden', 'true');
        const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path'); path.setAttribute('d', paths[name] || paths.more);
        svg.append(path); node.append(svg); return node;
    }
    const portraitCache = new Map();
    function stablePortrait(slot, item) {
        const id = slot + '|' + item.avatar + '|' + item.name;
        let face = portraitCache.get(id);
        if (!face) {
            face = portrait(item, false);
            portraitCache.set(id, face);
            if (portraitCache.size > 60) portraitCache.delete(portraitCache.keys().next().value);
        }
        return face;
    }
    function portrait(item, lazy = true) {
        const face = element('span', 'pt-portrait', [...(item.name || '聊')][0]);
        face.setAttribute('aria-hidden', 'true');
        try {
            const url = item.avatar && ctx().getThumbnailUrl?.('avatar', item.avatar);
            if (url) {
                const img = doc.createElement('img'); img.alt = ''; if (lazy) { img.loading = 'lazy'; img.decoding = 'async'; } img.src = url;
                img.addEventListener('error', () => img.remove(), { once: true }); face.append(img);
            }
        } catch { /* 缩略图不可用时保留首字 */ }
        return face;
    }
    const launcher = button('并行', event => {
        if (launcherSide) { expandLauncher(); panelOpen = true; pickerOpen = false; render(); return; }
        if (settings.avatarQuickSwitch === true && event.detail > 0) {
            const face = [...launcher.querySelectorAll('[data-pt-session]')].reverse().find(node => {
                const r = node.getBoundingClientRect();
                return event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
            });
            const session = face && sessions.get(face.dataset.ptSession);
            if (session) { log('face:tap', { s: sid(session.key), index: [...sessions.keys()].indexOf(session.key) }); void openSession(session); return; }
        }
        panelOpen = !panelOpen; pickerOpen = false; render();
    });
    launcher.id = 'pt-launcher'; launcher.dataset.ttMobileSurface = 'free-window';
    if (launcherSide) { launcher.dataset.side = launcherSide; launcher.dataset.ptDragged = 'true'; }
    const completionBadge = element('span'); completionBadge.id = 'pt-completion-badge'; completionBadge.hidden = true; completionBadge.setAttribute('aria-hidden', 'true');
    const panel = element('section'); panel.id = 'pt-panel'; panel.hidden = true;
    panel.setAttribute('aria-label', '并行角色会话'); panel.dataset.ttMobileSurface = 'free-window';
    const picker = element('section'); picker.id = 'pt-picker'; picker.hidden = true;
    const lore = installChatLore?.({
        ctx, current, settings, save, isOn, events, on, worldInfo, notify, doc, button, element,
        active: key => !disposed && current().key === key && sessions.has(key),
        busy: key => switching || reattachBusy || !!replayArm || isGenerating() || !!nativeStream()
            || nativeSaving?.() === true || !!sessions.get(key)?.job,
    });
    const cards = installCardFolding?.({ host, doc, settings, save, isOn, on, events });
    if (cards) teardown.push(cards.dispose);
    const toast = element('div'); toast.id = 'pt-toast'; toast.hidden = true; toast.setAttribute('role', 'status');
    const handoffIndicator = element('div'); handoffIndicator.id = 'pt-handoff'; handoffIndicator.hidden = true;
    handoffIndicator.setAttribute('role', 'status'); handoffIndicator.setAttribute('aria-live', 'polite');
    const handoffLabel = element('span'); handoffIndicator.append(handoffLabel);
    const safeArea = element('div');
    safeArea.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)';
    doc.body.append(launcher, panel, toast, completionBadge, safeArea, handoffIndicator);
    teardown.push(() => { doc.body.removeAttribute('data-pt-handoff'); for (const node of [launcher, panel, toast, completionBadge, safeArea, handoffIndicator]) node.remove(); });

    // Native stop/send controls describe the one foreground consumer, not the
    // retained network requests. Show an explicit handoff state over that spot
    // while it is released/reconnected; keep all native flags/events intact.
    function updateHandoff() {
        const job = sessions.get(current().key)?.job;
        const pending = shouldShowPendingHandoff(job, jobError(job));
        const visible = !disposed && isOn() && !!((switching && jobs.size) || reattachBusy || replayArm || pending);
        handoffIndicator.hidden = !visible;
        if (!visible) { doc.body.removeAttribute('data-pt-handoff'); return; }
        const running = [...jobs.values()].some(item => item.status === 'running');
        const label = switching ? (running ? '切换中 · 后台继续生成' : '正在切换对话') : (running ? '接回中 · 后台继续生成' : '正在接回回复');
        if (handoffLabel.textContent !== label) handoffLabel.textContent = label;
        let rect;
        for (const id of ['rightSendForm', 'mes_stop', 'send_but', 'send_textarea']) {
            const candidate = doc.getElementById(id)?.getBoundingClientRect();
            if (candidate?.width && candidate.height) { rect = candidate; break; }
        }
        if (!rect) { handoffIndicator.hidden = true; doc.body.removeAttribute('data-pt-handoff'); return; }
        const size = 26, viewport = host.visualViewport;
        const leftBound = viewport?.offsetLeft || 0, topBound = viewport?.offsetTop || 0;
        const width = viewport?.width || host.innerWidth, height = viewport?.height || host.innerHeight;
        handoffIndicator.style.left = `${Math.max(leftBound + 8, Math.min(leftBound + width - size - 8, rect.right - size))}px`;
        handoffIndicator.style.top = `${Math.max(topBound + 8, Math.min(topBound + height - size - 8, rect.top + (rect.height - size) / 2))}px`;
        handoffIndicator.dataset.night = String(nightMode);
        doc.body.setAttribute('data-pt-handoff', 'true');
    }
    let handoffTimer = null;
    const scheduleHandoff = () => { if (handoffTimer === null && !disposed) handoffTimer = later(() => { handoffTimer = null; updateHandoff(); }, 60); };
    const handoffObserver = typeof host.MutationObserver === 'function' ? new host.MutationObserver(scheduleHandoff) : null;
    for (const id of ['send_but', 'mes_stop']) {
        const node = doc.getElementById(id); if (node) handoffObserver?.observe(node, { attributes: true, attributeFilter: ['style', 'class'] });
    }
    teardown.push(() => handoffObserver?.disconnect());

    function floatingBounds() {
        const v = host.visualViewport, css = host.getComputedStyle(safeArea), root = host.getComputedStyle(doc.documentElement);
        const usable = n => Number.isFinite(n) && n >= 80;
        const vw = usable(v?.width) ? v.width : (host.innerWidth || doc.documentElement.clientWidth || 360);
        const vh = usable(v?.height) ? v.height : (host.innerHeight || doc.documentElement.clientHeight || 640);
        const x = usable(v?.width) && Number.isFinite(v.offsetLeft) ? v.offsetLeft : 0;
        const y = usable(v?.height) && Number.isFinite(v.offsetTop) ? v.offsetTop : 0;
        const inset = (side, padding, limit) => Math.min(limit / 4, Math.max(0, parseFloat(root.getPropertyValue(`--tt-inset-${side}`)) || parseFloat(padding) || 0));
        return { left: x + inset('left', css.paddingLeft, vw) + 12, top: y + inset('top', css.paddingTop, vh) + 12,
            right: x + vw - inset('right', css.paddingRight, vw) - 12, bottom: y + vh - inset('bottom', css.paddingBottom, vh) - 12 };
    }
    function positionCompletionBadge() {
        if (completionBadge.hidden || launcherSide) return;
        const faces = [...launcher.querySelectorAll('[data-pt-session]')];
        for (const badge of completionBadge.children) {
            const face = faces.find(node => node.dataset.ptSession === badge.dataset.ptSession);
            if (badge.hidden !== !face) badge.hidden = !face;
            if (!face) continue;
            // 放在自己头像的正上方居中：头像互相叠 4px，放右上角会像是下一个头像的角标。
            floatingStats.badgeMeasurements++;
            const r = face.getBoundingClientRect(), vw = host.innerWidth || doc.documentElement.clientWidth || 360;
            setStyle(badge, 'left', `${Math.max(2, Math.min(vw - 18, r.left + r.width / 2 - 8))}px`);
            setStyle(badge, 'top', `${Math.max(2, r.top - 10)}px`);
        }
    }
    function setStyle(node, key, value) {
        if (node.style.getPropertyValue(key) !== value || node.style.getPropertyPriority(key) !== 'important') node.style.setProperty(key, value, 'important');
    }
    function show(node, visible) {
        if ((node === launcher || node === completionBadge) && !launcherVisible) visible = false;
        if (node.hidden !== !visible) node.hidden = !visible;
        if (visible) {
            setStyle(node, 'visibility', 'visible');
            setStyle(node, 'opacity', '1');
            setStyle(node, 'position', 'fixed');
            if (node !== toast) setStyle(node, 'transform', 'none');
        }
    }
    function saveLauncherDock() {
        try { host.localStorage.setItem('parallel-tavern.launcher-dock', JSON.stringify({ side: launcherSide, ratio: launcherRatio })); } catch { /* optional */ }
    }
    function dockLauncher(side) {
        const b = floatingBounds(), r = launcher.getBoundingClientRect();
        launcherRatio = Math.max(0, Math.min(1, (r.top + r.height / 2 - b.top) / Math.max(1, b.bottom - b.top)));
        launcherSide = side; launcher.dataset.side = side; launcher.dataset.ptDragged = 'true';
        saveLauncherDock(); panelOpen = false; pickerOpen = false; render();
    }
    function expandLauncher() {
        const side = launcherSide;
        launcherSide = null; delete launcher.dataset.side;
        saveLauncherDock();
        const b = floatingBounds();
        launcher.style.setProperty('left', `${side === 'left' ? b.left : b.right - launcher.offsetWidth}px`, 'important');
        launcher.style.setProperty('top', `${Math.max(b.top, Math.min(b.bottom - launcher.offsetHeight, b.top + launcherRatio * (b.bottom - b.top) - launcher.offsetHeight / 2))}px`, 'important');
        launcherSignature = ''; render();
    }
    function draggable(node, handle) {
        let drag = null, suppressClick = false;
        node.addEventListener('pointerdown', e => {
            if (e.button !== 0 || drag || !handle(e.target)) return;
            suppressClick = false;
            const rect = node.getBoundingClientRect(), b = floatingBounds();
            const edge = rect.left <= b.left + 24 ? 'left' : rect.right >= b.right - 24 ? 'right' : null;
            drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: rect.left, top: rect.top, moved: false, edge, side: launcherSide };
            if (node === launcher) pointerActive = true;
            try { node.setPointerCapture?.(e.pointerId); } catch { /* WebView 可能已释放指针 */ }
        });
        node.addEventListener('pointermove', e => {
            if (!drag || e.pointerId !== drag.id) return;
            const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
            // 手指点按常带十来像素的抖动，阈值太小会把点按当成拖动而吞掉点击。
            if (Math.abs(dx) + Math.abs(dy) < (e.pointerType === 'mouse' ? 5 : 14) && !drag.moved) return;
            drag.moved = true; e.preventDefault();
            node.dataset.ptDragged = 'true';
            const bounds = floatingBounds();
            if (node === launcher && launcherSide) {
                launcherRatio = Math.max(0, Math.min(1, (drag.top + node.offsetHeight / 2 + dy - bounds.top) / Math.max(1, bounds.bottom - bounds.top)));
                keepFloatingVisible(); return;
            }
            const left = node === launcher && launcherSide ? (launcherSide === 'left' ? bounds.left : bounds.right - node.offsetWidth)
                : Math.max(bounds.left, Math.min(bounds.right - node.offsetWidth, drag.left + dx));
            const top = Math.max(bounds.top, Math.min(bounds.bottom - node.offsetHeight, drag.top + dy));
            for (const [k, v] of [['left', left + 'px'], ['top', top + 'px'], ['right', 'auto'], ['bottom', 'auto'], ['margin', '0']]) node.style.setProperty(k, v, 'important');
            if (node === launcher) positionCompletionBadge();
        });
        node.addEventListener('pointerup', e => {
            if (!drag || e.pointerId !== drag.id) return;
            const finished = drag; drag = null;
            suppressClick = finished.moved;
            if (node !== launcher) return;
            pointerActive = false;
            const dx = e.clientX - finished.x, dy = e.clientY - finished.y;
            if (Math.abs(dx) >= 32 && Math.abs(dx) > Math.abs(dy) * 1.3) {
                if (finished.side && (finished.side === 'left' ? dx > 0 : dx < 0)) expandLauncher();
                else if (!finished.side && finished.edge && (finished.edge === 'left' ? dx < 0 : dx > 0)) dockLauncher(finished.edge);
            }
            if (finished.side) saveLauncherDock();
            keepFloatingVisible();
        });
        const cancelDrag = e => {
            if (!drag || e.pointerId !== drag.id) return;
            suppressClick = drag.moved; drag = null;
            if (node === launcher) { pointerActive = false; keepFloatingVisible(); }
        };
        node.addEventListener('pointercancel', cancelDrag);
        node.addEventListener('lostpointercapture', cancelDrag);
        node.addEventListener('click', e => { if (suppressClick && e.detail > 0) { suppressClick = false; e.preventDefault(); e.stopImmediatePropagation(); } }, true);
    }
    draggable(launcher, () => true);
    draggable(panel, target => !!target.closest?.('.pt-heading, .pt-w-caption'));
    function keepFloatingVisible() {
        if (disposed) return;
        floatingStats.layouts++;
        const b = floatingBounds();
        const width = Math.max(1, b.right - b.left), height = Math.max(1, b.bottom - b.top);
        const compact = width < 600 || height < 500;
        const panelReserve = compact ? (launcher.offsetHeight || 56) + 18 : 146;
        const set = setStyle;
        set(panel, '--pt-books-space', Math.max(1, height - panelReserve - 3) + 'px');
        for (const node of [launcher, panel]) {
            set(node, 'max-width', `${width}px`);
            if (node === panel) { set(node, 'width', `${Math.min(364, width)}px`); set(node, 'max-height', `${Math.max(1, height - panelReserve)}px`); }
            if (node.hidden || !node.offsetHeight) continue;
            const rect = node.getBoundingClientRect();
            if (node === launcher && launcherSide) {
                set(node, 'top', `${Math.max(b.top, Math.min(b.bottom - rect.height, b.top + launcherRatio * height - rect.height / 2))}px`);
                set(node, 'left', `${launcherSide === 'left' ? b.left - 12 : b.right + 12 - rect.width}px`);
                set(node, 'right', 'auto'); set(node, 'bottom', 'auto'); set(node, 'margin', '0px');
                continue;
            }
            const preferredTop = node.dataset.ptDragged ? rect.top : b.bottom - rect.height - (node === panel ? panelReserve : compact ? 0 : 76);
            const top = Math.max(b.top, Math.min(b.bottom - rect.height, preferredTop));
            const left = node === launcher && launcherSide ? (launcherSide === 'left' ? b.left : b.right - rect.width)
                : Math.max(b.left, Math.min(b.right - rect.width, node.dataset.ptDragged ? rect.left : b.right - rect.width));
            set(node, 'top', `${top}px`); set(node, 'left', `${left}px`);
            set(node, 'right', 'auto'); set(node, 'bottom', 'auto'); set(node, 'margin', '0px');
        }
        if (!toast.hidden) {
            set(toast, 'max-width', `${width}px`);
            set(toast, 'left', `${(b.left + b.right) / 2}px`);
            set(toast, 'top', `${Math.max(b.top, b.bottom - toast.offsetHeight)}px`); set(toast, 'bottom', 'auto');
        }
        positionCompletionBadge();
        updateHandoff();
    }
    // 面板、悬浮入口、提示条的尺寸一变（列表加载完、搜索筛选、头像载入、展开设置…）就重新摆放。
    let floatingFrame = null;
    const scheduleFloatingLayout = () => {
        if (disposed || floatingFrame !== null) return;
        floatingFrame = host.requestAnimationFrame(() => { floatingFrame = null; if (!disposed) keepFloatingVisible(); });
    };
    const floatObserver = typeof host.ResizeObserver === 'function' ? new host.ResizeObserver(scheduleFloatingLayout) : null;
    for (const node of [panel, launcher, toast]) floatObserver?.observe(node);
    host.addEventListener('resize', scheduleFloatingLayout);
    host.visualViewport?.addEventListener('resize', scheduleFloatingLayout);
    host.visualViewport?.addEventListener('scroll', scheduleFloatingLayout);
    teardown.push(() => {
        floatObserver?.disconnect(); if (floatingFrame !== null) host.cancelAnimationFrame(floatingFrame);
        host.removeEventListener('resize', scheduleFloatingLayout);
        host.visualViewport?.removeEventListener('resize', scheduleFloatingLayout); host.visualViewport?.removeEventListener('scroll', scheduleFloatingLayout);
    });
    function notify(message) {
        toast.textContent = message; show(toast, true); keepFloatingVisible();
        cancelLater(toastTimer); toastTimer = later(() => show(toast, false), 6500);
    }

    panel.addEventListener('pointerdown', () => { pointerActive = true; }, true);
    const releasePointer = () => { pointerActive = false; };
    host.addEventListener('pointerup', releasePointer, true);
    host.addEventListener('pointercancel', releasePointer, true);
    teardown.push(() => { host.removeEventListener('pointerup', releasePointer, true); host.removeEventListener('pointercancel', releasePointer, true); });
    function queueRender() {
        if (renderPending || disposed) return;
        renderPending = true;
        later(() => { renderPending = false; if (!disposed) { if (pointerActive) queueRender(); else render(); } }, 160);
    }

    // 两步确认：第一次点击变成确认文字，4 秒内再点才执行。不依赖 window.confirm。
    let confirmId = null, confirmTimer = null, confirmSession = null;
    function confirmButton(label, sureLabel, id, action) {
        const sure = confirmId === id;
        const node = button(sure ? sureLabel : label, () => {
            if (!node.isConnected || !panelOpen || pickerOpen || disposed) return;
            cancelLater(confirmTimer);
            if (sure && confirmId === id && confirmSession === controlsKey) { confirmId = null; action(); render(); return; }
            confirmSession = controlsKey;
            confirmId = id; confirmTimer = later(() => { confirmId = null; queueRender(); }, 4000);
            render();
        }, sure ? sureLabel : label);
        if (sure) node.classList.add('pt-danger');
        return node;
    }
    function stateOf(session, detail = true) {
        const job = session.job, here = session.key === curKey;
        if (job?.commitUncertain) return { state: 'error', label: '后处理结果待确认 · 禁止重复执行' };
        if (job?.readbackPending) return { state: 'error', label: '已有回复待核对 · 不重复写入' };
        if (job?.saveFailed || job?.awaitingNativeSave) return { state: 'error', label: '聊天保存待确认 · 已保留任务' };
        if (job?.status === 'running') {
            if (!detail) return { state: 'busy', busy: true, label: '' };
            if (job.contextPending) return { state:'busy', busy:true, label:'后台接收中 · 等待原预设和处理流程' };
            if (job.sig?.stream && Date.now() - job.startedAt >= 30000) {
                parsed(job);
                const waiting = progressWait(job);
                if (waiting) return { state:'busy', busy:true, label:waiting };
            }
            if (here && job.attached && !job.detaching && !job.pendingDetach) return { state: 'busy', busy: true, label: '正在回复…' };
            const got = parsed(job);
            if (!got.text && !got.reasoning && job.head && wholeBody(job)) return { state: 'busy', busy: true, label: job.bytes ? `后台生成中 · 非流式·已接收 ${Math.max(1, Math.round(job.bytes / 1024))} KB` : '后台生成中 · 非流式·接收中' };
            return { state: 'busy', busy: true, label: got.text ? `后台生成中 · 已收到 ${got.text.length} 字` : got.reasoning ? `后台生成中 · 正在思考（${got.reasoning.length} 字）` : '后台生成中 · 等待首个字' };
        }
        if (job) return taskDisplayOutcome(job, jobError(job));
        if (here && isGenerating()) return { state: 'busy', busy: true, label: gen?.nativeOutput ? '前台处理中 · 完成后可切换' : '正在回复…' };
        return { state: 'idle', label: here ? '当前对话' : '待命' };
    }
    function preview(session) {
        try {
            if (jobError(session.job)) return '任务已保留，点“…”查看处理方式';
            if (session.job && (!session.job.attached || session.job.pendingDetach)) {
                const { text, reasoning } = parsed(session.job);
                if (text || reasoning) return (text || reasoning).slice(-200);
            }
            if (session.key === curKey) {
                const chat = ctx().chat;
                for (let i = chat.length - 1; i >= 0; i--) if (chat[i] && !chat[i].is_user && !chat[i].is_system) return String(chat[i].mes || '').slice(-200);
            }
        } catch { /* 尚未就绪 */ }
        return '';
    }
    function updateLauncher() {
        const all = [...sessions.values()];
        const states = all.map(session => stateOf(session, false));
        const running = states.filter(s => s.busy).length;
        const completed = all.filter(s => s.unread);
        const finished = completed.length > 0 || (!!fgFinishedKey && fgFinishedKey === curKey);
        const issues = states.filter(s => s.state === 'error' || s.state === 'review').length;
        const titleSig = `${alertOn() && isOn() ? completed.length : 0}|${doc.title}`;
        if (titleSig !== titleSignature) { updateTitle(completed.length); titleSignature = `${alertOn() && isOn() ? completed.length : 0}|${doc.title}`; }
        const sig = JSON.stringify([isOn(), launcherSide, launcherVisible, running, issues, finished, all.map(s => [s.key, s.name, s.avatar, !!s.unread])]);
        if (sig === launcherSignature) return false;
        floatingStats.dockUpdates++;
        launcher.dataset.state = running ? 'generating' : issues ? 'attention' : finished ? 'completed' : 'idle';
        {
            const dock = element('span', 'pt-dock'), faces = element('span', 'pt-dock-faces');
            for (const s of all) { const face = stablePortrait('dock:' + s.key, s); face.dataset.ptSession = s.key; face.dataset.unread = String(!!s.unread); faces.append(face); }
            if (!all.length) faces.append(portrait({ name: '并' }));
            const label = element('span', 'pt-dock-label', issues ? `${issues} 个需处理` : completed.length ? `${completed.length} 个待查看` : '并行会话');
            label.append(element('span', 'pt-dock-note', !isOn() ? '点击开启' : running ? `${running} 个正在回复` : '点开查看会话'));
            dock.append(faces, label);
            launcher.replaceChildren(dock);
        }
        // 角标显示卡片在面板里的固定序号，与通知里的“卡 N”一致。
        const order = [...sessions.keys()];
        const nextBadge = JSON.stringify(completed.map(s => [s.key, order.indexOf(s.key)]));
        if (nextBadge !== badgeSignature) {
            badgeSignature = nextBadge;
            completionBadge.replaceChildren(...completed.map(s => { const badge = element('span', 'pt-avatar-badge', String(order.indexOf(s.key) + 1)); badge.dataset.ptSession = s.key; return badge; }));
        }
        show(completionBadge, completed.length > 0 && !launcherSide);
        const summary = [running && `${running} 个正在回复`, issues && `${issues} 个需处理`, !issues && completed.length && `${completed.length} 个待查看`].filter(Boolean).join('，');
        const label = ['并行对话', summary, launcherSide ? '点击或向内滑动展开' : '拖到边缘后向外滑动可收起'].filter(Boolean).join('，');
        launcher.title = label; launcher.setAttribute('aria-label', label);
        launcherSignature = sig;
        return true;
    }
    function applyTheme() { for (const node of [panel, launcher, toast, completionBadge]) if (node.dataset.night !== String(nightMode)) node.dataset.night = String(nightMode); }
    function setNightMode(value) {
        nightMode = !!value;
        try { host.localStorage.setItem('parallel-tavern.night-mode', nightMode ? 'on' : 'off'); } catch { /* ignore */ }
        applyTheme(); render();
        host.dispatchEvent(new host.CustomEvent('pt-night-mode', { detail: nightMode }));
    }
    function render() {
        if (disposed) return;
        if (confirmId && (!panelOpen || pickerOpen || confirmSession !== controlsKey)) {
            cancelLater(confirmTimer); confirmId = null;
        }
        applyTheme(); updateLauncher();
        const expanded = String(!launcherSide && panelOpen);
        if (launcher.getAttribute('aria-expanded') !== expanded) launcher.setAttribute('aria-expanded', expanded);
        show(panel, panelOpen); picker.hidden = !pickerOpen; show(launcher, true);
        // 重建面板会丢掉焦点（键盘、读屏用户）：记下焦点在哪张卡的哪个按钮上，重建后放回同一位置。
        const focused = doc.activeElement && doc.activeElement !== panel && panel.contains(doc.activeElement) ? focusMark(doc.activeElement) : null;
        // 先填内容再定位：面板高度随内容变化，按旧高度定位会把下半截推到屏幕外。
        if (panelOpen) buildPanel();
        panel.classList.toggle('pt-lore-open', panelOpen && pickerOpen && picker.firstElementChild?.classList.contains('pt-books'));
        if (focused && !panel.contains(doc.activeElement)) restoreFocus(focused);
        keepFloatingVisible();
    }
    const FOCUSABLE = 'button, input, select, textarea, summary';
    function focusMark(node) {
        return { session: node.closest('[data-session]')?.dataset.session ?? null, label: node.getAttribute('aria-label') || node.textContent || '', cls: node.className, id: node.id };
    }
    function restoreFocus(mark) {
        if (!panelOpen || panel.hidden) return;
        const nodes = [...panel.querySelectorAll(FOCUSABLE)].filter(node => (node.closest('[data-session]')?.dataset.session ?? null) === mark.session);
        const target = (mark.id && nodes.find(node => node.id === mark.id)) || nodes.find(node => (node.getAttribute('aria-label') || node.textContent || '') === mark.label)
            || nodes.find(node => node.className === mark.cls) || null;
        try { target?.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    // Esc 关闭面板（含选择角色页），焦点回到悬浮入口。只处理焦点在本扩展界面里时，不抢酒馆自己的 Esc。
    const onPanelKey = event => {
        if (event.key !== 'Escape' || event.isComposing || !panelOpen) return;
        if (!panel.contains(event.target) && event.target !== launcher) return;
        event.preventDefault(); event.stopPropagation();
        panelOpen = false; pickerOpen = false; menuOpen = false; render();
        try { launcher.focus({ preventScroll: true }); } catch { /* ignore */ }
    };
    doc.addEventListener('keydown', onPanelKey, true);
    teardown.push(() => doc.removeEventListener('keydown', onPanelKey, true));
    function buildPanel() {
        if (pickerOpen) { if (picker.parentNode !== panel) panel.replaceChildren(picker); return; }
        panel.replaceChildren();
        const row = element('div', 'pt-row');
        const heading = element('span', 'pt-heading', 'Parallel');
        heading.append(element('span', 'pt-subheading', '并 行 会 话'));
        const add = button('＋ 打开对话', showPicker, '打开对话'); add.classList.add('pt-add');
        row.append(heading, ...(isOn() ? [add] : []), iconButton('收起', 'minus', () => { panelOpen = false; render(); }));
        panel.append(row);
        if (!isOn()) {
            const welcome = element('div', 'pt-welcome');
            welcome.append(element('p', 'pt-muted', '一个角色在回复，也能切去和另一个角色聊天。最多同时保留 3 个会话。不开启时就是普通聊天，本扩展不做任何处理。'));
            welcome.append(button('开启角色并行', () => {
                if (current().group) { notify('群聊暂不支持并行，请先打开一个单角色聊天。'); return; }
                setEnabled(true);
            }));
            panel.append(welcome);
            return;
        }
        const all = [...sessions.values()];
        const overview = element('div', 'pt-overview');
        if (storageStatus.state === 'failed' || storageStatus.state === 'limited') {
            panel.append(element('p', 'pt-error pt-storage-warning', storageStatus.state === 'failed'
                ? '后台回复未能保存到本设备，刷新后可能丢失。请先切回写入或复制回复。'
                : `有 ${storageStatus.omitted} 条后台回复超过本地保存容量，刷新后可能丢失。请先切回写入或复制回复。`));
        }
        const states = all.map(s => stateOf(s, false)), issues = states.filter(s => s.state === 'error' || s.state === 'review').length;
        overview.append(element('span', 'pt-live-count', `${states.filter(s => s.busy).length} 正在回复`), element('span', 'pt-ready-count', issues ? `${issues} 需处理` : `${all.filter(s => s.unread).length} 待查看`));
        panel.append(overview);
        const section = element('div', 'pt-section-label', '对话'); section.append(element('span', '', `${sessions.size} / ${MAX_SESSIONS}`)); panel.append(section);
        const list = element('div', 'pt-session-list'); panel.append(list);
        if (!all.length) list.append(element('p', 'pt-muted', current().group ? '群聊暂不支持并行。打开一个单角色聊天后即可使用。' : '打开一个角色聊天后，这里会出现会话。'));
        if (curKey && !sessions.has(curKey)) list.append(element('p', 'pt-muted', `当前打开的对话不在这 ${MAX_SESSIONS} 个会话里，它的回复不能转入后台。关闭下面任意一个会话后，重新进入该对话即可加入。`));
        for (const session of all) {
            const here = session.key === curKey, status = stateOf(session), job = session.job;
            const card = element('div', `pt-card${here ? ' pt-active' : ''}`);
            // Keep the orbit phase when the panel rebuilds around cached faces.
            card.style.setProperty('--pt-orbit-delay', `${-((Date.now() - startedAt) % 12000)}ms`);
            card.dataset.session = session.key; card.dataset.busy = String(!!status.busy); card.dataset.unread = String(!!session.unread); card.dataset.state = status.state;
            const sessionRow = element('div', 'pt-session-row');
            const open = button('', () => void openSession(session), '切换到此会话'); open.classList.add('pt-session-open');
            const copy = element('span', 'pt-session-copy'), title = element('span', 'pt-title');
            title.append(element('span', 'pt-name', session.name));
            if (here) title.append(element('span', 'pt-current', '当前'));
            else if (session.unread) title.append(element('span', 'pt-completed', '待查看'));
            copy.append(title, element('span', 'pt-chat-name', session.chatId), element('span', 'pt-preview', preview(session).replace(/\s+/g, ' ') || '点击进入对话'), element('span', 'pt-status', status.label));
            open.append(stablePortrait('card:' + session.key, session), copy); sessionRow.append(open);
            const more = iconButton('会话操作', 'more', () => { controlsKey = controlsKey === session.key ? null : session.key; render(); });
            more.setAttribute('aria-expanded', String(controlsKey === session.key)); sessionRow.append(more); card.append(sessionRow);
            if (controlsKey === session.key) {
                const controls = element('div', 'pt-actions');
                const failed = !!jobError(job);
                const protectedJob = job && (job.readbackPending || job.commitUncertain || job.saveFailed || job.awaitingNativeSave);
                if (failed && !protectedJob) {
                    controls.classList.add('pt-review');
                    if (!here) controls.append(button('切回处理', () => void openSession(session)));
                    else if (job.attached || job.bgWritten) controls.append(element('span','pt-muted','正在等待酒馆完成处理，已保留任务。'));
                    else {
                        const note = element('span','pt-muted',status.code === 'structured_pending'
                            ? '请先在聊天里核对回复。若不确定，请暂时保留。释放只留诊断，不保留任务里的回复，不改聊天或自动发送。'
                            : '旧任务挡住了新发送。释放只留诊断，不保留任务里的回复片段。聊天和草稿不变，不会自动发送。');
                        note.setAttribute('role','status');
                        controls.append(note, confirmButton('仅留诊断并释放', '确认释放此任务', 'archive:' + job.id, () => {
                            if (archiveDetached(job, true)) {
                                controlsKey = null;
                                notify('旧任务已释放，草稿已保留。需要发送时请手动点击。');
                            }
                        }), button('暂时保留', () => { controlsKey = null; render(); }));
                    }
                }
                if (status.busy) controls.append(button('停止生成', () => stopSession(session)));
                if (here && job?.legacyReview) {
                    const review = job.legacyReview;
                    const clock = new Date(chatTimestamp(review.genFinished)).toTimeString().slice(0,8);
                    controls.append(button(`确认第 ${review.swipe+1} 个分支 · ${clock}`,()=>requestExistingReadback(job,review)));
                    controls.append(element('span','pt-muted','确认后再次读档，只解除待核对状态。'));
                } else if (here && (job?.readbackPending || (replayReviewAt(job) && !jobError(job)))) controls.append(button('重新核对已有回复', () => requestExistingReadback(job)));
                if (job && !job.nativeReadbackOnly && !replayReviewAt(job) && !job.attached && job.status !== 'running' && job.head && job.mismatch && here && !jobError(job) && markedIndex(job) >= 0) controls.append(button('直接写入原消息', () => void writeDirect(job)));
                if (job && !protectedJob && !failed && !job.attached && job.status !== 'running' && here && job.mismatch) controls.append(button('保留未写入回复并释放任务（不会加入聊天）', () => { if (archiveDetached(job)) { notify('旧任务记录已保留，不再占用会话。'); render(); } }));
                if (job && !job.attached && job.status !== 'running' && job.head && job.bytes > 0 && !jobError(job)) controls.append(button('复制回复', () => void copyJob(job)));
                if (lore) controls.append(button(here ? '世界书管理' : '切换并管理世界书', () => void showLore(session)));
                if (job && !failed && !protectedJob && !job.attached && !job.bgWritten) { const discard = confirmButton('丢弃回复', '再点一次确认丢弃', 'discard:' + job.id, () => { if (stillOwnsTask(sessions,session.key,job) && !jobError(job)) drop(job, { abort: true }); }); discard.classList.add('pt-danger'); controls.append(discard); }
                if (job?.bgWritten && !here) controls.append(element('span', 'pt-muted', '回复已存入聊天，切回即可看'));
                if (!here && !failed && !protectedJob) controls.append(job && !job.bgWritten ? confirmButton('关闭会话', job.status === 'running' ? '后台回复会被丢弃，再点确认' : '未写回的回复会被丢弃，再点确认', 'close:' + job.id, () => closeSession(session)) : button('关闭会话', () => closeSession(session)));
                if (!controls.childElementCount) controls.append(element('span', 'pt-muted', '这是当前对话'));
                card.append(controls);
            }
            list.append(card);
        }
        const footer = element('div', 'pt-footer');
        try { const count = JSON.parse(host.localStorage.getItem(ARCHIVE) || '[]').length; if (count) panel.append(button('复制已保留任务记录（' + count + '）', () => void copyText(host.localStorage.getItem(ARCHIVE) || '[]', '已复制本地备份，请注意隐私。'))); } catch { /* 保留原始备份 */ }
        try { const history = JSON.parse(host.localStorage.getItem(DIAGNOSTIC_ARCHIVE) || '[]'); if (Array.isArray(history) && history.length) panel.append(button('复制错误诊断记录（' + history.length + '）', () => void copyText(host.localStorage.getItem(DIAGNOSTIC_ARCHIVE) || '[]', '已复制错误诊断，不含聊天正文。'))); } catch { /* 不修改损坏的归档 */ }
        footer.append(button('退出并行', () => setEnabled(false)), element('span', '', `v${VERSION}`), button('设置', () => { menuOpen = !menuOpen; render(); })); panel.append(footer);
        if (menuOpen) {
            const menu = element('div', 'pt-menu');
            menu.append(button('收至左侧', () => dockLauncher('left')), button('收至右侧', () => dockLauncher('right')));
            const theme = button('夜间模式：' + (nightMode ? '开启' : '关闭'), () => setNightMode(!nightMode), '夜间模式');
            theme.setAttribute('role', 'switch'); theme.setAttribute('aria-checked', String(nightMode));
            const sound = button(`完成提示音：${soundEnabled ? '开启' : '关闭'}`, () => {
                soundEnabled = !soundEnabled;
                try { host.localStorage.setItem(soundKey, soundEnabled ? 'on' : 'off'); } catch { /* ignore */ }
                if (soundEnabled) unlockSound();
                render();
            }, '完成提示音');
            sound.setAttribute('role', 'switch'); sound.setAttribute('aria-checked', String(soundEnabled));
            const tips = element('details');
            tips.append(element('summary', '', '使用说明'), element('p', 'pt-muted', '发出消息后，从这里切到别的对话，原来的回复会在后台继续接收；切回时自动写入聊天。最多 3 个会话同时生成。刷新或退出页面会中断还没收完的回复，已收完但没写回的会保留。群聊与扩展自己发起的请求不转入后台。'));
            menu.append(theme, sound);
            if (cards) {
                const fold = button(`折叠重复卡片：${cards.enabled() ? '开启' : '关闭'}`, () => {
                    cards.toggle(); render();
                }, '折叠重复卡片');
                fold.setAttribute('role', 'switch'); fold.setAttribute('aria-checked', String(cards.enabled()));
                menu.append(fold, element('span', 'pt-muted pt-fold-count', cards.summary()));
            }
            menu.append(button('复制诊断', () => void exportDiagnostics()), tips); panel.insertBefore(menu, footer);
        }
    }
    function refreshLive() {
        if (disposed || !isOn() || pointerActive || doc.hidden) return;
        // 有的宿主在聊天加载失败、或换了聊天却没发出“聊天已切换”事件时，这里补一次同步，
        // 否则插件会一直以为还停在上一份聊天。
        if (isOn() && !switching && !reattachBusy && current().key !== curKey) {
            log('chat:drift', { from: sid(curKey) });
            fgFinishedKey = null; gen = null; clearArm(); building = null;
            chatSeenAt = Date.now();
            syncCurrent(); showPending(); updateHandoff(); queueRender(); scheduleReattach(50);
        }
        settle();
        if (updateLauncher()) scheduleFloatingLayout();
        if (!panelOpen || pickerOpen) return;
        if (menuOpen && cards) {
            const label = panel.querySelector('.pt-fold-count'), value = cards.summary();
            if (label && label.textContent !== value) label.textContent = value;
        }
        for (const card of panel.querySelectorAll('.pt-card[data-session]')) {
            const session = sessions.get(card.dataset.session);
            if (!session) continue;
            const status = stateOf(session);
            if (card.dataset.state !== status.state) { render(); return; }
            const label = card.querySelector('.pt-status'); if (label && label.textContent !== status.label) label.textContent = status.label;
            const snippet = card.querySelector('.pt-preview'), mark = (session.job?.bytes ?? -1) + ':' + (session.key === curKey ? ctx().chat?.length : '');
            // 没有新数据就不重算预览，减少生成中每秒的解析和字符串处理。
            if (snippet && snippet.dataset.mark !== mark) { snippet.dataset.mark = mark; const text = preview(session).replace(/\s+/g, ' ') || '点击进入对话'; if (snippet.textContent !== text) snippet.textContent = text; }
        }
    }
    const liveTimer = host.setInterval(refreshLive, 1000);
    teardown.push(() => host.clearInterval(liveTimer));

    // 角色搜索的排序方式，和名称搜索叠加使用；选择记在本机。
    const SORT_KEY = 'parallel-tavern.picker-sort';
    let pickerMemo = null;        // 进“其他对话”前的搜索词、排序和滚动位置，返回时还原
    function sortSelect() {
        const select = element('select'); select.id = 'pt-sort'; select.setAttribute('aria-label', '角色排序方式');
        for (const [value, label] of SORT_MODES) { const option = element('option', '', label); option.value = value; select.append(option); }
        let saved = 'recent';
        try { saved = host.localStorage.getItem(SORT_KEY) || saved; } catch { /* default */ }
        select.value = SORT_MODES.some(([value]) => value === saved) ? saved : 'recent';
        return select;
    }
    function saveSortMode(value) { try { host.localStorage.setItem(SORT_KEY, value); } catch { /* optional */ } }
    async function showLore(session) {
        const key = session.key;
        if (switching || !isOn() || disposed || !lore) return;
        if (current().key !== key) await openSession(session);
        if (disposed || switching || !isOn() || current().key !== key || sessions.get(key) !== session) return;
        const close = (hide = false) => { pickerOpen = false; panelOpen = !hide; render(); };
        pickerOpen = true; panelOpen = true;
        lore.show(picker, session, close);
        render(); panel.scrollTop = 0;
    }
    function showPicker() {
        const memo = pickerMemo; pickerMemo = null;
        pickerOpen = true; panelOpen = true;
        picker.replaceChildren();
        const row = element('div', 'pt-row');
        row.append(element('span', 'pt-heading', '打开对话'), button('返回', () => { pickerOpen = false; render(); }));
        const search = element('input'); search.id = 'pt-search'; search.placeholder = '搜索角色名称'; search.setAttribute('aria-label', '搜索角色名称');
        const sort = sortSelect();
        if (memo) { search.value = memo.search; if (SORT_MODES.some(([value]) => value === memo.sort)) sort.value = memo.sort; }
        const bar = element('div', 'pt-search-bar'); bar.append(search, sort);
        const list = element('div'); list.id = 'pt-character-list';
        const fill = () => {
            list.replaceChildren();
            const filter = search.value.toLocaleLowerCase();
            const characters = ctx().characters.filter(c => c?.avatar && String(c.name || '').toLocaleLowerCase().includes(filter));
            sortCharacters(characters, sort.value);
            for (const c of characters.slice(0, 120)) {
                const item = element('div', 'pt-character-choice');
                const recent = button('', () => void openSession({ avatar: c.avatar }), c.name);
                const copy = element('span', 'pt-character-copy', c.name);
                copy.append(element('span', 'pt-muted', '最近聊天'));
                recent.append(portrait(c), copy);
                const history = button('其他对话', () => { pickerMemo = { search: search.value, sort: sort.value, scroll: panel.scrollTop }; void showHistory(c); }, `${c.name}的其他对话`);
                const arrow = element('span', 'pt-history-arrow', '→'); arrow.setAttribute('aria-hidden', 'true'); history.append(arrow);
                item.append(recent, history); list.append(item);
            }
            if (!characters.length) list.append(element('p', 'pt-muted', '没有匹配角色'));
            if (characters.length > 120) list.append(element('p', 'pt-muted', '仅显示前 120 个，请继续输入名称筛选。'));
            keepFloatingVisible();
        };
        let searchTimer = null;
        search.addEventListener('input', () => { cancelLater(searchTimer); searchTimer = later(() => { searchTimer = null; if (search.isConnected) fill(); }, 150); });
        sort.addEventListener('change', () => { cancelLater(searchTimer); saveSortMode(sort.value); fill(); });
        picker.append(row, bar, list); fill(); render();
        if (memo) panel.scrollTop = memo.scroll;
    }
    async function showHistory(character) {
        pickerOpen = true; panelOpen = true; picker.replaceChildren();
        const row = element('div', 'pt-row');
        row.append(element('span', 'pt-heading', character.name), button('返回', showPicker));
        const list = element('div'); list.id = 'pt-history-list';
        list.append(element('p', 'pt-muted', '正在读取聊天记录…')); picker.append(row, list); render();
        try {
            const response = await host.fetch('/api/characters/chats', {
                method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ avatar_url: character.avatar, ch_name: character.name }),
            });
            if (!response.ok) throw new Error(`读取聊天记录失败（HTTP ${response.status}）`);
            const data = await response.json();
            // 角色还没有聊天文件时酒馆返回 { error: true }；聊天大小明确为 0 时按空列表显示。
            const noChats = !!data?.error && Number(character.chat_size) === 0 && !chatTimestamp(character.date_last_chat);
            if (!noChats && (!data || data.error)) throw new Error('酒馆没有返回聊天记录');
            if (!list.isConnected || !pickerOpen) return;
            const chats = noChats ? [] : Object.values(data).filter(x => x && typeof x.file_name === 'string');
            const times = new Map(chats.map(chat => [chat, historyTime(chat)]));
            chats.sort((a, b) => (times.get(b) - times.get(a)) || b.file_name.localeCompare(a.file_name));
            list.replaceChildren();
            for (const chat of chats) {
                const name = chat.file_name.replace(/\.jsonl$/i, '');
                const item = button('', () => void openSession({ avatar: character.avatar, chatId: name }), name);
                item.append(element('span', 'pt-history-name', name), element('span', 'pt-muted', `${chat.last_mes || ''}${chat.mes ? ' · ' + String(chat.mes).replace(/\s+/g, ' ').slice(-90) : ''}`));
                list.append(item);
            }
            if (!chats.length) list.append(element('p', 'pt-muted', '暂无其他聊天记录，可返回打开最近聊天。'));
            keepFloatingVisible();
        } catch (error) {
            if (!list.isConnected || !pickerOpen) return;
            list.replaceChildren(element('p', 'pt-error', shortError(error)), button('重试', () => void showHistory(character)));
        }
    }

    // 生成中直接点原生角色列表，酒馆会拒绝切换；这里接管成“转入后台再切换”。
    const captureCharacterClick = event => {
        if (!isOn()) return;
        const target = event.target?.closest?.('.character_select[data-chid], .character_select[chid]');
        if (!target) return;
        // 批量编辑（多选角色）时的点击交给酒馆自己处理。
        if (event.target.closest('.bulk_select_checkbox, .group_overlay_mode_select') || doc.getElementById('rm_print_characters_block')?.classList.contains('group_overlay_mode_select')) return;
        const character = ctx().characters[Number(target.dataset.chid ?? target.getAttribute('chid'))];
        if (!character?.avatar || (character.avatar === current().avatar && !switching)) return;
        // 会话已满、要打开的不是已有会话、而且什么都没在进行：照常让酒馆切换，只是不建卡。
        const known = [...sessions.keys()].some(key => key.startsWith(character.avatar + '\n'));
        if (!known && sessions.size >= MAX_SESSIONS && !switching && !reattachBusy && !replayArm && !bgActive && !isGenerating() && !isSwiping() && !nativeStream() && nativeSaving?.() !== true && !foregroundJob()
            && !nativeSaveChains.size && !nativeSaveFailures.has(current().key) && !sessions.get(current().key)?.job) return;
        event.preventDefault(); event.stopImmediatePropagation();
        void openSession({ avatar: character.avatar });
    };
    doc.addEventListener('click', captureCharacterClick, true);
    teardown.push(() => doc.removeEventListener('click', captureCharacterClick, true));

    const sendOnEnterMode = () => { try { return ctx().powerUserSettings?.send_on_enter; } catch { return null; } };
    // 酒馆按 UA 判断手机/平板；拿不到时用粗指针兜底。
    const mobileHost = () => {
        try { if (/Mobi|Android|iPhone|iPad|iPod|HarmonyOS/i.test(host.navigator.userAgent || '')) return true; } catch { /* ignore */ }
        try { return !!host.matchMedia?.('(pointer:coarse)')?.matches; } catch { return false; }
    };
    function showBlockedTask(job) {
        if (!stillOwnsTask(sessions,job.key,job) || current().key !== job.key) return;
        controlsKey = job.key;
        panelOpen = true; menuOpen = false; pickerOpen = false; confirmId = null;
        render();
        const target = panel.querySelector('.pt-active .pt-actions');
        if (!target) { notify('已保留上一任务，请在会话操作中查看原因。'); return; }
        const box = panel.getBoundingClientRect(), rect = target.getBoundingClientRect();
        if (rect.bottom > box.bottom) panel.scrollTop += rect.bottom - box.bottom + 8;
        else if (rect.top < box.top) panel.scrollTop += rect.top - box.top - 8;
    }
    const noteSendIntent = event => {
        // A returned chat can still have a detached response waiting for the
        // scheduled native replay. Starting another manual generation here would
        // fall through intercept() as an untracked request and block switching.
        // Allow the replay trigger itself, but keep user actions waiting until
        // that original response is attached or explicitly handled.
        // Ctrl/Alt+回车由酒馆转成点击“重新生成/继续”，走下面的点击判断。
        const enterSend = event.type === 'keydown' && event.key === 'Enter' && event.target?.id === 'send_textarea' && enterSends(event, sendOnEnterMode(), mobileHost());
        const sendClick = event.type === 'click' && !!event.target?.closest?.('#send_but');
        const wantsGeneration = event.type === 'click'
            ? event.target?.closest?.('#send_but, #option_regenerate, #option_continue, #mes_continue, #chat .swipe_right')
            : enterSend;
        let job = isOn() ? sessions.get(current().key)?.job : null;
        if (wantsGeneration && job && handled(job) && !isGenerating() && !nativeStream() && nativeSaving?.() !== true) { drop(job); job = null; }
        const nativeReplayClick = event.type === 'click' && !event.isTrusted && !!replayArm && replayArm.job === job;
        if (wantsGeneration && !nativeReplayClick && (!jobError(job) || canAutoArchiveFailure(job,jobError(job)))) {
            try { profile?.prepareSend?.(); }
            catch (error) { event.preventDefault(); event.stopImmediatePropagation(); notify(shortError(error)); return; }
        }
        if (wantsGeneration && !nativeReplayClick && manualSaveRetries.has(current().key)) { event.preventDefault(); event.stopImmediatePropagation(); log('send:manual-save-in-flight', {s:sid(current().key)}); return; }
        if (wantsGeneration && !nativeReplayClick && job?.commitUncertain) { event.preventDefault(); event.stopImmediatePropagation(); notify('上次消息后处理结果尚未确认，已保留回复，避免重复处理。'); return; }
        if (wantsGeneration && !nativeReplayClick && (job?.readbackPending || (job?.replayReleasedAt && !jobError(job)))) { event.preventDefault(); event.stopImmediatePropagation(); requestExistingReadback(job); return; }
        if (wantsGeneration && !nativeReplayClick && (nativeSaveFailures.has(current().key) || job?.saveFailed || job?.awaitingNativeSave)) {
            event.preventDefault(); event.stopImmediatePropagation();
            const key = current().key, owner = job;
            if (manualSaveRetries.has(key) || nativeSaveChains.has(key)) return;
            if (switching || reattachBusy || isGenerating() || isSwiping() || nativeStream() || nativeSaving?.() === true) {
                notify('原生流程尚未结束，暂不重试保存；输入内容已保留。'); return;
            }
            const retry = singleFlight(manualSaveRetries, key, async () => {
                if (disposed || current().key !== key || !stillOwnsTask(sessions, key, owner)
                    || switching || reattachBusy || isGenerating() || isSwiping() || nativeStream() || nativeSaving?.() === true)
                    throw new Error('聊天状态已改变，未执行保存重试');
                await saveCurrentChat(key);
            });
            if (retry.started) {
                notify('正在重试保存；不会重新调用模型。');
                void retry.promise.then(() => {
                    if (!disposed && current().key === key && stillOwnsTask(sessions, key, owner)) { settle(); scheduleReattach(50); queueRender(); }
                }, error => { if (!disposed && current().key === key && stillOwnsTask(sessions, key, owner)) notify('保存重试失败，回复已保留：' + shortError(error)); });
            }
            return;
        }
        if (wantsGeneration && isOn() && !nativeReplayClick && (switching || reattachBusy || job?.pendingDetach || (!isGenerating() && nativeStream()))) {
            event.preventDefault(); event.stopImmediatePropagation();
            log('send:blocked-handoff');
            notify('正在切换或处理回复，请稍后再发送；输入内容会保留。');
            return;
        }
        if (wantsGeneration && job?.attached && job.status !== 'running' && !nativeReplayClick) {
            event.preventDefault(); event.stopImmediatePropagation(); settle();
            if (!job.attached && jobError(job)) showBlockedTask(job);
            else notify('正在确认上一条回复的保存结果，输入内容已保留。');
            return;
        }
        if (wantsGeneration && job && !job.attached && !nativeReplayClick) {
            if (canAutoArchiveFailure(job, jobError(job)) && archiveDetached(job)) {
                if (sendClick || enterSend) sendIntentAt = Date.now();
                log('send:archived-previous-task', { s: sid(job.key) }); return;
            }
            event.preventDefault(); event.stopImmediatePropagation();
            log('send:blocked-pending-reply', { s: sid(job.key), replay: !!replayArm, mismatch: !!job.mismatch });
            if (jobError(job)) showBlockedTask(job);
            else if (!job.mismatch) {
                scheduleReattach(50);
                notify('这份聊天的后台回复正在接回，请稍后再发送；仍可切换其他会话。');
            } else { notify('上一任务结果待确认；可在会话操作中查看原因或安全保留记录。'); scheduleReattach(50); }
            return;
        }
        if (sendClick || enterSend) sendIntentAt = Date.now();
    };
    doc.addEventListener('click', noteSendIntent, true);
    doc.addEventListener('keydown', noteSendIntent, true);
    teardown.push(() => { doc.removeEventListener('click', noteSendIntent, true); doc.removeEventListener('keydown', noteSendIntent, true); });

    const onVisible = () => { if (doc.hidden || disposed) return; log('page:visible'); settle(); render(); scheduleReattach(300); };
    doc.addEventListener('visibilitychange', onVisible);
    teardown.push(() => doc.removeEventListener('visibilitychange', onVisible));

    const warnUnload = event => {
        if (!canReload()) { event.preventDefault(); event.returnValue = ''; }
    };
    host.addEventListener('beforeunload', warnUnload);
    teardown.push(() => host.removeEventListener('beforeunload', warnUnload));

    function dispose() {
        if (disposed) return;
        disposed = true;
        for (const resolve of sleepResolvers) resolve(); sleepResolvers.clear();
        for (const id of timers) host.clearTimeout(id); timers.clear();
        cancelLater(reattachTimer); cancelLater(toastTimer); releaseReplay();
        for (const job of jobs.values()) if (job.status === 'running' && (!job.attached || job.pendingDetach)) { try { job.ac.abort(); } catch { /* ignore */ } }
        profile?.dispose?.();
        for (const clean of teardown.splice(0)) { try { clean(); } catch { /* 逐项隔离 */ } }
        if (host[KEY] === controller) delete host[KEY];
    }
    function canReload() {
        return !disposed && !switching && !pendingSwitch && !reattachBusy && !replayArm && !(armed && Date.now() <= armed.until) && !buildingNow()
            && !isGenerating() && !isSwiping() && !nativeStream() && nativeSaving?.() !== true && !profile?.blocked && !bgActive
            && ![...jobs.values()].some(job => job.status === 'running' || !job.bgWritten)
            && !nativeSaveChains.size && !manualSaveRetries.size && !nativeSaveFailures.size && !drafts.size && !doc.getElementById('send_textarea')?.value;
    }
    const controller = {
        version: VERSION, mode: 'low-memory', canReload, openSession,
        show() { if (launcherSide) expandLauncher(); panelOpen = true; pickerOpen = false; render(); },
        setLauncherVisible(value) { launcherVisible = value !== false; render(); },
        setNightMode,
        setEnabled,
        isEnabled: isOn,
        dispose,
        exportDiagnostics, diagnosticReport,
        getActiveWindow: () => host,
        diagnostics: () => ({ version: VERSION, current: curKey, readings: [...readings].map(([k, v]) => [k.slice(0, 24), v]), restoring: restoringUntil > Date.now(), generating: isGenerating(), armed: !!armed, replay: !!replayArm,
            sessions: [...sessions.values()].map(s => ({ name: s.name, chatId: s.chatId, unread: s.unread, job: s.job ? { type: s.job.type, status: s.job.status, attached: s.job.attached, bytes: s.job.bytes, created: s.job.created, mismatch: !!s.job.mismatch } : null })) }),
    };
    host[KEY] = controller;

    if (isOn()) restore();
    syncCurrent();
    try { profile = installProfiles?.(host, { busy: () => isGenerating() || !!replayArm || !!nativeStream() || nativeSaving?.() === true, notify, trace: log }) || null; } catch (error) { console.warn('[并行对话] 角色配置记忆未启用', error); }
    render();
    scheduleReattach(800);
    return controller;
}

