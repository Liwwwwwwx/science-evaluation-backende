'use strict';

const { TeamServiceError } = require('../errors');
const { DOMAINS } = require('../question-bank/domains');
const { extractAttachment } = require('../scoring/attachment-text');
const { normalize: normalizeStandard } = require('../standards/service');
const { localTime } = require('../runs/mission-daily.service');
const { PAGE_SIZE, judgeSummary } = require('./repository');
const { MOE_TEST_SET, MOE_SERVICE, MOE_MODEL, MOE_QUESTION_MAX, DEFAULT_SETTINGS, validateSettings, policyKey, buildRule, resultOf } = require('./policy');
const { createApprovals } = require('./approvals');
const { buildPreview, buildSignal, parseMapping, parseAcceptance, eventIdOf } = require('./evolution-signals');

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
  automatic = false, recover = false, now = () => new Date(), intervalMs = 30000, onError = () => {}, evolution = {} }) {
  const local = new Set();
  let ticking = false;
  let timer;
  let lastNightlyDate;
  const evolutionCases = parseMapping(process.env.EVALUATION_MOE_EVOLUTION_CASES);
  const evolutionUrl = typeof evolution.url === 'string' ? evolution.url.trim().replace(/\/+$/, '') : '';
  const evolutionKey = typeof evolution.key === 'string' ? evolution.key.trim() : '';
  const evolutionAdminKey = typeof evolution.adminKey === 'string' ? evolution.adminKey.trim() : '';
  const evolutionFetch = typeof evolution.fetch === 'function' ? evolution.fetch : global.fetch;
  const evolutionConfigured = Boolean(evolutionUrl && evolutionKey && typeof evolutionFetch === 'function');
  const evolutionAdminConfigured = Boolean(evolutionUrl && evolutionAdminKey && typeof evolutionFetch === 'function');
  let evolutionCatalogCache = null;
  let evolutionSyncing = false;

  async function requireStorage() {
    if (!await repository.ready()) throw new TeamServiceError(503, 'MOE_STORAGE_UNAVAILABLE', '专项存储尚未迁移');
  }

  function publicMapping(target) {
    if (!target || (!target.caseId && !target.expertRef && !target.kind && !target.acceptance && !target.rationale)) return null;
    return { caseId: target.caseId || '', expertRef: target.expertRef || '', kind: target.kind || '',
      acceptance: target.acceptance || null, rationale: target.rationale || '' };
  }

  // 题目映射以数据库为准，未配置的题回落到环境变量。
  async function effectiveMapping(questionIds) {
    const mapping = { ...evolutionCases };
    if (questionIds.length && typeof repository.evolutionCasesReady === 'function') {
      try {
        if (await repository.evolutionCasesReady()) {
          for (const row of await repository.evolutionCasesMapping(questionIds)) {
            mapping[row.question_id] = {
              caseId: row.case_id || '', expertRef: row.expert_ref || '', kind: row.kind || '', submitted: false,
              acceptance: row.acceptance && Object.keys(row.acceptance).length ? row.acceptance : null,
              rationale: row.rationale || '',
            };
          }
        }
      } catch { /* 映射表不可用时只使用环境变量。 */ }
    }
    return mapping;
  }

  async function decorateSignals(preview) {
    const eventIds = preview.items.map(item => item.payload.event_id).filter(Boolean);
    let rows = [];
    if (eventIds.length && typeof repository.evolutionReady === 'function') {
      try {
        if (await repository.evolutionReady()) rows = await repository.evolutionProposals(eventIds);
      } catch { rows = []; }
    }
    const byEvent = new Map(rows.map(row => [row.event_id, row]));
    return { ...preview, configured: evolutionConfigured, items: preview.items.map(item => {
      const row = byEvent.get(item.payload.event_id);
      return { ...item, submission: row ? { proposalId: row.proposal_id, status: row.status, submittedAt: row.created_at } : null };
    }) };
  }

  function withPublicMapping(preview, mapping) {
    return { ...preview, items: preview.items.map(item => ({ ...item, mapping: publicMapping(mapping[item.questionId]) })) };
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
    const mapping = await effectiveMapping(batch.items.map(item => item.questionId));
    return decorateSignals(withPublicMapping(buildPreview({ batch, items: batch.items, mapping }), mapping));
  }

  async function questionSignalPreview(questionId, datasetVersion) {
    await requireStorage();
    const config = (await repository.settings()).config;
    const item = await repository.candidate(config, { questionId, datasetVersion });
    if (!item) throw new TeamServiceError(404, 'MOE_QUESTION_NOT_FOUND', '题目不存在或没有确认细则');
    const outcome = item.scored?.outcome || item.outcome;
    if (!outcome) return decorateSignals({ batchId: null, date: localTime(now()).date, mappingReady: false, note: '该题还没有可用的评分结果。', items: [] });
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
      return decorateSignals({ batchId: signalBatch.id, date: signalBatch.date, mappingReady: false, note: '该题当前不是未达标，不需要训练建议。', items: [] });
    }
    const signalItem = { questionId: item.questionId, datasetVersion: item.datasetVersion, question: item.question,
      taskType: item.taskType, standardId: item.standardId, standard: item.standard || null, outcome: { ...outcome, runId } };
    const mapping = await effectiveMapping([questionId]);
    return decorateSignals(withPublicMapping(buildPreview({ batch: signalBatch, items: [signalItem], mapping }), mapping));
  }

  async function submitSignal(questionId, datasetVersion, userId, { resend = false, rationale = '' } = {}) {
    await requireStorage();
    if (!evolutionConfigured) throw new TeamServiceError(503, 'MOE_EVOLUTION_UNAVAILABLE', '训练通知尚未配置');
    if (typeof questionId !== 'string' || !questionId || questionId.length > 200 || typeof datasetVersion !== 'string' || !datasetVersion || datasetVersion.length > 200) {
      throw new TeamServiceError(400, 'MOE_SIGNAL_INVALID', '请选择有效的专项题目');
    }
    if (typeof repository.evolutionReady !== 'function' || !await repository.evolutionReady()) {
      throw new TeamServiceError(503, 'MOE_EVOLUTION_STORAGE_UNAVAILABLE', '训练提案存储尚未迁移');
    }
    const config = (await repository.settings()).config;
    const item = await repository.candidate(config, { questionId, datasetVersion });
    if (!item) throw new TeamServiceError(404, 'MOE_QUESTION_NOT_FOUND', '题目不存在或没有确认细则');
    const outcome = item.scored?.outcome || item.outcome;
    if (!outcome || outcome.status !== 'below') throw new TeamServiceError(409, 'MOE_EVOLUTION_NOT_BELOW', '只有未达标的题目可以发送训练建议');
    const mapping = await effectiveMapping([questionId]);
    const target = mapping[questionId];
    if (target?.kind === 'model_quality') throw new TeamServiceError(409, 'MOE_EVOLUTION_KIND_UNSUPPORTED', '当前只支持新增专家；微调需要先配置平台算例映射');
    const runId = outcome.runId || item.scored?.runId || null;
    const run = runId ? await evaluations.get(runId) : null;
    const batch = run?.batchId ? await repository.getBatch(run.batchId) : null;
    const signalBatch = batch || {
      id: runId || questionId,
      date: run?.startedAt ? localTime(new Date(run.startedAt)).date : localTime(now()).date,
      trigger: 'manual',
      settings: { config: run?.run?.ruleSnapshot?.config || config },
    };
    const signalItem = { questionId: item.questionId, datasetVersion: item.datasetVersion, question: item.question,
      taskType: item.taskType, standardId: item.standardId, standard: item.standard || null, outcome: { ...outcome, runId } };
    const customRationale = (typeof rationale === 'string' ? rationale.trim() : '') || (typeof target?.rationale === 'string' ? target.rationale.trim() : '');
    if (customRationale && (customRationale.length < 8 || customRationale.length > 2000)) {
      throw new TeamServiceError(400, 'MOE_EVOLUTION_RATIONALE_INVALID', '训练需求正文需为 8 至 2000 字符');
    }
    const signal = buildSignal({ batch: signalBatch, item: signalItem, mapping });
    if (!signal) throw new TeamServiceError(409, 'MOE_EVOLUTION_NOT_BELOW', '只有未达标的题目可以发送训练建议');
    signal.payload.kind = 'new_physics';
    if (customRationale) signal.payload.rationale = customRationale;
    if (resend) {
      const events = await repository.evolutionProposalEvents(questionId);
      signal.payload.event_id = eventIdOf(signalBatch.id, questionId, events.length);
    }
    const existing = (await repository.evolutionProposals([signal.payload.event_id]))[0];
    if (existing) return { proposalId: existing.proposal_id, state: existing.status, reused: true };
    let response;
    try {
      response = await evolutionFetch(`${evolutionUrl}/evolution/signals`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${evolutionKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(signal.payload),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new TeamServiceError(502, 'MOE_EVOLUTION_UNREACHABLE', '无法连接 Physics MoE RSI，请稍后重试');
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const detail = typeof data?.detail === 'string' ? data.detail : typeof data?.message === 'string' ? data.message : `HTTP ${response.status}`;
      throw new TeamServiceError(502, 'MOE_EVOLUTION_REJECTED', `训练通知提交失败：${detail}`);
    }
    if (typeof data.proposal_id !== 'string' || !data.proposal_id) throw new TeamServiceError(502, 'MOE_EVOLUTION_REJECTED', '训练通知返回缺少提案编号');
    const saved = await repository.saveEvolutionProposal({
      eventId: signal.payload.event_id, questionId: item.questionId, datasetVersion: item.datasetVersion,
      batchId: batch?.id || null, kind: signal.payload.kind, proposalId: data.proposal_id,
      status: typeof data.status === 'string' ? data.status : 'submitted', submittedBy: userId,
    });
    return { proposalId: saved.proposal_id, state: saved.status, reused: false };
  }

  async function evolutionCatalog() {
    if (!evolutionAdminConfigured) throw new TeamServiceError(503, 'MOE_EVOLUTION_ADMIN_UNAVAILABLE', '平台目录查询尚未配置');
    const nowMs = now().getTime();
    if (evolutionCatalogCache && nowMs - evolutionCatalogCache.at < 5 * 60 * 1000) return evolutionCatalogCache.value;
    let response;
    try {
      response = await evolutionFetch(`${evolutionUrl}/evolution/proposal-options`, {
        headers: { 'X-MoE-Evolution-Key': evolutionAdminKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
    } catch { throw new TeamServiceError(502, 'MOE_EVOLUTION_UNREACHABLE', '无法连接 Physics MoE RSI，请稍后重试'); }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new TeamServiceError(502, 'MOE_EVOLUTION_CATALOG_FAILED', '平台目录读取失败');
    const experts = Array.isArray(data.experts) ? data.experts.map(item => ({
      caseId: typeof item?.case_id === 'string' ? item.case_id : '',
      expertRef: typeof item?.expert_ref === 'string' ? item.expert_ref : '',
      label: typeof item?.label === 'string' ? item.label : '',
    })).filter(item => item.caseId && item.expertRef) : [];
    const value = { generation: typeof data.generation === 'string' ? data.generation : null,
      cases: [...new Set(experts.map(item => item.caseId))], experts };
    evolutionCatalogCache = { at: nowMs, value };
    return value;
  }

  async function refreshEvolutionProposals() {
    if (!evolutionAdminConfigured) throw new TeamServiceError(503, 'MOE_EVOLUTION_ADMIN_UNAVAILABLE', '平台状态查询尚未配置');
    if (evolutionSyncing) throw new TeamServiceError(409, 'MOE_EVOLUTION_SYNCING', '正在刷新提案状态，请稍后');
    if (typeof repository.evolutionReady !== 'function' || !await repository.evolutionReady()) {
      throw new TeamServiceError(503, 'MOE_EVOLUTION_STORAGE_UNAVAILABLE', '训练提案存储尚未迁移');
    }
    evolutionSyncing = true;
    try {
      const rows = await repository.evolutionProposalsToSync(8);
      const results = await Promise.all(rows.map(async row => {
        try {
          const response = await evolutionFetch(`${evolutionUrl}/evolution/proposals/${encodeURIComponent(row.proposal_id)}`, {
            headers: { 'X-MoE-Evolution-Key': evolutionAdminKey, Accept: 'application/json' },
            signal: AbortSignal.timeout(8000),
          });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data || typeof data.status !== 'string') return false;
          await repository.updateEvolutionProposalStatus(row.event_id, data.status);
          return true;
        } catch { return false; }
      }));
      const synced = results.filter(Boolean).length;
      return { total: rows.length, synced, failed: rows.length - synced };
    } finally { evolutionSyncing = false; }
  }

  async function listEvolutionProposals(page = 1) {
    await requireStorage();
    if (typeof repository.evolutionReady !== 'function' || !await repository.evolutionReady()) {
      throw new TeamServiceError(503, 'MOE_EVOLUTION_STORAGE_UNAVAILABLE', '训练提案存储尚未迁移');
    }
    const current = Number.isInteger(page) && page > 0 && page <= 10000 ? page : 1;
    const { items, hasNext } = await repository.evolutionProposalList(current, 20);
    return { page: current, hasNext, items: items.map(row => ({
      eventId: row.event_id, questionId: row.question_id, datasetVersion: row.dataset_version, batchId: row.batch_id,
      kind: row.kind, proposalId: row.proposal_id, status: row.status, submittedBy: row.submitted_by,
      createdAt: row.created_at, question: row.question || null,
    })) };
  }

  async function saveEvolutionCase(questionId, datasetVersion, input, userId) {
    await requireStorage();
    if (typeof questionId !== 'string' || !questionId || questionId.length > 200 || typeof datasetVersion !== 'string' || !datasetVersion || datasetVersion.length > 200) {
      throw new TeamServiceError(400, 'MOE_EVOLUTION_CASE_INVALID', '请选择有效的专项题目');
    }
    if (typeof repository.evolutionCasesReady !== 'function' || !await repository.evolutionCasesReady()) {
      throw new TeamServiceError(503, 'MOE_EVOLUTION_CASE_STORAGE_UNAVAILABLE', '训练映射存储尚未迁移');
    }
    const caseId = typeof input?.caseId === 'string' ? input.caseId.trim() : '';
    const expertRef = typeof input?.expertRef === 'string' ? input.expertRef.trim() : '';
    const rawKind = input?.kind == null ? '' : input.kind;
    const kind = ['', 'new_physics', 'model_quality'].includes(rawKind) ? rawKind : null;
    if (kind === null) throw new TeamServiceError(400, 'MOE_EVOLUTION_CASE_INVALID', '训练类型无效');
    if (caseId && !/^[a-z0-9_]{1,100}$/i.test(caseId)) throw new TeamServiceError(400, 'MOE_EVOLUTION_CASE_INVALID', '算例名只能包含字母、数字和下划线');
    if (expertRef && !/^[a-z][a-z0-9_]{0,99}$/i.test(expertRef)) throw new TeamServiceError(400, 'MOE_EVOLUTION_CASE_INVALID', '专家名需以字母开头，只能包含字母、数字和下划线');
    const acceptanceInput = input?.acceptance ?? null;
    const acceptance = acceptanceInput == null ? null : parseAcceptance(acceptanceInput);
    if (acceptanceInput != null && !acceptance) throw new TeamServiceError(400, 'MOE_EVOLUTION_CASE_INVALID', '验收参数无效：需要包含 case 的探针和非空指标上限');
    const rationale = typeof input?.rationale === 'string' ? input.rationale.trim() : '';
    if (rationale.length > 2000) throw new TeamServiceError(400, 'MOE_EVOLUTION_CASE_INVALID', '训练需求正文不能超过 2000 字符');
    if (!caseId && !expertRef && !kind && !acceptance && !rationale) {
      const removed = await repository.deleteEvolutionCase(questionId);
      return { mapping: null, removed };
    }
    const saved = await repository.saveEvolutionCase({ questionId, datasetVersion, caseId, expertRef, kind, acceptance, rationale, updatedBy: userId });
    return { mapping: { caseId: saved.case_id || '', expertRef: saved.expert_ref || '', kind: saved.kind || '',
      acceptance: saved.acceptance && Object.keys(saved.acceptance).length ? saved.acceptance : null,
      rationale: saved.rationale || '' } };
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

  return { approvals: createApprovals({ url: evolutionUrl, key: evolutionAdminKey, fetch: evolutionFetch }), catalog, importQuestions, extractDocument, importDocument, saveSettings, launch, launchSingle, detail, signalPreview, questionSignalPreview, submitSignal, saveEvolutionCase, listEvolutionProposals, evolutionCatalog, refreshEvolutionProposals, start, stop, tick };
}

module.exports = { createMoeService };
