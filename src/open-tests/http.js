const { TeamServiceError } = require('../errors');
const { isEvaluationAdmin, canEvaluate, requireEvaluationAccess } = require('../auth/evaluation-access');
const { SERVICE_KEY } = require('./service');

const BASE = '/api/evaluation/unified/open-tests';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

async function handleOpenTests({ req, res, url, user, openTests, runWriteEnabled, publicOrigin, readBody, reply }) {
  if (!user.permissions.includes('team-services:read')) throw new TeamServiceError(403, 'FORBIDDEN', '没有开放式测试查看权限');
  if (!openTests) throw new TeamServiceError(503, 'OPEN_TESTS_UNAVAILABLE', '开放式测试服务尚未配置');
  const path = url.pathname.slice(BASE.length).replace(/^\/+/, '');
  const write = req.method === 'POST';
  const read = req.method === 'GET';
  if (!write && !read) throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
  if (write) {
    if (!user.permissions.includes('team-services:write')) throw new TeamServiceError(403, 'FORBIDDEN', '没有测评执行权限');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    if (!runWriteEnabled) throw new TeamServiceError(503, 'EVALUATION_WRITE_DISABLED', '运行写入尚未启用');
  }

  if (!path && read) return reply(res, 200, await openTests.list());

  const batchItem = /^batches\/([^/]+)\/retry$/.exec(path);
  if (batchItem && write) {
    requireEvaluationAccess(user, 'batch', SERVICE_KEY);
    if (!UUID.test(batchItem[1])) throw new TeamServiceError(400, 'OPEN_TEST_INVALID', '批次 ID 无效');
    const input = await readBody(req, 16 * 1024);
    if (!input || typeof input.questionId !== 'string' || !UUID.test(input.questionId)) throw new TeamServiceError(400, 'OPEN_TEST_INVALID', '题目 ID 无效');
    return reply(res, 202, await openTests.retry({ batchId: batchItem[1], questionId: input.questionId, userId: String(user.id) }));
  }
  const batch = /^batches\/([^/]+)$/.exec(path);
  if (batch && read) return reply(res, 200, await openTests.getBatch(batch[1]));

  const question = /^([^/]+)\/questions\/([^/]+)$/.exec(path);
  if (question && write) {
    if (!isEvaluationAdmin(user)) throw new TeamServiceError(403, 'FORBIDDEN', '仅 admin 可编辑开放式题目');
    const input = await readBody(req, 64 * 1024);
    return reply(res, 200, await openTests.updateQuestion({
      setId: question[1], questionId: question[2],
      prompt: input?.prompt, acceptance: input?.acceptance, evidence: input?.evidence, scenario: input?.scenario, enabled: input?.enabled,
    }));
  }

  const createRun = /^([^/]+)\/runs$/.exec(path);
  if (createRun && write) {
    requireEvaluationAccess(user, 'single', SERVICE_KEY);
    const input = await readBody(req, 16 * 1024);
    if (!input || typeof input.questionId !== 'string' || !UUID.test(input.questionId)) throw new TeamServiceError(400, 'OPEN_TEST_INVALID', '题目 ID 无效');
    return reply(res, 201, await openTests.createSingleRun({ setId: createRun[1], questionId: input.questionId, userId: String(user.id), key: req.headers['idempotency-key'] }));
  }

  const createBatch = /^([^/]+)\/batches$/.exec(path);
  if (createBatch && write) {
    requireEvaluationAccess(user, 'batch', SERVICE_KEY);
    const input = await readBody(req, 16 * 1024);
    return reply(res, 202, await openTests.createBatch({
      setId: createBatch[1],
      serviceKey: typeof input?.serviceKey === 'string' ? input.serviceKey : SERVICE_KEY,
      concurrency: input?.concurrency === undefined ? 2 : input.concurrency,
      questionIds: input?.questionIds === undefined ? null : input.questionIds,
      mode: input?.mode === 'single' ? 'single' : 'batch',
      userId: String(user.id),
      key: req.headers['idempotency-key'],
    }));
  }

  const set = /^([^/]+)$/.exec(path);
  if (set && read) return reply(res, 200, {
    ...await openTests.getSet(set[1]),
    canRunSingle: runWriteEnabled && canEvaluate(user, 'single', SERVICE_KEY),
    canRunBatch: runWriteEnabled && canEvaluate(user, 'batch', SERVICE_KEY),
    canEdit: runWriteEnabled && isEvaluationAdmin(user),
  });

  throw new TeamServiceError(404, 'NOT_FOUND', 'Not found');
}

module.exports = { handleOpenTests, OPEN_TESTS_BASE: BASE };
