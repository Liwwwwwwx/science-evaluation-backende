const test = require('node:test');
const assert = require('node:assert/strict');
const { createEvalQuestionBankRepository } = require('../src/question-bank/repository');

function domainChange({ fail, rollbackError, database = 'science_evaluation' } = {}) {
  const calls = [];
  const released = [];
  const failure = new Error('write failed');
  const row = { id: 'q', dataset_version: 'v1', layer: 'base', source_type: 'fixed', service_key: 'literature', status: 'active' };
  const repository = createEvalQuestionBankRepository({ pool: {
    async query(sql) {
      assert.match(sql, /current_database/);
      return { rows: [{ name: database }] };
    },
    async connect() {
      calls.push('CONNECT');
      return {
        async query(sql) {
          const command = sql.trim().split(/\s+/)[0];
          calls.push(command);
          if (command === fail) throw failure;
          if (command === 'ROLLBACK' && rollbackError) throw rollbackError;
          return { rows: [row] };
        },
        release(error) { released.push(error); }
      };
    }
  } });
  return { change: () => repository.setQuestionDomain('q', 'v1', 'materials-rd'), calls, released, failure };
}

test('题库写入先核对数据库，成功后提交且仅归还一次连接', async () => {
  const denied = domainChange({ database: 'other' });
  await assert.rejects(denied.change(), /science_evaluation/);
  assert.deepEqual(denied.calls, []);
  const { change, calls, released } = domainChange();
  assert.equal((await change()).id, 'q');
  assert.deepEqual(calls, ['CONNECT', 'BEGIN', 'SELECT', 'UPDATE', 'COMMIT']);
  assert.deepEqual(released, [undefined]);
});

test('写入或提交失败时回滚，回滚失败则丢弃连接并保留原错误', async () => {
  for (const fail of ['UPDATE', 'COMMIT']) {
    for (const rollbackError of [undefined, new Error('rollback failed')]) {
      const { change, calls, released, failure } = domainChange({ fail, rollbackError });
      await assert.rejects(change(), error => error === failure);
      assert.deepEqual(calls, ['CONNECT', 'BEGIN', 'SELECT', 'UPDATE', ...(fail === 'COMMIT' ? ['COMMIT'] : []), 'ROLLBACK']);
      assert.deepEqual(released, [rollbackError]);
    }
  }
});
