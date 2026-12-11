const { TeamServiceError } = require('../errors');

const isEvaluationAdmin = user => Boolean(user?.username === 'admin' && user.permissions?.includes('team-services:read') && user.permissions?.includes('team-services:write'));

const MODES = new Set(['read_only', 'single', 'multi']);

function accountEvaluationAccess(row) {
  if (row.evaluation_mode == null) return null;
  return {
    mode: row.evaluation_mode,
    serviceKeys: row.evaluation_service_keys,
    allowManualBatch: row.evaluation_manual_batch,
  };
}

function parseEvaluationAccess(input) {
  const { mode, serviceKeys, allowManualBatch } = input || {};
  if (!input || !MODES.has(mode) || !Array.isArray(serviceKeys) ||
      serviceKeys.some(key => typeof key !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,69}$/.test(key)) ||
      new Set(serviceKeys).size !== serviceKeys.length || typeof allowManualBatch !== 'boolean') {
    throw new TeamServiceError(400, 'INVALID_EVALUATION_ACCESS', '请选择有效的测评方式、可用服务和批量权限');
  }
  if (mode === 'read_only') return { mode, serviceKeys: [], allowManualBatch: false };
  return { mode, serviceKeys, allowManualBatch };
}

function canEvaluate(user, action, serviceKey) {
  if (!user.permissions.includes('team-services:write')) return false;
  const access = user.evaluationAccess;
  if (!access) return true;
  if (!['single', 'multi'].includes(access.mode)) return false;
  if (action === 'multi' && access.mode !== 'multi') return false;
  if (action === 'batch' && access.allowManualBatch !== true) return false;
  return serviceKey === undefined ? access.serviceKeys.length > 0 : access.serviceKeys.includes(serviceKey);
}

function requireEvaluationAccess(user, action, serviceKey) {
  if (canEvaluate(user, action, serviceKey)) return;
  const operation = { single: '单轮测评', multi: '多轮测评', batch: '手动批量测评' }[action];
  throw new TeamServiceError(403, 'EVALUATION_ACCESS_DENIED', `当前账号未获授权执行${operation}，请联系管理员`);
}

module.exports = { isEvaluationAdmin, accountEvaluationAccess, parseEvaluationAccess, canEvaluate, requireEvaluationAccess };
