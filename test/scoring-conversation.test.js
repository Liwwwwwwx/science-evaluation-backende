const test = require('node:test');
const assert = require('node:assert/strict');
const { buildConversationTranscript } = require('../src/runs/conversation-score');
const { normalizeRubric, createScoringService, redact } = require('../src/scoring/service');
const { normalizeConversationRubric, prepareConversationInput, stageResults } = require('../src/scoring/conversation');
const { readScoringAttachments } = require('../src/scoring/attachments');

const base = 'https://files.example.test';
function fixture() {
  const run = { runId: 'test-run', origin: 'manual', serviceKey: 'mission-material', question: '给通勤头盔做需求分析，成本不能太高。', answer: '建议重量 300 g，成本 50 元。',
    run: { status: 'done', serviceAddress: base, details: { artifacts: [{ name: 'first.csv', url: `${base}/files/first.csv` }] } } };
  const turns = [
    { question: '选用 PC 外壳和 EPS 内胆，请规划结构。', answer: '结构说明和初版。', status: 'failed', taskId: 'task2', error: '已中断', artifactDetails: { artifacts: [{ name: 'structure.csv', url: `${base}/files/structure.csv` }] } },
    { question: '继续吧', answer: '', status: 'failed', error: 'HTTP 409' },
    { question: '继续', answer: '修订后结构完整。', status: 'done', productOutput: { displayEvents: [{ type: 'display.team_output', event_id: 'same', phase: 'end', team: { name: 'CAD' }, content: '修正后的体积与孔面积' }, { type: 'display.final_answer', phase: 'end', content: '已完成结构规划。' }] } },
    { question: '另外，解释热导率。', answer: '热导率是材料传热能力的量度。', status: 'done' },
  ];
  return { run, ...buildConversationTranscript(run, turns) };
}
function plan() {
  return { stages: [{ id: 'S1', name: '需求分析', rounds: [1] }, { id: 'S2', name: '结构规划', rounds: [2, 3, 4] }, { id: 'S3', name: '独立问答', rounds: [5] }],
    requirements: [
      { stageId: 'S1', requirement: '拆解需求，成本不能太高', sourceRound: 1, sourceQuote: '给通勤头盔做需求分析，成本不能太高。', critical: true },
      { stageId: 'S2', requirement: '按 PC 外壳和 EPS 内胆规划结构', sourceRound: 2, sourceQuote: '选用 PC 外壳和 EPS 内胆，请规划结构。', critical: true },
      { stageId: 'S3', requirement: '解释热导率', sourceRound: 5, sourceQuote: '解释热导率', critical: true },
    ], visualAidsApplicable: false, visualAidsReason: '文字可说明', requiresImages: false };
}
const normalized = raw => normalizeConversationRubric(raw, fixture().entries, normalizeRubric, '完整用户问题', 'test');

test('多轮保留中断空轮、页面正文和团队输出，首轮不被后轮覆盖', () => {
  const f = fixture();
  assert.equal(f.rounds, 5);
  assert.equal(f.entries[2].answer, '');
  assert.match(f.transcript, /第 3 轮，failed.*本轮无已保存回答/);
  assert.match(f.entries[3].answer, /修订后结构完整[\s\S]*修正后的体积与孔面积[\s\S]*已完成结构规划/);
  assert.equal(f.entries[1].job.nativeRunId, 'task2');
  assert.equal(f.run.answer, '建议重量 300 g，成本 50 元。');
});

test('阶段标准保留用户原文与生效轮次，不接受 AI 原话充当用户确认', () => {
  const rubric = normalized(plan());
  assert.deepEqual(rubric.stages[1].rounds, [2, 3, 4]);
  assert.equal(rubric.requirements[1].sourceRound, 2);
  const invalid = plan(); invalid.requirements[0].sourceQuote = '建议重量 300 g';
  assert.throws(() => normalized(invalid), /用户原文/);
  assert.doesNotMatch(JSON.stringify(rubric), /300 g|50 元/);
});

test('继续不能单立阶段，轮次不能漏掉、重复或捏造', () => {
  for (const mutate of [
    p => { p.stages[1].rounds = [2, 4]; },
    p => { p.stages[1].rounds.push(1); },
    p => { p.stages[2].rounds.push(6); },
    p => { p.stages[1].rounds = [2]; p.stages[2].rounds = [3, 4, 5]; },
  ]) { const value = plan(); mutate(value); assert.throws(() => normalized(value)); }
});

test('需求替换必须有后来用户原文，不能用继续或助手承诺', () => {
  const valid = plan(); valid.requirements[0].supersededBy = { round: 2, quote: '选用 PC 外壳和 EPS 内胆' };
  assert.equal(normalized(valid).requirements[0].supersededBy.round, 2);
  for (const change of [{ round: 1, quote: '成本不能太高' }, { round: 3, quote: '继续吧' }, { round: 4, quote: '修订后结构完整' }]) {
    const value = plan(); value.requirements[0].supersededBy = change;
    assert.throws(() => normalized(value), /需求变更/);
  }
});

test('各轮附件按所属任务读取、编号唯一，保留全正文并排除用户内容的语法评分', async () => {
  const f = fixture(); f.entries[3].job.answer = '长正文'.repeat(110000) + '末尾证据';
  const reads = [];
  const result = await prepareConversationInput(f.entries, { redact, attachmentReader: readScoringAttachments,
    resolveArtifactUrl: async (job, index) => job.run.details.artifacts[index].url,
    readArtifact: async (job, index) => { reads.push([job.nativeRunId, index]); return { body: Buffer.from('id,mass\nA,320'), filename: job.run.details.artifacts[index].name }; } });
  assert.deepEqual(reads, [[undefined, 0], ['task2', 0]]);
  assert.deepEqual(result.input.artifactLinks.map(f => [f.id, f.round]), [['attachment:1', 1], ['attachment:2', 2]]);
  assert.deepEqual(result.input.attachments.map(f => f.id), ['attachment:1', 'attachment:2']);
  assert.ok(result.input.answer.length > 300000);
  assert.match(result.input.answer, /末尾证据/);
  assert.doesNotMatch(result.input.answer, /给通勤头盔做需求分析/);
  assert.equal(result.input.rounds[2].error, 'HTTP 409');
  assert.equal(result.input.truncated, false);
  assert.equal(result.input.fixedReviewContext.teams[0].id, 'round4::same');
});

function modelCalls({ invalidPlan = false, contextError = false } = {}) {
  const calls = [];
  const client = name => ({ model: name, supportsImages: false, isConfigured: () => true, async callJson(prompt, options) {
    const isPlan = options.usageContext.stage === 'rubric'; calls.push({ name, prompt, isPlan });
    if (isPlan) { const p = plan(); if (invalidPlan) p.requirements[0].sourceQuote = '助手自己的指标'; return p; }
    if (contextError) throw Object.assign(Error('context'), { code: 'MODEL_CONTEXT_EXCEEDED' });
    const data = JSON.parse(prompt.split('\n').find(line => line.startsWith('待评数据：')).slice(5));
    const citation = [data.passages.find(p => p.source === 'answer').id];
    return { requirements: plan().requirements.map((_, i) => ({ id: `R${i + 1}`, status: 'met', evidence: citation, note: '该阶段已交付' })),
      dimensions: { readability: { score: 88, note: '清楚' }, professionalism: { score: 80, note: '总体可靠' } }, comment: '各阶段完成，继续不重复扣分', suggestions: [],
      fixedReview: { checks: ['B02', 'B03', 'B04', 'B05', 'B06', 'B07'].map(id => ({ id, status: 'met', evidence: citation, note: '已核对' })), execution: { kind: 'analysis', evidence: citation, note: '分析为主' } } };
  } });
  const service = createScoringService({ clients: { deepSeekScore: client('legacy'), qwenScore: client('qwen') }, singleDeepSeekClient: client('deepseek-flash'),
    attachmentReader: async () => ({ attachments: [], attachmentCoverage: null }), resolveArtifactUrl: async () => null });
  return { calls, service };
}
function scoringJob() {
  const f = fixture();
  return { ...f.run, question: f.entries.map(e => e.question).join('\n'), answer: f.transcript, conversationTurns: f.entries,
    run: { ...f.run.run, scoring: { rubric: { ...normalized(plan()), requirements: [{ id: 'R1', requirement: '旧首轮标准' }] } } } };
}

test('双评委共享新阶段标准，使用 Flash；整体按维度评分，阶段状态与固定审查分别保留', async () => {
  const { service, calls } = modelCalls(); const job = scoringJob(); const original = JSON.stringify(job);
  const result = await service.score(job, undefined, { conversation: true });
  assert.equal(result.scoring.inputVersion, 'conversation-stages-v1');
  assert.equal(calls.filter(c => c.isPlan).length, 1);
  assert.doesNotMatch(calls[0].prompt, /建议重量 300 g|50 元/);
  assert.equal(result.scores.deepSeekScore.model, 'deepseek-flash');
  for (const score of Object.values(result.scores)) {
    assert.equal(score.status, 'ready');
    assert.equal(score.quality.total, 84);
    assert.deepEqual(score.quality.conversationReview.stages.map(s => s.status), ['met', 'met', 'met']);
    assert.equal(score.quality.fixedReview.status, 'evaluated');
  }
  assert.equal(result.scoring.conversation.rounds.length, 5);
  assert.ok(result.markdownSyntax.sources.every(s => s.source.startsWith('round:')));
  for (const call of calls.filter(c => !c.isPlan)) {
    assert.match(call.prompt, /整体分不是聊天轮次或阶段分数的平均值/);
    assert.match(call.prompt, /未获用户明确确认/);
    assert.doesNotMatch(call.prompt, /旧首轮标准/);
  }
  assert.equal(JSON.stringify(job), original);
});

test('标准来源校验失败不退回首轮标准，模型超限不重复三次调用', async () => {
  const bad = modelCalls({ invalidPlan: true });
  const invalid = await bad.service.score(scoringJob(), undefined, { conversation: true });
  assert.ok(Object.values(invalid.scores).every(score => score.status === 'failed'));
  assert.ok(bad.calls.every(c => c.isPlan));
  const long = modelCalls({ contextError: true });
  const result = await long.service.score(scoringJob(), undefined, { conversation: true });
  assert.equal(long.calls.filter(c => !c.isPlan).length, 2);
  assert.ok(Object.values(result.scores).every(score => score.errorCode === 'MODEL_CONTEXT_EXCEEDED'));
});

test('阶段不因轮次数增加权重，未核验项保持不确定', () => {
  const rubric = normalized(plan());
  const requirements = rubric.requirements.map((r, i) => ({ ...r, status: i === 1 ? 'unclear' : 'met' }));
  assert.deepEqual(stageResults(rubric, requirements).map(r => r.status), ['met', 'unclear', 'met']);
});


test('真实评分入口传全量快照且仅保存 conversation，不覆盖首轮', async () => {
  const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');
  const f = fixture(); const stored = { ...f.run, scores: { original: true } }; const before = JSON.stringify(stored);
  const turns = [ { question: '继续', answer: '补充完成', status: 'done' } ];
  const saved = []; let received;
  const repository = { get: async () => stored, claimConversation: async () => true,
    updateConversation: async (id, attemptId, value) => saved.push(value) };
  const scoring = { version: 'evaluation-v1', pending: () => ({}), async score(job, publish, options) {
    received = { job, options }; await publish({ scores: { result: true }, scoring: { finishedAt: new Date().toISOString() } });
  } };
  const service = createUnifiedEvaluationService({ repository, scoring });
  await service.scoreConversation(stored.runId, { scope: 'user:1', key: 'conversation-test', turns });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(received.job.conversationTurns.length, 2);
  assert.match(received.job.question, /第 2 轮.*继续/);
  assert.equal(received.job.run.scoring, null);
  assert.equal(received.options.conversation, true);
  assert.equal(saved.length, 1);
  assert.equal(JSON.stringify(stored), before);
  await assert.rejects(service.scoreConversation(stored.runId, { scope: 'user:1', key: 'busy', turns: [{ status: 'running' }] }), { code: 'CONVERSATION_RUNNING' });
});

test('跨轮相同图片只发送一次，全部文件地址仍保留所属轮次', async () => {
  const f = fixture();
  for (const entry of f.entries.slice(0, 2)) entry.job.run.details.artifacts.push({ name: 'chart.png', url: `${base}/files/chart-${entry.round}.png` });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRFEAAAAASUVORK5CYII=', 'base64');
  const out = await prepareConversationInput(f.entries, { redact, attachmentReader: readScoringAttachments, loadImages: true,
    resolveArtifactUrl: async (job, index) => job.run.details.artifacts[index].url,
    readArtifact: async (job, index) => ({ filename: job.run.details.artifacts[index].name,
      body: job.run.details.artifacts[index].name.endsWith('.png') ? png : Buffer.from('mass\n300') }) });
  assert.equal(out.images.length, 1); assert.equal(out.images[0].id, 'image:1'); assert.equal(out.duplicates, 1);
  assert.deepEqual(out.input.artifactLinks.map(f => [f.id, f.round]), [['attachment:1', 1], ['attachment:2', 1], ['attachment:3', 2], ['attachment:4', 2]]);
});


test('仅有地址的 CAD 文件标为未解析，不把文件名当成内容已核验', async () => {
  const f = fixture(); f.entries[1].job.run.details.artifacts.push({ name: 'helmet.step', url: `${base}/files/helmet.step` });
  const out = await prepareConversationInput(f.entries, { redact, attachmentReader: async () => ({ attachments: [] }),
    resolveArtifactUrl: async (job, index) => job.run.details.artifacts[index].url });
  assert.equal(out.input.artifactLinks.find(f => f.filename === 'helmet.step').round, 2);
  assert.equal(out.input.attachmentCoverage.files.find(f => f.filename === 'helmet.step').state, 'unsupported');
});
