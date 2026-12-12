const { RSI_QUESTION_LAYOUTS, sharedCombinedCount } = require('./batch-scheme');
const { SERVICE_LABELS: CURRENT_SERVICE_LABELS, HISTORICAL_SERVICE_LABELS } = require('./service-settings');

const SERVICE_ORDER = ['mission-material', 'advanced_research', 'literature', 'literature-aircraft', 'alloy', 'synthesis', 'new-material', 'new-material-rsi', 'alpha-rsi', 'alpha-combined-rsi'];
const SERVICE_LABELS = { ...HISTORICAL_SERVICE_LABELS, ...CURRENT_SERVICE_LABELS };
const JUDGES = { deepSeek: 'deepSeekScore', qwen: 'qwenScore' };
const LOW_SCORE_LIMIT = 5;
const FAILURE_LIMIT = 5;

function dateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}
function planDate(plan) { return dateOnly(plan.calendar_date ?? plan.plan_date); }

function iso(value) {
  return value ? new Date(value).toISOString() : null;
}

function servicePlans(plan) {
  if (plan.source === 'trial' || plan.source === 'manual' || plan.source === 'open') {
    const items = plan.items && typeof plan.items === 'object' && !Array.isArray(plan.items) ? plan.items : {};
    const counts = plan.item_counts && typeof plan.item_counts === 'object' ? plan.item_counts : null;
    const config = plan.config_snapshot?.config;
    const expected = key => {
      if (counts && typeof counts[key] === 'number') return counts[key];
      if (Array.isArray(items[key])) return items[key].length;
      const value = config?.services?.[key];
      const base = typeof value === 'number' ? value : (Number(value?.aviation) || 0) + (Number(value?.synthesis) || 0);
      return base + (key === 'alpha-combined-rsi' ? Number(config?.rsiManufacturingCount) || 0 : 0);
    };
    const legacyDefaults = plan.source === 'trial' && !config
      ? SERVICE_ORDER.filter(key => !['alpha-rsi', 'alpha-combined-rsi', 'new-material-rsi', 'advanced_research'].includes(key))
      : [];
    const keys = new Set([...SERVICE_ORDER, ...Object.keys(config?.services || {}), ...Object.keys(counts || items)]);
    return [...keys]
      .filter(key => config ? expected(key) > 0 : legacyDefaults.includes(key) || Object.hasOwn(counts || items, key))
      .map(key => ({ key, label: plan.config_snapshot?.serviceLabels?.[key] || SERVICE_LABELS[key] || key, expected: expected(key) }));
  }
  return [{ key: 'mission-material', label: SERVICE_LABELS['mission-material'], expected: typeof plan.item_count === 'number' ? plan.item_count : Array.isArray(plan.items) ? plan.items.length : 0 }];
}

function totalScore(scores, key) {
  const item = scores?.[JUDGES[key]];
  const value = item?.quality?.total;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function readyScore(row, key) {
  const item = row.scores?.[JUDGES[key]];
  return item?.status === 'ready' ? totalScore(row.scores, key) : null;
}

function provisionalScore(row, key) {
  const item = row.scores?.[JUDGES[key]];
  return item?.status === 'ready' && (row.answer_truncated === true || item.quality?.source?.truncated === true);
}

function usableScore(row, key) {
  if (provisionalScore(row, key)) return null;
  return readyScore(row, key);
}

function executionOf(row) {
  const runStatus = row.run_status || null;
  const error = String(row.error || '');
  if (runStatus === 'error' || (row.status === 'error' && !runStatus)) return /超时|timeout/i.test(error) ? 'timeout' : 'failed';
  if (runStatus === 'done' || (row.status === 'done' && !runStatus)) return 'completed';
  return 'unfinished';
}

function mapRun(row) {
  return {
    runId: row.id,
    questionId: row.question_id || null,
    datasetVersion: row.dataset_version || null,
    question: String(row.question || ''),
    comparisonGroupId: row.comparison_group_id || null,
    serviceKey: row.service_key,
    ...(['composition', 'manufacturing'].includes(row.question_kind) ? { questionKind: row.question_kind } : {}),
    status: row.status,
    execution: executionOf(row),
    scores: { deepSeek: usableScore(row, 'deepSeek'), qwen: usableScore(row, 'qwen') },
    displayScores: { deepSeek: readyScore(row, 'deepSeek'), qwen: readyScore(row, 'qwen') },
    provisionalScores: { deepSeek: provisionalScore(row, 'deepSeek'), qwen: provisionalScore(row, 'qwen') },
    error: row.error || null,
    startedAt: iso(row.started_at) || '',
    elapsedMs: row.elapsed_ms != null && row.elapsed_ms !== '' && Number.isFinite(Number(row.elapsed_ms)) ? Number(row.elapsed_ms) : null,
    answerTruncated: row.answer_truncated === true,
    ruleSnapshot: row.rule_snapshot || null,
    rawScores: row.scores || null,
  };
}

function mapSummaryEntry(entry) {
  const scores = {};
  const makeJudge = index => ({ status: entry[index + 1], model: entry[index + 2], quality: { total: entry[index + 3], source: { truncated: entry[index + 4] } } });
  if (entry[4]) scores.deepSeekScore = makeJudge(4);
  if (entry[9]) scores.qwenScore = makeJudge(9);
  const row = { status: entry[0], run_status: entry[1], error: entry[2] ? 'timeout' : '', answer_truncated: entry[3], scores };
  return { status: row.status, execution: executionOf(row), answerTruncated: row.answer_truncated === true, rawScores: scores };
}

function judgeSummary(runs, key) {
  const states = { ready: 0, provisional: 0, pending: 0, failed: 0, unavailable: 0, absent: 0, invalid: 0 };
  const values = [];
  let model = null;
  for (const run of runs) {
    const item = run.rawScores?.[JUDGES[key]];
    if (!item) { states.absent++; continue; }
    if (item.model && !model) model = item.model;
    if (item.status !== 'ready') {
      if (Object.hasOwn(states, item.status)) states[item.status]++; else states.absent++;
      continue;
    }
    const total = totalScore(run.rawScores, key);
    if (total === null) { states.invalid++; continue; }
    if (run.answerTruncated || item.quality?.source?.truncated === true) { states.provisional++; continue; }
    states.ready++;
    values.push(total);
  }
  const mean = values.length ? Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10 : null;
  return { mean, count: values.length, ...states, model };
}

function lowestScore(run) {
  const values = [run.scores.deepSeek, run.scores.qwen].filter((value) => value !== null);
  return values.length ? Math.min(...values) : null;
}

function lowestDisplayScore(run) {
  const values = [run.displayScores?.deepSeek, run.displayScores?.qwen].filter((value) => typeof value === 'number');
  return values.length ? Math.min(...values) : null;
}

function publicRun(run) {
  const { rawScores, answerTruncated, ruleSnapshot, ...value } = run;
  return value;
}

function totalsOf(runs, planned) {
  const completed = runs.filter((run) => run.execution === 'completed').length;
  const failed = runs.filter((run) => run.execution === 'failed').length;
  const timeout = runs.filter((run) => run.execution === 'timeout').length;
  return {
    planned,
    total: runs.length,
    completed,
    failed,
    timeout,
    unfinished: runs.length - completed - failed - timeout,
    queued: runs.filter((run) => run.status === 'queued').length,
    running: runs.filter((run) => run.status === 'running').length,
    scoring: runs.filter((run) => run.status === 'scoring').length,
  };
}

function addTotals(items, planned) {
  return items.reduce((sum, item) => ({
    planned,
    total: sum.total + item.total,
    completed: sum.completed + item.completed,
    failed: sum.failed + item.failed,
    timeout: sum.timeout + item.timeout,
    unfinished: sum.unfinished + item.unfinished,
    queued: sum.queued + item.queued,
    running: sum.running + item.running,
    scoring: sum.scoring + item.scoring,
  }), { planned, total: 0, completed: 0, failed: 0, timeout: 0, unfinished: 0, queued: 0, running: 0, scoring: 0 });
}

function batchScores(runs) {
  return { deepSeek: judgeSummary(runs, 'deepSeek'), qwen: judgeSummary(runs, 'qwen') };
}

function normalizedState(plan, totals, planned, hasPaused = false) {
  if (plan.state === 'failed' || plan.state === 'skipped') return 'failed';
  if (plan.state === 'generating') return 'preparing';
  if (plan.state === 'dispatching') return 'dispatching';
  if (plan.state === 'empty') return 'done';
  if (totals.queued + totals.running + totals.scoring > 0) return 'running';
  return hasPaused || totals.total < planned ? 'partial' : 'done';
}

function summarizeRuns(runs) {
  return { totals: totalsOf(runs, 0), scores: batchScores(runs), paused: runs.some(run => run.status === 'paused') };
}

function summaryOf(plan, summary) {
  const services = servicePlans(plan);
  const planned = services.reduce((sum, service) => sum + service.expected, 0);
  const totals = { ...summary.totals, planned };
  return {
    batchId: plan.id,
    date: planDate(plan),
    source: plan.source,
    state: normalizedState(plan, totals, planned, summary.paused),
    rawState: plan.state,
    scheme: plan.config_snapshot?.scheme || null,
    error: plan.error || null,
    planned,
    services,
    totals,
    scores: summary.scores,
    startedAt: iso(plan.created_at),
    updatedAt: iso(plan.updated_at),
  };
}

function lowScores(runs) {
  return runs
    .filter((run) => run.execution === 'completed' && lowestScore(run) !== null)
    .sort((left, right) => lowestScore(left) - lowestScore(right))
    .slice(0, LOW_SCORE_LIMIT)
    .map(publicRun);
}

function failures(runs) {
  return runs
    .filter((run) => run.execution === 'failed' || run.execution === 'timeout')
    .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt))
    .slice(0, FAILURE_LIMIT)
    .map(publicRun);
}

// 1109 中带制备要求的题数；v2 起未选 1110 时全部 1109 题都是制备专项。
function manufacturingExpectedOf(plan, service) {
  const { config, rsiQuestionLayout: layout } = plan.config_snapshot || {};
  const manufacturing = service.key === 'alpha-combined-rsi' && RSI_QUESTION_LAYOUTS.includes(layout) ? service.expected - sharedCombinedCount(config, layout) : 0;
  return manufacturing > 0 ? { manufacturingExpected: manufacturing } : {};
}

function serviceDetails(plan, runs) {
  const groups = Map.groupBy(runs, run => run.serviceKey);
  return servicePlans(plan).map((service) => {
    const rows = groups.get(service.key) || [];
    const elapsed = rows.map((run) => run.elapsedMs).filter((value) => typeof value === 'number');
    return {
      serviceKey: service.key,
      label: service.label,
      expected: service.expected,
      ...manufacturingExpectedOf(plan, service),
      totals: totalsOf(rows, service.expected),
      scores: batchScores(rows),
      maxElapsedMs: elapsed.length ? Math.max(...elapsed) : null,
      lowScores: lowScores(rows),
      failures: failures(rows),
    };
  });
}

function detailOf(plan, runs) {
  const services = serviceDetails(plan, runs);
  const planned = services.reduce((sum, service) => sum + service.expected, 0);
  const totals = addTotals(services.map((service) => service.totals), planned);
  return {
    batch: {
      batchId: plan.id,
      date: planDate(plan),
      source: plan.source,
      state: normalizedState(plan, totals, planned, runs.some(run => run.status === 'paused')),
      rawState: plan.state,
      planned,
      services: servicePlans(plan),
      rule: plan.rule_snapshot ? { name: plan.rule_snapshot.name || null, version: plan.rule_snapshot.version || null, hash: plan.rule_snapshot.hash || null } : { name: null, version: null, hash: null },
      scheme: plan.config_snapshot?.scheme || null,
      startedAt: iso(plan.created_at),
      updatedAt: iso(plan.updated_at),
      error: plan.error || null,
    },
    totals,
    scores: batchScores(runs),
    services,
    coverage: {
      planned,
      persisted: totals.total,
      missing: Math.max(0, planned - totals.total),
      note: plan.source === 'manual' ? '仅显示当前账号的手动组合测评。' : plan.source === 'open' ? '开放式测试固定题批次。' : '已持久化自动测评；未入库脚本不在统计范围内。',
    },
    links: { dailyReport: plan.source === 'manual' || plan.source === 'open' ? null : `/daily-reports/${planDate(plan)}`, comparison: plan.source === 'open' ? null : `/batches/${plan.id}/comparison` },
  };
}

module.exports = {
  SERVICE_LABELS, SERVICE_ORDER, JUDGES, planDate, servicePlans, totalScore,
  mapRun, mapSummaryEntry, summarizeRuns, summaryOf, serviceDetails, detailOf, lowestDisplayScore, publicRun,
};
