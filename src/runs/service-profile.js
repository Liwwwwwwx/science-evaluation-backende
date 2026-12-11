const { TeamServiceError } = require('../errors');

const JUDGES = ['deepSeekScore', 'qwenScore'];
const JUDGE_LABELS = { deepSeekScore: 'DeepSeek', qwenScore: '千问' };
const PASS_SCORE = 80;
const DAY = 24 * 60 * 60 * 1000;
const DAYS = new Set([7, 30, 90]);

function beijingDate(value) {
  return new Date(value).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}
function round1(value) { return Math.round(value * 10) / 10; }
function percent(part, total) { return total ? Math.round((part / total) * 1000) / 10 : null; }

function judgeState(value) {
  if (!value || typeof value !== 'object') return null;
  const total = value.quality?.total;
  if (value.status !== 'ready' || typeof total !== 'number' || !Number.isFinite(total)) return null;
  return total;
}
function bothReady(row) {
  return JUDGES.every(key => judgeState(row.scores?.[key]) !== null);
}
function passed(row) {
  return bothReady(row) && JUDGES.every(key => judgeState(row.scores[key]) >= PASS_SCORE);
}
function failed(row) {
  return row.status === 'error' || row.run?.status === 'error';
}
function timedOut(row) {
  return failed(row) && /超时|timeout/i.test(`${row.error || ''} ${row.run?.error || ''}`);
}

function collectDimensions(rows, judgeKey) {
  const dimensions = new Map();
  const criteria = new Map();
  for (const row of rows) {
    const quality = row.scores?.[judgeKey]?.quality;
    if (!quality) continue;
    const dims = quality.dimensions && typeof quality.dimensions === 'object' ? quality.dimensions : null;
    if (dims) {
      for (const [id, value] of Object.entries(dims)) {
        if (!value || typeof value.score !== 'number' || !Number.isFinite(value.score)) continue;
        const item = dimensions.get(id) || { id, label: typeof value.label === 'string' && value.label ? value.label : id, sum: 0, count: 0 };
        item.sum += value.score; item.count += 1; dimensions.set(id, item);
      }
    }
    if (Array.isArray(quality.criteria)) {
      for (const item of quality.criteria) {
        if (!item || typeof item.score !== 'number' || !Number.isFinite(item.score) || !(item.points > 0)) continue;
        const keyId = String(item.id || item.name || '');
        if (!keyId) continue;
        const entry = criteria.get(keyId) || { id: keyId, label: typeof item.name === 'string' && item.name ? item.name : keyId, sum: 0, count: 0 };
        entry.sum += (item.score / item.points) * 100; entry.count += 1; criteria.set(keyId, entry);
      }
    }
  }
  const finish = map => [...map.values()].map(item => ({ id: item.id, label: item.label, value: round1(item.sum / item.count), count: item.count })).sort((a, b) => b.value - a.value);
  return dimensions.size ? { kind: 'dimensions', items: finish(dimensions) } : criteria.size ? { kind: 'criteria', items: finish(criteria) } : { kind: 'none', items: [] };
}

function createServiceProfileService({ pgPool, serviceSettings } = {}) {
  if (!pgPool) throw new Error('单服务画像需要测评数据库');

  async function get({ serviceKey, days = 30, judge = 'deepSeekScore' } = {}) {
    if (!serviceSettings) throw new TeamServiceError(503, 'SERVICE_SETTINGS_UNAVAILABLE', '服务配置不可用');
    if (typeof serviceKey !== 'string' || !serviceKey || serviceKey.length > 100) throw new TeamServiceError(400, 'SERVICE_INVALID', '请选择测评服务');
    if (!DAYS.has(days)) throw new TeamServiceError(400, 'DAYS_INVALID', '统计周期需为 7、30 或 90 天');
    if (!JUDGES.includes(judge)) throw new TeamServiceError(400, 'JUDGE_INVALID', '请选择评委');
    const settings = await serviceSettings.list();
    const service = settings.items.find(item => item.key === serviceKey && !item.generationOnly);
    if (!service) throw new TeamServiceError(404, 'SERVICE_NOT_FOUND', '测评服务不存在');
    const since = new Date(Date.now() - days * 2 * DAY).toISOString();
    const { rows: raw } = await pgPool.query(`
      SELECT id, status, error, question, started_at, batch_id,
        scores #>> '{deepSeekScore,status}' AS ds_status,
        scores #>> '{deepSeekScore,quality,total}' AS ds_total,
        scores #> '{deepSeekScore,quality,dimensions}' AS ds_dims,
        scores #> '{deepSeekScore,quality,criteria}' AS ds_criteria,
        scores #>> '{qwenScore,status}' AS qw_status,
        scores #>> '{qwenScore,quality,total}' AS qw_total,
        scores #> '{qwenScore,quality,dimensions}' AS qw_dims,
        scores #> '{qwenScore,quality,criteria}' AS qw_criteria,
        run->>'status' AS run_status,
        run->>'error' AS run_error
      FROM public.unified_evaluation_runs
      WHERE service_key = $1 AND started_at >= $2::timestamptz
      ORDER BY started_at DESC LIMIT 5000`, [serviceKey, since]);
    const number = value => value === null || value === undefined ? null : Number(value);
    const rows = raw.map(row => ({
      id: row.id, status: row.status, error: row.error, question: row.question, started_at: row.started_at, batch_id: row.batch_id,
      scores: {
        deepSeekScore: { status: row.ds_status, quality: { total: number(row.ds_total), dimensions: row.ds_dims, criteria: row.ds_criteria } },
        qwenScore: { status: row.qw_status, quality: { total: number(row.qw_total), dimensions: row.qw_dims, criteria: row.qw_criteria } },
      },
      run: { status: row.run_status, error: row.run_error },
    }));
    const now = Date.now();
    const current = rows.filter(row => Date.parse(row.started_at) >= now - days * DAY);
    const previous = rows.filter(row => Date.parse(row.started_at) < now - days * DAY);
    const scoreOf = row => judgeState(row.scores?.[judge]);
    const scored = current.filter(row => scoreOf(row) !== null);
    const previousScored = previous.filter(row => scoreOf(row) !== null);
    const avg = scored.length ? round1(scored.reduce((sum, row) => sum + scoreOf(row), 0) / scored.length) : null;
    const previousAvg = previousScored.length ? round1(previousScored.reduce((sum, row) => sum + scoreOf(row), 0) / previousScored.length) : null;
    const passedCount = current.filter(passed).length;
    const bothReadyCount = current.filter(bothReady).length;
    const previousPassed = previous.filter(passed).length;
    const previousBothReady = previous.filter(bothReady).length;
    const byDate = new Map();
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      const date = beijingDate(now - offset * DAY);
      byDate.set(date, { date, scores: [], passed: 0, scored: 0, bothReady: 0 });
    }
    for (const row of scored) {
      const item = byDate.get(beijingDate(row.started_at));
      if (!item) continue;
      item.scores.push(scoreOf(row));
      item.scored += 1;
      if (bothReady(row)) {
        item.bothReady += 1;
        if (passed(row)) item.passed += 1;
      }
    }
    const trend = [...byDate.values()].map(item => ({ date: item.date, count: item.scored, avg: item.scored ? round1(item.scores.reduce((sum, value) => sum + value, 0) / item.scored) : null, passRate: percent(item.passed, item.bothReady) }));
    const bins = Array.from({ length: 10 }, (_, index) => ({ label: index === 9 ? '90–100' : `${index * 10}–${index * 10 + 9}`, count: 0 }));
    for (const row of scored) {
      const value = Math.max(0, Math.min(100, scoreOf(row)));
      bins[Math.min(9, Math.floor(value / 10))].count += 1;
    }
    const dimensions = collectDimensions(scored, judge);
    const recent = current.filter(row => ['done', 'error', 'cancelled'].includes(row.status)).slice(0, 10).map(row => ({
      runId: row.id, title: String(row.question || '').slice(0, 120), status: row.status,
      score: scoreOf(row), startedAt: row.started_at, batchId: row.batch_id || null,
    }));
    return {
      service: {
        key: service.key, label: service.label, enabled: service.enabled === true,
        addressConfigured: Boolean(service.address || service.defaultAddress),
        scenarios: (service.generation?.scenarios || []).map(item => item.name).filter(Boolean),
      },
      range: { days, from: beijingDate(now - (days - 1) * DAY), to: beijingDate(now) },
      judge: { key: judge, label: JUDGE_LABELS[judge] },
      totals: {
        runs: current.length, scored: scored.length, avg,
        passRate: percent(passedCount, bothReadyCount), passed: passedCount,
        failed: current.filter(failed).length, timeout: current.filter(timedOut).length,
        pending: current.filter(row => ['queued', 'running', 'scoring'].includes(row.status)).length,
      },
      previous: { runs: previous.length, scored: previousScored.length, avg: previousAvg, passRate: percent(previousPassed, previousBothReady) },
      trend, dimensions, distribution: bins, recent,
    };
  }

  return { get };
}

module.exports = { createServiceProfileService };
