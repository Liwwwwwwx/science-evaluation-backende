const cases = require('./builtin-cases.json');
const { ALLOY, CRYSTAL } = require('./scenario-questions');
const { LITERATURE_DIRECTIONS, LITERATURE_STYLE } = require('./literature-questions');

const PHYSICS_GENERALIZATION_TOPIC = 'MoE 物理泛化：从力学、流体、传热、声学、电路或光学中选一个具体场景，给出训练工况和不同的目标工况，要求根据物理定律预测可核对的结果，并说明如何独立验证模型能否外推。';

// 这些内容是题库出题迁移到可编辑配置前的默认值。配置服务可以把它们复制到
// evaluation_service_settings 中，编辑后的内容会覆盖默认值；旧服务没有配置时仍
// 使用这里的值，保证已有批次和单题入口的行为连续。
const SERVICE_GUIDANCE = Object.freeze({
  'alpha-web-material': '生成科学材料多轮对话的首轮提问。以用户口吻说明材料的用途和一项工况约束，请求比较候选材料或给出验证思路。只写当前问题，给后续调整性能要求留下空间。',
  'alpha-web-ic': '生成 IC 总体设计多轮对话的首轮提问。选择一个具体芯片应用，给出功耗、吞吐量或成本约束，请求比较架构或划分模块。只写当前问题，给后续调整设计约束留下空间。',
  'alpha-web-research': '生成高级研究多轮对话的首轮提问。选择一个具体的科学现象，交代可观察的条件，请求提出可检验的解释或验证方法。只写当前问题，给后续补充实验条件留下空间。',
  advanced_research: '提出具体的科学研究问题，给出已知条件，要求用推导或可检验的预测说明结论。',
  'physics-moe': PHYSICS_GENERALIZATION_TOPIC,
  'mission-material': 'Mission 主服务：提出需要协调多个研究环节的综合材料研发任务，交代目标与约束。',
  'alpha-rsi': '材料配比 RSI：以真实用户的口吻提出材料配方设计请求，交代零件用途、使用工况和最关心的性能，说明所需候选配方数量并比较性能；元素和配比交给系统选择。',
  'alpha-combined-rsi': '配比+制备 RSI：以真实用户的口吻提出材料配方设计请求，交代零件用途、使用工况和最关心的性能，说明所需候选配方数量并比较性能；元素和配比交给系统选择。',
  literature: '文献检索服务：以研究者找论文的口吻提问。每题聚焦一个具体对象，问一个需要查阅公开研究才能回答的问题，例如某项性能在哪些条件下测得、两篇研究的结果能否比较，或仿真预测得到哪种实验验证。请答题者给出可定位原文的题名、DOI 或链接，并指出哪条测量、观察或计算结果支持回答。题面不预设论文、数值或结论，避免宽泛的进展综述或要求从头设计方案。',
  'literature-aircraft': '航空文献服务：围绕航空航天应用中的材料、结构或工况设计文献检索、筛选或归纳任务，要求回答提供可追溯的文献信息及依据，不预设虚构论文或结论。',
  alloy: '合金材料服务：围绕合金成分、性能、工艺或选型提出问题，给出必要的应用条件与约束。',
  synthesis: '合成制备服务：围绕材料合成路线、制备条件或工艺选择提出简洁问题，明确目标材料与必要约束。',
  'new-material': '新材料服务：围绕新材料候选、设计思路或性能需求提出问题，交代应用场景与约束。',
  'new-material-rsi': '新材料 RSI：以真实用户的口吻提出晶体材料探索请求，交代应用场景、材料大类和最关心的性质，元素和具体化学式交给系统选择，要求找出几种候选晶体、交付结构文件（CIF）并给出比较依据。',
});

const SERVICE_LABELS = Object.freeze({
  'mission-material': 'Mission 主服务', advanced_research: 'Mission 高级研究',
  'alpha-rsi': '材料配比 RSI', 'alpha-combined-rsi': '配比+制备 RSI',
  literature: '文献检索', 'literature-aircraft': '航空文献', alloy: '合金材料',
  synthesis: '合成制备', 'new-material': '新材料', 'new-material-rsi': '新材料 RSI', 'physics-moe': 'Physics MoE',
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function caseExamplesFor(serviceKey) {
  return cases
    .filter(item => item.serviceKey === serviceKey
      && !String(item.id).includes('-neg-')
      && !/反例|失败|空态|模糊|仅牌号无路线|仅制粉路线|长上下文|长背景|同义|缺条件|前次|延续|只给用途|只给材料|超高要求|极端门槛|不放宽/.test(item.title || '')
      && !String(item.id).includes('longctx-'))
    .map(item => item.question)
    .filter(Boolean);
}

function scenario(id, name, description, examples = [], extra = {}) {
  return { id, name, description, examples: examples.filter(Boolean), ...extra };
}

function seedText(spec) {
  const uses = Array.isArray(spec.uses) ? spec.uses : [];
  const groups = uses.map(([family, list]) => `${family}：${list.join('；')}`);
  const levels = Array.isArray(spec.levels) ? spec.levels.join('；') : '';
  return [
    '默认场景种子（未指定自定义主题时按批次轮转，内容可编辑）：',
    ...groups,
    levels ? `信息量轮换：${levels}` : '',
  ].filter(Boolean).join('\n');
}

function materialScenarioDescription(spec, questionKind) {
  const delivery = spec.delivery?.[questionKind] || '';
  return [delivery, seedText(spec), '出题规则（内容可编辑）：', spec.rules].filter(Boolean).join('\n');
}

function literatureDirectionScenario(direction) {
  return scenario(
    `direction-${Object.keys(LITERATURE_DIRECTIONS).indexOf(direction.name) + 1}`,
    direction.name,
    [
      LITERATURE_STYLE,
      `方向名称：${direction.name}`,
      `方向说明（可编辑）：${direction.description}`,
      `研究对象种子（未指定主题时按该方向轮转，内容可编辑）：${direction.scenes.join('；')}`,
      '题面要求（可编辑）：围绕一个具体对象提出检索问题，按条件、测量指标或证据类型落地；回答必须提供可定位的题名、DOI、链接或原文依据，不预设虚构结论。',
    ].join('\n'),
    direction.examples,
  );
}

function scenariosFor(adapterKey) {
  if (adapterKey === 'advanced_research' || adapterKey === 'physics-moe') return [
    scenario('physics-generalization', '物理泛化', `默认主题（未指定自定义主题时使用，可编辑）：${PHYSICS_GENERALIZATION_TOPIC}\n出题规则（可编辑）：选择一个具体物理场景，写清训练工况、目标工况、可核对预测和独立验证方法。`, []),
  ];
  if (adapterKey === 'alpha-rsi') return [
    scenario('composition', '配方设计', materialScenarioDescription(ALLOY, 'composition'), ALLOY.samples, { questionKind: 'composition' }),
  ];
  if (adapterKey === 'alpha-combined-rsi') return [
    scenario('composition', '配方设计', materialScenarioDescription(ALLOY, 'composition'), ALLOY.samples, { questionKind: 'composition' }),
    scenario('manufacturing', '配方与制备', materialScenarioDescription(ALLOY, 'manufacturing'), ALLOY.manufacturingSamples, { questionKind: 'manufacturing' }),
  ];
  if (adapterKey === 'new-material-rsi') return [
    scenario('crystal-exploration', '晶体探索', `${seedText(CRYSTAL)}\n出题规则（内容可编辑）：\n${CRYSTAL.rules}`, CRYSTAL.samples),
  ];
  if (adapterKey === 'new-material') return [
    scenario('general', '综合出题', `${SERVICE_GUIDANCE['new-material']}\n出题规则（内容可编辑）：围绕具体应用场景、目标性能和必要约束提出可检索或可验证的新材料问题；明确希望比较的候选、评价指标和交付内容，不预设未经验证的结论。`, CRYSTAL.samples),
  ];
  if (adapterKey === 'literature') return Object.values(LITERATURE_DIRECTIONS).map(literatureDirectionScenario);
  if (adapterKey === 'literature-aircraft') {
    const examples = cases.filter(item => item.serviceKey === adapterKey && !String(item.id).includes('-neg-')).map(item => item.question).filter(Boolean);
    return [scenario(
      'aircraft-research',
      '航空文献检索',
      `${SERVICE_GUIDANCE['literature-aircraft']}\n航空专用规则（可编辑）：围绕航空航天材料、结构、发动机或服役工况提出具体检索任务，写清飞行环境、载荷、温度、腐蚀或验证条件；回答必须给出可追溯文献依据，不虚构论文、标准、数值或图表。`,
      examples,
    )];
  }
  const examples = caseExamplesFor(adapterKey);
  return [scenario('general', '综合出题', `围绕${SERVICE_LABELS[adapterKey] || adapterKey || '该测评'}服务能力选择一个具体研究对象、应用场景和可完成的核心问题；必要约束应写进题面。`, examples)];
}

function defaultGenerationConfig(adapterKey) {
  const key = typeof adapterKey === 'string' ? adapterKey.trim() : '';
  const prompt = SERVICE_GUIDANCE[key] || `围绕${key || '该测评'}服务的真实使用场景提出可独立完成的科研问题，给出必要条件和清晰交付要求。`;
  return { prompt, scenarios: clone(scenariosFor(key)) };
}

function serviceGuidanceOf(adapterKey) {
  return SERVICE_GUIDANCE[adapterKey] || '';
}

module.exports = {
  SERVICE_GUIDANCE,
  SERVICE_LABELS,
  PHYSICS_GENERALIZATION_TOPIC,
  defaultGenerationConfig,
  serviceGuidanceOf,
};
