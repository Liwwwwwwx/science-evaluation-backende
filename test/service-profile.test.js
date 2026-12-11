const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServiceProfileService } = require('../src/runs/service-profile');

test('单服务画像只统计该服务，区分有效评分、失败和上周期', async () => {
  const now = Date.now();
  const rows = [
    { id: 'r1', status: 'done', error: null, question: '题目一', started_at: new Date(now - 86400000).toISOString(), batch_id: null,
      ds_status: 'ready', ds_total: '90', ds_dims: { readability: { label: '可读性', score: 90 } }, ds_criteria: null,
      qw_status: 'ready', qw_total: '80', qw_dims: { readability: { label: '可读性', score: 80 } }, qw_criteria: null, run_status: 'done', run_error: null },
    { id: 'r2', status: 'error', error: '执行超时', question: '题目二', started_at: new Date(now - 2 * 86400000).toISOString(), batch_id: null,
      ds_status: 'failed', ds_total: null, ds_dims: null, ds_criteria: null,
      qw_status: 'pending', qw_total: null, qw_dims: null, qw_criteria: null, run_status: 'error', run_error: '执行超时' },
    { id: 'r3', status: 'done', error: null, question: '上一周期', started_at: new Date(now - 40 * 86400000).toISOString(), batch_id: null,
      ds_status: 'ready', ds_total: '70', ds_dims: null, ds_criteria: null,
      qw_status: 'ready', qw_total: '60', qw_dims: null, qw_criteria: null, run_status: 'done', run_error: null },
  ];
  const pgPool = { query: async () => ({ rows }) };
  const serviceSettings = { list: async () => ({ items: [{ key: 'mission-material', label: 'Mission 主服务', enabled: true, address: null, defaultAddress: 'ws://x', generation: { scenarios: [{ name: '热管理' }] } }] }) };
  const profile = await createServiceProfileService({ pgPool, serviceSettings }).get({ serviceKey: 'mission-material', days: 30 });
  assert.equal(profile.totals.runs, 2);
  assert.equal(profile.totals.scored, 1);
  assert.equal(profile.totals.avg, 90);
  assert.equal(profile.totals.passRate, 100);
  assert.equal(profile.totals.failed, 1);
  assert.equal(profile.totals.timeout, 1);
  assert.equal(profile.previous.avg, 70);
  assert.equal(profile.judge.label, 'DeepSeek');
  assert.equal(profile.dimensions.kind, 'dimensions');
  assert.equal(profile.dimensions.items[0].value, 90);

  const qwen = await createServiceProfileService({ pgPool, serviceSettings }).get({ serviceKey: 'mission-material', days: 30, judge: 'qwenScore' });
  assert.equal(qwen.totals.avg, 80);
  assert.equal(qwen.previous.avg, 60);
  assert.equal(qwen.judge.label, '千问');
  assert.equal(qwen.dimensions.items[0].value, 80);
  assert.equal(profile.service.scenarios[0], '热管理');
  assert.equal(profile.recent.length, 2);
});
