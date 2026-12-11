const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScoringService } = require('../src/scoring/service');
const { canonicalRoundQuestion, scenarioMapping, buildScenarioRubric } = require('../src/scoring/scenario');

const serviceAddress = 'https://files.example.test';

function scenarioPlan() {
  const deliverable = `输出完整的头盔结构校核交付物，并说明每个关键假设、计算边界和复核方法。${'结构交付原文'.repeat(100)}`.slice(0, 800);
  const acceptance = `必须逐项列出每个部件的质量、材料和验证依据，不得把未经验证的模型推断写成已完成结论。${'验收原文'.repeat(60)}`.slice(0, 500);
  return {
    version: 1,
    title: '通勤电动自行车头盔结构与热管理场景',
    goal: '完成一套能够逐轮验收的通勤电动自行车头盔结构和热管理方案。',
    teamKeys: ['file-analysis', 'code'],
    rounds: [
      { round: 1, question: '请先分析头盔需求并列出首轮约束。', teamKeys: ['file-analysis'], inputs: [{ kind: 'inline', description: '工况', content: '环境温度 35°C，目标质量不超过 450 g。' }], deliverable, acceptance: [acceptance, '不得把模型建议的重量或成本自动写成用户确认的硬指标。'] },
      { round: 2, question: '根据首轮约束给出可运行的结构校核脚本。', teamKeys: ['code'], inputs: [{ kind: 'previous', description: '使用第 1 轮约束', fromRound: 1 }], deliverable: '交付可运行的结构校核脚本、输入说明和实际运行结果。', acceptance: ['脚本必须实际运行并保留可复核的输入、输出和单位。', '代码结果与正文结论必须一致。'] },
      { round: 3, question: '根据前两轮结果整理最终方案并说明剩余风险。', teamKeys: ['file-analysis'], inputs: [{ kind: 'previous', description: '使用前两轮交付', fromRound: 2 }], deliverable: '整理最终方案、已验证结论和未验证风险边界。', acceptance: ['必须区分已验证结果、假设和待复核事项。'] },
    ],
  };
}

function firstJob(plan = scenarioPlan()) {
  const question = canonicalRoundQuestion(plan.rounds[0]);
  return {
    runId: 'scenario-score-run', origin: 'manual', serviceKey: 'alpha-web-material', question,
    answer: '首轮已完成约束分析，环境温度为 35°C。',
    run: { status: 'done', serviceAddress, scenario: { plan }, details: {} },
  };
}

function turnJob(run, answer, status = 'done') {
  return { serviceKey: run.serviceKey, nativeRunId: `task-${Math.random()}`, answer, run: { status, serviceAddress, details: {} } };
}

function conversationJob({ plan = scenarioPlan(), includeClarification = true, clarificationQuestion = '请补充解释一下这个参数，但不要改变本题计划。', failedLast = false, complete = true } = {}) {
  const run = firstJob(plan);
  const entries = [{ round: 1, question: run.question, answer: run.answer, status: 'done', job: run }];
  if (includeClarification) entries.push({ round: entries.length + 1, question: clarificationQuestion, answer: clarificationQuestion === '继续' ? '继续执行下一轮。' : '补充了参数的含义。', status: 'done', job: turnJob(run, clarificationQuestion === '继续' ? '继续执行下一轮。' : '补充了参数的含义。') });
  if (complete || failedLast) {
    const question = canonicalRoundQuestion(plan.rounds[1]);
    const answer = failedLast ? '' : '脚本已经运行并保留了输入、输出和单位。';
    entries.push({ round: entries.length + 1, question, answer, status: failedLast ? 'failed' : 'done', ...(failedLast ? { error: '上游执行中断' } : {}), job: turnJob(run, answer, failedLast ? 'failed' : 'done') });
  }
  if (complete) {
    const question = canonicalRoundQuestion(plan.rounds[2]);
    entries.push({ round: entries.length + 1, question, answer: '最终方案已整理，已验证和待复核边界分开列出。', status: 'done', job: turnJob(run, '最终方案已整理，已验证和待复核边界分开列出。') });
  }
  return { ...run, question: entries.map(entry => `用户（第 ${entry.round} 轮）：${entry.question}`).join('\n\n'), answer: entries.map(entry => entry.answer).join('\n'), conversationTurns: entries };
}

function jsonLine(prompt, prefix) {
  const line = prompt.split('\n').find(value => value.startsWith(prefix));
  assert.ok(line, `评分提示缺少 ${prefix}`);
  return JSON.parse(line.slice(prefix.length));
}

function judgeValue(rubric, evidence, { unclearRound = null, missingSourceRound = null } = {}) {
  return {
    requirements: rubric.requirements.map(item => ({
      id: item.id,
      status: item.planRound === unclearRound ? 'unclear' : item.sourceRound === missingSourceRound ? 'missing' : 'met',
      evidence: item.planRound === unclearRound || item.sourceRound === missingSourceRound ? [] : evidence,
      note: item.planRound === unclearRound ? '本轮执行失败，待复核。' : item.sourceRound === missingSourceRound ? '本轮执行失败，未交付该轮成果。' : '已按随题标准核对。',
    })),
    dimensions: {
      readability: { score: 82, note: '结构清楚', evidence },
      professionalism: { score: 84, note: '依据充分', evidence },
      visualAids: { score: 80, note: '按固定标准核对', evidence },
    },
    comment: '按冻结场景标准完成核对。',
    highlights: ['逐项核对'], gaps: [], suggestions: [],
  };
}

function mockedScoring(logs, { unclearRound = null, missingSourceRound = null } = {}) {
  const client = name => ({ model: name, supportsImages: false, isConfigured: () => true, async callJson(prompt, options) {
    const stage = options.usageContext.stage;
    const rubric = stage === 'judge' ? jsonLine(prompt, '冻结清单：') : null;
    logs.push({ name, stage, prompt, rubric });
    if (stage === 'rubric') {
      return {
        stages: [{ id: 'S1', name: '补充说明', rounds: [1, 2, 3, 4] }],
        requirements: [{ stageId: 'S1', requirement: '补充说明：补充解释参数含义。', critical: false, kind: 'deliverable', scope: 'output', sourceRound: 2, sourceQuote: '请补充解释一下这个参数，但不要改变本题计划。', supersededBy: null }],
        visualAidsApplicable: false, visualAidsReason: '文字足以说明。', requiresImages: false, scenarioConflicts: [],
      };
    }
    const input = jsonLine(prompt, '待评数据：');
    const evidence = [input.passages.find(part => part.text && part.text.trim())?.id].filter(Boolean);
    return judgeValue(rubric, evidence, { unclearRound, missingSourceRound });
  } });
  return createScoringService({ clients: { deepSeekScore: client('deepseek'), qwenScore: client('qwen') }, timeoutMs: 30000 });
}

test('场景仅完成首轮时也走多轮评委输入，结果标记阶段范围', async () => {
  const job = firstJob();
  job.conversationTurns = [{ round: 1, question: job.question, answer: job.answer, status: 'done', job: structuredClone(job) }];
  const logs = [];
  const result = await mockedScoring(logs).score(job, undefined, { conversation: true });
  assert.equal(result.scoring.inputVersion, 'conversation-stages-v1');
  assert.equal(result.scoring.rubric.scenario.scope, 'conversation');
  assert.equal(result.scoring.rubric.scenario.resultScope, 'partial');
  assert.deepEqual(result.scoring.rubric.scenario.assessedRounds, [1]);
  assert.equal(result.scoring.conversation.rounds.length, 1);
  assert.equal(logs.filter(item => item.stage === 'judge').length, 6);
  assert.equal(logs.filter(item => item.stage === 'rubric').length, 0);
  assert.equal(result.scores.deepSeekScore.status, 'ready');
  assert.equal(result.scores.qwenScore.status, 'ready');
});

test('场景首轮只把第 1 轮冻结验收标准送给两位评委，并保留长原文', async () => {
  const plan = scenarioPlan(); const logs = []; const result = await mockedScoring(logs).score(firstJob(plan));
  assert.equal(logs.filter(item => item.stage === 'rubric').length, 0);
  assert.equal(logs.filter(item => item.stage === 'judge').length, 6);
  const rubric = result.scoring.rubric;
  assert.equal(rubric.scenario.version, 'scenario-acceptance-v1');
  assert.equal(rubric.scenario.scope, 'first');
  assert.deepEqual(rubric.scenario.assessedRounds, [1]);
  assert.deepEqual(rubric.scenario.unassessedRounds, [2, 3]);
  assert.equal(rubric.requiresImages, false);
  assert.equal(rubric.requirements[0].requirement, plan.rounds[0].deliverable);
  assert.ok(plan.rounds[0].deliverable.length > 500);
  const positiveAcceptance = rubric.requirements.find(item => item.requirement === plan.rounds[0].acceptance[0]);
  const negativeConstraint = rubric.requirements.find(item => item.requirement === plan.rounds[0].acceptance[1]);
  assert.equal(positiveAcceptance.kind, 'deliverable');
  assert.equal(negativeConstraint.kind, 'constraint');
  assert.equal(negativeConstraint.critical, true);
  assert.ok(rubric.requirements.every(item => item.sourceType === 'scenario' && item.planRound === 1 && item.sourceRound === 1));
  assert.ok(logs.filter(item => item.stage === 'judge').every(item => JSON.stringify(item.rubric) === JSON.stringify(rubric)));
  assert.ok(logs.every(item => !item.prompt.includes(plan.rounds[1].deliverable)));
  assert.equal(result.scores.deepSeekScore.quality.taskCompletion.status, 'completed');
});

test('多轮按规范题面映射计划轮次，插入澄清不推进，失败但已发送的轮次仍进入标准', async () => {
  const plan = scenarioPlan();
  const job = conversationJob({ plan, failedLast: true, complete: true });
  const mapping = scenarioMapping(job, job.conversationTurns);
  assert.deepEqual(mapping.assessedRounds, [1, 2, 3]);
  assert.equal(mapping.entries[1].planRound, null);
  assert.equal(mapping.entries[2].planRound, 2);
  assert.equal(mapping.entries[3].planRound, 3);
  assert.equal(mapping.entries[2].entry.status, 'failed');
  const logs = []; const result = await mockedScoring(logs, { missingSourceRound: 3 }).score(job, undefined, { conversation: true });
  const rubric = result.scoring.rubric;
  assert.equal(rubric.scenario.scope, 'conversation');
  assert.deepEqual(rubric.scenario.assessedRounds, [1, 2, 3]);
  assert.deepEqual(rubric.scenario.unassessedRounds, []);
  assert.equal(rubric.requirements.find(item => item.planRound === 2).sourceRound, 3);
  assert.equal(rubric.requirements.find(item => item.planRound === 3).sourceRound, 4);
  assert.equal(result.scoring.conversation.rounds.length, 4);
  assert.equal(logs.filter(item => item.stage === 'rubric').length, 1);
  assert.equal(logs.filter(item => item.stage === 'judge').length, 6);
  assert.ok(logs.filter(item => item.stage === 'judge').every(item => item.prompt.includes('scenario-acceptance-v1')));
  assert.equal(result.scores.deepSeekScore.quality.taskCompletion.qualified, false);
});

test('未发送的场景轮次不进入评委要求，也不被误报为整题完成', async () => {
  const plan = scenarioPlan(); const job = conversationJob({ plan, includeClarification: true, clarificationQuestion: '继续', complete: false });
  const mapping = scenarioMapping(job, job.conversationTurns);
  assert.deepEqual(mapping.assessedRounds, [1]);
  assert.deepEqual(mapping.unassessedRounds, [2, 3]);
  const logs = []; const result = await mockedScoring(logs).score(job, undefined, { conversation: true });
  const rubric = result.scoring.rubric;
  assert.deepEqual(rubric.scenario.unassessedRounds, [2, 3]);
  assert.ok(rubric.requirements.every(item => item.planRound === 1));
  assert.ok(logs.every(item => !item.prompt.includes(plan.rounds[1].deliverable) && !item.prompt.includes(plan.rounds[2].deliverable)));
  assert.ok(result.scores.deepSeekScore.quality.taskCompletion);
});

test('无效场景快照不回退为普通动态题目标准', async () => {
  const job = firstJob(); job.run.scenario = { plan: { version: 1, title: '坏计划' } };
  const logs = []; const result = await mockedScoring(logs).score(job);
  assert.equal(logs.length, 0);
  assert.ok(Object.values(result.scores).every(score => score.status === 'failed'));
});

test('评分重试校验场景计划 hash，不沿用旧缓存中的其他标准', async () => {
  const plan = scenarioPlan(); const job = firstJob(plan);
  job.run.scoring = { rubric: { version: 'evaluation-v1', questionHash: 'old-question', scenario: { version: 'scenario-acceptance-v1', planHash: 'old-plan', scope: 'first' }, requirements: [{ id: 'R1', requirement: '旧标准', critical: true }] } };
  const logs = []; const result = await mockedScoring(logs).score(job);
  assert.equal(result.scoring.rubric.scenario.planHash, buildScenarioRubric({ job, scope: 'first', version: 'evaluation-v1', questionHash: 'x' }).scenario.planHash);
  assert.notEqual(result.scoring.rubric.requirements[0].requirement, '旧标准');
  assert.equal(logs.filter(item => item.stage === 'rubric').length, 0);
});
