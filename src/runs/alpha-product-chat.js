const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { TeamServiceError } = require('../errors');
const { createConversationEvents } = require('./conversation-events');
const { stackConfirmation } = require('./mission-confirmations');

const MATERIAL_INSPECTION_MODEL = 'intelligent-material-inspection';
const PRODUCT_TEAMS = {
  'alpha-web-material': { type: 'material', modelId: MATERIAL_INSPECTION_MODEL, label: 'ALPHA 产品 · 科学材料' },
  'alpha-web-ic': { type: 'IC', modelId: 'model_EDA', label: 'ALPHA 产品 · IC 总体设计' },
  'alpha-web-research': { type: 'advanced_research', modelId: 'physics', label: 'ALPHA 产品 · 高级研究' },
};

const PRODUCT_OUTPUT_TYPES = new Set([
  'display.process.step', 'display.team_output', 'display.final_answer', 'display.artifact', 'generated_files',
  'display.followups', 'display.recommendations', 'display.followup_request', 'display.followup_answer', 'display.supplement',
]);

function failure(message, status = 502) {
  return new TeamServiceError(status, 'ALPHA_PRODUCT_CHAT', message);
}

// 只接受 ALPHA 对外的 external_id。数据库自增的内部数字 id 不可作为重试锚点。
function externalMessageId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id && !/^\d+$/.test(id) ? id : null;
}

// 连接关闭或只收到了半帧时，不把残缺数据当成成功。调用方用原任务 ID 续接。
async function* frames(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      if (boundary.index > 16 * 1024 * 1024) throw failure('产品 SSE 单帧超过大小限制');
      const block = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (data) yield JSON.parse(data);
    }
    if (buffer.length > 16 * 1024 * 1024) throw failure('产品 SSE 单帧超过大小限制');
  }
}

function pendingReview(value) {
  if (!value?.checkpoint_id) return null;
  const data = value.payload || value;
  let questions = (data.questions || data.data?.questions || []);
  questions = (Array.isArray(questions) ? questions : []).map((q, index) => typeof q === 'string'
    ? { id: String(index), question: q } : q).filter(q => q?.question);
  if (!questions.length && data.kind !== 'approval' && ['user_input_request', 'display.followup_request', 'pending'].includes(data.type)) {
    questions = [{ id: 'message', question: data.message || '补充说明', required: true }];
  }
  return { requestId: value.checkpoint_id, title: data.title || data.message || '请确认产品任务条件', data, questions };
}

function checkpointReply(pending, input) {
  if (!pending || input?.requestId !== pending.requestId || !['continue', 'apply', 'stop'].includes(input.action)) throw failure('确认请求已变化，请刷新', 409);
  const data = pending.data;
  const answers = input.answers || [];
  if (!Array.isArray(answers) || answers.some(a => !a || typeof a.answer !== 'string' || !pending.questions.some(q => q.id === a.id))) throw failure('答复内容无效', 400);
  if (data.type === 'requirement_review_request') return { type: 'checkpoint.reply', schema_version: 1, taskid: data.taskid, request_id: data.request_id, action: input.action,
    ...(input.action === 'apply' ? { data: { edits: [], answers } } : {}) };
  if (data.type === 'stack_planner_prompt_request' && input.action !== 'stop') return stackConfirmation(data).reply;
  const message = answers.map(a => a.answer.trim()).filter(Boolean).join('\n') || (input.action === 'stop' ? '停止' : '继续');
  return { type: 'checkpoint.reply', taskid: data.taskid || data.request_id, approved: input.action !== 'stop',
    request_id: data.request_id, text: message, params: { message }, ...(['user_input_request', 'display.followup_request'].includes(data.type) && data.kind !== 'approval' && input.action !== 'stop' ? { mission: true } : {}) };
}

function createProductEvaluators(env, fetchImpl = fetch, binding = {}) {
  const { EVALUATION_ALPHA_WEB_ORIGIN: origin, EVALUATION_ALPHA_WEB_ACCOUNT: account, EVALUATION_ALPHA_WEB_PASSWORD: password } = env;
  if (!origin && !account && !password) return {};
  if (!origin || Boolean(account) !== Boolean(password)) throw Error('ALPHA 产品评测需同时配置服务地址、评测账号和密码');
  const url = new URL(origin);
  if (url.origin !== origin.replace(/\/$/, '') || !(url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw Error('ALPHA 产品地址须为 HTTPS 站点或本机 HTTP 代理的 origin');
  }
  const base = url.origin + '/api/v1';
  let loginPromise;
  function login() {
    if (!account) throw failure('请在账户菜单绑定 ALPHA 产品账号', 409);
    if (!loginPromise) {
      loginPromise = (async () => {
        const response = await fetchImpl(base + '/user/login', { method: 'POST', redirect: 'error',
          signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account, password }) });
        const result = await response.json();
        if (!response.ok || result.code !== 200 || !result.data?.token || !result.data.user_id) throw failure('产品评测账号登录失败');
        if (binding.userId && String(result.data.user_id) !== binding.userId) throw failure('产品账号身份已变化');
        return { token: result.data.token, userId: String(result.data.user_id), workspaceScope: result.data.workspace_scope };
      })().catch(() => { loginPromise = null; throw failure('产品评测账号登录失败，请检查连接和账号配置'); });
    }
    return loginPromise;
  }
  async function request(path, body, signal, owner, retryAuth = true) {
    const session = await login();
    if (session.userId !== owner) throw failure('产品评测账号发生变化，请新建评测', 409);
    const multipart = body instanceof FormData;
    const response = await fetchImpl(base + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + session.token, ...(multipart ? {} : { 'Content-Type': 'application/json' }) },
      ...(body !== undefined ? { body: multipart ? body : JSON.stringify(body) } : {}) });
    if (response.status === 401 && retryAuth) {
      await response.body?.cancel();
      if ((await login()) === session) loginPromise = null;
      return request(path, body, signal, owner, false);
    }
    if (!response.ok) {
      let upstreamMessage = '';
      try {
        const value = await response.json();
        upstreamMessage = [value?.message, value?.error?.message, value?.detail, typeof value?.error === 'string' ? value.error : '']
          .find(item => typeof item === 'string' && item.trim())?.trim() || '';
      } catch { /* 保留状态码兜底文案。 */ }
      const message = response.status === 409
        ? (upstreamMessage || '产品会话仍在处理上一条任务，请稍后重试。')
        : (upstreamMessage || '产品服务暂时不可用，请稍后重试。');
      const error = failure(message, response.status);
      error.upstreamHttpStatus = response.status;
      throw error;
    }
    return response;
  }

  async function uploadFiles(files, readFile, taskId, signal, owner) {
    const metadata = [];
    for (const id of new Set(files.map(file => file.id))) {
      signal.throwIfAborted();
      const { file, body } = readFile(id);
      const form = new FormData();
      form.append('taskid', taskId);
      form.append('files', new Blob([body], { type: file.type }), file.name);
      const response = await request('/uploadFile', form, signal, owner);
      const result = await response.json();
      const item = result.file_metadata?.[0];
      if (result.code !== 200 || result.summary?.failed_uploads || !item?.storage_key) {
        throw failure('ALPHA 未接收附件：' + file.name);
      }
      metadata.push({ ...item, name: item.original_filename || file.name, type: item.content_type || file.type });
    }
    return metadata;
  }

  function evaluator(team) {
    return {
      supportsInputFiles: true, serviceAdapterKey: 'alpha-web', serviceAddress: base + '/chat/messages', scoreMode: 'none',
      async verifyAccount() { return (await login()).userId; },
      async refreshArtifact(url, owner, signal) {
        const response = await request('/conversation/file-urls/refresh', { urls: [url] }, signal, owner);
        const result = await response.json();
        return result.data?.urls?.find(item => item.original_url === url)?.refreshed_url;
      },
      async activeTask(productSession, owner, signal) {
        if (!productSession?.conversationId) return null;
        const response = await request(`/chat/conversations/${encodeURIComponent(productSession.conversationId)}/active-task`, undefined, signal, owner);
        const result = await response.json();
        return result?.data?.task_id || result?.task_id || null;
      },
      async abortTask(taskId, owner, signal) {
        if (!taskId) return false;
        const response = await request(`/chat/tasks/${encodeURIComponent(taskId)}/abort`, {}, signal, owner);
        const result = await response.json().catch(() => null);
        return result?.code === 200 || result?.data?.accepted === true || response.ok;
      },
      async startQuestionRun({ question, productSession, productFiles = [], readProductFile, productRetryMessageId, productRetry = false }, { onText = () => {}, onState = () => {}, onTextReset = () => {} } = {}) {
        const turnId = randomUUID();
        let taskId = 'eval_' + turnId;
        let taskPath = '/chat/tasks/' + taskId;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60 * 60 * 1000)]);
        const retryAnchorMessageId = externalMessageId(productRetryMessageId || (productRetry ? productSession?.messageId : null));
        let owner, pending, submitted = false, cursor = -1, content = '', conversation = productSession?.conversationId,
          userMessageId = retryAnchorMessageId, terminal;
        let signalReady, stopRequest, modelId;
        const taskReady = new Promise(resolve => { signalReady = resolve; });
        let replyInFlight, stateTimer;
        const messages = [];
        function newMessage(identity = {}) {
          const message = { start: content.length, events: createConversationEvents({ baseUrl: base, maxBytes: 32 * 1024 * 1024, maxEventBytes: 16 * 1024 * 1024 }),
            ...(externalMessageId(identity.userMessageId) ? { userMessageId: externalMessageId(identity.userMessageId) } : {}),
            ...(externalMessageId(identity.assistantMessageId) ? { assistantMessageId: externalMessageId(identity.assistantMessageId) } : {}),
          };
          messages.push(message);
          return message;
        }
        const review = [];
        function details() {
          const displayEvents = [];
          const files = new Map();
          const productMessages = messages.map(message => {
            const boundary = { textStart: message.start, eventStart: displayEvents.length };
            for (const event of message.events.data.displayEvents) displayEvents.push(event);
            for (const file of message.events.data.artifacts) {
              const url = new URL(file.url);
              const key = JSON.stringify([url.origin, url.pathname, url.searchParams.get('versionId')]);
              files.set(key, { ...file, source: 'alpha_product' });
            }
            return boundary;
          });
          const productMessageIds = messages.map(message => ({
            ...(message.userMessageId ? { userMessageId: message.userMessageId } : {}),
            ...(message.assistantMessageId ? { assistantMessageId: message.assistantMessageId } : {}),
          })).filter(message => Object.keys(message).length);
          // 原位重试的目标可能不是会话尾部，不能被任务快照里更晚的用户消息覆盖。
          const firstMessageId = productRetry ? userMessageId : messages.findLast(message => message.userMessageId)?.userMessageId || userMessageId;
          return {
            displayEvents, productMessages, ...(productMessageIds.length ? { productMessageIds } : {}), artifacts: [...files.values()],
            ...(messages.some(message => message.events.data.truncated) ? { truncated: true } : {}),
            productSession: { ...(binding.owner ? { credentialOwner: binding.owner } : {}), conversationId: conversation, userId: owner, teamType: team.type, ...(modelId ? { modelId } : {}), taskId, ...(firstMessageId ? { messageId: firstMessageId } : {}) },
            pendingReview: pending || null, review: [...review],
          };
        }
        function emitState() {
          clearTimeout(stateTimer);
          stateTimer = null;
          onState(details());
        }
        function scheduleState() {
          if (!stateTimer) stateTimer = setTimeout(emitState, 32);
        }
        function conversationId(id) {
          if (!id) return;
          if (conversation && conversation !== id) throw failure('产品返回了不同的会话 ID，本轮上下文已中断');
          conversation = id;
        }
        function recordDisplay(event, message, snapshot = false) {
          if (!PRODUCT_OUTPUT_TYPES.has(event?.type)) return;
          const offset = Number.isSafeInteger(event.text_offset) && event.text_offset >= 0
            ? event.text_offset : content.length - message.start;
          // 快照的总结 delta 已合并到该序号，后续重送的旧增量不能再追加。
          const compacted = snapshot && event.type === 'display.final_answer' && event.phase === 'delta' && Number.isSafeInteger(event.seq);
          message.events.record(compacted ? { ...event, compacted_through_seq: event.seq } : event, offset);
          if (message.events.data.truncated) throw failure('产品展示事件超过评测归档上限，未能完整保存');
        }
        const hasAnswer = () => Boolean(content.trim() || messages.some(message =>
          message.events.data.artifacts.length || message.events.data.displayEvents.some(event =>
            ['display.final_answer', 'display.team_output'].includes(event.type) && (event.content || event.delta || '').trim())));
        function checkpoint(value) {
          pending = pendingReview(value);
          emitState();
        }
        function consume(event) {
          if (event.task_id && event.task_id !== taskId) throw failure('产品返回了不同的任务 ID');
          if (Number.isInteger(event.seq) && (event.seq < cursor || (event.seq === cursor && event.type !== 'task.snapshot'))) return;
          if (Number.isInteger(event.seq)) cursor = event.seq;
          if (event.type === 'task.snapshot') {
            conversationId(event.conversation_id);
            const previousContent = content;
            content = ''; messages.length = 0;
            let pendingUserMessageId;
            for (const message of event.messages || []) {
              const identity = {
                ...(message.role === 'user' ? {
                  userMessageId: message.user_message_id || message.user_external_id || message.external_id || message.id,
                } : {
                  assistantMessageId: message.assistant_message_id || message.assistant_external_id || message.external_id || message.id,
                }),
              };
              if (message.role === 'user') {
                pendingUserMessageId = externalMessageId(identity.userMessageId) || undefined;
                if (pendingUserMessageId && !productRetry) userMessageId = pendingUserMessageId;
                continue;
              }
              if (message.role !== 'assistant') continue;
              if (pendingUserMessageId && !identity.userMessageId) identity.userMessageId = pendingUserMessageId;
              pendingUserMessageId = undefined;
              const current = newMessage(identity);
              content += message.content || '';
              const display = message.display_events?.length ? message.display_events : message.content_json?.structured_events || [];
              for (const event of display) recordDisplay(event, current, true);
              // 内存快照用 timeline_events，落库后的历史消息用 protocol_frames。
              const frames = [...(message.content_json?.protocol_frames || []), ...(message.timeline_events || []).map(item => item.event)];
              for (const frame of frames) if (frame?.type === 'generated_files') recordDisplay(frame, current, true);
            }
            const latest = messages.at(-1);
            if (latest) {
              if (!latest.assistantMessageId && (event.assistant_message_id || event.assistant_external_id || event.external_id)) {
                latest.assistantMessageId = externalMessageId(event.assistant_message_id || event.assistant_external_id || event.external_id) || undefined;
              }
              if (!latest.userMessageId && (event.user_message_id || event.user_external_id)) {
                latest.userMessageId = externalMessageId(event.user_message_id || event.user_external_id) || undefined;
                if (latest.userMessageId && !productRetry) userMessageId = latest.userMessageId;
              }
            }
            if (content.startsWith(previousContent)) {
              if (content.length > previousContent.length) onText(content.slice(previousContent.length));
            } else { onTextReset(); onText(content); }
            checkpoint(event.pending_checkpoint?.submitted ? null : event.pending_checkpoint);
            terminal = event.terminal;
          } else if (event.type === 'conversation.created') {
            conversationId(event.conversation_id); onState(details());
          } else if (event.type === 'message.created') {
            const current = newMessage({
              assistantMessageId: event.assistant_message_id || event.assistant_external_id || event.external_id,
              userMessageId: event.user_message_id || event.user_external_id,
            });
            // ALPHA may send the user anchor on the same event as the assistant placeholder.
            if (event.user_message_id || event.user_external_id) {
              current.userMessageId = externalMessageId(event.user_message_id || event.user_external_id) || undefined;
              if (current.userMessageId) userMessageId = current.userMessageId;
            }
            emitState();
          } else if (event.type === 'text.delta' && typeof event.delta === 'string') {
            if (!messages.length) newMessage();
            if (stateTimer) emitState();
            content += event.delta;
            onText(event.delta);
          } else if (event.type === 'timeline.event' || PRODUCT_OUTPUT_TYPES.has(event.type)) {
            const inner = event.type === 'timeline.event' ? event.event : event;
            if (PRODUCT_OUTPUT_TYPES.has(inner?.type)) {
              recordDisplay(inner, messages.at(-1) || newMessage());
              scheduleState();
            }
            if (inner?.checkpoint_id && (inner.type?.endsWith('_request') || inner.type === 'display.followup_request')) checkpoint(inner);
          } else if (event.type === 'checkpoint.request') checkpoint(event);
          else if (event.type === 'checkpoint.accepted' && pending?.requestId === event.checkpoint_id) checkpoint(null);
          else if (event.type === 'done') {
            const doneUserMessageId = externalMessageId(event.user_message_id || event.user_external_id);
            if (doneUserMessageId) userMessageId = doneUserMessageId;
            const latest = messages.at(-1);
            const doneAssistantMessageId = externalMessageId(event.assistant_message_id || event.assistant_external_id || event.external_id);
            if (latest && doneAssistantMessageId && !latest.assistantMessageId) latest.assistantMessageId = doneAssistantMessageId;
            terminal = event;
          }
        }
        async function abortRemote() {
          if (submitted) await request(taskPath + '/abort', {}, AbortSignal.timeout(5000), owner).catch(() => {});
        }
        let setupError;
        try {
          const session = await login();
          owner = session.userId;
          modelId = session.workspaceScope === 'material_inspection_only' ? MATERIAL_INSPECTION_MODEL : team.modelId;
          // 旧版材料会话没有记录模块；续问由 ALPHA 按 conversation_id 沿用实际归属。
          if (conversation && team.type === 'material' && session.workspaceScope !== 'material_inspection_only') {
            modelId = productSession.modelId;
          }
          if (productSession && (!productSession.conversationId || productSession.userId !== owner || productSession.teamType !== team.type)) throw failure('无法沿用原产品会话，请新建评测');
          if (!conversation) {
            // 产品的下游团队要求复合 taskid（会话/任务）；先预创建会话，再发首轮。
            const response = await request('/conversation/conversation', { model_id: modelId }, signal, owner);
            const created = await response.json();
            conversation = created?.conversation?.id || created?.data?.conversation?.id || created?.data?.id;
            if (!conversation) throw failure('产品未返回会话标识，无法继续测评');
          }
          taskId = `${conversation}/${turnId}`;
          taskPath = '/chat/tasks/' + taskId;
        } catch (error) {
          setupError = error;
        }
        if (setupError) {
          return { run: { id: taskId }, completion: Promise.resolve({ status: 'error', taskid: taskId, details: details(),
            error: setupError instanceof TeamServiceError ? setupError.message : '产品对话中断或超时，请核对产品任务状态' }) };
        }
        const completion = (async () => {
          try {
            const metadata = await uploadFiles(productFiles, readProductFile, taskId, signal, owner);
            const prompt = question;
            let retryMessageId = externalMessageId(productRetryMessageId || (productRetry ? productSession?.messageId : null));
            if (productRetry && !retryMessageId) {
              if (!productSession?.taskId) throw failure('原产品任务缺少任务标识，无法安全原位重试', 409);
              const snapshotResponse = await request('/chat/tasks/' + encodeURIComponent(productSession.taskId), undefined, signal, owner);
              const snapshot = (await snapshotResponse.json()).data;
              if (snapshot?.task_id !== productSession.taskId || snapshot.conversation_id !== conversation ||
                  (snapshot.user_id != null && String(snapshot.user_id) !== String(owner))) throw failure('原产品任务与会话归属不匹配，无法安全原位重试', 409);
              retryMessageId = externalMessageId(snapshot.user_message_id || snapshot.user_external_id);
              if (!retryMessageId) {
                const candidates = (snapshot.messages || []).filter(message => message?.role === 'user' && message?.task_id === productSession.taskId)
                  .map(message => externalMessageId(message.user_message_id || message.user_external_id || message.external_id || message.id)).filter(Boolean);
                retryMessageId = candidates.length === 1 ? candidates[0] : null;
              }
              if (!retryMessageId) throw failure('原产品任务缺少唯一用户 message_id，无法安全原位重试', 409);
            }
            if (productRetry && retryMessageId) userMessageId = externalMessageId(retryMessageId);
            const retry = Boolean(productRetry || retryMessageId);
            const payload = { content: prompt, ...(metadata.length ? { file_metadata: metadata } : {}), team_type: team.type, model_id: modelId, conversation_id: conversation || null, task_id: taskId, protocol: 'events', stream: true,
              ...(retry && productSession?.taskId ? { previous_task_id: productSession.taskId } : {}),
              ...(retryMessageId ? { message_id: retryMessageId, replace_only: true } : {}),
            };
            for (let attempt = 0; attempt < 4 && !terminal; attempt++) {
              try {
                signal.throwIfAborted();
                submitted = true;
                const response = attempt === 0 ? await request(retry ? '/chat/messages/replace' : '/chat/messages', payload, signal, owner)
                  : await request(taskPath + '/events' + (cursor >= 0 ? '?after_seq=' + cursor : ''), undefined, signal, owner);
                signalReady(true);
                for await (const event of frames(response.body)) {
                  consume(event);
                  if (terminal) break;
                }
              } catch (error) {
                if (signal.aborted) throw error;
                if (error instanceof TeamServiceError) {
                  // 只有传输故障才适合查回。会话、任务或内容校验失败必须直接结束。
                  if (!retry || !error.upstreamHttpStatus) throw error;
                  if (attempt > 0 && [404, 410].includes(error.upstreamHttpStatus)) break;
                  if (error.upstreamHttpStatus < 500) throw error;
                }
              }
              if (!terminal && attempt < 3) await delay((attempt + 1) * 300, undefined, { signal });
            }
            await replyInFlight?.catch(() => {});
            if (!terminal && retry) {
              const response = await request(taskPath, undefined, signal, owner);
              const snapshot = (await response.json()).data;
              if (snapshot?.task_id !== taskId || snapshot.conversation_id !== conversation) throw failure('无法核对原位重试任务');
              if (snapshot.terminal && Array.isArray(snapshot.messages)) {
                consume({ ...snapshot, type: 'task.snapshot' });
              }
            }
            if (!terminal) throw failure('产品事件流中断，未能确认本轮完成');
            // 刚开场就停止时可能还没有正文可落库，但会话和已确认的停止仍然有效。
            const stopped = Boolean(stopRequest && (terminal.status === 'stopped' || (terminal.aborted && terminal.status === 'client_disconnected')) &&
              (terminal.persisted !== false || !hasAnswer()));
            if (!stopped && (!['success','completed'].includes(terminal.status) || terminal.aborted || terminal.incomplete || terminal.persisted === false)) {
              throw failure('产品任务未完整完成：' + String(terminal.error_code || terminal.status || '未知状态'));
            }
            // 每轮都从任务快照补齐本轮用户 external_id。只按 task_id 核对，
            // 不按题目正文猜测。旧部署没有该字段时保留会话和 taskId，后续重试安全拒绝。
            if (productSession || productRetry || stopRequest) {
              try {
                const response = await request(taskPath, undefined, AbortSignal.any([signal, AbortSignal.timeout(15000)]), owner);
                const snapshot = (await response.json()).data;
                if (snapshot?.task_id !== taskId || !snapshot.conversation_id ||
                    (snapshot.user_id != null && String(snapshot.user_id) !== String(owner))) {
                  const validationError = failure('无法核对产品任务所属会话');
                  validationError.retryValidation = true;
                  throw validationError;
                }
                conversationId(snapshot.conversation_id);
                userMessageId = externalMessageId(snapshot.user_message_id || snapshot.user_external_id) || userMessageId;
                if (!userMessageId) {
                  const candidates = (snapshot.messages || []).filter(message => message?.role === 'user' && message?.task_id === taskId)
                    .map(message => externalMessageId(message.user_message_id || message.user_external_id || message.external_id || message.id)).filter(Boolean);
                  if (candidates.length === 1) userMessageId = candidates[0];
                }
              } catch (error) {
                // 任务查询只是补充 external_id。网络失败或旧部署没有任务查询时，
                // 保留当前 task/conversation，后续重试再安全拒绝或重新解析。
                if (error?.retryValidation) throw error;
              }
            }
            pending = null;
            if (stopped) return { status: 'cancelled', taskid: taskId, details: { ...details(), generationStopped: true } };
            if (!hasAnswer()) throw failure('产品任务未返回回答正文');
            return { status: 'done', taskid: taskId, details: details() };
          } catch (error) {
            if (!terminal && !controller.signal.aborted) await abortRemote();
            pending = null;
            return { status: 'error', taskid: taskId, details: details(), error: error instanceof TeamServiceError ? error.message : '产品对话中断或超时，请核对产品任务状态' };
          } finally { clearTimeout(stateTimer); signalReady(false); }
        })();
        return { run: { id: taskId }, completion,
          stopGeneration() {
            if (!stopRequest) stopRequest = (async () => {
              if (!await taskReady || terminal) return;
              const response = await request(taskPath + '/abort', {}, AbortSignal.timeout(10000), owner);
              const ack = await response.json();
              if (ack.code !== 200) throw failure('产品未接受停止请求，请重试');
            })().catch(error => { stopRequest = null; throw error; });
            return stopRequest;
          },
          cancel() { controller.abort(); void abortRemote(); },
          async reply(input) {
            if (replyInFlight) throw failure('答复正在提交，请稍后再试', 409);
            const current = pending;
            const reply = checkpointReply(current, input);
            replyInFlight = (async () => {
              await request(taskPath + '/checkpoint/reply', { checkpoint_id: current.requestId, reply }, AbortSignal.timeout(15000), owner);
              review.push({ requestId: current.requestId, action: input.action, source: 'manual', delivery: 'sent', answers: input.answers || [], request: current.data });
              if (pending === current) checkpoint(null);
              else onState(details());
            })();
            try { await replyInFlight; } finally { replyInFlight = null; }
          },
        };
      },
    };
  }
  return Object.fromEntries(Object.entries(PRODUCT_TEAMS).map(([key, team]) => [key, evaluator(team)]));
}

module.exports = { PRODUCT_TEAMS, createProductEvaluators };
