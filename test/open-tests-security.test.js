const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOpenTestService } = require('../src/open-tests/service');
const { handleOpenTests } = require('../src/open-tests/http');

const batchId = '11111111-1111-4111-8111-111111111111';
const questionId = '22222222-2222-4222-8222-222222222222';
function fixture(mode, createdBy = 'alice') {
  const batch = { id: batchId, mode, createdBy, serviceKey: 'advanced_research', state: 'submitted', items: [
    { questionId, question: '测试题', runId: 'old-run', status: 'done', attempts: 0 },
  ] };
  const calls = [];
  const service = createOpenTestService({
    repository: {
      ready: async () => true,
      getBatch: async () => batch,
      runSummaries: async () => { calls.push('read-summary'); return { 'old-run': { status: 'done' } }; },
      detachRun: async () => { calls.push('detach'); },
      updateItems: async (_id, items) => { calls.push('update'); batch.items = items; },
      setState: async (_id, state) => { calls.push('state'); batch.state = state; },
    },
    evaluations: {
      availableServiceCapabilities: async () => ({ advanced_research: { serviceAddress: 'ws://example.test/start' } }),
      createBatchRun: async input => { calls.push({ dispatchedOwner: input.ownerUserId }); return { runId: 'new-run' }; },
    },
  });
  async function retry(userId, allowManualBatch = true) {
    return handleOpenTests({
      req: { method: 'POST', headers: { origin: 'http://localhost:6714' } }, res: {},
      url: new URL(`http://localhost/api/evaluation/unified/open-tests/batches/${batchId}/retry`),
      user: { id: userId, permissions: ['team-services:read', 'team-services:write'],
        evaluationAccess: { mode: 'single', serviceKeys: ['advanced_research'], allowManualBatch } },
      openTests: service, runWriteEnabled: true, publicOrigin: 'http://localhost:6714',
      readBody: async () => ({ questionId }), reply: (_res, status, body) => ({ status, body }),
    });
  }
  return { service, batch, calls, retry };
}

test('另一个账号不能重跑个人模式批次，不读取结果、不写数据也不派发任务', async () => {
  const { retry, batch, calls } = fixture('single');
  await assert.rejects(retry('bob'), { status: 404, code: 'OPEN_TEST_NOT_FOUND' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
  assert.equal(batch.items[0].runId, 'old-run');
  assert.equal(batch.items[0].attempts, 0);
  assert.equal(batch.state, 'submitted');
});

test('个人批次缺失调用者或创建人时安全拒绝', async () => {
  for (const [owner, userId] of [['alice', undefined], ['alice', ''], [null, 'alice']]) {
    const { service, calls } = fixture('single', owner);
    await assert.rejects(service.retry({ batchId, questionId, userId }), { status: 404 });
    assert.deepEqual(calls, []);
  }
});

for (const [mode, userId, owner] of [['single', 'alice', 'alice'], ['batch', 'bob', undefined]]) {
  test(`${mode}：合法重跑保留原有执行身份`, async () => {
    const { retry, calls, batch } = fixture(mode);
    assert.equal((await retry(userId)).status, 202);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(calls.includes('detach'));
    assert.deepEqual(calls.find(call => typeof call === 'object'), { dispatchedOwner: owner });
    assert.equal(batch.items[0].attempts, 1);
    assert.equal(batch.items[0].runId, 'new-run');
  });
}

test('本人也不能绕过管理员分配的批量执行权限', async () => {
  const { retry, calls } = fixture('single');
  await assert.rejects(retry('alice', false), { status: 403, code: 'EVALUATION_ACCESS_DENIED' });
  assert.deepEqual(calls, []);
});
