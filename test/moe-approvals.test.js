'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApprovals } = require('../src/moe/approvals');
const { handleMoe, PREFIX } = require('../src/moe/http');

const row = (i, status) => ({ proposal_id: 'evo-' + i, status, plan: { action: 'finetune' }, audit: [] });

function handler(approvals, path, { method = 'GET', username = 'admin', origin = 'https://evaluation.test', reason = '', write = true } = {}) {
  return handleMoe({
    req: { method, headers: { origin } }, url: new URL(PREFIX + path, origin),
    user: { username, permissions: ['team-services:read', 'team-services:write'] }, publicOrigin: 'https://evaluation.test',
    moe: { approvals }, runWriteEnabled: write, readBody: async () => ({ reason }), reply: (_, status, body) => ({ status, body }),
  });
}

function service(serve) {
  return createApprovals({ url: 'https://moe.test', key: 'fixture', fetch: async (url, options) => {
    assert.equal(options.headers['X-MoE-Evolution-Key'], 'fixture');
    const result = await serve(new URL(url), options);
    return Response.json(result);
  } });
}

test('待审筛选跨越上游分页，同时包含报告复审，按待审记录分页', async () => {
  const rows = Array.from({ length: 123 }, (_, i) => row(i, i < 99 ? 'training' : i % 2 ? 'submitted' : 'report_review'));
  const api = service(url => {
    assert.equal(url.searchParams.get('status'), 'open');
    const page = Number(url.searchParams.get('page'));
    return { items: rows.slice((page - 1) * 100, page * 100), total: rows.length };
  });
  const first = (await handler(api, '/approvals?filter=pending')).body;
  assert.equal(first.items.length, 20);
  assert.deepEqual(first.items.map(p => p.id), rows.slice(99, 119).map(p => p.proposal_id));
  assert.equal(first.hasNext, true);
  const next = (await handler(api, '/approvals?filter=pending&page=2')).body;
  assert.deepEqual(next.items.map(p => p.id), rows.slice(119).map(p => p.proposal_id));
  assert.equal(next.hasNext, false);
  assert.deepEqual((await handler(api, '/approvals/pending-count')).body, { count: 24 });
});

test('两阶段批准与拒绝按上游状态办理，意见记录平台账号，已处理操作不重发', async () => {
  for (const [action, before, after] of [
    ['approve', 'submitted', 'approved'], ['reject', 'submitted', 'rejected'],
    ['fusion-approve', 'report_review', 'fusion_approved'], ['fusion-reject', 'report_review', 'fusion_rejected'],
  ]) {
    let state = before;
    let writes = 0;
    const api = service((url, options) => {
      if (options.method === 'POST') {
        assert.equal(url.pathname, '/evolution/proposals/evo-1/' + action);
        assert.match(JSON.parse(options.body).reason, /admin.*已核对/);
        state = after; writes++;
      }
      return { ...row(1, state), audit: [{ event: state, actor: 'admin', ts: 'now', reason: '意见', training_report: { private: true } }] };
    });
    const write = () => handler(api, '/approvals/evo-1/' + action, { method: 'POST', reason: '已核对' });
    const result = (await write()).body;
    assert.equal(result.status, after);
    assert.deepEqual(result.audit[0], { event: after, actor: 'admin', at: 'now', reason: '意见' });
    await assert.rejects(write, { status: 409 });
    assert.equal(writes, 1);
  }
});

test('未授权、跨域、创建提案及未开放操作均无法访问上游', async () => {
  const api = service(() => assert.fail('未授权访问上游'));
  await assert.rejects(() => handler(api, '/approvals', { username: 'reader' }), { status: 403 });
  await assert.rejects(() => handler(api, '/approvals/pending-count', { username: 'reader' }), { status: 403 });
  await assert.rejects(() => handler(api, '/approvals/evo-1/approve', { write: false, method: 'POST' }), { status: 403 });
  await assert.rejects(() => handler(api, '/approvals/evo-1/reject', { origin: 'https://other.test', method: 'POST' }), { status: 403 });
  for (const path of ['/signals', '/approvals', '/approvals/evo-1/publish']) {
    await assert.rejects(() => handler(api, path, { method: 'POST' }), { status: 404 });
  }
});

test('并发审批仅派发一次，已排队提案拒绝写入，读失败不会显示空队列', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const api = service(async (_, options) => {
    await gate;
    return row(1, options.method === 'POST' ? 'approved' : 'submitted');
  });
  const first = api.decide('evo-1', 'approve', { reason: '' }, 'admin');
  await assert.rejects(api.decide('evo-1', 'reject', { reason: '' }, 'admin'), { status: 409 });
  release();
  assert.equal((await first).status, 'approved');
  const queued = service((_, options) => {
    assert.equal(options.method, 'GET');
    return row(1, 'queued');
  });
  await assert.rejects(queued.decide('evo-1', 'reject', { reason: '' }, 'admin'), { status: 409 });
  await assert.rejects(service(() => ({})).list('all', 1), { status: 502 });
});
