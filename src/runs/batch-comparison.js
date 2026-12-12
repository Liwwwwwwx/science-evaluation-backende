const { JUDGES, planDate, servicePlans, serviceDetails, totalScore } = require('./batch-summary');

const THRESHOLD_POINTS = 5;

function imageInputMode(score) {
  const source = score?.quality?.source;
  const sent = source?.imageCoverage?.sent;
  return (Number.isFinite(sent) ? sent > 0 : source?.imagesInspected === true) ? 'vision' : 'text';
}

function comparableScores(previous, current) {
  if (previous.execution !== 'completed' || current.execution !== 'completed') return [null, null];
  for (const key of Object.keys(JUDGES)) {
    const before = previous.rawScores?.[JUDGES[key]];
    const after = current.rawScores?.[JUDGES[key]];
    if (before?.status !== 'ready' || after?.status !== 'ready') continue;
    if (previous.answerTruncated || current.answerTruncated || before.quality?.source?.truncated === true || after.quality?.source?.truncated === true) continue;
    if (imageInputMode(before) !== imageInputMode(after)) continue;
    if (!before.model || !after.model || before.model !== after.model) continue;
    const beforeScore = totalScore(previous.rawScores, key);
    const afterScore = totalScore(current.rawScores, key);
    if (beforeScore !== null && afterScore !== null) return [beforeScore, afterScore];
  }
  return [null, null];
}

function levelOf(previous, current, before, after) {
  if (previous.execution === 'unfinished' || current.execution === 'unfinished') return null;
  const previousFailed = ['failed', 'timeout'].includes(previous.execution);
  const currentFailed = ['failed', 'timeout'].includes(current.execution);
  if (!previousFailed && currentFailed) return 'new_failure';
  if (previousFailed && current.execution === 'completed') return 'fixed';
  if (before === null || after === null) return null;
  const delta = after - before;
  if (delta <= -THRESHOLD_POINTS) return 'regressed';
  if (delta >= THRESHOLD_POINTS) return 'improved';
  return 'stable';
}

function questionComparisons(currentRuns, previousRuns) {
  const current = new Map();
  const previous = new Map();
  for (const run of currentRuns) if (run.questionId && run.datasetVersion) current.set(`${run.serviceKey}\0${run.questionId}\0${run.datasetVersion}`, run);
  for (const run of previousRuns) if (run.questionId && run.datasetVersion) previous.set(`${run.serviceKey}\0${run.questionId}\0${run.datasetVersion}`, run);
  const questions = [];
  for (const [key, after] of current) {
    const before = previous.get(key);
    if (!before) continue;
    const [beforeScore, afterScore] = comparableScores(before, after);
    const level = levelOf(before, after, beforeScore, afterScore);
    questions.push({
      questionId: after.questionId,
      datasetVersion: after.datasetVersion,
      question: after.question || before.question,
      serviceKey: after.serviceKey,
      before: { score: beforeScore, status: before.execution },
      after: { score: afterScore, status: after.execution },
      delta: beforeScore !== null && afterScore !== null ? afterScore - beforeScore : null,
      level,
    });
  }
  const order = { regressed: 0, new_failure: 1, improved: 2, fixed: 3, stable: 4 };
  questions.sort((left, right) => ((order[left.level] ?? 5) - (order[right.level] ?? 5)) || ((left.delta ?? 0) - (right.delta ?? 0)));
  return questions;
}

function ruleHashes(plan, runs) {
  return [...new Set([
    plan.rule_snapshot?.hash,
    ...runs.map((run) => run.ruleSnapshot?.hash),
  ].filter((value) => typeof value === 'string' && value))].sort();
}

function models(runs) {
  return [...new Set(runs.flatMap((run) => Object.values(JUDGES).map((key) => run.rawScores?.[key]?.model)).filter((value) => typeof value === 'string' && value))].sort();
}

function compatibleImageModes(first, second) {
  return Object.values(JUDGES).every(key => {
    const modes = runs => new Set(runs.map(run => run.rawScores?.[key]).filter(item => item?.status === 'ready').map(imageInputMode));
    const a = modes(first); const b = modes(second);
    return a.size <= 1 && b.size <= 1 && (!a.size || !b.size || [...a][0] === [...b][0]);
  });
}

function batchInfo(plan) {
  const planned = servicePlans(plan).reduce((sum, service) => sum + service.expected, 0);
  return { batchId: plan.id, date: planDate(plan), planned };
}

function scoreDelta(after, before) {
  if (!after?.model || after.model !== before?.model || after.mean == null || before.mean == null) return null;
  return Math.round((after.mean - before.mean) * 10) / 10;
}

function comparisonOf(basePlan, previousPlan, baseRuns, previousRuns) {
  const base = batchInfo(basePlan);
  const previous = previousPlan ? batchInfo(previousPlan) : null;
  function unavailable(reason) {
    return { base, previous, comparable: false, mode: 'none', reason, matchedQuestions: 0, thresholdPoints: THRESHOLD_POINTS, services: [], questions: [] };
  }
  if (!previousPlan) return unavailable('没有更早的同来源批次可用于比较。');
  if (basePlan.source !== previousPlan.source) return unavailable('不同来源的批次不能直接比较。');
  const baseHashes = ruleHashes(basePlan, baseRuns);
  const previousHashes = ruleHashes(previousPlan, previousRuns);
  const baseModels = models(baseRuns);
  const previousModels = models(previousRuns);
  if (baseHashes.length && previousHashes.length && baseHashes.join('\0') !== previousHashes.join('\0')) {
    return unavailable('两批次的评分规则版本不同，不能直接比较。');
  }
  if (baseModels.length && previousModels.length && baseModels.join('\0') !== previousModels.join('\0')) {
    return unavailable('两批次使用的评分模型不同，不能直接比较。');
  }
  if (!compatibleImageModes(baseRuns, previousRuns)) {
    return unavailable('两批次的图片评分方式不一致，不能直接比较。');
  }
  const questions = questionComparisons(baseRuns, previousRuns);
  const sameRule = baseHashes.length === 1 && previousHashes.length === 1 && baseHashes[0] === previousHashes[0];
  const strict = sameRule && baseModels.length > 0 && previousModels.length > 0 && baseModels.join('\0') === previousModels.join('\0');
  const mode = questions.length && strict ? 'question' : 'aggregate';
  const currentServices = new Map(serviceDetails(basePlan, baseRuns).map(service => [service.serviceKey, service]));
  const previousServices = new Map(serviceDetails(previousPlan, previousRuns).map(service => [service.serviceKey, service]));
  const matchedByService = Map.groupBy(questions, question => question.serviceKey);
  const keys = [...new Set([...currentServices.keys(), ...previousServices.keys()])];
  const services = keys.map(serviceKey => {
    const after = currentServices.get(serviceKey);
    const before = previousServices.get(serviceKey);
    const afterFailures = after ? after.totals.failed + after.totals.timeout : 0;
    const beforeFailures = before ? before.totals.failed + before.totals.timeout : 0;
    const matched = matchedByService.get(serviceKey) || [];
    return {
      serviceKey,
      label: after?.label || before?.label || serviceKey,
      scoreDelta: {
        deepSeek: strict ? scoreDelta(after?.scores.deepSeek, before?.scores.deepSeek) : null,
        qwen: strict ? scoreDelta(after?.scores.qwen, before?.scores.qwen) : null,
      },
      completionDelta: (after?.totals.completed || 0) - (before?.totals.completed || 0),
      failureDelta: afterFailures - beforeFailures,
      newFailureCount: mode === 'question' ? matched.filter((question) => question.level === 'new_failure').length : null,
      fixedCount: mode === 'question' ? matched.filter((question) => question.level === 'fixed').length : null,
    };
  });
  return {
    base,
    previous,
    comparable: true,
    mode,
    reason: mode === 'question' ? null : (!strict ? '评分规则或模型版本无法确认，分数不作比较；仅展示执行汇总。' : '没有同题同版本记录，只比较服务汇总。'),
    matchedQuestions: questions.length,
    thresholdPoints: THRESHOLD_POINTS,
    services,
    questions: mode === 'question' ? questions.filter((question) => question.level !== null) : [],
  };
}

module.exports = { comparisonOf };
