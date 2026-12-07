const assert = require('node:assert/strict');
const { test } = require('node:test');
const { WebSocketServer } = require('ws');
const { createSelfIterationEvaluator } = require('../src/runs/self-iteration-evaluator');
const { localScoringAllowed } = require('../src/runs/local-evaluation');
const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');

async function run(t, sendFrames) {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => upstream.once('listening', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  let request;
  upstream.on('connection', socket => socket.once('message', raw => {
    request = JSON.parse(raw);
    sendFrames(frame => socket.send(JSON.stringify(frame)), request.taskid, () => socket.close());
  }));
  const evaluator = createSelfIterationEvaluator(`ws://127.0.0.1:${upstream.address().port}/start`);
  let answer = '';
  const started = await evaluator.startQuestionRun({ question: '回算剪切模量' }, {
    onText: delta => { answer += delta; }, onTextReset: () => { answer = ''; },
  });
  const completion = await started.completion;
  assert.deepEqual(request, { idea: '回算剪切模量', taskid: started.run.id, user_name: 'science-evaluation', file_metadata: [] });
  return { ...completion, answer };
}

test('仅采纳本任务的成功终态，持续读取进度并替换最终正文', async t => {
  const result = await run(t, (send, taskid) => {
    send({ type: 'progress', taskid, status: 'QUEUED', stage: 'DATA_INPUTS_READING', timeout_seconds: 2700, error: '进度提示', content: '中间报告' });
    send({ type: 'turn_complete', status: 'SUCCEEDED', content: '无所属任务' });
    send({ type: 'turn_complete', taskid: 'other', status: 'FAILED', content: '其他任务' });
    send({ type: 'turn_complete', taskid, status: 'SUCCEEDED', content: '最终报告' });
  });
  assert.equal(result.status, 'done');
  assert.equal(result.answer, '最终报告');
  assert.deepEqual(result.details.result, { type: 'turn_complete', status: 'SUCCEEDED', finalContentAvailable: true });
  assert.equal(result.details.selfIterationProgress.timeoutSeconds, 2700);
});

test('有完整失败报告仍须判失败', async t => {
  const result = await run(t, (send, taskid) => send({ type: 'turn_complete', taskid, status: 'FAILED', error: null, content: '模型不兼容' }));
  assert.equal(result.status, 'error');
  assert.equal(result.details.result.status, 'FAILED');
  assert.equal(result.answer, '模型不兼容');
});

test('途中断开不冒充真实终态', async t => {
  const result = await run(t, (send, taskid, close) => {
    send({ type: 'progress', taskid, status: 'SUCCEEDED', content: '阶段产物' });
    close();
  });
  assert.equal(result.status, 'error');
  assert.equal(result.details.result, null);
});

test('成功终态缺少最终正文时保留上游状态，提示交付缺失', async t => {
  const result = await run(t, (send, taskid) => {
    send({ type: 'progress', taskid, content: '阶段产物' });
    send({ type: 'turn_complete', taskid, status: 'SUCCEEDED' });
  });
  assert.equal(result.status, 'error');
  assert.equal(result.details.result.status, 'SUCCEEDED');
  assert.equal(result.details.result.finalContentAvailable, false);
});

test('累计进度超过通用请求的 1 MiB 后仍等待自我迭代终态', async t => {
  const result = await run(t, (send, taskid) => {
    const records = 'a'.repeat(400 * 1024);
    for (let batch = 0; batch < 3; batch++) {
      send({ type: 'progress', taskid, stage: 'MATERIAL_DATABASE_SOURCE_RECORDED', ignore: true, records });
    }
    send({ type: 'turn_complete', taskid, status: 'SUCCEEDED', content: '最终报告' });
  });
  assert.equal(result.status, 'done');
  assert.equal(result.answer, '最终报告');
  assert.equal(result.details.result.status, 'SUCCEEDED');
});

test('自我迭代仅对有最终正文的真实成功终态启动评分，历史失败禁止重评', async () => {
  const scored = [];
  const rows = new Map();
  const stored = [
    { status: 'FAILED', finalContentAvailable: true },
    null,
    { status: 'SUCCEEDED', finalContentAvailable: false },
    { status: 'SUCCEEDED', finalContentAvailable: true },
  ];
  let complete;
  const evaluator = { scoreMode: 'none', async startQuestionRun(_body, { onText }) {
    onText('评测正文');
    return { run: { id: 'self-iteration-native' }, completion: new Promise(resolve => { complete = resolve; }) };
  } };
  const repository = {
    create: async job => rows.set(job.runId, structuredClone(job)),
    save: async job => rows.set(job.runId, structuredClone(job)),
    get: async id => structuredClone(rows.get(id)),
    claimScoring: async () => assert.fail('不可评分的运行不得领取评分租约'),
  };
  const scoring = {
    pending: () => ({ deepSeekScore: { status: 'pending' } }),
    async score(job, publish) {
      scored.push(job.runId);
      await publish({ scoring: { finishedAt: new Date().toISOString() }, scores: { deepSeekScore: { status: 'ready' } } });
    },
  };
  const service = createUnifiedEvaluationService({
    evaluators: { 'self-iteration': evaluator }, repository, scoring, scoringAllowed: localScoringAllowed,
  });
  for (const result of stored) {
    const started = await service.start({ serviceKey: 'self-iteration', question: '固定评测题', origin: 'manual' });
    const success = result?.status === 'SUCCEEDED' && result.finalContentAvailable === true;
    assert.equal(scored.includes(started.runId), false);
    const completed = new Promise(resolve => started.subscribe(event => { if (event === 'done') resolve(); }));
    complete({ status: success ? 'done' : 'error', details: { result: result && { type: 'turn_complete', ...result } } });
    await completed;
    const saved = await service.get(started.runId);
    assert.equal(saved.scoringStatus, success ? 'ready' : 'absent');
    assert.equal(scored.includes(started.runId), success);
    if (!success) await assert.rejects(service.rescore(started.runId, { scope: 'evaluation-user:test', key: 'rescore' }), { code: 'SCORING_RESULT_NOT_ELIGIBLE' });
  }
});
