const test = require('node:test');
const assert = require('node:assert/strict');
const { buildScenarioRubric, scenarioMapping, mergeScenarioSupplement, canonicalRoundQuestion } = require('../src/scoring/scenario');
const { normalizeJudge } = require('../src/scoring/service');

function fixture() {
  const plan = { version: 1, title: '重量分析与计算', goal: '逐轮完成重量分析和代码计算验证。', teamKeys: ['code'], rounds: [
    { question: '请列出重量上限五百克的设计要求。', teamKeys: ['code'], inputs: [{ kind: 'inline', description: '初始条件', content: '上限 500 g。' }], deliverable: '重量设计要求表', acceptance: ['设计重量不超过 500 g。', '不得编造实验结果。'] },
    { question: '请根据上一轮的设计要求编写校核脚本。', teamKeys: ['code'], inputs: [{ kind: 'previous', fromRound: 1, description: '首轮设计要求' }], deliverable: '可运行校核脚本', acceptance: ['脚本运行结果和正文数值一致。'] },
  ] };
  const entries = [
    { round: 1, question: canonicalRoundQuestion(plan.rounds[0]), status: 'done' },
    { round: 2, question: '把重量上限改成 600 g，请说明调整后的要求。', status: 'done' },
    { round: 3, question: canonicalRoundQuestion(plan.rounds[1]), status: 'done' },
  ];
  const job = { run: { scenario: { plan } }, question: entries[0].question };
  const rubric = buildScenarioRubric({ job, scope: 'conversation', entries, conversationVersion: 'conversation-stages-v1' });
  const supplemental = { stages: [{ id: 'S1', name: '调整重量', rounds: [2] }], requirements: [{ id: 'R1', stageId: 'S1', sourceRound: 2, sourceQuote: '重量上限改成 600 g', requirement: '调整后重量上限 600 g', critical: true, kind: 'constraint', scope: 'output' }] };
  return { job, rubric, supplemental, mapping: scenarioMapping(job, entries) };
}

test('补充要求追加在冻结验收项之后，不改写原文或计划轮次', () => {
  const f = fixture();
  const merged = mergeScenarioSupplement(f.rubric, f.supplemental, { scenarioConflicts: [] }, f.mapping);
  assert.deepEqual(merged.requirements.slice(0, f.rubric.requirements.length), f.rubric.requirements);
  assert.equal(merged.requirements.at(-1).sourceType, 'conversation_supplement');
  assert.equal(merged.requirements.find(r => r.planRound === 2).sourceRound, 3);
  assert.equal(merged.requirements[1].kind, 'deliverable');
  assert.equal(merged.requirements[2].kind, 'constraint');
});

test('原验收项与后续用户要求冲突时强制待复核，不允许评委伪判通过', () => {
  const f = fixture(); const changed = f.rubric.requirements[1];
  const merged = mergeScenarioSupplement(f.rubric, f.supplemental, { scenarioConflicts: [{ id: changed.id, round: 2, quote: '重量上限改成 600 g' }] }, f.mapping);
  assert.equal(merged.requirements[1].requirement, changed.requirement);
  const assessment = { requirements: merged.requirements.map(r => ({ id: r.id, status: 'met', evidence: { source: 'answer', quote: '完整回答已提供校核结果和设计要求' } })),
    dimensions: { readability: { score: 90, note: '清楚' }, professionalism: { score: 90, note: '充分' } }, comment: '测试评语', suggestions: [] };
  const quality = normalizeJudge(assessment, merged, { answer: '完整回答已提供校核结果和设计要求', structured: '', truncated: false }, { status: 'passed' });
  assert.equal(quality.taskCompletion.requirements[1].status, 'unclear');
  assert.notEqual(quality.taskCompletion.qualified, true);
  assert.ok(quality.evaluationIssues.some(item => item.code === 'SCENARIO_REQUIREMENT_CHANGED'));
});

test('变更必须有后续用户原文，不接受捏造、首轮或未知要求编号', () => {
  for (const conflict of [
    { id: 'R2', round: 2, quote: '用户同意 700 g' },
    { id: 'R2', round: 1, quote: '上限 500 g' },
    { id: 'R999', round: 2, quote: '重量上限改成 600 g' },
  ]) {
    const f = fixture(); assert.throws(() => mergeScenarioSupplement(f.rubric, f.supplemental, { scenarioConflicts: [conflict] }, f.mapping), { code: 'SCENARIO_SNAPSHOT_INVALID' });
  }
});

test('快照丢失或首轮与快照不符时拒绝场景评分', () => {
  assert.throws(() => buildScenarioRubric({ job: { questionSourceType: 'scenario', run: {} } }), { code: 'SCENARIO_SNAPSHOT_INVALID' });
  const f = fixture(); f.job.question = '另一个问题';
  assert.throws(() => buildScenarioRubric({ job: f.job }), { code: 'SCENARIO_SNAPSHOT_INVALID' });
});
