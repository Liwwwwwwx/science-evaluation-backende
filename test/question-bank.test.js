const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createQuestionBankService } = require('../src/question-bank/service');
const { createEvalQuestionBankRepository } = require('../src/question-bank/repository');
const { createQuestionBankGenerationService } = require('../src/question-bank/generation');
const { createRunQuestionResolver, canonicalScenarioRoundQuestion } = require('../src/runs/question-resolver');
const { DOMAINS } = require('../src/question-bank/domains');

test('领域出题主题可省略，支持预设方向与自定义，旧服务请求仍要求主题', async () => {
  let prompt = ''; let calls = 0;
  const service = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async value => { calls++; prompt = value; return { questions: ['请设计芯片封装热管理性能验证实验。'] }; } } });
  const base = { domainKey: 'chip-packaging', count: 1 };
  await service.generate(base);
  assert.ok(prompt.includes('综合出题')); assert.ok(prompt.includes('芯片封装')); assert.ok(prompt.includes('自行选择'));
  for (const [focus, label] of Object.entries({ principles: '基础原理', design: '方案设计', comparison: '性能对比', validation: '实验验证', diagnosis: '问题诊断' })) {
    await service.generate({ ...base, focus, topic: '' }); assert.ok(prompt.includes(label));
    assert.ok(!prompt.includes('本批题型安排'));
  }
  await service.generate({ ...base, focus: 'custom', topic: '可靠性试验' }); assert.ok(prompt.includes('可靠性试验'));
  const previousCalls = calls;
  for (const input of [{ ...base, focus: 'unknown' }, { ...base, focus: 'custom', topic: ' ' }, { ...base, topic: null }, { serviceKey: 'alloy', count: 1 }]) {
    await assert.rejects(() => service.generate(input), e => e.code === 'QUESTION_GENERATION_INVALID');
  }
  assert.equal(calls, previousCalls);
});

test('综合出题按数量分配题型，领域方向进入提示且保持候选接口格式', async () => {
  const prompts = [];
  const service = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async prompt => { prompts.push(prompt); return { questions: ['请解释当前材料的结构与性能之间的关系。'] }; } } });
  for (const count of [1, 4, 10]) {
    const result = await service.generate({ domainKey: 'chip-packaging', count });
    assert.deepEqual(result.items[0], { domainKey: 'chip-packaging', question: '请解释当前材料的结构与性能之间的关系。' });
    const prompt = prompts.at(-1);
    assert.equal((prompt.match(/第\d+题：/g) || []).length, count);
    assert.ok(prompt.includes('互连与信号完整性'));
    assert.ok(prompt.includes('明确标为假设'));
  }
});

test('按领域生成候选，不绑定服务且拒绝未知领域', async () => {
  let prompt = '';
  const service = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async value => { prompt = value; return { questions: ['请分析芯片封装中热管理的主要挑战。'] }; } } });
  for (const domainKey of Object.keys(DOMAINS)) {
    const result = await service.generate({ domainKey, topic: '热管理', count: 1 });
    assert.equal(result.items[0].domainKey, domainKey);
    assert.equal(result.items[0].serviceKey, undefined);
    assert.ok(prompt.includes(DOMAINS[domainKey]));
  }
  await assert.rejects(() => service.generate({ domainKey: 'unknown', topic: '测试', count: 1 }), e => e.code === 'QUESTION_GENERATION_INVALID');
  await assert.rejects(() => service.generate({ domainKey: 'chip-packaging', serviceKey: 'alloy', topic: '测试', count: 1 }), e => e.code === 'QUESTION_GENERATION_INVALID');
});

test('按被测服务出题使用对应提示、支持选填主题并绑定目标服务', async () => {
  let prompt = ''; let calls = 0;
  const generator = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async value => { calls++; prompt = value; return { questions: [value.includes('服务标识为 alpha-rsi') ? '烘箱支架长期受热，请给出 3 种耐热不锈钢候选配方。' : '请检索并归纳航空发动机高温合金相关研究文献。'] }; } } });
  const labels = { 'mission-material': 'Mission 主服务', 'alpha-rsi': '材料配比 RSI', literature: '文献检索服务', 'literature-aircraft': '航空文献服务', alloy: '合金材料服务', synthesis: '合成制备服务', 'new-material': '新材料服务' };
  for (const [serviceKey, label] of Object.entries(labels)) {
    const result = await generator.generate({ generationMode: 'service', serviceKey, count: 1 });
    assert.equal(result.items[0].serviceKey, serviceKey);
    assert.equal(result.items[0].domainKey, undefined);
    assert.ok(prompt.includes(label));
    assert.ok(!prompt.includes('本批题型安排'));
  }
  await generator.generate({ generationMode: 'service', serviceKey: 'literature-aircraft', topic: '发动机合金', count: 1 });
  assert.ok(prompt.includes('发动机合金'));
  const previousCalls = calls;
  for (const input of [
    { generationMode: 'service', serviceKey: 'literature', domainKey: 'materials-rd', count: 1 },
    { generationMode: 'service', serviceKey: 'literature', focus: 'design', count: 1 },
    { generationMode: 'other', serviceKey: 'literature', topic: '测试', count: 1 },
    { generationMode: 'service', serviceKey: 'literature', topic: null, count: 1 },
  ]) await assert.rejects(() => generator.generate(input), e => e.code === 'QUESTION_GENERATION_INVALID');
  assert.equal(calls, previousCalls);
});

test('普通文献检索按九个领域分配具体对象，指定主题时只按主题找证据', async () => {
  let prompt;
  const generator = createQuestionBankGenerationService({ llm: {
    isConfigured: () => true,
    callJson: async value => { prompt = value; return { questions: ['请找出测量热接触电阻的研究，并指出测试条件。'] }; },
  } });
  const input = { generationMode: 'service', serviceKey: 'literature' };
  const fields = ['芯片 3D 堆叠封装', '太空计算', '算力卫星', '材料科学', '物理与仿真', '应用数学与科学计算', '量子材料与器件', '超导材料与应用', '民用核聚变'];
  for (const count of [1, 4, 9, 10]) {
    await generator.generate({ ...input, count });
    const slots = [...prompt.matchAll(/^第\d+题：(.+?)，(.+)$/gm)];
    assert.equal(slots.length, count);
    assert.ok(slots.every(([, field]) => fields.includes(field)));
    assert.equal(new Set(slots.map(([, field]) => field)).size, Math.min(count, fields.length));
    assert.equal(new Set(slots.map(([, field, scene]) => field + scene)).size, count);
    assert.match(prompt, /可定位原文/);
  }
  await generator.generate({ ...input, count: 3, topic: '湖泊沉积物定年' });
  assert.match(prompt, /湖泊沉积物定年/);
  assert.match(prompt, /各题均围绕用户指定的主题/);
  assert.doesNotMatch(prompt, /第\d+题：/);
  await generator.generate({ ...input, serviceKey: 'literature-aircraft', count: 1 });
  assert.doesNotMatch(prompt, /逐题按以下研究对象/);
});

test('两个 RSI 一律由模型按场景出题：只给场景、工况和性能，元素和配比交给系统，不附题库旧案例', async () => {
  const prompts = []; const exampleCalls = []; let kind = 'composition';
  const questions = [
    '航发排气段的薄壁支撑件在约 600°C 工作，想提高镍基合金的高温强度，给出三种候选配方',
    '电阻焊电极反复受热，想用导电导热好的铜合金，给出 3 种候选',
    '液氧温区约 90 K 的推进剂贮箱，想用低温韧性好的不锈钢，给出两组候选',
    '卫星支架想用铝合金，室温屈服强度不能低于 500 MPa，给出 4 组候选',
    '液氮温区 77 K 的低温结构件，想用兼顾强韧性的高熵合金，给出 3 种配方',
    '玻璃芯载板想用玻璃，模量高、介电常数低，比较两种配方',
    '叠层光伏顶电池想用钙钛矿，给出三种候选配方，比较预测带隙。',
  ];
  const generator = createQuestionBankGenerationService({
    caseExamples: async keys => { exampleCalls.push(keys); return ['旧配比服务参考案例']; },
    llm: { isConfigured: () => true, callJson: async prompt => { prompts.push(prompt); return { questions: questions.map(question => kind === 'manufacturing' ? `${question}，并考虑他们如何制备` : question) }; } },
  });
  for (const [serviceKey, questionKind, delivery] of [['alpha-combined-rsi', undefined, /只问配方和性能，不提制备/], ['alpha-combined-rsi', 'manufacturing', /每题都要请对方考虑这些候选配方如何制备/], ['alpha-rsi', 'composition', /只问配方和性能，不提制备/]]) {
    kind = questionKind || 'composition';
    const result = await generator.generate({ generationMode: 'service', serviceKey, count: questions.length, ...(questionKind ? { questionKind } : {}) });
    assert.deepEqual(result.items.map(item => item.question), questions.map(question => kind === 'manufacturing' ? `${question}，并考虑他们如何制备` : question));
    assert.ok(result.items.every(item => item.serviceKey === serviceKey));
    const prompt = prompts.at(-1);
    assert.match(prompt, delivery);
    assert.match(prompt, /本批出题安排/);
    for (const family of ['镍基高温合金', '铜合金', '不锈钢', '铝合金', '高熵合金', '芯片玻璃', '钙钛矿']) assert.ok(prompt.includes(family), family);
    assert.ok(!prompt.includes('旧配比服务参考案例'));
    assert.ok(!/给出最多20组候选|总和100%|LPBF_/.test(prompt), '提示词不应再沿用元素区间模板的要求');
  }
  assert.deepEqual(exampleCalls, []);
  kind = 'composition';
  await generator.generate({ generationMode: 'service', serviceKey: 'alpha-combined-rsi', topic: 'IN625', count: 2 });
  assert.ok(prompts.at(-1).includes('"IN625"'));
  await generator.generate({ generationMode: 'service', serviceKey: 'alloy', count: 1 });
  assert.deepEqual(exampleCalls, [['alloy']]);
  assert.ok(prompts.at(-1).includes('旧配比服务参考案例'));
});

test('对比出题已停用且不调用模型', async () => {
  let calls = 0;
  const generator = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async () => { calls++; return {}; } } });
  await assert.rejects(generator.generate({ generationMode: 'comparison', serviceKeys: ['alloy', 'alpha-rsi'], count: 1 }), { code: 'COMPARISON_DISABLED' });
  assert.equal(calls, 0);
});





test('批次优化出题只保留带具体数值约束并要求候选比较的题目', async () => {
  let prompt = '';
  const generator = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async value => { prompt = value; return { questions: [
    '请解释镍基高温合金中γ′相沉淀强化的机制。',
    '某高温合金在700℃，要求室温屈服≥假设门槛，请给出 2 组 wt.% 配比候选并排序。',
    '请针对700℃、屈服强度≥900 MPa 的航空高温合金，给出 2–3 组 wt.% 成分候选并排序。',
  ] }; } } });
  const result = await generator.generate({ serviceKey: 'literature-aircraft', focus: 'optimization', topic: '航空航天高温合金', count: 2 });
  assert.equal(result.items.length, 1);
  assert.match(result.items[0].question, /配比|成分/);
  assert.match(prompt, /配比\/配方或工艺优化任务/);
  assert.match(prompt, /本批题型安排/);
  assert.match(prompt, /数值约束/);
  assert.match(prompt, /不能用“假设门槛\/待定上限”代替/);
});

test('服务题确认保存后保留绑定，其他服务不能使用该题', async () => {
  const generator = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async () => ({ questions: ['请检索航空发动机高温合金研究文献并归纳结果。'] }) } });
  const generated = await generator.generate({ generationMode: 'service', serviceKey: 'literature-aircraft', count: 1 });
  const bank = createQuestionBankService({
    insertRandomQuestionsAtomic: async items => ({ items, created: items.length, reused: 0 }),
    insertFixedQuestionsAtomic: async items => items,
  });
  for (const result of [await bank.saveRandom(generated), await bank.import(generated)]) {
    const item = result.items[0];
    assert.equal(item.serviceKey, 'literature-aircraft');
    const resolve = createRunQuestionResolver({ getQuestion: async () => ({ ...item, layer: 'base', status: 'active', sourceType: 'random' }) });
    const input = { question: item.question, questionId: item.id, datasetVersion: item.datasetVersion, sourceType: 'random', serviceKey: 'literature-aircraft' };
    assert.equal(await resolve(input), null);
    await assert.rejects(() => resolve({ ...input, serviceKey: 'literature' }), e => e.code === 'QUESTION_NOT_RUNNABLE');
  }
});

test('测试集题标记适用服务后可被两个材料服务使用', async () => {
  const row = { layer: 'base', status: 'active', sourceType: 'fixed', serviceKey: 'alloy', applicableServices: ['alloy', 'alpha-rsi'], question: '测试题面内容', criteria: null };
  const resolve = createRunQuestionResolver({ getQuestion: async () => row });
  const base = { question: '测试题面内容', questionId: 'q', datasetVersion: 'v', sourceType: 'fixed' };
  assert.equal(await resolve({ ...base, serviceKey: 'alloy' }), null);
  assert.equal(await resolve({ ...base, serviceKey: 'alpha-rsi' }), null);
  await assert.rejects(() => resolve({ ...base, serviceKey: 'literature' }), e => e.code === 'QUESTION_NOT_RUNNABLE');
  const limited = createRunQuestionResolver({ getQuestion: async () => ({ ...row, applicableServices: ['alloy'] }) });
  await assert.rejects(() => limited({ ...base, serviceKey: 'alpha-rsi' }), e => e.code === 'QUESTION_NOT_RUNNABLE');
});

test('场景题启动恢复首轮规范题面并保存不可变计划快照', async () => {
  const plan = {
    version: 1,
    title: '头盔热管理设计流程',
    goal: '完成一套可验收的通勤电动自行车头盔热管理方案。',
    teamKeys: ['code', 'file-analysis'],
    rounds: [
      { round: 1, question: '请先分析这份头盔热管理需求并列出关键约束。', teamKeys: ['file-analysis'], inputs: [{ kind: 'inline', description: '工况', content: '环境温度为 35°C，目标质量不超过 450 g。' }], deliverable: '约束清单', acceptance: ['列出环境温度和质量约束'] },
      { round: 2, question: '基于上一轮约束，给出可运行的校核脚本。', teamKeys: ['code'], inputs: [{ kind: 'previous', description: '使用上一轮约束', fromRound: 1 }], deliverable: '校核脚本', acceptance: ['脚本可运行'] },
    ],
  };
  const row = { layer: 'base', status: 'active', sourceType: 'scenario', serviceKey: 'mission-material', question: plan.title, criteria: null, scenarioPlan: plan };
  const resolve = createRunQuestionResolver({ getQuestion: async () => row });
  const first = canonicalScenarioRoundQuestion(plan.rounds[0]);
  const result = await resolve({ question: first, questionId: 'scenario-1', datasetVersion: 'scenario-v1', sourceType: 'scenario', serviceKey: 'alpha-web-material' });
  assert.equal(result.question, first);
  assert.deepEqual(result.scenario.plan, plan);
  assert.notEqual(result.scenario.plan, plan);
  await assert.rejects(() => resolve({ question: '改过的首轮', questionId: 'scenario-1', datasetVersion: 'scenario-v1', sourceType: 'scenario', serviceKey: 'alpha-web-material' }), e => e.code === 'QUESTION_TEXT_CONFLICT');
  await assert.rejects(() => resolve({ question: first, questionId: 'scenario-1', datasetVersion: 'scenario-v1', sourceType: 'scenario', serviceKey: 'alloy' }), e => e.code === 'SCENARIO_SERVICE_UNSUPPORTED');
});

test('新材料 RSI 按场景出题：点名化学式和元素集合的题被丢弃，参照写法可以保留化学式', async () => {
  const prompts = [];
  const generator = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async prompt => { prompts.push(prompt); return { questions: [
    '给定化学式BaTiO3，请生成一个钙钛矿结构CIF。',
    '在元素范围{Ca,Ti,O}内，生成一个钙钛矿候选CIF。',
    '低轨太阳翼想用无铅钙钛矿，能找几种带隙在 1.3–1.7 eV 的晶体并给出材料结构文件',
    '想做类似 LiNbO3 的压电晶体，但希望不含稀有元素，能找出几种并给我结构文件',
  ] }; } } });
  const result = await generator.generate({ generationMode: 'service', serviceKey: 'new-material-rsi', count: 8 });
  assert.deepEqual(result.items.map(item => item.question), [
    '低轨太阳翼想用无铅钙钛矿，能找几种带隙在 1.3–1.7 eV 的晶体并给出材料结构文件',
    '想做类似 LiNbO3 的压电晶体，但希望不含稀有元素，能找出几种并给我结构文件',
  ]);
  assert.ok(result.items.every(item => item.serviceKey === 'new-material-rsi' && item.domainKey === undefined));
  assert.match(prompts[0], /本批出题安排/);
  assert.match(prompts[0], /不列元素范围或元素集合/);
  assert.match(prompts[0], /单胞原子数不超过 20/);
  for (const family of ['钙钛矿', '氧化物', '氮化物', '硫族化合物', '卤化物', '金属间化合物', '磷酸盐', '硅酸盐']) assert.ok(prompts[0].includes(family), family);
});

test('服务题过滤无效、重复及超长候选，模型无有效结果时返回错误', async () => {  let candidates = ['请说明适合该材料的制备条件和验证方法。', '请说明适合该材料的制备条件和验证方法。', '太短', '过'.repeat(201)];
  const generator = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async () => ({ questions: candidates }) } });
  const result = await generator.generate({ generationMode: 'service', serviceKey: 'synthesis', count: 4 });
  assert.deepEqual(result.items, [{ serviceKey: 'synthesis', question: candidates[0] }]);
  candidates = ['太短'];
  await assert.rejects(() => generator.generate({ generationMode: 'service', serviceKey: 'synthesis', count: 1 }), e => e.code === 'QUESTION_GENERATION_EMPTY');
});

test('题库只接受 science_admin 连接', async () => {
  const repo = createEvalQuestionBankRepository({ pool: { query: async () => ({ rows: [{ name: 'other' }] }), connect: async () => { throw new Error('must not connect'); } } });
  await assert.rejects(() => repo.listQuestionsPaged(), /science_admin/);
});

test('双服务题库筛选校验两服务并传递长度限制', async () => {
  let query;
  const service = createQuestionBankService({ findMissingFixedCaseBaselines: async () => [], listQuestionsPaged: async input => { query = input; return { items: [], total: 0 }; } });
  const valid = new URLSearchParams({ runnableFor: 'alloy', comparisonWith: 'alpha-rsi', maxLength: '500', testSet: '材料研发测试案例集' });
  assert.equal((await service.list(valid)).comparisonFiltered, true);
  assert.equal(query.runnableFor, 'alloy'); assert.equal(query.comparisonWith, 'alpha-rsi'); assert.equal(query.maxLength, 500); assert.equal(query.testSet, '材料研发测试案例集');
  for (const params of [
    { comparisonWith: 'alpha-rsi' }, { runnableFor: 'alloy', comparisonWith: 'alloy' },
    { runnableFor: 'alloy', comparisonWith: 'unknown' }, { runnableFor: 'alloy', maxLength: '0' },
    { runnableFor: 'alloy', maxLength: '201.5' }, { runnableFor: 'alloy', maxLength: '501' },
    { runnableFor: 'alloy', testSet: '过'.repeat(101) },
  ]) await assert.rejects(service.list(new URLSearchParams(params)), { code: 'INVALID_QUERY' });
  const sets = createQuestionBankService({ listTestSets: async () => [{ name: '材料研发测试案例集', count: 2 }] });
  assert.deepEqual(await sets.testSets(), { items: [{ name: '材料研发测试案例集', count: 2 }] });
});

test('双服务检索在数据库中同时限制两个服务、题型规则和题长', async () => {
  let selected;
  const repo = createEvalQuestionBankRepository({ pool: { connect: async () => { throw Error('不应写入'); }, async query(sql, params) {
    if (sql.includes('current_database()')) return { rows: [{ name: 'science_admin' }] };
    selected = { sql, params }; return { rows: [] };
  } } });
  await repo.listQuestionsPaged({ runnableFor: 'alloy', comparisonWith: 'alpha-rsi', maxLength: 500 });
  assert.match(selected.sql, /service_key = \$2 OR applicable_services @> ARRAY\[\$2\]::text\[\]/);
  assert.match(selected.sql, /service_key = \$3 OR applicable_services @> ARRAY\[\$3\]::text\[\]/);
  assert.match(selected.sql, /criteria IS NULL/);
  assert.match(selected.sql, /char_length\(btrim\(question\)\) <= \$4/);
  assert.deepEqual(selected.params.slice(0, 4), ['active', 'alloy', 'alpha-rsi', 500]);
});

test('题库接口校验登录、读写权限、来源与写入开关', async t => {
  const authService = { authenticate: async token => {
    if (token === 'reader') return { permissions: ['team-services:read'] };
    if (token === 'writer' || token === 'admin') return { username: token, permissions: ['team-services:read', 'team-services:write'] };
    throw Object.assign(new Error('请先登录'), { status: 401, code: 'UNAUTHORIZED' });
  } };
  const bank = { list: async () => ({ items: [], total: 0 }), testSets: async () => ({ items: [] }), get: async (id, datasetVersion) => ({ id, datasetVersion, question: '测试题目内容' }), import: async () => ({ items: [] }) };
  const server = createApp({ token: 'x'.repeat(32), authService, questionBank: bank, publicOrigin: 'http://localhost:6715' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, cookie = '') => fetch(base + '/api/question-bank/' + path, { headers: { cookie } });
  const post = (cookie, origin = 'http://localhost:6715') => fetch(base + '/api/question-bank/import', { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify({ items: [] }) });
  assert.equal((await get('questions')).status, 401);
  assert.equal((await get('questions', 'evaluation_session=reader')).status, 200);
  assert.equal((await get('test-sets')).status, 401);
  assert.equal((await get('test-sets', 'evaluation_session=reader')).status, 200);
  const detail = await get('question?id=q&datasetVersion=v1', 'evaluation_session=reader');
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).question.datasetVersion, 'v1');
  assert.equal((await get('question?id=q&datasetVersion=v1')).status, 401);
  assert.equal((await post('evaluation_session=reader')).status, 403);
  const randomDenied = await fetch(base + '/api/question-bank/random-save', { method: 'POST', headers: { cookie: 'evaluation_session=reader', origin: 'http://localhost:6715', 'content-type': 'application/json' }, body: '{"items":[]}' });
  assert.equal(randomDenied.status, 403);
  assert.equal((await post('evaluation_session=writer', 'http://evil.invalid')).status, 403);
  assert.equal((await post('evaluation_session=writer')).status, 403);
  const disabled = await post('evaluation_session=admin');
  assert.equal(disabled.status, 503); assert.equal((await disabled.json()).error.code, 'QUESTION_BANK_WRITE_DISABLED');
});

test('内置题去重和输入校验发生在写入前', async () => {
  const service = createQuestionBankService({ insertFixedQuestionsAtomic: async () => { throw new Error('must not write'); } });
  const original = require('../src/question-bank/builtin-cases.json')[0];
  await assert.rejects(() => service.import({ items: [{ serviceKey: original.serviceKey, question: original.question }] }), e => e.code === 'FIXED_CASE_DUPLICATE');
  await assert.rejects(() => service.import({ items: [{ serviceKey: 'alloy', question: '短题' }] }), e => e.code === 'FIXED_CASE_QUESTION_INVALID');
});

test('随机题保存校验并沿用旧系统身份，按批次拒绝重复', async () => {
  const service = createQuestionBankService({ insertRandomQuestionsAtomic: async items => ({ items, created: items.length, reused: 0 }) });
  const item = { serviceKey: 'alloy', question: '请比较两种合金在高温环境中的力学性能。' };
  const result = await service.saveRandom({ items: [item] });
  assert.match(result.items[0].id, /^rnd:alloy:[a-f0-9]{12}$/);
  assert.equal(result.items[0].datasetVersion, 'gen-v1');
  await assert.rejects(() => service.saveRandom({ items: [item, item] }), e => e.code === 'RANDOM_QUESTION_DUPLICATE');
  await assert.rejects(() => service.saveRandom({ items: [] }), e => e.code === 'RANDOM_QUESTION_ITEMS_INVALID');
});

test('材料成分配比出题拒绝纯工艺题，只保留带 wt.% 的成分题', async () => {
  let prompt = '';
  const generator = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async value => { prompt = value; return { questions: [
    '请优化镍基高温合金的固溶与时效工艺，要求晶粒≤50μm，比较三组温度/时间方案并排序。',
    '设计航空发动机粉末高温合金盘件成分，要求室温屈服≥1000MPa、密度≤8.3g/cm³，给出2–3组Co、Cr、W、Al、Ti、Ta配比（合计100wt.%）并排序。',
  ] }; } } });
  const result = await generator.generate({ serviceKey: 'literature-aircraft', focus: 'composition', topic: '航空高温合金成分配比', count: 2 });
  assert.equal(result.items.length, 1);
  assert.match(result.items[0].question, /成分/);
  assert.match(prompt, /材料成分配比设计任务/);
  assert.match(prompt, /不要以工艺优化/);
  assert.match(prompt, /合计 100%/);
});

test('高级研究随机一题默认按物理泛化出题，显式主题优先', async () => {
  const prompts = [];
  const generator = createQuestionBankGenerationService({ llm: { isConfigured: () => true, callJson: async prompt => {
    prompts.push(prompt);
    return { questions: ['如何通过独立测量验证预测结果？'] };
  } } });
  const input = { generationMode: 'service', serviceKey: 'advanced_research', count: 1, focus: 'general' };
  await generator.generate(input);
  await generator.generate({ ...input, topic: '天文观测数据校准' });
  await generator.generate({ ...input, serviceKey: 'mission-material' });
  assert.match(prompts[0], /MoE 物理泛化.*训练工况.*目标工况.*独立验证/);
  assert.match(prompts[1], /天文观测数据校准/);
  assert.doesNotMatch(prompts[1], /MoE 物理泛化/);
  assert.doesNotMatch(prompts[2], /MoE 物理泛化/);
});
