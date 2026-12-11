const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createQuestionBankGenerationService } = require('../src/question-bank/generation');
const { TEAM_KEYS, ScenarioPlanError, validateScenarioPlan } = require('../src/question-bank/scenario-plan');

const validPlan = () => ({
  version: 1,
  title: '传感器封装导热垫片试制',
  goal: '完成候选配方比较、称量脚本和首批试制单',
  teamKeys: ['composition', 'code'],
  rounds: [
    {
      question: '请给出两组导热垫片候选配方并说明各自取舍。',
      teamKeys: ['composition'],
      inputs: [{ kind: 'attachment', description: '允许使用的原料清单', filename: 'materials.csv', content: 'name,max_percent\nAlN,60\n' }],
      deliverable: '两组质量百分比配方',
      acceptance: ['每组配方质量百分比合计 100%', '只使用清单中的原料'],
    },
    {
      question: '我选择方案 B，请按 500 克批量给出可运行的称量脚本。',
      teamKeys: ['code'],
      inputs: [{ kind: 'previous', description: '上一轮确定的方案 B 配方', fromRound: 1 }],
      deliverable: '脚本和称量结果',
      acceptance: ['脚本可运行', '各项称量合计 500 克'],
    },
  ],
});

test('多轮场景计划校验输入来源、前轮引用和能力覆盖', () => {
  const plan = validateScenarioPlan(validPlan());
  assert.equal(plan.version, 1);
  assert.equal(plan.rounds[0].inputs[0].mimeType, 'text/csv; charset=utf-8');
  assert.equal(plan.rounds[1].inputs[0].fromRound, 1);
  assert.throws(() => validateScenarioPlan({ ...validPlan(), rounds: [validPlan().rounds[0], { ...validPlan().rounds[1], inputs: [] }] }), ScenarioPlanError);
  assert.throws(() => validateScenarioPlan({ ...validPlan(), teamKeys: [...TEAM_KEYS, 'invalid'] }), ScenarioPlanError);
});

test('按服务生成多轮题返回场景计划并把服务能力写入提示', async () => {
  let prompt = '';
  const generator = createQuestionBankGenerationService({
    llm: {
      model: 'test-model',
      isConfigured: () => true,
      callJson: async value => { prompt = value; return { items: [{ ...validPlan() }] }; },
    },
  });
  const result = await generator.generate({
    questionFormat: 'scenario', generationMode: 'service', serviceKey: 'alloy', roundCount: 2,
    teamKeys: ['composition', 'code'], topic: '传感器封装导热垫片',
  });
  assert.equal(result.model, 'test-model');
  assert.equal(result.items[0].serviceKey, 'alloy');
  assert.equal(result.items[0].question, '传感器封装导热垫片试制');
  assert.equal(result.items[0].scenarioPlan.rounds.length, 2);
  assert.match(prompt, /目标服务：合金材料（alloy）/);
  assert.match(prompt, /attachment/);
  assert.match(prompt, /previous/);
});

test('多轮题必须按服务生成并限制轮次与能力', async () => {
  const generator = createQuestionBankGenerationService({
    llm: { isConfigured: () => true, callJson: async () => ({ items: [validPlan()] }) },
  });
  await assert.rejects(() => generator.generate({ questionFormat: 'scenario', serviceKey: 'alloy', generationMode: 'domain', teamKeys: ['code'] }), { code: 'SCENARIO_GENERATION_INVALID' });
  await assert.rejects(() => generator.generate({ questionFormat: 'scenario', generationMode: 'service', serviceKey: 'alloy', roundCount: 7, teamKeys: ['code'] }), { code: 'SCENARIO_GENERATION_INVALID' });
  await assert.rejects(() => generator.generate({ questionFormat: 'scenario', generationMode: 'service', serviceKey: 'alloy', teamKeys: ['unknown'] }), { code: 'SCENARIO_GENERATION_INVALID' });
});

test('首轮读取附件时禁止缺失输入，且请求轮数必须完全匹配', () => {
  const plan = validPlan();
  plan.rounds[0].inputs = [];
  plan.rounds[0].question = '请读取附件中的规格书并提取热功率。';
  assert.throws(() => validateScenarioPlan(plan), /必须提供对应输入/);
});

test('平台材料模板会注入第一轮并保留可核对的引用', async () => {
  const generator = createQuestionBankGenerationService({
    llm: { isConfigured: () => true, callJson: async () => ({ items: [{ ...validPlan(), rounds: validPlan().rounds.map((round, index) => index === 0 ? { ...round, inputs: [] } : round) }] }) },
  });
  const result = await generator.generate({
    questionFormat: 'scenario', generationMode: 'service', serviceKey: 'alloy', roundCount: 2,
    teamKeys: ['composition', 'code'], materialTemplate: 'thermal-spec',
  });
  const first = result.items[0].scenarioPlan.rounds[0];
  assert.equal(first.inputs[0].filename, 'thermal-specification.pdf');
  assert.match(first.question, /thermal-specification\.pdf/);
  assert.ok(first.acceptance.some(item => item.includes('规格书第 1 页')));
});

test('PDF 只接受可打印的规格书模板，验收内容与输入源一致', () => {
  const { prepareScenarioMaterial, materialReference } = require('../src/question-bank/scenario-materials');
  const material = prepareScenarioMaterial('thermal-spec');
  const plan = validPlan();
  plan.rounds[0].inputs = [material];
  assert.equal(validateScenarioPlan(plan).rounds[0].inputs[0].filename, material.filename);
  assert.ok(materialReference(material).includes('孔距待确认'));
  plan.rounds[0].inputs[0] = { ...material, content: 'made up\fmaterial' };
  assert.throws(() => validateScenarioPlan(plan), /PDF/);
});

test('模型漏掉所选能力时自动重试，并把缺失原因带回提示', async () => {
  let calls = 0;
  const prompts = [];
  const invalid = validPlan();
  invalid.rounds = invalid.rounds.map(round => ({ ...round, teamKeys: ['composition'] }));
  const generator = createQuestionBankGenerationService({
    llm: {
      model: 'test-model', isConfigured: () => true,
      callJson: async prompt => { calls += 1; prompts.push(prompt); return { items: [calls === 1 ? invalid : validPlan()] }; }
    }
  });
  const result = await generator.generate({
    questionFormat: 'scenario', generationMode: 'service', serviceKey: 'alloy', roundCount: 2,
    teamKeys: ['composition', 'code'], topic: '传感器封装导热垫片'
  });
  assert.equal(calls, 2);
  assert.match(prompts[1], /上一次输出未通过校验/);
  assert.match(prompts[1], /physics|code|没有落到任何轮次/);
  assert.equal(result.items[0].scenarioPlan.rounds.length, 2);
});
