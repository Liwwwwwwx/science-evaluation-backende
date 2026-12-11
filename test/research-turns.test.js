const test = require('node:test');
const assert = require('node:assert/strict');
const { memoryResearchRepository } = require('./research-turns-fixture');
const { createResearchTurns, isResearchResult } = require('../src/runs/research-turns');
const { ADVANCED_RESEARCH_GATEWAY } = require('../src/runs/service-address');

function fixture(t) {
  const repository = memoryResearchRepository();
  const calls = [];
  const evaluator = { serviceAddress: ADVANCED_RESEARCH_GATEWAY, async startQuestionRun(body, options) {
    let finish;
    const completion = new Promise(resolve => { finish = resolve; });
    calls.push({ body, options, finish });
    return { run: { id: 'task-' + calls.length }, completion, cancel: () => finish({ status: 'error', error: '本次运行已结束' }) };
  } };
  const make = () => createResearchTurns({ repository, getEvaluator: async () => evaluator });
  const run = { runId: 'single', serviceKey: 'advanced_research', origin: 'manual', status: 'done', question: '原题',
    answer: '过程正文', scores: { judge: '裁判秘密' }, run: { status: 'done', serviceAddress: ADVANCED_RESEARCH_GATEWAY,
      details: { result: { answer: '最终首答' }, autoRetry: { message: '补充甲' }, review: [{ delivery: 'sent', answers: [{ answer: '补充乙' }] }] } } };
  return { make, store: make(), run, calls, repository, evaluator };
}

test('自定义接入不套用旧服务追问规则，旧记录在服务改配后也不能误发', async t => {
  const { store, run, evaluator, calls } = fixture(t);
  assert.equal(isResearchResult({ ...run, run: { ...run.run, adapterKey: 'custom-json' } }), false);
  evaluator.serviceAdapterKey = 'custom-json';
  await assert.rejects(store.start(run, { question: '改配之后的追问', after: 0 }, 'followup'), { status: 409 });
  assert.equal(calls.length, 0);
});

test('生成新轮次期间拒绝删除旧轮次，结束后删除不会被后续保存恢复', async t => {
  const { store, run, calls } = fixture(t);
  await store.start(run, { question: '第一条追问', after: 0 }, 'first');
  calls[0].finish({ status: 'done', details: { result: { answer: '第一条回答' } } });
  await new Promise(setImmediate);
  await store.start(run, { question: '第二条追问', after: 1 }, 'second');
  await assert.rejects(store.remove(run, 'first'), { status: 409 });
  calls[1].finish({ status: 'done', details: { result: { answer: '第二条回答' } } });
  await new Promise(setImmediate);
  assert.deepEqual((await store.remove(run, 'first')).map(row => row.id), ['second']);
  await store.start(run, { question: '第三条追问', after: 1 }, 'third');
  assert.equal(calls[2].body.history.some(item => item.content === '第一条追问'), false);
  calls[2].finish({ status: 'done', details: { result: { answer: '第三条回答' } } });
  await new Promise(setImmediate);
  assert.deepEqual((await store.get(run.runId)).map(row => row.id), ['second', 'third']);
});

test('并发重试同一失败轮次只允许一次上游调用', async t => {
  const { store, run, calls } = fixture(t);
  await store.start(run, { question: '失败追问', after: 0 }, 'failed');
  calls[0].finish({ status: 'error', error: '模拟失败' });
  await new Promise(setImmediate);
  const result = await Promise.allSettled([store.retry(run, 'failed', 'owner'), store.retry(run, 'failed', 'owner')]);
  assert.equal(result.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(result.find(item => item.status === 'rejected').reason.status, 409);
  assert.equal(calls.length, 2);
  calls[1].finish({ status: 'done', details: { result: { answer: '重试结果' } } });
  await new Promise(setImmediate);
  assert.equal((await store.get(run.runId))[0].answer, '重试结果');
});

test('发布检查拒绝正在生成的追问，并阻止配置读取期间抵达的新建和重试', async t => {
  const { store, run, calls, repository, evaluator } = fixture(t);
  await store.start(run, { question: '失败追问', after: 0 }, 'failed');
  await assert.rejects(store.prepareDeployment(), { status: 409 });
  calls[0].finish({ status: 'error', error: '模拟失败' });
  await new Promise(setImmediate);
  let resolveEvaluator;
  const ready = new Promise(resolve => { resolveEvaluator = resolve; });
  const guarded = createResearchTurns({ repository, getEvaluator: () => ready });
  const starting = guarded.start(run, { question: '新追问', after: 1 }, 'new');
  const retrying = guarded.retry(run, 'failed', 'owner');
  await guarded.prepareDeployment();
  const rejected = Promise.all([assert.rejects(starting, { status: 503 }), assert.rejects(retrying, { status: 503 })]);
  resolveEvaluator(evaluator);
  await rejected;
  assert.equal(calls.length, 1);
  await guarded.resumeAfterDeployment();
  await guarded.retry(run, 'failed', 'owner');
  calls[1].finish({ status: 'done', details: { result: { answer: '发布失败后可以继续' } } });
  await new Promise(setImmediate);
  assert.equal((await guarded.get(run.runId))[0].status, 'done');
});

test('发布进程丢失后暂停到期恢复，不阻止历史读取', async t => {
  const { repository, evaluator, run, calls } = fixture(t);
  let now = 1000;
  const store = createResearchTurns({ repository: memoryResearchRepository({ now: () => now }), getEvaluator: async () => evaluator });
  await store.prepareDeployment();
  assert.deepEqual((await store.get(run.runId)), []);
  now += 5 * 60 * 1000 - 1;
  await assert.rejects(store.start(run, { question: '追问', after: 0 }, 'after-release'), { status: 503 });
  now++;
  await store.start(run, { question: '追问', after: 0 }, 'after-release');
  calls[0].finish({ status: 'error', error: '结束模拟' });
  await new Promise(setImmediate);
});

test('数据库未接受追问时不调用上游，生成中保存失败则保留失败记录', async t => {
  const { repository, evaluator, run, calls } = fixture(t);
  const rejected = createResearchTurns({ repository: { ...repository, claim: async () => { throw Object.assign(Error('数据库不可用'), { status: 503 }); } }, getEvaluator: async () => evaluator });
  await assert.rejects(rejected.start(run, { question: '不要发出', after: 0 }, 'no'), { status: 503 });
  assert.equal(calls.length, 0);
  const service = createResearchTurns({ repository: { ...repository, update: async (...args) => {
    if (!args[3]) throw Error('数据库短暂不可用');
    return repository.update(...args);
  } }, getEvaluator: async () => evaluator });
  await service.start(run, { question: '保存失败', after: 0 }, 'failure');
  calls[0].options.onText('已生成的部分');
  await service.get(run.runId);
  await new Promise(setImmediate);
  const rows = await service.get(run.runId);
  assert.equal(rows[0].status, 'failed');
  assert.match(rows[0].error, /数据库写入失败/);
  assert.equal(rows[0].answer, '已生成的部分');
});

test('按运行保存多轮，双击只发一次，刷新和重启可恢复，只回放成功的问答', async t => {
  const { store, make, run, calls } = fixture(t);
  const before = structuredClone(run);
  const send = () => store.start(run, { question: '新条件', after: 0 }, 'first');
  await Promise.all([send(), send()]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { question: '新条件', history: [
    { role: 'user', content: '原题\n\n本轮已发送的补充条件：\n补充甲\n\n本轮已发送的补充条件：\n补充乙' },
    { role: 'assistant', content: '最终首答' },
  ] });
  await assert.rejects(store.start(run, { question: '重复', after: 1 }, 'another'), { status: 409 });
  calls[0].finish({ status: 'done', details: { displayEvents: [{ type: 'display.final_answer', phase: 'end', content: '答案二' }] } });
  await new Promise(resolve => setImmediate(resolve));
  const restored = make();
  assert.equal((await restored.get('single'))[0].answer, '答案二');
  await restored.start(run, { question: '失败轮', after: 1 }, 'failed');
  calls[1].finish({ status: 'error', error: '连接中断' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await restored.get('single'))[1].status, 'failed');
  await restored.start(run, { question: '接着问', after: 2 }, 'third');
  assert.deepEqual(calls[2].body.history.slice(2), [{ role: 'user', content: '新条件' }, { role: 'assistant', content: '答案二' }]);
  assert.deepEqual(run, before);
  calls[2].finish({ status: 'error' }); await new Promise(resolve => setImmediate(resolve));
});

test('追问执行中可读取正文与步骤，重试清空预览，完成后使用最终回答', async t => {
  const { store, run, calls } = fixture(t);
  const input = { question: '看一下当前进度', after: 0 };
  await store.start(run, input, 'live');
  const { options, finish } = calls[0];
  options.onText('[start]正在核对<think>隐藏推理</think>');
  options.onState({ displayEvents: [{ type: 'display.process.step', title: '检查边界条件' }] });
  const read = async () => (await store.get(run.runId))[0];
  assert.equal((await read()).status, 'running');
  assert.equal((await read()).answer, '正在核对');
  assert.equal((await read()).progress, '检查边界条件');
  assert.deepEqual((await store.start(run, input, 'live'))[0], (await read()));
  options.onTextReset();
  assert.equal((await read()).answer, '');
  assert.equal((await read()).progress, undefined);
  options.onState({ displayEvents: [{ type: 'display.final_answer', phase: 'delta', delta: '阶段性答案' }] });
  assert.equal((await read()).answer, '阶段性答案');
  finish({ status: 'done', details: { result: { answer: '完整答案' } } });
  await new Promise(setImmediate);
  assert.equal((await read()).status, 'done');
  assert.equal((await read()).answer, '完整答案');
  assert.equal((await read()).progress, undefined);
});

test('运行中的追问可中止并保留部分正文，失败轮原地重试，结束后可删除', async t => {
  const { store, run, calls } = fixture(t);
  await store.start(run, { question: '看进度', after: 0 }, 'turn');
  calls[0].options.onText('[start]已经完成第一步');
  const stopped = await store.stop(run, 'turn');
  assert.equal(stopped[0].status, 'failed');
  assert.match(stopped[0].error, /已停止生成/);
  assert.equal(stopped[0].answer, '已经完成第一步');
  await new Promise(setImmediate);
  assert.equal((await store.get(run.runId))[0].status, 'failed');

  await assert.rejects(store.retry(run, 'missing', 'owner'), { status: 404 });
  const retried = await store.retry(run, 'turn', 'owner');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body.history, calls[0].body.history);
  assert.equal(retried[0].status, 'running');
  assert.equal(retried[0].answer, '');
  await assert.rejects(store.retry(run, 'turn', 'owner'), { status: 409 });
  calls[1].finish({ status: 'done', details: { result: { answer: '重试成功' } } });
  await new Promise(setImmediate);
  const done = (await store.get(run.runId))[0];
  assert.equal(done.status, 'done');
  assert.equal(done.answer, '重试成功');
  await assert.rejects(store.retry(run, 'turn', 'owner'), { status: 409 });

  await store.start(run, { question: '再问', after: 1 }, 'next');
  await assert.rejects(store.remove(run, 'next'), { status: 409 });
  await store.stop(run, 'next');
  await new Promise(setImmediate);
  const remaining = (await store.remove(run, 'next'));
  assert.deepEqual(remaining.map(row => row.id), ['turn']);
  assert.equal((await store.get(run.runId)).length, 1);
});

test('旧版停止和中断提示在读取时统一为当前文案', async t => {
  const { store, repository } = fixture(t);
  repository.seed('single', [
    { id: 'stopped', after: 0, question: '问', status: 'failed', answer: '', error: '已手动终止本轮追问，可以重试。' },
    { id: 'interrupted', after: 1, question: '问二', status: 'failed', answer: '', error: '上一次追问已中断，可以重新发送。' },
  ]);
  const rows = (await store.get('single'));
  assert.equal(rows[0].error, '已停止生成，可以重新生成。');
  assert.equal(rows[1].error, '上一次追问已中断，可以重新生成。');
});

test('追问文件按生成轮次持久化，文件来源按各轮任务重新验证', async t => {
  const { store, run, calls, make } = fixture(t);
  const { runArtifactAllowed } = require('../src/runs/artifacts');
  for (let index = 0; index < 2; index++) {
    await store.start(run, { question: '生成报告', after: index }, 'file-' + index);
    const name = 'report.txt';
    const url = 'https://www.science42.tech/minio/jupyterfile-science-evaluation/agent_outputs/task-' + (index + 1) + '/' + name;
    calls[index].options.onText('完成');
    calls[index].finish({ status: 'done', details: { artifacts: [{ name, url, size: 150 }] } });
    await new Promise(resolve => setImmediate(resolve));
  }
  const restored = make();
  const [second, third] = (await restored.get(run.runId));
  assert.equal(second.artifacts[0].name, third.artifacts[0].name);
  assert.equal(second.files, undefined);
  assert.equal(second.artifactDetails, undefined);
  const snapshot = (await restored.artifactSnapshot(run, 3));
  assert.equal(runArtifactAllowed(snapshot, third.artifacts[0]), true);
  assert.equal(runArtifactAllowed(snapshot, second.artifacts[0]), false);
  await assert.rejects(restored.artifactSnapshot(run, 4), { status: 404 });
});

test('自动运行、其他服务、已截断的记录和当前服务变更均不派发', async t => {
  const { store, run, calls, evaluator } = fixture(t);
  const post = row => store.start(row, { question: '测试', after: 0 }, 'once');
  for (const patch of [{ origin: 'automation' }, { serviceKey: 'new-material' }, { serviceKey: 'synthesis' }, { batchId: 'batch' }, { answerTruncated: true }]) {
    await assert.rejects(post({ ...run, ...patch }), { status: 409 });
  }
  evaluator.serviceAddress = 'ws://changed.invalid/start';
  await assert.rejects(post(run), { status: 409 });
  assert.equal(calls.length, 0);
});

test('追问接口仅对本人已完成的受支持人工单题开放，写入要求同源和写权限', async t => {
  const { createApp } = require('../src/app');
  const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');
  const { store, run, evaluator, calls } = fixture(t);
  const server = require('node:http').createServer((req, res) => {
    if (req.url !== '/files/round.txt') res.writeHead(404);
    res.end('round content');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  evaluator.serviceAddress = 'ws://127.0.0.1:' + server.address().port + '/start';
  run.serviceKey = 'mission-material';
  run.run.serviceAddress = evaluator.serviceAddress;
  const id = '11111111-1111-4111-8111-111111111111';
  const autoId = '22222222-2222-4222-8222-222222222222';
  const literatureId = '33333333-3333-4333-8333-333333333333';
  const rows = new Map([
    [id, { ...run, runId: id }],
    [autoId, { ...run, runId: autoId, origin: 'automation' }],
    [literatureId, { ...run, runId: literatureId, serviceKey: 'literature' }],
  ]);
  const repository = { get: async key => rows.get(key), getAccess: async key => ({ origin: rows.get(key)?.origin, owner_user_id: 'owner' }) };
  const evaluations = createUnifiedEvaluationService({ evaluators: {}, repository });
  const authService = { authenticate: async session => ({ id: session === 'reader' ? 'owner' : session,
    permissions: session === 'reader' ? ['team-services:read'] : ['team-services:read', 'team-services:write'] }) };
  const app = createApp({ token: 't'.repeat(32), publicOrigin: 'http://localhost', authService, evaluations, researchTurns: store, runWriteEnabled: true });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const base = 'http://127.0.0.1:' + app.address().port + '/api/evaluation/unified/runs/';
  const get = (key, session, suffix = '') => fetch(base + key + suffix, { headers: { cookie: 'evaluation_session=' + session } });
  const post = (key, session, origin) => fetch(base + key + '/turns', { method: 'POST', headers: {
    cookie: 'evaluation_session=' + session, origin, 'Content-Type': 'application/json', 'Idempotency-Key': 'once' }, body: JSON.stringify({ after: 0, question: '问' }) });
  assert.equal((await (await get(id, 'owner')).json()).canFollowUp, true);
  assert.equal((await (await get(autoId, 'owner')).json()).canFollowUp, false);
  assert.equal((await (await get(literatureId, 'owner')).json()).canFollowUp, false);
  assert.equal((await get(literatureId, 'owner', '/turns')).status, 200);
  assert.equal((await post(literatureId, 'owner', 'http://localhost')).status, 409);
  assert.equal(calls.length, 0);
  assert.equal((await get(id, 'other', '/turns')).status, 404);
  for (const [key, session] of [[id, 'other'], [autoId, 'owner'], [id, 'owner']]) {
    assert.equal((await get(key, session, '/turns/2/artifacts/0')).status, 404);
  }
  assert.equal((await post(autoId, 'owner', 'http://localhost')).status, 404);
  assert.equal((await post(id, 'reader', 'http://localhost')).status, 403);
  assert.equal((await post(id, 'owner', 'http://elsewhere')).status, 403);
  assert.deepEqual(await (await get(id, 'owner', '/turns')).json(), { turns: [] });
  await store.start(rows.get(id), { question: '输出文件', after: 0 }, 'files');
  calls[0].options.onText('已生成文件');
  calls[0].finish({ status: 'done', details: { artifacts: [{ name: 'round.txt', url: 'http://127.0.0.1:' + server.address().port + '/files/round.txt' }] } });
  await new Promise(resolve => setImmediate(resolve));
  const file = await get(id, 'reader', '/turns/2/artifacts/0');
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await file.text(), 'round content');
  assert.equal((await get(id, 'other', '/turns/2/artifacts/0')).status, 404);

  const turnFetch = (turn, action, method, session = 'owner', origin = 'http://localhost') => fetch(
    base + id + '/turns/' + turn + (action ? '/' + action : ''), { method, headers: {
      cookie: 'evaluation_session=' + session, ...(origin ? { origin } : {}),
      ...(method === 'POST' ? { 'Content-Type': 'application/json', 'Idempotency-Key': 'turn-action' } : {}),
    }, body: method === 'POST' ? '{}' : undefined });
  assert.equal((await turnFetch('files', 'stop', 'POST', 'reader')).status, 403);
  assert.equal((await turnFetch('files', 'stop', 'POST', 'owner', 'http://elsewhere')).status, 403);
  assert.equal((await turnFetch('files', 'stop', 'POST', 'other')).status, 404);
  assert.equal((await turnFetch('files', 'retry', 'POST')).status, 409);
  assert.equal((await turnFetch('files', 'stop', 'POST')).status, 200);

  const createTurn = () => fetch(base + id + '/turns', { method: 'POST', headers: {
    cookie: 'evaluation_session=owner', origin: 'http://localhost', 'Content-Type': 'application/json', 'Idempotency-Key': 'second' },
    body: JSON.stringify({ after: 1, question: '问' }) });
  assert.equal((await createTurn()).status, 202);
  const created = (await (await get(id, 'owner', '/turns')).json()).turns;
  assert.equal(created.length, 2);
  calls[1].finish({ status: 'error', error: '上游失败' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await turnFetch('second', 'retry', 'POST')).status, 202);
  assert.equal(calls.length, 3);
  calls[2].finish({ status: 'done', details: { result: { answer: '重试答案' } } });
  await new Promise(resolve => setImmediate(resolve));
  const deleted = await turnFetch('second', undefined, 'DELETE');
  assert.equal(deleted.status, 200);
  assert.deepEqual((await deleted.json()).turns.map(row => row.id), ['files']);
});

test('人工追问按原服务传递历史，同一服务的自动化和批次运行均不能派发', async t => {
  const { run, repository } = fixture(t);
  const cases = {
    'mission-material': 'embedded', 'physics-moe': 'embedded', 'alpha-combined-rsi': 'embedded',
    'literature-aircraft': 'embedded', 'alpha-rsi': 'fields', 'new-material-rsi': 'fields', literature: 'retrieval',
  };
  const history = [{ role: 'user', content: '原题' }, { role: 'assistant', content: '实际回答' }];
  for (const [key, format] of Object.entries(cases)) {
    const address = 'ws://example.invalid/' + key;
    const record = { ...run, runId: key, serviceKey: key, run: { status: 'done', serviceAddress: address }, answer: '实际回答' };
    const calls = [];
    const store = createResearchTurns({ repository, getEvaluator: async requested => {
      assert.equal(requested, key);
      return { serviceAddress: address,
        async answerFollowup(question, messages) { calls.push([question, messages]); return '答复'; },
        async startQuestionRun(body, options) {
          calls.push([body, options.followupHistory]);
          options.onText('答复');
          return { run: { id: 'child' }, completion: Promise.resolve({ status: 'done' }) };
        },
      };
    } });
    assert.equal(isResearchResult({ ...record, origin: 'automation' }), false);
    assert.equal(isResearchResult({ ...record, batchId: 'batch' }), false);
    await store.start(record, { question: '改条件', after: 0 }, 'test');
    await new Promise(resolve => setImmediate(resolve));
    const [payload, extra] = calls[0];
    if (format === 'embedded') assert.deepEqual(JSON.parse(payload.question), { current_query: '改条件', history });
    if (format === 'fields') { assert.deepEqual(payload, { question: '改条件' }); assert.deepEqual(extra, history); }
    if (format === 'retrieval') { assert.equal(payload, '改条件'); assert.deepEqual(extra, history); }
    assert.equal((await store.get(key))[0].answer, '答复');
  }
});

test('普通文献在原服务检索，保留来源页码，拒绝空的追问回答', async () => {
  const calls = [];
  const { createLiteratureEvaluator } = require('../src/runs/literature-evaluator');
  const evaluator = createLiteratureEvaluator({ url: 'wss://literature.invalid/start', fetchImpl: async (url, options) => {
    calls.push({ url: url.href, body: JSON.parse(options.body) });
    return Response.json({ answer: calls.length === 1 ? '依据[1]。' : '', sources: [{ title: '实验记录', page: 7 }] });
  } });
  const history = [{ role: 'user', content: '原问题' }, { role: 'assistant', content: '原回答' }];
  const answer = await evaluator.answerFollowup('追问', history);
  assert.match(answer, /\[1\] 实验记录，页 7/);
  assert.deepEqual(calls[0], { url: 'https://literature.invalid/api/v1/chat/sync', body: {
    query: JSON.stringify({ current_query: '追问', history }), lexical_query: '原问题\n追问',
  } });
  await assert.rejects(evaluator.answerFollowup('继续', history), /未返回追问正文/);
});

test('新材料 RSI 已关闭连接但上游报告生成失败，不能把这轮当作成功历史', async t => {
  const { run, store, calls } = fixture(t);
  const record = { ...run, serviceKey: 'new-material-rsi' };
  const details = { protocolFrames: [{ type: 'execution_result', status: 'failed', execution_success: false }] };
  await store.start(record, { question: '补充问题', after: 0 }, 'failed');
  calls[0].finish({ status: 'done', details });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await store.get(record.runId))[0].status, 'failed');
  await assert.rejects(store.start({ ...record, run: { ...record.run, details } }, { question: '继续', after: 1 }, 'next'), { status: 409 });
  assert.equal(calls.length, 1);
});

test('固定化学式追问核对实际候选，从上次验证成功的轮次继承条件', async t => {
  const { run, store, calls } = fixture(t);
  const snapshot = (taskid, formula, count, candidates) => ({ snapshot: { ok: true, data: {
    taskid, status: 'ok', constraints: { generation_mode: 'csp', target_formula: formula, requested_candidate_count: count },
    generation: { status: 'ok', candidates: candidates.map(formula_pretty => ({ formula_pretty })) },
  } }, result: { answer: '服务回答' } });
  const record = { ...run, serviceKey: 'new-material', run: { ...run.run, details: snapshot('first', 'SrZrO3', 1, ['SrZrO3']) } };
  const post = (change, after) => store.start(record, { materialChange: change, after }, String(after));
  for (const change of [{}, { count: 11 }, { count: 1.5 }, { from: 'Zr' }, { from: 'Zr', to: 'Ab' }, { from: 'C', to: 'Hf' }]) {
    await assert.rejects(post(change, 0), { status: 400 });
  }
  assert.equal(isResearchResult({ ...record, origin: 'automation' }), false);
  assert.equal(isResearchResult({ ...record, batchId: 'batch' }), false);
  assert.equal(calls.length, 0);
  const text = { question: '把锆换成铪，只要两个候选', after: 0 };
  await assert.rejects(store.start(record, { ...text, materialChange: { count: 3 } }, 'both'), { status: 400 });
  await assert.rejects(store.start(record, { ...text, question: '只要两个候选，限定立方晶系' }, 'extra'), { status: 400 });
  await assert.rejects(store.start({ ...record, origin: 'automation' }, text, 'auto'), { status: 409 });
  assert.equal(calls.length, 0);
  await store.start(record, text, 'first-text');
  await store.start(record, text, 'first-text');
  assert.equal(calls.length, 1);
  assert.equal((await store.get(run.runId))[0].question, text.question);
  assert.equal((await store.get(run.runId))[0].sentMaterialConditions, undefined);
  calls[0].options.onMaterialConditionsSent();
  assert.deepEqual((await store.get(run.runId))[0].sentMaterialConditions, { target_formula: 'SrHfO3', max_candidates: 2 });
  calls[0].finish({ status: 'done', details: snapshot('task-1', 'SrHfO3', 2, ['SrHfO3', 'Hf2Sr2O6']) });
  await new Promise(setImmediate);
  assert.equal((await store.get(run.runId))[0].status, 'done');
  await post({ from: 'Hf', to: 'Ti' }, 1);
  calls[1].options.onMaterialConditionsSent();
  calls[1].finish({ status: 'done', details: snapshot('task-2', 'SrTiO3', 2, ['SrTiO3', 'SrHfO3']) });
  await new Promise(setImmediate);
  assert.equal((await store.get(run.runId))[1].status, 'failed');
  assert.deepEqual((await store.get(run.runId))[1].sentMaterialConditions, { target_formula: 'SrTiO3', max_candidates: 2 });
  await post({ count: 1 }, 2);
  calls[2].finish({ status: 'done', details: snapshot('task-3', 'SrHfO3', 1, ['SrHfO3']) });
  await new Promise(setImmediate);
  assert.equal((await store.get(run.runId))[2].status, 'done');
  // 旧版已完成的轮次只有条件和已核对状态。
  assert.deepEqual((await store.get(run.runId))[2].sentMaterialConditions, { target_formula: 'SrHfO3', max_candidates: 1 });
  await post({ count: 3 }, 3);
  calls[3].finish({ status: 'error', error: '新材料连接失败' });
  await new Promise(setImmediate);
  assert.equal((await store.get(run.runId))[3].status, 'failed');
  assert.equal((await store.get(run.runId))[3].sentMaterialConditions, undefined);
});

test('普通新材料文字转换保留替换方向、候选数，拒绝歧义和额外条件', () => {
  const { parseMaterialQuestion: parse } = require('../src/runs/material-followup');
  assert.deepEqual(parse('把锆换成铪，只要两个候选'), { from: 'Zr', to: 'Hf', count: 2 });
  assert.deepEqual(parse('用 Hf 替换锆，并将候选数设为１０个。'), { from: 'Zr', to: 'Hf', count: 10 });
  assert.deepEqual(parse('将氧换为硫'), { from: 'O', to: 'S' });
  assert.deepEqual(parse('沿用上轮化学式，只生成三个候选'), { count: 3 });
  for (const q of ['不要把锆换成铪', '把锆换成铪或钛', '生成2到3个候选', '只要2个候选且只用立方晶系',
    '只生成十一种', '候选数改到0', '只要2个，并生成3个', '保持化学式不变，把锆换成铪', '将锆换为锆', '只要两个候选，然后把锆换成未知元素']) {
    assert.throws(() => parse(q), { status: 400 }, q);
  }
});


test('内部评分快照保留后轮文件与任务身份，普通展示不泄露内部会话字段', async () => {
  const internal = [{ id: 'turn', status: 'done', question: '继续', answer: '完成', taskId: 'task-two',
    productSession: { taskId: 'task-two', credentialOwner: 'owner' },
    artifactDetails: { artifacts: [{ name: 'result.csv', url: 'https://files.test/result.csv', source: 'alpha_product', taskid: 'task-two' }], productSession: { taskId: 'task-two' } } }];
  const store = createResearchTurns({ repository: { read: async () => internal }, getEvaluator: async () => ({}) });
  const publicRows = await store.get('run'); const scoringRows = await store.get('run', { forScoring: true });
  assert.equal(publicRows[0].taskId, undefined); assert.equal(publicRows[0].productSession, undefined);
  assert.equal(scoringRows[0].taskId, 'task-two'); assert.equal(scoringRows[0].artifactDetails.artifacts[0].taskid, 'task-two');
  scoringRows[0].question = 'changed'; assert.equal(internal[0].question, '继续');
});
