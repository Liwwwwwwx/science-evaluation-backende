const { PRODUCT_TEAMS } = require('./alpha-product-chat');
const { TeamServiceError } = require('../errors');
const { ADVANCED_RESEARCH_GATEWAY } = require('./service-address');
const { fixedMaterial, describeChange, parseMaterialQuestion, applyChange, verifyMaterial } = require('./material-followup');
const { withAnswerArtifacts } = require('./answer-artifacts');
const { scoreView } = require('../scoring/score-view');
const { attachmentIds, resolveInputFiles, runFileInputs } = require('../input-files/store');

const fail = (status, message) => new TeamServiceError(status, 'RESEARCH_FOLLOWUP_UNAVAILABLE', message);
const MAX_HISTORY_CHARS = 60000;
const STOPPED = '已停止生成，可以重新生成。';
// 早期版本写入的提示保持可读，读取时统一成当前说法。
const LEGACY_MESSAGES = new Map([
  ['已手动终止本轮追问，可以重试。', STOPPED],
  ['上一次追问已中断，可以重新发送。', '上一次追问已中断，可以重新生成。'],
]);
// 仅列出已用原服务验证过的人工追问协议；自动运行不进入此模块。
const FOLLOWUP_FORMATS = new Map([
  ...Object.keys(PRODUCT_TEAMS).map(key => [key, 'product']),
  ['advanced_research', 'gateway'],
  ['mission-material', 'embedded'],
  ['physics-moe', 'embedded'],
  ['alpha-combined-rsi', 'embedded'],
  ['alpha-rsi', 'fields'],
  ['new-material-rsi', 'fields'],
  ['new-material', 'material'],
  ['literature-aircraft', 'embedded'],
  ['literature', 'retrieval'],
]);

function visibleAnswer(answer, details, streaming = false) {
  const finals = (details?.displayEvents || []).filter(e => e.type === 'display.final_answer' && (streaming || ['end', 'exit'].includes(e.phase)))
    .map(e => e.content || e.delta).filter(value => typeof value === 'string' && value.trim());
  const text = [...new Set(finals)].join('\n\n') || details?.result?.answer || details?.result?.content || answer;
  return typeof text === 'string' ? scoreView(text).compact.replace(/\[(?:start|end)\]/gi, '').trim() : '';
}

function effectiveQuestion(question, details) {
  const parts = [question];
  if (details?.autoRetry?.message) parts.push(details.autoRetry.message);
  for (const review of details?.review || []) {
    if (review.delivery !== 'sent' || !review.answers?.length) continue;
    const request = review.request || details.review.find(entry => entry.action === 'requested' && entry.requestId === review.requestId);
    const questions = request?.questions || request?.data?.questions || [];
    for (const item of review.answers) {
      const label = questions.find(q => q.id != null && String(q.id) === String(item.id))?.question || request?.message || '';
      if (typeof item.answer === 'string' && item.answer.trim()) parts.push([label, item.answer].filter(Boolean).join('\n'));
    }
  }
  return parts.join('\n\n本轮已发送的补充条件：\n');
}

function materialExecutionFailed(serviceKey, details) {
  if (serviceKey !== 'new-material-rsi') return false;
  const result = details?.protocolFrames?.findLast(frame => frame.type === 'execution_result') || details?.snapshot?.data;
  return result?.execution_success === false || result?.status === 'failed';
}

function isResearchResult(run) {
  return run.run?.adapterKey !== 'custom-json' && FOLLOWUP_FORMATS.has(run.serviceKey) && run.origin === 'manual' && !run.batchId &&
    (run.serviceKey !== 'new-material' || Boolean(fixedMaterial(run.run?.details))) &&
    !run.run?.outputClearedAt && (
      (run.run?.status === 'done' && (run.status === 'done' || (PRODUCT_TEAMS[run.serviceKey] && run.status === 'scoring'))) ||
      (PRODUCT_TEAMS[run.serviceKey] && run.status === 'cancelled' && run.run?.details?.generationStopped === true)
    );
}

// 旧服务的历史追问仍可读取。只有 Mission 的人工单题允许发送新的上下文。
function canSendResearchFollowup(run) {
  const firstRetry = run.firstRetry || run.run?.firstRetry;
  return firstRetry?.status !== 'running' && isResearchResult(run) && (PRODUCT_TEAMS[run.serviceKey] ? Boolean(run.run?.details?.productSession?.conversationId) : ['mission-material', 'advanced_research'].includes(run.serviceKey));
}

// 只保留文件列表以及下载时校验任务归属所需的协议字段。
async function turnArtifactDetails(run, turn, result, answer) {
  const snapshot = await withAnswerArtifacts({
    serviceKey: run.serviceKey, nativeRunId: turn.taskId, answer,
    run: { status: result.status, serviceAddress: run.run.serviceAddress, details: result.details },
  });
  const details = snapshot.run.details;
  if (!Array.isArray(details?.artifacts) || !details.artifacts.length) return;
  const saved = { artifacts: details.artifacts.slice(0, 1000).filter(file => typeof file?.url === 'string')
    .map(({ name, url, size, source, bucket, storage_key, taskid, job_id }) => ({ name, url, size, source, bucket, storage_key, taskid, job_id })) };
  if (details.productSession) saved.productSession = details.productSession;
  if (details.autoRetry?.taskId) saved.autoRetry = { taskId: details.autoRetry.taskId };
  if (run.serviceKey === 'physics-moe') {
    const complete = details.protocolFrames?.findLast(frame => frame?.type === 'turn_complete');
    if (complete?.data) saved.protocolFrames = [{ type: complete.type, data: {
      run_id: complete.data.run_id, conversation_id: complete.data.conversation_id,
    } }];
    saved.displayEvents = (details.displayEvents || []).filter(frame => frame?.type === 'display.artifact' && Array.isArray(frame.file_metadata))
      .map(frame => ({ type: frame.type, run_id: frame.run_id, file_metadata: frame.file_metadata.filter(Boolean)
        .map(({ storage_key, taskid, download_url, preview_url }) => ({ storage_key, taskid, download_url, preview_url })) }));
  }
  return saved;
}

// 数据库保存所有轮次；内存仅保留本进程的流式预览与取消句柄。
function createResearchTurns({ repository, getEvaluator, inputFiles, maxActive = 2, heartbeatMs = 1000 }) {
  if (!repository) throw Error('追问必须配置数据库存储');
  const active = new Map();
  async function prepareDeployment() {
    if (active.size) throw fail(409, '还有追问正在生成，请等待结束后再发布');
    await repository.prepareDeployment();
  }
  function makeLive() {
    const live = { raw: '', details: null, cancel: null, stopped: false };
    live.done = new Promise(resolve => { live.resolve = resolve; });
    live.interrupted = new Promise((_, reject) => { live.reject = reject; });
    live.interrupted.catch(() => {});
    return live;
  }
  function findTurn(rows, turnId) {
    const index = rows.findIndex(row => row.id === turnId);
    if (index < 0) throw fail(404, '没有这条追问记录');
    return { index, turn: rows[index] };
  }
  function view(turns, live) {
    return turns.map(turn => {
      const { id, question, answer, status, error, retryError, progress, files, productOutput, productMessageIds, productCheckpoint, artifactDetails, materialConditions, materialConditionsSent, retryPrevious, startedAt, finishedAt } = turn;
      // 原位重试期间数据库里保存的是新任务的草稿，但审阅和下载仍应看到上一版已提交结果。
      // 新任务的 checkpoint/progress 仍保留，便于前端显示当前重试状态。
      const retrying = status === 'running' && Boolean(retryPrevious);
      const displayed = retrying ? retryPrevious : turn;
      return {
      id, question, answer: displayed.answer, status, ...(retrying ? { retrying: true } : {}),
      ...(startedAt ? { startedAt } : {}), ...(finishedAt ? { finishedAt } : {}),
      ...(displayed.productOutput ? { productOutput: displayed.productOutput } : {}),
      ...(displayed.productMessageIds?.length ? { productMessageIds: displayed.productMessageIds } : {}),
      ...(status === 'running' && productCheckpoint ? { productCheckpoint } : {}), ...(progress && status === 'running' ? { progress } : {}),
      ...(retryError ? { retryError } : {}),
      error: typeof error === 'string' ? LEGACY_MESSAGES.get(error) || error : error,
      ...(live && live.turnId === id && status === 'running' ? runningView(live, retryPrevious) : {}),
      ...(displayed.files?.length ? { files: displayed.files } : {}),
      ...(displayed.artifactDetails?.artifacts?.length ? {
        artifacts: displayed.artifactDetails.artifacts.map(({ name, url, size, source }) => ({ name, url, size, source })),
      } : {}),
      // 已完成的旧轮次也通过了生成快照校验，可以展示当时发送的条件。
      ...(materialConditions && (materialConditionsSent || status === 'done') ? { sentMaterialConditions: {
        target_formula: materialConditions.target_formula, max_candidates: materialConditions.max_candidates,
      } } : {}),
      };
    });
  }
  function productOutput(details) {
    return { displayEvents: details.displayEvents || [], productMessages: details.productMessages || [],
      ...(details.productMessageIds?.length ? { productMessageIds: details.productMessageIds } : {}) };
  }
  function runningView({ raw, details }, retryPrevious) {
    const events = details?.displayEvents || [];
    const team = events.findLast(event => event.type === 'display.team_output' && (event.content || event.delta));
    const step = events.findLast(event => event.type === 'display.process.step' && event.title);
    const progress = step?.title || details?.progress?.at(-1)?.text;
    if (retryPrevious) return {
      retrying: true,
      ...(retryPrevious.productOutput ? { productOutput: retryPrevious.productOutput } : {}),
      ...(retryPrevious.productMessageIds?.length ? { productMessageIds: retryPrevious.productMessageIds } : {}),
      ...(retryPrevious.artifactDetails?.artifacts?.length ? { artifacts: retryPrevious.artifactDetails.artifacts.map(({ name, url, size, source }) => ({ name, url, size, source })) } : {}),
      ...(details?.pendingReview ? { productCheckpoint: details.pendingReview } : {}),
      answer: retryPrevious.answer,
      ...(typeof progress === 'string' && progress.trim() ? { progress: progress.trim().slice(0, 240) } : {}),
    };
    return {
      ...(details?.productSession && Array.isArray(details.artifacts)
        ? { artifactDetails: { artifacts: details.artifacts, productSession: details.productSession } } : {}),
      ...(details?.productSession ? { productOutput: productOutput(details), productSession: details.productSession, productCheckpoint: details.pendingReview || null } : {}),
      answer: details?.productSession ? raw : visibleAnswer(raw || team?.content || team?.delta, details, true),
      ...(typeof progress === 'string' && progress.trim() ? { progress: progress.trim().slice(0, 240) } : {}),
    };
  }
  function checkService(run, evaluator) {
    if (evaluator?.serviceAdapterKey === 'custom-json') throw fail(409, '服务已改为自定义接入，不能继续使用原服务的追问规则');
    if (!run.run.serviceAddress || run.run.serviceAddressSource === 'configuration' ||
        evaluator?.serviceAddress !== run.run.serviceAddress ||
        (run.serviceKey === 'advanced_research' && evaluator.serviceAddress !== ADVANCED_RESEARCH_GATEWAY)) throw fail(409, '原服务入口不可用或已变更，无法继续追问');
  }
  // 只把首轮和当前位置之前的成功轮次交给下游，失败或已删除的轮次不进入上下文。
  function buildHistory(run, rows, end, question = '') {
    const details = run.run.details;
    if (materialExecutionFailed(run.serviceKey, details)) throw fail(409, '首轮材料生成失败，无法继续追问');
    if (run.answerTruncated || details?.truncated) throw fail(409, '首轮记录已截断，无法完整还原上下文');
    const product = Boolean(PRODUCT_TEAMS[run.serviceKey]);
    function answerForHistory(answer, output) {
      if (!product) return visibleAnswer(answer, output);
      const sections = (output?.displayEvents || []).filter(event =>
        ['display.final_answer', 'display.team_output'].includes(event.type) && ['exit', 'end'].includes(event.phase));
      return [...new Set([answer, ...sections.map(event => event.content || event.delta)].filter(Boolean))].join('\n\n');
    }
    const firstAnswer = answerForHistory(run.answer, details);
    if (!firstAnswer && !product) throw fail(409, '首轮没有可用的回答正文');
    const history = [{ role: 'user', content: effectiveQuestion(run.question, details), ...(product && run.run.inputFiles?.length ? { files: run.run.inputFiles } : {}) }, { role: 'assistant', content: firstAnswer }];
    for (const row of rows.slice(0, end)) {
      if (row.status === 'done' || (product && row.status === 'stopped')) {
        history.push({ role: 'user', content: row.effectiveQuestion || row.question, ...(product && row.files?.length ? { files: row.files } : {}) },
          { role: 'assistant', content: product ? answerForHistory(row.answer, row.productOutput) : row.answer });
      }
    }
    if (history.reduce((total, item) => total + item.content.length, question.length) > MAX_HISTORY_CHARS) throw fail(409, '对话内容超过追问长度上限');
    return history;
  }
  function interrupt(live, message, stopped = false) {
    live.stopped ||= stopped;
    live.reject(Error(message));
    try { live.cancel?.(); } catch {}
  }
  function launch(evaluator, run, claim, history, userId) {
    const turn = claim.turns.find(item => item.id === claim.turnId);
    const live = Object.assign(makeLive(), { turnId: turn.id, token: claim.token });
    active.set(run.runId, live);
    live.persist = () => {
      if (live.finishing) return Promise.resolve();
      if (live.persisting) return live.persisting;
      live.persisting = repository.update(run.runId, live.token, { ...turn, ...runningView(live), status: 'running' }).then(result => {
        if (!result.accepted) interrupt(live, '追问执行记录已失效，本轮停止保存，请核对服务状态');
        else if (result.stopRequested) interrupt(live, STOPPED, true);
      }).catch(() => {
        interrupt(live, '追问数据库写入失败，本轮已中断，请核对服务状态');
      }).finally(() => { live.persisting = null; });
      return live.persisting;
    };
    live.timer = setInterval(() => { void live.persist(); }, heartbeatMs);
    live.timer.unref?.();
    void execute(evaluator, run, turn, history, userId, live).catch(() => console.error('单题追问结果保存失败'));
  }
  async function execute(evaluator, run, turn, history, userId, live) {
    try {
      const format = FOLLOWUP_FORMATS.get(run.serviceKey);
      if (format === 'retrieval') {
        turn.answer = await Promise.race([evaluator.answerFollowup(turn.question, history), live.interrupted]);
        if (live.stopped) throw Error(STOPPED);
      } else {
        const body = { question: turn.question };
        if (format === 'product') {
          body.productSession = turn.productSession || run.run.details.productSession;
          if (turn.productRetryMessageId) body.productRetryMessageId = turn.productRetryMessageId;
          if (turn.productRetry) body.productRetry = true;
        }
        Object.assign(body, runFileInputs(inputFiles, userId, evaluator, turn.files, history));
        if (format === 'gateway') body.history = history;
        if (format === 'embedded') body.question = JSON.stringify({ current_query: turn.question, history });
        const started = await evaluator.startQuestionRun(body, {
          onText: delta => { live.raw += delta; },
          onState: details => { live.details = details; },
          onTextReset: () => { live.raw = ''; live.details = null; },
          ...(['fields', 'material'].includes(format) ? { followupHistory: history } : {}),
          ...(format === 'material' ? {
            materialConditions: turn.materialConditions,
            onMaterialConditionsSent: () => {
              turn.materialConditionsSent = true;
              void live.persist();
            },
          } : {}),
        });
        turn.taskId = started.run.id;
        live.cancel = started.cancel;
        live.stopGeneration = started.stopGeneration;
        live.reply = started.reply;
        if (live.stopped) { try { started.cancel?.(); } catch {} throw Error(STOPPED); }
        const result = await Promise.race([started.completion, live.interrupted]);
        if (live.stopped) throw Error(STOPPED);
        turn.artifactDetails = await turnArtifactDetails(run, turn, result, live.raw);
        if (format === 'product') {
          live.details = result.details;
          turn.productOutput = productOutput(result.details);
          if (Array.isArray(result.details?.productMessageIds) && result.details.productMessageIds.length) {
            turn.productMessageIds = result.details.productMessageIds;
          }
          turn.productSession = result.details.productSession;
          turn.review = result.details?.review;
          if (result.status === 'cancelled' && result.details?.generationStopped) {
            turn.status = 'stopped';
            turn.answer = live.raw;
            turn.finishedAt = new Date().toISOString();
            return;
          }
        }

        if (result.status === 'awaiting_snapshot') throw Error('上游任务尚未确认完成，本轮未计入后续上下文');
        if (result.status !== 'done') throw Error(result.error || '被测服务未完成本轮回答');
        if (materialExecutionFailed(run.serviceKey, result.details)) throw Error('新材料 RSI 报告本轮生成失败，未计入后续上下文');
        if (format === 'material') verifyMaterial(result.details, turn.taskId, turn.materialConditions);
        turn.answer = format === 'product' ? live.raw : visibleAnswer(live.raw, result.details);
        if (!turn.answer && format !== 'product') throw Error('被测服务没有返回可用正文');
        turn.effectiveQuestion = effectiveQuestion(turn.question, result.details);
      }
      if (live.stopped) throw Error(STOPPED);
      turn.status = 'done';
      turn.finishedAt = new Date().toISOString();
    } catch (error) {
      // 手动终止时保留已经生成的部分正文，方便顺着已有内容继续追问。
      if (live.details?.productSession) turn.productOutput = productOutput(live.details);
      if (!turn.answer) {
        const partial = PRODUCT_TEAMS[run.serviceKey] ? live.raw : visibleAnswer(live.raw, live.details, true);
        if (partial) turn.answer = partial;
      }
      turn.status = 'failed';
      turn.error = live.stopped ? STOPPED : error.message || '被测服务请求失败';
      turn.finishedAt = new Date().toISOString();
    } finally {
      live.finishing = true;
      clearInterval(live.timer);
      try {
        await live.persisting;
        const previous = turn.retryPrevious;
        delete turn.retryPrevious;
        const result = previous && turn.status !== 'done'
          ? { ...previous, retryKey: turn.retryKey, retryError: turn.error || '本轮重新生成已停止。' }
          : turn;
        await repository.update(run.runId, live.token, result, true);
      } finally {
        if (active.get(run.runId) === live) active.delete(run.runId);
        live.resolve();
      }
    }
  }
  async function start(run, input, key, userId) {
    if (!isResearchResult(run)) throw fail(409, '本次运行不支持人工追问');
    const material = run.serviceKey === 'new-material';
    const hasFields = input?.materialChange !== undefined;
    if (material && hasFields && input?.question !== undefined) throw fail(400, '请使用文字追问或填写条件，每次选择一种方式');
    if (!material && hasFields) throw fail(400, '该服务追问请使用文本问题');
    const question = material && hasFields ? describeChange(input?.materialChange) : (typeof input?.question === 'string' ? input.question.trim() : '');
    if (typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key) || !question ||
        question.length > 2000 || !Number.isInteger(input.after) || input.after < 0) throw fail(400, '追问内容或轮次无效');
    const evaluator = await getEvaluator(run.serviceKey, userId, run.run?.details?.productSession);
    const ids = attachmentIds(input.attachmentIds);
    const id = run.runId;
    let history;
    const claim = await repository.claim(id, rows => {
      const existing = rows.find(row => row.id === key);
      if (existing) {
        if (existing.question !== question || existing.after !== input.after ||
            JSON.stringify(existing.files?.map(file => file.id) || []) !== JSON.stringify(ids)) throw fail(409, '同一请求标识已用于其他追问');
        return { reused: true };
      }
      if (rows.length !== input.after) throw fail(409, '追问记录已更新，请刷新后再发');
      checkService(run, evaluator);
      const turn = { id: key, after: input.after, question, status: 'running', answer: '', startedAt: new Date().toISOString() };
      if (PRODUCT_TEAMS[run.serviceKey]) {
        if (!canSendResearchFollowup(run)) throw fail(409, '原运行缺少产品会话');
      } else history = buildHistory(run, rows, rows.length, question);
      if (ids.length) turn.files = resolveInputFiles(inputFiles, userId, evaluator, ids);
      if (material) {
        const previous = rows.findLast(row => row.status === 'done')?.materialConditions || fixedMaterial(run.run.details);
        turn.materialConditions = applyChange(previous, hasFields ? input.materialChange : parseMaterialQuestion(question));
      }
      rows.push(turn);
      return { turnId: key };
    }, maxActive);
    if (claim.started) launch(evaluator, run, claim, history, userId);
    return view(claim.turns, claim.started ? active.get(id) : null);
  }
  async function activeTask(run, userId) {
    if (!PRODUCT_TEAMS[run.serviceKey] || !isResearchResult(run)) return null;
    const session = run.run?.details?.productSession;
    if (!session?.conversationId) return null;
    try {
      const evaluator = await getEvaluator(run.serviceKey, userId, session);
      if (typeof evaluator?.activeTask !== 'function') return null;
      return await evaluator.activeTask(session, session.userId, AbortSignal.timeout(15000));
    } catch { return null; }
  }

  async function stopActive(run, userId) {
    if (!PRODUCT_TEAMS[run.serviceKey] || !isResearchResult(run)) throw fail(409, '本次运行不支持停止产品任务');
    const session = run.run?.details?.productSession;
    if (!session?.conversationId) throw fail(409, '原产品会话缺少会话标识，无法停止任务');
    const evaluator = await getEvaluator(run.serviceKey, userId, session);
    if (typeof evaluator?.activeTask !== 'function' || typeof evaluator?.abortTask !== 'function') throw fail(409, '当前产品服务不支持停止任务');
    const signal = AbortSignal.timeout(15000);
    const taskId = await evaluator.activeTask(session, session.userId, signal);
    if (!taskId) return { stopped: false, turns: await get(run.runId) };
    await evaluator.abortTask(taskId, session.userId, signal);
    return { stopped: true, taskId, turns: await get(run.runId) };
  }

  async function stop(run, turnId) {
    if (!isResearchResult(run)) throw fail(409, '本次运行不支持人工追问');
    const live = active.get(run.runId);
    if (PRODUCT_TEAMS[run.serviceKey]) {
      if (live?.turnId === turnId && live.stopGeneration) await live.stopGeneration();
      else if ((await repository.read(run.runId)).find(turn => turn.id === turnId)?.status === 'running') throw fail(409, '对话正在连接或由其他实例处理，请稍后重试');
      return get(run.runId);
    }
    await repository.requestStop(run.runId, turnId);
    if (live?.turnId === turnId) {
      interrupt(live, STOPPED, true);
      let timer;
      try { await Promise.race([live.done, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]); }
      finally { clearTimeout(timer); }
    }
    return view(await repository.read(run.runId));
  }
  async function retry(run, turnId, userId, key) {
    const product = Boolean(PRODUCT_TEAMS[run.serviceKey]);
    if (product && !canSendResearchFollowup(run)) throw fail(409, '原运行缺少产品会话');
    if (product && (typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key))) throw fail(400, '重试请求标识无效');
    if (!isResearchResult(run)) throw fail(409, '本次运行不支持人工追问');
    const evaluator = await getEvaluator(run.serviceKey, userId, run.run?.details?.productSession);
    let history;
    const claim = await repository.claim(run.runId, rows => {
      const { index, turn } = findTurn(rows, turnId);
      if (product && turn.retryKey === key) return { reused: true };
      if (turn.status === 'running') throw fail(409, '本轮仍在生成中');
      if (!product && turn.status !== 'failed') throw fail(409, '只有失败或已中断的追问可以重试');
      checkService(run, evaluator);
      const productMessageIds = product ? (turn.productMessageIds || turn.productOutput?.productMessageIds || []) : [];
      const retryMessageId = product
        ? (turn.productSession?.messageId || productMessageIds.findLast(item => item?.userMessageId)?.userMessageId)
        : null;
      const retryTaskId = product ? (turn.taskId || turn.productSession?.taskId) : null;
      if (product && !retryTaskId) throw fail(409, '本轮缺少 ALPHA 任务标识，无法安全原位重试，请重新发起评测');
      // 产品端原位替换要求独立的安全接口和用户消息锚点。没有锚点时拒绝派发，
      // 避免误用旧 /chat/messages 的截断语义。
      history = product ? undefined : buildHistory(run, rows, index, turn.question);
      if (product) {
        // 旧记录可能只把目标 taskId 存在轮次顶层，补回同一个 productSession，
        // 让 evaluator 只从这一处读取 previous_task_id，避免错用首轮任务。
        const rootSession = run.run.details.productSession || {};
        const { taskId: ignoredRootTaskId, messageId: ignoredRootMessageId, ...rootSessionIdentity } = rootSession;
        const productSession = { ...(turn.productSession || rootSessionIdentity), ...(turn.taskId ? { taskId: turn.taskId } : {}) };
        rows[index] = { id: turn.id, after: turn.after, question: turn.question, files: turn.files,
          status: 'running', answer: '', startedAt: new Date().toISOString(), retryPrevious: turn, retryKey: key,
          productRetry: true, ...(retryMessageId ? { productRetryMessageId: String(retryMessageId) } : {}),
          productMessageIds, productSession,
        };
        return { turnId };
      }
      delete turn.artifactDetails; delete turn.effectiveQuestion; delete turn.error; delete turn.progress; delete turn.materialConditionsSent;
      turn.answer = ''; turn.status = 'running'; turn.startedAt = new Date().toISOString(); delete turn.finishedAt;
      return { turnId };
    }, maxActive);
    if (claim.started) launch(evaluator, run, claim, history, userId);
    return view(claim.turns, active.get(run.runId));
  }
  async function reply(run, turnId, input) {
    const live = active.get(run.runId);
    if (!PRODUCT_TEAMS[run.serviceKey] || live?.turnId !== turnId || !live.reply) throw fail(409, '当前轮次没有待处理的产品确认');
    await live.reply(input);
  }
  async function remove(run, turnId) {
    if (PRODUCT_TEAMS[run.serviceKey]) throw fail(409, '产品会话保留原始轮次，无法单独删除');
    if (!isResearchResult(run)) throw fail(409, '本次运行不支持人工追问');
    return view(await repository.remove(run.runId, turnId));
  }
  async function artifactSnapshot(run, round) {
    const turn = (await repository.read(run.runId))[round - 2];
    const source = turn?.status === 'running' && turn.retryPrevious ? turn.retryPrevious : turn;
    if (!source?.artifactDetails) throw new TeamServiceError(404, 'ARTIFACT_NOT_FOUND', '本轮文件不存在');
    return { serviceKey: run.serviceKey, nativeRunId: source.taskId,
      run: { serviceAddress: run.run.serviceAddress, serviceAddressSource: run.run.serviceAddressSource, details: source.artifactDetails } };
  }
  async function get(id, { forScoring = false } = {}) {
    // 先保存本进程预览；读取始终以数据库为准，不用过期执行的内存覆盖其他实例的新结果。
    await active.get(id)?.persist();
    const rows = await repository.read(id);
    // 仅内部评分使用任务/文件身份；普通 HTTP 展示仍走脱敏投影。
    return forScoring ? structuredClone(rows) : view(rows);
  }
  return { get, start, stop, stopActive, activeTask, retry, remove, reply, artifactSnapshot,
    available: repository.storageReady, prepareDeployment, resumeAfterDeployment: repository.resumeAfterDeployment };
}
module.exports = { createResearchTurns, isResearchResult, canSendResearchFollowup };
