const { test } = require('node:test');
const assert = require('node:assert/strict');
const { evidence, scopeReviewDiagnostic } = require('../src/scoring/evidence');
const { normalizeJudge, normalizeRubric } = require('../src/scoring/service');
const { builtinRule } = require('../src/scoring/rules');
const { CHECKS } = require('../src/scoring/delivery-review');
const input = { answer: '采用 PC 外壳与 EPS 内胆。', displayAnswer: true, structured: '', attachments: [],
  attachmentCoverage: { files: [{ id: 'attachment:1', state: 'unsupported' }] },
  process: { recorded: false, messages: [], truncated: false }, truncated: false };
const rubric = normalizeRubric({ requirements: [{ requirement: '采用 PC 外壳与 EPS 内胆', kind: 'constraint', scope: 'output', critical: true }], visualAidsApplicable: false, visualAidsReason: '文字可说明' }, '说明方案', 'fixture');
const judgement = () => ({ dimensions: { readability: { score: 80, note: '清楚', evidence: ['answer:0'] }, professionalism: { score: 80, note: '有依据', evidence: ['answer:0'] } },
  requirements: [{ id: 'R1', status: 'met', note: '方案基线符合', evidence: ['answer:0'], verification: { method: 'scope_review', scope: 'output' } }],
  comment: '说明明确', suggestions: [], highlights: [], gaps: [], deliveryReview: { status: 'delivered', note: '方案已交付', evidence: ['answer:0'] },
  experienceChecks: Object.keys(CHECKS).map(id => ({ id, status: 'passed', note: '未发现', evidence: [] })) });

test('引用失败保存原提交与精确原因，不把未知片段误报成缺少成果', () => {
  for (const [value, reason] of [[[], 'EMPTY_EVIDENCE'], [['answer:9999'], 'PASSAGE_NOT_FOUND'], [['image:9'], 'IMAGE_NOT_SENT'],
    [[{ source: 'missing', quote: '不存在的材料' }], 'SOURCE_NOT_FOUND'], [[{ source: 'answer', quote: '随意改写的文字' }], 'QUOTE_NOT_FOUND'],
    [['a'], 'QUOTE_TOO_SHORT'], [['a'.repeat(501)], 'QUOTE_TOO_LONG']]) {
    const result = evidence(value, input); assert.equal(result.valid, false); assert.equal(result.diagnostic.reasonCode, reason);
    assert.deepEqual(result.diagnostic.submittedEvidence, value);
  }
  assert.equal(evidence(['P1:0'], { ...input, process: { messages: [{ id: 'P1', text: '正在准备材料' }] } }).diagnostic.reasonCode, 'SOURCE_OUT_OF_SCOPE');
});

test('诊断先脱敏再限长，不保存签名链接、凭据或额外模型字段', () => {
  const result = evidence([{ source: 'answer', quote: 'token=private-token https://host.test/file?X-Amz-Signature=private-signature', password: 'private-password' }], input);
  const json = JSON.stringify(result.diagnostic); assert.doesNotMatch(json, /private-token|private-signature|private-password|host\.test/);
  const huge = evidence(['token=' + 's'.repeat(2000)], input).diagnostic;
  assert.ok(JSON.stringify(huge).length < 1600); assert.doesNotMatch(JSON.stringify(huge), /s{10}/);
});

test('正文有有效证据时，无关未读附件不否决局部要求；无引用仍须补证', () => {
  const raw = judgement(); const q = normalizeJudge(raw, rubric, input, { status: 'passed' }, builtinRule());
  assert.equal(q.taskCompletion.requirements[0].status, 'met'); assert.equal(q.evaluationIssues.length, 0);
  assert.equal(q.taskCompletion.requirements[0].verification.method, 'direct_evidence');
  assert.equal(q.taskCompletion.requirements[0].verification.scopeReviewRejected.reasonCode, 'SCOPE_INCOMPLETE');
  raw.requirements[0].evidence = [];
  const failed = normalizeJudge(raw, rubric, input, { status: 'passed' }, builtinRule());
  assert.equal(failed.taskCompletion.requirements[0].status, 'unclear');
  assert.equal(failed.evaluationIssues[0].reasonCode, 'SCOPE_INCOMPLETE');
  assert.equal(failed.evaluationIssues[0].citationFailure.reasonCode, 'EMPTY_EVIDENCE');
  assert.deepEqual(failed.evaluationIssues[0].unreadAttachments, [{ id: 'attachment:1', state: 'unsupported' }]);
});

test('范围写错、全程证据不足不能通过局部引用蒙混过关', () => {
  const raw = judgement(); raw.requirements[0].verification.scope = 'all';
  assert.equal(normalizeJudge(raw, rubric, input, { status: 'passed' }, builtinRule()).evaluationIssues[0].reasonCode, 'SCOPE_MISMATCH');
  assert.equal(scopeReviewDiagnostic({ scope: 'all' }, [], input, 'all').processIncomplete, true);
});

test('体验问题保留被拒绝引用，改成无法判断而不是认定服务违规', () => {
  const raw = judgement(); raw.requirements[0].verification = null;
  raw.experienceChecks.find(x => x.id === 'repeated_preparation').status = 'issue';
  raw.experienceChecks.find(x => x.id === 'repeated_preparation').evidence = ['answer:999'];
  const q = normalizeJudge(raw, rubric, input, { status: 'passed' }, builtinRule());
  const issue = q.evaluationIssues.find(x => x.path === 'experienceChecks.repeated_preparation');
  assert.equal(issue.reasonCode, 'PASSAGE_NOT_FOUND');assert.deepEqual(issue.submittedEvidence, ['answer:999']);
  assert.equal(q.experienceReview.checks.find(x => x.id === 'repeated_preparation').status, 'unclear');
});
