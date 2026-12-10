const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildOpenTestRubric } = require('../src/open-tests/rubric');
const { createOpenTestService } = require('../src/open-tests/service');
const { normalizeCriteria } = require('../src/scoring/criteria');

test('每题 rubric 把验收要点和应有证据并入六维准则，总分归一为 100', () => {
  const rubric = buildOpenTestRubric({ acceptance: '识别封装与热接触缺失；说明成立条件。', evidence: '记录假设与工具运行证据。' });
  const criteria = normalizeCriteria(rubric.criteria);
  assert.equal(criteria.length, 7);
  assert.equal(criteria.reduce((sum, item) => sum + item.points, 0), 100);
  assert.match(criteria.find(item => item.id === 'requirement').howToJudge, /识别封装与热接触缺失/);
  assert.match(criteria.find(item => item.id === 'verification').howToJudge, /记录假设与工具运行证据/);
  assert.equal(criteria.find(item => item.id === 'veto').category, 'required');
  assert.ok(rubric.requirements.length >= 2);
  const fallback = buildOpenTestRubric({});
  assert.equal(fallback.requirements.length, 1);
  assert.equal(normalizeCriteria(fallback.criteria).reduce((sum, item) => sum + item.points, 0), 100);
});

test('固定题批次按题派发并携带冻结评分快照，失败项可重试', async () => {
  const set = { id: '11111111-1111-4111-8111-111111111111', name: '测试集' };
  const questions = [
    { id: '22222222-2222-4222-8222-222222222222', ordinal: '01', scenario: '场景一', prompt: '第一题', acceptance: '要点', evidence: '证据' },
    { id: '33333333-3333-4333-8333-333333333333', ordinal: '02', scenario: '场景二', prompt: '第二题', acceptance: '', evidence: '' },
  ];
  const batches = new Map();
  const repository = {
    ready: async () => true,
    getSet: async () => set,
    getQuestions: async () => questions,
    findBatch: async () => null,
    createBatch: async input => { const created = { ...input, createdBy: input.userId, state: 'dispatching', items: input.items }; batches.set(created.id, created); return created; },
    updateItems: async (id, items) => { const value = { ...batches.get(id), items }; batches.set(id, value); return value; },
    setState: async (id, state, error = null) => { const value = { ...batches.get(id), state, error }; batches.set(id, value); return value; },
    getBatch: async id => batches.get(id) || null,
    pending: async () => null,
    runSummaries: async () => ({}),
    listBatches: async () => [],
    detachRun: async () => {},
  };
  const calls = [];
  const evaluations = {
    availableServiceCapabilities: async () => ({ advanced_research: { serviceAddress: 'ws://1.2.3.4/start' } }),
    createBatchRun: async (input, options) => {
      calls.push({ input, options });
      if (input.question === '第二题') throw new Error('上游暂不可用');
      return { runId: `run-${calls.length}` };
    },
    createRun: async (input, options) => {
      calls.push({ input, options });
      return { runId: 'manual-run' };
    },
  };
  const service = createOpenTestService({ repository, evaluations });
  const created = await service.createBatch({ setId: set.id, serviceKey: 'advanced_research', concurrency: 2, userId: 'user-1', key: 'key-1' });
  assert.equal(created.reused, false);
  for (let index = 0; index < 50 && batches.get(created.batchId)?.state !== 'submitted'; index += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const first = batches.get(created.batchId);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].input.openTest.rubric.criteria.length, 7);
  assert.equal(calls[0].input.ownerUserId, undefined);
  assert.equal(calls[0].input.openTest.manual, false);
  assert.match(calls[0].input.openTest.rubric.criteria[0].howToJudge, /要点/);
  assert.deepEqual(calls[0].input.concurrencyLimits, { advanced_research: 2 });
  assert.equal(first.state, 'submitted');
  assert.equal(first.items[0].runId, 'run-1');
  assert.equal(first.items[1].status, 'error');
  await service.retry({ batchId: first.id, questionId: questions[1].id, userId: 'user-1' });
  assert.equal(batches.get(first.id).items[1].attempts, 1);

  const single = await service.createBatch({ setId: set.id, serviceKey: 'advanced_research', concurrency: 1, questionIds: [questions[0].id], mode: 'single', userId: 'user-1', key: 'key-2' });
  for (let index = 0; index < 50 && batches.get(single.batchId)?.state !== 'submitted'; index += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const one = batches.get(single.batchId);
  assert.equal(one.items.length, 1);
  assert.equal(one.items[0].questionId, questions[0].id);
  const singleCall = calls.find(call => call.input.openTest.manual === true);
  assert.equal(singleCall.input.ownerUserId, 'user-1');

  const direct = await service.createSingleRun({ setId: set.id, questionId: questions[0].id, userId: 'user-1', key: 'single-key' });
  assert.equal(direct.runId, 'manual-run');
  const directCall = calls.find(call => call.options?.scope === 'evaluation-user:user-1');
  assert.equal(directCall.input.openTest.setId, set.id);
  assert.equal(directCall.input.openTest.rubric.criteria.length, 7);
});

test('夜间开放式测试在队列满时保留待派发题目，并用原幂等键继续', async () => {
  const setId = '11111111-1111-4111-8111-111111111111';
  const questions = [
    { id: '22222222-2222-4222-8222-222222222222', ordinal: '01', prompt: '第一道开放式测试题' },
    { id: '33333333-3333-4333-8333-333333333333', ordinal: '02', prompt: '第二道开放式测试题' },
  ];
  let batch;
  let queueFull = true;
  const calls = [];
  const service = createOpenTestService({
    repository: {
      ready: async () => true,
      getSet: async id => ({ id }),
      getQuestions: async () => questions,
      findBatch: async () => null,
      createBatch: async input => {
        batch = { ...input, createdBy: input.userId, state: 'dispatching' };
        return batch;
      },
      getBatch: async () => batch,
      updateItems: async (_id, items) => { batch.items = items; },
      setState: async (_id, state) => { batch.state = state; },
      pending: async () => batch?.state === 'dispatching' ? batch : null,
    },
    evaluations: {
      availableServiceCapabilities: async () => ({ advanced_research: { serviceAddress: 'ws://example.test/start' } }),
      createBatchRun: async ({ questionId }, { key }) => {
        calls.push(key);
        if (queueFull && questionId === questions[1].id) {
          throw Object.assign(new Error('测评等待队列已满'), { code: 'UNIFIED_EVAL_BUSY' });
        }
        return { runId: questionId };
      },
    },
  });

  const { batchId } = await service.createNightly({ setId, date: '2026-12-10' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(batch.state, 'dispatching');
  assert.equal(batch.items[0].runId, questions[0].id);
  assert.equal(batch.items[1].status, 'pending');
  assert.equal(batch.items[1].error, null);

  queueFull = false;
  await service.tick();
  assert.equal(batch.state, 'submitted');
  assert.deepEqual(batch.items.map(item => item.runId), questions.map(question => question.id));
  const [firstKey, secondKey] = questions.map(question => `${batchId}:${question.id}:0`);
  assert.deepEqual(calls, [firstKey, secondKey, secondKey]);
});
