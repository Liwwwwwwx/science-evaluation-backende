const { isScenarioRun } = require('../scoring/scenario');

function statusFields(value) {
  const nativeStatus = value.run && value.run.status;
  const executionStatus = value.status === 'queued' ? 'queued' : value.status === 'paused' ? 'paused' : value.status === 'cancelled' ? 'cancelled'
    : nativeStatus === 'error' || (!nativeStatus && value.status === 'error') ? 'failed'
    : nativeStatus === 'done' ? 'succeeded' : 'running';
  const items = Object.values(value.scores || {}).filter((item) => item && typeof item.status === 'string');
  let scoringStatus = 'pending';
  if (value.status === 'paused') scoringStatus = 'absent';
  else if (value.scoreError) scoringStatus = 'unknown';
  else if (items.some((item) => item.status === 'pending')) scoringStatus = 'pending';
  else if (items.some((item) => item.status === 'failed') && items.some((item) => item.status === 'ready')) scoringStatus = 'partial';
  else if (items.some((item) => item.status === 'failed')) scoringStatus = 'failed';
  else if (items.some((item) => item.status === 'ready')) scoringStatus = 'ready';
  else if (items.length && items.every((item) => item.status === 'unavailable')) scoringStatus = 'unavailable';
  else if (items.length && items.every((item) => ['absent', 'skipped', 'unavailable'].includes(item.status))) scoringStatus = 'absent';
  else if (items.length) scoringStatus = 'unknown';
  const firstRetry = value.firstRetry || value.run?.firstRetry;
  return { ...value, ...(firstRetry ? { firstRetry } : {}), executionStatus, scoringStatus };
}

function recoverScoringSnapshot(value) {
  if (isScenarioRun(value) && value.run?.conversation?.scoring) {
    const conversation = value.run.conversation;
    const recovered = recoverScoringSnapshot({ ...value, questionSourceType: null, run: { ...value.run, scenario: undefined, conversation: undefined, scoring: conversation.scoring }, scores: conversation.scores });
    return { ...value, status: recovered.status, scores: recovered.scores, run: { ...value.run, conversation: { ...conversation, scores: recovered.scores, scoring: recovered.run.scoring } } };
  }
  const attempt = value.run?.scoring;
  if (!attempt || attempt.finishedAt || !(Date.parse(attempt.expiresAt) <= Date.now())) return value;
  const scores = Object.fromEntries(Object.entries(value.scores || {}).map(([key, item]) => [key, item?.status === 'pending' ? { ...item, status: 'failed', quality: null, error: '本轮评分已超时或中断，可仅重新评分' } : item]));
  const status = value.status === 'cancelled' || value.run.status === 'cancelled' ? 'cancelled' : value.run.status === 'error' || (value.status === 'error' && value.run.status !== 'done') ? 'error' : 'done';
  return { ...value, scores, status, run: { ...value.run, scoring: { ...attempt, expired: true } } };
}

module.exports = { statusFields, recoverScoringSnapshot };
