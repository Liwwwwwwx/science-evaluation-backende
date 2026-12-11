const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixedReviewContext, normalizeFixedReview } = require('../src/scoring/fixed-review');
const { createScoringService } = require('../src/scoring/service');

const answer = '上游明确只采用团队结果中的质量计算，纠正成本计算。';
const event = { type: 'display.team_output', event_id: 'e1', run_id: 'r1', phase: 'end', team: { name: '代码工程师' } };
const job = { origin: 'manual', serviceKey: 'alpha-web-material', question: '说明结果', answer, run: { status: 'done', details: { displayEvents: [event, event] } } };
const context = fixedReviewContext(job);
const input = { answer, structured: '', fixedReviewContext: context };
test('已记录团队输出去重，按单次输出绑定采用状态，未记录不推断未调用', () => {
  assert.equal(context.teams.length, 1);
  const result = normalizeFixedReview({ teams: [{ id: context.teams[0].id, adoption: 'partial', note: '仅采用质量计算', evidence: ['answer:0'] }] }, input, { status: 'passed' });
  assert.equal(result.teams[0].adoption, 'partial');
  assert.equal(result.teams[0].evidenceRefs[0].quote, answer);
  const empty = normalizeFixedReview(null, { ...input, fixedReviewContext: fixedReviewContext({ serviceKey: 'mission-material' }) }, {});
  assert.equal(empty.status, 'not_evaluated');
  assert.deepEqual(empty.teams, []);
  assert.equal(empty.recovery.status, 'unclear');
  assert.equal(empty.execution.kind, 'unclear');
});
test('伪造证据、重复项、未读附件不能变成符合或已采用，单服务不输出 Mission 采用结论', () => {
  const raw = { checks: [{ id: 'B02', status: 'met', note: '符合', evidence: ['不存在'] },
    { id: 'B03', status: 'met', note: '一致', evidence: ['answer:0'] }, { id: 'B03', status: 'unmet', note: '不一致', evidence: ['answer:0'] },
    { id: 'B06', status: 'met', note: '文件可用', evidence: ['answer:0'] }],
    teams: [{ id: context.teams[0].id, adoption: 'full', note: '全采用', evidence: ['answer:999'] }],
    execution: { kind: 'pretrained_inference', note: '推理', evidence: [] } };
  const result = normalizeFixedReview(raw, { ...input, attachmentCoverage: { files: [{ state: 'blocked' }] } }, {});
  assert.equal(result.checks.find(c => c.id === 'B02').status, 'unclear');
  assert.equal(result.checks.find(c => c.id === 'B03').status, 'unclear');
  assert.equal(result.checks.find(c => c.id === 'B06').status, 'unclear');
  assert.equal(result.teams[0].adoption, 'unclear');
  assert.equal(result.execution.kind, 'unclear');
  const service = normalizeFixedReview(raw, { ...input, fixedReviewContext: fixedReviewContext({ serviceKey: 'literature' }) }, {});
  assert.equal(service.target, 'service');
  assert.equal(service.teams, undefined);
  assert.equal(normalizeFixedReview(raw, { answer }, {}), undefined);
});
test('普通手动单题请求固定标准，保留数值算法和三评中位数，批次维持原行为', async () => {
  const prompts = [];
  const client = { model: 'fixture', isConfigured: () => true, callJson: async prompt => {
    if (prompt.includes('仅根据题目')) return { requirements: [{ requirement: '说明结果', critical: true }], visualAidsApplicable: false, visualAidsReason: '文字说明' };
    prompts.push(prompt);
    return { dimensions: Object.fromEntries(['readability', 'professionalism', 'visualAids'].map(key => [key, { score: key === 'visualAids' ? null : 80, note: '清楚', evidence: ['answer:0'] }])),
      requirements: [{ id: 'R1', status: 'met', evidence: ['answer:0'], note: '已说明' }], comment: '结果清楚', highlights: [], gaps: [], suggestions: [],
      fixedReview: { checks: [{ id: 'B03', status: 'partial', note: '成本进行了修正', evidence: ['answer:0'] }] } };
  } };
  const scoring = createScoringService({ clients: { deepSeekScore: client, qwenScore: client } });
  for (const [sample, options, enabled] of [[job, {}, true], [{ ...job, batchId: 'batch' }, {}, false]]) {
    prompts.length = 0;
    const result = await scoring.score(sample, async () => {}, options);
    assert.equal(result.scores.deepSeekScore.status, 'ready');
    assert.equal(result.scores.deepSeekScore.quality.total, 80);
    assert.equal(result.scores.deepSeekScore.rounds.length, 3);
    assert.equal(Boolean(result.scores.deepSeekScore.quality.fixedReview), enabled);
    assert.equal(prompts.every(prompt => prompt.includes('service-fixed-v0.1')), enabled);
  }
});
