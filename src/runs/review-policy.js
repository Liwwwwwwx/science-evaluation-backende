const { TeamServiceError } = require('../errors');

const DECISIONS = new Set(['accepted', 'passed', 'below', 'retest', 'standard_issue']);

function isReviewDecision(value) {
  return DECISIONS.has(value);
}

function reviewTarget(current) {
  if (!current) throw new TeamServiceError(404, 'NOT_FOUND', '运行不存在');
  if (current.run?.outputClearedAt) throw new TeamServiceError(409, 'RUN_OUTPUT_CLEARED', '此运行的输出已清除，无法复核');
  if (!['done', 'error', 'cancelled'].includes(current.status) || !['done', 'error', 'cancelled'].includes(current.run?.status)) {
    throw new TeamServiceError(409, 'RUN_NOT_REVIEWABLE', '运行尚未结束，不能复核');
  }
  const attemptId = typeof current.run?.scoring?.attemptId === 'string' ? current.run.scoring.attemptId : '';
  return { current, attemptId };
}

module.exports = { isReviewDecision, reviewTarget };
