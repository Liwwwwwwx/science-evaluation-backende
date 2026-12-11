const crypto = require('crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { TeamServiceError } = require('../errors');
const { createUnifiedEvaluationAdapters } = require('./unified-evaluation-adapters');
const { createRunEvents } = require('./unified-evaluation-events');
const { withAnswerArtifacts } = require('./answer-artifacts');
const { createConcurrency } = require('./concurrency');
const { validateConcurrency } = require('./batch-scheme');
const { hasOutput } = require('../scoring/service');
const { withRunFileReview } = require('../scoring/file-review');
const { buildConversationTranscript } = require('./conversation-score');
const { isScenarioRun } = require('../scoring/scenario');
const { buildAiReviewPrompt, normalizeAiDraft } = require('./ai-review');
const { ACTIVE_SERVICE_KEYS } = require('./service-settings');
const { SELF_ITERATION_KEY, scoringAllowedForSelfIteration: scoringAllowed } = require('./self-iteration-evaluator');
const { attachmentIds, accountFromScope, resolveInputFiles, runFileInputs } = require('../input-files/store');

const SERVICE_KEYS = ['mission-material', 'advanced_research', 'alpha-rsi', 'alpha-combined-rsi', 'alloy', 'literature', 'literature-aircraft', 'synthesis', 'new-material', 'new-material-rsi'];
const MAX_ACTIVE = 25;
const MAX_PER_SERVICE = 5;
const MAX_QUEUED = 300;
const { MOE_SERVICE, MOE_QUESTION_MAX } = require('../moe/policy');
const MAX_FINISHED = 100;
const MAX_ANSWER_CHARS = 3 * 1024 * 1024;
const SCORE_WAIT_MS = 300000;
const SCORE_POLL_MS = 1000;
const MISSION_BATCH_PAUSE_REASON = '同批次 Mission 连接中断或执行超时，上游状态未确认，本题未派发';

function shouldPauseMissionBatch(job, result) {
  if (job.origin !== 'automation' || job.serviceKey !== 'mission-material' || !job.batchId || result.status !== 'error') return false;
  const transport = result.details?.transport;
  return Boolean(job.executionTimedOut || transport?.socketError || (Number.isInteger(transport?.closeCode) && ![1000, 1001].includes(transport.closeCode))
    || ['Mission WebSocket 连接错误', 'Mission WebSocket 连接失败', 'Mission 执行超时'].includes(result.error));
}

function adapterKeyOf(serviceKey, evaluator, run = null) {
  return run?.adapterKey || evaluator?.serviceAdapterKey || evaluator?.adapterKey || serviceKey;
}

// 执行和评分分开呈现；旧 status 保留兼容，并不把评分失败视为执行失败。
function statusFields(value) {
  const nativeStatus = value.run && value.run.status;
  const executionStatus = value.status === 'queued' ? 'queued' : value.status === 'paused' ? 'paused' : value.status === 'cancelled' ? 'cancelled'
    : nativeStatus === 'error' || (!nativeStatus && value.status === 'error') ? 'failed'
    : nativeStatus === 'done' ? 'succeeded' : 'running';
  const items = Object.values(value.scores || {}).filter((item) => item && typeof item.status === 'string');
  let scoringStatus = 'pending';
  if (value.status === 'paused') scoringStatus = 'absent';
  else if (value.scoreError) scoringStatus = 'unknown';
  else if (items.some((item) => item.status === 'pending')) scoringStatus = 'pending';
  else if (items.some((item) => item.status === 'failed') && items.some((item) => item.status === 'ready')) scoringStatus = 'partial';
  else if (items.some((item) => item.status === 'failed')) scoringStatus = 'failed';
  else if (items.some((item) => item.status === 'ready')) scoringStatus = 'ready';
  else if (items.length && items.every((item) => item.status === 'unavailable')) scoringStatus = 'unavailable';
  else if (items.length && items.every((item) => ['absent', 'skipped', 'unavailable'].includes(item.status))) scoringStatus = 'absent';
  else if (items.length) scoringStatus = 'unknown';
  const firstRetry = value.firstRetry || value.run?.firstRetry;
  return { ...value, ...(firstRetry ? { firstRetry } : {}), executionStatus, scoringStatus };
}

function recoverScoringSnapshot(value) {
  if (isScenarioRun(value) && value.run?.conversation?.scoring) {
    const conversation = value.run.conversation;
    const recovered = recoverScoringSnapshot({ ...value, questionSourceType: null, run: { ...value.run, scenario: undefined, conversation: undefined, scoring: conversation.scoring }, scores: conversation.scores });
    return { ...value, status: recovered.status, scores: recovered.scores, run: { ...value.run, conversation: { ...conversation, scores: recovered.scores, scoring: recovered.run.scoring } } };
  }
  const attempt = value.run?.scoring;
  if (!attempt || attempt.finishedAt || !(Date.parse(attempt.expiresAt) <= Date.now())) return value;
  const scores = Object.fromEntries(Object.entries(value.scores || {}).map(([key, item]) => [key, item?.status === 'pending' ? { ...item, status: 'failed', quality: null, error: '本轮评分已超时或中断，可仅重新评分' } : item]));
  const status = value.status === 'cancelled' || value.run.status === 'cancelled' ? 'cancelled' : value.run.status === 'error' || (value.status === 'error' && value.run.status !== 'done') ? 'error' : 'done';
  return { ...value, scores, status, run: { ...value.run, scoring: { ...attempt, expired: true } } };
}

function createUnifiedEvaluationService({ evaluators, getEvaluators = () => evaluators || {}, getServiceKeys = () => ACTIVE_SERVICE_KEYS, repository = null, resolveQuestion = null, createRunId = crypto.randomUUID, scoring = null, reviewClient = null, inputFiles, scoreWaitMs = SCORE_WAIT_MS, scorePollMs = SCORE_POLL_MS, maxActive = MAX_ACTIVE, maxPerService = MAX_PER_SERVICE, maxQueued = MAX_QUEUED, serviceLimits = {}, executionTimeoutMs = 60 * 60 * 1000, rsiConfirmationIntervalMs = 60000 } = {}) {
  const runs = new Map();
  // 数据库 claim 是跨进程的最终幂等保障；这个小缓存覆盖同一进程内
  // 两个并发请求都还没来得及完成 claim 的窗口（测试存储也可能没有 claim）。
  const firstRetryRequests = new Map();
  const executionTimeouts = typeof executionTimeoutMs === 'number'
    ? { default: executionTimeoutMs }
    : executionTimeoutMs && typeof executionTimeoutMs === 'object' ? executionTimeoutMs : {};
  const timeoutFor = (serviceKey) => {
    const fallback = Number(executionTimeouts.default) || 60 * 60 * 1000;
    const value = Number(executionTimeouts[serviceKey]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const pausedMissionBatches = new Set();
  const concurrency = createConcurrency({ maxActive, maxPerKey: maxPerService, maxQueued, limitsByKey: serviceLimits });
  const scoreConcurrency = createConcurrency({ maxActive: 4, maxPerKey: 4, maxQueued });
  // 批次级并发叠加在全局队列之上：配置只收紧本批次，全局上限仍兜底。
  const batchLimiters = new Map();
  const aiReviewInFlight = new Map();
  function batchLimiterFor(batchId, limits) {
    const existing = batchLimiters.get(batchId);
    if (existing) return existing;
    const normalized = validateConcurrency(limits);
    const values = Object.values(normalized);
    const limiter = createConcurrency({ maxActive: values.reduce((sum, value) => sum + value, 0), maxPerKey: Math.max(...values), maxQueued: 320, limitsByKey: normalized });
    batchLimiters.set(batchId, limiter);
    return limiter;
  }
  async function concurrencyCaps() {
    const current = await getEvaluators();
    return Object.fromEntries([...new Set([...SERVICE_KEYS, ...Object.keys(current)])].map(key => [key,
      Math.min(maxPerService, serviceLimits[key] ?? maxPerService, current[key]?.maxConcurrency ?? maxPerService)]));
  }
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function send(job, event, data) { job.events.send(event, data); }
  function releaseJob(job) {
    if (job.released || typeof job.release !== 'function') return;
    job.released = true;
    const release = job.release;
    job.release = null;
    release();
  }
  async function finishPausedJob(job, release, claimed = false) {
    if (release) { job.release = release; releaseJob(job); }
    job.status = 'paused'; job.error = MISSION_BATCH_PAUSE_REASON; job.finishedAt = new Date().toISOString();
    if (!repository?.pauseQueuedMissionRun) throw new Error('Mission 队列暂停存储不可用');
    let reported = false;
    for (;;) {
      try {
        const updated = await repository.pauseQueuedMissionRun(job.runId, MISSION_BATCH_PAUSE_REASON, { claimed });
        if (!updated && (await repository.get(job.runId))?.status !== 'paused') {
          if (runs.get(job.runId) === job) runs.delete(job.runId);
          job.settled = true;
          send(job, 'error', { runId: job.runId, code: 'UNIFIED_EVAL_CLAIM_CHANGED', message: '运行状态已变化，请重新读取原运行。' });
          return { runId: job.runId, serviceKey: job.serviceKey, reused: true };
        }
        break;
      }
      catch {
        if (!reported) { console.error('Mission 排队任务暂停保存失败，将继续重试'); reported = true; }
        await wait(5000);
      }
    }
    job.settled = true;
    send(job, 'done', { runId: job.runId, status: 'paused', executionStatus: 'paused', scoringStatus: 'absent' });
    return { runId: job.runId, serviceKey: job.serviceKey, reused: true };
  }
  function prune() {
    const finished = [...runs.values()].filter((job) => job.settled);
    while (finished.length > MAX_FINISHED) runs.delete(finished.shift().runId);
    for (const [batchId, limiter] of batchLimiters) {
      const stats = limiter.stats();
      if (!stats.active && !stats.queued) batchLimiters.delete(batchId);
    }
  }
  function getJob(runId) {
    const job = runs.get(runId);
    if (!job) throw new TeamServiceError(404, 'UNIFIED_EVAL_RUN_NOT_FOUND', '运行不存在或恢复记录已过期');
    return job;
  }
  function snapshot(job) {
    // 原位重试期间继续展示旧答案，直到新答案完整完成。
    const previous = job.retrying ? job.retryPrevious : null;
    const value = previous || { runId: job.runId, nativeRunId: job.nativeRunId, serviceKey: job.serviceKey, origin: job.origin, question: job.question, questionId: job.questionId, datasetVersion: job.datasetVersion, questionSourceType: job.questionSourceType, batchId: job.batchId, comparisonGroupId: job.comparisonGroupId || null, status: job.status, answer: job.answer, answerTruncated: job.answerTruncated, run: job.run, scores: job.scores, scoreError: job.scoreError, persistenceError: job.persistenceError === true, error: job.error, startedAt: job.startedAt, finishedAt: job.finishedAt };
    // ALPHA 的确认/补充问题可能在重试期间到达；旧答案仍保持可见，但不能丢掉
    // 当前轮的 pendingReview，否则刷新页面后无法继续 reply/stop。
    const pendingReview = job.retrying ? job.run?.details?.pendingReview : null;
    const retry = job.retrying ? { ...job.firstRetry, ...(pendingReview ? { pendingReview } : {}) } : value.run?.firstRetry;
    return statusFields({ ...value, ...(retry ? { firstRetry: retry } : {}) });
  }
  async function save(job) {
    if (!repository) return;
    if (job.retrying) return;
    // 同一运行按顺序写入，避免较早的异步写入覆盖最终状态。
    const value = snapshot(job);
    const persist = job.retryRequestIdentity && repository.saveFirstRetry && job.firstRetry?.requestKey
      ? () => repository.saveFirstRetry(value, job.firstRetry.requestKey, job.firstRetry.startedAt)
      : () => repository.save(value);
    job.writeChain = job.writeChain.catch(() => {}).then(persist);
    return job.writeChain;
  }
  function scheduleSave(job) {
    if (!repository || job.saveTimer) return;
    job.saveTimer = setTimeout(() => {
      job.saveTimer = null;
      void save(job).catch(() => { job.persistenceError = true; });
    }, 1000);
  }
  function restoreFirstRetry(job, error = '本轮重新生成失败，已保留原回答。') {
    const previous = job.retryPrevious;
    if (!previous) return;
    job.firstRetry = { status: 'failed', requestKey: job.firstRetry?.requestKey,
      ...(job.firstRetry?.startedAt ? { startedAt: job.firstRetry.startedAt } : {}), error };
    job.nativeRunId = previous.nativeRunId;
    job.answer = previous.answer;
    job.answerTruncated = previous.answerTruncated;
    job.run = { ...previous.run, firstRetry: job.firstRetry };
    job.scores = previous.scores;
    job.scoreError = previous.scoreError;
    job.status = previous.status;
    job.error = previous.error;
    job.finishedAt = previous.finishedAt;
    job.retryAnswer = '';
    job.retryAnswerTruncated = false;
    job.retrying = false;
    syncFirstRetryRequest(job);
  }
  function commitFirstRetry(job) {
    if (!job.retrying) return false;
    job.firstRetry = { status: 'done', requestKey: job.firstRetry?.requestKey,
      ...(job.firstRetry?.startedAt ? { startedAt: job.firstRetry.startedAt } : {}) };
    // 成功替换正文后，旧的评分、复核和多轮评分都不再适用于新答案；评分分支会随后写入新 pending。
    job.run = { ...job.run, firstRetry: job.firstRetry, scoring: null, review: null, conversation: null };
    job.scores = job.scoreMode === 'none' ? { quality: { status: 'absent', quality: null, error: null } } : null;
    job.scoreError = null;
    job.retrying = false;
    syncFirstRetryRequest(job);
    return true;
  }
  function syncFirstRetryRequest(job) {
    const identity = job.retryRequestIdentity;
    if (!identity) return;
    const entry = firstRetryRequests.get(identity);
    if (!entry) return;
    entry.firstRetry = job.firstRetry;
    if (job.firstRetry?.status !== 'running') entry.expiresAt = Date.now() + 10 * 60 * 1000;
  }
  async function readScores(job) {
    if (job.scoreMode === 'none') return { quality: { status: 'absent', quality: null, error: null } };
    return job.adapter.readScores(job.nativeRunId);
  }
  function hasPending(scores) {
    return Object.values(scores || {}).some((item) => item && item.status === 'pending');
  }
  async function updateScores(job) {
    try { job.scores = await readScores(job); job.scoreError = null; }
    catch { job.scoreError = '无法读取评分状态，可稍后查询'; }
    return job.scores;
  }
  // 此阶段只读原任务快照，不占派发槽位。任何一个进程只有取得数据库终态更新权才能进入评分。
  async function awaitRsiConfirmation(job, result, evaluator, resumed = false) {
    const marker = result.details.rsiConfirmation;
    const controller = new AbortController();
    const waitForPoll = () => delay(rsiConfirmationIntervalMs, undefined, { signal: controller.signal }).catch(() => {});
    job.cancel = () => controller.abort();
    job.reply = null;
    if (!resumed) {
      job.run = { ...job.run, status: 'awaiting_snapshot', taskId: result.taskid, elapsedMs: result.elapsedMs, details: result.details };
      if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
      send(job, 'state', { runId: job.runId, run: job.run });
      releaseJob(job);
      while (!job.cancelRequested) {
        try { await save(job); job.persistenceError = false; break; }
        catch { job.persistenceError = true; await waitForPoll(); }
      }
    }
    while (!job.cancelRequested) {
      try {
        const details = await evaluator.readRsiConfirmation(marker.taskId, result.details, job.answer);
        if (job.cancelRequested) break;
        if (details) {
          const elapsedMs = result.elapsedMs + Math.max(0, Date.now() - Date.parse(marker.since));
          const confirmed = { ...result, details, elapsedMs, status: 'done', error: null };
          if (!repository?.confirmRsiSnapshot) return confirmed;
          const finalRun = { ...job.run, details, elapsedMs, status: 'done', error: null };
          if (await repository.confirmRsiSnapshot(job.runId, marker.taskId, finalRun, !!scoring)) return confirmed;
        }
      } catch { /* 快照或存储暂不可用时保留原任务，下一轮重试。 */ }
      if (repository?.rsiSnapshotStillPending && !job.cancelRequested) {
        try {
          if (!await repository.rsiSnapshotStillPending(job.runId, marker.taskId)) {
            const saved = await repository.get(job.runId);
            if (saved) {
              send(job, 'state', { runId: job.runId, run: saved.run });
              send(job, 'done', statusFields(saved));
            }
            job.cancelRequested = true;
            break;
          }
        } catch { /* 下次再核对归属。 */ }
      }
      await waitForPoll();
    }
    return result;
  }
  async function finish(job, completion, release) {
    let executionFinished = false;
    let executionSlotReleased = false;
    try {
      const result = await completion;
      if (job.cancelRequested) {
        if (job.retrying) {
          restoreFirstRetry(job, '本轮重新生成已停止。');
          await save(job).catch(() => { job.persistenceError = true; });
        }
        releaseJob(job); executionSlotReleased = true; return;
      }
      const retryAnswer = job.retrying ? job.retryAnswer : job.answer;
      if (job.retrying) {
        job.answer = retryAnswer;
        job.answerTruncated = job.retryAnswerTruncated === true;
      }
      const previousRun = job.retrying ? job.retryPrevious.run : job.run;
      job.run = { ...previousRun, ...(job.executionTimedOut ? { executionTimeout: true } : {}), details: result.details || previousRun?.details || null, status: result.status, verdict: result.verdict == null ? null : result.verdict, checks: result.checks || null, markdownSyntax: result.markdownSyntax || null,
        caseId: result.caseId || null, caseTitle: result.caseTitle || null,
        reportKey: result.reportKey || (result.report && result.report.key) || null,
        evidenceKey: result.evidenceKey || (result.evidence && result.evidence.key) || null,
        taskId: result.taskid || (result.structured && result.structured.taskid) || null,
        answerTruncated: job.answerTruncated, elapsedMs: result.elapsedMs == null ? null : result.elapsedMs, error: result.error || null };
      if (result.status === 'cancelled' && result.details?.generationStopped) {
        if (job.retrying) {
          restoreFirstRetry(job, '本轮重新生成已停止。');
          if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
          executionFinished = true;
          await save(job);
          return;
        }
        job.status = 'cancelled';
        job.finishedAt = new Date().toISOString();
        job.scores = { quality: { status: 'absent' } };
        if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
        executionFinished = true;
        await save(job);
        send(job, 'done', { runId: job.runId, status: 'cancelled', executionStatus: 'cancelled', scoringStatus: 'absent' });
        return;
      }
      job.status = result.status === 'error' ? 'error' : 'scoring';
      job.error = result.error || null;
      job.run = (await withAnswerArtifacts(job)).run;
      if (job.retrying && result.status === 'error') {
        restoreFirstRetry(job, result.error || '本轮重新生成失败，已保留原回答。');
        if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
        executionFinished = true;
        releaseJob(job); executionSlotReleased = true;
        await save(job);
        return;
      }
      if (shouldPauseMissionBatch(job, result)) {
        // 先阻止内存队列继续启动，再将触发记录和排队记录一起持久化。
        pausedMissionBatches.add(job.batchId);
        job.run.missionBatchPaused = true;
        job.finishedAt = new Date().toISOString();
        const queued = [...runs.values()].filter(item => item.batchId === job.batchId && item.origin === 'automation'
          && item.serviceKey === 'mission-material' && item.status === 'queued' && !item.settled);
        for (const item of queued) item.pauseRequested = true;
        for (const item of queued) item.reservation?.cancel();
        if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
        if (!repository?.pauseMissionBatch) throw new Error('Mission 批次暂停存储不可用');
        let reported = false;
        for (;;) {
          try {
            await job.writeChain.catch(() => {});
            const saved = await repository.pauseMissionBatch(snapshot(job), MISSION_BATCH_PAUSE_REASON);
            if (saved?.superseded) { releaseJob(job); executionSlotReleased = true; return; }
            break;
          } catch {
            if (!reported) { console.error('Mission 批次暂停保存失败，暂停派发并重试'); reported = true; }
            await wait(5000);
          }
        }
      }
      // 原位重试的成功结果先提交到主记录，再进入评分。否则 save() 会被 retrying
      // 保护跳过，评分快照也会继续读取旧答案，导致 firstRetry 永远停在 running。
      if (job.retrying) {
        commitFirstRetry(job);
        if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
        await save(job);
      }
      releaseJob(job);
      executionSlotReleased = true;
      send(job, 'run', { runId: job.runId, ...job.run });
      if (scoring && scoringAllowed(job)) {
        executionFinished = true;
        job.scores = scoring.pending(job);
        if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
        try { await save(job); }
        catch {
          job.scores = Object.fromEntries(Object.entries(job.scores).map(([key, item]) => [key, { ...item, status: 'skipped', error: '完整输出保存失败，暂未评分' }]));
          job.status = result.status === 'error' ? 'error' : 'done';
          job.scoreError = '完整输出保存失败；请恢复原运行后重新评分';
          throw new Error('output persistence failed');
        }
        await runScoring(job);
        return;
      }
      const deadline = Date.now() + scoreWaitMs;
      let previous = null;
      do {
        const scores = await updateScores(job);
        const serialized = JSON.stringify({ scores, scoreError: job.scoreError });
        if (serialized !== previous) { send(job, 'score', { runId: job.runId, scores, scoreError: job.scoreError, scoringStatus: statusFields(job).scoringStatus }); previous = serialized; }
        if ((!job.scoreError && !hasPending(scores)) || Date.now() >= deadline) break;
        await wait(Math.min(scorePollMs, Math.max(0, deadline - Date.now())));
      } while (true);
      if (job.status !== 'error') job.status = job.scoreError || hasPending(job.scores) ? 'scoring' : 'done';
      job.finishedAt = new Date().toISOString();
      executionFinished = true;
      if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
      if (job.retrying) {
        // 理论上成功路径已在评分前提交；保留这个兜底以兼容未来新增的评分分支。
        commitFirstRetry(job);
      }
      await save(job);
      job.persistenceError = false;
      send(job, 'done', { runId: job.runId, status: job.status, executionStatus: statusFields(job).executionStatus, scoringStatus: statusFields(job).scoringStatus });
    } catch (error) {
      if (job.cancelRequested && !job.retrying) return;
      if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
      if (job.retrying) {
        const message = error?.message || '本轮重新生成失败，已保留原回答。';
        restoreFirstRetry(job, message);
        await save(job).catch(() => { job.persistenceError = true; });
        return;
      }
      if (executionFinished) {
        job.persistenceError = true;
        send(job, 'error', { runId: job.runId, code: 'UNIFIED_EVAL_PERSISTENCE_FAILED', message: '运行已结束，但记录保存失败；请稍后读取原运行，不要重复发起。' });
      } else {
        job.status = 'error'; job.scores = { quality: { status: 'absent' } }; job.error = '测评执行失败'; job.finishedAt = new Date().toISOString();
        await save(job).catch(() => { job.persistenceError = true; });
        send(job, 'error', { runId: job.runId, code: 'UNIFIED_EVAL_FAILED', message: job.error });
      }
    } finally { job.settled = true; job.reply = null; if (!executionSlotReleased) releaseJob(job); prune(); }
  }
  async function previousStart({ scope, key, hash }, serviceKey) {
    if (!repository?.createIdempotent || !repository.findIdempotent) throw new TeamServiceError(503, 'UNIFIED_EVAL_IDEMPOTENCY_UNAVAILABLE', '运行去重存储不可用');
    const existing = await repository.findIdempotent(scope, key);
    if (!existing) return null;
    if (existing.hash !== hash) throw new TeamServiceError(409, 'UNIFIED_EVAL_IDEMPOTENCY_CONFLICT', '幂等键已用于不同请求');
    return { runId: existing.runId, serviceKey, reused: true };
  }
  async function start({ serviceKey, question, origin = 'manual', questionId = null, datasetVersion = null, sourceType = null, batchId = null, comparisonGroupId = null, questionKind = null, attachmentIds: incomingIds } = {}, internal = null) {
    const recovered = internal?.recovered || null;
    const inPlaceRetry = internal?.inPlaceRetry || null;
    const moe = internal?.moe || recovered?.run?.moe;
    const scenario = internal?.caseDef?.scenario || null;
    const scenarioQuestion = typeof internal?.caseDef?.question === 'string' ? internal.caseDef.question : null;
    const scenarioRun = sourceType === 'scenario' || Boolean(scenario);
    // 专项正式运行必须带 moe 快照；普通人工单题允许直接把 Physics MoE 当作聊天服务提问。
    const directMoe = internal?.direct === true && serviceKey === MOE_SERVICE;
    const serviceKeys = await getServiceKeys();
    if (moe ? serviceKey !== MOE_SERVICE : !directMoe && (!Array.isArray(serviceKeys) || !serviceKeys.includes(serviceKey))) throw new TeamServiceError(400, 'UNIFIED_EVAL_SERVICE_INVALID', '不支持该测评服务');
    if (typeof question !== 'string') throw new TeamServiceError(400, 'UNIFIED_EVAL_QUESTION_INVALID', '请输入有效题目');
    // 外部执行案例与自动批次保留原有校验，人工提问独立判断。
    const existingRun = Boolean(internal && typeof internal.execute === 'function');
    const ids = attachmentIds(recovered?.run?.inputFiles?.map(file => file.id) ?? incomingIds);
    const text = (scenarioQuestion || question).trim();
    if (!text) throw new TeamServiceError(400, 'UNIFIED_EVAL_QUESTION_INVALID', '请输入题目内容');
    // 人工提问及其重试、恢复不限制字数；批次和专项仍遵循原有题面规则。
    if (origin !== 'manual' || batchId || moe || existingRun) {
      const min = existingRun || ids.length ? 1 : 8;
      const max = existingRun ? 10000 : moe ? MOE_QUESTION_MAX : serviceKey === 'synthesis' ? 200 : 500;
      if (text.length < min || text.length > max) throw new TeamServiceError(400, 'UNIFIED_EVAL_QUESTION_INVALID', `题目需为 ${min}–${max} 个字符`);
    }
    const idempotency = internal && internal.idempotency;
    if (idempotency) {
      const existing = await previousStart(idempotency, serviceKey);
      if (existing) return existing;
    }
    const owner = accountFromScope(recovered?.ownerScope || idempotency?.scope);
    const evaluator = (await getEvaluators(owner, serviceKey, inPlaceRetry?.productSession || recovered?.run?.details?.productSession))[serviceKey];
    if (!evaluator) throw new TeamServiceError(400, 'UNIFIED_EVAL_SERVICE_INVALID', '该测评服务未启用或未配置');
    if (evaluator.serviceAdapterKey === 'alpha-web' && (origin !== 'manual' || batchId || (internal?.caseDef && !scenarioRun) || existingRun)) {
      throw new TeamServiceError(400, 'PRODUCT_MANUAL_ONLY', '产品对话仅支持人工单题');
    }
    if (ids.length && (origin !== 'manual' || batchId || (internal?.caseDef && !scenarioRun) || existingRun)) {
      throw new TeamServiceError(400, 'INPUT_FILES_RUN_UNSUPPORTED', '仅人工单题可以携带附件');
    }
    const files = resolveInputFiles(inputFiles, owner, evaluator, ids);
    const adapterKey = adapterKeyOf(serviceKey, evaluator, recovered?.run);
    if (internal?.expectedAddress != null && internal.expectedAddress !== evaluator.serviceAddress) {
      if (internal.rerun) throw new TeamServiceError(409, 'RERUN_SERVICE_CHANGED', '原服务地址已变化，请新建测评并核对服务');
      throw new TeamServiceError(409, 'EVALUATION_SERVICE_CHANGED', '服务地址已变化，任务未派发');
    }
    const adapter = createUnifiedEvaluationAdapters({ [serviceKey]: evaluator }, { adapterKeys: { [serviceKey]: adapterKey } })[serviceKey];
    const scoreMode = internal && Object.hasOwn(internal, 'scoreMode') ? internal.scoreMode : evaluator.scoreMode;
    // 支持评分规则模块注入发布版快照；恢复时只使用创建时保存的版本。
    const ruleSnapshot = recovered ? null : internal && Object.hasOwn(internal, 'ruleSnapshot') ? internal.ruleSnapshot : scoring?.snapshotRule ? await scoring.snapshotRule() : null;
    if (!['manual', 'automation', 'legacy'].includes(origin)) throw new TeamServiceError(400, 'UNIFIED_EVAL_ORIGIN_INVALID', '无效的运行来源');
    for (const value of [questionId, datasetVersion, sourceType, batchId, comparisonGroupId]) if (value != null && (typeof value !== 'string' || value.length > 200)) throw new TeamServiceError(400, 'UNIFIED_EVAL_METADATA_INVALID', '运行来源信息无效');
    let reservation;
    try {
      concurrency.setLimit(serviceKey, Math.min(maxPerService, serviceLimits[serviceKey] ?? maxPerService, evaluator.maxConcurrency ?? maxPerService));
      reservation = concurrency.reserve(serviceKey);
    }
    catch (error) {
      if (error.code === 'CONCURRENCY_QUEUE_FULL') throw new TeamServiceError(429, 'UNIFIED_EVAL_BUSY', '测评等待队列已满，请稍后重试');
      throw error;
    }
    let batchReservation = null;
    if (batchId && internal?.concurrencyLimits != null) {
      try { batchReservation = batchLimiterFor(batchId, internal.concurrencyLimits).reserve(serviceKey); }
      catch (error) {
        await cancelReservations();
        if (error.code === 'CONCURRENCY_QUEUE_FULL') throw new TeamServiceError(429, 'UNIFIED_EVAL_BUSY', '测评等待队列已满，请稍后重试');
        throw error;
      }
    }
    async function cancelReservations() {
      if (!reservation.cancel()) (await reservation.ready)();
      if (batchReservation && !batchReservation.cancel()) (await batchReservation.ready)();
    }
    const initialRun = { ...(adapterKey !== serviceKey ? { adapterKey } : {}), ...(evaluator.serviceAddress ? { serviceAddress: evaluator.serviceAddress, serviceAddressSource: 'run' } : {}),
      ...(ruleSnapshot ? { ruleSnapshot } : {}),
      ...(files.length ? { inputFiles: files } : {}),
      ...(moe ? { moe } : {}),
      ...(scenario ? { scenario } : {}),
      ...(internal?.openTest ? { openTest: internal.openTest } : {}),
      ...(questionKind ? { questionKind } : {}),      ...(internal?.rerun ? { previousRunId: internal.rerun.runId } : {}),
      ...(idempotency ? { queuePayload: { version: 1, caseDef: internal.caseDef || null, scoreMode: scoreMode || null, concurrencyLimits: internal.concurrencyLimits || null } } : {}) };
    const retryPrevious = inPlaceRetry?.previous || null;
    const job = { runId: recovered?.runId || createRunId(), nativeRunId: null, serviceKey, adapterKey, origin, question: text, questionId, datasetVersion, questionSourceType: sourceType, batchId, comparisonGroupId, status: 'queued', answer: '', answerTruncated: false, run: recovered ? recovered.run : Object.keys(initialRun).length ? initialRun : null, scores: scoreMode === 'none' ? { quality: { status: 'absent', quality: null } } : null, scoreError: null, error: null, startedAt: recovered?.startedAt || new Date().toISOString(), finishedAt: null, settled: false, events: createRunEvents(), writeChain: Promise.resolve(), saveTimer: null, adapter, scoreMode, ownerScope: recovered?.ownerScope || internal?.idempotency?.scope || inPlaceRetry?.scope, reply: null, reservation, batchReservation,
      retrying: Boolean(inPlaceRetry), retryPrevious, retryRequestIdentity: inPlaceRetry?.requestIdentity || null,
      firstRetry: inPlaceRetry ? { status: 'running', ...(inPlaceRetry.key ? { requestKey: inPlaceRetry.key } : {}), ...(inPlaceRetry.startedAt ? { startedAt: inPlaceRetry.startedAt } : {}) } : null, retryAnswer: '', retryAnswerTruncated: false };
    const onText = (delta) => {
      if (job.cancelRequested || job.executionTimedOut || typeof delta !== 'string') return;
      const target = job.retrying ? 'retryAnswer' : 'answer';
      const remaining = Math.max(0, MAX_ANSWER_CHARS - job[target].length);
      job[target] += delta.slice(0, remaining);
      if (delta.length > remaining) job[job.retrying ? 'retryAnswerTruncated' : 'answerTruncated'] = true;
      scheduleSave(job);
      // 订阅建立前的短暂缓冲也受恢复正文的大小限制。
      const outgoing = job.events.subscribed ? delta : delta.slice(0, remaining);
      if (outgoing) send(job, 'text', { runId: job.runId, delta: outgoing });
    };
    const onState = details => {
      if (job.cancelRequested || job.executionTimedOut) return;
      job.run = { ...job.run, details }; scheduleSave(job);
      send(job, 'state', { runId: job.runId, run: job.run });
    };
    const onTextReset = () => {
      if (job.cancelRequested || job.executionTimedOut) return;
      if (job.retrying) { job.retryAnswer = ''; job.retryAnswerTruncated = false; }
      else { job.answer = ''; job.answerTruncated = false; }
      scheduleSave(job);
      send(job, 'answer_reset', { runId: job.runId });
    };
    try {
      if (idempotency) {
        const claim = internal?.rerun
          ? await repository.createRerun(snapshot(job), idempotency.scope, idempotency.key, idempotency.hash, internal.rerun.runId, internal.rerun.requestHash)
          : await repository.createIdempotent(snapshot(job), idempotency.scope, idempotency.key, idempotency.hash);
        if (!claim.created) {
          if (!claim.matches) throw new TeamServiceError(409, 'UNIFIED_EVAL_IDEMPOTENCY_CONFLICT', '幂等键已用于不同请求');
          await cancelReservations();
          return { runId: claim.runId, serviceKey, reused: true };
        }
      } else if (repository && !recovered) await repository.create(snapshot(job));
    } catch (error) {
      await cancelReservations();
      throw error;
    }
    // 扫描器可能在创建记录提交后、原请求注册到内存前发现同一条记录。
    if (runs.has(job.runId) && !inPlaceRetry) {
      await cancelReservations();
      return { runId: job.runId, serviceKey, reused: true };
    }
    runs.set(job.runId, job);
    async function launch() {
      const release = await reservation.ready;
      const batchRelease = batchReservation ? await batchReservation.ready : null;
      const releaseAll = () => { if (batchRelease) batchRelease(); if (release) release(); };
      job.reservation = null; job.batchReservation = null;
      const isMissionBatch = job.origin === 'automation' && job.serviceKey === 'mission-material' && !!job.batchId;
      if (isMissionBatch && !job.pauseRequested) {
        try {
          if (pausedMissionBatches.has(job.batchId) || (repository?.isMissionBatchPaused && await repository.isMissionBatchPaused(job.batchId))) job.pauseRequested = true;
        } catch {
          releaseAll();
          if (runs.get(job.runId) === job) runs.delete(job.runId);
          job.settled = true;
          send(job, 'error', { runId: job.runId, code: 'UNIFIED_EVAL_CLAIM_UNKNOWN', message: '批次暂停状态暂无法确认，请稍后查看原运行。' });
          return { runId: job.runId, serviceKey, reused: true };
        }
      }
      if (job.pauseRequested) return finishPausedJob(job, releaseAll);
      if (!release && job.cancelRequested) { batchRelease?.(); return { runId: job.runId, serviceKey, reused: true }; }
      if (!release) { batchRelease?.(); throw new Error('运行预约已取消'); }
      try {
        job.release = releaseAll;
        if (job.cancelRequested) { releaseJob(job); job.settled = true; return { runId: job.runId, serviceKey, reused: true }; }
        // 原子抢占后才允许向外发送；重启或其他进程只能争抢仍为 queued 的记录。
        if (repository?.claimQueued && !inPlaceRetry) {
          let claimed;
          try { claimed = await repository.claimQueued(snapshot(job), { pausedReason: MISSION_BATCH_PAUSE_REASON }); }
          catch {
            releaseAll(); if (runs.get(job.runId) === job) runs.delete(job.runId); job.settled = true;
            send(job, 'error', { runId: job.runId, code: 'UNIFIED_EVAL_CLAIM_UNKNOWN', message: '派发状态暂无法确认，请重新读取原运行，勿重复发起。' });
            return { runId: job.runId, serviceKey, reused: true };
          }
          if (!claimed) {
            releaseJob(job);
            const current = isMissionBatch && repository.get ? await repository.get(job.runId).catch(() => null) : null;
            if (current?.status === 'paused') {
              job.status = 'paused'; job.error = current.error; job.finishedAt = current.finishedAt; job.settled = true;
              send(job, 'done', { runId: job.runId, status: 'paused', executionStatus: 'paused', scoringStatus: 'absent' });
              prune();
              return { runId: job.runId, serviceKey, reused: true };
            }
            if (runs.get(job.runId) === job) runs.delete(job.runId); job.settled = true;
            send(job, 'error', { runId: job.runId, code: 'UNIFIED_EVAL_CLAIM_CHANGED', message: '运行已由其他进程处理，请重新读取原运行。' });
            return { runId: job.runId, serviceKey, reused: true };
          }
          if (job.pauseRequested || (isMissionBatch && pausedMissionBatches.has(job.batchId))) return finishPausedJob(job, releaseAll, true);
        } else {
          job.status = 'running';
          await save(job);
        }
        if (job.cancelRequested) { releaseJob(job); job.settled = true; return { runId: job.runId, serviceKey, reused: true }; }
        job.status = 'running';
        send(job, 'execution', { runId: job.runId, status: 'running', executionStatus: 'running' });
        const body = { ...(internal && internal.legacyBody ? internal.legacyBody : {}), question: text, questionId, datasetVersion, sourceType,
          ...(inPlaceRetry?.productSession ? { productSession: inPlaceRetry.productSession } : {}),
          ...(inPlaceRetry ? { productRetry: true } : {}) };
        Object.assign(body, runFileInputs(inputFiles, owner, evaluator, files));
        const started = existingRun
          ? { run: { id: internal.nativeRunId }, completion: Promise.resolve().then(() => internal.execute(onText)) }
          : internal && internal.caseDef && !scenarioRun
            ? await adapter.startCase(internal.caseDef, onText)
            : await adapter.start(body, onText, onState, onTextReset);
        if (!started || !started.run || (!existingRun && !started.run.id) || !started.completion || typeof started.completion.then !== 'function') throw new Error('invalid evaluator response');
        job.nativeRunId = started.run.id || null; job.reply = started.reply || null; job.cancel = started.cancel || null; job.stopGeneration = started.stopGeneration;
        if (job.cancelRequested) job.cancel?.();
        void save(job).catch(() => { job.persistenceError = true; });
        // 只计算实际执行时间，排队不占用时间；重试也包含在同一轮时限内。
        const serviceTimeoutMs = timeoutFor(serviceKey);
        let deadline;
        const timedOut = new Promise(resolve => {
          deadline = setTimeout(() => {
            job.executionTimedOut = true;
            resolve({ status: 'error', error: '执行超时：超过执行时限未完成，已结束本次评测；上游任务是否停止无法确认。', taskid: job.nativeRunId, details: job.run?.details || null });
            try { started.cancel?.(); } catch { /* 仍按超时结束本地运行。 */ }
          }, serviceTimeoutMs);
          deadline.unref?.();
        });
        const completion = Promise.race([started.completion, timedOut]).finally(() => clearTimeout(deadline))
          .then(result => !job.cancelRequested && adapterKey === 'new-material-rsi' && result.status === 'awaiting_snapshot'
            ? awaitRsiConfirmation(job, result, evaluator) : result);
        void finish(job, completion, releaseAll);
        return { runId: job.runId, serviceKey, nativeSnapshot: started.run, nativeCompletion: completion, subscribe: (listener) => job.events.subscribe(listener) };
      } catch (error) {
        releaseAll();
        if (job.saveTimer) clearTimeout(job.saveTimer);
        job.status = 'error'; job.error = '启动或记录保存失败'; job.finishedAt = new Date().toISOString(); job.settled = true;
        if (repository) await save(job).catch(() => { job.persistenceError = true; });
        send(job, 'error', { runId: job.runId, code: 'UNIFIED_EVAL_FAILED', message: job.error });
        prune();
        throw error;
      }
    }
    const launched = launch();
    // 手动创建返回队列记录；自动化和旧调用仍等待原生运行实际启动。
    if ((idempotency && (reservation.queued || batchReservation?.queued)) || recovered || internal?.rerun) { void launched.catch(() => {}); return { runId: job.runId, serviceKey }; }
    return launched;
  }
  async function createRun(input, { scope, key } = {}) {
    if (typeof scope !== 'string' || !scope || typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) throw new TeamServiceError(400, 'UNIFIED_EVAL_IDEMPOTENCY_INVALID', '需要有效的 Idempotency-Key');
    const openTest = input.openTest && typeof input.openTest === 'object' && !Array.isArray(input.openTest) ? input.openTest : null;
    const safe = { serviceKey: input.serviceKey, question: input.question, origin: 'manual', questionId: input.questionId || null, datasetVersion: input.datasetVersion || null, sourceType: input.sourceType || null, ...(openTest ? { openTest } : {}) };
    const ids = attachmentIds(input.attachmentIds);
    if (ids.length) safe.attachmentIds = ids;
    const hash = crypto.createHash('sha256').update(JSON.stringify(safe)).digest('hex');
    // 已创建的同键请求必须先恢复原运行，即使题目后来停用或修改。
    if (repository && typeof repository.findIdempotent === 'function') {
      const existing = await repository.findIdempotent(scope, key);
      if (existing) {
        if (existing.hash !== hash) throw new TeamServiceError(409, 'UNIFIED_EVAL_IDEMPOTENCY_CONFLICT', '幂等键已用于不同请求');
        return { runId: existing.runId, serviceKey: safe.serviceKey, reused: true };
      }
    }
    let caseDef = null;
    if (!openTest && (safe.questionId || safe.datasetVersion || safe.sourceType)) {
      if (!['fixed', 'random', 'scenario'].includes(safe.sourceType) || !safe.questionId || !safe.datasetVersion || !resolveQuestion) throw new TeamServiceError(400, 'QUESTION_SOURCE_INVALID', '请选择有效的题目和版本');
      caseDef = await resolveQuestion(safe);
    }
    return start(safe, { idempotency: { scope, key, hash }, caseDef, direct: safe.serviceKey === MOE_SERVICE, ...(openTest ? { openTest } : {}) });
  }
  async function rerun(runId, { scope, key } = {}) {
    if (!scope || typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) throw new TeamServiceError(400, 'UNIFIED_EVAL_IDEMPOTENCY_INVALID', '需要有效的 Idempotency-Key');
    if (!repository?.createRerun) throw new TeamServiceError(503, 'RERUN_UNAVAILABLE', '重新测评存储尚未配置');
    const hash = crypto.createHash('sha256').update(JSON.stringify(['rerun', runId])).digest('hex');
    const requestHash = crypto.createHash('sha256').update(JSON.stringify([scope,key])).digest('hex');
    const existing = await repository.findIdempotent(scope, key);
    if (existing) {
      if (existing.hash !== hash) throw new TeamServiceError(409, 'UNIFIED_EVAL_IDEMPOTENCY_CONFLICT', '幂等键已用于不同请求');
      return { runId: existing.runId, reused: true };
    }
    const local = runs.get(runId);
    if (local && !local.settled) throw new TeamServiceError(409, 'RUN_NOT_RERUNNABLE', '此运行仍在执行或评分，请稍后重试');
    if (local?.writeChain) await local.writeChain;
    const current = await repository.get(runId);
    if (!current) throw new TeamServiceError(404, 'NOT_FOUND', '原运行不存在');
    if (current.run?.outputClearedAt) {
      if (current.run.rerunRequestHash === requestHash && current.run.replacementRunId) return { runId: current.run.replacementRunId, reused: true };
      throw new TeamServiceError(409, 'RUN_ALREADY_RERUN', '此记录的输出已清除，请查看新一轮运行');
    }
    const recoveredCurrent = recoverScoringSnapshot(current);
    if (current.run?.moe) throw new TeamServiceError(409, 'RUN_NOT_RERUNNABLE', '专项测评记录不支持重新测评');
    if (current.origin !== 'manual' || current.batchId || !['done','error'].includes(recoveredCurrent.status) || !['done','error'].includes(current.run?.status)) throw new TeamServiceError(409, 'RUN_NOT_RERUNNABLE', '仅可重新测评已结束的人工运行');
    const evaluator = (await getEvaluators())[current.serviceKey];
    if (!evaluator) throw new TeamServiceError(409, 'RERUN_SERVICE_UNAVAILABLE', '原测评服务暂不可用');
    if (!current.run?.serviceAddress || current.run.serviceAddress !== evaluator.serviceAddress) throw new TeamServiceError(409, 'RERUN_SERVICE_CHANGED', '原服务地址已变化，请新建测评并核对服务');
    const safe = { serviceKey: current.serviceKey, question: current.question, origin: 'manual', questionId: current.questionId, datasetVersion: current.datasetVersion, sourceType: current.questionSourceType, batchId: null };
    if (current.run?.inputFiles?.length) safe.attachmentIds = current.run.inputFiles.map(file => file.id);
    const openTest = current.run?.openTest && typeof current.run.openTest === 'object' ? current.run.openTest : null;
    let caseDef = null;
    if (!openTest && (safe.questionId || safe.datasetVersion || safe.sourceType)) {
      if (!resolveQuestion) throw new TeamServiceError(503, 'QUESTION_SOURCE_INVALID', '题目版本校验尚未配置');
      caseDef = await resolveQuestion(safe);
    }
    return start(safe, { idempotency: { scope,key,hash }, caseDef, ruleSnapshot: current.run.ruleSnapshot || null, expectedAddress: current.run.serviceAddress, rerun: { runId,requestHash }, ...(openTest ? { openTest } : {}),
      direct: current.serviceKey === MOE_SERVICE });
  }
  function firstProductMessageId(value) {
    const details = value?.run?.details || {};
    const first = Array.isArray(details.productMessageIds) ? details.productMessageIds[0] : null;
    return details.productSession?.messageId || first?.userMessageId || null;
  }
  async function retryFirst(runId, { scope, key } = {}) {
    if (!scope || typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) throw new TeamServiceError(400, 'UNIFIED_EVAL_IDEMPOTENCY_INVALID', '需要有效的 Idempotency-Key');
    if (!repository?.get) throw new TeamServiceError(503, 'RETRY_UNAVAILABLE', '运行存储尚未配置');
    const requestIdentity = `${runId}:${scope}:${key}`;
    for (const [identity, request] of firstRetryRequests) {
      if (request.expiresAt <= Date.now()) firstRetryRequests.delete(identity);
    }
    const localRequest = firstRetryRequests.get(requestIdentity);
    if (localRequest) {
      return { runId, serviceKey: localRequest.serviceKey, reused: true, firstRetry: localRequest.firstRetry || { status: 'running' } };
    }
    const local = runs.get(runId);
    if (local?.retrying) throw new TeamServiceError(409, 'RUN_RETRY_ACTIVE', '本轮正在重新生成，请稍候');
    if (local?.writeChain) await local.writeChain.catch(() => {});
    const current = await repository.get(runId);
    if (!current) throw new TeamServiceError(404, 'NOT_FOUND', '原运行不存在');
    if (current.origin !== 'manual' || current.batchId || !String(current.serviceKey || '').startsWith('alpha-web-')) throw new TeamServiceError(409, 'RUN_RETRY_UNAVAILABLE', '只有 ALPHA 产品首轮支持原位重试');
    if (!['done', 'error', 'cancelled'].includes(current.status) || !['done', 'error', 'cancelled'].includes(current.run?.status)) throw new TeamServiceError(409, 'RUN_NOT_RETRYABLE', '请等待首轮生成结束后再重试');
    if (current.run?.outputClearedAt) throw new TeamServiceError(409, 'OUTPUT_CLEARED', '原回答已清除，无法原位重试');
    const productSession = current.run?.details?.productSession;
    const messageId = firstProductMessageId(current);
    if (!productSession?.conversationId || !productSession?.taskId) throw new TeamServiceError(409, 'RUN_RETRY_UNAVAILABLE', '原产品会话缺少任务标识，无法安全原位重试');
    const owner = scope.startsWith('evaluation-user:') ? scope.slice('evaluation-user:'.length) : scope;
    const evaluator = (await getEvaluators(owner, current.serviceKey, productSession))[current.serviceKey];
    if (!evaluator || (current.run.serviceAddress && evaluator.serviceAddress !== current.run.serviceAddress)) throw new TeamServiceError(409, 'RERUN_SERVICE_CHANGED', '原服务地址已变化，请新建测评并核对服务');
    const previous = structuredClone(current);
    let claim = { claimed: true, previous };
    if (repository.claimFirstRetry) claim = await repository.claimFirstRetry(runId, owner, key);
    if (claim.reused) return { runId, serviceKey: current.serviceKey, reused: true, firstRetry: { status: claim.status || 'running', ...(claim.error ? { error: claim.error } : {}) } };
    const retry = { previous: claim.previous || previous, scope, key, requestIdentity, startedAt: claim.firstRetry?.startedAt || previous.run?.firstRetry?.startedAt,
      productSession: { ...productSession, ...(messageId ? { messageId } : {}) }, messageId };
    firstRetryRequests.set(requestIdentity, { runId, serviceKey: current.serviceKey, firstRetry: { status: 'running', requestKey: key } });
    try {
      await start({ serviceKey: current.serviceKey, question: current.question, origin: current.origin, questionId: current.questionId, datasetVersion: current.datasetVersion, sourceType: current.questionSourceType },
        { recovered: { ...current, ownerScope: scope }, inPlaceRetry: retry, expectedAddress: current.run.serviceAddress });
    } catch (error) {
      firstRetryRequests.delete(requestIdentity);
      const restored = { ...previous, run: { ...previous.run, firstRetry: { status: 'failed', requestKey: key,
        ...(retry.startedAt ? { startedAt: retry.startedAt } : {}), error: error.message || '本轮重新生成启动失败。' } } };
      if (repository.saveFirstRetry && retry.startedAt) await repository.saveFirstRetry(restored, key, retry.startedAt).catch(() => {});
      else await repository.save(restored).catch(() => {});
      throw error;
    }
    return { runId, serviceKey: current.serviceKey, firstRetry: { status: 'running' } };
  }
  async function createMissionDailyRun(input, { key, ruleSnapshot, expectedAddress } = {}) {
    if (!input || typeof input.batchId !== 'string' || !input.batchId || typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) throw new TeamServiceError(400, 'MISSION_DAILY_INVALID', '每日测评任务参数无效');
    const safe = { serviceKey: 'mission-material', question: input.question, origin: 'automation', questionId: input.questionId,
      datasetVersion: input.datasetVersion, sourceType: input.sourceType, batchId: input.batchId };
    const hash = crypto.createHash('sha256').update(JSON.stringify(safe)).digest('hex');
    return start(safe, { idempotency: { scope: 'evaluation-automation:mission-material', key, hash }, caseDef: null, expectedAddress, ruleSnapshot });
  }
  async function createMoeSingleRun({ questionId, datasetVersion }, { userId, key, prepare }) {
    const hash = crypto.createHash('sha256').update(JSON.stringify(['moe-single', questionId, datasetVersion])).digest('hex');
    const idempotency = { scope: `evaluation-user:${userId}`, key, hash };
    const existing = await previousStart(idempotency, MOE_SERVICE);
    if (existing) return existing;
    const { question, moe, ruleSnapshot, expectedAddress } = await prepare();
    return start({ serviceKey: MOE_SERVICE, questionId, datasetVersion, sourceType: 'fixed', question },
      { idempotency, moe, ruleSnapshot, expectedAddress });
  }
  async function createBatchRun(input, { key, ruleSnapshot, expectedAddress, moe } = {}) {
    if (!input || typeof input.batchId !== 'string' || !input.batchId || typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) throw new TeamServiceError(400, 'BATCH_RUN_INVALID', '批次测评任务参数无效');
    if (input.comparisonGroupId) throw new TeamServiceError(410, 'COMPARISON_DISABLED', '新建对比测评已停用，历史对比仍可查看');
    if (input.questionKind != null && (!['composition', 'manufacturing'].includes(input.questionKind) || !['alpha-rsi', 'alpha-combined-rsi'].includes(input.serviceKey) || (input.questionKind === 'manufacturing' && input.serviceKey !== 'alpha-combined-rsi'))) throw new TeamServiceError(400, 'BATCH_RUN_INVALID', '材料测评题型无效');
    const safe = { serviceKey: input.serviceKey, question: input.question, origin: input.ownerUserId ? 'manual' : 'automation', questionId: input.questionId || null,
      datasetVersion: input.datasetVersion || null, sourceType: input.sourceType || null, batchId: input.batchId,
      ...(input.comparisonGroupId ? { comparisonGroupId: input.comparisonGroupId } : {}), ...(input.questionKind ? { questionKind: input.questionKind } : {}) };
    if (moe && (safe.serviceKey !== MOE_SERVICE || safe.sourceType !== 'fixed' || !safe.questionId || !safe.datasetVersion || !moe.standardId || !ruleSnapshot)) throw new TeamServiceError(400, 'MOE_RUN_INVALID', '专项测评缺少题目版本或标准快照');
    const hash = crypto.createHash('sha256').update(JSON.stringify(moe ? { ...safe, moe } : safe)).digest('hex');
    return start(safe, { idempotency: { scope: input.ownerUserId ? `evaluation-user:${input.ownerUserId}` : 'evaluation-automation:batch', key, hash }, caseDef: null, expectedAddress, ruleSnapshot,
      direct: safe.serviceKey === MOE_SERVICE && !moe,
      ...(moe ? { moe } : {}),
      ...(input.openTest ? { openTest: input.openTest } : {}),
      ...(input.concurrencyLimits != null ? { concurrencyLimits: validateConcurrency(input.concurrencyLimits) } : {}) });
  }
  let recoveryTimer = null;
  let recoveryRunning = false;
  async function recoverQueued() {
    if (recoveryRunning || !repository?.listRecoverableQueued || !repository?.claimQueued) return;
    recoveryRunning = true;
    try {
      const current = await getEvaluators();
      const configuredKeys = await getServiceKeys();
      const keys = [...new Set([...(Array.isArray(configuredKeys) ? configuredKeys : ACTIVE_SERVICE_KEYS), MOE_SERVICE])].filter(key => !!current[key]);
      if (!keys.length) return;
      const addresses = Object.fromEntries(keys.map(key => [key, current[key].serviceAddress || null]));
      const queued = await repository.listRecoverableQueued(keys, maxQueued + maxActive, addresses);
      for (const row of queued) {
        if (runs.has(row.runId)) continue;
        if (row.comparisonGroupId || (row.run?.moe && row.serviceKey !== MOE_SERVICE)) continue;
        const payload = row.run?.queuePayload;
        if (!payload || payload.version !== 1 || (payload.caseDef != null && (typeof payload.caseDef !== 'object' || Array.isArray(payload.caseDef)))) continue;
        try {
          await start({ serviceKey: row.serviceKey, question: row.question, origin: row.origin, questionId: row.questionId,
            datasetVersion: row.datasetVersion, sourceType: row.questionSourceType, batchId: row.batchId, comparisonGroupId: row.comparisonGroupId || null },
          { recovered: row, caseDef: payload.caseDef, scoreMode: payload.scoreMode, concurrencyLimits: payload.concurrencyLimits || null, expectedAddress: addresses[row.serviceKey],
            direct: row.serviceKey === MOE_SERVICE && !row.run?.moe });
        } catch (error) {
          if (error?.code === 'UNIFIED_EVAL_BUSY') break;
          // 无法恢复的记录继续保留，不能自动重发或覆盖原记录。
        }
      }
    } finally { recoveryRunning = false; }
  }
  function startQueueRecovery({ intervalMs = 5000, onError = () => {} } = {}) {
    if (recoveryTimer) return;
    let reported = false;
    const tick = () => { void recoverQueued().then(() => { reported = false; }).catch(() => { if (!reported) { reported = true; onError(); } }); };
    tick();
    recoveryTimer = setInterval(tick, intervalMs);
    recoveryTimer.unref();
  }
  function stopQueueRecovery() { if (recoveryTimer) clearInterval(recoveryTimer); recoveryTimer = null; }
  let timeoutRecoveryTimer = null; let timeoutRecoveryRunning = false;
  async function resumeRsiConfirmations() {
    if (!repository?.listPendingRsiSnapshots) return;
    const ids = await repository.listPendingRsiSnapshots();
    const missing = ids.filter(id => !runs.has(id) || runs.get(id).settled);
    if (!missing.length) return;
    for (const id of missing) {
      const row = await repository.get(id);
      if (!row) continue;
      const evaluator = (await getEvaluators())[row?.serviceKey];
      if (adapterKeyOf(row.serviceKey, evaluator, row.run) !== 'new-material-rsi' || !evaluator?.readRsiConfirmation) continue;
      const marker = row?.run?.details?.rsiConfirmation;
      if (row?.status !== 'running' || row.run?.status !== 'awaiting_snapshot' || marker?.state !== 'pending'
        || row.run.serviceAddress !== evaluator.serviceAddress || (runs.has(id) && !runs.get(id).settled)) continue;
      const access = await repository.getAccess?.(id);
      const job = { ...row, ownerScope: access?.owner_user_id ? `evaluation-user:${access.owner_user_id}` : null, events: createRunEvents(), writeChain: Promise.resolve(), scoreMode: 'none', settled: false };
      runs.set(id, job);
      const result = { status: 'awaiting_snapshot', taskid: row.run.taskId, elapsedMs: row.run.elapsedMs, details: row.run.details };
      void finish(job, awaitRsiConfirmation(job, result, evaluator, true));
    }
  }
  async function recoverTimedOutRuns() {
    if (timeoutRecoveryRunning || !repository?.listStaleRunning || !repository?.timeoutStaleRunning) return;
    timeoutRecoveryRunning = true;
    try {
      await resumeRsiConfirmations();
      const candidates = await repository.listStaleRunning(executionTimeouts);
      for (const candidate of candidates) {
        const job = runs.get(candidate.runId);
        if (job && !job.settled) continue;
        if (job?.writeChain) await job.writeChain.catch(() => {});
        const updated = await repository.timeoutStaleRunning(candidate.runId, candidate.version, timeoutFor(candidate.serviceKey));
        // 已结束但未能持久化的内存快照不能再覆盖超时结果。
        if (updated && job?.settled && runs.get(candidate.runId) === job) runs.delete(candidate.runId);
      }
    } finally { timeoutRecoveryRunning = false; }
  }
  function startTimeoutRecovery({ intervalMs = 60000, onError = () => {} } = {}) {
    if (timeoutRecoveryTimer) return;
    const tick = () => void recoverTimedOutRuns().catch(onError);
    tick(); timeoutRecoveryTimer = setInterval(tick, intervalMs); timeoutRecoveryTimer.unref();
  }
  function stopTimeoutRecovery() { if (timeoutRecoveryTimer) clearInterval(timeoutRecoveryTimer); timeoutRecoveryTimer = null; }
  async function observe(runId, listener, { scope } = {}) {
    const job = runs.get(runId);
    if (!job) return { snapshot: await get(runId, { scope }), live: false, unsubscribe: () => {} };
    const current = { ...snapshot(job), canEnd: !!scope && job.ownerScope === scope && !job.settled && ['queued', 'running'].includes(job.status), canReply: !!scope && job.ownerScope === scope && !job.settled && typeof job.reply === 'function' };
    if (job.settled) return { snapshot: await get(runId, { scope }), live: false, unsubscribe: () => {} };
    const unsubscribe = job.events.subscribe((event, data) => listener(event, event === 'state' ? { ...data, canReply: current.canReply } : data), { discardPending: true });
    return { snapshot: current, live: true, unsubscribe };
  }
  async function beginAutomation(serviceKey, nativeRun, execute, { scoreMode, waitForCapacity = false } = {}) {
    let started;
    // 批次并发超过统一执行容量时等待，不跳题，也不重复启动底层运行。
    const deadline = Date.now() + 15 * 60 * 1000;
    while (!started) {
      try {
        started = await start({ serviceKey, question: nativeRun.question, origin: 'automation',
          questionId: nativeRun.questionId || null, datasetVersion: nativeRun.questionDatasetVersion || null,
          sourceType: nativeRun.questionSourceType || null, batchId: nativeRun.batchId || null },
        { nativeRunId: nativeRun.id, execute, scoreMode });
      } catch (error) {
        if (!error || error.code !== 'UNIFIED_EVAL_BUSY' || !waitForCapacity || Date.now() >= deadline) throw error;
        await wait(1000);
      }
    }
    started.subscribe(() => {});
    return started;
  }
  async function runAutomation(serviceKey, nativeRun, execute, options) {
    const started = await beginAutomation(serviceKey, nativeRun, execute, { ...options, waitForCapacity: true });
    return started.nativeCompletion;
  }
  async function startLegacy(serviceKey, body = {}) {
    const question = String(body.question || '');
    const started = await start({ serviceKey, question, questionId: body.questionId || null,
      datasetVersion: body.datasetVersion || null, sourceType: body.sourceType || null, origin: 'legacy' }, { legacyBody: body });
    started.subscribe(() => {});
    return started.nativeSnapshot;
  }
  async function getSnapshot(runId, { scope } = {}) {
    const job = runs.get(runId);
    // 已完成评分必须先完成持久化，再让调用方据此发起重评或从其他进程读取。
    if ((job?.run?.scoring?.finishedAt || job?.run?.conversation?.scoring?.finishedAt) && job.scoringWrite) await job.scoringWrite.catch(() => {});
    if (repository && job?.settled) {
      const saved = await repository.get(runId);
      if (saved && (saved.run?.outputClearedAt || !job.persistenceError)) return statusFields({ ...recoverScoringSnapshot(saved), canReply: false, recoveryState: 'snapshot_only' });
    }
    if (!job) {
      const saved = repository ? await repository.get(runId) : null;
      if (!saved) return getJob(runId);
      // 非本进程的运行只返回已保存快照，不推断远端任务是否仍在运行。
      // 旧记录不猜测原调用地址；可展示当前配置，并明确标注来源，不回写旧数据。
      const configuredAddress = (await getEvaluators())?.[saved.serviceKey]?.serviceAddress;
      const run = saved.run?.serviceAddress || !configuredAddress ? saved.run : { ...saved.run, serviceAddress: configuredAddress, serviceAddressSource: 'configuration' };
      return statusFields({ ...recoverScoringSnapshot({ ...saved, run }), recoveryState: 'snapshot_only', canReply: false });
    }
    if (job.persistenceError) {
      try {
        if (scoring && job.run?.scoring?.attemptId && repository?.updateScoring) {
          const updated = await repository.updateScoring(job.runId, job.run.scoring.attemptId, { scoring: job.run.scoring, markdownSyntax: job.run.markdownSyntax, scores: job.scores, status: job.status });
          if (!updated) throw new Error('评分轮次已变化');
        } else await save(job);
        job.persistenceError = false;
      } catch { /* 返回当前内存快照及保存失败状态。 */ }
    }
    if (!scoring && job.settled && (job.scoreError || hasPending(job.scores))) {
      await updateScores(job);
      if (!job.scoreError && !hasPending(job.scores) && job.status === 'scoring') job.status = 'done';
      await save(job);
    }
    return { ...snapshot(job), canEnd: !!scope && job.ownerScope === scope && !job.settled && ['queued', 'running'].includes(job.status), canReply: !!scope && job.ownerScope === scope && !job.settled && typeof job.reply === 'function' };
  }
  async function get(runId, options) {
    return withRunFileReview(await withAnswerArtifacts(await getSnapshot(runId, options)));
  }
  async function end(runId, { scope } = {}) {
    const job = runs.get(runId);
    if (!job) throw new TeamServiceError(409, 'END_UNAVAILABLE', '当前进程无法结束此运行，请查看保存的记录');
    if (!scope || job.ownerScope !== scope) throw new TeamServiceError(403, 'FORBIDDEN', '只能结束本人发起的运行');
    if (job.adapterKey === 'alpha-web') {
      if (job.settled || job.status === 'scoring') return { ok: true, runId, status: job.status };
      if (!job.stopGeneration) throw new TeamServiceError(409, 'END_UNAVAILABLE', '对话正在连接，请稍后停止生成');
      await job.stopGeneration();
      return { ok: true, runId, status: job.status };
    }
    if (job.status === 'scoring') throw new TeamServiceError(409, 'END_UNAVAILABLE', '评分已经启动，无法结束本次测评');
    if (job.settled) return { ok: true, runId, status: job.status };
    job.cancelRequested = true;
    job.cancel?.();
    job.reservation?.cancel();
    job.batchReservation?.cancel();
    job.status = 'cancelled';
    if (job.run?.status === 'awaiting_snapshot') {
      const details = job.run.details;
      job.run = { ...job.run, status: 'cancelled', details: { ...details, rsiConfirmation: { ...details.rsiConfirmation, state: 'cancelled' } } };
      send(job, 'state', { runId, run: job.run });
    }
    job.error = '用户结束了本次测评';
    job.scoreError = '用户结束了本次测评，未继续评分';
    job.finishedAt = new Date().toISOString();
    job.reply = null;
    if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
    send(job, 'error', { runId, code: 'UNIFIED_EVAL_ENDED', message: '测评已结束' });
    try { await save(job); } catch { job.persistenceError = true; }
    job.settled = true;
    releaseJob(job);
    prune();
    return { ok: true, runId, status: 'cancelled' };
  }
  async function reply(runId, input, { scope } = {}) {
    const job = runs.get(runId);
    if (!job || job.settled || typeof job.reply !== 'function') throw new TeamServiceError(409, 'REVIEW_UNAVAILABLE', '当前进程无法答复此运行，请查看保存的记录');
    if (!scope || job.ownerScope !== scope) throw new TeamServiceError(403, 'FORBIDDEN', '只能答复本人发起的运行');
    await job.reply(input);
    await save(job);
    return { ok: true, runId };
  }
  function withRecoveryState(item) {
    // 追问由独立执行器持有，主运行快照已落地并不代表状态未知。
    if (item.researchActive) return { ...item, status: 'running', recoveryState: undefined };
    const job = runs.get(item.runId);
    // 运行中的详情来自内存，数据库列表可能尚未保存最新状态。
    if (job && (!job.settled || job.persistenceError)) return { ...item, status: job.status, scoringInProgress: !!job.run?.scoring && !job.run.scoring.finishedAt && Date.parse(job.run.scoring.expiresAt) > Date.now(), recoveryState: undefined };
    if (!['queued', 'running', 'scoring'].includes(item.status)) return item;
    return !job || job.settled ? { ...item, recoveryState: 'snapshot_only' } : item;
  }
  async function list(query = {}) {
    if (!repository) throw new TeamServiceError(503, 'UNIFIED_EVAL_STORAGE_UNAVAILABLE', '统一运行记录尚未配置');
    const result = await repository.list(query);
    return { ...result, items: result.items.map(withRecoveryState) };
  }
  async function listHistory(userId) {
    if (!repository?.listHistory) throw new TeamServiceError(503, 'HISTORY_UNAVAILABLE', '对话历史存储尚未配置');
    try { return { items: (await repository.listHistory(userId)).map(withRecoveryState), storageReady: true }; }
    catch (error) {
      if (error.code !== '42P01') throw error;
      const fallback = await repository.list({ origin: 'manual', page: 1, pageSize: 50, userId });
      return { items: fallback.items.map(withRecoveryState), storageReady: false };
    }
  }
  async function updateHistory(userId, runId, action, title) {
    if (!repository?.updateHistory) throw new TeamServiceError(503, 'HISTORY_UNAVAILABLE', '对话历史存储尚未配置');
    try { if (!await repository.updateHistory(userId, runId, action, title)) throw new TeamServiceError(404, 'NOT_FOUND', '对话不存在或已移除'); }
    catch (error) { if (error.code === '42P01') throw new TeamServiceError(503, 'HISTORY_STORAGE_UNAVAILABLE', '对话管理存储尚未迁移'); throw error; }
    return { ok: true };
  }
  async function hideAvailable() {
    try { return !!(repository?.hideAvailable && await repository.hideAvailable()); } catch { return false; }
  }
  async function hideRuns(userId, runIds) {
    if (!repository?.hideRuns) throw new TeamServiceError(503, 'HISTORY_UNAVAILABLE', '运行隐藏存储尚未配置');
    if (!Array.isArray(runIds) || runIds.length < 1 || runIds.length > 100) throw new TeamServiceError(400, 'INVALID_INPUT', '一次可移除 1–100 条运行');
    try {
      const hidden = await repository.hideRuns(userId, runIds);
      return { hidden, requested: runIds.length };
    } catch (error) {
      if (error.code === '42P01') throw new TeamServiceError(503, 'HISTORY_STORAGE_UNAVAILABLE', '运行隐藏存储尚未迁移');
      throw error;
    }
  }

  async function runScoring(job, options = null, reservedRelease = null) {
    const scenario = isScenarioRun(job);
    const endedStatus = job.status === 'cancelled' ? 'cancelled' : job.run?.status === 'error' || job.status === 'error' ? 'error' : 'done';
    let release = reservedRelease;
    if (!release) {
      try { release = await scoreConcurrency.acquire('scoring'); }
      catch {
        job.scoreError = '评分等待队列已满，可稍后重评'; job.status = endedStatus;
        job.finishedAt ||= new Date().toISOString();
        await save(job).catch(() => { job.persistenceError = true; });
        send(job, 'done', { runId: job.runId, status: job.status, executionStatus: statusFields(job).executionStatus, scoringStatus: 'unknown' });
        return;
      }
    }
    try {
      if (job.saveTimer) { clearTimeout(job.saveTimer); job.saveTimer = null; }
      // 评分错误不改变原服务执行状态；先保存 pending，再逐模型保存最终结果。
      let input;
      try { input = structuredClone(snapshot(job)); }
      catch (error) {
        console.error('评分快照克隆失败，改用 JSON 快照：', error?.message || error);
        input = JSON.parse(JSON.stringify(snapshot(job)));
      }
      if (options && endedStatus !== 'done') input.partialExecution = true;
      if (scenario) {
        const built = buildConversationTranscript(input, []);
        input = { ...input, conversationTurns: built.entries, question: built.entries.map(entry => `用户（第 ${entry.round} 轮）：${entry.question}`).join('\n\n'), answer: built.transcript };
      }
      job.scores = scoring.pending(job, options?.judge, { conversation: scenario }); job.scoreError = null;
      const publish = async value => {
        job.run = scenario
          ? { ...job.run, scoring: null, conversation: { scores: value.scores, scoring: value.scoring, markdownSyntax: value.markdownSyntax, updatedAt: new Date().toISOString() } }
          : { ...job.run, scoring: value.scoring, markdownSyntax: value.markdownSyntax };
        job.scores = value.scores;
        const finished = Boolean(value.scoring.finishedAt);
        job.status = endedStatus === 'done' && !finished ? 'scoring' : endedStatus;
        if (finished && !options) job.finishedAt ||= new Date().toISOString();
        const persist = async () => {
          if (options) {
            const saved = await repository.updateScoring(job.runId, options.attemptId, { scoring: value.scoring, markdownSyntax: value.markdownSyntax, scores: value.scores, status: job.status });
            if (!saved) throw new Error('评分租约已被替换');
          } else await save(job);
        };
        job.scoringWrite = persist();
        try {
          await job.scoringWrite;
          job.persistenceError = false;
        } catch { job.persistenceError = true; }
        finally { job.scoringWrite = null; }
        send(job, 'run', { runId: job.runId, ...job.run });
        send(job, 'score', { runId: job.runId, scores: job.scores, scoreError: null, scoringStatus: statusFields(job).scoringStatus });
      };
      let scoringError = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const actor = options?.usageActor || job.ownerScope;
          await scoring.score(input, publish, { ...options, conversation: scenario, usageActor: actor?.startsWith('evaluation-user:') ? actor : 'automation' });
          scoringError = null;
          break;
        } catch (error) {
          scoringError = error;
          console.error(`评分运行失败（第 ${attempt} 次）：`, error?.stack || error?.message || error);
          if (attempt === 1) {
            job.scores = scoring.pending(job, options?.judge);
            job.scoreError = null;
            await new Promise(resolve => setTimeout(resolve, 2000));
          }
        }
      }
      if (scoringError) {
        job.scores = Object.fromEntries(Object.entries(job.scores || {}).map(([key, value]) => [key, (!options?.judge || key === options.judge) && value.status === 'pending' ? { ...value, status: 'failed', error: '评分处理失败，请稍后重评' } : value]));
        job.status = endedStatus; job.scoreError = '评分处理失败，请稍后重评';
        if (scenario) job.run = { ...job.run, conversation: { ...job.run.conversation, scores: job.scores, error: job.scoreError,
          scoring: { ...job.run.conversation?.scoring, finishedAt: new Date().toISOString() } } };
        if (!options) job.finishedAt ||= new Date().toISOString();
        try {
          if (options) {
            const updated = await repository.updateScoring(job.runId, options.attemptId, { scoring: { ...job.run.scoring, finishedAt: new Date().toISOString() }, markdownSyntax: job.run.markdownSyntax, scores: job.scores, status: job.status });
            if (!updated) throw new Error('评分轮次已变化');
          } else await save(job);
        } catch { job.persistenceError = true; }
      }
      const { executionStatus, scoringStatus } = statusFields(job);
      send(job, 'done', { runId: job.runId, status: job.status, executionStatus, scoringStatus });
    } finally { release(); }
  }
  async function aiReview(runId, { scope, context, scopeLabel } = {}) {
    if (!repository?.reviewAi) throw new TeamServiceError(503, 'REVIEW_UNAVAILABLE', '复核记录存储尚未配置');
    if (!scope) throw new TeamServiceError(403, 'FORBIDDEN', '只能由有写权限的成员触发 AI 复核');
    if (!reviewClient || (typeof reviewClient.isConfigured === 'function' && !reviewClient.isConfigured())) {
      throw new TeamServiceError(503, 'AI_REVIEW_UNAVAILABLE', 'AI 复核尚未配置');
    }
    if (!context || typeof context !== 'object' || Array.isArray(context)) throw new TeamServiceError(400, 'REVIEW_INVALID', '缺少复核上下文');
    const current = await repository.get(runId);
    if (!current) throw new TeamServiceError(404, 'NOT_FOUND', '运行不存在');
    if (current.run?.outputClearedAt) throw new TeamServiceError(409, 'RUN_OUTPUT_CLEARED', '此运行的输出已清除，无法复核');
    if (!['done', 'error', 'cancelled'].includes(current.status) || !['done', 'error', 'cancelled'].includes(current.run?.status)) {
      throw new TeamServiceError(409, 'RUN_NOT_REVIEWABLE', '运行尚未结束，不能复核');
    }
    const attemptId = typeof current.run?.scoring?.attemptId === 'string' ? current.run.scoring.attemptId : '';
    const label = typeof scopeLabel === 'string' ? scopeLabel.trim().slice(0, 40) : '';
    const stored = current.run?.reviewAi;
    if (stored && typeof stored === 'object' && !Array.isArray(stored) && stored.attemptId === attemptId && stored.scopeLabel === label) {
      return { draft: stored };
    }
    const key = `${runId}:${attemptId}:${label}`;
    const pending = aiReviewInFlight.get(key);
    if (pending) return pending;
    const task = (async () => {
      const prompt = buildAiReviewPrompt({ question: current.question, answer: current.answer, context, scopeLabel: label, answerTruncated: current.answerTruncated === true });
      let raw;
      try {
        // 用量表目前只允许 initial/rescore/direct + rubric/judge，AI 复核先不写用量。
        raw = await reviewClient.callJson(prompt);
      } catch (error) {
        console.error('AI 预复核调用失败', runId, error?.message || error);
        throw new TeamServiceError(502, 'AI_REVIEW_FAILED', 'AI 预复核暂不可用，请按人工复核继续');
      }
      let normalized;
      try {
        normalized = normalizeAiDraft(raw, { model: reviewClient.model });
      } catch (error) {
        throw new TeamServiceError(502, 'AI_REVIEW_INVALID', error?.message || 'AI 预复核输出无法解析');
      }
      const draft = { ...normalized, attemptId, scopeLabel: label, at: new Date().toISOString() };
      const updated = await repository.reviewAi(runId, draft);
      if (!updated) throw new TeamServiceError(409, 'REVIEW_CONFLICT', '运行记录已变化，请刷新后重试');
      const job = runs.get(runId);
      if (job) job.run = { ...job.run, reviewAi: draft };
      return { draft };
    })();
    aiReviewInFlight.set(key, task);
    try { return await task; } finally { aiReviewInFlight.delete(key); }
  }
  async function reviewRun(runId, { scope, decision, note, reviewer } = {}) {
    if (!repository?.review) throw new TeamServiceError(503, 'REVIEW_UNAVAILABLE', '复核记录存储尚未配置');
    if (!scope) throw new TeamServiceError(403, 'FORBIDDEN', '只能由有写权限的成员复核');
    if (!['accepted', 'passed', 'below', 'retest', 'standard_issue'].includes(decision)) throw new TeamServiceError(400, 'REVIEW_INVALID', '复核结论无效');
    const current = await repository.get(runId);
    if (!current) throw new TeamServiceError(404, 'NOT_FOUND', '运行不存在');
    if (current.run?.outputClearedAt) throw new TeamServiceError(409, 'RUN_OUTPUT_CLEARED', '此运行的输出已清除，无法复核');
    if (!['done', 'error', 'cancelled'].includes(current.status) || !['done', 'error', 'cancelled'].includes(current.run?.status)) {
      throw new TeamServiceError(409, 'RUN_NOT_REVIEWABLE', '运行尚未结束，不能复核');
    }
    const cleanNote = typeof note === 'string' ? note.trim().slice(0, 2000) : '';
    const storedAi = current.run?.reviewAi && typeof current.run.reviewAi === 'object' && !Array.isArray(current.run.reviewAi) ? current.run.reviewAi : null;
    const ai = storedAi && storedAi.attemptId === (typeof current.run?.scoring?.attemptId === 'string' ? current.run.scoring.attemptId : '')
      ? { ...storedAi, adopted: storedAi.decision === decision && (typeof storedAi.note === 'string' ? storedAi.note : '') === cleanNote }
      : null;
    const review = {
      decision,
      note: cleanNote,
      reviewer: typeof reviewer === 'string' && reviewer.trim() ? reviewer.trim().slice(0, 120) : (scope.startsWith('evaluation-user:') ? scope.slice('evaluation-user:'.length) : 'automation'),
      at: new Date().toISOString(),
      ...(ai ? { ai } : {}),
    };
    const updated = await repository.review(runId, review);
    if (!updated) throw new TeamServiceError(409, 'REVIEW_CONFLICT', '运行记录已变化，请刷新后重试');
    const job = runs.get(runId);
    if (job) job.run = { ...job.run, review };
    return { review };
  }
  async function rescore(runId, { scope, key, judge } = {}) {
    if (!scoring || !repository?.claimScoring) throw new TeamServiceError(503, 'SCORING_UNAVAILABLE', '评分尚未配置');
    if (!scope || typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) throw new TeamServiceError(400, 'IDEMPOTENCY_INVALID', '需要有效的 Idempotency-Key');
    const current = await withAnswerArtifacts(await repository.get(runId));
    if (!current) throw new TeamServiceError(404, 'NOT_FOUND', '运行不存在');
    if (isScenarioRun(current)) throw new TeamServiceError(409, 'SCENARIO_CONVERSATION_ONLY', '场景题请使用多轮评分');
    if (current.run?.outputClearedAt) throw new TeamServiceError(409, 'RUN_OUTPUT_CLEARED', '此运行的输出已清除，请查看新一轮运行');
    const requestHash = crypto.createHash('sha256').update(JSON.stringify([scope, key])).digest('hex');
    const previous = current.run?.scoring && typeof current.run.scoring === 'object' && !Array.isArray(current.run.scoring) ? current.run.scoring : null;
    const history = Array.isArray(previous?.history) ? previous.history : [];
    const reused = [previous, ...history].find(v => v?.requestHash === requestHash);
    if (reused) {
      if ((reused.judge || null) !== (judge || null)) throw new TeamServiceError(409, 'SCORING_CONFLICT', '该请求对应另一轮评分');
      return { runId, attemptId: reused.attemptId, reused: true };
    }
    const retryFailedQwen = judge === 'qwenScore' && (current.run?.moe || current.serviceKey === SELF_ITERATION_KEY) &&
      current.scores?.qwenScore?.status === 'failed';
    const openFoamResult = current.run?.details?.result;
    const reviewOpenFoamJudge = ['deepSeekScore', 'qwenScore'].includes(judge) && current.serviceKey === 'openfoam' && current.run?.status === 'done' &&
      openFoamResult?.type === 'openfoam_result' && openFoamResult.status === 'completed' &&
      ['ready', 'failed'].includes(current.scores?.[judge]?.status);
    if (judge && !retryFailedQwen && !reviewOpenFoamJudge) {
      throw new TeamServiceError(409, 'JUDGE_NOT_FAILED', '当前没有可单独重评的指定评委结果，请刷新记录');
    }
    if ((runs.get(runId) && !runs.get(runId).settled) || current.status === 'running' || (previous && !previous.finishedAt && Date.parse(previous.expiresAt) > Date.now())) throw new TeamServiceError(409, 'SCORING_BUSY', '此运行仍在执行或评分，请稍后重试');
    if (!['done', 'error', 'cancelled'].includes(current.run?.status) && !['error', 'cancelled'].includes(current.status)) throw new TeamServiceError(409, 'RUN_INCOMPLETE', '此快照缺少最终执行结果，不能评分');
    if (!scoringAllowed(current)) throw new TeamServiceError(409, 'SCORING_RESULT_NOT_ELIGIBLE', '当前运行未达到该服务的评分条件');
    if (!hasOutput(current)) throw new TeamServiceError(409, 'RUN_NO_OUTPUT', '没有已保存的回答或成果，无法重新评分');
    if (history.length >= 19) throw new TeamServiceError(409, 'SCORING_HISTORY_LIMIT', '单次运行最多保留20轮评分，请创建新的测评运行');
    const pending = scoring.pending(current, judge);
    if (judge && pending[judge]?.status !== 'pending') throw new TeamServiceError(503, 'SCORING_UNAVAILABLE', '指定评委尚未配置');
    let reservation;
    try { reservation = scoreConcurrency.reserve('scoring'); }
    catch { throw new TeamServiceError(429, 'SCORING_BUSY', '评分繁忙，请稍后重试'); }
    if (reservation.queued) { reservation.cancel(); throw new TeamServiceError(429, 'SCORING_BUSY', '评分繁忙，请稍后重试'); }
    const release = await reservation.ready;
    const attemptId = crypto.randomUUID();
    const nextHistory = previous ? [...history, { ...previous, history: undefined, scores: recoverScoringSnapshot(current).scores, markdownSyntax: current.run?.markdownSyntax }] : [];
    const options = { attemptId, requestHash, history: nextHistory, ...(judge && { judge }) };
    const initialScoring = { ...options, version: scoring.version, startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 660000).toISOString(), finishedAt: null, rubric: previous?.rubric || null };
    let claimed;
    try { claimed = await repository.claimScoring(runId, previous?.attemptId || null, initialScoring, pending); }
    catch (error) { release(); throw error; }
    if (!claimed) { release(); throw new TeamServiceError(409, 'SCORING_CONFLICT', '运行评分已更新，请刷新后重试'); }
    const status = current.status === 'cancelled' || current.run?.status === 'cancelled' ? 'cancelled' : current.run?.status === 'error' || (current.status === 'error' && current.run?.status !== 'done') ? 'error' : 'scoring';
    const job = { ...current, run: { ...current.run, scoring: initialScoring, review: null }, scores: pending, status, settled: false, events: createRunEvents(), writeChain: Promise.resolve(), saveTimer: null, reply: null };
    runs.set(runId, job);
    void runScoring(job, { ...options, usageActor: scope }, release).finally(() => { job.settled = true; prune(); });
    return { runId, attemptId, reused: false };
  }
  async function scoreConversation(runId, { scope, key, turns } = {}) {
    if (!scoring || !repository?.claimConversation || !repository?.updateConversation) throw new TeamServiceError(503, 'SCORING_UNAVAILABLE', '评分尚未配置');
    if (!scope || typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) throw new TeamServiceError(400, 'IDEMPOTENCY_INVALID', '需要有效的 Idempotency-Key');
    const current = await withAnswerArtifacts(await repository.get(runId));
    if (!current) throw new TeamServiceError(404, 'NOT_FOUND', '运行不存在');
    if (current.run?.outputClearedAt) throw new TeamServiceError(409, 'RUN_OUTPUT_CLEARED', '此运行的输出已清除，请查看新一轮运行');
    if (!['done', 'error', 'cancelled'].includes(current.run?.status) && !['error', 'cancelled'].includes(current.status)) throw new TeamServiceError(409, 'RUN_INCOMPLETE', '运行尚未结束，不能进行对话评分');
    if (!scoringAllowed(current)) throw new TeamServiceError(409, 'SCORING_RESULT_NOT_ELIGIBLE', '当前运行未达到该服务的评分条件');
    const previous = current.run?.conversation && typeof current.run.conversation === 'object' && !Array.isArray(current.run.conversation) ? current.run.conversation : null;
    if (isScenarioRun(current) && runs.has(runId) && !runs.get(runId).settled) throw new TeamServiceError(409, 'SCORING_BUSY', '场景题仍在执行或评分，请稍后重试');
    const previousScoring = previous?.scoring && typeof previous.scoring === 'object' && !Array.isArray(previous.scoring) ? previous.scoring : null;
    const requestHash = crypto.createHash('sha256').update(JSON.stringify([scope, key])).digest('hex');
    if (previousScoring?.requestHash === requestHash && previousScoring.finishedAt) {
      return { runId, attemptId: previousScoring.attemptId, reused: true };
    }
    if (previousScoring && !previousScoring.finishedAt && Number.isFinite(Date.parse(previousScoring.expiresAt)) && Date.parse(previousScoring.expiresAt) > Date.now()) {
      throw new TeamServiceError(409, 'SCORING_BUSY', '对话评分正在进行，请稍后刷新');
    }
    if ((Array.isArray(turns) ? turns : []).some(turn => ['running', 'queued'].includes(turn.status))) throw new TeamServiceError(409, 'CONVERSATION_RUNNING', '追问仍在生成，请结束后再评分');
    const built = buildConversationTranscript(current, turns);
    if (built.rounds < 2 && !isScenarioRun(current)) throw new TeamServiceError(409, 'CONVERSATION_EMPTY', '没有可评分的追问轮');
    if (!built.entries.some(entry => entry.answer.trim())) throw new TeamServiceError(409, 'RUN_NO_OUTPUT', '没有已保存的多轮输出，无法评分');
    const transcript = `以下是一段多轮对话的完整记录（用户与助手逐轮对应）：\n\n${built.transcript}`;
    const pending = scoring.pending(current, null, { conversation: true });
    const attemptId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const conversation = { scores: pending, scoring: {
      version: scoring.version, attemptId, requestHash, startedAt,
      expiresAt: new Date(Date.now() + 660000).toISOString(), finishedAt: null,
    }, markdownSyntax: null, updatedAt: startedAt };
    const claimed = await repository.claimConversation(runId, previousScoring?.attemptId || null, conversation);
    if (!claimed) throw new TeamServiceError(409, 'SCORING_CONFLICT', '运行已变化，请刷新后重试');
    const job = { ...current, question: built.entries.map(entry => `用户（第 ${entry.round} 轮）：${entry.question}`).join('\n\n'),
      partialExecution: current.run?.status !== 'done', answer: transcript, conversationTurns: built.entries,
      run: { ...current.run, scoring: null, moe: undefined, openTest: undefined, details: {} }, scores: pending };
    const options = { attemptId, requestHash, history: [], usageActor: scope, conversation: true };
    void (async () => {
      let latest = conversation;
      const save = async value => {
        latest = { ...conversation, ...value, updatedAt: new Date().toISOString() };
        await repository.updateConversation(runId, attemptId, latest).catch(() => {});
      };
      try {
        await scoring.score(job, async value => {
          await save({ scores: value.scores, scoring: value.scoring, markdownSyntax: value.markdownSyntax });
        }, options);
      } catch (error) {
        console.error('对话评分失败：', error?.stack || error?.message || error);
        const scores = Object.fromEntries(Object.entries(latest.scores || {}).map(([judge, value]) => [judge,
          value && value.status === 'pending' ? { ...value, status: 'failed', error: '对话评分失败，请稍后重评' } : value]));
        await save({ scores, scoring: { ...latest.scoring, finishedAt: new Date().toISOString() }, error: '对话评分失败，请稍后重评' });
      }
    })();
    return { runId, attemptId };
  }

  async function createComparison() {
    throw new TeamServiceError(410, 'COMPARISON_DISABLED', '新建对比测评已停用，历史对比仍可查看');
  }

  async function getComparison(groupId, userId) {
    if (typeof groupId !== 'string' || !/^[a-f0-9]{16,64}$/i.test(groupId)) throw new TeamServiceError(400, 'COMPARISON_ID_INVALID', '对比组 ID 无效');
    if (!repository?.getComparison || !repository?.comparisonReady || !(await repository.comparisonReady())) throw new TeamServiceError(503, 'COMPARISON_STORAGE_NOT_MIGRATED', '对比存储尚未迁移，请先执行 migrations/012_comparison_groups.sql');
    const items = await repository.getComparison(groupId, userId);
    if (!items.length) throw new TeamServiceError(404, 'COMPARISON_NOT_FOUND', '对比组不存在');
    return { groupId, runs: items.map(item => statusFields(item)) };
  }

  async function questionScores(items, userId) {
    if (!repository?.questionScores) throw new TeamServiceError(503, 'SCORING_STORAGE_UNAVAILABLE', '评分记录尚未配置');
    if (!Array.isArray(items) || items.length > 50 || items.some(v => !v || typeof v.id !== 'string' || !v.id || v.id.length > 200 || typeof v.datasetVersion !== 'string' || !v.datasetVersion || v.datasetVersion.length > 200)) throw new TeamServiceError(400, 'INVALID_INPUT', '题目版本参数无效');
    return { items: await repository.questionScores(items, userId) };
  }

  async function assertRunAccess(runId, userId, write = false) {
    if (!repository?.getAccess) throw new TeamServiceError(503, 'RUN_ACCESS_UNAVAILABLE', '运行权限存储尚未配置');
    const access = await repository.getAccess(runId);
    const owned = !!userId && access?.origin !== 'automation' && access?.owner_user_id === String(userId);
    if (!access || (!owned && (write || access.origin !== 'automation'))) throw new TeamServiceError(404, 'NOT_FOUND', '运行不存在');
    return { owned };
  }

  async function availableServiceCapabilities() {
    const current = await getEvaluators();
    const serviceKeys = await getServiceKeys();
    // Physics MoE 通过独立环境配置接入，不在服务设置表中；配置后同样可作为人工单题直接提问。
    const keys = [...new Set([...(Array.isArray(serviceKeys) ? serviceKeys : ACTIVE_SERVICE_KEYS), MOE_SERVICE])].filter(key => !!current[key]);
    return Object.fromEntries(keys.map(key => [key, {
      supportsInputFiles: current[key].supportsInputFiles === true, serviceAddress: current[key].serviceAddress,
    }]));
  }
  async function availableServices() {
    return Object.keys(await availableServiceCapabilities());
  }
  return { start, createRun, createComparison, getComparison, comparisonStorageReady: async () => !!repository?.comparisonReady && await repository.comparisonReady(), rerun, retryFirst, createMissionDailyRun, createMoeSingleRun, createBatchRun, observe, get, list, listHistory, updateHistory, hideAvailable, hideRuns, reply, end, rescore, scoreConversation, reviewRun, aiReview, questionScores, assertRunAccess, recoverQueued, startQueueRecovery, stopQueueRecovery, recoverTimedOutRuns, startTimeoutRecovery, stopTimeoutRecovery, scoringEnabled: !!scoring, scoringAllowed, availableServices, availableServiceCapabilities, concurrencyCaps, runAutomation, beginAutomation, startLegacy };
}
module.exports = { createUnifiedEvaluationService, SERVICE_KEYS };
