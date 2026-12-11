'use strict';

const { TeamServiceError } = require('../errors');
const { proposalId, requiredStage } = require('./approvals');
const { isEvaluationAdmin, canEvaluate, requireEvaluationAccess } = require('../auth/evaluation-access');
const { MOE_SERVICE } = require('./policy');
const PREFIX = '/api/evaluation/unified/moe';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;

function pageNumber(query, key) {
  const page = Number(query.get(key) || 1);
  if (!Number.isInteger(page) || page < 1 || page > 10000) throw new TeamServiceError(400, 'MOE_PAGE_INVALID', '分页参数无效');
  return page;
}
function canManageMoe(user, runWriteEnabled) {
  return runWriteEnabled && user.username === 'admin' && user.permissions.includes('team-services:write');
}

async function handleMoe({ req, res, url, user, moe, takeGenerationQuota, publicOrigin, questionBankWriteEnabled, runWriteEnabled, readBody, reply }) {
  if (!moe) throw new TeamServiceError(503, 'MOE_UNAVAILABLE', '专项服务尚未配置');
  const route = url.pathname.slice(PREFIX.length);
  const canWrite = user.permissions.includes('team-services:write');
  const canManage = canManageMoe(user, runWriteEnabled);
  const canUpload = isEvaluationAdmin(user) && questionBankWriteEnabled;
  const [, group, id, decision, ...extra] = route.split('/');
  if (group === 'approvals' && !extra.length && (!id || id === 'pending-count' || proposalId.test(id))) {
    if (!canManage) throw new TeamServiceError(403, 'FORBIDDEN', '没有管理 MoE 提案的权限');
    if (req.method === 'GET' && !decision) {
      if (id === 'pending-count') return reply(res, 200, await moe.approvals.pendingCount());
      const result = id ? await moe.approvals.get(id) : await moe.approvals.list(url.searchParams.get('filter') || 'pending', pageNumber(url.searchParams, 'page'));
      return reply(res, 200, result);
    }
    if (req.method === 'POST' && proposalId.test(id) && requiredStage.has(decision)) {
      if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
      return reply(res, 200, await moe.approvals.decide(id, decision, await readBody(req, 4096), user.username));
    }
  }
  if (req.method === 'GET') {
    if (!route) return reply(res, 200, { ...await moe.catalog(user.id, pageNumber(url.searchParams, 'page'), pageNumber(url.searchParams, 'historyPage'), url.searchParams.get('history') === 'all'), canManage, canUpload, canRescore: canEvaluate(user, 'single', MOE_SERVICE) && runWriteEnabled });
    if (route === '/signals') {
      if (!canWrite) throw new TeamServiceError(403, 'FORBIDDEN', '没有生成训练建议的权限');
      const questionId = url.searchParams.get('questionId');
      const datasetVersion = url.searchParams.get('datasetVersion');
      if (!questionId || !datasetVersion || questionId.length > 200 || datasetVersion.length > 200) throw new TeamServiceError(400, 'MOE_SIGNAL_INVALID', '请选择有效的专项题目');
      return reply(res, 200, await moe.questionSignalPreview(questionId, datasetVersion));
    }
    if (route === '/evolution-proposals') {
      if (!canWrite) throw new TeamServiceError(403, 'FORBIDDEN', '没有查看训练提交记录的权限');
      return reply(res, 200, await moe.listEvolutionProposals(pageNumber(url.searchParams, 'page')));
    }
    if (route === '/evolution-catalog') {
      if (!canManage) throw new TeamServiceError(403, 'FORBIDDEN', '没有查看平台目录的权限');
      return reply(res, 200, await moe.evolutionCatalog());
    }
    const signalBatch = /^\/batches\/([^/]+)\/signals$/.exec(route)?.[1];
    if (signalBatch && UUID.test(signalBatch)) return reply(res, 200, await moe.signalPreview(signalBatch, user.id));
    const batchId = /^\/batches\/([^/]+)$/.exec(route)?.[1];
    if (batchId && UUID.test(batchId)) return reply(res, 200, await moe.detail(batchId, user.id));
  } else if (req.method === 'POST' && ['/import', '/extract-document', '/import-document', '/settings', '/batches', '/single-runs', '/evolution-cases', '/evolution-proposals'].includes(route)) {
    const uploadRoute = ['/import', '/extract-document', '/import-document'].includes(route);
    if (!(uploadRoute ? canUpload : canManage)) throw new TeamServiceError(403, 'FORBIDDEN', '没有执行此专项操作的权限');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    if (route === '/import') return reply(res, 201, await moe.importQuestions(await readBody(req, MAX_IMPORT_BYTES)));
    if (route === '/extract-document') {
      requireEvaluationAccess(user, 'single', MOE_SERVICE);
      const input = await readBody(req, MAX_DOCUMENT_BYTES);
      takeGenerationQuota('standards-generation', user);
      return reply(res, 200, await moe.extractDocument(input));
    }
    if (route === '/import-document') return reply(res, 201, await moe.importDocument(await readBody(req, MAX_DOCUMENT_BYTES), user.id));
    if (route === '/settings') return reply(res, 200, await moe.saveSettings(await readBody(req, 4096), user.id));
    if (route === '/evolution-cases') {
      const input = await readBody(req, 8192);
      return reply(res, 200, await moe.saveEvolutionCase(input?.questionId, input?.datasetVersion, input, user.id));
    }
    if (route === '/evolution-proposals') {
      await readBody(req, 1024);
      return reply(res, 200, await moe.refreshEvolutionProposals());
    }
    if (route === '/single-runs') {
      requireEvaluationAccess(user, 'single', MOE_SERVICE);
      const result = await moe.launchSingle(user.id, req.headers['idempotency-key'], await readBody(req, 4096));
      return reply(res, result.reused ? 200 : 202, result);
    }
    await readBody(req, 4096);
    requireEvaluationAccess(user, 'batch', MOE_SERVICE);
    const result = await moe.launch(user.id, req.headers['idempotency-key']);
    return reply(res, result.reused ? 200 : 202, result);
  }
  throw new TeamServiceError(404, 'MOE_ROUTE_NOT_FOUND', '专项接口不存在');
}

module.exports = { handleMoe, canManageMoe, PREFIX };
