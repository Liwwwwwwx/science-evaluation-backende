const crypto = require('node:crypto');
const { TeamServiceError } = require('../errors');
const { createConcurrency } = require('./concurrency');
const { createRunEvents } = require('./unified-evaluation-events');
const { withAnswerArtifacts } = require('./answer-artifacts');
const { statusFields, recoverScoringSnapshot } = require('./run-status');
const { SELF_ITERATION_KEY, scoringAllowedForSelfIteration: scoringAllowed } = require('./self-iteration-evaluator');
const { buildConversationTranscript } = require('./conversation-score');
const { isScenarioRun } = require('../scoring/scenario');
const { hasOutput } = require('../scoring/service');

function createRunScoringService({ repository, scoring, runs, maxQueued, save, send, snapshot, prune }) {
  const scoreConcurrency = createConcurrency({ maxActive: 4, maxPerKey: 4, maxQueued });

  async function scoringTarget(runId, scope, key) {
    if (!scope || typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) throw new TeamServiceError(400, 'IDEMPOTENCY_INVALID', '需要有效的 Idempotency-Key');
    const current = await withAnswerArtifacts(await repository.get(runId));
    if (!current) throw new TeamServiceError(404, 'NOT_FOUND', '运行不存在');
    const requestHash = crypto.createHash('sha256').update(JSON.stringify([scope, key])).digest('hex');
    return { current, requestHash };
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
  async function rescore(runId, { scope, key, judge } = {}) {
    if (!scoring || !repository?.claimScoring) throw new TeamServiceError(503, 'SCORING_UNAVAILABLE', '评分尚未配置');
    const { current, requestHash } = await scoringTarget(runId, scope, key);
    if (isScenarioRun(current)) throw new TeamServiceError(409, 'SCENARIO_CONVERSATION_ONLY', '场景题请使用多轮评分');
    if (current.run?.outputClearedAt) throw new TeamServiceError(409, 'RUN_OUTPUT_CLEARED', '此运行的输出已清除，请查看新一轮运行');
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
    const { current, requestHash } = await scoringTarget(runId, scope, key);
    if (current.run?.outputClearedAt) throw new TeamServiceError(409, 'RUN_OUTPUT_CLEARED', '此运行的输出已清除，请查看新一轮运行');
    if (!['done', 'error', 'cancelled'].includes(current.run?.status) && !['error', 'cancelled'].includes(current.status)) throw new TeamServiceError(409, 'RUN_INCOMPLETE', '运行尚未结束，不能进行对话评分');
    if (!scoringAllowed(current)) throw new TeamServiceError(409, 'SCORING_RESULT_NOT_ELIGIBLE', '当前运行未达到该服务的评分条件');
    const previous = current.run?.conversation && typeof current.run.conversation === 'object' && !Array.isArray(current.run.conversation) ? current.run.conversation : null;
    if (isScenarioRun(current) && runs.has(runId) && !runs.get(runId).settled) throw new TeamServiceError(409, 'SCORING_BUSY', '场景题仍在执行或评分，请稍后重试');
    const previousScoring = previous?.scoring && typeof previous.scoring === 'object' && !Array.isArray(previous.scoring) ? previous.scoring : null;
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

  return { runScoring, rescore, scoreConversation };
}

module.exports = { createRunScoringService };
