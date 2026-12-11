const { TeamServiceError } = require('../errors');
const { validateScenarioPlan } = require('../question-bank/scenario-plan');

// 场景题不是把整份计划一次性发给被测服务：首轮只发送首轮题面，
// inline 输入作为题面的一部分；attachment/previous/runtime 由页面按
// 当前轮次单独处理。固定这个拼接规则，页面也可以用它匹配历史首轮。
function canonicalScenarioRoundQuestion(round) {
  if (!round || typeof round !== 'object' || typeof round.question !== 'string') return '';
  const inline = Array.isArray(round.inputs)
    ? round.inputs.filter(input => input?.kind === 'inline' && typeof input.content === 'string' && input.content.trim())
      .map(input => input.content.trim())
    : [];
  return [round.question.trim(), ...inline].filter(Boolean).join('\n\n');
}

const SCENARIO_SERVICE_KEYS = new Set(['alpha-web-material', 'alpha-web-ic', 'alpha-web-research']);

function createRunQuestionResolver(repository) {
  return async input => {
    if (typeof input.question !== 'string') throw new TeamServiceError(400, 'QUESTION_TEXT_INVALID', '请输入有效题面');
    const row = await repository.getQuestion(input.questionId, input.datasetVersion);
    if (!row) throw new TeamServiceError(404, 'QUESTION_NOT_FOUND', '题目不存在');
    if (input.sourceType === 'scenario' && !SCENARIO_SERVICE_KEYS.has(input.serviceKey)) {
      throw new TeamServiceError(409, 'SCENARIO_SERVICE_UNSUPPORTED', '该服务不支持多轮场景题，请选择支持多轮的 ALPHA 服务');
    }
    const applicable = Array.isArray(row.applicableServices) ? row.applicableServices : [];
    const scenarioTarget = input.sourceType === 'scenario' && SCENARIO_SERVICE_KEYS.has(input.serviceKey)
      && (!row.serviceKey || ['mission-material', 'advanced_research'].includes(row.serviceKey) || row.serviceKey === input.serviceKey || applicable.includes(input.serviceKey));
    const bound = scenarioTarget || (row.serviceKey ? row.serviceKey === input.serviceKey || applicable.includes(input.serviceKey) : applicable.length === 0 || applicable.includes(input.serviceKey));
    if (row.layer !== 'base' || row.status !== 'active' || row.sourceType !== input.sourceType || !bound) {
      throw new TeamServiceError(409, 'QUESTION_NOT_RUNNABLE', '题目已停用或不适用于当前服务，请重新选择');
    }
    if (input.sourceType === 'scenario') {
      let scenarioPlan;
      try { scenarioPlan = validateScenarioPlan(row.scenarioPlan); }
      catch { throw new TeamServiceError(409, 'SCENARIO_PLAN_INVALID', '场景题缺少有效的轮次计划，请重新生成题目'); }
      const firstQuestion = canonicalScenarioRoundQuestion(scenarioPlan.rounds[0]);
      if (input.question.trim() !== firstQuestion) {
        throw new TeamServiceError(409, 'QUESTION_TEXT_CONFLICT', '题目首轮内容已变化，请重新选择版本');
      }
      if (row.criteria) throw new TeamServiceError(409, 'QUESTION_RULES_UNSUPPORTED', '该旧题带有专属评分规则，首版运行暂不支持，请选择不带规则的场景题');
      return {
        question: firstQuestion,
        scenario: { plan: structuredClone(scenarioPlan) },
      };
    }
    if (row.question.trim() !== input.question.trim()) throw new TeamServiceError(409, 'QUESTION_TEXT_CONFLICT', '题目已变化，请重新选择版本');
    if (row.criteria) throw new TeamServiceError(409, 'QUESTION_RULES_UNSUPPORTED', '该旧题带有专属评分规则，首版运行暂不支持，请选择领域题或不带规则的题目');
    return null;
  };
}
module.exports = { createRunQuestionResolver, canonicalScenarioRoundQuestion, SCENARIO_SERVICE_KEYS };
