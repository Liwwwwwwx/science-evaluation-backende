const { randomUUID } = require('node:crypto');
const { userInfo } = require('node:os');
const { Pool } = require('pg');
const { createUnifiedEvaluationRepository } = require('./unified-evaluation.repository');
const { createUnifiedEvaluationService } = require('./unified-evaluation.service');

// 保留现有本机库名与 OpenFoam 历史，新增专项复用同一隔离存储。
const LOCAL_DB = 'science_evaluation_openfoam';
const LOCAL_DB_CONNECTION = { host: '127.0.0.1', port: 5432, user: userInfo().username, connectionTimeoutMillis: 1500 };
// 运行编号带固定前缀，本地请求无需访问共享库来判断归属。
const RUN_PREFIX = '0f0a0000-10ca-';
const isLocalRunId = id => typeof id === 'string' && id.toLowerCase().startsWith(RUN_PREFIX);
function createLocalEvaluation({ evaluators, resolveQuestion, scoring, legacyOnly = false }) {
  const serviceKeys = Object.keys(evaluators);
  const pool = new Pool({ ...LOCAL_DB_CONNECTION, database: LOCAL_DB });
  pool.on('error', () => console.error('本地专项评测数据库连接断开'));
  const repository = createUnifiedEvaluationRepository({ pgPool: pool, localEvaluation: true });
  const evaluations = createUnifiedEvaluationService({
    evaluators, getServiceKeys: () => serviceKeys, repository, resolveQuestion, scoring,
    maxActive: serviceKeys.length,
    createRunId: () => RUN_PREFIX + randomUUID().slice(RUN_PREFIX.length),
  });
  return {
    evaluations,
    serviceKeys: legacyOnly ? [] : serviceKeys,
    available: () => evaluations.hideAvailable(),
    async createRun(input, userId, key) {
      // 本机只存运行归属 ID，登录和权限仍由原平台校验。
      await repository.ensureLocalOwner(userId);
      return evaluations.createRun(input, { scope: `evaluation-user:${userId}`, key });
    },
  };
}

module.exports = { createLocalEvaluation, isLocalRunId, LOCAL_DB, LOCAL_DB_CONNECTION };
