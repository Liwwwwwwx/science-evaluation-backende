const { randomUUID } = require('node:crypto');
const { userInfo } = require('node:os');
const { Pool } = require('pg');
const { OPENFOAM_KEY } = require('./openfoam-evaluator');
const { LEAN_PROOF_KEY } = require('./lean-proof-evaluator');
const { SELF_ITERATION_KEY } = require('./self-iteration-evaluator');
const { createUnifiedEvaluationRepository } = require('./unified-evaluation.repository');
const { createUnifiedEvaluationService } = require('./unified-evaluation.service');

// 保留现有本机库名与 OpenFoam 历史，新增专项复用同一隔离存储。
const LOCAL_DB = 'science_evaluation_openfoam';
const LOCAL_DB_CONNECTION = { host: '127.0.0.1', port: 5432, user: userInfo().username, connectionTimeoutMillis: 1500 };
// 运行编号带固定前缀，本地请求无需访问共享库来判断归属。
const RUN_PREFIX = '0f0a0000-10ca-';
const isLocalRunId = id => typeof id === 'string' && id.toLowerCase().startsWith(RUN_PREFIX);
const isLocalServiceKey = key => [OPENFOAM_KEY, LEAN_PROOF_KEY, SELF_ITERATION_KEY].includes(key);
function localScoringAllowed(job) {
  if (job.serviceKey !== SELF_ITERATION_KEY) return true;
  const terminal = job.run?.details?.result;
  return job.status !== 'cancelled' && job.run?.status === 'done' && terminal?.type === 'turn_complete' &&
    terminal.status === 'SUCCEEDED' && terminal.finalContentAvailable === true;
}

function createLocalEvaluation({ evaluators, resolveQuestion, scoring }) {
  const serviceKeys = Object.keys(evaluators);
  const pool = new Pool({ ...LOCAL_DB_CONNECTION, database: LOCAL_DB });
  pool.on('error', () => console.error('本地专项评测数据库连接断开'));
  const repository = createUnifiedEvaluationRepository({ pgPool: pool, localEvaluation: true });
  const evaluations = createUnifiedEvaluationService({
    evaluators, getServiceKeys: () => serviceKeys, repository, resolveQuestion, scoring, scoringAllowed: localScoringAllowed,
    maxActive: serviceKeys.length,
    createRunId: () => RUN_PREFIX + randomUUID().slice(RUN_PREFIX.length),
  });
  return {
    evaluations,
    serviceKeys,
    available: () => evaluations.hideAvailable(),
    async createRun(input, userId, key) {
      // 本机只存运行归属 ID，登录和权限仍由原平台校验。
      await repository.ensureLocalOwner(userId);
      return evaluations.createRun(input, { scope: `evaluation-user:${userId}`, key });
    },
  };
}

module.exports = { createLocalEvaluation, isLocalRunId, isLocalServiceKey, localScoringAllowed, LOCAL_DB, LOCAL_DB_CONNECTION };
