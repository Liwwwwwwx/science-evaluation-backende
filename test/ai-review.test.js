const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildAiReviewPrompt, normalizeAiDraft } = require('../src/runs/ai-review');
const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');

test('AI 复核提示词包含原题、回答和复核上下文', () => {
  const prompt = buildAiReviewPrompt({
    question: '设计一个通勤头盔',
    answer: '减重合计 141.6 g 为单项相加。',
    context: { requirements: [{ id: 'R1', title: '减重', attention: true }] },
    scopeLabel: '首轮评分'
  });
  assert.match(prompt, /设计一个通勤头盔/);
  assert.match(prompt, /141\.6 g/);
  assert.match(prompt, /"R1"/);
  assert.match(prompt, /只输出一个 JSON/);
});

test('AI 复核输出只接受合法结论和逐项处置，并自动补齐人工确认项', () => {
  const draft = normalizeAiDraft({
    decision: 'passed',
    confidence: '中',
    note: '主体交付满足；安全结论需人工确认。',
    items: [
      { id: 'R4', level: 'warn', reason: 'NTA8776 安全结论不能直接使用。' },
      { id: 'B03', level: 'ok', reason: '表述问题，不影响交付。' },
      { id: 'BAD', level: 'unknown', reason: '忽略' }
    ]
  }, { model: 'deepseek-test' });
  assert.equal(draft.decision, 'passed');
  assert.equal(draft.confidence, 'medium');
  assert.equal(draft.model, 'deepseek-test');
  assert.deepEqual(draft.items.map(item => item.id), ['R4', 'B03']);
  assert.deepEqual(draft.needsHuman, ['R4']);
  assert.equal(draft.note.length > 0, true);
});

test('AI 复核拒绝无效决策，并把截断说明保留在提示词里', () => {
  assert.throws(() => normalizeAiDraft({ decision: 'maybe', items: [] }), /结论无效/);
  const prompt = buildAiReviewPrompt({ question: 'q', answer: 'x'.repeat(60010), context: {}, answerTruncated: true });
  assert.match(prompt, /已截断/);
  assert.match(prompt, /"answerTruncated":true/);
});

test('并发打开复核弹窗只调用一次模型，完成后命中草稿缓存', async () => {
  let calls = 0;
  const row = {
    id: 'r1', status: 'done', question: 'q', answer: 'a',
    run: { status: 'done', scoring: { attemptId: 'attempt-1' } }
  };
  const repository = {
    get: async () => structuredClone(row),
    reviewAi: async (_id, draft) => { row.run.reviewAi = structuredClone(draft); return { id: 'r1' }; }
  };
  const reviewClient = {
    model: 'deepseek-test', isConfigured: () => true,
    callJson: async () => {
      calls++;
      await new Promise(resolve => setImmediate(resolve));
      return { decision: 'passed', confidence: '高', note: '主体满足。', items: [] };
    }
  };
  const service = createUnifiedEvaluationService({ repository, evaluators: {}, reviewClient });
  const [first, second] = await Promise.all([
    service.aiReview('r1', { scope: 'evaluation-user:u1', context: { requirements: [] }, scopeLabel: '首轮评分' }),
    service.aiReview('r1', { scope: 'evaluation-user:u2', context: { requirements: [] }, scopeLabel: '首轮评分' })
  ]);
  assert.equal(calls, 1);
  assert.equal(first.draft.decision, 'passed');
  assert.deepEqual(second.draft, first.draft);
  const cached = await service.aiReview('r1', { scope: 'evaluation-user:u1', context: { requirements: [] }, scopeLabel: '首轮评分' });
  assert.equal(calls, 1);
  assert.deepEqual(cached.draft, first.draft);
});

test('人工与 AI 复核拒绝相同的无效运行，且不调用模型或写入结果', async () => {
  const unexpected = () => assert.fail('不应调用模型或写入结果');
  for (const [current, status, code] of [
    [null, 404, 'NOT_FOUND'],
    [{ status: 'done', run: { status: 'done', outputClearedAt: '2026-01-01' } }, 409, 'RUN_OUTPUT_CLEARED'],
    [{ status: 'running', run: { status: 'done' } }, 409, 'RUN_NOT_REVIEWABLE'],
    [{ status: 'done', run: { status: 'running' } }, 409, 'RUN_NOT_REVIEWABLE']
  ]) {
    const service = createUnifiedEvaluationService({
      repository: { get: async () => current, reviewAi: unexpected, review: unexpected },
      reviewClient: { callJson: unexpected }
    });
    const scope = 'evaluation-user:u1';
    await assert.rejects(service.aiReview('r1', { scope, context: {} }), { status, code });
    await assert.rejects(service.reviewRun('r1', { scope, decision: 'passed' }), { status, code });
  }
});
