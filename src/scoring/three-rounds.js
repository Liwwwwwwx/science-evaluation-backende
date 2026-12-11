const { markRequirementConflicts } = require('./requirement-consistency');

const ROUND_COUNT = 3;

// 输入既可以是刚刚完成的轮次，也可以是同一份答卷的历史单轮结果。
function aggregateJudgeRounds(results) {
  if (!results.length || results.length > ROUND_COUNT) throw new Error('三评轮次数无效');
  const rounds = results.map(markRequirementConflicts);
  const valid = rounds.filter(r => r.status === 'ready' && Number.isFinite(r.quality?.total));
  const issues = new Map();
  const states = new Map();
  const criterionStates = new Map();
  function addReason(code, path, round) {
    const key = code + ':' + path;
    if (!issues.has(key)) issues.set(key, { code, path, rounds: [] });
    const numbers = issues.get(key).rounds;
    if (!numbers.includes(round)) numbers.push(round);
  }

  for (const [i, result] of rounds.entries()) {
    for (const issue of result.quality?.evaluationIssues || []) addReason(issue.code, issue.path, i + 1);
    for (const item of result.quality?.taskCompletion?.requirements || []) {
      if (!states.has(item.id)) states.set(item.id, new Map());
      states.get(item.id).set(i + 1, item.status);
    }
    for (const item of result.quality?.criteria || []) {
      if (!criterionStates.has(item.id)) criterionStates.set(item.id, new Map());
      criterionStates.get(item.id).set(i + 1, item.status);
    }
  }
  for (const [id, byRound] of states) {
    if (new Set(byRound.values()).size > 1) {
      for (const round of byRound.keys()) addReason('ROUND_STATUS_DISAGREEMENT', 'requirements.' + id, round);
    }
  }
  for (const [id, byRound] of criterionStates) {
    if (new Set(byRound.values()).size > 1) {
      for (const round of byRound.keys()) addReason('ROUND_STATUS_DISAGREEMENT', 'criteria.' + id, round);
    }
  }
  const reviewReasons = [...issues.values()];
  const attempts = rounds.reduce((sum, r) => sum + (r.attempts || 0), 0);
  const common = { model: rounds[0].model, attempts, rounds, reviewReasons };
  if (rounds.length < ROUND_COUNT) {
    return { ...common, status: 'pending', quality: null, medianRound: null, error: null,
      ...(reviewReasons.length ? { repairStatus: 'needs_review' } : {}) };
  }
  if (valid.length !== ROUND_COUNT) {
    return { ...common, status: 'failed', quality: null, medianRound: null, repairStatus: 'needs_review',
      error: `仅取得 ${valid.length}/${ROUND_COUNT} 份有效评分，无法计算三评中位数。${[...new Set(rounds.filter(r => r.status === 'failed').map(r => r.error).filter(Boolean))].join('；')}` };
  }
  const median = valid.map(r => r.quality.total).sort((a, b) => a - b)[1];
  const index = rounds.findIndex(r => r.quality.total === median);
  const repairStatus = reviewReasons.length ? 'needs_review' : rounds.some(r => r.repairStatus === 'repaired') ? 'repaired' : 'not_needed';
  return { ...rounds[index], ...common, evaluatedAt: rounds.at(-1).evaluatedAt, medianRound: index + 1, repairStatus };
}

module.exports = { aggregateJudgeRounds, ROUND_COUNT };
