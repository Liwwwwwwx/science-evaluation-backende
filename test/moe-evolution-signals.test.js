'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPreview, eventIdOf, MAX_RATIONALE, PLACEHOLDER_CASE, PLACEHOLDER_EXPERT } = require('../src/moe/evolution-signals');

const batch = {
  id: '11111111-1111-4111-8111-111111111111',
  date: '2026-12-02',
  trigger: 'manual',
  settings: { config: { passScore: 90, requireCritical: true } },
};

const below = {
  questionId: 'q-heat', datasetVersion: 'fixed-upload-v1', question: '热压键合阵列的部分接触与载荷。用 Python 自编单向弹簧模型，21×21 阵列。',
  standardId: 'standard-1', taskType: '热压键合',
  outcome: { status: 'below', score: 82, repeatCount: 2, issueId: 'C3-07', issue: '按单颗载荷判定', reason: '答卷按总力判定超限', suggestion: '按单颗最大载荷复测', runId: 'run-1' },
};

test('首次提交默认生成 new_physics，不带 metrics 和占位映射', () => {
  const preview = buildPreview({ batch, items: [below] });
  const signal = preview.items[0];
  assert.equal(signal.payload.kind, 'new_physics');
  assert.equal(signal.mappingReady, true);
  assert.equal('metrics' in signal.payload, false);
  assert.equal('case_id' in signal.payload, false);
  assert.equal('expert_ref' in signal.payload, false);
  assert.match(signal.payload.rationale, /首次提交/);
  assert.match(signal.payload.rationale, /热压键合阵列/);
  assert.match(signal.payload.rationale, /C3-07/);
  assert.ok(signal.payload.rationale.length <= MAX_RATIONALE);
});

test('标记 submitted 或显式 kind 后生成 model_quality，并带上得分与合格线', () => {
  const preview = buildPreview({
    batch,
    items: [below, { ...below, questionId: 'q-pass', outcome: { status: 'passed', score: 95 } }, { ...below, questionId: 'q-failed', outcome: { status: 'failed', score: null, reason: '执行超时' } }],
    mapping: { 'q-heat': { caseId: 'bonding_case', expertRef: 'bonding_expert', submitted: true } },
  });
  assert.equal(preview.items.length, 1);
  assert.equal(preview.mappingReady, true);
  const signal = preview.items[0];
  assert.equal(signal.payload.kind, 'model_quality');
  assert.equal(signal.payload.case_id, 'bonding_case');
  assert.equal(signal.payload.expert_ref, 'bonding_expert');
  assert.deepEqual(signal.payload.metrics, { eval_score: 82, pass_score: 90, same_issue_rounds: 2 });
  assert.match(signal.payload.event_id, /^moe-batch-11111111-1111-4111-8111-111111111111-[a-f0-9]{16}$/);
  assert.match(signal.payload.rationale, /82 分/);
  assert.match(signal.payload.rationale, /低于合格线 90 分/);
  assert.match(signal.payload.rationale, /C3-07/);
  assert.match(signal.payload.rationale, /按单颗最大载荷复测/);
  assert.match(signal.payload.rationale, /run-1/);
  assert.ok(signal.payload.rationale.length <= MAX_RATIONALE);

  const explicit = buildPreview({ batch, items: [below], mapping: { 'q-heat': { kind: 'new_physics', caseId: 'new_case', expertRef: 'new_expert' } } });
  assert.equal(explicit.items[0].payload.kind, 'new_physics');
  assert.equal(explicit.items[0].payload.case_id, 'new_case');
  assert.equal(explicit.items[0].payload.expert_ref, 'new_expert');
});

test('已有模型但缺少映射时保留占位符并标记待配置', () => {
  const preview = buildPreview({ batch, items: [below], mapping: { 'q-heat': { submitted: true } } });
  assert.equal(preview.mappingReady, false);
  assert.equal(preview.items[0].payload.kind, 'model_quality');
  assert.equal(preview.items[0].payload.case_id, PLACEHOLDER_CASE);
  assert.equal(preview.items[0].payload.expert_ref, PLACEHOLDER_EXPERT);
  assert.equal(preview.items[0].mappingReady, false);
});

test('没有未达标题时不生成信号；长说明截到上限', () => {
  const empty = buildPreview({ batch, items: [{ ...below, outcome: { status: 'passed', score: 95 } }] });
  assert.deepEqual(empty.items, []);
  assert.match(empty.note, /没有未达标题目/);

  const long = buildPreview({ batch, items: [{ ...below, outcome: { ...below.outcome, reason: '长'.repeat(3000), suggestion: '长'.repeat(3000) } }], mapping: { 'q-heat': { submitted: true } } });
  assert.equal(long.items[0].payload.rationale.length, MAX_RATIONALE);
  assert.ok(long.items[0].payload.rationale.endsWith('…'));
});

test('event_id 对同一题目稳定且长度可控', () => {
  const first = eventIdOf(batch.id, below.questionId);
  assert.equal(first, eventIdOf(batch.id, below.questionId));
  assert.ok(first.length <= 128);
});
