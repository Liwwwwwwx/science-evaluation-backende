const { createHash, randomUUID } = require('node:crypto');
const { TeamServiceError } = require('../errors');
const { buildOpenTestRubric } = require('./rubric');

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SERVICE_KEY = 'advanced_research';
const NIGHTLY_USER_ID = 'automation';

function invalid(message) { throw new TeamServiceError(400, 'OPEN_TEST_INVALID', message); }
function unavailable() { throw new TeamServiceError(503, 'OPEN_TESTS_UNAVAILABLE', '开放式测试存储尚未启用或未迁移'); }
function notFound() { throw new TeamServiceError(404, 'OPEN_TEST_NOT_FOUND', '开放式测试记录不存在'); }

function createOpenTestService({ repository, evaluations, onError = () => {} } = {}) {
  const active = new Set();
  let timer = null;
  let ticking = false;

  async function requireStorage() {
    if (!repository || !await repository.ready()) unavailable();
  }

  async function serviceAddress(serviceKey) {
    const capabilities = evaluations?.availableServiceCapabilities ? await evaluations.availableServiceCapabilities() : {};
    return capabilities?.[serviceKey]?.serviceAddress || null;
  }

  async function decorate(batch) {
    const summaries = await repository.runSummaries(batch.items.map(item => item.runId).filter(Boolean));
    return { ...batch, items: batch.items.map(item => ({ ...item, run: item.runId ? summaries[item.runId] || null : null })) };
  }

  async function list() {
    await requireStorage();
    return { items: await repository.listSets() };
  }

  async function getSet(setId) {
    await requireStorage();
    if (!UUID.test(setId || '')) invalid('测试集 ID 无效');
    const set = await repository.getSet(setId);
    if (!set) notFound();
    const [questions, batches] = await Promise.all([repository.getQuestions(setId), repository.listBatches(setId, 10)]);
    return { set, questions, batches };
  }

  async function updateQuestion({ setId, questionId, prompt, acceptance, evidence, scenario, enabled }) {
    await requireStorage();
    if (!UUID.test(setId || '') || !UUID.test(questionId || '')) invalid('题目 ID 无效');
    if (prompt !== undefined && (typeof prompt !== 'string' || prompt.trim().length < 8 || prompt.length > 500)) invalid('题面需为 8–500 个字符');
    for (const [label, value, max] of [['验收要点', acceptance, 20000], ['应有证据', evidence, 20000], ['场景', scenario, 160]]) {
      if (value !== undefined && (typeof value !== 'string' || value.length > max)) invalid(`${label}格式无效`);
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') invalid('参与状态无效');
    const question = await repository.updateQuestion({ setId, questionId, prompt: typeof prompt === 'string' ? prompt.trim() : undefined, acceptance, evidence, scenario, enabled });
    if (!question) notFound();
    return { question };
  }

  async function dispatch(id) {
    const batch = await repository.getBatch(id);
    if (!batch || batch.state !== 'dispatching') return;
    const address = await serviceAddress(batch.serviceKey);
    if (!address) {
      await repository.setState(id, 'failed', '测评服务未启用或尚未配置');
      return;
    }
    const items = [...batch.items];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item.runId || item.status === 'error') continue;
      try {
        const result = await evaluations.createBatchRun({
          serviceKey: batch.serviceKey,
          question: item.question,
          batchId: id,
          questionId: item.questionId,
          ...(batch.mode === 'single' ? { ownerUserId: batch.createdBy || undefined } : {}),
          openTest: { setId: batch.setId, questionId: item.questionId, ordinal: item.ordinal, scenario: item.scenario, manual: batch.mode === 'single', rubric: item.rubric },
          concurrencyLimits: { [batch.serviceKey]: Math.max(1, Math.min(5, batch.concurrency || 2)) },
        }, { key: `${id}:${item.questionId}:${item.attempts || 0}`, ruleSnapshot: null, expectedAddress: address });
        items[index] = { ...item, runId: result.runId, status: 'queued', error: null, dispatchedAt: new Date().toISOString() };
      } catch (error) {
        // 夜间批次保留尚未入队的题目，由派发恢复按原幂等键继续提交。
        if (batch.createdBy === NIGHTLY_USER_ID && error?.code === 'UNIFIED_EVAL_BUSY') return;
        items[index] = { ...item, status: 'error', error: String(error?.message || '派发失败').slice(0, 500) };
      }
      await repository.updateItems(id, items);
    }
    await repository.setState(id, 'submitted');
  }

  async function process(id) {
    if (active.has(id)) return;
    active.add(id);
    try { await dispatch(id); } finally { active.delete(id); }
  }

  async function createBatch({ setId, serviceKey = SERVICE_KEY, concurrency = 2, questionIds = null, mode = 'batch', userId, key }) {
    await requireStorage();
    if (!UUID.test(setId || '')) invalid('测试集 ID 无效');
    if (serviceKey !== SERVICE_KEY) invalid('开放式测试只支持 Mission 高级研究');
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) invalid('并发需为 1–5 的整数');
    if (!['single', 'batch'].includes(mode)) invalid('测评模式无效');
    if (typeof userId !== 'string' || !userId || typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) invalid('需要有效的幂等键');
    if (questionIds !== null && (!Array.isArray(questionIds) || !questionIds.length || questionIds.length > 100
      || questionIds.some(id => typeof id !== 'string' || !UUID.test(id)) || new Set(questionIds).size !== questionIds.length)) invalid('题目范围无效');
    const set = await repository.getSet(setId);
    if (!set) notFound();
    const allQuestions = await repository.getQuestions(setId);
    if (!allQuestions.length) invalid('测试集还没有题目');
    const questions = questionIds
      ? allQuestions.filter(question => questionIds.includes(question.id))
      : allQuestions.filter(question => question.enabled !== false);
    if (questionIds && questions.length !== questionIds.length) invalid('题目不存在或不属于该测试集');
    if (!questions.length) invalid('没有参与整批测评的题目');
    const address = await serviceAddress(serviceKey);
    if (!address) throw new TeamServiceError(503, 'OPEN_TEST_SERVICE_UNAVAILABLE', 'Mission 高级研究未启用或尚未配置');
    const items = questions.map(question => ({
      questionId: question.id, ordinal: question.ordinal, scenario: question.scenario, question: question.prompt,
      status: 'pending', runId: null, attempts: 0, error: null, rubric: buildOpenTestRubric(question),
    }));
    const requestHash = createHash('sha256').update(JSON.stringify([setId, serviceKey, concurrency, mode, items.map(item => [item.questionId, item.question])])).digest('hex');
    const existing = await repository.findBatch(userId, key);
    if (existing) {
      if (existing.requestHash && existing.requestHash !== requestHash) throw new TeamServiceError(409, 'OPEN_TEST_IDEMPOTENCY_CONFLICT', '幂等键已用于不同批次');
      return { batchId: existing.id, state: existing.state, reused: true };
    }
    const batch = await repository.createBatch({ id: randomUUID(), setId, serviceKey, concurrency, mode, items, userId, requestKey: key, requestHash });
    void process(batch.id).catch(error => { onError(error); });
    return { batchId: batch.id, state: batch.state, reused: false };
  }

  async function createNightly({ setId: configuredSetId = "", concurrency = 2, date } = {}) {
    await requireStorage();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) invalid('夜间测评日期无效');
    const setId = configuredSetId || (await repository.listSets())[0]?.id;
    if (!setId) throw new TeamServiceError(503, 'OPEN_TESTS_UNAVAILABLE', '还没有开放式测试集');
    return createBatch({ setId, serviceKey: SERVICE_KEY, concurrency, questionIds: null, mode: 'batch', userId: NIGHTLY_USER_ID, key: `open-tests-nightly:${date}` });
  }

  async function createSingleRun({ setId, questionId, userId, key }) {
    await requireStorage();
    if (!UUID.test(setId || '') || !UUID.test(questionId || '')) invalid('题目 ID 无效');
    if (typeof userId !== 'string' || !userId || typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) invalid('需要有效的幂等键');
    const set = await repository.getSet(setId);
    if (!set) notFound();
    const question = (await repository.getQuestions(setId)).find(item => item.id === questionId);
    if (!question) notFound();
    const address = await serviceAddress(SERVICE_KEY);
    if (!address) throw new TeamServiceError(503, 'OPEN_TEST_SERVICE_UNAVAILABLE', 'Mission 高级研究未启用或尚未配置');
    const result = await evaluations.createRun({
      serviceKey: SERVICE_KEY,
      question: question.prompt,
      openTest: { setId, questionId: question.id, ordinal: question.ordinal, scenario: question.scenario, rubric: buildOpenTestRubric(question) },
    }, { scope: `evaluation-user:${userId}`, key });
    return { runId: result.runId, reused: result.reused === true };
  }

  async function getBatch(id) {
    await requireStorage();
    if (!UUID.test(id || '')) invalid('批次 ID 无效');
    const batch = await repository.getBatch(id);
    if (!batch) notFound();
    return decorate(batch);
  }

  async function retry({ batchId, questionId, userId }) {
    await requireStorage();
    if (!UUID.test(batchId || '') || !UUID.test(questionId || '')) invalid('批次或题目 ID 无效');
    const batch = await repository.getBatch(batchId);
    if (!batch) notFound();
    // single 会以创建人的身份派发个人运行，必须在读取结果和任何写入前检查归属。
    // batch 是团队共享的自动化批次，继续沿用入口的批量执行权限。
    if (batch.mode === 'single' && (!userId || batch.createdBy !== userId)) notFound();
    const decorated = await decorate(batch);
    const index = decorated.items.findIndex(item => item.questionId === questionId);
    if (index < 0) notFound();
    const item = decorated.items[index];
    if (item.run && !['done', 'error', 'cancelled'].includes(item.run.status)) {
      throw new TeamServiceError(409, 'OPEN_TEST_ITEM_RUNNING', '该题仍在执行，不能重跑');
    }
    const items = [...batch.items];
    // 旧尝试保留运行记录，但脱离批次，避免批次统计重复计入；批次只展示当前尝试。
    if (items[index].runId) await repository.detachRun(items[index].runId, batchId);
    items[index] = { ...items[index], status: 'pending', runId: null, error: null, attempts: (items[index].attempts || 0) + 1 };
    await repository.updateItems(batchId, items);
    await repository.setState(batchId, 'dispatching');
    void process(batchId).catch(error => { onError(error); });
    return { batchId, state: 'dispatching' };
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const batch = await repository.pending();
      if (batch && !active.has(batch.id)) await process(batch.id);
    } finally { ticking = false; }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => void tick().catch(onError), 30000);
    timer.unref?.();
    void tick().catch(onError);
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { list, getSet, updateQuestion, createBatch, createNightly, createSingleRun, getBatch, retry, tick, start, stop };
}

module.exports = { createOpenTestService, SERVICE_KEY };
