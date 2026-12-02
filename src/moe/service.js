'use strict';

const { TeamServiceError } = require('../errors');
const { DOMAINS } = require('../question-bank/domains');
const { extractAttachment } = require('../scoring/attachment-text');
const { normalize: normalizeStandard } = require('../standards/service');
const { localTime } = require('../runs/mission-daily.service');
const { PAGE_SIZE, judgeSummary } = require('./repository');
const { MOE_TEST_SET, MOE_SERVICE, MOE_MODEL, MOE_QUESTION_MAX, DEFAULT_SETTINGS, validateSettings, policyKey, buildRule, resultOf } = require('./policy');
const { buildPreview, parseMapping } = require('./evolution-signals');

const IN_PROGRESS = new Set(['not_run', 'queued', 'running', 'scoring']);
const IN_FLIGHT = 3;
const SCORE_START_RECOVERY_MS = 60 * 60 * 1000;
const MOE_DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;

function batchView(batch) {
  return { id: batch.id, date: batch.date, trigger: batch.trigger, settings: batch.settings, state: batch.state,
    createdAt: batch.createdAt, finishedAt: batch.finishedAt, count: batch.count };
}
function canSeeBatch(batch, userId) {
  return batch && (!batch.actorUserId || batch.actorUserId === userId);
}
function requireRequestKey(key) {
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) throw new TeamServiceError(400, 'MOE_IDEMPOTENCY_INVALID', '需要有效的请求标识');
}
function countOutcomes(items) {
  const counts = { total: items.length, new: 0, retry: 0, passed: 0, below: 0, failed: 0, unscored: 0, cancelled: 0, pending: 0 };
  for (const item of items) {
    counts[item.reason]++;
    if (IN_PROGRESS.has(item.outcome.status)) counts.pending++;
    else counts[item.outcome.status]++;
  }
  return counts;
}

function createMoeService({ repository, questionBank, evaluations, getServiceState, scoringAvailable, standards = null, standardsService = null,
  automatic = false, recover = false, now = () => new Date(), intervalMs = 30000, onError = () => {} }) {
  const local = new Set();
  let ticking = false;
  let timer;
  let lastNightlyDate;
  const evolutionCases = parseMapping(process.env.EVALUATION_MOE_EVOLUTION_CASES);

  async function requireStorage() {
    if (!await repository.ready()) throw new TeamServiceError(503, 'MOE_STORAGE_UNAVAILABLE', '专项存储尚未迁移');
  }

  async function catalog(userId, page, historyPage, includeSingleHistory = false) {
    const storageReady = await repository.ready();
    const base = { storageReady, automaticAvailable: automatic, scoringAvailable: scoringAvailable(), serviceKey: MOE_SERVICE, model: MOE_MODEL,
      testSet: MOE_TEST_SET, maxQuestionLength: MOE_QUESTION_MAX, domains: DOMAINS };
    if (!storageReady) return { ...base, settings: { config: DEFAULT_SETTINGS, version: 0 }, questions: [], total: 0, queued: 0,
      batches: { items: [], hasNext: false }, active: null };
    const settings = await repository.settings();
    const [questions, batches, active, service] = await Promise.all([
      repository.candidates(settings.config), repository.listBatches(historyPage, userId, includeSingleHistory), repository.getActive(), getServiceState(),
    ]);
    const visible = item => !item.actorUserId || item.actorUserId === userId;
    const counts = { new: 0, retry: 0, passed: 0, needs_standard: 0, in_progress: 0, scored: 0 };
    for (const item of questions) counts[item.selection]++;
    const newestFirst = questions.toReversed();
    const next = newestFirst.find(item => item.selection === 'needs_standard');
    return {
      ...base, settings, total: questions.length, active: active ? { id: canSeeBatch(active, userId) ? active.id : null } : null,
      serviceAvailable: Boolean(service.addresses[MOE_SERVICE]),
      queued: counts.new + counts.retry,
      queueBreakdown: questions.every(visible) ? { first: counts.new, retry: counts.retry } : null,
      runningSingles: questions.filter(item => visible(item) && item.selection === 'in_progress').length,
      scoredWithoutThreshold: questions.filter(item => visible(item) && item.selection === 'scored').length,
      awaitingStandards: counts.needs_standard,
      nextStandard: next ? { questionId: next.questionId, datasetVersion: next.datasetVersion } : null,
      questions: newestFirst.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(item => ({
        questionId: item.questionId, datasetVersion: item.datasetVersion, question: item.question, domainKey: item.domainKey,
        standardId: item.standardId, taskType: item.standard?.taskType || null,
        inBatch: Boolean(item.inBatch && canSeeBatch(active, userId)),
        selection: visible(item) ? item.selection : null,
        outcome: visible(item) && item.outcome ? { ...item.outcome, timing: item.timing } : null,
        latest: visible(item) ? item.latest || null : null,
        scored: visible(item) ? item.scored || null : null,
        history: visible(item) ? item.history || [] : [],
        timing: visible(item) ? item.timing || null : null,
      })),
      [includeSingleHistory ? 'records' : 'batches']: { items: batches.items.map(record => record.trigger === 'single' ? record : batchView(record)), hasNext: batches.hasNext },
    };
  }

  async function importQuestions(input) {
    await requireStorage();
    if (!Array.isArray(input?.items) || input.items.length < 1 || input.items.length > 100) {
      throw new TeamServiceError(400, 'MOE_IMPORT_INVALID', '一次需要上传 1 至 100 道题');
    }
    const items = input.items.map(item => ({
      question: item?.question,
      ...(item?.domainKey ? { domainKey: item.domainKey } : { serviceKey: MOE_SERVICE }),
      applicableServices: [MOE_SERVICE],
    }));
    return questionBank.import({ items }, { moe: true });
  }

  async function readDocument(input) {
    if (typeof input?.content !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.content) || input.content.length % 4 !== 0) {
      throw new TeamServiceError(400, 'MOE_DOCUMENT_INVALID', '请上传有效的 Word（.docx）或 PDF 文档');
    }
    const body = Buffer.from(input.content, 'base64');
    if (!body.length) throw new TeamServiceError(400, 'MOE_DOCUMENT_INVALID', '文档内容为空');
    const extracted = await extractAttachment({ filename: input.filename, body, maxBytes: MOE_DOCUMENT_MAX_BYTES });
    if (extracted.text.length < 200) throw new TeamServiceError(400, 'MOE_DOCUMENT_TOO_SHORT', '文档正文过短，未识别到可用的题目和验收标准');
    if (extracted.text.length > 200000) throw new TeamServiceError(413, 'MOE_DOCUMENT_TOO_LONG', '文档正文超过 20 万字符，请拆分后再上传');
    return extracted;
  }

  async function extractDocument(input) {
    await requireStorage();
    if (!standardsService?.extractDocument) throw new TeamServiceError(503, 'MOE_DOCUMENT_EXTRACT_UNAVAILABLE', '文档识别模型尚未配置');
    const document = await readDocument(input);
    return standardsService.extractDocument({ filename: document.filename, text: document.text });
  }

  async function importDocument(input, userId) {
    await requireStorage();
    if (!standardsService?.extractDocument || !standards) throw new TeamServiceError(503, 'MOE_DOCUMENT_IMPORT_UNAVAILABLE', '文档导入所需的标准服务尚未配置');
    if (!Array.isArray(input?.items) || input.items.length < 1 || input.items.length > 20) {
      throw new TeamServiceError(400, 'MOE_DOCUMENT_ITEMS_INVALID', '一次需要导入 1 至 20 个案例');
    }
    const document = await readDocument(input);
    const prepared = input.items.map((item, index) => {
      const domainKey = typeof item?.domainKey === 'string' ? item.domainKey : '';
      if (!Object.hasOwn(DOMAINS, domainKey)) throw new TeamServiceError(400, 'MOE_DOCUMENT_DOMAIN_INVALID', `第 ${index + 1} 个案例的领域无效`);
      const question = typeof item?.question === 'string' ? item.question.trim() : '';
      if (question.length < 8 || question.length > MOE_QUESTION_MAX) throw new TeamServiceError(400, 'MOE_DOCUMENT_QUESTION_INVALID', `第 ${index + 1} 个案例的题面需为 8 至 ${MOE_QUESTION_MAX} 字符`);
      if (!item?.standard || typeof item.standard !== 'object' || Array.isArray(item.standard)) throw new TeamServiceError(400, 'MOE_DOCUMENT_STANDARD_INVALID', `第 ${index + 1} 个案例缺少评分标准`);
      let content;
      try {
        content = normalizeStandard({ ...item.standard, domain: DOMAINS[domainKey] }, question, { reference: document.text });
      } catch {
        throw new TeamServiceError(400, 'MOE_DOCUMENT_STANDARD_INVALID', `第 ${index + 1} 个案例的准则未通过校验，请检查题面与准则来源`);
      }
      return { domainKey, question, content };
    });
    const imported = await questionBank.import({ items: prepared.map(item => ({ domainKey: item.domainKey, question: item.question })) }, { moe: true });
    const savedStandards = [];
    const failures = [];
    for (const [index, item] of imported.items.entries()) {
      const source = prepared[index];
      try {
        const saved = await standards.save({
          questionId: item.id, datasetVersion: item.datasetVersion, question: item.question,
          content: source.content, model: typeof input.model === 'string' ? input.model.slice(0, 120) : null,
        }, String(userId || 'moe-import'), { reference: document.text });
        savedStandards.push({ questionId: item.id, datasetVersion: item.datasetVersion, standardId: saved.id, state: saved.state });
      } catch (error) {
        failures.push({ questionId: item.id, message: error.message || '标准保存失败' });
      }
    }
    return { items: imported.items, standards: savedStandards, ...(failures.length ? { failures } : {}) };
  }

  async function saveSettings(input, userId) {
    await requireStorage();
    if (!Number.isInteger(input?.version) || input.version < 0) throw new TeamServiceError(400, 'MOE_SETTINGS_INVALID', '专项配置版本无效');
    return repository.saveSettings(validateSettings(input.config), input.version, userId);
  }

  async function create({ trigger, date, actorUserId, key, expectedVersion }) {
    if (!scoringAvailable()) throw new TeamServiceError(503, 'MOE_SCORING_UNAVAILABLE', '专项评分模型尚未配置');
    const { addresses } = await getServiceState();
    return repository.createBatch({ date, trigger, actorUserId, key, expectedVersion, serviceAddress: addresses[MOE_SERVICE] });
  }

  async function launch(userId, key) {
    await requireStorage();
    requireRequestKey(key);
    const { batch, reused } = await create({ trigger: 'manual', date: localTime(now()).date, actorUserId: userId, key });
    if (batch.state === 'active' && !reused) {
      local.add(batch.id);
      void tick().catch(onError);
    }
    return { batchId: batch.id, state: batch.state, reused };
  }

  async function launchSingle(userId, key, input) {
    requireRequestKey(key);
    const target = { questionId: input?.questionId, datasetVersion: input?.datasetVersion };
    if (!Object.values(target).every(value => typeof value === 'string' && value.trim() && value.length <= 200)) {
      throw new TeamServiceError(400, 'MOE_QUESTION_INVALID', '请选择一道专项题目及其版本');
    }
    await requireStorage();
    return evaluations.createMoeSingleRun(target, { userId, key, prepare: async () => {
      const { config, version } = await repository.settings();
      const [item] = await repository.candidates(config, undefined, target);
      if (!item) throw new TeamServiceError(404, 'MOE_QUESTION_NOT_FOUND', '这道题或所选版本已不在专项题库');
      if (!item.standardId) throw new TeamServiceError(409, 'MOE_RUBRIC_REQUIRED', '请先确认这道题的评分细则');
      if (!scoringAvailable()) throw new TeamServiceError(503, 'MOE_SCORING_UNAVAILABLE', '专项评分模型尚未配置');
      const expectedAddress = (await getServiceState()).addresses[MOE_SERVICE];
      if (!expectedAddress) throw new TeamServiceError(503, 'MOE_SERVICE_UNAVAILABLE', 'Physics MoE 尚未配置');
      return { question: item.question, expectedAddress, ruleSnapshot: buildRule(config, version),
        moe: { kind: 'single', policyKey: policyKey(config), standardId: item.standardId, standard: item.standard, requireCritical: config.requireCritical } };
    } });
  }

  async function detail(id, userId) {
    await requireStorage();
    const batch = await repository.getBatch(id);
    if (!canSeeBatch(batch, userId)) throw new TeamServiceError(404, 'MOE_BATCH_NOT_FOUND', '找不到这轮专项测评');
    const items = (await repository.items(batch.id)).map(item => ({
      questionId: item.questionId, datasetVersion: item.datasetVersion, question: item.question, standardId: item.standardId,
      taskType: item.standard?.taskType || null,
      reason: item.reason, previousScore: ['passed', 'below'].includes(item.previousOutcome?.status) ? item.previousOutcome.score : null,
      judges: item.run ? judgeSummary(item.run.scores) : null,
      outcome: {
        ...(item.run ? { ...resultOf(item.run, batch.settings.config), runId: item.run.runId } : item.outcome || { ...resultOf(item.run, batch.settings.config), runId: null }),
        timing: item.run?.timing ?? null,
      },
    }));
    return { ...batchView(batch), items, counts: countOutcomes(items) };
  }

  async function signalPreview(id, userId) {
    const batch = await detail(id, userId);
    return buildPreview({ batch, items: batch.items, mapping: evolutionCases });
  }

  async function questionSignalPreview(questionId, datasetVersion) {
    await requireStorage();
    const config = (await repository.settings()).config;
    const item = await repository.candidate(config, { questionId, datasetVersion });
    if (!item) throw new TeamServiceError(404, 'MOE_QUESTION_NOT_FOUND', '题目不存在或没有确认细则');
    const outcome = item.scored?.outcome || item.outcome;
    if (!outcome) return { batchId: null, date: localTime(now()).date, mappingReady: false, note: '该题还没有可用的评分结果。', items: [] };
    const runId = outcome.runId || item.scored?.runId || null;
    const run = runId ? await evaluations.get(runId) : null;
    const batch = run?.batchId ? await repository.getBatch(run.batchId) : null;
    const signalBatch = batch || {
      id: runId || questionId,
      date: run?.startedAt ? localTime(new Date(run.startedAt)).date : localTime(now()).date,
      trigger: 'manual',
      settings: { config: run?.run?.ruleSnapshot?.config || config },
    };
    if (outcome.status !== 'below') {
      return { batchId: signalBatch.id, date: signalBatch.date, mappingReady: false, note: '该题当前不是未达标，不需要训练建议。', items: [] };
    }
    const signalItem = { questionId: item.questionId, datasetVersion: item.datasetVersion, question: item.question,
      taskType: item.taskType, standardId: item.standardId, outcome: { ...outcome, runId } };
    return buildPreview({ batch: signalBatch, items: [signalItem], mapping: evolutionCases });
  }

  async function processBatch(batch) {
    const pending = (await repository.items(batch.id)).filter(item => !item.outcome);
    const targetChanged = batch.policyKey !== policyKey(batch.settings.config);
    let inFlight = 0;
    const waiting = [];
    for (const item of pending) {
      if (targetChanged && (!item.run || item.run.status === 'queued')) {
        await repository.settleItem(batch.id, item.position, { status: 'failed', score: null, reason: '该批次的答题服务已切换，题目将从新批次重跑', runId: item.run?.runId || null });
        continue;
      }
      if (!item.run) { waiting.push(item); continue; }
      let run = item.run;
      if (run.status === 'scoring' && (Date.parse(run.scoringExpiresAt) || Date.parse(run.updatedAt) + SCORE_START_RECOVERY_MS) <= now().getTime()) {
        const saved = await evaluations.get(run.runId);
        // 已保存的评分租约过期，允许收尾本批次。仍在本进程排队的评分继续等待。
        run = { ...saved, executionStatus: saved.run?.status };
        if (run.status === 'scoring' && !saved.run?.scoring && saved.recoveryState === 'snapshot_only') {
          run.status = 'done';
          run.scoreError = '评分启动前中断，下一轮将重新测评';
        }
      }
      const outcome = resultOf(run, batch.settings.config);
      if (IN_PROGRESS.has(outcome.status)) { inFlight++; continue; }
      const previous = item.previousOutcome;
      const repeatCount = outcome.status === 'below' && outcome.issueId
        ? previous?.status === 'below' && previous.issueId === outcome.issueId ? (previous.repeatCount || 1) + 1 : 1 : 0;
      await repository.settleItem(batch.id, item.position, { ...outcome, runId: item.run.runId, repeatCount });
    }
    const width = Math.max(0, IN_FLIGHT - inFlight);
    if (waiting.length && !scoringAvailable()) {
      for (const item of waiting) await repository.settleItem(batch.id, item.position, { status: 'unscored', score: null, reason: '专项评分模型暂不可用', runId: null });
    } else if (width && waiting.length) {
      const ruleSnapshot = buildRule(batch.settings.config, batch.settings.version);
      await Promise.all(waiting.slice(0, width).map(async item => {
        try {
          await evaluations.createBatchRun({
            serviceKey: MOE_SERVICE, sourceType: 'fixed', batchId: batch.id, ownerUserId: batch.actorUserId,
            questionId: item.questionId, datasetVersion: item.datasetVersion, question: item.question,
          }, {
            key: `moe:${batch.id}:${item.position}`, expectedAddress: batch.serviceAddress, ruleSnapshot,
            moe: { standardId: item.standardId, standard: item.standard, requireCritical: batch.settings.config.requireCritical },
          });
        } catch (error) {
          if (error.status >= 400 && error.status < 500 && error.status !== 429) {
            await repository.settleItem(batch.id, item.position, { status: 'failed', score: null, reason: error.message, runId: null });
          } else if (error.status !== 429) onError();
        }
      }));
    }
    if (await repository.complete(batch.id)) local.delete(batch.id);
  }

  async function tick() {
    if (ticking || (!automatic && !recover && local.size === 0)) return;
    ticking = true;
    try {
      if (!await repository.ready()) return;
      const active = await repository.getActive();
      if (active) {
        if (recover || local.has(active.id)) await processBatch(active);
        return;
      }
      local.clear();
      if (!automatic || !scoringAvailable()) return;
      const current = await repository.settings();
      const { nightly, time } = current.config;
      const clock = localTime(now());
      const [hour, minute] = time.split(':').map(Number);
      const start = hour * 60 + minute;
      if (!nightly || clock.minute < start || lastNightlyDate === clock.date) return;
      try {
        const { batch, reused } = await create({ trigger: 'nightly', date: clock.date, expectedVersion: current.version });
        lastNightlyDate = clock.date;
        if (!reused && batch.state === 'active') {
          local.add(batch.id);
          await processBatch(batch);
        }
      } catch (error) {
        if (!['MOE_BATCH_ACTIVE', 'MOE_SETTINGS_CHANGED', 'MOE_SERVICE_UNAVAILABLE'].includes(error.code)) throw error;
      }
    } finally { ticking = false; }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => void tick().catch(onError), intervalMs);
    timer.unref();
    void tick().catch(onError);
  }
  function stop() { clearInterval(timer); timer = null; }

  return { catalog, importQuestions, extractDocument, importDocument, saveSettings, launch, launchSingle, detail, signalPreview, questionSignalPreview, start, stop, tick };
}

module.exports = { createMoeService };
