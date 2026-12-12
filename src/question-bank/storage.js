function questionBankError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

// 固定案例覆盖层是迁移 040 提供的存储。运行端不能在缺表时静默回退到代码清单，
// 写端也要把“迁移尚未部署/数据库暂不可用”明确返回给调用方，而不是伪装成普通 500。
function normalizeFixedCaseStorageError(error) {
  if (error && Number.isInteger(error.status)) return error;
  const code = error && String(error.code || '');
  if (code === '42703' && String(error.message || '').includes('scenario_plan')) {
    return questionBankError(503, 'SCENARIO_PLAN_MIGRATION_REQUIRED', '多轮场景题存储尚未启用，请先完成题库迁移');
  }
  if (code === '42703') return questionBankError(503, 'QUESTION_DOMAIN_MIGRATION_REQUIRED', '题库领域存储尚未启用，请先完成数据库迁移');
  if (code === '42P01' || code === '3F000' || code === '57P01'
    || code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT') {
    return questionBankError(503, 'FIXED_CASE_STORAGE_UNAVAILABLE', '固定案例版本存储不可用，请先完成题库迁移或检查数据库连接');
  }
  return error;
}

function createQuestionStorage(pool) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') throw new Error('题库需要显式提供数据库连接池');
  let checked;
  async function ensureDatabase() {
    if (!checked) checked = pool.query('SELECT current_database() AS name').then((r) => {
      if (!['science_admin', 'science_evaluation'].includes(r.rows[0]?.name)) throw new Error('题库只能使用 science_admin 或 science_evaluation 数据库');
    }).catch((e) => { checked = null; throw e; });
    return checked;
  }

  async function query(...args) {
    await ensureDatabase();
    return pool.query(...args);
  }

  async function transaction(write) {
    await ensureDatabase();
    const client = await pool.connect();
    let rollbackError;
    try {
      await client.query('BEGIN');
      const result = await write(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (failure) {
        // 保留原始写入错误。回滚异常的连接不能交给下一个请求。
        rollbackError = failure;
      }
      throw normalizeFixedCaseStorageError(error);
    } finally {
      client.release(rollbackError);
    }
  }

  return { query, transaction };
}

module.exports = { createQuestionStorage, questionBankError, normalizeFixedCaseStorageError };
