const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { createApp } = require('../src/app');
const { createMoeRepository } = require('../src/moe/repository');
const { createMoeService } = require('../src/moe/service');
const { MOE_MODEL, MOE_SERVICE, MOE_TEST_SET, decideMoe, resultOf, currentOutcome } = require('../src/moe/policy');
const { createQuestionBankService } = require('../src/question-bank/service');
const { createEvalQuestionBankRepository } = require('../src/question-bank/repository');
const { createStandardsRepository } = require('../src/standards/repository');
const { createUnifiedEvaluationRepository } = require('../src/runs/unified-evaluation.repository');
const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');
const { createScoringService } = require('../src/scoring/service');
const { CHECKS } = require('../src/scoring/delivery-review');

test('专项合格线包含等分，关键要求可另设为门槛，证据不全保留待核验', () => {
  const quality = { total: 90, taskCompletion: { requirements: [{ critical: true, status: 'partial' }] } };
  assert.equal(decideMoe(quality, { passScore: 90, requireCritical: false }), 'qualified');
  assert.equal(decideMoe(quality, { passScore: 91, requireCritical: false }), 'not_qualified');
  assert.equal(decideMoe(quality, { passScore: 90, requireCritical: true }), 'not_qualified');
  assert.equal(decideMoe({ ...quality, source: { truncated: true } }, { passScore: 90 }), 'unclear');
  assert.equal(decideMoe(quality, { passScore: null }), 'unclear');
  assert.equal(resultOf({ runId: 'run', status: 'done', executionStatus: 'done', scores: {
    qwenScore: { status: 'ready', model: 'qwen3.7-flash', quality },
  } }, { passScore: 90 }).status, 'unscored');
});

test('重读专项结果只保留同一运行同一问题的次数，复核通过后立即清除', () => {
  const quality = { total: 76, taskCompletion: { requirements: [{ id: 'R1', critical: true, status: 'partial' }] } };
  const judge = { status: 'ready', model: MOE_MODEL, quality };
  const run = { runId: 'x', status: 'done', executionStatus: 'done', scores: { qwenScore: judge, deepSeekScore: { ...judge, model: 'deepseek-chat' } } };
  const settings = { passScore: 90, requireCritical: true };
  const saved = { runId: 'x', issueId: 'R1', status: 'below', repeatCount: 3 };
  assert.equal(currentOutcome(run, settings, saved).repeatCount, 3);
  for (const old of [{ ...saved, runId: 'y' }, { ...saved, issueId: 'R2' }, { ...saved, status: 'passed' }]) {
    assert.equal(currentOutcome(run, settings, old).repeatCount, undefined);
  }
  const reviewed = currentOutcome({ ...run, review: { decision: 'passed' } }, settings, saved);
  assert.equal(reviewed.status, 'passed');
  assert.equal(reviewed.repeatCount, undefined);
  assert.deepEqual(currentOutcome(null, settings, saved), saved);
});

test('专项两家评委都参与判定：都达标才算通过，任一未达标或缺少评分都保留核验', () => {
  const quality = { total: 90, taskCompletion: { requirements: [{ id: 'R1', critical: false, status: 'met' }] }, source: {}, evaluationIssues: [] };
  const ready = (total, model = MOE_MODEL) => ({ status: 'ready', model, quality: { ...quality, total } });
  const runWith = scores => ({ runId: 'run', status: 'done', executionStatus: 'done', scores });
  const settings = { passScore: 90, requireCritical: false };
  const bothPassed = resultOf(runWith({ qwenScore: ready(90), deepSeekScore: ready(95, 'deepseek-chat') }), settings);
  assert.equal(bothPassed.status, 'passed');
  assert.equal(bothPassed.score, 90);
  const deepseekBelow = resultOf(runWith({ qwenScore: ready(95), deepSeekScore: ready(85, 'deepseek-chat') }), settings);
  assert.equal(deepseekBelow.status, 'below');
  assert.equal(deepseekBelow.score, 85);
  assert.equal(deepseekBelow.cause, 'score');
  assert.equal(deepseekBelow.passScore, 90);
  assert.match(deepseekBelow.reason, /^DeepSeek：/);
  assert.equal(resultOf(runWith({ qwenScore: ready(95) }), settings).status, 'unscored');
  const legacy = resultOf(runWith({ qwenScore: ready(95), deepSeekScore: { status: 'skipped', error: 'MOE 专项使用千问评分' } }), settings);
  assert.equal(legacy.status, 'passed');
  assert.equal(decideMoe({ total: 95, criteria: [{ category: 'required', status: 'missing', name: '关键准则' }] }, settings), 'not_qualified');
  assert.equal(decideMoe({ total: 95, criteriaIncomplete: true, criteria: [{ category: 'required', status: 'unclear', name: '关键准则' }] }, settings), 'qualified');
  const missingQuality = { ...quality, total: 95, criteria: [{ category: 'required', status: 'missing', name: '关键准则' }] };
  const missingCriterion = resultOf(runWith({ qwenScore: { status: 'ready', model: MOE_MODEL, quality: missingQuality }, deepSeekScore: { status: 'ready', model: 'deepseek-chat', quality: missingQuality } }), settings);
  assert.equal(missingCriterion.status, 'below');
  assert.equal(missingCriterion.cause, 'criteria');
  assert.match(missingCriterion.reason, /关键准则缺失：关键准则/);
  const criticalQuality = { ...quality, total: 95, taskCompletion: { requirements: [{ id: 'R1', critical: true, status: 'partial', note: '主源码未展示' }] } };
  const criticalBelow = resultOf(runWith({ qwenScore: { status: 'ready', model: MOE_MODEL, quality: criticalQuality }, deepSeekScore: { status: 'ready', model: 'deepseek-chat', quality: criticalQuality } }), { passScore: 90, requireCritical: true });
  assert.equal(criticalBelow.status, 'below');
  assert.equal(criticalBelow.cause, 'critical');
  assert.equal(decideMoe({ total: 95, evaluationIssues: [{ code: 'EVIDENCE_INVALID' }] }, settings), 'qualified');
  const warned = resultOf(runWith({ qwenScore: { ...ready(95), reviewReasons: [{ code: 'ROUND_STATUS_DISAGREEMENT' }] }, deepSeekScore: ready(95, 'deepseek-chat') }), settings);
  assert.equal(warned.status, 'passed');
  assert.equal(warned.needsReview, true);
  const reviewedPass = resultOf({ ...runWith({ qwenScore: ready(85), deepSeekScore: ready(85, 'deepseek-chat') }), review: { decision: 'passed', note: '人工确认' } }, settings);
  assert.equal(reviewedPass.status, 'passed');
  assert.equal(reviewedPass.needsReview, false);
  assert.equal(reviewedPass.reviewDecision, 'passed');
  const reviewedBelow = resultOf({ ...runWith({ qwenScore: ready(95), deepSeekScore: ready(95, 'deepseek-chat') }), review: { decision: 'below' } }, settings);
  assert.equal(reviewedBelow.status, 'below');
  assert.equal(reviewedBelow.cause, 'review');
  assert.equal(reviewedBelow.reviewDecision, 'below');
});

test('文档导入：先校验题面和准则来源，再导入题目并保存待确认标准', async () => {
  const documentText = `案例一 热仿真\n平台执行提示词：请计算温度并给出验证数据。\n平台验收标准：温度误差不超过 1 度，需提交解析对照。\n${'补充说明。'.repeat(50)}`;
  const question = '请计算温度并给出验证数据。';
  const standard = {
    domain: '芯片封装', taskType: '热仿真',
    explicitRequirements: [{ requirement: '给出验证数据', critical: true, source: '验证数据' }],
    evaluationCriteria: [{ name: '温度误差', category: 'required', description: '温度误差不超过 1 度', howToJudge: '提交解析对照', source: '温度误差不超过 1 度', points: 100 }],
    missingInformation: [],
  };
  const saved = [];
  const moe = createMoeService({
    repository: { async ready() { return true; } },
    questionBank: { async import({ items }) { return { items: items.map((item, index) => ({ id: `q${index + 1}`, datasetVersion: 'v1', ...item })) }; } },
    evaluations: {}, getServiceState: async () => ({ addresses: {} }), scoringAvailable: () => true,
    standards: { async save(input, actor, options) { saved.push({ input, actor, options }); return { id: 's1', state: 'draft' }; } },
    standardsService: { async extractDocument() { throw new Error('不应再次调用模型'); } },
  });
  const result = await moe.importDocument({
    filename: 'cases.txt', content: Buffer.from(documentText).toString('base64'), model: 'deepseek-chat',
    items: [{ domainKey: 'chip-packaging', question, standard }],
  }, 'admin');
  assert.equal(result.items.length, 1);
  assert.equal(result.standards.length, 1);
  assert.equal(result.failures, undefined);
  assert.equal(saved[0].input.content.evaluationCriteria[0].points, 100);
  assert.equal(saved[0].input.content.domain, '芯片封装');
  assert.equal(saved[0].actor, 'admin');
  assert.match(saved[0].options.reference, /温度误差不超过 1 度/);
});

// PGLITE_PACKAGE 指向隔离安装的库。测试不连接共享数据库或模型服务。
test('专项上传、评分、夜间重试、版本快照与权限贯通', { skip: !process.env.PGLITE_PACKAGE, timeout: 30000 }, async t => {
  const { PGlite } = require(process.env.PGLITE_PACKAGE);
  const root = mkdtempSync(path.join(tmpdir(), 'science-moe-pglite-'));
  const bootstrap = new PGlite(root);
  await bootstrap.exec('CREATE DATABASE science_evaluation');
  await bootstrap.close();
  const db = new PGlite(root, { database: 'science_evaluation' });
  t.after(async () => { await db.close(); rmSync(root, { recursive: true, force: true }); });
  await db.exec(`CREATE TABLE auth_users (id text PRIMARY KEY,username text NOT NULL UNIQUE);
    INSERT INTO auth_users VALUES ('admin','admin'),('colleague','colleague');
    CREATE TABLE eval_questions (id text NOT NULL, layer text NOT NULL, service_key text, source_type text NOT NULL,
      question text NOT NULL, fingerprint text, criteria jsonb, criteria_version text, dataset_version text NOT NULL,
      status text NOT NULL DEFAULT 'active', retired_reason text, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id,dataset_version));`);
  const migrations = ['002_question_domains.sql', '003_evaluation_runs.sql', '009_question_standards.sql', '011_run_ownership.sql', '015_question_test_sets.sql'];
  for (const name of migrations) await db.exec(readFileSync(path.join(__dirname, '../migrations', name), 'utf8'));
  const query = async (sql, args = []) => {
    const result = await db.query(sql, args);
    return { ...result, rowCount: result.rowCount ?? result.affectedRows };
  };
  // PGlite 使用一条连接。让每个事务独占连接，避免并发模拟把其它请求写进同一事务。
  let tail = Promise.resolve();
  async function connect() {
    const previous = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    await previous;
    return { query, release };
  }
  const pool = { connect, async query(sql, args) {
    const client = await connect();
    try { return await client.query(sql, args); } finally { client.release(); }
  } };
  const questions = createEvalQuestionBankRepository({ pool });
  const questionBank = createQuestionBankService(questions);
  const standards = createStandardsRepository({ pool, questions });
  const repository = createMoeRepository(pool);
  assert.equal(await repository.ready(), false);
  const migration = readFileSync(path.join(__dirname, '../migrations/019_moe_evaluation.sql'), 'utf8');
  await db.exec(migration);
  await db.exec(migration);
  assert.equal(await repository.ready(), true);

  const grounding = '请给出温度验证结果';
  const firstQuestion = `案例甲。${grounding}。${'使用给定边界、检查能量平衡。'.repeat(50)}`;
  const secondQuestion = `案例乙。${grounding}并提供收敛数据。`;
  const thirdQuestion = `案例丙。${grounding}并说明单位。`;
  const newQuestion = `案例丁。${grounding}并提供图表。`;
  const checks = [];
  const calls = new Map();
  let holdAnswer = null;
  const evaluator = { serviceAddress: 'ws://physics-moe.example.test/start', scoreMode: 'none', async startQuestionRun({ question }, { onText }) {
    const attempt = (calls.get(question) || 0) + 1;
    calls.set(question, attempt);
    const answer = question === thirdQuestion && attempt === 1 ? '这次模型请求不可用' : question === secondQuestion && attempt < 3 ? '温度计算到 38 °C，尚缺收敛数据。' : '已验证温度为 38 °C，并附校核数据。';
    onText(answer);
    return { run: { id: randomUUID() }, completion: holdAnswer?.question === question ? holdAnswer.promise : Promise.resolve({ status: 'done' }) };
  } };
  const judgeReply = async prompt => {
    const standard = JSON.parse(prompt.split('\n').find(line => line.startsWith('冻结清单：')).slice('冻结清单：'.length));
    checks.push(standard);
    const data = JSON.parse(prompt.split('\n').find(line => line.startsWith('待评数据：')).slice('待评数据：'.length));
    const passage = data.passages.find(item => item.source === 'answer');
    if (passage.text.includes('不可用')) throw new Error('模拟模型限流');
    const below = passage.text.includes('尚缺');
    // 两条评分路径使用相同的模拟百分制分数，逐条准则按分值比例分摊。
    const score = below ? 87 : 93;
    const dimension = { score, note: '已核对计算结果', evidence: [passage.id] };
    const criteria = Array.isArray(standard.criteria) ? standard.criteria.map(item => ({
      id: item.id, status: below ? 'partial' : 'met',
      score: Math.round(item.points * score / 10) / 10,
      note: below ? '需提供收敛数据' : '验证结果齐全', evidence: [passage.id],
    })) : null;
    return { ...(criteria ? { criteria } : { dimensions: { readability: dimension, professionalism: dimension } }), requirements: [{ id: 'R1', status: below ? 'partial' : 'met', evidence: [passage.id], note: below ? '需提供收敛数据' : '验证结果齐全' }],
      deliveryReview: { status: below ? 'partial' : 'delivered', evidence: [passage.id], note: '按答卷核对' },
      experienceChecks: Object.keys(CHECKS).map(id => ({ id, status: 'unclear', note: '本例无过程记录' })),
      gaps: below ? ['缺少收敛数据'] : [], suggestions: [below ? '提供至少两级网格的收敛数据' : '注明测量精度'], comment: '隔离测试评分' };
  };
  const moeClient = { model: MOE_MODEL, isConfigured: () => true, callJson: judgeReply };
  const deepSeekClient = { model: 'deepseek-chat', isConfigured: () => true, callJson: judgeReply };
  const scoring = createScoringService({ clients: { deepSeekScore: deepSeekClient }, moeClient });
  const evaluations = createUnifiedEvaluationService({ scoring, evaluators: { [MOE_SERVICE]: evaluator }, repository: createUnifiedEvaluationRepository({ pgPool: pool }) });
  // Physics MoE 已接入新建测评直接提问；专项运行仍必须带 moe 快照。
  assert.deepEqual(await evaluations.availableServices(), ['physics-moe']);
  await assert.rejects(evaluations.start({ serviceKey: MOE_SERVICE, question: secondQuestion }), { code: 'UNIFIED_EVAL_SERVICE_INVALID' });
  let clock = new Date('2026-12-01T13:59:59Z');
  const backgroundErrors = [];
  const moe = createMoeService({ repository, questionBank, evaluations, getServiceState: async () => ({ addresses: { [MOE_SERVICE]: evaluator.serviceAddress } }),
    scoringAvailable: () => true, now: () => clock, automatic: true, recover: true, onError: reason => backgroundErrors.push(reason) });

  const origin = 'http://localhost';
  const authService = { async authenticate(token) {
    if (!token) throw Object.assign(new Error('请登录'), { status: 401 });
    return { id: token, username: token, permissions: ['team-services:read', ...(token === 'reader' ? [] : ['team-services:write'])] };
  } };
  const server = createApp({ token: 'x'.repeat(32), authService, moe, questionBankWriteEnabled: true, runWriteEnabled: true, publicOrigin: origin });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}/api/evaluation/unified/moe`;
  const request = (user, route = '', body, key = 'test-manual', site = origin) => fetch(endpoint + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { cookie: `evaluation_session=${user}`, origin: site, 'content-type': 'application/json', 'idempotency-key': key },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const upload = { items: [firstQuestion, secondQuestion, thirdQuestion, newQuestion].map(question => ({ question, domainKey: 'chip-packaging' })) };
  assert.equal((await request('reader', '/import', upload)).status, 403);
  assert.equal((await request('colleague', '/import', upload, 'test', 'http://other.test')).status, 403);
  assert.equal((await request('colleague', '/import', upload)).status, 403);
  const imported = await request('admin', '/import', upload);
  assert.equal(imported.status, 201);
  const { items } = await imported.json();
  const pendingStandards = await (await request('admin')).json();
  assert.equal(pendingStandards.awaitingStandards, 4);
  assert.ok(items.some(item => item.id === pendingStandards.nextStandard.questionId));
  assert.deepEqual(pendingStandards.queueBreakdown, { first: 0, retry: 0 });
  assert.ok(items.every(item => item.testSet === MOE_TEST_SET));
  assert.equal(items[0].question, firstQuestion);
  assert.ok(firstQuestion.length > 500);
  assert.equal((await questionBank.testSets()).items[0].count, 4);
  assert.equal((await request('admin', '/batches', {})).status, 409);
  assert.equal((await request('colleague', '/batches', {})).status, 403);
  const target = { questionId: items[0].id, datasetVersion: items[0].datasetVersion };
  assert.equal((await request('admin', '/single-runs', target)).status, 409);
  assert.equal((await request('colleague', '/single-runs', target)).status, 403);
  assert.equal((await request('reader', '/single-runs', target)).status, 403);
  assert.equal((await request('admin', '/single-runs', target, 'test', 'http://other.test')).status, 403);
  assert.equal((await request('admin', '/single-runs', {})).status, 400);
  assert.equal((await request('admin', '/single-runs', { ...target, datasetVersion: 'unknown' })).status, 404);

  async function confirm(item, instruction = '核对输出是否给出有效验证温度', taskType = '热仿真验证') {
    const standard = await standards.save({ questionId: item.id, datasetVersion: item.datasetVersion, question: item.question, content: {
      domain: '芯片封装', taskType, explicitRequirements: [{ requirement: grounding, source: grounding, critical: true }],
      evaluationCriteria: [{ name: '温度验证', category: 'required', description: instruction, howToJudge: '检查答卷中的摄氏温度数值', source: grounding }], missingInformation: [],
    } }, 'admin');
    await standards.confirm(standard.id, 'admin');
    return standard.id;
  }
  for (const item of items.slice(0, 3)) await confirm(item);
  assert.equal((await (await request('admin')).json()).queued, 3);
  const settings = { version: 0, config: { nightly: true, time: '22:00', passScore: 90, requireCritical: true } };
  assert.equal((await request('colleague', '/settings', settings)).status, 403);
  assert.equal((await request('admin', '/settings', settings)).status, 200);
  await moe.tick();
  assert.equal((await repository.listBatches(1, 'admin')).items.length, 0);

  async function finished(id) {
    for (let i = 0; i < 120; i++) {
      await moe.tick();
      const detail = await moe.detail(id, 'admin');
      if (detail.state === 'completed') return detail;
      await delay(10);
    }
    assert.fail(JSON.stringify({ backgroundErrors, detail: await moe.detail(id, 'admin') }));
  }
  const created = await request('admin', '/batches', {});
  assert.equal(created.status, 202);
  const { batchId } = await created.json();
  assert.equal((await (await request('admin', '/batches', {})).json()).batchId, batchId);
  assert.equal((await request('colleague', `/batches/${batchId}`)).status, 404);
  const first = await finished(batchId);
  if (first.counts.passed === 0) {
    for (const { outcome } of first.items) {
      const saved = outcome.runId && await evaluations.get(outcome.runId);
      const score = saved?.scores?.qwenScore;
      t.diagnostic(JSON.stringify({ outcome, calls: checks.length, state: score?.status, rounds: score?.rounds?.map(round => ({ status: round.status, error: round.error, issues: round.quality?.evaluationIssues })) }));
    }
  }
  assert.deepEqual(first.counts, { total: 3, new: 3, retry: 0, passed: 1, below: 1, failed: 0, unscored: 1, pending: 0, cancelled: 0 });
  const nextRound = await (await request('admin')).json();
  assert.deepEqual(nextRound.queueBreakdown, { first: 0, retry: 2 });
  assert.equal(nextRound.awaitingStandards, 1);
  assert.equal(nextRound.questions.filter(item => item.selection === 'retry').length, 2);
  const privateView = await (await request('colleague')).json();
  assert.equal(privateView.queueBreakdown, null);
  assert.ok(privateView.questions.filter(item => item.standardId).every(item => item.outcome === null && item.selection === null));
  assert.equal(calls.get(firstQuestion), 1);
  const firstRun = await evaluations.get(first.items.find(item => item.question === firstQuestion).outcome.runId);
  assert.equal(firstRun.question, firstQuestion);
  const firstItem = first.items.find(item => item.questionId === firstRun.questionId);
  assert.ok(firstRun.startedAt && firstRun.finishedAt);
  // PostgreSQL 的 JSON 时间戳使用 +00:00，运行详情使用 Z。逐字段核对同一毫秒。
  const nextItem = nextRound.questions.find(item => item.questionId === firstRun.questionId);
  const stored = firstItem.outcome.timing;
  const returned = nextItem.outcome.timing;
  assert.deepEqual(Object.keys(returned).sort(), ['finishedAt', 'startedAt']);
  for (const field of ['startedAt', 'finishedAt']) {
    assert.equal(stored[field].toISOString(), firstRun[field]);
    assert.equal(typeof returned[field], 'string');
    assert.equal(new Date(returned[field]).toISOString(), firstRun[field]);
  }
  assert.equal(firstRun.serviceKey, 'physics-moe');
  assert.equal(firstRun.scores.qwenScore.model, MOE_MODEL);
  assert.equal(firstRun.scores.qwenScore.rounds.length, 3);
  assert.equal(firstRun.scores.deepSeekScore.status, 'ready');
  assert.equal(firstRun.scores.deepSeekScore.model, 'deepseek-chat');
  assert.ok(checks.some(rubric => rubric.criteria[0].howToJudge === '检查答卷中的摄氏温度数值'));

  async function nightly(time) {
    clock = new Date(time);
    await moe.tick();
    const batch = (await repository.listBatches(1, 'admin')).items[0];
    assert.equal(batch.trigger, 'nightly');
    return finished(batch.id);
  }
  await confirm(items[3]);
  const otherPage = await (await request('admin', '?page=2')).json();
  assert.equal(otherPage.questions.length, 0);
  assert.deepEqual(otherPage.queueBreakdown, { first: 1, retry: 2 });
  const second = await nightly('2026-12-01T14:00:00Z');
  assert.equal(second.counts.new, 1);
  assert.equal(second.counts.retry, 2);
  assert.equal(second.counts.passed, 2);
  const repeated = second.items.find(item => item.question === secondQuestion);
  assert.equal(repeated.previousScore, 87);
  assert.equal(repeated.outcome.repeatCount, 2);
  assert.equal((await request('colleague', `/batches/${second.id}`)).status, 200);
  await moe.tick();
  assert.equal((await repository.listBatches(1, 'admin')).items.length, 2);
  const third = await nightly('2026-12-02T14:30:00Z');
  assert.equal(third.items.length, 1);
  assert.equal(third.items[0].question, secondQuestion);
  assert.equal(third.items[0].outcome.status, 'passed');
  const newStandard = await confirm(items[0], '同时审阅环境温度和单位', '环境温度验证');
  const fourth = await nightly('2026-12-03T14:00:00Z');
  assert.deepEqual(fourth.items.map(item => item.standardId), [newStandard]);
  assert.equal(fourth.items[0].reason, 'new');
  const archived = await moe.detail(batchId, 'admin');
  assert.equal(archived.counts.below, 1);
  assert.equal(archived.items.find(item => item.questionId === items[0].id).taskType, '热仿真验证');
  assert.equal(fourth.items[0].taskType, '环境温度验证');
  const bank = await questions.listQuestionsPaged({ testSet: MOE_TEST_SET });
  assert.equal(bank.items.find(item => item.id === items[0].id).taskType, '环境温度验证');
  const topicSearch = await questions.listQuestionsPaged({ search: '环境温度验证' });
  assert.deepEqual(topicSearch.items.map(item => item.id), [items[0].id]);
  assert.deepEqual([firstQuestion, secondQuestion, thirdQuestion, newQuestion].map(question => calls.get(question)), [2, 3, 2, 1]);
  assert.deepEqual(backgroundErrors, []);

  await t.test('单独作答、双击去重、未设线评分和整轮选题', async () => {
    const setThreshold = async (version, passScore) => {
      const response = await request('admin', '/settings', { version, config: { ...settings.config, nightly: false, passScore } });
      assert.equal(response.status, 200);
    };
    async function finishedSingle(id) {
      for (let i = 0; i < 160; i++) {
        const records = (await (await request('admin', '?history=all')).json()).records.items;
        const row = records.find(record => record.id === id);
        if (row && !['running', 'queued', 'scoring'].includes(row.outcome.status)) return row;
        await delay(10);
      }
      assert.fail('单题测评未完成');
    }
    await setThreshold(1, null);
    const batchCount = (await repository.listBatches(1, 'admin')).items.length;
    holdAnswer = { question: firstQuestion, ...Promise.withResolvers() };
    const startSingle = (key, item = target) => request('admin', '/single-runs', item, key);
    const [a, b] = await Promise.all([startSingle('single-A'), startSingle('single-A')]);
    assert.deepEqual([a.status, b.status].sort(), [200, 202]);
    const { runId } = await a.json();
    assert.equal((await b.json()).runId, runId);
    assert.equal((await startSingle('single-B')).status, 409);
    assert.equal((await startSingle('single-A', { ...target, questionId: items[1].id })).status, 409);
    const inFlight = await (await request('admin')).json();
    assert.equal(inFlight.active, null);
    assert.equal(inFlight.runningSingles, 1);
    assert.equal(inFlight.questions.find(item => item.questionId === target.questionId).selection, 'in_progress');
    assert.equal(inFlight.questions.find(item => item.questionId === target.questionId).outcome.timing.finishedAt, null);
    assert.equal((await repository.listBatches(1, 'admin')).items.length, batchCount);
    assert.deepEqual([firstQuestion, secondQuestion, thirdQuestion, newQuestion].map(q => calls.get(q)), [3, 3, 2, 1]);
    const colleague = await (await request('colleague', '?history=all')).json();
    assert.ok(!colleague.records.items.some(item => item.id === runId));
    assert.equal(colleague.questions.find(item => item.questionId === target.questionId).outcome, null);

    await setThreshold(2, 95);
    const round = await (await request('admin', '/batches', {}, 'during-single')).json();
    const detail = await moe.detail(round.batchId, 'admin');
    assert.equal(detail.items.length, 3);
    assert.ok(detail.items.every(item => item.questionId !== target.questionId));
    holdAnswer.resolve({ status: 'done' });
    holdAnswer = null;
    const scored = await finishedSingle(runId);
    assert.equal(scored.outcome.status, 'scored');
    assert.equal(scored.outcome.score, 93);
    const saved = await evaluations.get(runId);
    assert.ok(saved.startedAt && saved.finishedAt);
    assert.equal(Date.parse(scored.outcome.timing.startedAt), Date.parse(saved.startedAt));
    assert.equal(Date.parse(scored.outcome.timing.finishedAt), Date.parse(saved.finishedAt));
    assert.equal(saved.batchId, null);
    assert.equal(saved.run.moe.standardId, newStandard);
    assert.equal(saved.scores.qwenScore.quality.qualification.passScore, null);
    await finished(round.batchId);

    const measured = await startSingle('single-C');
    assert.equal(measured.status, 202);
    const measuredId = (await measured.json()).runId;
    assert.equal((await finishedSingle(measuredId)).outcome.status, 'below');
    const latest = (await (await request('admin')).json()).questions.find(item => item.questionId === target.questionId);
    assert.equal(latest.selection, 'retry');
    assert.equal(latest.outcome.runId, measuredId);
    assert.ok(Date.parse(latest.outcome.timing.finishedAt) >= Date.parse(latest.outcome.timing.startedAt));
    await setThreshold(3, 90);
    assert.equal((await (await request('admin')).json()).questions.find(item => item.questionId === target.questionId).selection, 'passed');
    const recheck = await startSingle('single-D');
    assert.equal(recheck.status, 202);
    const recheckId = (await recheck.json()).runId;
    assert.equal((await finishedSingle(recheckId)).outcome.status, 'passed');
    assert.equal((await (await startSingle('single-A')).json()).runId, runId);

    // 模拟评分进程中断，超时后题库和运行详情应允许继续测这道题。
    await pool.query(`UPDATE public.unified_evaluation_runs SET status='scoring',
      run=jsonb_set(run,'{scoring}',jsonb_build_object('expiresAt',now() - interval '1 minute')),
      scores='{"qwenScore":{"status":"pending"}}'::jsonb WHERE id=$1`, [recheckId]);
    const interrupted = (await (await request('admin')).json()).questions.find(item => item.questionId === target.questionId);
    assert.equal(interrupted.selection, 'retry');
    assert.match(interrupted.outcome.reason, /超时/u);
    const next = await startSingle('after-expired-scoring');
    assert.equal(next.status, 202);
    assert.equal((await finishedSingle((await next.json()).runId)).outcome.status, 'passed');
  });

  for (const legacySchema of [
    'ALTER TABLE public.eval_questions RENAME COLUMN test_set TO previous_test_set',
    'ALTER TABLE public.evaluation_question_standards RENAME TO previous_standards',
  ]) {
    await db.exec(legacySchema);
    const legacyBank = await questions.listQuestionsPaged({ sourceType: 'fixed', search: '案例乙' });
    assert.deepEqual(legacyBank.items.map(item => item.id), [items[1].id]);
  }
});
