const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SCHEME, SERVICE_KEYS, validateScheme, upgradeComparisonScheme } = require('../src/runs/batch-scheme');
const { generateTrialQuestions } = require('../src/question-bank/trial-questions');
const { createTrialBatchService } = require('../src/runs/trial-batch.service');
const { createManualBatchService } = require('../src/runs/manual-batch.service');

function small() {
  const config = structuredClone(DEFAULT_SCHEME);
  for (const key of SERVICE_KEYS) config.services[key] = ['alpha-rsi', 'alpha-combined-rsi'].includes(key) ? 3 : 0;
  return config;
}
function generator() { let i = 0; return { async generate(input) { return { items: Array.from({ length: input.count }, () => ({ question: `这是合成材料测评问题，第 ${++i} 题。` })) }; } }; }

test('方案校验服务题量、对比数量和单批上限', () => {
  const config = small();
  assert.deepEqual(validateScheme(config), config);
  const bad = structuredClone(config); bad.compareAlloyAlpha = true; bad.services.alloy = 3; bad.services['alpha-rsi'] = 2;
  assert.throws(() => validateScheme(bad), /相同数量/);
  const tooMany = structuredClone(DEFAULT_SCHEME); tooMany.services.literature = 100; tooMany.services['mission-material'] = 100; tooMany.services['alpha-rsi'] = 100; tooMany.services['alpha-combined-rsi'] = 100; tooMany.services['literature-aircraft'] = 100;
  assert.throws(() => validateScheme(tooMany), /400/);
  const invalid = structuredClone(config); invalid.services.synthesis = 101;
  assert.throws(() => validateScheme(invalid), /0至100/);
  const missing = structuredClone(config); delete missing.services.literature;
  assert.equal(validateScheme(missing).services.literature, 0);
});

test('制备专项独立计数，兼容旧方案并受服务及总量上限约束', () => {
  const old = small(); delete old.rsiManufacturingCount;
  assert.equal(validateScheme(old).rsiManufacturingCount, 0);
  const specialOnly = structuredClone(DEFAULT_SCHEME);
  for (const key of SERVICE_KEYS) specialOnly.services[key] = 0;
  specialOnly.rsiManufacturingCount = 3;
  assert.equal(validateScheme(specialOnly).rsiManufacturingCount, 3);
  const tooMany1109 = small(); tooMany1109.services['alpha-combined-rsi'] = 100; tooMany1109.rsiManufacturingCount = 1;
  assert.throws(() => validateScheme(tooMany1109), /合计须为0至100/);
  const tooManyTotal = structuredClone(DEFAULT_SCHEME); tooManyTotal.services['mission-material'] = 100; tooManyTotal.services.literature = 100; tooManyTotal.services['literature-aircraft'] = 100; tooManyTotal.services['new-material-rsi'] = 100; tooManyTotal.rsiManufacturingCount = 21;
  assert.throws(() => validateScheme(tooManyTotal), /400/);
});

test('旧方案里的新材料题量不自动恢复，重新选择后才参与派发', () => {
  const config = small(); config.services['new-material'] = 5;
  assert.equal(upgradeComparisonScheme(config).services['new-material'], 0);
  assert.equal(upgradeComparisonScheme({ ...config, includeNewMaterial: true }).services['new-material'], 5);
  assert.equal(config.services['new-material'], 5);
});

test('旧方案把航空与合成题量合并为服务题数', () => {
  const legacy = {
    pools: { aviation: 3, synthesis: 3 },
    services: {
      alloy: { aviation: 2, synthesis: 1 }, 'alpha-rsi': { aviation: 2, synthesis: 1 },
      synthesis: { aviation: 0, synthesis: 3 }, literature: { aviation: 0, synthesis: 0 },
      'literature-aircraft': { aviation: 0, synthesis: 0 }, 'mission-material': { aviation: 0, synthesis: 0 },
      'new-material': { aviation: 0, synthesis: 0 },
    },
    compareAlloyAlpha: true,
  };
  const normalized = validateScheme(legacy);
  assert.equal(normalized.services.alloy, 3);
  assert.equal(normalized.services['alpha-rsi'], 3);
  assert.equal(normalized.services.synthesis, 3);
  assert.equal(normalized.pools, undefined);
});

test('方案并发按服务校验并补全默认值，旧方案不携带并发', () => {
  const config = small();
  config.concurrency = { alloy: 2, 'alpha-rsi': 2 };
  const normalized = validateScheme(config);
  assert.equal(normalized.concurrency.alloy, 2);
  assert.equal(normalized.concurrency['mission-material'], 5);
  assert.equal(validateScheme(small()).concurrency, undefined);
  assert.throws(() => validateScheme({ ...config, concurrency: { alloy: 0 } }), /1至5/);
  assert.throws(() => validateScheme({ ...config, concurrency: { alloy: 6 } }), /1至5/);
  assert.throws(() => validateScheme({ ...config, concurrency: { unknown: 2 } }), /并发配置无效/);
});

test('两个旧对比方案恢复时都不能重新出题或派发，原快照不变', async t => {
  const generate = t.mock.fn();
  const createBatchRun = t.mock.fn();
  const service = createTrialBatchService({ repository: {}, evaluations: { createBatchRun }, generator: { generate }, serviceAddresses: {} });
  for (const [key, flag] of [['alloy', 'compareAlloyAlpha'], ['synthesis', 'compareSynthesisAlpha']]) {
    const config = small();
    config.services[key] = 3;
    config[flag] = true;
    const snapshot = structuredClone(config);
    await assert.rejects(generateTrialQuestions({ generator: { generate }, scheme: config }), /已停用/);
    await assert.rejects(service.dispatchPlan({ configSnapshot: { config } }, {}), /已停用/);
    assert.deepEqual(config, snapshot);
  }
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(createBatchRun.mock.callCount(), 0);
});

test('两个 RSI 服务使用共同配比题', async () => {
  const result = await generateTrialQuestions({ generator: generator(), scheme: small() });
  assert.deepEqual(Object.keys(result), ['alpha-rsi', 'alpha-combined-rsi']);
  assert.equal(result['alpha-rsi'].length, 3); assert.equal(result['alpha-combined-rsi'].length, 3);
  assert.deepEqual(result['alpha-rsi'], result['alpha-combined-rsi']);
});

test('专项、Physics MoE 和自定义服务沿用各自的出题配置并进入批次派发', async () => {
  const keys = ['openfoam', 'lean-proof', 'self-iteration', 'physics-moe', 'custom-dft'];
  const requests = [];
  const generator = { async generate(input) {
    requests.push(input);
    return { items: [{ question: `请验证 ${input.serviceKey} 的测试结果。` }] };
  } };
  const config = validateScheme({ services: Object.fromEntries(keys.map(key => [key, 1])), concurrency: { 'custom-dft': 2 } });
  const serviceAddresses = Object.fromEntries(keys.map(key => [key, `ws://${key}.example.test/start`]));
  const items = await generateTrialQuestions({ generator, scheme: config });
  assert.deepEqual(requests.map(input => input.serviceKey).sort(), [...keys].sort());
  assert.ok(requests.every(input => input.generationMode === 'service'));

  const dispatched = [];
  const evaluations = { async createBatchRun(input, options) { dispatched.push({ input, options }); } };
  const service = createTrialBatchService({ repository: {}, evaluations, generator, serviceAddresses });
  let submitted = false;
  await service.dispatchPlan({ id: 'batch', items, serviceAddresses, configSnapshot: { config } }, {
    async submitted() { submitted = true; },
  });
  assert.equal(submitted, true);
  assert.deepEqual(dispatched.map(({ input }) => input.serviceKey).sort(), [...keys].sort());
  assert.ok(dispatched.every(({ input, options }) => options.expectedAddress === serviceAddresses[input.serviceKey] && input.concurrencyLimits['custom-dft'] === 2));
});

test('手动批次以个人身份派发，幂等重试复用原批次和题目', async () => {
  let plan; const calls = [];
  const repository = {
    async find(user, key) { return plan && user === plan.ownerUserId && key === 'request-1' ? structuredClone(plan) : null; },
    async ownershipReady() { return true; },
    async create(input) { plan = { id: input.id, state: 'generating', ownerUserId: input.userId, configSnapshot: input.configSnapshot, serviceAddresses: input.serviceAddresses, ruleSnapshot: input.ruleSnapshot }; return { plan: structuredClone(plan), reused: false }; },
    async get() { return structuredClone(plan); },
    async ready(id, items) { plan.items = items; plan.state = 'dispatching'; return true; },
    async submitted() { plan.state = 'submitted'; },
    async fail(id, error) { plan.state = 'failed'; plan.error = error; },
  };
  const addresses = { 'alpha-combined-rsi': 'ws://combined.test', 'alpha-rsi': 'ws://alpha.test' };
  const evaluations = { async createBatchRun(input, options) { calls.push({ input, options }); } };
  const trialService = createTrialBatchService({ repository: {}, evaluations, generator: generator(), serviceAddresses: addresses });
  const service = createManualBatchService({ repository, generator: generator(), serviceAddresses: addresses, trialService, schemes: {} });
  const manufacturing = small();
  manufacturing.services['alpha-combined-rsi'] = 0;
  manufacturing.rsiManufacturingCount = 1;
  const checked = [];
  await assert.rejects(service.create({ config: manufacturing, userId: 'user-a', key: 'permission-check', checkServiceAccess(key) {
    checked.push(key);
    if (key === 'alpha-combined-rsi') throw Object.assign(new Error('服务未授权'), { code: 'EVALUATION_ACCESS_DENIED' });
  } }), { code: 'EVALUATION_ACCESS_DENIED' });
  assert.ok(checked.includes('alpha-combined-rsi'));
  assert.equal(plan, undefined);
  const quotaError = Object.assign(new Error('出题额度已用完'), { status: 429, code: 'GENERATION_RATE_LIMITED' });
  const noQuota = () => { throw quotaError; };
  await assert.rejects(service.create({ config: small(), userId: 'user-a', key: 'exhausted', questionQuota: noQuota }), { status: 429 });
  assert.equal(plan, undefined);
  const quotaChecks = [];
  const first = await service.create({ config: small(), userId: 'user-a', key: 'request-1', questionQuota: consume => quotaChecks.push(consume) });
  for (let i = 0; i < 20 && plan.state !== 'submitted'; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(plan.state, 'submitted'); assert.equal(calls.length, 6);
  assert.equal(plan.configSnapshot.rsiQuestionLayout, 'shared-v2');
  assert.ok(calls.every(call => call.input.ownerUserId === 'user-a'));
  for (let i = 0; i < 3; i++) {
    const left = calls.find(call => call.options.key.endsWith(`:alpha-combined-rsi:${i}`)).input;
    const right = calls.find(call => call.options.key.endsWith(`:alpha-rsi:${i}`)).input;
    assert.equal(left.question, right.question); assert.equal(left.questionKind, 'composition'); assert.equal(right.questionKind, 'composition');
    assert.equal(left.comparisonGroupId, undefined); assert.equal(right.comparisonGroupId, undefined);
  }
  assert.equal(quotaChecks[0], false);
  assert.ok(quotaChecks.includes(true));
  const again = await service.create({ config: small(), userId: 'user-a', key: 'request-1', questionQuota: noQuota });
  assert.equal(again.batchId, first.batchId); assert.equal(again.reused, true); assert.equal(calls.length, 6);
  const changed = small(); changed.services['alpha-rsi'] = 2;
  await assert.rejects(service.create({ config: changed, userId: 'user-a', key: 'request-1' }), { code: 'BATCH_IDEMPOTENCY_CONFLICT' });
});

test('制备专项与同题配比分别派发，旧快照不添加新题型标记', async () => {
  const config = small(); config.rsiManufacturingCount = 2;
  const addresses = { 'alpha-combined-rsi': 'ws://combined.test', 'alpha-rsi': 'ws://alpha.test' };
  const items = await generateTrialQuestions({ generator: generator(), scheme: config });
  const calls = [];
  const service = createTrialBatchService({ repository: {}, generator: {}, serviceAddresses: addresses,
    evaluations: { async createBatchRun(input) { calls.push(input); } } });
  await service.dispatchPlan({ id: 'new', items, serviceAddresses: addresses, configSnapshot: { config, rsiQuestionLayout: 'shared-v1' } }, { async submitted() {} });
  assert.equal(calls.length, 8);
  assert.equal(calls.filter(item => item.questionKind === 'composition').length, 6);
  assert.equal(calls.filter(item => item.questionKind === 'manufacturing' && item.serviceKey === 'alpha-combined-rsi').length, 2);
  assert.ok(calls.every(item => !item.comparisonGroupId));

  const oldConfig = small(); delete oldConfig.rsiManufacturingCount;
  const oldItems = { 'alpha-rsi': ['历史配比测试题目第一条', '历史配比测试题目第二条', '历史配比测试题目第三条'], 'alpha-combined-rsi': ['历史制备测试题目第一条', '历史制备测试题目第二条', '历史制备测试题目第三条'] };
  calls.length = 0;
  await service.dispatchPlan({ id: 'old', items: oldItems, serviceAddresses: addresses, configSnapshot: { config: oldConfig } }, { async submitted() {} });
  assert.equal(calls.length, 6);
  assert.ok(calls.every(item => item.questionKind === undefined));
  assert.deepEqual(oldItems['alpha-combined-rsi'][0], '历史制备测试题目第一条');
});

test('新批次未选 1110 时 1109 的题全部按制备专项出题和标记，旧快照保持原题型', async () => {
  const config = small(); config.services['alpha-rsi'] = 0;
  const addresses = { 'alpha-combined-rsi': 'ws://combined.test', 'alpha-rsi': 'ws://alpha.test' };
  let plan; let index = 0; const calls = []; const inputs = [];
  const repository = {
    async create(value) { plan = { ...value, state: 'generating' }; return true; },
    async get() { return structuredClone(plan); }, async ready(id, items) { plan.items = items; plan.state = 'dispatching'; return true; },
    async submitted() { plan.state = 'submitted'; }, async fail(id, error) { plan.state = 'failed'; plan.error = error; },
  };
  const evaluations = { async createBatchRun(input) { calls.push(input); } };
  const service = createTrialBatchService({ repository, evaluations, serviceAddresses: addresses,
    generator: { async generate(input) { inputs.push(input); return { items: Array.from({ length: input.count }, () => ({ question: `${input.questionKind} 材料测评问题，第 ${++index} 题。` })) }; } },
    schemes: { async nightly() { return { id: 'scheme', name: '只测 1109', version: 3, config }; } } });
  await service.prepare('2026-11-24');
  await service.dispatch('2026-11-24');
  assert.equal(plan.configSnapshot.rsiQuestionLayout, 'shared-v2');
  assert.deepEqual(Object.keys(plan.items), ['alpha-combined-rsi']);
  assert.deepEqual(inputs.map(input => [input.serviceKey, input.questionKind, input.count]), [['alpha-combined-rsi', 'manufacturing', 3]]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.serviceKey === 'alpha-combined-rsi' && call.questionKind === 'manufacturing'));

  calls.length = 0;
  const oldItems = { 'alpha-combined-rsi': ['历史配比测试题目第一条', '历史配比测试题目第二条', '历史配比测试题目第三条'] };
  await service.dispatchPlan({ id: 'old', items: oldItems, serviceAddresses: addresses, configSnapshot: { config, rsiQuestionLayout: 'shared-v1' } }, { async submitted() {} });
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.questionKind === 'composition'));
});

test('夜间新计划保存方案快照，按原配比派发而不是硬编码320次', async () => {
  let plan; const calls = [];
  const repository = {
    async create(value) { plan = { ...value, state: 'generating' }; return true; },
    async get() { return structuredClone(plan); }, async ready(id, items) { plan.items = items; plan.state = 'dispatching'; return true; },
    async submitted() { plan.state = 'submitted'; }, async fail(id, error) { plan.state = 'failed'; plan.error = error; },
  };
  const config = small();
  const schemes = { async nightly() { return { id: 'scheme', name: '小批次', version: 2, config }; } };
  const evaluations = { async createBatchRun(input) { calls.push(input); } };
  const serviceAddresses = { 'alpha-combined-rsi': 'ws://combined.test', 'alpha-rsi': 'ws://alpha.test' };
  const service = createTrialBatchService({ repository, evaluations, generator: generator(), serviceAddresses, schemes });
  await service.prepare('2026-11-04');
  await service.dispatch('2026-11-04');
  assert.equal(calls.length, 6); assert.equal(plan.configSnapshot.scheme.version, 2); assert.equal(plan.state, 'submitted');
});

test('夜间与手动派发携带方案配置的每服务并发', async () => {
  let plan; const calls = [];
  const repository = {
    async create(value) { plan = { ...value, state: 'generating' }; return true; },
    async get() { return structuredClone(plan); }, async ready(id, items) { plan.items = items; plan.state = 'dispatching'; return true; },
    async submitted() { plan.state = 'submitted'; }, async fail(id, error) { plan.state = 'failed'; plan.error = error; },
  };
  const config = small();
  config.concurrency = { 'alpha-combined-rsi': 2, 'alpha-rsi': 2 };
  const schemes = { async nightly() { return { id: 'scheme', name: '小批次', version: 2, config }; } };
  const evaluations = { async createBatchRun(input) { calls.push(input); } };
  const serviceAddresses = { 'alpha-combined-rsi': 'ws://combined.test', 'alpha-rsi': 'ws://alpha.test' };
  const service = createTrialBatchService({ repository, evaluations, generator: generator(), serviceAddresses, schemes });
  await service.prepare('2026-11-04');
  await service.dispatch('2026-11-04');
  assert.equal(calls.length, 6);
  assert.ok(calls.every(call => call.concurrencyLimits && call.concurrencyLimits['alpha-combined-rsi'] === 2 && call.concurrencyLimits['alpha-rsi'] === 2));
});

test('旧方案投影到新批次时停用旧服务及同题对比', () => {
  const legacy = {
    pools: { aviation: 3, synthesis: 3 },
    services: {
      alloy: { aviation: 2, synthesis: 1 }, 'alpha-rsi': { aviation: 0, synthesis: 3 },
      synthesis: { aviation: 0, synthesis: 3 }, literature: { aviation: 0, synthesis: 0 },
      'literature-aircraft': { aviation: 0, synthesis: 0 }, 'mission-material': { aviation: 0, synthesis: 0 },
      'new-material': { aviation: 0, synthesis: 0 },
    },
    compareSynthesisAlpha: true,
  };
  const upgraded = upgradeComparisonScheme(legacy);
  assert.equal(upgraded.compareAlloyAlpha, false);
  assert.equal(upgraded.compareSynthesisAlpha, false);
  assert.equal(upgraded.services.alloy, 0); assert.equal(upgraded.services.synthesis, 0);
  assert.equal(upgraded.services['alpha-rsi'], 3); assert.equal(legacy.services.alloy.aviation, 2);
});

test('旧配置投影后创建的新批次，原请求重试仍复用原批次', async () => {
  const config = structuredClone(DEFAULT_SCHEME);
  for (const key of SERVICE_KEYS) config.services[key] = ['alloy', 'alpha-rsi'].includes(key) ? 3 : 0;
  config.compareAlloyAlpha = true;
  let plan;
  const repository = {
    async find() { return plan || null; }, async ownershipReady() { return true; },
    async create(input) { plan = { id: input.id, state: 'submitted', configSnapshot: input.configSnapshot }; return { plan, reused: false }; },
    async get() { return plan; },
  };
  const service = createManualBatchService({ repository, generator: {}, serviceAddresses: { 'alpha-rsi': 'ws://alpha.test' }, trialService: {}, schemes: {} });
  const first = await service.create({ config, userId: 'alice', key: 'legacy-request' });
  const second = await service.create({ config, userId: 'alice', key: 'legacy-request' });
  assert.equal(second.batchId, first.batchId); assert.equal(second.reused, true);
  assert.equal(plan.configSnapshot.config.services.alloy, 0);
  assert.equal(plan.configSnapshot.config.compareAlloyAlpha, false);
});
