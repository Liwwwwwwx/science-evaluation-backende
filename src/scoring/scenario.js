const { createHash } = require('node:crypto');
const { validateScenarioPlan } = require('../question-bank/scenario-plan');
const { canonicalScenarioRoundQuestion: canonicalRoundQuestion } = require('../runs/question-resolver');

const VERSION = 'scenario-acceptance-v1';
const isScenarioRun = job => job?.questionSourceType === 'scenario' || Boolean(job?.run?.scenario);

function invalidSnapshot(message = '场景验收快照无效') {
  const error = new Error(message);
  error.code = 'SCENARIO_SNAPSHOT_INVALID';
  return error;
}

function snapshotFor(job) {
  const snapshot = job?.run?.scenario;
  if (snapshot === undefined) {
    if (job?.questionSourceType === 'scenario') throw invalidSnapshot('场景题缺少启动时的验收快照，请重新发起测评');
    return null;
  }
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !snapshot.plan) throw invalidSnapshot();
  let plan;
  try { plan = validateScenarioPlan(snapshot.plan); }
  catch { throw invalidSnapshot(); }
  const planHash = createHash('sha256').update(JSON.stringify(plan), 'utf8').digest('hex');
  if (snapshot.planHash != null && snapshot.planHash !== planHash) throw invalidSnapshot('场景验收计划校验失败');
  return { plan, planHash };
}

function matchConversationRounds(plan, entries) {
  const rows = Array.isArray(entries) ? entries : [];
  const mapped = [];
  let highest = 0;
  for (const entry of rows) {
    const question = typeof entry?.question === 'string' ? entry.question.trim() : '';
    let planRound = null;
    for (let round = 1; round <= plan.rounds.length; round++) {
      if (canonicalRoundQuestion(plan.rounds[round - 1]) !== question) continue;
      if (round > highest) { planRound = round; break; }
      if (round <= highest && planRound == null) planRound = round;
    }
    if (planRound != null && planRound > highest) highest = planRound;
    mapped.push({ entry, planRound, contextRound: planRound || highest || null, sourceRound: Number.isInteger(entry?.round) ? entry.round : null });
  }
  const firstByPlan = new Map();
  for (const item of mapped) if (item.planRound != null && !firstByPlan.has(item.planRound)) firstByPlan.set(item.planRound, item.sourceRound);
  return {
    entries: mapped,
    assessedRounds: [...firstByPlan.keys()].sort((a, b) => a - b),
    unassessedRounds: plan.rounds.map(round => round.round).filter(round => !firstByPlan.has(round)),
    sourceRounds: firstByPlan,
  };
}

function requirementText(value) {
  // scenario-plan 已将 deliverable 限制为 800、acceptance 限制为 500；
  // 这里绝不复用普通 rubric 的 500 字 short()，保留冻结原文。
  return typeof value === 'string' && value.trim() ? value : null;
}

function buildScenarioRequirements(plan, rounds, sourceRounds) {
  const requirements = [];
  for (const planRound of rounds) {
    const round = plan.rounds[planRound - 1];
    const sourceRound = sourceRounds.get(planRound) ?? null;
    const add = (requirement, kind, index = null) => {
      const text = requirementText(requirement);
      if (!text) throw invalidSnapshot('场景验收标准缺少原文');
      requirements.push({
        id: `R${requirements.length + 1}`,
        requirement: text,
        critical: true,
        kind,
        scope: 'output',
        planRound,
        sourceRound,
        sourceType: 'scenario',
        ...(index == null ? {} : { acceptanceIndex: index }),
      });
    };
    add(round.deliverable, 'deliverable');
    round.acceptance.forEach((item, index) => add(item, /^(?:不得|不要|禁止|未出现|不出现|不包含|未包含|没有编造)/u.test(item.trim()) ? 'constraint' : 'deliverable', index));
  }
  return requirements;
}

function buildScenarioRubric({ job, scope = 'first', entries = [], version = 'evaluation-v1', questionHash, model, conversationVersion = null } = {}) {
  const snapshot = snapshotFor(job);
  if (!snapshot) return null;
  if (!['first', 'conversation'].includes(scope)) throw invalidSnapshot('场景评分范围无效');
  const mapping = scope === 'conversation'
    ? matchConversationRounds(snapshot.plan, entries)
    : { entries: [], assessedRounds: [1], unassessedRounds: snapshot.plan.rounds.slice(1).map(round => round.round), sourceRounds: new Map([[1, 1]]) };
  const assessedRounds = scope === 'first' ? [1] : mapping.assessedRounds;
  const firstQuestion = scope === 'first' ? job.question : entries[0]?.question;
  if (typeof firstQuestion !== 'string' || firstQuestion.trim() !== canonicalRoundQuestion(snapshot.plan.rounds[0]) || !assessedRounds.includes(1)) {
    throw invalidSnapshot('首轮题面与场景快照不一致，无法确定验收范围');
  }
  const requirements = buildScenarioRequirements(snapshot.plan, assessedRounds, mapping.sourceRounds);
  const completedRounds = scope === 'first' ? (job.run?.status === 'done' ? [1] : []) : assessedRounds.filter(round =>
    mapping.entries.filter(item => item.planRound === round).at(-1)?.entry.status === 'done');
  const resultScope = completedRounds.length === snapshot.plan.rounds.length && entries.every(entry => entry.status === 'done') ? 'overall' : 'partial';
  const stages = scope === 'conversation'
    ? assessedRounds.map((planRound, index) => ({
      id: `S${index + 1}`,
      name: `计划第 ${planRound} 轮：${snapshot.plan.rounds[planRound - 1].deliverable}`,
      rounds: mapping.entries.filter(item => item.contextRound === planRound).map(item => item.sourceRound).filter(Number.isInteger),
      planRound,
    }))
    : undefined;
  if (stages) for (const item of requirements) item.stageId = stages.find(stage => stage.planRound === item.planRound).id;
  const requiresImages = /图片|图像|曲线图|示意图|云图|损失曲线|预测对比图|\b(?:png|jpe?g|svg)\b/i.test(requirements.map(item => item.requirement).join('\n'));
  return {
    version,
    evidenceVersion: 'source-v2',
    questionHash,
    model,
    createdAt: new Date().toISOString(),
    requirements,
    visualAidsApplicable: requiresImages,
    visualAidsReason: requiresImages ? '已执行轮次的随题标准要求图像交付。' : '当前随题验收可通过文字、文件和结构化成果核对。',
    requiresImages,
    scenario: {
      version: VERSION,
      planHash: snapshot.planHash,
      title: snapshot.plan.title,
      goal: snapshot.plan.goal,
      scope,
      totalRounds: snapshot.plan.rounds.length,
      assessedRounds,
      completedRounds,
      resultScope,
      unassessedRounds: mapping.unassessedRounds,
    },
    ...(conversationVersion ? { conversationVersion, stages } : {}),
  };
}

const isContinuation = value => /^(?:请)?(?:继续|继续吧|接着来|接着说|继续执行|继续生成)[。！!\s]*$/u.test(value.trim());
function extraScenarioEntries(mapping) {
  return mapping.entries.filter(item => item.planRound == null && !isContinuation(String(item.entry.question || '')));
}

function scenarioSupplementPrompt(rubric) {
  return [
    '以下场景验收标准来自运行开始时的冻结计划，不得删除、改写或当成用户原话。仍按实际用户消息生成补充业务阶段；平台只追加额外追问提出的要求。',
    '额外输出 scenarioConflicts 数组：只有后续用户明确改变了某条冻结要求或提出与之冲突的要求时，列出 {id,round,quote}，id是冻结R编号，round和quote必须来自该条要求之后的真实用户消息。继续、询问建议、助手自述不算变更；不能确定时保留原要求，不伪造确认。平台会保留冲突原文供复核，不会把原标准直接判为通过。无冲突返回空数组。',
    `冻结场景要求：${JSON.stringify(rubric.requirements)}`,
  ].join('\n');
}

function mergeScenarioSupplement(rubric, supplemental, raw, mapping) {
  const extras = extraScenarioEntries(mapping);
  const extraRounds = new Set(extras.map(item => item.sourceRound));
  if (!Array.isArray(raw.scenarioConflicts)) throw invalidSnapshot('场景补充要求缺少变更核对结果');
  const conflicts = raw.scenarioConflicts.map(change => {
    const requirement = rubric.requirements.find(item => item.id === change?.id);
    const entry = extras.find(item => item.sourceRound === change?.round)?.entry;
    if (!requirement || !entry || change.round <= requirement.sourceRound || typeof change.quote !== 'string' || change.quote.trim().length < 2 || !entry.question.includes(change.quote)) {
      throw invalidSnapshot('场景要求变更缺少有效的后续用户原文');
    }
    return { id: requirement.id, round: change.round, quote: change.quote };
  });
  const result = structuredClone(rubric);
  for (const change of conflicts) result.requirements.find(item => item.id === change.id).scenarioConflict = change;
  for (const stage of supplemental.stages || []) {
    const requirements = supplemental.requirements.filter(item => item.stageId === stage.id && extraRounds.has(item.sourceRound));
    if (!requirements.length) continue;
    const rounds = stage.rounds.filter(round => extraRounds.has(round));
    const id = `S${result.stages.length + 1}`;
    result.stages.push({ id, name: `补充：${stage.name}`, rounds });
    for (const original of result.stages.slice(0, -1)) original.rounds = original.rounds.filter(round => !rounds.includes(round));
    for (const requirement of requirements) result.requirements.push({ ...requirement, id: `R${result.requirements.length + 1}`, stageId: id, sourceType: 'conversation_supplement' });
  }
  result.scenario.conflicts = conflicts;
  result.visualAidsApplicable ||= supplemental.visualAidsApplicable;
  result.requiresImages ||= supplemental.requiresImages;
  return result;
}

function scenarioJudgePrompt(rubric) {
  if (!rubric.scenario) return '';
  return [
    '本次使用场景题启动时冻结的交付物与验收要点，sourceType=scenario 的每条要求均必须逐项核对，不得用重新推导的题面要求替换。所有验收项均影响完成度与合格判定，专业性也应反映验收缺陷；维度权重沿用通用规则，不编造逐项分值。',
    '计划轮次planRound与实际对话sourceRound不同。证据按sourceRound及后续相关修订核对，不把其他计划轮次的无关产出充作当前要求的成果。相同任务后续补齐可用于核验。',
    rubric.scenario.resultScope === 'overall'
      ? '全部计划轮次已回答完毕，本次给出整题结果：逐轮核对验收项，并在总评和专业性中核对场景总目标、跨轮一致性与最终交付是否达成。答完不等于验收通过，仍须逐项核验证据。'
      : '本次仅给出阶段结果。只评价scenario.assessedRounds；scenario.unassessedRounds是未测，不得作为缺失扣分。已发送但失败的轮次仍须核对现有产出，不能宣称整题完成或通过。',
    'scenarioConflict 表示后续用户明确调整了相关要求，原标准保持可追溯但本次须标unclear、说明需要复核；不得同时按新旧冲突标准扣分。补充要求按对应用户原文核验，助手假设和承诺不能覆盖标准。',
  ].join('\n');
}

function scenarioMapping(job, entries) {
  const snapshot = snapshotFor(job);
  if (!snapshot) return null;
  return matchConversationRounds(snapshot.plan, entries);
}

module.exports = {
  VERSION,
  isScenarioRun,
  canonicalRoundQuestion,
  snapshotFor,
  matchConversationRounds,
  buildScenarioRubric,
  scenarioMapping,
  extraScenarioEntries,
  scenarioSupplementPrompt,
  mergeScenarioSupplement,
  scenarioJudgePrompt,
};
