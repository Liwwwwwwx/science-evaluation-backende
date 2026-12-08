const { randomUUID, createHash } = require('node:crypto');
const WebSocket = require('ws');
const { ADVANCED_RESEARCH_GATEWAY, publicServiceAddress } = require('./service-address');
const { createProcessRecorder } = require('../scoring/process-review');
const { createConversationEvents } = require('./conversation-events');
const { scoreView } = require('../scoring/score-view');
const { stackConfirmation } = require('./mission-confirmations');
const { createAlphaRsiSupplement } = require('./alpha-rsi-supplement');
const { createAutomaticReview } = require('./automatic-review');

const MAX_ANSWER_CHARS = 3 * 1024 * 1024;
// 接收上限与归档预算分开：下游团队的完整输出可能超过单条归档预算。
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_FRAMES = 100000;
const MAX_CHECKPOINTS = 200;
// 服务达到并发上限时会把提示当作最终正文返回；不能把它当成可评分回答。
const SERVICE_LIMIT_RE = /active session limit|Try again when another session finishes/i;

// 旧协议将任务复述、轮次和思考块混在正文中；只有用户可见的作答才算交付。
function hasVisibleMissionAnswer(text, details, question) {
  function hasAnswer(value) {
    if (typeof value !== 'string' || !value.trim()) return false;
    const { compact, viewers } = scoreView(value);
    if (viewers.some(item => item.type.endsWith('_VIEWER'))) return true;
    return compact.trim().split(/\n\s*\n/).some(block => {
      const part = block.trim();
      if (!part || part === question.trim() || /^(?:任务描述|题目复述|交付要求|关键限制)[：:]/.test(part)) return false;
      const sentences = part.split(/[。！？!?\n]+/).map(line => line.trim()).filter(Boolean);
      return sentences.some(line => !/^(?:请(?:稍候|稍等)|正在(?:准备|处理|计算|分析)|(?:我|我们)(?:将|会|先|来处理)|我的功能侧重|please wait|I(?:’ll|'ll| will)\b)/i.test(line));
    });
  }
  // AdvancedResearch 旧格式：任务复述 → Round → 开场白 → <think> → 作答。
  // 每轮分别判定，保留前一轮已经交付的答案。无轮次标记的服务仍直接读取可见正文。
  const rounds = text.split(/^#{1,6}[^\S\n]*↪[^\S\n]*\[\s*Round\s+\d+\s*\][^\S\n]*$/gim);
  const bodies = rounds.length === 1 ? [text] : rounds.slice(1).map(round => {
    const thinkingStart = round.search(/(?:^|\n)[ \t]*<think>/);
    return thinkingStart < 0 ? round : round.slice(thinkingStart);
  });
  return details.displayEvents.some(event => event.type === 'display.final_answer' &&
    ['end', 'exit'].includes(event.phase) && hasAnswer(event.content || event.delta)) ||
    hasAnswer(details.result?.answer) || hasAnswer(details.result?.content) || bodies.some(hasAnswer);
}

// ws 等待接收缓冲处理完成后再结束，避免原生客户端漏掉末尾帧和正常关闭帧。
function createMissionSocket(url) {
  return new WebSocket(url, { maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: true });
}

// Mission 的确认卡可能携带下游 taskid；只能在收到该卡的连接内答复。
// 默认 60 分钟，可由 EVALUATION_MISSION_TIMEOUT_MS 覆盖；服务端启动时校验并注入。
function createMissionEvaluator({ url, serviceKey = 'mission-material', timeoutMs = 60 * 60 * 1000, createSocket = createMissionSocket, generateSupplement = createAlphaRsiSupplement(), generateAnswers } = {}) {
  const target = new URL(url);
  const physicsMoe = serviceKey === 'physics-moe';
  const label = physicsMoe ? 'Physics MoE' : 'Mission';
  if (!['ws:', 'wss:'].includes(target.protocol) || (physicsMoe && (!/\/start\/?$/.test(target.pathname) || target.username || target.password || target.search || target.hash))) {
    throw new Error(physicsMoe ? 'Physics MoE 必须配置有效的 WebSocket 地址' : 'Mission 主服务必须配置 WebSocket 地址');
  }
  return {
    serviceAddress: publicServiceAddress(target),
    supportsInputFiles: true,
    scoreMode: 'none',
    async startQuestionRun({ question, history = [], inputFileMetadata }, { onText, onState = () => {}, feedbackContinuation = { sent: false } }) {
      const localTaskId = `evaluation-${serviceKey}-${randomUUID()}`;
      const sharedAdvancedGateway = serviceKey === 'advanced_research' && target.href === ADVANCED_RESEARCH_GATEWAY;
      const conversationId = sharedAdvancedGateway
        ? `conv_${Math.floor(Date.now() / 1000)}_${Math.floor(1000 + Math.random() * 9000)}`
        : null;
      const taskid = conversationId ? `${conversationId}/${localTaskId}` : localTaskId;
      const started = Date.now();
      const process = createProcessRecorder(started);
      const assetsBase = new URL(target); assetsBase.protocol = target.protocol === 'wss:' ? 'https:' : 'http:';
      const conversation = createConversationEvents({ baseUrl: assetsBase.origin });
      const transport = { state: 'connecting', openedAt: null, closedAt: null, closeCode: null, wasClean: null, lastFrameType: null, lastFrameAt: null, receivedFrames: 0 };
      const details = { process: process.data, progress: [], review: [], result: null, transport, ...(conversationId ? { conversationId } : {}), ...conversation.data };
      const processSteps = new Set();
      const seen = new Set();
      const automaticReviews = new Map(); const followupAbort = new AbortController();
      const openSummaries = new Set(); const completedSummaries = new Set();
      let socket; let timer; let errorTimer; let settled = false; let text = ''; let messageChain = Promise.resolve(); let frameCount = 0; let stateBytes = 0; let emitTimer; let received = false; let messageTooLarge = false;
      let resolveCompletion;
      const completion = new Promise(resolve => { resolveCompletion = resolve; });
      const emit = () => { clearTimeout(emitTimer); emitTimer = null; details.truncated ||= conversation.data.truncated; onState(structuredClone(details)); };
      const scheduleEmit = () => { if (!emitTimer) emitTimer = setTimeout(emit, 32); };
      const finish = error => {
        if (settled) return;
        settled = true; followupAbort.abort(); clearTimeout(timer); clearTimeout(errorTimer);
        transport.state = error ? 'failed' : 'closed'; transport.finishedAt = new Date().toISOString(); emit();
        try { socket?.close(); } catch {}
        resolveCompletion({ status: error ? 'error' : 'done', error: error || null, taskid, elapsedMs: Date.now() - started, details: structuredClone(details) });
      };
      const keep = value => {
        const size = Buffer.byteLength(JSON.stringify(value));
        if (size > MAX_RECORD_BYTES || stateBytes + size > MAX_STATE_BYTES) { details.truncated = true; return false; }
        stateBytes += size; return true;
      };
      function recordProgress(frame) {
        process.record(frame);
        const body = frame.data && typeof frame.data === 'object' && !Array.isArray(frame.data) ? frame.data : frame;
        const message = [body.message, body.text, body.content, body.title, frame.message, typeof frame.data === 'string' ? frame.data : null].find(value => typeof value === 'string' && value.trim());
        if (message) {
          details.progress.push({ text: message.slice(0, 1000) });
          if (details.progress.length > 50) details.progress.shift();
        }
      }
      async function replyToCheckpoint(frame) {
        const childId = frame.type === 'stack_planner_prompt_request' ? frame.request_id : frame.taskid || frame.task_id || taskid;
        if (typeof childId !== 'string' || !childId || childId.length > 200) return finish('Mission 确认请求的任务标识无效');
        if (frame.request_id != null && (!['string', 'number'].includes(typeof frame.request_id) || String(frame.request_id).length > 200)) return finish('Mission 确认请求标识无效');
        if (frame.type === 'display.followup_request' && frame.event_id != null && (typeof frame.event_id !== 'string' || !frame.event_id || frame.event_id.length > 200)) return finish('Mission 追问标识无效');
        const identity = frame.type === 'display.followup_request' && frame.event_id ? frame.event_id : frame.request_id ?? (frame.type === 'equations_request' ? frame.extractType : frame.type === 'temporarily_suspend_request' ? frame.stageid : null);
        const feedback = frame.type === 'user_input_request' && frame.parameters?.reason === 'adaptive_refactor' && frame.message === '本次生成是否符合用户需求';
        // 无 request_id 的满意度卡可在下一轮再次出现；同一输出位置的重传仍去重。
        const position = feedback && identity == null ? `:${text.length}:${completedSummaries.size}` : '';
        const key = `${frame.type}:${childId}:${identity == null ? createHash('sha256').update(JSON.stringify(frame)).digest('hex') : identity}${position}`;
        if (seen.has(key)) return;
        if (seen.size >= MAX_CHECKPOINTS) return finish('Mission 确认次数超过上限');
        seen.add(key);
        const continueOriginal = feedback && !feedbackContinuation.sent && !hasVisibleMissionAnswer(text, details, question);
        const approval = frame.type === 'display.followup_request' && frame.kind === 'approval';
        if (frame.type === 'display.followup_request' && frame.kind !== 'clarify' && !approval) {
          if (!keep(frame)) return finish('Mission 确认记录超过保存上限');
          details.review.push({ at: new Date().toISOString(), action: 'requested', source: 'service', request: frame });
          emit();
          return finish('Mission 追问类型尚未支持，已保存请求，未发送答复');
        }
        if (frame.type === 'requirement_review_request') {
          if (!keep(frame)) return finish('Mission 确认记录超过保存上限');
          if (!automaticReviews.has(childId)) automaticReviews.set(childId, createAutomaticReview({ taskid:childId, question, review:details.review, send:reply => socket.send(JSON.stringify(reply)), onRecord:emit, onError:finish, isActive:() => !settled && !followupAbort.signal.aborted, signal:followupAbort.signal, ...(generateAnswers ? {generateAnswers} : {}) }));
          await automaticReviews.get(childId)(frame);
          const saved = details.review.find(item => item.source === 'automatic' && String(item.requestId) === String(frame.request_id));
          if (!settled && followupAbort.signal.aborted && saved?.delivery !== 'sent') finish('Mission 连接已关闭，未能答复追问');
          return;
        }
        let decision;
        if (frame.type === 'stack_planner_prompt_request') {
          try { decision = stackConfirmation(frame); } catch (error) { return finish(error.message); }
        }
        let reply = decision ? decision.reply : frame.type === 'equations_request'
          ? { type: 'checkpoint.reply', taskid: childId, approved: true, params: { formulaKey: typeof frame.extractType === 'string' ? frame.extractType : '', selectedFormulas: {} } }
          : frame.type === 'temporarily_suspend_request'
            ? { type: 'checkpoint.reply', taskid: childId, approved: true, params: { action: 'continue' } }
          : approval
            ? { type: 'checkpoint.reply', taskid: childId, approved: false, params: { message: '' } }
            : { type: 'checkpoint.reply', taskid: childId, params: { message: '无' }, mission: true, approved: true };
        let summary = decision?.summary || (frame.type === 'equations_request' ? '自动确认公式，未新增人工选择。' : frame.type === 'temporarily_suspend_request' ? '自动确认继续执行。' : null);
        if (feedback) {
          const message = continueOriginal
            ? `请继续回答原题，在可见正文中直接给出完整的最终答案。原题：${question}`
            : '本轮测试到此结束，不追加问题。';
          reply = { type: 'checkpoint.reply', taskid: childId, approved: continueOriginal, params: { message } };
          if (frame.request_id != null) reply.request_id = frame.request_id;
          if (continueOriginal) {
            reply.mission = true;
            feedbackContinuation.sent = true;
            summary = '未见最终答案，请求继续回答原题（限一次）。';
          }
        }
        const record = { at: new Date().toISOString(), requestId: frame.request_id ?? null, taskId: childId, action: reply.approved === false ? 'stop' : 'continue', source: 'automatic', delivery: 'pending', ...(summary ? { summary } : {}), request: frame, reply };
        if (!keep(record)) return finish('Mission 确认记录超过保存上限');
        details.review.push(record);
        if (!feedback && !approval && (frame.type === 'user_input_request' || frame.type === 'display.followup_request')) {
          const questions = (Array.isArray(frame.questions) ? frame.questions : Array.isArray(frame.data?.questions) ? frame.data.questions : []).map(item => typeof item === 'string' ? item : item?.question).filter(item => typeof item === 'string' && item.trim()).slice(0,20);
          const title = typeof frame.message === 'string' ? frame.message.slice(0,500) : '';
          if (!title && !questions.length) { record.delivery = 'failed'; emit(); return finish('Mission 追问没有具体内容，无法自动补充'); }
          emit();
          try {
            const signal = AbortSignal.any([followupAbort.signal, AbortSignal.timeout(90000)]);
            const value = await Promise.race([generateSupplement({ question, title, questions, signal }), new Promise((_, reject) => { if (signal.aborted) reject(Error('aborted')); else signal.addEventListener('abort', () => reject(Error('aborted')), {once:true}); })]);
            if (settled) return;
            if (signal.aborted) { record.delivery = 'failed'; emit(); return finish('Mission 连接已关闭，未能答复追问'); }
            if (typeof value?.message !== 'string' || !value.message.trim() || value.message.length > 4000) throw Error('invalid');
            reply = { type:'checkpoint.reply', taskid:childId, params:{message:value.message.trim()}, mission:true, approved:true };
            record.action = 'apply'; record.reply = reply; record.answers = [{answer:value.message.trim()}]; record.model = value.model || null; record.summary = '已自动补充追问；假设请结合题目核对。';
          } catch { if (!settled) { record.delivery = 'failed'; emit(); finish('Mission 自动补充失败，未发送答复'); } return; }
        }
        try { socket.send(JSON.stringify(reply)); record.delivery = 'sent'; emit(); if (approval) finish('Mission 审批请求未自动批准'); }
        catch { record.delivery = 'failed'; emit(); finish('Mission 自动答复发送失败'); }
      }
      async function receive(event) {
        if (settled) return;
        if (++frameCount > MAX_FRAMES) return finish(`${label} 协议帧超过上限`);
        let raw = event && typeof event === 'object' && 'data' in event ? event.data : event;
        if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
        else if (raw instanceof ArrayBuffer) raw = Buffer.from(raw).toString('utf8');
        else if (raw && typeof raw.text === 'function') raw = await raw.text();
        if (settled) return;
        if (typeof raw !== 'string') return finish(`${label} 返回了不支持的数据帧`);
        const messageBytes = Buffer.byteLength(raw);
        if (messageBytes > MAX_MESSAGE_BYTES) {
          transport.rejectedFrameBytes = messageBytes; transport.maxFrameBytes = MAX_MESSAGE_BYTES;
          return finish(`${label} 数据帧超过接收上限（8 MiB）`);
        }
        let frame; try { frame = JSON.parse(raw); } catch {}
        received = true;
        transport.receivedFrames = frameCount; transport.lastFrameAt = new Date().toISOString();
        transport.lastFrameType = frame && typeof frame.type === 'string' ? frame.type.slice(0, 100) : 'text';
        if (frame && typeof frame === 'object' && !Array.isArray(frame)) {
          if (frame.type === 'timeline.event' && frame.event && typeof frame.event === 'object' && !Array.isArray(frame.event)) frame = frame.event;
          transport.lastJsonType = typeof frame.type === 'string' ? frame.type.slice(0, 100) : null;
          transport.lastJsonPhase = typeof frame.phase === 'string' ? frame.phase.slice(0, 40) : null;
          if (['error', 'requirement_review_error'].includes(frame.type)) {
            if (physicsMoe && keep(frame)) details.result = frame.data || frame;
            return finish(`${label} 返回执行错误`);
          }
          if (['requirement_review_request', 'user_input_request', 'adaptive_refactor', 'display.followup_request', 'stack_planner_prompt_request', 'equations_request', 'temporarily_suspend_request'].includes(frame.type)) {
            conversation.record(frame, text.length);
            if (physicsMoe) {
              if (keep(frame)) details.review.push({ at: new Date().toISOString(), action: 'requested', source: 'service', request: frame });
              return finish(`${label} 请求补充信息或确认`);
            }
            return replyToCheckpoint(frame);
          }
          if (typeof frame.type === 'string' && /(?:_request|\.request)$/.test(frame.type)) {
            conversation.record(frame, text.length);
            return finish(`${label} 交互尚未支持：${frame.type.slice(0, 100)}，已保存请求，未自动选择。`);
          }
          if (frame.type === 'text.delta' && typeof frame.delta === 'string' && !openSummaries.size) {
            if (text.length + frame.delta.length > MAX_ANSWER_CHARS) return finish(`${label} 回答超过保存上限`);
            text += frame.delta; onText(frame.delta);
            return;
          }
          if (['final', 'completed', 'close'].includes(frame.type)) {
            const finalText = [frame.content, frame.text, frame.answer, typeof frame.data === 'string' ? frame.data : frame.data?.content].find(value => typeof value === 'string' && value.trim());
            if (finalText) {
              const visible = text.replace(/^\[start\]/i, '').replace(/\[end\]$/i, '');
              if (finalText.startsWith(visible)) {
                const tail = finalText.slice(visible.length);
                if (text.length + tail.length > MAX_ANSWER_CHARS) return finish(`${label} 回答超过保存上限`);
                text += tail; if (tail) onText(tail);
              } else conversation.record({ ...frame, type: 'display.final_answer', event_id: frame.event_id || 'legacy-final', phase: 'end', content: finalText }, text.length);
            }
          }
          if (frame.type === 'display.final_answer') {
            // 生命周期独立于归档：归档超限、重复或迟到帧都不能掩盖未结束的总结。
            const identity = typeof frame.event_id === 'string' && frame.event_id ? `id:${frame.event_id}` : 'anonymous';
            const key = createHash('sha256').update(identity).digest('hex');
            if (['end', 'exit'].includes(frame.phase)) { openSummaries.delete(key); completedSummaries.add(key); }
            else if (!completedSummaries.has(key)) openSummaries.add(key);
          }
          if (['progress', 'retrieval_progress', 'retrival_progress', 'stage', 'phase_start', 'phase_end', 'stage_start', 'stage_end'].includes(frame.type)) recordProgress(frame);
          if (frame.type === 'display.process.step') {
            const step = frame.step_id || frame.event_id;
            const phaseKey = frame.phaseKey || frame.phase_key || (frame.source === 'mission_list_teams' ? 'team-discovery' : step);
            if (frame.status === 'running' && !processSteps.has(step)) { processSteps.add(step); process.record({ type: 'phase_start', phaseKey }); }
            if (['success', 'failed', 'skipped', 'warning'].includes(frame.status) && processSteps.has(step)) { processSteps.delete(step); process.record({ type: 'phase_end', phaseKey }); }
            process.record({ type: 'progress', message: [frame.title, frame.detail].filter(value => typeof value === 'string').join('：') });
          }
          if (frame.type === 'result' && keep(frame)) details.result = frame.data || frame;
          // 所有业务 JSON 均保留在结构化通道；不会落进普通正文。
          if (conversation.record(frame, text.length)) {
            if (frame.phase === 'delta') scheduleEmit(); else emit();
          }
          return;
        }
        // dual 模式的裸文本与最终总结增量是同一份内容，统一由总结卡展示。
        if (openSummaries.size) return;
        if (text.length + raw.length > MAX_ANSWER_CHARS) return finish(`${label} 回答超过保存上限`);
        text += raw; onText(raw);
        if (SERVICE_LIMIT_RE.test(text)) return finish(`${label} 服务当前达到并发上限，请稍后重试`);
      }
      try {
        socket = createSocket(target.href);
        socket.addEventListener('open', () => {
          if (settled) return;
          transport.state = 'open'; transport.openedAt = new Date().toISOString();
          try {
            const files = typeof inputFileMetadata === 'function' ? inputFileMetadata() : [];
            const request = { idea: question, taskid, user_name: 'science-evaluation', file_metadata: files, has_context: false };
            if (serviceKey === 'advanced_research' && target.href === ADVANCED_RESEARCH_GATEWAY) {
              request.type = serviceKey;
              request.has_context = history.length > 0;
              request.idea = JSON.stringify({ current_query: question, history });
              request.conversation_id = conversationId;
              request.team_type = serviceKey;
            }
            socket.send(JSON.stringify(request));
          }
          catch { finish(`${label} 请求发送失败`); }
        });
        socket.addEventListener('message', event => { messageChain = messageChain.then(() => receive(event)).catch(() => finish(`处理 ${label} 消息失败`)); });
        socket.addEventListener('close', event => {
          if (settled) return;
          followupAbort.abort();
          transport.closedAt = new Date().toISOString();
          transport.closeCode = Number.isInteger(event?.code) ? event.code : null;
          transport.wasClean = typeof event?.wasClean === 'boolean' ? event.wasClean : null;
          void messageChain.then(() => {
            if (messageTooLarge) return finish(`${label} 数据帧超过接收上限（8 MiB）`);
            const incomplete = openSummaries.size > 0;
            const visible = text.replace(/\[start\]|\[end\]/g, '').trim();
            if (physicsMoe && [1000, 1001].includes(transport.closeCode) && !details.protocolFrames.some(frame => frame.type === 'turn_complete' && typeof frame.data?.run_id === 'string' && frame.data.run_id && frame.data.conversation_id === taskid)) {
              return finish(`${label} 未返回本轮完成事件`);
            }
            const error = !received ? `${label} 连接未返回业务输出` : ![1000, 1001].includes(transport.closeCode) ? `${label} 连接中断（关闭码 ${transport.closeCode ?? '未知'}）${visible ? `：${visible.slice(-160)}` : ''}` : incomplete ? `${label} 最终总结未收到结束帧` : null;
            finish(error);
          });
        });
        socket.addEventListener('error', event => {
          if (settled) return;
          if (event?.error?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
            messageTooLarge = true; transport.maxFrameBytes = MAX_MESSAGE_BYTES;
            void messageChain.finally(() => finish(`${label} 数据帧超过接收上限（8 MiB）`));
            return;
          }
          transport.socketError = true; errorTimer = setTimeout(() => { void messageChain.finally(() => finish(`${label} WebSocket 连接错误`)); }, 50);
        });
        timer = setTimeout(() => finish(`${label} 执行超时`), timeoutMs);
      } catch { finish(`${label} WebSocket 连接失败`); }
      return { run: { id: taskid }, completion, cancel: () => finish('本次运行已结束') };
    },
    async getRunQuality() { return { status: 'absent', quality: null, error: null }; },
  };
}
module.exports = { createMissionEvaluator, createMissionSocket };
