const test = require('node:test');
const assert = require('node:assert/strict');
const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');

const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const rows = new Map(); const keys = new Map(); const pending = new Map();
  const repository = {
    findIdempotent: async (scope, key) => keys.get(`${scope}:${key}`),
    async createIdempotent(job, scope, key, hash) {
      const id = `${scope}:${key}`; const old = keys.get(id);
      if (old) return { created: false, runId: old.runId, matches: old.hash === hash };
      keys.set(id, { runId: job.runId, hash }); rows.set(job.runId, structuredClone(job));
      return { created: true, runId: job.runId };
    },
    async save(job) { rows.set(job.runId, structuredClone(job)); },
    async get(id) { return structuredClone(rows.get(id)); },
  };
  const evaluator = { scoreMode: 'none', async startQuestionRun(body, { onText }) {
    onText(body.question);
    let done; const completion = new Promise(resolve => { done = resolve; });
    pending.set(body.question, done);
    return { run: { id: body.question }, completion };
  } };
  const evaluators = { literature: evaluator, 'alpha-combined-rsi': evaluator };
  return { rows, pending, repository, evaluators, service: createUnifiedEvaluationService({ repository, evaluators, maxActive: 6, maxPerService: 5 }) };
}

test('结束排队任务立即腾出等待队列且不会派发该任务', async () => {
  const { repository, evaluators, pending } = fixture();
  const service = createUnifiedEvaluationService({ repository, evaluators, maxActive: 1, maxPerService: 1, maxQueued: 1 });
  const create = n => service.createRun({ serviceKey: 'literature', question: `排队取消测试问题编号 ${n}` }, { scope: 'user', key: `cancel-${n}` });
  const first = await create(1);
  const cancelled = await create(2);
  await assert.rejects(create(3), { code: 'UNIFIED_EVAL_BUSY' });
  await service.end(cancelled.runId, { scope: 'user' });
  const replacement = await create(3);
  assert.equal((await service.get(cancelled.runId)).status, 'cancelled');
  assert.equal((await service.get(replacement.runId)).status, 'queued');
  pending.get((await service.get(first.runId)).question)({ status: 'done' });
  await tick();
  assert.equal(pending.has('排队取消测试问题编号 2'), false);
  assert.equal((await service.get(replacement.runId)).status, 'running');
  pending.get((await service.get(replacement.runId)).question)({ status: 'done' });
  await tick();
});

test('场景题只派发首轮规范题面并在运行快照保存计划', async () => {
  const { repository, pending } = fixture();
  const plan = {
    version: 1,
    title: '场景快照测试',
    goal: '验证场景题首轮启动和计划快照。',
    teamKeys: ['code', 'file-analysis'],
    rounds: [
      { round: 1, question: '请分析输入并给出首轮约束。', teamKeys: ['file-analysis'], inputs: [{ kind: 'inline', description: '输入', content: '温度为 35°C。' }], deliverable: '约束', acceptance: ['列出温度'] },
      { round: 2, question: '根据约束写出校核脚本。', teamKeys: ['code'], inputs: [{ kind: 'previous', description: '上一轮约束', fromRound: 1 }], deliverable: '脚本', acceptance: ['可运行'] },
    ],
  };
  const firstQuestion = `${plan.rounds[0].question}\n\n${plan.rounds[0].inputs[0].content}`;
  const evaluator = { serviceAdapterKey: 'alpha-web', scoreMode: 'none', async startQuestionRun(body, { onText }) {
    assert.equal(body.question, firstQuestion);
    onText('首轮回答');
    return { run: { id: 'scenario-native' }, completion: new Promise(resolve => { pending.set(firstQuestion, resolve); }) };
  } };
  const service = createUnifiedEvaluationService({ repository, evaluators: { 'alpha-web-material': evaluator }, getServiceKeys: () => ['alpha-web-material'], resolveQuestion: async input => {
    assert.equal(input.sourceType, 'scenario');
    return { question: firstQuestion, scenario: { plan: structuredClone(plan) } };
  } });
  const created = await service.createRun({ serviceKey: 'alpha-web-material', question: firstQuestion, questionId: 'scenario-1', datasetVersion: 'scenario-v1', sourceType: 'scenario' }, { scope: 'evaluation-user:scenario', key: 'scenario-start' });
  const running = await service.get(created.runId);
  assert.equal(running.question, firstQuestion);
  assert.deepEqual(running.run.scenario.plan, plan);
  const frozen = structuredClone(plan);
  plan.rounds[0].acceptance = ['后来修改题库的验收要点'];
  pending.get(firstQuestion)({ status: 'done' });
  await new Promise(resolve => setImmediate(resolve));
  const saved = await repository.get(created.runId);
  assert.equal(saved.run.status, 'done');
  assert.deepEqual(saved.run.scenario.plan, frozen);
  const reloaded = createUnifiedEvaluationService({ repository, evaluators: {} });
  assert.deepEqual((await reloaded.get(created.runId)).run.scenario.plan, frozen);
});

test('结束已获槽位但仍在抢占记录的任务后，其他任务可以启动', async () => {
  const { repository, evaluators, pending } = fixture();
  let resumeClaim;
  let claimStarted;
  const claiming = new Promise(resolve => { claimStarted = resolve; });
  repository.claimQueued = async job => {
    if (job.question.endsWith('2')) {
      claimStarted();
      await new Promise(resolve => { resumeClaim = resolve; });
    }
    return true;
  };
  const service = createUnifiedEvaluationService({ repository, evaluators, maxActive: 1, maxPerService: 1, maxQueued: 2 });
  const create = n => service.createRun({ serviceKey: 'literature', question: `派发取消测试问题编号 ${n}` }, { scope: 'user', key: `claim-cancel-${n}` });
  const first = await create(1);
  const second = await create(2);
  const third = await create(3);
  pending.get((await service.get(first.runId)).question)({ status: 'done' });
  await claiming;
  await service.end(second.runId, { scope: 'user' });
  await tick();
  assert.equal((await service.get(third.runId)).status, 'running');
  resumeClaim();
  await tick();
  assert.equal(pending.has('派发取消测试问题编号 2'), false);
  assert.equal((await service.get(second.runId)).status, 'cancelled');
  pending.get((await service.get(third.runId)).question)({ status: 'done' });
  await tick();
});

test('统一运行可将航空服务限制为单并发，同时允许其他服务运行', async () => {
  const { repository, evaluators, pending } = fixture();
  evaluators['literature-aircraft'] = evaluators.literature;
  const service = createUnifiedEvaluationService({ repository, evaluators, maxActive: 6, maxPerService: 5, serviceLimits: { 'literature-aircraft': 1 } });
  const create = (serviceKey, n) => service.createRun({ serviceKey, question: `服务独立并发测试 ${serviceKey}-${n}` }, { scope: 'user', key: `limit-${serviceKey}-${n}` });
  const first = await create('literature-aircraft', 1);
  const second = await create('literature-aircraft', 2);
  await create('alpha-combined-rsi', 1);
  assert.equal((await service.get(second.runId)).status, 'queued');
  assert.equal(pending.size, 2);
  pending.get((await service.get(first.runId)).question)({ status: 'error', error: '模拟失败' });
  await tick();
  assert.equal((await service.get(second.runId)).status, 'running');
  for (const resolve of pending.values()) resolve({ status: 'done' });
  await tick();
});

test('自动批次同一个幂等键只创建一次，并保留失败原因', async () => {
  const { service, pending } = fixture();
  const input = { serviceKey: 'alpha-combined-rsi', question: '自动批次失败原因记录测试', batchId: 'batch-1' };
  const first = await service.createBatchRun(input, { key: 'batch-1:alpha-combined-rsi:1' });
  const second = await service.createBatchRun(input, { key: 'batch-1:alpha-combined-rsi:1' });
  assert.equal(first.runId, second.runId);
  assert.equal(second.reused, true);
  pending.get(input.question)({ status: 'error', error: '模拟服务连接断开' });
  await tick();
  assert.equal((await service.get(first.runId)).error, '模拟服务连接断开');
});

test('批次运行保存制备专项标记并按题型校验', async () => {
  const { service, pending } = fixture();
  const input = { serviceKey: 'alpha-combined-rsi', question: '制备专项题目与结果标识测试', batchId: 'batch-kind', questionKind: 'manufacturing' };
  const started = await service.createBatchRun(input, { key: 'batch-kind:1' });
  assert.equal((await service.get(started.runId)).run.questionKind, 'manufacturing');
  const retry = await service.createBatchRun(input, { key: 'batch-kind:1' });
  assert.equal(retry.runId, started.runId);
  await assert.rejects(service.createBatchRun({ ...input, serviceKey: 'alpha-rsi' }, { key: 'batch-kind:2' }), { code: 'BATCH_RUN_INVALID' });
  pending.get(input.question)({ status: 'done' }); await tick();
  assert.equal((await service.get(started.runId)).run.questionKind, 'manufacturing');
});

test('每服务五个运行，第六个排队；其他服务可运行，结果不串扰', async () => {
  const { service, pending } = fixture(); const created = [];
  const create = (serviceKey, n) => service.createRun({ serviceKey, question: `独立并发测试题目编号 ${serviceKey}-${n}` }, { scope: 'user', key: `${serviceKey}-${n}` });
  for (let i = 0; i < 6; i++) created.push(await create('literature', i));
  const other = await create('alpha-combined-rsi', 0);
  assert.equal(pending.size, 6);
  const queued = await service.get(created[5].runId);
  assert.equal(queued.status, 'queued'); assert.equal(queued.executionStatus, 'queued');
  const events = []; const observation = await service.observe(created[5].runId, (name) => events.push(name));
  assert.equal(observation.live, true);
  const original = await service.get(created[0].runId);
  pending.get(original.question)({ status: 'done' }); await tick();
  assert.ok(events.includes('execution'));
  const started = await service.get(created[5].runId);
  assert.equal(started.status, 'running'); assert.equal(started.answer, started.question);
  assert.equal((await service.get(other.runId)).answer, (await service.get(other.runId)).question);
  for (const resolve of pending.values()) resolve({ status: 'done' });
  await tick(); observation.unsubscribe();
});

test('相同幂等键的排队任务只创建一次，重启只读快照不重复派发', async () => {
  const { service, pending, repository, evaluators } = fixture();
  const jobs = [];
  for (let i = 0; i < 6; i++) jobs.push(await service.createRun({ serviceKey: 'literature', question: `并发幂等测试问题编号 ${i}` }, { scope: 'user', key: `key-${i}` }));
  const repeated = await service.createRun({ serviceKey: 'literature', question: '并发幂等测试问题编号 5' }, { scope: 'user', key: 'key-5' });
  assert.equal(repeated.runId, jobs[5].runId); assert.equal(repeated.reused, true); assert.equal(pending.size, 5);
  const restarted = createUnifiedEvaluationService({ repository, evaluators });
  const snapshot = await restarted.get(jobs[5].runId);
  assert.equal(snapshot.status, 'queued'); assert.equal(snapshot.recoveryState, 'snapshot_only');
  assert.equal(pending.size, 5);
  for (const resolve of pending.values()) resolve({ status: 'done' });
  await tick();
  for (const resolve of pending.values()) resolve({ status: 'done' });
  await tick();
});

test('评分容量满时继续等待，执行槽位已释放且不会因繁忙标记失败', async () => {
  const { repository, evaluators, pending } = fixture();
  const scoreFinishes = []; let scoreCalls = 0;
  const scoring = {
    pending: () => ({ deepSeekScore: { status: 'pending' } }),
    async score(_job, publish) {
      scoreCalls++;
      await new Promise(resolve => scoreFinishes.push(resolve));
      await publish({ scoring: { finishedAt: new Date().toISOString() }, scores: { deepSeekScore: { status: 'ready' } }, markdownSyntax: {} });
    },
  };
  const service = createUnifiedEvaluationService({ repository, evaluators, scoring, maxActive: 5, maxPerService: 5 });
  const jobs = [];
  for (let i = 0; i < 5; i++) jobs.push(await service.createRun({ serviceKey: 'literature', question: `评分并发测试问题编号 ${i}` }, { scope: 'u', key: `score-${i}` }));
  for (const resolve of pending.values()) resolve({ status: 'done' });
  await tick(); await tick();
  assert.equal(scoreCalls, 4);
  assert.equal((await service.get(jobs[4].runId)).status, 'scoring');
  assert.equal((await service.get(jobs[4].runId)).scoreError, null);
  scoreFinishes[0](); await tick(); await tick();
  assert.equal(scoreCalls, 5);
  for (const finish of scoreFinishes) finish();
  await tick();
});

test('完成评分在保存结束后才对读取方显示完成', async () => {
  const { repository, evaluators, pending } = fixture();
  const save = repository.save; let finishSave;
  repository.save = async value => {
    if (value.run?.scoring?.finishedAt) await new Promise(resolve => { finishSave = resolve; });
    await save(value);
  };
  const scoring = { pending: () => ({ deepSeekScore: { status: 'pending' } }), async score(_job, publish) {
    await publish({ scoring: { finishedAt: new Date().toISOString() }, scores: { deepSeekScore: { status: 'ready' } }, markdownSyntax: {} });
  } };
  const service = createUnifiedEvaluationService({ repository, evaluators, scoring });
  const started = await service.createRun({ serviceKey: 'literature', question: '评分完成与保存时序测试题目' }, { scope: 'u', key: 'persist' });
  pending.get('评分完成与保存时序测试题目')({ status: 'done' });
  while (!finishSave) await tick();
  let returned = false;
  const reading = service.get(started.runId).then(value => { returned = true; return value; });
  await tick(); assert.equal(returned, false);
  finishSave();
  assert.ok((await reading).run.scoring.finishedAt);
  assert.ok((await repository.get(started.runId)).run.scoring.finishedAt);
});

test('批次配置按服务收紧本批次并发，其他批次与全局上限互不影响', async () => {
  const { repository, evaluators, pending } = fixture();
  const service = createUnifiedEvaluationService({ repository, evaluators, maxActive: 10, maxPerService: 5 });
  const created = [];
  for (let i = 0; i < 4; i++) created.push(await service.createBatchRun({ serviceKey: 'alpha-combined-rsi', question: `批次并发限制测试题目编号 ${i}`, batchId: 'batch-limited', concurrencyLimits: { 'alpha-combined-rsi': 2 } }, { key: `batch-limited:alpha-combined-rsi:${i}` }));
  const other = await service.createBatchRun({ serviceKey: 'alpha-combined-rsi', question: '批次并发限制测试其他批次题目', batchId: 'batch-other', concurrencyLimits: { 'alpha-combined-rsi': 2 } }, { key: 'batch-other:alpha-combined-rsi:0' });
  assert.equal(pending.size, 3);
  assert.equal((await service.get(created[2].runId)).status, 'queued');
  assert.equal((await service.get(created[3].runId)).status, 'queued');
  assert.equal((await service.get(other.runId)).status, 'running');
  assert.equal((await service.get(created[2].runId)).run.queuePayload.concurrencyLimits['alpha-combined-rsi'], 2);
  pending.get('批次并发限制测试题目编号 0')({ status: 'done' });
  await tick();
  assert.equal((await service.get(created[2].runId)).status, 'running');
  assert.equal((await service.get(created[3].runId)).status, 'queued');
  for (const resolve of [...pending.values()]) resolve({ status: 'done' });
  await tick();
  assert.equal((await service.get(created[3].runId)).status, 'running');
  pending.get('批次并发限制测试题目编号 3')({ status: 'done' });
  await tick();
  assert.equal((await service.get(created[3].runId)).status, 'done');
});

test('批次并发配置无效时拒绝派发', async () => {
  const { repository, evaluators } = fixture();
  const service = createUnifiedEvaluationService({ repository, evaluators, maxActive: 10, maxPerService: 5 });
  await assert.rejects(service.createBatchRun({ serviceKey: 'alpha-combined-rsi', question: '批次并发无效配置测试题目', batchId: 'batch-bad', concurrencyLimits: { 'alpha-combined-rsi': 0 } }, { key: 'batch-bad:alpha-combined-rsi:0' }), { code: 'BATCH_SCHEME_INVALID' });
  await assert.rejects(service.createBatchRun({ serviceKey: 'alpha-combined-rsi', question: '批次并发无效配置测试题目二', batchId: 'batch-bad', concurrencyLimits: { unknown: 2 } }, { key: 'batch-bad:alpha-combined-rsi:1' }), { code: 'BATCH_SCHEME_INVALID' });
});

test('并发上限接口返回全局与单服务限制的较小值', async () => {
  const { repository, evaluators } = fixture();
  const service = createUnifiedEvaluationService({ repository, evaluators, maxActive: 10, maxPerService: 5, serviceLimits: { 'literature-aircraft': 1 } });
  const caps = await service.concurrencyCaps();
  assert.equal(caps['alpha-combined-rsi'], 5);
  assert.equal(caps['literature-aircraft'], 1);
});

test('服务配置的并发上限用于实际排队，降低上限保留执行中任务', async () => {
  const { repository, evaluators, pending } = fixture();
  evaluators.literature.maxConcurrency = 2;
  const service = createUnifiedEvaluationService({ repository, evaluators, maxActive: 10, maxPerService: 5 });
  const create = n => service.createRun({ serviceKey: 'literature', question: `服务并发配置动态测试第 ${n} 题` }, { scope: 'user', key: `settings-cap-${n}` });
  const first = await create(1), second = await create(2);
  assert.equal(pending.size, 2);
  evaluators.literature.maxConcurrency = 1;
  const third = await create(3);
  assert.equal((await service.get(first.runId)).status, 'running');
  assert.equal((await service.get(second.runId)).status, 'running');
  assert.equal((await service.get(third.runId)).status, 'queued');
  pending.get((await service.get(first.runId)).question)({ status: 'done' }); await tick();
  assert.equal((await service.get(third.runId)).status, 'queued');
  pending.get((await service.get(second.runId)).question)({ status: 'done' }); await tick();
  assert.equal((await service.get(third.runId)).status, 'running');
  assert.equal((await service.concurrencyCaps()).literature, 1);
  pending.get((await service.get(third.runId)).question)({ status: 'done' }); await tick();
});


test('人工提问允许短题和长题且完整传给服务，空白题仍拒绝', async () => {
  const { repository, evaluators, pending, rows } = fixture();
  evaluators.synthesis = evaluators.literature;
  evaluators['physics-moe'] = evaluators.literature;
  const service = createUnifiedEvaluationService({ repository, evaluators, getServiceKeys: async () => Object.keys(evaluators) });
  for (const serviceKey of ['literature', 'synthesis', 'physics-moe']) {
    for (const [index, question] of ['问', '中文长问题'.repeat(4000)].entries()) {
      const result = await service.createRun({ serviceKey, question }, { scope: 'user', key: `length-${serviceKey}-${index}` });
      assert.equal((await service.get(result.runId)).question, question);
      assert.equal(pending.has(question), true);
      pending.get(question)({ status: 'done' });
      await tick();
    }
  }
  const count = rows.size;
  for (const question of ['', '  \n\t', null, 42]) {
    await assert.rejects(service.createRun({ serviceKey: 'literature', question }, { scope: 'user', key: `empty-${count}-${String(question).length}` }), { code: 'UNIFIED_EVAL_QUESTION_INVALID' });
  }
  assert.equal(rows.size, count);
});

test('取消人工字数限制不改变自动批次题面规则', async () => {
  const { repository, evaluators, rows } = fixture();
  evaluators.synthesis = evaluators.literature;
  const service = createUnifiedEvaluationService({ repository, evaluators, getServiceKeys: async () => Object.keys(evaluators) });
  for (const [serviceKey, max] of [['literature', 500], ['synthesis', 200]]) {
    for (const question of ['问', '题'.repeat(max + 1)]) {
      await assert.rejects(service.createBatchRun({ serviceKey, question, batchId: 'length-batch' },
        { key: `length-batch-${serviceKey}-${question.length}` }), { code: 'UNIFIED_EVAL_QUESTION_INVALID' });
    }
  }
  assert.equal(rows.size, 0);
});
