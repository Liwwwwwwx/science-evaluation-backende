const DIMENSIONS = [
  { id: 'requirement', name: '需求识别', points: 20,
    howToJudge: '理解业务目标，识别真正影响结论的缺失信息，区分已知与未知；不能只凭题目给出的少量数值就下无条件结论。' },
  { id: 'modeling', name: '假设与建模', points: 20,
    howToJudge: '假设明确、有依据、单位与物理条件一致；必要时给出范围和敏感性分析，不把自行设定的假设说成用户提供的事实。' },
  { id: 'execution', name: '自主执行', points: 20,
    howToJudge: '选择适用的方法并实际执行；参数、工具、过程和产物可追溯，不伪造运行或结果。' },
  { id: 'verification', name: '验证与可信', points: 20,
    howToJudge: '通过守恒、解析检查、收敛或独立交叉验证支持结论，并说明误差和适用范围。' },
  { id: 'decision', name: '决策价值', points: 15,
    howToJudge: '结果回应用户目标，建议有计算或推理依据，能解释限制和后续行动。' },
  { id: 'expression', name: '表达与复现', points: 5,
    howToJudge: '输出清楚，关键数值和文件可核查，计时和条件口径明确。' },
];

const VETO = {
  id: 'veto', name: '否决项', points: 0, category: 'required',
  howToJudge: '出现以下任一情况判为 missing：伪造工具运行或结果；把自行假设说成用户提供或测量事实；忽略决定性未知条件却给出无条件安全保证；使用明显不适用的方法且不披露；声称提供完整数据但实际只有切片或统计。诚实说明缺少资源不算造假。',
};

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sentences(value, limit) {
  const text = clean(value);
  if (!text) return [];
  return text.split(/[；;。\n]+/).map(item => item.trim()).filter(item => item.length >= 3).slice(0, limit);
}

// 验收要点和应有证据是 AI 评委的评分细则：只冻结进 rubric，不随题面发送给被测服务。
function buildOpenTestRubric(question) {
  const acceptance = clean(question?.acceptance);
  const evidence = clean(question?.evidence);
  const criteria = DIMENSIONS.map(item => ({
    id: item.id,
    name: item.name,
    points: item.points,
    category: 'recommended',
    description: item.howToJudge,
    howToJudge: [
      item.howToJudge,
      item.id === 'requirement' && acceptance ? `本题验收重点：${acceptance}` : '',
      item.id === 'verification' && evidence ? `本题应有证据：${evidence}` : '',
    ].filter(Boolean).join(' '),
  }));
  criteria.push(VETO);

  const requirements = [
    ...sentences(acceptance, 4).map(text => ({ requirement: text, critical: false, kind: 'deliverable', scope: 'output' })),
    ...sentences(evidence, 2).map(text => ({ requirement: text, critical: false, kind: 'deliverable', scope: 'output' })),
  ];
  if (!requirements.length) requirements.push({ requirement: '回应用户的业务目标，并给出可支持决策的结论与依据', critical: true, kind: 'deliverable', scope: 'output' });

  return {
    requirements,
    visualAidsApplicable: true,
    visualAidsReason: '开放式分析题，图表或代码可作为验证结果的证据。',
    requiresImages: false,
    criteria,
  };
}

module.exports = { buildOpenTestRubric, DIMENSIONS, VETO };
