const test = require('node:test');
const assert = require('node:assert/strict');
const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');
const { buildScenarioRubric, canonicalRoundQuestion } = require('../src/scoring/scenario');
const tick = () => new Promise(resolve => setImmediate(resolve));
const plan = { version: 1, title: '两轮代码分析场景', goal: '先分析需求，再编写校核脚本完成验证。', teamKeys: ['code'], rounds: [
  { round: 1, question: '请分析给定温度条件并整理约束。', teamKeys: ['code'], inputs: [{ kind: 'inline', description: '温度', content: '温度 35°C。' }], deliverable: '温度约束表', acceptance: ['包含温度和单位'] },
  { round: 2, question: '根据温度条件编写并运行校核脚本。', teamKeys: ['code'], inputs: [{ kind: 'previous', fromRound: 1, description: '使用上一轮温度约束' }], deliverable: '校核脚本与结果', acceptance: ['有实际运行结果'] },
] };

function fixture() {
  const rows = new Map(); const calls = [];
  const repository = {
    async findIdempotent() { return null; },
    async createIdempotent(job) { rows.set(job.runId, structuredClone(job)); return { created: true, runId: job.runId }; },
    async save(job) { rows.set(job.runId, structuredClone(job)); },
    async get(id) { return structuredClone(rows.get(id)); },
    async claimScoring() { throw Error('场景题不应调用单轮评分租约'); },
    async claimConversation(id, previousId, conversation) {
      const row = rows.get(id);
      if ((row.run.conversation?.scoring?.attemptId || null) !== previousId) return false;
      row.run.conversation = structuredClone(conversation); row.scores = structuredClone(conversation.scores); return true;
    },
    async updateConversation(id, attemptId, conversation) {
      const row = rows.get(id);
      if (row.run.conversation.scoring.attemptId !== attemptId) return false;
      row.run.conversation = structuredClone(conversation); row.scores = structuredClone(conversation.scores); return true;
    },
  };
  const scoring = { version: 'evaluation-v1', pending: () => ({ deepSeekScore: { status: 'pending' } }), async score(job, publish, options) {
    calls.push({ job, options });
    const rubric = buildScenarioRubric({ job, entries: job.conversationTurns, scope: 'conversation', conversationVersion: 'conversation-stages-v1' });
    await publish({ scores: { deepSeekScore: { status: 'ready', quality: { total: 82 } } },
      scoring: { attemptId: options.attemptId || 'auto-scenario', finishedAt: new Date().toISOString(), rubric }, markdownSyntax: { status: 'passed' } });
  } };
  const evaluator = { serviceAdapterKey: 'alpha-web', async startQuestionRun(body, { onText }) {
    onText('温度为 35°C，已列出约束。'); return { run: { id: 'native' }, completion: Promise.resolve({ status: 'done' }) };
  } };
  const service = createUnifiedEvaluationService({ repository, scoring, evaluators: { 'alpha-web-material': evaluator }, getServiceKeys: () => ['alpha-web-material'],
    resolveQuestion: async () => ({ question: canonicalRoundQuestion(plan.rounds[0]), scenario: { plan } }) });
  return { rows, calls, repository, scoring, service };
}

test('场景首轮自动评分只写多轮结果，重启读取和首轮多轮重评均可用', async () => {
  const f = fixture();
  const started = await f.service.createRun({ serviceKey: 'alpha-web-material', question: canonicalRoundQuestion(plan.rounds[0]), questionId: 'scenario-test', datasetVersion: 'scenario-v1', sourceType: 'scenario' }, { scope: 'evaluation-user:test', key: 'start-scene' });
  for (let i = 0; i < 30 && !f.rows.get(started.runId)?.run?.conversation?.scoring?.finishedAt; i++) await tick();
  await tick();
  const saved = await f.repository.get(started.runId);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].options.conversation, true);
  assert.equal(f.calls[0].job.conversationTurns.length, 1);
  assert.equal(saved.run.scoring, null);
  assert.equal(saved.run.conversation.scoring.rubric.scenario.resultScope, 'partial');
  assert.deepEqual(saved.run.conversation.scoring.rubric.scenario.assessedRounds, [1]);
  assert.deepEqual(saved.scores, saved.run.conversation.scores);
  const fresh = createUnifiedEvaluationService({ repository: f.repository, scoring: f.scoring });
  assert.deepEqual((await fresh.get(started.runId)).run.conversation, saved.run.conversation);
  await assert.rejects(fresh.rescore(started.runId, { scope: 'evaluation-user:test', key: 'wrong-single' }), { code: 'SCENARIO_CONVERSATION_ONLY' });
  await fresh.scoreConversation(started.runId, { scope: 'evaluation-user:test', key: 'one-round', turns: [] });
  await tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].job.conversationTurns.length, 1);
  await fresh.scoreConversation(started.runId, { scope: 'evaluation-user:test', key: 'whole-scene', turns: [{ question: canonicalRoundQuestion(plan.rounds[1]), answer: '校核脚本已运行', status: 'done' }] });
  await tick();
  const full = await f.repository.get(started.runId);
  assert.equal(full.run.conversation.scoring.rubric.scenario.resultScope, 'overall');
  assert.deepEqual(full.run.conversation.scoring.rubric.scenario.completedRounds, [1, 2]);
  assert.equal(full.run.scoring, null);
});

test('普通题仍不能只用首轮调用多轮评分', async () => {
  const f = fixture();
  f.rows.set('normal', { runId: 'normal', question: '普通题', answer: '普通回答', status: 'done', run: { status: 'done' } });
  await assert.rejects(f.service.scoreConversation('normal', { scope: 'evaluation-user:test', key: 'normal', turns: [] }), { code: 'CONVERSATION_EMPTY' });
  assert.equal(f.calls.length, 0);
});

test('全部发送但最后轮失败仍是阶段结果；澄清不增加计划已测轮次', () => {
  const job = { run: { status: 'done', scenario: { plan } } };
  const entries = [
    { round: 1, question: canonicalRoundQuestion(plan.rounds[0]), status: 'done' },
    { round: 2, question: '继续', status: 'done' },
    { round: 3, question: canonicalRoundQuestion(plan.rounds[1]), status: 'failed' },
  ];
  const score = () => buildScenarioRubric({ job, scope: 'conversation', entries, conversationVersion: 'conversation-stages-v1' }).scenario;
  assert.deepEqual(score().assessedRounds, [1, 2]);
  assert.deepEqual(score().completedRounds, [1]);
  assert.equal(score().resultScope, 'partial');
  entries[2].status = 'done';
  assert.equal(score().resultScope, 'overall');
});

test('场景接口只开放多轮评分权限，单轮账号不可调用', async t => {
  const { createApp } = require('../src/app');
  const runId = '11111111-2222-4333-8444-555555555555';
  const run = { runId, serviceKey: 'advanced_research', origin: 'manual', status: 'done', questionSourceType: 'scenario', run: { status: 'done', scenario: { plan } } };
  let called = 0;
  const server = createApp({ token: 'x'.repeat(32), publicOrigin: 'http://localhost', runWriteEnabled: true,
    authService: { authenticate: async token => ({ id: 'member', username: 'member', permissions: ['team-services:read', 'team-services:write'],
      evaluationAccess: { mode: token, serviceKeys: ['advanced_research'], allowManualBatch: false } }) },
    evaluations: { get: async () => run, assertRunAccess: async () => ({ owned: true }), scoringEnabled: true,
      availableServices: async () => ['advanced_research'], scoreConversation: async () => { called++; return { runId }; } },
    researchTurns: { available: async () => true, get: async () => [] },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/evaluation/unified/runs/${runId}`;
  const headers = mode => ({ cookie: `evaluation_session=${mode}`, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': 'scenario-http' });
  for (const mode of ['single', 'multi']) {
    const detail = await (await fetch(url, { headers: headers(mode) })).json();
    assert.equal(detail.canRescore, false);
    assert.equal(detail.canScoreConversation, mode === 'multi');
    const result = await fetch(`${url}/conversation-score`, { method: 'POST', headers: headers(mode), body: '{}' });
    assert.equal(result.status, mode === 'multi' ? 202 : 403);
  }
  assert.equal(called, 1);
});

test('分享保留阶段范围但不暴露完整场景输入计划', async () => {
  const { createRunSharing } = require('../src/runs/sharing');
  const row = { run_id: 'scene', question_source_type: 'scenario', question: canonicalRoundQuestion(plan.rounds[0]), answer: '回答', status: 'done', service_key: 'advanced_research', scores: {},
    expires_at: '2099-01-01', started_at: '2026-12-11', finished_at: '2026-12-11',
    run: { status: 'done', scenario: { plan }, conversation: { scores: {}, scoring: { version: 'evaluation-v1',
      rubric: { scenario: { version: 'scenario-acceptance-v1', totalRounds: 2, assessedRounds: [1], unassessedRounds: [2], completedRounds: [1], resultScope: 'partial' }, requirements: [] },
      conversation: { rounds: [{ round: 1, question: '问题', status: 'done' }] } } } } };
  const pool = { async query(sql) { return { rows: sql.includes('current_database()') ? [{ name: 'science_evaluation' }] : sql.includes('JOIN public.unified_evaluation_runs') ? [row] : [] }; } };
  const shared = await createRunSharing(pool).read('fixture');
  assert.equal(shared.questionSourceType, 'scenario');
  assert.deepEqual(shared.scenario, { totalRounds: 2 });
  assert.equal(shared.conversation.scoring.rubric.scenario.resultScope, 'partial');
  assert.deepEqual(shared.conversation.scoring.rubric.scenario.assessedRounds, [1]);
  assert.equal(shared.conversation.scoring.conversation.rounds.length, 1);
  assert.equal(shared.scenario.plan, undefined);
});
