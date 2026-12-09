const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createQuestionBankService } = require('../src/question-bank/service');
const { createUnifiedEvaluationAdapters } = require('../src/runs/unified-evaluation-adapters');

test('自定义服务复用 alpha-rsi 协议时不叠加等待重试包装', async () => {
  let starts = 0;
  const evaluator = {
    serviceAdapterKey: 'alpha-rsi',
    async startQuestionRun() {
      starts += 1;
      return { run: { id: 'alpha-native' }, completion: Promise.resolve({ status: 'done', details: { result: { status: 'waiting_for_input', user_conclusion: '等待用户确认' } } }) };
    },
  };
  const adapter = createUnifiedEvaluationAdapters({ 'custom-alpha': evaluator }, { adapterKeys: { 'custom-alpha': 'alpha-rsi' } })['custom-alpha'];
  const started = await adapter.start({ question: '请比较两种材料的配比性能。' }, () => {});
  const result = await started.completion;
  assert.equal(starts, 1);
  assert.equal(result.status, 'done');
  assert.equal(result.details.autoRetry, undefined);
});

test('出题服务目录按题库读取权限返回可选场景，不暴露地址和提示词', async t => {
  const service = { key: 'custom-material', label: '材料研究', adapterKey: 'literature', address: 'private-address',
    generation: { prompt: 'private-prompt', scenarios: [{ id: 'compare', name: '比较实验', description: 'private-description', examples: ['private-example'] }] } };
  const app = createApp({ token: 'x'.repeat(40), publicOrigin: 'http://localhost', questionBank: {},
    serviceSettings: { list: async () => ({ items: [service] }) },
    authService: { authenticate: async id => ({ permissions: id === 'reader' ? ['team-services:read'] : [] }) } });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const url = `http://127.0.0.1:${app.address().port}/api/question-bank/generation-services`;
  assert.equal((await fetch(url)).status, 403);
  const response = await fetch(url, { headers: { cookie: 'evaluation_session=reader' } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { items: [{ key: service.key, label: service.label, adapterKey: 'literature', scenarios: [{ id: 'compare', name: '比较实验' }] }] });
});

test('本机专项只进入出题目录，生成时读取本机提示词和案例', async () => {
  const { createServiceSettings } = require('../src/runs/service-settings');
  const { createQuestionBankGenerationService } = require('../src/question-bank/generation');
  const options = { pool: { query: async sql => {
    assert.match(sql, /^SELECT /);
    return { rows: [] };
  } }, defaults: {}, factories: {} };
  const localGeneration = Object.fromEntries(['openfoam', 'lean-proof', 'self-iteration'].map(key => [key, {
    prompt: `${key} 的出题规则`,
    scenarios: [{ id: 'general', name: '综合出题', description: `${key} 的场景要求`, examples: [`${key} 的示例题面`] }],
  }]));
  const settings = createServiceSettings({ ...options, localGeneration });
  const catalog = (await settings.list({ includeLocalGeneration: true })).items;
  const ordinary = (await settings.list()).items;
  const defaultKeys = await createServiceSettings(options).keys();
  let prompt;
  const generator = createQuestionBankGenerationService({ getGenerationService: settings.getGenerationService,
    llm: { isConfigured: () => true, callJson: async value => {
      prompt = value;
      return { questions: ['请给出可独立核对的结果和验证方法。'] };
    } } });
  for (const key of Object.keys(localGeneration)) {
    assert.ok(catalog.some(item => item.key === key));
    assert.ok(!ordinary.some(item => item.key === key));
    assert.ok(!defaultKeys.includes(key));
    assert.equal((await generator.generate({ generationMode: 'service', serviceKey: key, count: 1 })).items[0].serviceKey, key);
    assert.ok(prompt.includes(`${key} 的出题规则`));
    assert.ok(prompt.includes(`${key} 的场景要求`));
    assert.ok(prompt.includes(`${key} 的示例题面`));
  }
  assert.deepEqual(Object.keys((await settings.runtime()).evaluators), []);
});

test('已接入的产品团队使用各自的首轮场景，生成结果保留对话服务标识', async () => {
  const { createServiceSettings } = require('../src/runs/service-settings');
  const { createQuestionBankGenerationService } = require('../src/question-bank/generation');
  const topics = { 'alpha-web-material': '候选材料', 'alpha-web-ic': '芯片', 'alpha-web-research': '科学现象' };
  const options = { pool: { query: async () => ({ rows: [] }) }, defaults: {}, factories: {} };
  const settings = createServiceSettings({ ...options, productServiceKeys: Object.keys(topics) });
  const catalog = (await settings.list({ includeLocalGeneration: true })).items;
  let prompt;
  const generator = createQuestionBankGenerationService({ getGenerationService: settings.getGenerationService,
    llm: { isConfigured: () => true, callJson: async value => {
      prompt = value;
      return { questions: ['在现有约束下可以先比较哪些方案？'] };
    } } });
  for (const [key, topic] of Object.entries(topics)) {
    assert.ok(catalog.find(item => item.key === key)?.generation.scenarios.length);
    const { items } = await generator.generate({ generationMode: 'service', serviceKey: key, count: 1 });
    assert.equal(items[0].serviceKey, key);
    assert.ok(prompt.includes(topic));
    assert.match(prompt, /首轮提问/);
    assert.equal(await createServiceSettings(options).getGenerationService(key), null);
  }
});

test('自定义服务生成的题面可以保存、导入和筛选，删除后不能继续新增该服务的题', async () => {
  const key = 'custom-qa';
  const item = { serviceKey: key, question: '如何比较两个研究的实验条件？' };
  let items = [{ key }];
  const repo = {
    insertRandomQuestionsAtomic: async rows => ({ items: rows }),
    insertFixedQuestionsAtomic: async rows => rows,
    listQuestionsPaged: async query => ({ serviceKey: query.runnableFor, items: [] }),
  };
  const bank = createQuestionBankService(repo, { listServices: async () => ({ items }) });
  assert.equal((await bank.saveRandom({ items: [item] })).items[0].serviceKey, key);
  assert.equal((await bank.import({ items: [item] })).items[0].serviceKey, key);
  assert.equal((await bank.list(new URLSearchParams({ runnableFor: key, source: 'random' }))).serviceKey, key);
  items = [];
  await assert.rejects(bank.saveRandom({ items: [item] }), { code: 'RANDOM_QUESTION_SERVICE_INVALID' });
});

test('保存服务配置后，新出题使用最新提示词和指定场景案例', { skip: !process.env.PGLITE_PACKAGE }, async t => {
  const { PGlite } = require(process.env.PGLITE_PACKAGE);
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const os = require('node:os');
  const { createServiceSettings } = require('../src/runs/service-settings');
  const { createQuestionBankGenerationService } = require('../src/question-bank/generation');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evaluation-generation-'));
  const setup = new PGlite(dir);
  await setup.exec('CREATE DATABASE science_admin');
  await setup.close();
  const db = new PGlite(dir, { database: 'science_admin' });
  t.after(async () => { await db.close(); await fs.rm(dir, { recursive: true }); });
  await db.exec(await fs.readFile(path.join(__dirname, '../migrations/016_evaluation_service_settings.sql'), 'utf8'));
  const query = (sql, params) => db.query(sql, params);
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const settings = createServiceSettings({ pool, defaults: {}, factories: {} });
  let request;
  const generator = createQuestionBankGenerationService({ getGenerationService: settings.getGenerationService,
    llm: { isConfigured: () => true, callJson: async prompt => {
      request = prompt;
      return { questions: ['请比较这两种测量方法在薄膜上的适用条件。'] };
    } } });
  const input = { serviceKey: 'literature', generationMode: 'service', scenarioId: 'film', count: 1 };
  const generation = { prompt: '服务通用要求甲', scenarios: [
    { id: 'film', name: '薄膜', description: '对照两种测量方法', examples: ['薄膜场景旧案例'] },
    { id: 'noise', name: '噪声', description: '测量环境噪声', examples: ['噪声场景案例'] },
  ] };
  const save = version => settings.save({ version, items: [{ key: 'literature', generation }] }, 'qa');
  const first = await save((await settings.list()).version);
  await generator.generate(input);
  assert.match(request, /服务通用要求甲/);
  assert.match(request, /薄膜场景旧案例/);
  assert.doesNotMatch(request, /噪声场景案例/);
  generation.prompt = '服务通用要求乙';
  generation.scenarios[0].examples = ['薄膜场景新案例'];
  await save(first.version);
  await generator.generate(input);
  assert.match(request, /服务通用要求乙/);
  assert.match(request, /薄膜场景新案例/);
  assert.doesNotMatch(request, /服务通用要求甲|薄膜场景旧案例|噪声场景案例/);
});

test('自定义服务保存后按适配器真实运行，删除后仍保留历史名称', { skip: !process.env.PGLITE_PACKAGE }, async t => {
  const { PGlite } = require(process.env.PGLITE_PACKAGE);
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const os = require('node:os');
  const { createServiceSettings } = require('../src/runs/service-settings');
  const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evaluation-runtime-'));
  const setup = new PGlite(dir);
  await setup.exec('CREATE DATABASE science_admin');
  await setup.close();
  const db = new PGlite(dir, { database: 'science_admin' });
  t.after(async () => { await db.close(); await fs.rm(dir, { recursive: true }); });
  await db.exec(await fs.readFile(path.join(__dirname, '../migrations/016_evaluation_service_settings.sql'), 'utf8'));
  const query = (sql, params) => db.query(sql, params);
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const calls = [];
  const rsiConfirmations = [];
  const factories = {
    literature: (address, meta) => ({
      serviceAddress: address,
      scoreMode: 'none',
      async startQuestionRun(body, { onText }) {
        calls.push({ address, meta, body });
        onText('自定义服务回答');
        return { run: { id: 'custom-native-run' }, completion: Promise.resolve({ status: 'done' }) };
      },
    }),
    'new-material-rsi': (address, meta) => ({
      serviceAddress: address,
      scoreMode: 'none',
      async startQuestionRun() {
        const taskId = 'evaluation-new-material-rsi-custom-task';
        const details = { progress: [{ stage: 'computing', text: '计算中' }], rsiConfirmation: { state: 'pending', taskId, since: new Date().toISOString() } };
        return { run: { id: taskId }, completion: Promise.resolve({ status: 'awaiting_snapshot', taskid: taskId, details }) };
      },
      async readRsiConfirmation(taskId, details) {
        rsiConfirmations.push({ taskId, adapterKey: meta.adapterKey });
        return { ...details, rsiConfirmation: { ...details.rsiConfirmation, state: 'confirmed', verification: 'passed' } };
      },
    }),
  };
  const settings = createServiceSettings({ pool, defaults: {}, factories });
  const key = 'custom-literature';
  const address = 'ws://8.8.8.8:1105/start';
  const saved = await settings.save({ version: 0, items: [{ key, create: true, adapterKey: 'literature', label: '可配置文献', address, enabled: true }] }, 'qa');
  assert.equal(saved.items.find(item => item.key === key).label, '可配置文献');
  const evaluations = createUnifiedEvaluationService({
    getServiceKeys: settings.keys,
    getEvaluators: async () => (await settings.runtime()).evaluators,
    executionTimeoutMs: 1000,
  });
  const started = await evaluations.start({ serviceKey: key, question: '请检索自定义服务的材料文献。' });
  started.subscribe(() => {});
  await started.nativeCompletion;
  assert.deepEqual(calls, [{ address, meta: { adapterKey: 'literature', serviceKey: key, label: '可配置文献' }, body: { question: '请检索自定义服务的材料文献。' } }]);
  const deleted = await settings.save({ version: saved.version, items: [{ key, deleted: true }] }, 'qa');
  assert.equal(deleted.items.some(item => item.key === key), false);
  assert.equal((await settings.labels())[key], '可配置文献');

  const rsiKey = 'custom-material-rsi';
  const rsiSaved = await settings.save({ version: deleted.version, items: [{ key: rsiKey, create: true, adapterKey: 'new-material-rsi', label: '自定义材料 RSI', address, enabled: true }] }, 'qa');
  const rsiEvaluations = createUnifiedEvaluationService({
    getServiceKeys: settings.keys,
    getEvaluators: async () => (await settings.runtime()).evaluators,
    executionTimeoutMs: 1000,
  });
  const rsiRun = await rsiEvaluations.start({ serviceKey: rsiKey, question: '请生成自定义材料 RSI 的候选结构。' });
  rsiRun.subscribe(() => {});
  const rsiResult = await rsiRun.nativeCompletion;
  assert.equal(rsiResult.status, 'done');
  assert.deepEqual(rsiConfirmations, [{ taskId: 'evaluation-new-material-rsi-custom-task', adapterKey: 'new-material-rsi' }]);
  assert.equal((await rsiEvaluations.get(rsiRun.runId)).run.adapterKey, 'new-material-rsi');
  assert.equal(rsiSaved.items.find(item => item.key === rsiKey).adapterKey, 'new-material-rsi');
});
