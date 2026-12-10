const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createQuestionBankGenerationService } = require('../src/question-bank/generation');
const { defaultGenerationConfig } = require('../src/question-bank/generation-config');
const { ALLOY, CRYSTAL } = require('../src/question-bank/scenario-questions');
const { LITERATURE_DIRECTIONS } = require('../src/question-bank/literature-questions');

test('默认配置带出实际使用的文献种子、合金/晶体用途和制备案例', () => {
  assert.match(defaultGenerationConfig('advanced_research').scenarios[0].description, /MoE 物理泛化.*训练工况.*目标工况.*独立验证/);
  const combined = defaultGenerationConfig('alpha-combined-rsi');
  const manufacturing = combined.scenarios.find(item => item.id === 'manufacturing');
  assert.deepEqual(manufacturing.examples, [...ALLOY.manufacturingSamples]);
  for (const [family, uses] of ALLOY.uses) {
    assert.match(manufacturing.description, new RegExp(family));
    for (const use of uses) assert.match(manufacturing.description, new RegExp(use.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  const crystal = defaultGenerationConfig('new-material-rsi').scenarios[0];
  assert.deepEqual(crystal.examples, [...CRYSTAL.samples]);
  for (const [family, uses] of CRYSTAL.uses) {
    assert.match(crystal.description, new RegExp(family));
    for (const use of uses) assert.match(crystal.description, new RegExp(use.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  const ordinaryMaterial = defaultGenerationConfig('new-material').scenarios[0];
  assert.deepEqual(ordinaryMaterial.examples, [...CRYSTAL.samples]);
  assert.doesNotMatch(ordinaryMaterial.description, /元素和具体化学式交给系统选择|单胞原子数不超过 20/);

  const literature = defaultGenerationConfig('literature');
  assert.equal(literature.scenarios.length, Object.keys(LITERATURE_DIRECTIONS).length);
  for (const direction of Object.values(LITERATURE_DIRECTIONS)) {
    const item = literature.scenarios.find(scenario => scenario.name === direction.name);
    assert.ok(item);
    assert.match(item.description, new RegExp(direction.name));
    for (const scene of direction.scenes) assert.match(item.description, new RegExp(scene.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.deepEqual(item.examples, direction.examples);
  }
});

test('自我迭代出题拒绝没有实际数据的题面占位', async () => {
  const prompts = [];
  const config = { key: 'self-iteration', label: '自我迭代', adapterKey: 'self-iteration',
    generation: { prompt: '现有自我迭代提示词', scenarios: [{ id: 'general', name: '综合出题', description: '固定留出样品评估', examples: [] }] } };
  const generator = createQuestionBankGenerationService({
    getGenerationService: async key => key === 'self-iteration' ? config : null,
    llm: { isConfigured: () => true, model: 'mock', callJson: async prompt => {
      prompts.push(prompt);
      return { questions: ['评估题面给定钙钛矿带隙模型在5条固定留出样品上的表现，输出逐条预测、实测、绝对误差和MAE(eV)，不重新训练。'] };
    } },
  });
  await assert.rejects(generator.generate({ generationMode: 'service', serviceKey: 'self-iteration', count: 1 }), { code: 'QUESTION_GENERATION_EMPTY' });
  assert.match(prompts[0], /自我迭代出题硬规则/);
  assert.match(prompts[0], /不得使用/);
});

test('服务配置提供器的自定义场景完全进入提示词并回写场景标识', async () => {
  const prompts = [];
  const longExample = `参考案例甲：${'约束与验证条件。'.repeat(80)}案例末尾保留`;
  const generator = createQuestionBankGenerationService({
    getGenerationService: async key => key === 'custom-service' ? {
      key,
      label: '自定义服务',
      adapterKey: 'alpha-combined-rsi',
      generation: {
        prompt: '只按管理员的新提示词出题',
        scenarios: [{ id: 'custom-scenario', name: '自定义场景', description: '只允许管理员指定的工况', examples: [longExample], questionKind: 'manufacturing' }],
      },
    } : null,
    llm: {
      isConfigured: () => true,
      model: 'mock',
      callJson: async prompt => { prompts.push(prompt); return { questions: ['请按管理员指定的工况给出候选配方并说明如何制备。'] }; },
    },
  });

  const result = await generator.generate({ generationMode: 'service', serviceKey: 'custom-service', scenarioId: 'custom-scenario', count: 1 });
  assert.deepEqual(result.items, [{ serviceKey: 'custom-service', question: '请按管理员指定的工况给出候选配方并说明如何制备。', scenarioId: 'custom-scenario' }]);
  assert.match(prompts[0], /只按管理员的新提示词出题/);
  assert.match(prompts[0], /只允许管理员指定的工况/);
  assert.match(prompts[0], /参考案例甲/);
  assert.match(prompts[0], /案例末尾保留/);
  assert.doesNotMatch(prompts[0], /民航客机辅助动力装置排气支架/);
});

test('文献服务自动模式轮转九个方向，航空文献只使用航空配置', async () => {
  const defaultLiterature = defaultGenerationConfig('literature');
  const defaultAircraft = defaultGenerationConfig('literature-aircraft');
  const prompts = [];
  const generator = createQuestionBankGenerationService({
    getGenerationService: async key => key === 'literature'
      ? { key, label: '文献检索', adapterKey: key, generation: defaultLiterature }
      : { key, label: '航空文献', adapterKey: key, generation: defaultAircraft },
    llm: { isConfigured: () => true, callJson: async prompt => { prompts.push(prompt); return { questions: ['请检索该方向的公开研究文献并说明依据。'] }; } },
  });
  for (let index = 0; index < defaultLiterature.scenarios.length; index++) await generator.generate({ generationMode: 'service', serviceKey: 'literature', count: 1 });
  for (const [index, scenario] of defaultLiterature.scenarios.entries()) assert.match(prompts[index], new RegExp(`出题场景「${scenario.name}」`));
  await generator.generate({ generationMode: 'service', serviceKey: 'literature-aircraft', count: 1 });
  const aircraftPrompt = prompts.at(-1);
  assert.match(aircraftPrompt, /航空专用规则/);
  assert.doesNotMatch(aircraftPrompt, /芯片 3D 堆叠封装|太空计算|民用核聚变/);
});

test('普通文献一次批量出题时逐题覆盖可编辑场景，显式场景保持单一', async () => {
  const config = defaultGenerationConfig('literature');
  const prompts = [];
  const generator = createQuestionBankGenerationService({
    getGenerationService: async key => ({ key, label: '文献检索', adapterKey: 'literature', generation: config }),
    llm: { isConfigured: () => true, callJson: async prompt => {
      prompts.push(prompt);
      return { questions: Array.from({ length: 9 }, (_, index) => `请检索第${index + 1}题对应方向的公开研究文献并说明依据。`) };
    } },
  });
  await generator.generate({ generationMode: 'service', serviceKey: 'literature', count: 9 });
  for (const [index, scenario] of config.scenarios.entries()) assert.match(prompts[0], new RegExp(`第${index + 1}题：出题场景「${scenario.name}」`));

  await generator.generate({ generationMode: 'service', serviceKey: 'literature', scenarioId: config.scenarios[2].id, count: 4 });
  assert.equal((prompts[1].match(/出题场景「算力卫星」/g) || []).length, 1);
  assert.doesNotMatch(prompts[1], /出题场景「芯片 3D 堆叠封装」|出题场景「太空计算」/);

  await generator.generate({ generationMode: 'service', serviceKey: 'literature', topic: '湖泊沉积物定年', count: 2 });
  assert.match(prompts[2], /湖泊沉积物定年/);
  assert.doesNotMatch(prompts[2], /方向名称：芯片 3D 堆叠封装|方向名称：算力卫星/);
});

test('服务配置提供器异常向上传递，返回 null 不回退内置服务', async () => {
  const llm = { isConfigured: () => true, callJson: async () => ({ questions: ['不会被调用的题目。'] }) };
  const unavailable = createQuestionBankGenerationService({ getGenerationService: async () => null, llm });
  await assert.rejects(unavailable.generate({ generationMode: 'service', serviceKey: 'literature', count: 1 }), { code: 'QUESTION_GENERATION_INVALID' });

  const cause = new Error('配置读取失败');
  const failed = createQuestionBankGenerationService({ getGenerationService: async () => { throw cause; }, llm });
  await assert.rejects(failed.generate({ generationMode: 'service', serviceKey: 'literature', count: 1 }), error => error === cause);
});

test('旧服务出题请求也使用当前配置，删除后无法绕过目录继续出题', async () => {
  let configured = { key: 'literature', adapterKey: 'literature', generation: { prompt: '旧入口新配置',
    scenarios: [{ id: 'case', name: '校验', description: '指定测量', examples: ['实际保存的参考案例'] }] } };
  let request;
  const generator = createQuestionBankGenerationService({ getGenerationService: async () => configured,
    llm: { isConfigured: () => true, callJson: async prompt => { request = prompt; return { questions: ['请比较两种薄膜测量方法的工作范围。'] }; } } });
  const input = { serviceKey: 'literature', topic: '薄膜', count: 1 };
  await generator.generate(input);
  assert.match(request, /旧入口新配置/);
  assert.match(request, /实际保存的参考案例/);
  configured = null;
  await assert.rejects(generator.generate(input), { code: 'QUESTION_GENERATION_INVALID' });
});
