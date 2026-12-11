const { TeamServiceError } = require('../errors');
const { canEvaluate, requireEvaluationAccess } = require('../auth/evaluation-access');
const { PRODUCT_TEAMS } = require('./alpha-product-chat');
const { isResearchResult, canSendResearchFollowup } = require('./research-turns');
const { SERVICE_LABELS, HISTORICAL_SERVICE_LABELS } = require('./service-settings');
const { readRunArtifact } = require('./artifacts');
const { supportsInputFiles } = require('../input-files/store');
const { isLocalRunId } = require('./local-evaluation');
const { isScenarioRun } = require('../scoring/scenario');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FIRST_RETRY_LEASE_MS = 2 * 60 * 60 * 1000;
// 单个结构化结果可达数MB；允许一份完整结果写出，慢连接仍受缓冲上限保护。
const MAX_SSE_BUFFER = 8 * 1024 * 1024;
function invalid(message) { throw new TeamServiceError(400, 'INVALID_INPUT', message); }
async function serviceCapabilities(evaluations) {
  if (evaluations?.availableServiceCapabilities) return evaluations.availableServiceCapabilities();
  const enabled = await evaluations?.availableServices?.() || [];
  return Object.fromEntries(enabled.map(key => [key, {}]));
}
async function listEvaluationServices({ evaluations, localEvaluation, serviceSettings, inputFiles, includeAvailability }) {
  const configured = includeAvailability ? await serviceCapabilities(evaluations) : {};
  const configuredItems = serviceSettings
    ? (await serviceSettings.list()).items.filter(item => !item.generationOnly)
    : Object.entries(SERVICE_LABELS).map(([key, label]) => ({ key, label }));
  const items = [...configuredItems, ...Object.entries(PRODUCT_TEAMS).map(([key, team]) => ({ key, label: team.label }))];
  const localKeys = new Set(localEvaluation?.serviceKeys || []);
  const localAvailable = !!(includeAvailability && localKeys.size && await localEvaluation.available());
  for (const key of [...localKeys, ...Object.keys(configured)]) {
    if (!items.some(item => item.key === key)) items.push({ key, label: HISTORICAL_SERVICE_LABELS[key] || SERVICE_LABELS[key] || key });
  }
  return items.map(item => ({
    key: item.key, label: item.label, enabled: localKeys.has(item.key) ? localAvailable : Object.hasOwn(configured, item.key),
    scoring: (localKeys.has(item.key) ? localEvaluation.evaluations.scoringEnabled : evaluations?.scoringEnabled) ? 'independent' : 'absent',
    ...(inputFiles && supportsInputFiles(configured[item.key]) ? { supportsInputFiles: true } : {}),
  }));
}
async function serviceLabelMap(serviceSettings) {
  if (!serviceSettings) return {};
  if (typeof serviceSettings.labels === 'function') return serviceSettings.labels();
  return Object.fromEntries((await serviceSettings.list()).items.map(item => [item.key, item.label]));
}
function hasEnded(value) {
  const scoring = isScenarioRun(value) ? value.run?.conversation?.scoring : value.run?.scoring;
  const leased = scoring && !scoring.finishedAt && Date.parse(scoring.expiresAt) > Date.now();
  return ['done','error','cancelled'].includes(value.status) && !leased && !value.run?.outputClearedAt;
}
function sendArtifact(res, result) {
  res.writeHead(200, { 'Content-Type': result.contentType, 'Content-Length': result.body.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'", 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(result.filename)}` });
  res.end(result.body);
}

async function handleRuns({ req, res, url, user, evaluations, localEvaluation, serviceSettings, scoringUsage, runSharing, answerComparison, researchTurns, inputFiles, runWriteEnabled, publicOrigin, readBody, reply, readArtifact = readRunArtifact }) {
  const base = '/api/evaluation/unified';
  const runId = /^\/api\/evaluation\/unified\/(?:runs|history)\/([^/]+)(?:\/|$)/.exec(url.pathname)?.[1];
  if (UUID.test(runId || '') && isLocalRunId(runId)) {
    if (!localEvaluation) throw new TeamServiceError(404, 'NOT_FOUND', '本地专项评测记录不可用');
    evaluations = localEvaluation.evaluations;
    scoringUsage = runSharing = answerComparison = researchTurns = null;
  }
  if (url.pathname === `${base}/services` && req.method === 'GET') {
    const canRun = runWriteEnabled && canEvaluate(user, 'single');
    const items = await listEvaluationServices({ evaluations, localEvaluation, serviceSettings, inputFiles, includeAvailability: canRun });
    return reply(res, 200, { canRun, items: items.map(item => user.evaluationAccess && !canEvaluate(user, 'single', item.key)
      ? { key: item.key, label: item.label, scoring: item.scoring, enabled: false, allowed: false } : item) });
  }
  if (!evaluations) throw new TeamServiceError(503, 'EVALUATION_UNAVAILABLE', '独立运行尚未配置');
  const shared = /^\/api\/evaluation\/unified\/shared-runs\/([^/]+)(?:\/(?:turns\/([^/]+)\/)?artifacts\/(\d{1,3}))?$/.exec(url.pathname);
  if (shared) {
    if (req.method !== 'GET') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    if (!user.permissions.includes('team-services:read')) throw new TeamServiceError(403, 'FORBIDDEN', '没有测评查看权限');
    let turnId = '';
    try { turnId = shared[2] ? decodeURIComponent(shared[2]) : ''; } catch { turnId = ''; }
    if (!UUID.test(shared[1]) || (shared[2] && !/^[\x21-\x7e]{1,128}$/.test(turnId))) throw new TeamServiceError(404, 'RUN_SHARE_INVALID', '分享链接无效或已过期');
    if (!runSharing) throw new TeamServiceError(503, 'RUN_SHARE_STORAGE_UNAVAILABLE', '分享存储尚未开通');
    if (shared[3] !== undefined) {
      const index = Number(shared[3]);
      const snapshot = await runSharing.artifactSnapshot(shared[1], turnId, index);
      return sendArtifact(res, await readArtifact(snapshot, index));
    }
    return reply(res, 200, await runSharing.read(shared[1]));
  }
  if (url.pathname === `${base}/history`) {
    if (req.method !== 'GET') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    const result = await evaluations.listHistory(String(user.id));
    const localHistory = localEvaluation ? await localEvaluation.evaluations.listHistory(String(user.id)).catch(() => null) : null;
    const items = localHistory?.items.length ? [...result.items, ...localHistory.items].sort((a, b) =>
      Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.runId.localeCompare(a.runId)).slice(0, 50) : result.items;
    const serviceLabels = await serviceLabelMap(serviceSettings);
    return reply(res, 200, {
      ...result,
      items: items.map(item => ({ ...item, serviceLabel: serviceLabels[item.serviceKey] || PRODUCT_TEAMS[item.serviceKey]?.label || SERVICE_LABELS[item.serviceKey] || HISTORICAL_SERVICE_LABELS[item.serviceKey] || item.serviceKey })),
      canManage: result.storageReady && runWriteEnabled && user.permissions.includes('team-services:write'),
    });
  }
  const history = /^\/api\/evaluation\/unified\/history\/([^/]+)$/.exec(url.pathname);
  if (history) {
    if (req.method !== 'POST') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    if (!UUID.test(history[1])) invalid('运行 ID 无效');
    if (!user.permissions.includes('team-services:read') || !user.permissions.includes('team-services:write')) throw new TeamServiceError(403, 'FORBIDDEN', '没有对话管理权限');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    if (!runWriteEnabled) throw new TeamServiceError(503, 'EVALUATION_WRITE_DISABLED', '运行写入尚未启用');
    const input = await readBody(req, 2048);
    if (!input || typeof input !== 'object' || Array.isArray(input) || !['rename', 'remove'].includes(input.action) || Object.keys(input).some(key => !['action','title'].includes(key))) invalid('操作参数无效');
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if ((input.action === 'rename' && (!title || [...title].length > 100)) || (input.action === 'remove' && 'title' in input)) invalid('对话名称需要 1–100 个字符');
    return reply(res, 200, await evaluations.updateHistory(String(user.id), history[1], input.action, title));
  }
  if (url.pathname === `${base}/mission-daily` && req.method === 'GET') {
    if (!evaluations.missionDailyStatus) throw new TeamServiceError(503, 'MISSION_DAILY_UNAVAILABLE', '每日测评状态尚未配置');
    return reply(res, 200, await evaluations.missionDailyStatus());
  }
  if (url.pathname === `${base}/question-scores` && req.method === 'GET') {
    let items; try { items = JSON.parse(url.searchParams.get('items') || '[]'); } catch { invalid('题目版本参数无效'); }
    return reply(res, 200, await evaluations.questionScores(items, String(user.id)));
  }
  const artifact = /^\/api\/evaluation\/unified\/runs\/([^/]+)\/(?:turns\/([1-9]\d{0,8})\/)?artifacts\/(\d{1,3})$/.exec(url.pathname);
  if (artifact) {
    if (req.method !== 'GET') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    if (!UUID.test(artifact[1])) invalid('运行 ID 无效');
    const access = await evaluations.assertRunAccess(artifact[1], String(user.id));
    let snapshot = await evaluations.get(artifact[1]);
    if (artifact[2]) {
      if (!user.permissions.includes('team-services:read') || !researchTurns || !access.owned || !isResearchResult(snapshot))
        throw new TeamServiceError(404, 'NOT_FOUND', '本轮文件不可用');
      snapshot = await researchTurns.artifactSnapshot(snapshot, Number(artifact[2]));
    }
    return sendArtifact(res, await readArtifact(snapshot, Number(artifact[3])));
  }
  if (url.pathname === `${base}/comparisons`) {
    if (req.method !== 'POST') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    if (!user.permissions.includes('team-services:write')) throw new TeamServiceError(403, 'FORBIDDEN', '没有测评执行权限');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    if (!runWriteEnabled) throw new TeamServiceError(503, 'EVALUATION_WRITE_DISABLED', '运行写入尚未启用');
    const input = await readBody(req, 16 * 1024);
    const result = await evaluations.createComparison(input, { scope: `evaluation-user:${user.id}`, key: req.headers['idempotency-key'] });
    return reply(res, 201, result);
  }
  const comparison = /^\/api\/evaluation\/unified\/comparisons\/([^/]+)$/.exec(url.pathname);
  if (comparison) {
    if (req.method !== 'GET') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    return reply(res, 200, await evaluations.getComparison(comparison[1], String(user.id)));
  }
  if (url.pathname === `${base}/runs`) {
    if (req.method === 'POST') {
      if (!user.permissions.includes('team-services:write')) throw new TeamServiceError(403, 'FORBIDDEN', '没有测评执行权限');
      if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
      if (!runWriteEnabled) throw new TeamServiceError(503, 'EVALUATION_WRITE_DISABLED', '运行写入尚未启用');
      const input = await readBody(req, 1024 * 1024);
      // 题库场景题会占用多轮权限；普通人工题仍沿用单轮权限。
      requireEvaluationAccess(user, input?.sourceType === 'scenario' ? 'multi' : 'single', input?.serviceKey ?? '');
      const result = localEvaluation?.serviceKeys.includes(input?.serviceKey)
        ? await localEvaluation.createRun(input, String(user.id), req.headers['idempotency-key'])
        : await evaluations.createRun(input, { scope: `evaluation-user:${user.id}`, key: req.headers['idempotency-key'] });
      return reply(res, 201, { runId: result.runId, serviceKey: result.serviceKey, reused: result.reused === true });
    }
    if (req.method !== 'GET') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    const origin = url.searchParams.get('origin');
    const q = (url.searchParams.get('q') || '').trim();
    const domain = (url.searchParams.get('domain') || '').trim();
    const service = (url.searchParams.get('service') || '').trim();
    const questionId = (url.searchParams.get('questionId') || '').trim();
    const datasetVersion = (url.searchParams.get('datasetVersion') || '').trim();
    const from = url.searchParams.get('from') || '';
    const to = url.searchParams.get('to') || '';
    const page = Number(url.searchParams.get('page') || 1); const pageSize = Number(url.searchParams.get('pageSize') || 20);
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    const validDate = value => { if (!datePattern.test(value)) return false; const date = new Date(`${value}T00:00:00Z`); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value; };
    if ((origin && !['manual', 'automation', 'legacy'].includes(origin)) || q.length > 100 || questionId.length > 200 || datasetVersion.length > 100 || (domain && domain !== 'unclassified' && !/^[a-z0-9-]{1,64}$/.test(domain)) || (service && !/^[A-Za-z0-9_-]{1,100}$/.test(service)) || (from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to) || !Number.isInteger(page) || page < 1 || page > 100000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) invalid('运行列表参数无效');
    const value = await evaluations.list({ origin, page, pageSize, q, domain, service, questionId, datasetVersion, from, to, userId: String(user.id) });
    const serviceLabels = await serviceLabelMap(serviceSettings);
    const canRescoreBase = !!(user.permissions.includes('team-services:write') && runWriteEnabled && evaluations.scoringEnabled);
    const canHide = !!(user.permissions.includes('team-services:write') && runWriteEnabled && await evaluations.hideAvailable?.());
    return reply(res, 200, { ...value, canHide, items: value.items.map(item => ({ ...item,
      serviceLabel: serviceLabels[item.serviceKey] || PRODUCT_TEAMS[item.serviceKey]?.label || SERVICE_LABELS[item.serviceKey] || HISTORICAL_SERVICE_LABELS[item.serviceKey] || item.serviceKey,
      canRescore: !isScenarioRun(item) && canRescoreBase && canEvaluate(user, 'single', item.serviceKey) && !item.outputClearedAt &&
        !item.scoringInProgress && ['done', 'error', 'cancelled'].includes(item.status),
    })) });
  }
  if (url.pathname === `${base}/runs/hide`) {
    if (req.method !== 'POST') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    if (!user.permissions.includes('team-services:read') || !user.permissions.includes('team-services:write')) throw new TeamServiceError(403, 'FORBIDDEN', '没有运行管理权限');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    if (!runWriteEnabled) throw new TeamServiceError(503, 'EVALUATION_WRITE_DISABLED', '运行写入尚未启用');
    const input = await readBody(req, 16 * 1024);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'runIds') || !Array.isArray(input.runIds)
      || input.runIds.length < 1 || input.runIds.length > 100 || input.runIds.some(id => typeof id !== 'string' || !UUID.test(id))) invalid('请提供 1–100 个有效运行 ID');
    const runIds = [...new Set(input.runIds)];
    return reply(res, 200, await evaluations.hideRuns(String(user.id), runIds));
  }
  // 追问轮次的停止、重试和删除；所有写入在数据库中按原运行串行处理。
  const turnCommand = /^\/api\/evaluation\/unified\/runs\/([^/]+)\/turns\/([^/]+)(?:\/(stop|retry|reply))?$/.exec(url.pathname);
  if (turnCommand) {
    if (!UUID.test(turnCommand[1])) invalid('运行 ID 无效');
    if (!user.permissions.includes('team-services:read') || !user.permissions.includes('team-services:write')) throw new TeamServiceError(403, 'FORBIDDEN', '没有追问写入权限');
    const turnAccess = await evaluations.assertRunAccess(turnCommand[1], String(user.id), true);
    if (!researchTurns || !turnAccess.owned) throw new TeamServiceError(404, 'NOT_FOUND', '追问记录不可用');
    if (!runWriteEnabled) throw new TeamServiceError(403, 'FORBIDDEN', '没有追问写入权限');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    const turnId = turnCommand[2];
    if (!/^[\x21-\x7e]{1,128}$/.test(turnId)) invalid('追问标识无效');
    const run = await evaluations.get(turnCommand[1], { scope: `evaluation-user:${user.id}` });
    if (!isResearchResult(run)) throw new TeamServiceError(409, 'FOLLOWUP_NOT_READY', '当前运行不支持追问');
    if (turnCommand[3]) {
      if (req.method !== 'POST') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
      if (turnCommand[3] === 'reply') {
        requireEvaluationAccess(user, 'multi', run.serviceKey);
        await researchTurns.reply(run, turnId, await readBody(req, 16 * 1024));
        return reply(res, 200, { ok: true });
      }
      const input = await readBody(req, 1024);
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) invalid('对话操作请发送空对象');
      if (turnCommand[3] === 'stop') return reply(res, 200, { turns: turnId === 'active'
        ? (await researchTurns.stopActive(run, user.id)).turns
        : await researchTurns.stop(run, turnId) });
      requireEvaluationAccess(user, 'multi', run.serviceKey);
      if (!canSendResearchFollowup(run)) throw new TeamServiceError(409, 'FOLLOWUP_NOT_READY', '当前服务未开放上下文追问');
      return reply(res, 202, { turns: await researchTurns.retry(run, turnId, user.id, req.headers['idempotency-key']) });
    }
    if (req.method !== 'DELETE') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    return reply(res, 200, { turns: await researchTurns.remove(run, turnId) });
  }
  const match = /^\/api\/evaluation\/unified\/runs\/([^/]+)(\/events|\/turns|\/reply|\/score|\/conversation-score|\/rerun|\/retry-first|\/end|\/review|\/review-ai|\/share|\/answer-comparison)?$/.exec(url.pathname);
  if (!match) throw new TeamServiceError(404, 'NOT_FOUND', 'Not found');
  if (!UUID.test(match[1])) invalid('运行 ID 无效');
  const scope = user.permissions.includes('team-services:write') ? `evaluation-user:${user.id}` : null;
  if (!user.permissions.includes('team-services:read')) throw new TeamServiceError(403, 'FORBIDDEN', '没有运行查看权限');
  // 共享自动化运行可由有写权限的团队成员重评；其他写操作仍要求记录归属。
  const rescoreRequest = req.method === 'POST' && match[2] === '/score';
  const access = await evaluations.assertRunAccess(match[1], String(user.id), req.method === 'POST' && !rescoreRequest && match[2] !== '/share' && match[2] !== '/answer-comparison');
  async function requireSingleRunAccess() {
    if (!user.evaluationAccess) return;
    const run = await evaluations.get(match[1], { scope });
    requireEvaluationAccess(user, isScenarioRun(run) ? 'multi' : 'single', run.serviceKey);
  }
  if (match[2] === '/retry-first') {
    if (req.method !== 'POST') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    if (!scope || !runWriteEnabled || !access.owned) throw new TeamServiceError(403, 'FORBIDDEN', '没有重试写入权限');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    await requireSingleRunAccess();
    const input = await readBody(req, 1024);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) invalid('重试操作请发送空对象');
    return reply(res, 202, await evaluations.retryFirst(match[1], { scope, key: req.headers['idempotency-key'] }));
  }
  if (match[2] === '/turns') {
    if (!researchTurns || !access.owned) throw new TeamServiceError(404, 'NOT_FOUND', '追问记录不可用');
    const run = await evaluations.get(match[1], { scope });
    if (!isResearchResult(run)) throw new TeamServiceError(409, 'FOLLOWUP_NOT_READY', '当前运行不支持追问');
    if (req.method === 'GET') return reply(res, 200, { turns: await researchTurns.get(match[1]) });
    if (req.method !== 'POST') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    if (!scope || !runWriteEnabled) throw new TeamServiceError(403, 'FORBIDDEN', '没有追问写入权限');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    requireEvaluationAccess(user, 'multi', run.serviceKey);
    if (!canSendResearchFollowup(run)) throw new TeamServiceError(409, 'FOLLOWUP_NOT_READY', '当前服务未开放上下文追问');
    const input = await readBody(req, 16 * 1024);
    return reply(res, 202, { turns: await researchTurns.start(run, input, req.headers['idempotency-key'], user.id) });
  }
  if (match[2] === '/answer-comparison') {
    if (!answerComparison) throw new TeamServiceError(503, 'COMPARISON_DISABLED', '本环境尚未启用同题对比');
    const run = await evaluations.get(match[1]);
    if (run.run?.outputClearedAt) throw new TeamServiceError(409, 'OUTPUT_CLEARED', '原回答已清除');
    const available = run.status === 'done' && hasEnded(run);
    const serviceLabels = await serviceLabelMap(serviceSettings);
    const context = { product: serviceLabels[run.serviceKey] || PRODUCT_TEAMS[run.serviceKey]?.label || SERVICE_LABELS[run.serviceKey] || HISTORICAL_SERVICE_LABELS[run.serviceKey] || run.serviceKey, question: run.question,
      canStart: Boolean(scope && runWriteEnabled && available && canEvaluate(user, 'single', run.serviceKey)) };
    if (req.method === 'GET') return reply(res, 200, { ...context, ...answerComparison.get(match[1]) });
    if (req.method !== 'POST') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    if (!scope || !runWriteEnabled) throw new TeamServiceError(403, 'FORBIDDEN', '当前无法发起测评');
    requireEvaluationAccess(user, 'single', run.serviceKey);
    if (!available) throw new TeamServiceError(409, 'COMPARISON_NOT_READY', '请等待原测评结束');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    const body = await readBody(req, 1024);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) invalid('同题对比请发送空对象');
    return reply(res, 202, { ...context, ...answerComparison.start(run) });
  }
  if (match[2] === '/share') {
    if (!scope) throw new TeamServiceError(403, 'FORBIDDEN', '没有管理运行分享的权限');
    if (!runSharing) throw new TeamServiceError(503, 'RUN_SHARE_STORAGE_UNAVAILABLE', '分享存储尚未开通');
    if (req.method === 'GET') return reply(res, 200, { share: await runSharing.get(match[1]) });
    if (req.method !== 'POST') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    if (!runWriteEnabled) throw new TeamServiceError(503, 'EVALUATION_WRITE_DISABLED', '运行写入尚未启用');
    const input = await readBody(req, 1024);
    const fields = Object.keys(input).length;
    if (input.action === 'create' && fields === 1) return reply(res, 200, { share: await runSharing.create(match[1], String(user.id)) });
    if (input.action !== 'revoke' || fields !== 2 || typeof input.shareId !== 'string' || !UUID.test(input.shareId)) invalid('请选择生成或撤销分享链接');
    await runSharing.revoke(match[1], String(user.id), input.shareId);
    return reply(res, 200, { share: await runSharing.get(match[1]) });
  }
  if (['/reply', '/score', '/conversation-score', '/rerun', '/end', '/review', '/review-ai'].includes(match[2]) && req.method === 'POST') {
    if (!scope) throw new TeamServiceError(403, 'FORBIDDEN', '没有测评执行权限');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    if (!runWriteEnabled) throw new TeamServiceError(503, 'EVALUATION_WRITE_DISABLED', '运行写入尚未启用');
    if (match[2] !== '/end' && match[2] !== '/conversation-score') await requireSingleRunAccess();
    if (match[2] === '/review-ai') {
      const input = await readBody(req, 2 * 1024 * 1024);
      if (!input || typeof input !== 'object' || Array.isArray(input) || !input.context || typeof input.context !== 'object' || Array.isArray(input.context)
        || (input.scopeLabel != null && (typeof input.scopeLabel !== 'string' || input.scopeLabel.length > 40))) invalid('请提供有效的复核上下文');
      return reply(res, 200, await evaluations.aiReview(match[1], { scope, context: input.context, scopeLabel: input.scopeLabel }));
    }
    if (match[2] === '/review') {
      const input = await readBody(req, 4096);
      if (!input || typeof input !== 'object' || Array.isArray(input) || !['accepted', 'passed', 'below', 'retest', 'standard_issue'].includes(input.decision)
        || (input.note != null && (typeof input.note !== 'string' || input.note.length > 2000))) invalid('请选择有效的复核结论');
      return reply(res, 200, await evaluations.reviewRun(match[1], { scope, decision: input.decision, note: input.note, reviewer: user.username || String(user.id) }));
    }
    if (match[2] === '/rerun') {
      const input = await readBody(req, 1024);
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) invalid('重新测评使用原题与原服务，请发送空对象');
      return reply(res, 201, await evaluations.rerun(match[1], { scope, key: req.headers['idempotency-key'] }));
    }
    if (match[2] === '/conversation-score') {
      if (!researchTurns || !access.owned) throw new TeamServiceError(404, 'NOT_FOUND', '追问记录不可用');
      const input = await readBody(req, 1024);
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) invalid('对话评分请发送空对象');
      const run = await evaluations.get(match[1], { scope });
      requireEvaluationAccess(user, 'multi', run.serviceKey);
      if (!isResearchResult(run)) throw new TeamServiceError(409, 'FOLLOWUP_NOT_READY', '当前运行不支持多轮评分');
      const turns = await researchTurns.get(match[1], { forScoring: true });
      return reply(res, 202, await evaluations.scoreConversation(match[1], { scope, key: req.headers['idempotency-key'], turns }));
    }
    if (match[2] === '/score') {
      const input = await readBody(req, 1024);
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'judge')
        || ('judge' in input && !['deepSeekScore', 'qwenScore'].includes(input.judge))) invalid('重评对象无效');
      return reply(res, 202, await evaluations.rescore(match[1], { scope, judge: input.judge, key: req.headers['idempotency-key'] }));
    }
    if (match[2] === '/end') {
      const input = await readBody(req, 1024);
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) invalid('结束运行请发送空对象');
      return reply(res, 200, await evaluations.end(match[1], { scope }));
    }
    return reply(res, 200, await evaluations.reply(match[1], await readBody(req, 16 * 1024), { scope }));
  }
  if (req.method !== 'GET' || ['/reply','/score','/rerun','/end'].includes(match[2])) throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
  if (!match[2]) {
    const value = await evaluations.get(match[1], { scope });
    const serviceLabels = await serviceLabelMap(serviceSettings);
    const serviceLabel = serviceLabels[value.serviceKey] || PRODUCT_TEAMS[value.serviceKey]?.label || SERVICE_LABELS[value.serviceKey] || HISTORICAL_SERVICE_LABELS[value.serviceKey] || value.serviceKey;
    const scenario = isScenarioRun(value);
    const scoring = scenario ? value.run?.conversation?.scoring : value.run?.scoring;
    const ended = hasEnded(value);
    const rerunnable = ended && ['done','error'].includes(value.status) && ['done','error'].includes(value.run?.status);
    const manualOwner = scope && access.owned && runWriteEnabled && value.origin === 'manual' && !value.batchId && !value.run?.moe;
    const turnsAvailable = Boolean(researchTurns && access.owned && isResearchResult(value) && await researchTurns.available());
    const canUseService = canEvaluate(user, scenario ? 'multi' : 'single', value.serviceKey);
    const multiAllowed = canEvaluate(user, 'multi', value.serviceKey);
    const canFollowUp = Boolean(turnsAvailable && multiAllowed && runWriteEnabled && canSendResearchFollowup(value));
    const productActiveTask = researchTurns && PRODUCT_TEAMS[value.serviceKey] && canFollowUp
      ? await researchTurns.activeTask(value, user.id) : null;
    const configured = (manualOwner && canUseService && rerunnable) || canFollowUp ? (await serviceCapabilities(evaluations))[value.serviceKey] : null;
    const firstRetryState = value.firstRetry || value.run?.firstRetry || null;
    const startedAt = firstRetryState?.status === 'running' ? Date.parse(firstRetryState.startedAt || '') : NaN;
    const retryLeaseActive = firstRetryState?.status === 'running' &&
      (!Number.isFinite(startedAt) || Date.now() - startedAt < FIRST_RETRY_LEASE_MS);
    // 进程崩溃留下的 running 标记只做过期展示，不在 GET 中写库；下一次
    // retry-first 会在事务里接管它，避免按钮因旧 marker 永久禁用。
    const firstRetry = firstRetryState?.status === 'running' && !retryLeaseActive
      ? { ...firstRetryState, status: 'failed', expired: true, error: firstRetryState.error || '上次重试进程已中断，可重新生成。' }
      : firstRetryState;
    const canRetryFirst = Boolean(manualOwner && canUseService && String(value.serviceKey || '').startsWith('alpha-web-') && rerunnable &&
      value.run?.details?.productSession?.conversationId && value.run?.details?.productSession?.taskId && !retryLeaseActive);
    const canRescore = !!(scope && canUseService && (access.owned || value.origin === 'automation') && runWriteEnabled &&
      evaluations.scoringEnabled && ended && evaluations.scoringAllowed?.(value) !== false);
    const usage = !['queued','running'].includes(value.status) ? await scoringUsage?.byRun(match[1]) : null;
    return reply(res, 200, { ...value, serviceLabel, scoringUsage: usage ?? null, rerunPreservesOutput: true,
      researchTurnsAvailable: turnsAvailable,
      canStopGeneration: Boolean(manualOwner && PRODUCT_TEAMS[value.serviceKey] && (value.canEnd || canFollowUp)),
      canFollowUp,
      ...(user.evaluationAccess ? { followupAuthorized: multiAllowed, canReply: canUseService && value.canReply } : {}),
      productActive: Boolean(productActiveTask),
      productActiveTask: productActiveTask || null,
      canAttachFiles: Boolean(inputFiles && canFollowUp && supportsInputFiles(configured) &&
        configured && configured.serviceAddress === value.run?.serviceAddress),
      firstRetry,
      canRetryFirst,
      comparisonAvailable: Boolean(answerComparison && ended && value.status === 'done'),
      canCompareAnswers: Boolean(answerComparison && scope && canUseService && runWriteEnabled && ended && value.status === 'done'),
      canShare: !!(scope && runSharing && (access.owned || value.origin === 'automation') && runWriteEnabled && ended && scoring?.expired !== true),
      canRescore: canRescore && !scenario,
      canScoreConversation: Boolean(canRescore && turnsAvailable && multiAllowed),
      canRerun: Boolean(manualOwner && canUseService && rerunnable && configured) });
  }
  // 先读取一次，保证不存在/不可读时返回 JSON 错误而不是半条 SSE。
  await evaluations.get(match[1]);
  let unsubscribe = () => {}; let heartbeat; let closed = false; let ready = false; const pending = [];
  const close = () => { if (closed) return; closed = true; clearInterval(heartbeat); unsubscribe(); if (!res.destroyed) res.end(); };
  const send = (event, data) => {
    if (closed) return;
    if (!ready) { pending.push([event, data]); return; }
    if (res.writableLength > MAX_SSE_BUFFER) { close(); return; }
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    if (event === 'done' || event === 'error') close();
  };
  res.on('close', close);
  const observation = await evaluations.observe(match[1], send, { scope });
  unsubscribe = observation.unsubscribe;
  if (closed) { unsubscribe(); return; }
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
  res.flushHeaders(); ready = true;
  send('snapshot', { ...observation.snapshot, live: observation.live });
  for (const [event, data] of pending) send(event, data);
  if (!observation.live) { close(); return; }
  if (!closed) heartbeat = setInterval(() => { if (res.writableLength > MAX_SSE_BUFFER) close(); else res.write(': heartbeat\n\n'); }, 15000);
}
module.exports = { handleRuns, listEvaluationServices };
