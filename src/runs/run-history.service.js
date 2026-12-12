const { TeamServiceError } = require('../errors');
const { statusFields } = require('./run-status');

function createRunHistoryService({ repository, runs }) {
  function withRecoveryState(item) {
    // 追问由独立执行器持有，主运行快照已落地并不代表状态未知。
    if (item.researchActive) return { ...item, status: 'running', recoveryState: undefined };
    const job = runs.get(item.runId);
    // 运行中的详情来自内存，数据库列表可能尚未保存最新状态。
    if (job && (!job.settled || job.persistenceError)) return { ...item, status: job.status, scoringInProgress: !!job.run?.scoring && !job.run.scoring.finishedAt && Date.parse(job.run.scoring.expiresAt) > Date.now(), recoveryState: undefined };
    if (!['queued', 'running', 'scoring'].includes(item.status)) return item;
    return !job || job.settled ? { ...item, recoveryState: 'snapshot_only' } : item;
  }
  async function list(query = {}) {
    if (!repository) throw new TeamServiceError(503, 'UNIFIED_EVAL_STORAGE_UNAVAILABLE', '统一运行记录尚未配置');
    const result = await repository.list(query);
    return { ...result, items: result.items.map(withRecoveryState) };
  }
  async function listHistory(userId) {
    if (!repository?.listHistory) throw new TeamServiceError(503, 'HISTORY_UNAVAILABLE', '对话历史存储尚未配置');
    try { return { items: (await repository.listHistory(userId)).map(withRecoveryState), storageReady: true }; }
    catch (error) {
      if (error.code !== '42P01') throw error;
      const fallback = await repository.list({ origin: 'manual', page: 1, pageSize: 50, userId });
      return { items: fallback.items.map(withRecoveryState), storageReady: false };
    }
  }
  async function updateHistory(userId, runId, action, title) {
    if (!repository?.updateHistory) throw new TeamServiceError(503, 'HISTORY_UNAVAILABLE', '对话历史存储尚未配置');
    try { if (!await repository.updateHistory(userId, runId, action, title)) throw new TeamServiceError(404, 'NOT_FOUND', '对话不存在或已移除'); }
    catch (error) { if (error.code === '42P01') throw new TeamServiceError(503, 'HISTORY_STORAGE_UNAVAILABLE', '对话管理存储尚未迁移'); throw error; }
    return { ok: true };
  }
  async function hideAvailable() {
    try { return !!(repository?.hideAvailable && await repository.hideAvailable()); } catch { return false; }
  }
  async function hideRuns(userId, runIds) {
    if (!repository?.hideRuns) throw new TeamServiceError(503, 'HISTORY_UNAVAILABLE', '运行隐藏存储尚未配置');
    if (!Array.isArray(runIds) || runIds.length < 1 || runIds.length > 100) throw new TeamServiceError(400, 'INVALID_INPUT', '一次可移除 1–100 条运行');
    try {
      const hidden = await repository.hideRuns(userId, runIds);
      return { hidden, requested: runIds.length };
    } catch (error) {
      if (error.code === '42P01') throw new TeamServiceError(503, 'HISTORY_STORAGE_UNAVAILABLE', '运行隐藏存储尚未迁移');
      throw error;
    }
  }

  async function getComparison(groupId, userId) {
    if (typeof groupId !== 'string' || !/^[a-f0-9]{16,64}$/i.test(groupId)) throw new TeamServiceError(400, 'COMPARISON_ID_INVALID', '对比组 ID 无效');
    if (!repository?.getComparison || !repository?.comparisonReady || !(await repository.comparisonReady())) throw new TeamServiceError(503, 'COMPARISON_STORAGE_NOT_MIGRATED', '对比存储尚未迁移，请先执行 migrations/012_comparison_groups.sql');
    const items = await repository.getComparison(groupId, userId);
    if (!items.length) throw new TeamServiceError(404, 'COMPARISON_NOT_FOUND', '对比组不存在');
    return { groupId, runs: items.map(item => statusFields(item)) };
  }

  async function questionScores(items, userId) {
    if (!repository?.questionScores) throw new TeamServiceError(503, 'SCORING_STORAGE_UNAVAILABLE', '评分记录尚未配置');
    if (!Array.isArray(items) || items.length > 50 || items.some(v => !v || typeof v.id !== 'string' || !v.id || v.id.length > 200 || typeof v.datasetVersion !== 'string' || !v.datasetVersion || v.datasetVersion.length > 200)) throw new TeamServiceError(400, 'INVALID_INPUT', '题目版本参数无效');
    return { items: await repository.questionScores(items, userId) };
  }

  async function assertRunAccess(runId, userId, write = false) {
    if (!repository?.getAccess) throw new TeamServiceError(503, 'RUN_ACCESS_UNAVAILABLE', '运行权限存储尚未配置');
    const access = await repository.getAccess(runId);
    const owned = !!userId && access?.origin !== 'automation' && access?.owner_user_id === String(userId);
    if (!access || (!owned && (write || access.origin !== 'automation'))) throw new TeamServiceError(404, 'NOT_FOUND', '运行不存在');
    return { owned };
  }

  return { list, listHistory, updateHistory, hideAvailable, hideRuns, getComparison, questionScores, assertRunAccess };
}

module.exports = { createRunHistoryService };
