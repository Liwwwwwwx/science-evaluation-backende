const fs = require('node:fs');
const path = require('node:path');
const { TeamServiceError } = require('../errors');
const { ADVANCED_RESEARCH_GATEWAY } = require('./service-address');
const { fixedMaterial, describeChange, parseMaterialQuestion, applyChange, verifyMaterial } = require('./material-followup');
const { withAnswerArtifacts } = require('./answer-artifacts');
const { scoreView } = require('../scoring/score-view');
const { attachmentIds, resolveInputFiles } = require('../input-files/store');

const fail = (status, message) => new TeamServiceError(status, 'RESEARCH_FOLLOWUP_UNAVAILABLE', message);
const MAX_HISTORY_CHARS = 60000;
const STOPPED = '已停止生成，可以重新生成。';
const INTERRUPTED = '上一次追问已中断，可以重新生成。';
// 早期版本写入的提示保持可读，读取时统一成当前说法。
const LEGACY_MESSAGES = new Map([
  ['已手动终止本轮追问，可以重试。', STOPPED],
  ['上一次追问已中断，可以重新发送。', INTERRUPTED],
]);
// 仅列出已用原服务验证过的人工追问协议；自动运行不进入此模块。
const FOLLOWUP_FORMATS = new Map([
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
  return FOLLOWUP_FORMATS.has(run.serviceKey) && run.origin === 'manual' && !run.batchId &&
    (run.serviceKey !== 'new-material' || Boolean(fixedMaterial(run.run?.details))) &&
    run.status === 'done' && run.run?.status === 'done' && !run.run.outputClearedAt;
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
    .map(({ name, url, size, source }) => ({ name, url, size, source })) };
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

// 与本地同题对比一样，文件归单个后端实例管理。浏览器断开不会取消上游任务。
function createResearchTurns({ directory, getEvaluator, inputFiles, maxActive = 2 }) {
  const active = new Map();
  const file = id => path.join(directory, id + '.json');
  function save(id, turns) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = file(id);
    fs.writeFileSync(target + '.tmp', JSON.stringify(turns), { mode: 0o600 });
    fs.renameSync(target + '.tmp', target);
  }
  function load(id) {
    let rows;
    try { rows = JSON.parse(fs.readFileSync(file(id), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    if (!active.has(id)) {
      let changed = false;
      for (const row of rows) {
        if (row.status !== 'running') continue;
        row.status = 'failed'; row.error = INTERRUPTED; changed = true;
      }
      if (changed) save(id, rows);
    }
    return rows;
  }
  function makeLive() {
    const live = { raw: '', details: null, cancel: null, stopped: false };
    live.done = new Promise(resolve => { live.resolve = resolve; });
    return live;
  }
  function findTurn(rows, turnId) {
    const index = rows.findIndex(row => row.id === turnId);
    if (index < 0) throw fail(404, '没有这条追问记录');
    return { index, turn: rows[index] };
  }
  function view(turns, live) {
    return turns.map(({ id, question, answer, status, error, files, artifactDetails, materialConditions, materialConditionsSent }) => ({
      id, question, answer, status,
      error: typeof error === 'string' ? LEGACY_MESSAGES.get(error) || error : error,
      ...(live && status === 'running' ? runningView(live) : {}),
      ...(files?.length ? { files } : {}),
      ...(artifactDetails?.artifacts?.length ? { artifacts: artifactDetails.artifacts } : {}),
      // 已完成的旧轮次也通过了生成快照校验，可以展示当时发送的条件。
      ...(materialConditions && (materialConditionsSent || status === 'done') ? { sentMaterialConditions: {
        target_formula: materialConditions.target_formula, max_candidates: materialConditions.max_candidates,
      } } : {}),
    }));
  }
  function runningView({ raw, details }) {
    const events = details?.displayEvents || [];
    const team = events.findLast(event => event.type === 'display.team_output' && (event.content || event.delta));
    const step = events.findLast(event => event.type === 'display.process.step' && event.title);
    const progress = step?.title || details?.progress?.at(-1)?.text;
    return {
      answer: visibleAnswer(raw || team?.content || team?.delta, details, true),
      ...(typeof progress === 'string' && progress.trim() ? { progress: progress.trim().slice(0, 240) } : {}),
    };
  }
  function checkService(run, evaluator) {
    if (!run.run.serviceAddress || run.run.serviceAddressSource === 'configuration' ||
        evaluator?.serviceAddress !== run.run.serviceAddress ||
        (run.serviceKey === 'advanced_research' && evaluator.serviceAddress !== ADVANCED_RESEARCH_GATEWAY)) throw fail(409, '原服务入口不可用或已变更，无法继续追问');
  }
  // 只把首轮和当前位置之前的成功轮次交给下游，失败或已删除的轮次不进入上下文。
  function buildHistory(run, rows, end, question = '') {
    const details = run.run.details;
    if (materialExecutionFailed(run.serviceKey, details)) throw fail(409, '首轮材料生成失败，无法继续追问');
    if (run.answerTruncated || details?.truncated) throw fail(409, '首轮记录已截断，无法完整还原上下文');
    const firstAnswer = visibleAnswer(run.answer, details);
    if (!firstAnswer) throw fail(409, '首轮没有可用的回答正文');
    const history = [{ role: 'user', content: effectiveQuestion(run.question, details) }, { role: 'assistant', content: firstAnswer }];
    for (const row of rows.slice(0, end)) {
      if (row.status === 'done') history.push({ role: 'user', content: row.effectiveQuestion || row.question }, { role: 'assistant', content: row.answer });
    }
    if (history.reduce((total, item) => total + item.content.length, question.length) > MAX_HISTORY_CHARS) throw fail(409, '对话内容超过本地追问长度上限');
    return history;
  }
  async function execute(evaluator, run, rows, turn, history, userId, live) {
    try {
      const format = FOLLOWUP_FORMATS.get(run.serviceKey);
      if (format === 'retrieval') {
        turn.answer = await evaluator.answerFollowup(turn.question, history);
        if (live.stopped) throw Error(STOPPED);
      } else {
        const body = { question: turn.question };
        if (turn.files?.length) body.inputFileMetadata = () => inputFiles.delivery(userId, turn.files);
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
              try { save(run.runId, rows); } catch { console.error('单题追问发送记录保存失败'); }
            },
          } : {}),
        });
        turn.taskId = started.run.id;
        live.cancel = started.cancel;
        if (live.stopped) { try { started.cancel?.(); } catch {} throw Error(STOPPED); }
        const result = await started.completion;
        if (live.stopped) throw Error(STOPPED);
        turn.artifactDetails = await turnArtifactDetails(run, turn, result, live.raw);
        if (result.status === 'awaiting_snapshot') throw Error('上游任务尚未确认完成，本轮未计入后续上下文');
        if (result.status !== 'done') throw Error(result.error || '被测服务未完成本轮回答');
        if (materialExecutionFailed(run.serviceKey, result.details)) throw Error('新材料 RSI 报告本轮生成失败，未计入后续上下文');
        if (format === 'material') verifyMaterial(result.details, turn.taskId, turn.materialConditions);
        turn.answer = visibleAnswer(live.raw, result.details);
        if (!turn.answer) throw Error('被测服务没有返回可用正文');
        turn.effectiveQuestion = effectiveQuestion(turn.question, result.details);
      }
      if (live.stopped) throw Error(STOPPED);
      turn.status = 'done';
    } catch (error) {
      // 手动终止时保留已经生成的部分正文，方便顺着已有内容继续追问。
      if (live.stopped && !turn.answer) {
        const partial = visibleAnswer(live.raw, live.details, true);
        if (partial) turn.answer = partial;
      }
      turn.status = 'failed';
      turn.error = live.stopped ? STOPPED : error.message || '被测服务请求失败';
    } finally {
      try { save(run.runId, rows); } finally { active.delete(run.runId); live.resolve(); }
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
    const evaluator = await getEvaluator(run.serviceKey);
    const ids = attachmentIds(input.attachmentIds);
    const id = run.runId;
    const rows = load(id);
    const existing = rows.find(row => row.id === key);
    if (existing) {
      if (existing.question !== question || existing.after !== input.after ||
          JSON.stringify(existing.files?.map(file => file.id) || []) !== JSON.stringify(ids)) throw fail(409, '同一请求标识已用于其他追问');
      return view(rows, active.get(id));
    }
    if (active.has(id) || rows.length !== input.after) throw fail(409, '追问记录已更新，请刷新后再发');
    if (active.size >= maxActive) throw fail(429, '正在处理其他追问，请稍后再试');
    checkService(run, evaluator);
    const details = run.run.details;
    const history = buildHistory(run, rows, rows.length, question);
    const turn = { id: key, after: input.after, question, status: 'running', answer: '' };
    if (ids.length) turn.files = resolveInputFiles(inputFiles, userId, run.serviceKey, evaluator, ids);
    if (material) {
      const previous = rows.findLast(row => row.status === 'done')?.materialConditions || fixedMaterial(details);
      turn.materialConditions = applyChange(previous, hasFields ? input.materialChange : parseMaterialQuestion(question));
    }
    rows.push(turn);
    save(id, rows);
    const live = makeLive();
    active.set(id, live);
    void execute(evaluator, run, rows, turn, history, userId, live).catch(() => console.error('单题追问结果保存失败'));
    return view(rows, active.get(id));
  }
  async function stop(run, turnId) {
    if (!isResearchResult(run)) throw fail(409, '本次运行不支持人工追问');
    const rows = load(run.runId);
    const { turn } = findTurn(rows, turnId);
    if (turn.status !== 'running') return view(rows, active.get(run.runId));
    const live = active.get(run.runId);
    if (live) {
      live.stopped = true;
      try { live.cancel?.(); } catch {}
      await Promise.race([live.done, new Promise(resolve => setTimeout(resolve, 1500))]);
    }
    const current = load(run.runId);
    const target = current.find(row => row.id === turnId);
    if (target?.status === 'running') {
      target.status = 'failed'; target.error = STOPPED;
      save(run.runId, current);
    }
    return view(current, active.get(run.runId));
  }
  async function retry(run, turnId, userId) {
    if (!isResearchResult(run)) throw fail(409, '本次运行不支持人工追问');
    const rows = load(run.runId);
    const { index, turn } = findTurn(rows, turnId);
    if (turn.status !== 'failed') throw fail(409, '只有失败或已中断的追问可以重试');
    if (active.has(run.runId)) throw fail(409, '上一条追问仍在处理中，请稍后再试');
    if (active.size >= maxActive) throw fail(429, '正在处理其他追问，请稍后再试');
    const evaluator = await getEvaluator(run.serviceKey);
    checkService(run, evaluator);
    const history = buildHistory(run, rows, index, turn.question);
    delete turn.artifactDetails; delete turn.effectiveQuestion; delete turn.error; delete turn.progress; delete turn.materialConditionsSent;
    turn.answer = ''; turn.status = 'running';
    save(run.runId, rows);
    const live = makeLive();
    active.set(run.runId, live);
    void execute(evaluator, run, rows, turn, history, userId, live).catch(() => console.error('单题追问结果保存失败'));
    return view(rows, live);
  }
  function remove(run, turnId) {
    if (!isResearchResult(run)) throw fail(409, '本次运行不支持人工追问');
    const rows = load(run.runId);
    const { index, turn } = findTurn(rows, turnId);
    if (turn.status === 'running') throw fail(409, '请先终止本轮追问再删除');
    rows.splice(index, 1);
    save(run.runId, rows);
    return view(rows, active.get(run.runId));
  }
  function artifactSnapshot(run, round) {
    const turn = load(run.runId)[round - 2];
    if (!turn?.artifactDetails) throw new TeamServiceError(404, 'ARTIFACT_NOT_FOUND', '本轮文件不存在');
    return { serviceKey: run.serviceKey, nativeRunId: turn.taskId,
      run: { serviceAddress: run.run.serviceAddress, serviceAddressSource: run.run.serviceAddressSource, details: turn.artifactDetails } };
  }
  return { get: id => view(load(id), active.get(id)), start, stop, retry, remove, artifactSnapshot };
}
module.exports = { createResearchTurns, isResearchResult };
