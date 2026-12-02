'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPreview, eventIdOf, MAX_RATIONALE, PLACEHOLDER_CASE, PLACEHOLDER_EXPERT } = require('../src/moe/evolution-signals');
const { createMoeService } = require('../src/moe/service');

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

function signalService({ candidate = null, evolution, repository: extra = {} } = {}) {
  const stored = [];
  const saved = [];
  const calls = [];
  const mappings = new Map();
  const repository = {
    async ready() { return true; },
    async settings() { return { config: { passScore: 90, requireCritical: true }, version: 1 }; },
    async candidate() { return candidate || { ...below, scored: null }; },
    async evolutionReady() { return true; },
    async evolutionProposals(eventIds) { return stored.filter(row => eventIds.includes(row.event_id)); },
    async saveEvolutionProposal(record) {
      const row = { event_id: record.eventId, question_id: record.questionId, dataset_version: record.datasetVersion,
        proposal_id: record.proposalId, status: record.status || 'submitted', created_at: '2026-12-02T00:00:00Z' };
      stored.push(row); saved.push(record); return row;
    },
    async evolutionProposalEvents(questionId) { return stored.filter(row => row.question_id === questionId).map(row => row.event_id); },
    async evolutionProposalList() { return { items: [], hasNext: false }; },
    async evolutionCasesReady() { return true; },
    async evolutionCasesMapping(questionIds) { return questionIds.map(id => mappings.get(id)).filter(Boolean); },
    async saveEvolutionCase(record) {
      const row = { question_id: record.questionId, dataset_version: record.datasetVersion, case_id: record.caseId || null,
        expert_ref: record.expertRef || null, kind: record.kind || null, acceptance: record.acceptance || {},
        rationale: record.rationale || '', updated_by: record.updatedBy || null, updated_at: '2026-12-02T00:00:00Z' };
      mappings.set(record.questionId, row); return row;
    },
    async deleteEvolutionCase(id) { return mappings.delete(id); },
    async getBatch() { return null; },
    ...extra,
  };
  const service = createMoeService({
    repository, questionBank: {}, evaluations: { async get() { return null; } },
    getServiceState: async () => ({ addresses: {} }), scoringAvailable: () => true,
    evolution: evolution === undefined ? {
      url: 'http://rsi.test', key: 'secret',
      fetch: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, json: async () => ({ proposal_id: 'evo-1', status: 'submitted' }) };
      },
    } : evolution,
  });
  return { service, stored, saved, calls, mappings };
}

test('新增专家训练建议：确认后调用 /evolution/signals 并记录提案编号', async () => {
  const { service, saved, calls } = signalService();
  const result = await service.submitSignal(below.questionId, below.datasetVersion, 'admin');
  assert.equal(result.proposalId, 'evo-1');
  assert.equal(result.reused, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://rsi.test/evolution/signals');
  assert.match(calls[0].init.headers.Authorization, /^Bearer /);
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.kind, 'new_physics');
  assert.ok(payload.event_id.length <= 128);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].kind, 'new_physics');

  const again = await service.submitSignal(below.questionId, below.datasetVersion, 'admin');
  assert.equal(again.reused, true);
  assert.equal(again.proposalId, 'evo-1');
  assert.equal(calls.length, 1, '已有提案时不重复发送');

  const preview = await service.questionSignalPreview(below.questionId, below.datasetVersion);
  assert.equal(preview.configured, true);
  assert.equal(preview.items[0].submission.proposalId, 'evo-1');
});

test('只有未达标题目可发送训练建议；未配置通知时直接拒绝', async () => {
  const passed = signalService({ candidate: { ...below, outcome: { status: 'passed', score: 95 } } });
  await assert.rejects(() => passed.service.submitSignal(below.questionId, below.datasetVersion, 'admin'),
    error => error.status === 409 && /未达标/.test(error.message));

  const off = signalService({ evolution: {} });
  await assert.rejects(() => off.service.submitSignal(below.questionId, below.datasetVersion, 'admin'),
    error => error.status === 503 && /尚未配置/.test(error.message));
  assert.equal(off.calls.length, 0);
});

test('映射为微调时暂不允许发送', async () => {
  process.env.EVALUATION_MOE_EVOLUTION_CASES = JSON.stringify({ 'q-heat': { kind: 'model_quality' } });
  try {
    const { service, calls } = signalService();
    await assert.rejects(() => service.submitSignal(below.questionId, below.datasetVersion, 'admin'),
      error => error.status === 409 && /新增专家/.test(error.message));
    assert.equal(calls.length, 0);
  } finally { delete process.env.EVALUATION_MOE_EVOLUTION_CASES; }
});

test('映射提供验收参数时生成 acceptance_spec，rationale 带已确认准则', () => {
  const withStandard = { ...below, standard: { evaluationCriteria: [
    { name: '平板温升误差', points: 15, description: '单层平板解析温升误差 ≤ 1%', howToJudge: '核对对照报告与温度数据' }] } };
  const preview = buildPreview({ batch, items: [withStandard], mapping: {
    'q-heat': { kind: 'new_physics', caseId: 'slab_heat', expertRef: 'slab_heat_2d',
      acceptance: { probes: [{ input: { case: 'slab_heat', t: 0.5 }, maxMetrics: { relative_l2: 0.05 }, requireFigures: true }] } } } });
  const payload = preview.items[0].payload;
  assert.deepEqual(payload.acceptance_spec.expected_cases, ['slab_heat']);
  assert.deepEqual(payload.acceptance_spec.probes, [{ input: { case: 'slab_heat', t: 0.5 }, max_metrics: { relative_l2: 0.05 }, require_figures: true }]);
  assert.match(payload.rationale, /平板温升误差/);
  assert.match(payload.rationale, /核对对照报告与温度数据/);
});

test('未提供验收映射时不伪造 acceptance_spec，无效探针被忽略', () => {
  const preview = buildPreview({ batch, items: [below] });
  assert.equal('acceptance_spec' in preview.items[0].payload, false);
  const partial = buildPreview({ batch, items: [below], mapping: {
    'q-heat': { caseId: 'slab_heat', acceptance: { expectedCases: ['slab_heat'], probes: [{ input: {}, maxMetrics: { relative_l2: 0.05 } }] } } } });
  assert.deepEqual(partial.items[0].payload.acceptance_spec, { expected_cases: ['slab_heat'] });
});

test('提交时把映射的验收参数和拟注册专家一并发送', async () => {
  process.env.EVALUATION_MOE_EVOLUTION_CASES = JSON.stringify({ 'q-heat': {
    caseId: 'slab_heat', expertRef: 'slab_heat_2d',
    acceptance: { probes: [{ input: { case: 'slab_heat' }, maxMetrics: { relative_l2: 0.05 } }] },
  } });
  try {
    const { service, calls } = signalService({ candidate: { ...below,
      standard: { evaluationCriteria: [{ name: '平板温升误差', points: 15, description: '误差 ≤ 1%', howToJudge: '核对报告' }] } } });
    await service.submitSignal(below.questionId, below.datasetVersion, 'admin');
    const payload = JSON.parse(calls[0].init.body);
    assert.equal(payload.kind, 'new_physics');
    assert.equal(payload.case_id, 'slab_heat');
    assert.equal(payload.expert_ref, 'slab_heat_2d');
    assert.equal(payload.acceptance_spec.probes[0].max_metrics.relative_l2, 0.05);
    assert.deepEqual(payload.acceptance_spec.expected_cases, ['slab_heat']);
    assert.match(payload.rationale, /平板温升误差/);
  } finally { delete process.env.EVALUATION_MOE_EVOLUTION_CASES; }
});

test('本地映射优先于环境变量，保存后预览和提交都生效', async () => {
  process.env.EVALUATION_MOE_EVOLUTION_CASES = JSON.stringify({ 'q-heat': { caseId: 'env_case', expertRef: 'env_expert' } });
  try {
    const { service, calls, mappings } = signalService();
    const saved = await service.saveEvolutionCase('q-heat', 'fixed-upload-v1', {
      caseId: 'slab_heat', expertRef: 'slab_heat_2d',
      acceptance: { probes: [{ input: { case: 'slab_heat', t: 0.5 }, maxMetrics: { relative_l2: 0.05 }, requireFigures: true }] },
    }, 'admin');
    assert.equal(saved.mapping.caseId, 'slab_heat');
    assert.equal(saved.mapping.expertRef, 'slab_heat_2d');
    assert.equal(mappings.size, 1);

    const preview = await service.questionSignalPreview('q-heat', 'fixed-upload-v1');
    assert.equal(preview.items[0].mapping.caseId, 'slab_heat');
    assert.equal(preview.items[0].payload.case_id, 'slab_heat');
    assert.equal(preview.items[0].payload.expert_ref, 'slab_heat_2d');
    assert.equal(preview.items[0].payload.acceptance_spec.probes[0].max_metrics.relative_l2, 0.05);

    await service.submitSignal('q-heat', 'fixed-upload-v1', 'admin');
    const payload = JSON.parse(calls[0].init.body);
    assert.equal(payload.case_id, 'slab_heat');
    assert.equal(payload.expert_ref, 'slab_heat_2d');
    assert.equal(payload.acceptance_spec.expected_cases[0], 'slab_heat');
  } finally { delete process.env.EVALUATION_MOE_EVOLUTION_CASES; }
});

test('本地映射校验名字格式，清空后删除映射', async () => {
  const { service, mappings } = signalService();
  await assert.rejects(() => service.saveEvolutionCase('q-heat', 'fixed-upload-v1', { expertRef: 'Bad-Name' }, 'admin'),
    error => error.status === 400);
  await service.saveEvolutionCase('q-heat', 'fixed-upload-v1', { caseId: 'slab_heat' }, 'admin');
  assert.equal(mappings.size, 1);
  const cleared = await service.saveEvolutionCase('q-heat', 'fixed-upload-v1', {}, 'admin');
  assert.equal(cleared.removed, true);
  assert.equal(mappings.size, 0);
});

test('从已确认细则给出验收参数建议，仍需人工确认', () => {
  const item = { ...below, standard: { evaluationCriteria: [
    { name: '温升误差', points: 20, description: '单层平板温升相对误差 ≤ 1%', howToJudge: '核对温度曲线图' }] } };
  const preview = buildPreview({ batch, items: [item] });
  assert.deepEqual(preview.items[0].suggestion, { metric: 'relative_l2', limit: 0.01, requireFigures: true });
});

test('重新发送使用新的 event 版本，旧提案保留', async () => {
  const { service, calls } = signalService();
  const first = await service.submitSignal('q-heat', 'fixed-upload-v1', 'admin');
  const second = await service.submitSignal('q-heat', 'fixed-upload-v1', 'admin', { resend: true });
  assert.equal(first.reused, false);
  assert.equal(second.reused, false);
  assert.equal(calls.length, 2);
  const before = JSON.parse(calls[0].init.body);
  const after = JSON.parse(calls[1].init.body);
  assert.notEqual(before.event_id, after.event_id);
  assert.match(after.event_id, /-r1$/);
});

test('训练提交记录返回题目与提案信息', async () => {
  const row = { event_id: 'e1', question_id: 'q-heat', dataset_version: 'v1', batch_id: null, kind: 'new_physics',
    proposal_id: 'evo-1', status: 'submitted', submitted_by: 'admin', created_at: '2026-12-02T00:00:00Z', question: '题目' };
  const { service } = signalService({ repository: { async evolutionProposalList() { return { items: [row], hasNext: false }; } } });
  const list = await service.listEvolutionProposals(1);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].proposalId, 'evo-1');
  assert.equal(list.items[0].question, '题目');
  assert.equal(list.hasNext, false);
});

test('平台目录只读查询返回算例和专家', async () => {
  const calls = [];
  const { service } = signalService({ evolution: { url: 'http://rsi.test', key: 'signal-key', adminKey: 'admin-key',
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers });
      return { ok: true, status: 200, json: async () => ({ generation: 'g1', experts: [
        { case_id: 'pu_heat_1d', expert_ref: 'pinn4science_pu_heat_1d', label: '1D Heat Diffusion' }] }) };
    } } });
  const catalog = await service.evolutionCatalog();
  assert.deepEqual(catalog.cases, ['pu_heat_1d']);
  assert.equal(catalog.experts[0].expertRef, 'pinn4science_pu_heat_1d');
  assert.equal(calls[0].url, 'http://rsi.test/evolution/proposal-options');
  assert.equal(calls[0].headers['X-MoE-Evolution-Key'], 'admin-key');
});

test('刷新提案状态只调用只读接口并回写状态', async () => {
  const updates = [];
  const { service } = signalService({
    repository: {
      async evolutionProposalsToSync() { return [{ event_id: 'e1', proposal_id: 'evo-1', status: 'submitted' }]; },
      async updateEvolutionProposalStatus(eventId, status) { updates.push({ eventId, status }); },
    },
    evolution: { url: 'http://rsi.test', key: 'signal-key', adminKey: 'admin-key',
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ status: 'approved' }) }) },
  });
  const result = await service.refreshEvolutionProposals();
  assert.deepEqual(result, { total: 1, synced: 1, failed: 0 });
  assert.deepEqual(updates, [{ eventId: 'e1', status: 'approved' }]);
});


test('可编辑训练结论：保存映射并在发送时使用', async () => {
  const custom = '训练结论：请按平板二维导热训练新专家，relative_l2 ≤ 0.03。';
  const { service, mappings, calls } = signalService();
  await service.saveEvolutionCase('q-heat', 'fixed-upload-v1', { caseId: 'slab_heat', expertRef: 'slab_heat_2d', rationale: custom }, 'admin');
  assert.equal(mappings.get('q-heat').rationale, custom);
  const preview = await service.questionSignalPreview('q-heat', 'fixed-upload-v1');
  assert.equal(preview.items[0].mapping.rationale, custom);
  await service.submitSignal('q-heat', 'fixed-upload-v1', 'admin');
  assert.equal(JSON.parse(calls[0].init.body).rationale, custom);
  await service.submitSignal('q-heat', 'fixed-upload-v1', 'admin', { resend: true, rationale: '新的结论：按数值解训练并验证。' });
  assert.equal(JSON.parse(calls[1].init.body).rationale, '新的结论：按数值解训练并验证。');
});
