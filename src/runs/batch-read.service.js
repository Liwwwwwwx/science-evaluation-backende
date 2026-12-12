const { TeamServiceError } = require('../errors');
const { comparisonOf } = require('./batch-comparison');
const {
  SERVICE_LABELS, SERVICE_ORDER, servicePlans, mapRun, mapSummaryEntry, summarizeRuns,
  summaryOf, detailOf, lowestDisplayScore, publicRun,
} = require('./batch-summary');

const PAGE_SIZE = 20;
const MAX_CACHED_BATCH_SUMMARIES = 256;

function createBatchReadService({ repository, scoringUsage } = {}) {
  if (!repository) throw new Error('批次读取仓储未配置');

  // 只保留计数和均分。每次访问都由数据库重新校验可见行版本。
  const summaryCache = new Map();

  async function requirePlan(id, userId, missing = '批次不存在') {
    const result = await repository.plan(id, userId);
    if (!result.storageReady) throw new TeamServiceError(503, 'BATCH_STORAGE_UNAVAILABLE', '批次存储尚未迁移');
    if (!result.plan) throw new TeamServiceError(404, 'BATCH_NOT_FOUND', missing);
    return result.plan;
  }

  async function groupedRuns(ids, userId) {
    const rows = await repository.runsByBatchIds(ids, userId);
    return Map.groupBy(rows, row => row.batch_id);
  }

  async function list({ source = 'all', state = '', from = '', to = '', schemeId = '', page = 1, pageSize = PAGE_SIZE, userId = null } = {}) {
    const items = [];
    const chunkSize = 100;
    async function summarize(plans) {
      const byBatch = new Map();
      if (repository.summariesByBatchIds) {
        const cacheKey = id => JSON.stringify([userId, id]);
        const cached = new Map();
        const revisions = Object.create(null);
        for (const { id } of plans) {
          const entry = summaryCache.get(cacheKey(id));
          if (entry) {
            revisions[id] = entry.revision;
            cached.set(id, entry.summary);
          }
        }
        const groups = await repository.summariesByBatchIds(plans.map(plan => plan.id), userId, revisions);
        for (const group of groups) {
          const summary = group.entries === null ? cached.get(group.batch_id) : summarizeRuns(group.entries.map(mapSummaryEntry));
          byBatch.set(group.batch_id, summary);
          const key = cacheKey(group.batch_id);
          summaryCache.delete(key);
          summaryCache.set(key, { revision: group.revision, summary });
          if (summaryCache.size > MAX_CACHED_BATCH_SUMMARIES) summaryCache.delete(summaryCache.keys().next().value);
        }
      } else {
        const grouped = await groupedRuns(plans.map(plan => plan.id), userId);
        for (const [id, rows] of grouped) byBatch.set(id, summarizeRuns(rows.map(mapRun)));
      }
      const usage = await scoringUsage?.byBatch(plans.map(plan => plan.id), userId);
      return plans.map(plan => ({ ...summaryOf(plan, byBatch.get(plan.id) || summarizeRuns([])), scoringUsage: usage?.get(plan.id) ?? null }));
    }
    if (!state && repository.pagePlans) {
      const requested = Math.max(Number(page) || 1, 1);
      let result = await repository.pagePlans({ source, from, to, schemeId, limit: pageSize, offset: (requested - 1) * pageSize, userId });
      if (!result.storageReady) return { items: [], total: 0, page: 1, pageSize, storageReady: false };
      const safePage = Math.min(requested, Math.max(1, Math.ceil(result.total / pageSize)));
      if (safePage !== requested) result = await repository.pagePlans({ source, from, to, schemeId, limit: pageSize, offset: (safePage - 1) * pageSize, userId });
      return { items: await summarize(result.items), total: result.total, page: safePage, pageSize, storageReady: true, ...(schemeId ? { schemeFilterApplied: true } : {}) };
    }
    for (let offset = 0; ; offset += chunkSize) {
      const result = repository.pagePlans ? await repository.pagePlans({ source, from, to, schemeId, limit: chunkSize, offset, userId }) : await repository.plans({ source, from, to, limit: chunkSize, offset, userId });
      if (!result.storageReady) return { items: [], total: 0, page: 1, pageSize, storageReady: false };
      const plans = schemeId ? result.items.filter(plan => plan.config_snapshot?.scheme?.id === schemeId) : result.items;
      items.push(...(await summarize(plans)).filter((item) => !state || item.state === state));
      if (result.items.length < chunkSize) break;
    }
    const safePage = Math.min(Math.max(Number(page) || 1, 1), Math.max(1, Math.ceil(items.length / pageSize)));
    return { items: items.slice((safePage - 1) * pageSize, safePage * pageSize), total: items.length, page: safePage, pageSize, storageReady: true, ...(schemeId ? { schemeFilterApplied: true } : {}) };
  }

  async function get(id, userId = null) {
    const plan = await requirePlan(id, userId);
    const runs = (await repository.runsByBatchIds([String(id)], userId)).map(mapRun);
    const usage = await scoringUsage?.byBatch([String(id)], userId);
    return { ...detailOf(plan, runs), scoringUsage: usage?.get(String(id)) ?? null };
  }

  async function runs(id, { serviceKey = '', status = '', execution = '', sort = 'scoreAsc', page = 1, pageSize = PAGE_SIZE, userId = null } = {}) {
    const plan = await requirePlan(id, userId);
    const allowed = servicePlans(plan).map((service) => service.key);
    if (serviceKey && !allowed.includes(serviceKey)) throw new TeamServiceError(400, 'BATCH_SERVICE_INVALID', '服务筛选无效');
    let items = (await repository.runsByBatchIds([String(id)], userId)).map(mapRun);
    if (serviceKey) items = items.filter((run) => run.serviceKey === serviceKey);
    if (status) items = items.filter((run) => run.status === status);
    if (execution) items = items.filter((run) => run.execution === execution);
    items.sort((left, right) => {
      if (sort === 'startedAtAsc') return Date.parse(left.startedAt) - Date.parse(right.startedAt);
      if (sort === 'startedAtDesc') return Date.parse(right.startedAt) - Date.parse(left.startedAt);
      const leftScore = lowestDisplayScore(left);
      const rightScore = lowestDisplayScore(right);
      if (leftScore === null && rightScore === null) return Date.parse(right.startedAt) - Date.parse(left.startedAt);
      if (leftScore === null) return 1;
      if (rightScore === null) return -1;
      return sort === 'scoreDesc' ? rightScore - leftScore : leftScore - rightScore;
    });
    const safePage = Math.min(Math.max(Number(page) || 1, 1), Math.max(1, Math.ceil(items.length / pageSize)));
    return { batchId: String(id), items: items.slice((safePage - 1) * pageSize, safePage * pageSize).map(publicRun), total: items.length, page: safePage, pageSize };
  }

  async function comparison(id, { against = 'previous', userId = null } = {}) {
    const plan = await requirePlan(id, userId);
    const previous = against && against !== 'previous'
      ? await requirePlan(against, userId, '对比批次不存在')
      : await repository.previousPlan(plan.source, plan.calendar_date ?? plan.plan_date, userId);
    if (!previous || previous.source !== plan.source) return comparisonOf(plan, previous, [], []);

    // 两个计划都可见后一次读取，避免两次查询落在不同的运行快照上。
    const grouped = await groupedRuns([...new Set([String(plan.id), String(previous.id)])], userId);
    const rowsFor = batch => (grouped.get(String(batch.id)) || []).map(mapRun);
    return comparisonOf(plan, previous, rowsFor(plan), rowsFor(previous));
  }

  return { list, get, runs, comparison };
}

module.exports = { createBatchReadService, SERVICE_LABELS, SERVICE_ORDER };
