const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { createProductEvaluators, PRODUCT_TEAMS } = require('../src/runs/alpha-product-chat');
const { createResearchTurns } = require('../src/runs/research-turns');
const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');
const { memoryResearchRepository } = require('./research-turns-fixture');

const { createUnifiedEvaluationRepository } = require('../src/runs/unified-evaluation.repository');
const { createResearchTurnRepository } = require('../src/runs/research-turns.repository');
const socket = process.env.EVALUATION_ALPHA_WEB_TEST_PG_SOCKET;
let pool;
if (socket) {
  assert.match(socket, /^\/tmp\/alpha-web-pg\.[A-Za-z0-9]+$/);
  pool = new (require('pg').Pool)({ host: socket, port: 55488, database: 'science_evaluation' });
  test.after(() => pool.end());
}

const config = { EVALUATION_ALPHA_WEB_ORIGIN: 'https://product.invalid', EVALUATION_ALPHA_WEB_ACCOUNT: 'fixture', EVALUATION_ALPHA_WEB_PASSWORD: 'fixture' };
const json = data => Response.json({ code: 200, data });
const frame = value => 'data: ' + JSON.stringify(value) + '\r\n\r\n';
const stream = (...events) => new Response(events.map(frame).join(''));
const timeline = event => ({ type: 'timeline.event', event });
const step = { type: 'display.process.step', step_id: 'skill', event_id: 'read', title: '读取技能', detail: '材料选型 · 附录一', status: 'running' };
const summary = { type: 'display.final_answer', event_id: 'summary', phase: 'end', content: '最终总结原文' };
const done = { type: 'done', status: 'success', persisted: true };
async function until(read, predicate) {
  for (let i = 0; i < 150; i++) {
    const value = await read();
    if (predicate(value)) return value;
    await sleep(10);
  }
  assert.fail('未在期限内收到预期状态');
}

const suggested = { type: 'display.recommendations', event_id: 'next', items: [{ id: 'one', text: '调整约束', prompt: '重新比较材料' }] };
const generated = { type: 'generated_files', file_metadata: [{ original_filename: '验证.csv', preview_url: 'https://example.invalid/result.csv' }] };

for (const [key, team] of Object.entries(PRODUCT_TEAMS)) {
  test(team.type + '：人工服务入口开会话，确认后原会话追问并从评测记录回看', async () => {
    let logins = 0, remoteTurn;
    const posts = [];
    const followupBody = team.type === 'IC' ? '' : '第二轮 **原文**';
    const evaluators = createProductEvaluators(config, async (target, init) => {
      const path = new URL(target).pathname;
      if (path.endsWith('/login')) { logins++; return json({ user_id: 'u', token: 'fixture' }); }
      if (path.endsWith('/conversation/conversation')) return json({ conversation: { id: 'c' } });
      assert.equal(init.headers.Authorization, 'Bearer fixture');
      if (path.endsWith('/messages')) {
        const body = JSON.parse(init.body);
        posts.push(body);
        assert.equal(body.team_type, team.type);
        assert.equal(body.model_id, { material: 'intelligent-material-inspection', IC: 'model_EDA', advanced_research: 'physics' }[team.type]);
        if (posts.length === 1) return stream({ type: 'conversation.created', conversation_id: 'c' }, { type: 'message.created', message_id: 'assistant-first', user_message_id: 'user-first' }, { type: 'text.delta', delta: '首轮' },
          timeline(step), { type: 'text.delta', delta: '回答' }, timeline({ ...step, event_id: 'read-done', status: 'success' }), timeline(summary), timeline(generated), timeline(suggested), done);
        return new Response(new ReadableStream({ start(controller) {
          remoteTurn = controller;
          controller.enqueue(new TextEncoder().encode(frame({ type: 'checkpoint.request', checkpoint_id: 'cp', payload: { type: 'user_input_request', message: '确认温度' } })));
        } }));
      }
      if (path.endsWith('/checkpoint/reply')) {
        assert.ok(path.includes(posts[1].task_id));
        const body = JSON.parse(init.body);
        assert.equal(body.checkpoint_id, 'cp');
        assert.equal(body.reply.params.message, '保持原温度');
        remoteTurn.enqueue(new TextEncoder().encode(frame({ type: 'message.created', message_id: 'assistant-second', user_message_id: 'user-second' }) + frame(timeline(step)) + frame({ type: 'text.delta', delta: followupBody }) + frame(timeline(summary)) + frame(timeline(generated)) + frame(timeline(suggested)) + frame(done)));
        remoteTurn.close();
        return json({});
      }
      assert.equal(path, '/api/v1/chat/tasks/' + posts[1].task_id);
      return json({ task_id: posts[1].task_id, conversation_id: 'c' });
    });
    const runs = new Map();
    const runRepository = pool ? createUnifiedEvaluationRepository({ pgPool: pool }) : {
      findIdempotent: async () => null,
      createIdempotent: async job => ({ created: true, runId: job.runId }),
      save: async job => runs.set(job.runId, structuredClone(job)),
      get: async id => runs.get(id),
    };
    const evaluations = createUnifiedEvaluationService({ evaluators, repository: runRepository, getServiceKeys: () => Object.keys(evaluators) });
    assert.ok((await evaluations.availableServices()).includes(key));
    const { runId } = await evaluations.createRun({ serviceKey: key, question: '第一轮' }, { scope: 'evaluation-user:u', key: 'first-' + key });
    const first = await until(() => evaluations.get(runId), run => run.status === 'done');
    assert.equal(first.answer, '首轮回答');
    const [skill, final] = first.run.details.displayEvents;
    assert.equal(first.run.details.displayEvents.length, 3);
    assert.deepEqual(first.run.details.displayEvents[2].items, suggested.items);
    assert.equal(first.run.details.artifacts[0].name, '验证.csv');
    assert.equal(skill.text_offset, 2);
    assert.equal(skill.detail, step.detail);
    assert.equal(skill.status, 'success');
    assert.equal(final.content, summary.content);
    assert.equal(first.run.details.productSession.conversationId, 'c');
    assert.equal(first.run.details.productSession.messageId, 'user-first');
    const repository = pool ? createResearchTurnRepository(pool) : memoryResearchRepository();
    const turns = createResearchTurns({ repository, getEvaluator: () => evaluators[key] });
    await turns.start(first, { question: '调整第二个方案', after: 0 }, 'second', 'u');
    await until(() => turns.get(runId), rows => rows[0].productCheckpoint?.requestId === 'cp');
    await turns.reply(first, 'second', { requestId: 'cp', action: 'apply', answers: [{ id: 'message', answer: '保持原温度' }] });
    const rows = await until(() => turns.get(runId), items => items[0].status === 'done');
    assert.equal(rows[0].answer, followupBody);
    const saved = (await repository.read(runId))[0];
    assert.equal(saved.taskId, posts[1].task_id);
    assert.equal(saved.productSession.conversationId, 'c');
    assert.equal(saved.productSession.messageId, 'user-second');
    assert.equal(saved.question, posts[1].content);
    assert.deepEqual(rows[0].productOutput, saved.productOutput);
    assert.equal(saved.productOutput.displayEvents[0].text_offset, 0);
    assert.equal(saved.productOutput.displayEvents[1].content, summary.content);
    assert.deepEqual(saved.productOutput.displayEvents[2].items, suggested.items);
    assert.equal(rows[0].artifacts[0].name, '验证.csv');
    assert.equal(saved.artifactDetails.productSession.taskId, saved.taskId);
    assert.equal(saved.review[0].answers[0].answer, '保持原温度');
    assert.equal(posts.length, 2);
    assert.equal(posts[0].conversation_id, 'c');
    assert.equal(posts[1].conversation_id, 'c');
    assert.notEqual(posts[1].task_id, posts[0].task_id);
    assert.equal(logins, 1);
    const offline = createUnifiedEvaluationService({ evaluators: {}, repository: runRepository });
    const stored = await offline.get(runId);
    assert.equal(stored.answer, first.answer);
    assert.deepEqual(stored.run.details.displayEvents, first.run.details.displayEvents);
    assert.deepEqual(await createResearchTurns({ repository }).get(runId), rows);
  });
}

test('断流按原任务游标补发，不重复计入正文，也不重新提交', async () => {
  let starts = 0, taskId;
  const evaluator = createProductEvaluators(config, async (url, init) => {
    if (url.endsWith('/login')) return json({ token: 'fixture', user_id: 'u' });
    if (url.endsWith('/conversation/conversation')) return json({ conversation: { id: 'c' } });
    if (url.endsWith('/messages')) {
      starts++; taskId = JSON.parse(init.body).task_id;
      return stream({ type: 'conversation.created', seq: 0, conversation_id: 'c' }, { type: 'text.delta', seq: 1, delta: '第一段' });
    }
    assert.ok(url.endsWith('/' + taskId + '/events?after_seq=1'));
    return stream({ type: 'text.delta', seq: 1, delta: '第一段' }, { type: 'text.delta', seq: 2, delta: '第二段' }, { ...done, seq: 3 });
  })['alpha-web-ic'];
  let text = '';
  const result = await (await evaluator.startQuestionRun({ question: '问' }, { onText: delta => { text += delta; } })).completion;
  assert.equal(result.status, 'done');
  assert.equal(text, '第一段第二段');
  assert.equal(starts, 1);
});

test('产品静默新建会话时，本轮失败；账号不匹配时不派发', async () => {
  const posts = [];
  const evaluator = createProductEvaluators(config, async (url, init) => {
    if (url.endsWith('/login')) return json({ token: 'fixture', user_id: 'u' });
    posts.push(url);
    if (url.endsWith('/abort')) return json({});
    return stream({ type: 'conversation.created', conversation_id: 'another' });
  })['alpha-web-ic'];
  const session = { userId: 'u', teamType: 'IC', conversationId: 'old' };
  const result = await (await evaluator.startQuestionRun({ question: '问', productSession: session })).completion;
  assert.equal(result.status, 'error');
  assert.match(result.error, /上下文已中断/);
  const mismatch = await (await evaluator.startQuestionRun({ question: '问', productSession: { ...session, userId: 'other' } })).completion;
  assert.equal(mismatch.status, 'error');
  assert.equal(posts.filter(url => url.endsWith('/messages')).length, 1);
});

test('已过期登录只刷新一次，重新附着的任务快照替换断线前的片段', async () => {
  let logins = 0, accepted = 0, attempts = 0, taskId, answer = '';
  const evaluator = createProductEvaluators(config, async (url, init) => {
    if (url.endsWith('/login')) return json({ token: 'fixture-' + ++logins, user_id: 'u' });
    if (url.endsWith('/conversation/conversation')) return json({ conversation: { id: 'c' } });
    if (url.endsWith('/messages')) {
      attempts++;
      if (attempts === 1) return new Response(null, { status: 401 });
      assert.equal(init.headers.Authorization, 'Bearer fixture-2');
      accepted++;
      taskId = JSON.parse(init.body).task_id;
      return stream({ type: 'text.delta', seq: 0, delta: '断线前片段' });
    }
    assert.ok(url.endsWith('/' + taskId + '/events?after_seq=0'));
    return stream({ type: 'task.snapshot', seq: 4, task_id: taskId, conversation_id: 'c',
      messages: [{ role: 'assistant', content: '运行过程', display_events: [
        { ...step, text_offset: 2, status: 'success' },
        { type: 'display.final_answer', event_id: 'final', phase: 'end', content: '产品最终回答' },
        suggested], timeline_events: [{ event: generated }], content_json: { protocol_frames: [generated] } }], terminal: done });
  })['alpha-web-material'];
  const result = await (await evaluator.startQuestionRun({ question: '问' }, { onText: s => { answer += s; }, onTextReset: () => { answer = ''; } })).completion;
  assert.equal(result.status, 'done');
  assert.equal(result.details.productSession.conversationId, 'c');
  assert.equal(answer, '运行过程');
  assert.equal(result.details.displayEvents[0].text_offset, 2);
  assert.equal(result.details.displayEvents[1].content, '产品最终回答');
  assert.equal(result.details.artifacts.length, 1);
  assert.equal(result.details.displayEvents[2].items[0].text, '调整约束');
  assert.equal(accepted, 1);
  assert.equal(logins, 2);
});

test('停止首轮和追问均保留部分回答，等待产品终态后沿用原会话', async () => {
  const key = 'alpha-web-ic', scope = 'evaluation-user:u';
  const posts = [];
  let output, aborts = 0;
  const push = event => output.enqueue(new TextEncoder().encode(frame(event)));
  const evaluators = createProductEvaluators(config, async (target, init) => {
    if (target.endsWith('/login')) return json({ user_id: 'u', token: 'fixture' });
    if (target.endsWith('/conversation/conversation')) return json({ conversation: { id: 'same' } });
    if (target.endsWith('/messages')) {
      posts.push(JSON.parse(init.body));
      if (posts.length === 3) return stream({ type: 'text.delta', delta: '第三轮完成' }, done);
      return new Response(new ReadableStream({ start(controller) {
        output = controller;
        if (posts.length === 1) push({ type: 'conversation.created', conversation_id: 'same' });
        push({ type: 'text.delta', delta: '本轮已输出' });
      } }));
    }
    if (target.endsWith('/abort')) {
      assert.ok(target.endsWith(posts.at(-1).task_id + '/abort'));
      aborts++;
      return json({ accepted: true, status: 'stopping' });
    }
    return json({ task_id: posts.at(-1).task_id, conversation_id: 'same' });
  });
  let saved;
  const evaluations = createUnifiedEvaluationService({ evaluators, getServiceKeys: () => [key], repository: {
    findIdempotent: async () => null, createIdempotent: async job => ({ created: true, runId: job.runId }),
    save: async job => { saved = structuredClone(job); }, get: async () => saved,
  } });
  const { runId } = await evaluations.createRun({ serviceKey: key, question: '第一轮' }, { scope, key: 'first-stop-test' });
  await until(() => evaluations.get(runId), row => row.answer === '本轮已输出');
  await assert.rejects(evaluations.end(runId, { scope: 'evaluation-user:other' }), { status: 403 });
  await Promise.all([evaluations.end(runId, { scope }), evaluations.end(runId, { scope })]);
  assert.equal((await evaluations.get(runId)).status, 'running');
  const stopped = { type: 'done', status: 'client_disconnected', aborted: true, persisted: true };
  push(stopped); output.close();
  const first = await until(() => evaluations.get(runId), row => row.status === 'cancelled');
  assert.equal(first.answer, '本轮已输出');
  assert.equal(first.run.details.generationStopped, true);
  const turns = createResearchTurns({ repository: memoryResearchRepository(), getEvaluator: () => evaluators[key] });
  await turns.start(first, { question: '第二轮', after: 0 }, 'second', 'u');
  await until(() => turns.get(runId), rows => rows[0]?.answer === '本轮已输出');
  await turns.stop(first, 'second');
  await assert.rejects(turns.start(first, { question: '不能提前发送', after: 1 }, 'early', 'u'), { status: 409 });
  push(stopped); output.close();
  const second = await until(() => turns.get(runId), rows => rows[0]?.status === 'stopped');
  assert.equal(second[0].answer, '本轮已输出');
  await turns.start(first, { question: '第三轮', after: 1 }, 'third', 'u');
  await until(() => turns.get(runId), rows => rows[1]?.answer === '第三轮完成' && rows[1]?.status === 'done');
  assert.deepEqual(posts.map(p => p.conversation_id), ['same', 'same', 'same']);
  assert.equal(aborts, 2);
});

test('首轮还没有回答正文就停止，从任务快照恢复会话标识', async () => {
  let close, taskId;
  const evaluator = createProductEvaluators(config, async (target, init) => {
    if (target.endsWith('/login')) return json({ user_id: 'u', token: 'fixture' });
    if (target.endsWith('/conversation/conversation')) return json({ conversation: { id: 'empty-first' } });
    if (target.endsWith('/messages')) {
      taskId = JSON.parse(init.body).task_id;
      return new Response(new ReadableStream({ start(controller) { close = () => {
        controller.enqueue(new TextEncoder().encode(frame({ type: 'done', status: 'client_disconnected', aborted: true, persisted: false })));
        controller.close();
      }; } }));
    }
    if (target.endsWith('/abort')) { close(); return json({ accepted: true, status: 'stopping' }); }
    return json({ task_id: taskId, conversation_id: 'empty-first' });
  })['alpha-web-material'];
  const first = await evaluator.startQuestionRun({ question: '开始第一轮' });
  await first.stopGeneration();
  const result = await first.completion;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.details.productSession.conversationId, 'empty-first');
});

test('产品首轮执行已完成时可在评分期间追问，异常中断不判为用户停止', () => {
  const { canSendResearchFollowup } = require('../src/runs/research-turns');
  const run = { origin: 'manual', status: 'scoring', serviceKey: 'alpha-web-material',
    run: { status: 'done', details: { productSession: { conversationId: 'existing' } } } };
  assert.equal(canSendResearchFollowup(run), true);
  assert.equal(canSendResearchFollowup({ ...run, status: 'cancelled' }), false);
  assert.equal(canSendResearchFollowup({ ...run, status: 'error' }), false);
});

test('同一任务的多条消息各自定位步骤，总结独立更新且重放不重复', async () => {
  let send;
  const evaluator = createProductEvaluators(config, async url => {
    if (url.endsWith('/login')) return json({ token: 'fixture', user_id: 'u' });
    if (url.endsWith('/conversation/conversation')) return json({ conversation: { id: 'c' } });
    return new Response(new ReadableStream({ start(controller) {
      send = event => controller.enqueue(new TextEncoder().encode(frame(event)));
    } }));
  })['alpha-web-material'];
  const states = [];
  let content = '';
  const run = await evaluator.startQuestionRun({ question: '原题' }, { onText: part => { content += part; }, onState: value => states.push(value) });
  await until(() => send, Boolean);
  send({ type: 'conversation.created', conversation_id: 'c', seq: 0 });
  send({ type: 'message.created', message_id: 'm1', seq: 1 });
  send({ type: 'text.delta', delta: '第一段🔎。\n\n', seq: 2 });
  send({ ...timeline({ ...step, text_offset: 3 }), seq: 3 });
  send({ type: 'text.delta', delta: '第二段', seq: 4 });
  const delta = { ...summary, phase: 'delta', content: undefined, delta: '初稿', seq: 1 };
  send({ ...timeline(delta), seq: 5 });
  send({ ...timeline(delta), seq: 5 });
  const preview = await until(() => states.at(-1), state => state?.displayEvents.some(event => event.delta === '初稿'));
  assert.equal(preview.displayEvents[0].status, 'running');
  assert.equal(content, '第一段🔎。\n\n第二段');
  send({ ...timeline({ ...step, status: 'success', text_offset: content.length }), seq: 6 });
  send({ ...timeline({ ...summary, seq: 2 }), seq: 7 });
  send({ type: 'message.created', message_id: 'm2', seq: 8 });
  send({ ...timeline({ ...summary, content: '另一条总结' }), seq: 9 });
  send({ ...done, seq: 10 });
  const result = await run.completion;
  assert.equal(result.status, 'done');
  assert.deepEqual(result.details.productMessages, [{ textStart: 0, eventStart: 0 }, { textStart: content.length, eventStart: 2 }]);
  assert.deepEqual(result.details.displayEvents.map(event => [event.type, event.text_offset, event.content || event.status]),
    [[step.type, 3, 'success'], [summary.type, content.length, summary.content], [summary.type, 0, '另一条总结']]);
  assert.equal(preview.displayEvents[0].status, 'running');
});

test('重试历史追问只生成选中轮，失败保留原结果，后续追问使用更新后的上下文', async () => {
  const posts = [];
  let failNext = false;
  const evaluator = createProductEvaluators(config, async (target, init) => {
    const path = new URL(target).pathname;
    if (path.endsWith('/login')) return json({ user_id: 'u', token: 'fixture' });
    if (path.endsWith('/messages/replace') || path.endsWith('/messages')) {
      const body = JSON.parse(init.body);
      posts.push(body);
      if (failNext) return stream({ type: 'done', status: 'failed' });
      return stream({ type: 'conversation.created', conversation_id: body.conversation_id || 'original' },
        { type: 'text.delta', delta: '新回答' + posts.length }, done);
    }
    const last = posts.at(-1);
    assert.ok(path.endsWith(last.task_id));
    return json({ task_id: last.task_id, conversation_id: last.conversation_id || 'original' });
  })['alpha-web-material'];
  const repository = memoryResearchRepository();
  const store = createResearchTurns({ repository, getEvaluator: () => evaluator });
  const session = { conversationId: 'original', userId: 'u', teamType: 'material' };
  const run = { runId: 'retry-test', serviceKey: 'alpha-web-material', origin: 'manual', status: 'done',
    question: '首问', answer: '首答', run: { status: 'done', serviceAddress: evaluator.serviceAddress, details: { productSession: session } } };
  const rows = ['a', 'b', 'c'].map((id, after) => ({ id, after, taskId: 'task-' + id, question: '问' + id, answer: '答' + id, status: 'done', productSession: session,
    productMessageIds: [{ userMessageId: 'user-' + id, assistantMessageId: 'assistant-' + id }] }));
  repository.seed(run.runId, rows);
  const get = () => store.get(run.runId);
  await Promise.all([1, 2].map(() => store.retry(run, 'b', 'u', 'request-b')));
  await until(get, result => result[1].status === 'done');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].conversation_id, 'original');
  assert.equal(posts[0].message_id, 'user-b');
  assert.equal(posts[0].replace_only, true);
  assert.equal(posts[0].content, '问b');
  const saved = await repository.read(run.runId);
  assert.deepEqual([saved[0], saved[2]], [rows[0], rows[2]]);
  assert.equal(saved[1].answer, '新回答1');
  await store.retry(run, 'b', 'u', 'request-b');
  assert.equal(posts.length, 1);
  failNext = true;
  await store.retry(run, 'b', 'u', 'second-attempt');
  const restored = await until(get, result => result[1].retryError);
  assert.equal(restored[1].status, 'done');
  assert.equal(restored[1].answer, '新回答1');
  failNext = false;
  await store.start(run, { question: '问d', after: 3 }, 'd', 'u');
  await until(get, result => result[3]?.status === 'done');
  assert.equal(posts[2].content, '问d');
  assert.equal(posts[2].conversation_id, 'original');
  await store.start(run, { question: '问e', after: 4 }, 'e', 'u');
  await until(get, result => result[4]?.status === 'done');
  assert.equal(posts[3].content, '问e');
  assert.equal(posts[3].conversation_id, 'original');
});

test('产品追问重试使用用户 message_id 的原会话替换接口，失败保留原答', async () => {
  const posts = [];
  let failNext = false;
  const evaluator = createProductEvaluators(config, async (target, init) => {
    const path = new URL(target).pathname;
    if (path.endsWith('/login')) return json({ user_id: 'u', token: 'fixture' });
    if (path.endsWith('/messages/replace') || path.endsWith('/messages')) {
      const body = JSON.parse(init.body);
      posts.push({ path, body });
      if (path.endsWith('/messages/replace')) {
        assert.equal(body.message_id, 'user-2');
        assert.equal(body.replace_only, true);
        assert.equal(body.conversation_id, 'original');
      }
      if (failNext) return stream({ type: 'done', status: 'failed' });
      return stream({ type: 'conversation.created', conversation_id: body.conversation_id || 'original' },
        { type: 'message.created', message_id: 'assistant-' + posts.length, user_message_id: body.message_id || 'user-' + posts.length },
        { type: 'text.delta', delta: '替换后答案' + posts.length }, done);
    }
    const last = posts.at(-1);
    assert.ok(path.endsWith('/' + last.body.task_id));
    return json({ task_id: last.body.task_id, conversation_id: last.body.conversation_id || 'original' });
  })['alpha-web-material'];
  const repository = memoryResearchRepository();
  const store = createResearchTurns({ repository, getEvaluator: () => evaluator });
  const session = { conversationId: 'original', userId: 'u', teamType: 'material' };
  const run = { runId: 'retry-native', serviceKey: 'alpha-web-material', origin: 'manual', status: 'done',
    question: '首问', answer: '首答', run: { status: 'done', serviceAddress: evaluator.serviceAddress,
      details: { productSession: session } } };
  repository.seed(run.runId, [
    { id: 'a', after: 0, question: '问a', answer: '答a', status: 'done', productSession: session,
      productMessageIds: [{ userMessageId: 'user-1', assistantMessageId: 'assistant-1' }] },
    { id: 'b', after: 1, question: '问b', answer: '答b', status: 'done', taskId: 'task-b', productSession: session,
      productMessageIds: [{ userMessageId: 'user-2', assistantMessageId: 'assistant-2' }] },
    { id: 'c', after: 2, question: '问c', answer: '答c', status: 'done', productSession: session,
      productMessageIds: [{ userMessageId: 'user-3', assistantMessageId: 'assistant-3' }] },
  ]);
  await store.retry(run, 'b', 'u', 'native-retry');
  await until(() => store.get(run.runId), rows => rows[1].status === 'done');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path.endsWith('/messages/replace'), true);
  assert.equal(posts[0].body.conversation_id, 'original');
  assert.equal(posts[0].body.previous_task_id, 'task-b');
  assert.equal((await repository.read(run.runId))[1].answer, '替换后答案1');
  assert.equal((await repository.read(run.runId))[2].answer, '答c');

  failNext = true;
  await store.retry(run, 'b', 'u', 'native-retry-failed');
  const restored = await until(() => store.get(run.runId), rows => rows[1].retryError);
  assert.equal(restored[1].status, 'done');
  assert.equal(restored[1].answer, '替换后答案1');
  assert.equal(restored[2].answer, '答c');
});

test('产品追问重试期间展示旧回答和文件，文件快照沿用原任务', async () => {
  let finish;
  const evaluator = {
    serviceAddress: 'https://product.invalid/api/v1/chat/messages',
    async startQuestionRun(body) {
      assert.equal(body.productRetry, true);
      assert.equal(body.productSession.taskId, 'task-old');
      return { run: { id: 'task-new' }, completion: new Promise(resolve => { finish = resolve; }) };
    },
  };
  const repository = memoryResearchRepository();
  const store = createResearchTurns({ repository, getEvaluator: () => evaluator });
  const session = { conversationId: 'original', userId: 'u', teamType: 'material', taskId: 'task-old', messageId: 'user-old' };
  const run = { runId: 'retry-preview', serviceKey: 'alpha-web-material', origin: 'manual', status: 'done',
    question: '首问', answer: '首答', run: { status: 'done', serviceAddress: evaluator.serviceAddress, details: { productSession: session } } };
  const artifactDetails = { artifacts: [{ name: '原文件.csv', url: 'https://product.invalid/files/old.csv', size: 10, source: 'alpha_product' }], productSession: session };
  repository.seed(run.runId, [{ id: 'turn', after: 0, question: '问', answer: '原回答', status: 'done', taskId: 'task-old', productSession: session,
    productMessageIds: [{ userMessageId: 'user-old', assistantMessageId: 'assistant-old' }], artifactDetails }]);

  const running = await store.retry(run, 'turn', 'u', 'retry-preview-key');
  assert.equal(running[0].status, 'running');
  assert.equal(running[0].retrying, true);
  assert.equal(running[0].answer, '原回答');
  assert.equal(running[0].artifacts[0].name, '原文件.csv');
  const snapshot = await store.artifactSnapshot(run, 2);
  assert.equal(snapshot.nativeRunId, 'task-old');
  assert.equal(snapshot.run.details.artifacts[0].name, '原文件.csv');

  finish({ status: 'done', details: { productSession: { ...session, taskId: 'task-new', messageId: 'user-new' } } });
  await until(() => store.get(run.runId), rows => rows[0].status === 'done');
});

test('旧轮次没有 message_id 时按目标 task 快照解析，不猜测题目正文', async () => {
  const posts = [], snapshots = [];
  const evaluator = createProductEvaluators(config, async (target, init) => {
    const path = new URL(target).pathname;
    if (path.endsWith('/login')) return json({ user_id: 'u', token: 'fixture' });
    if (path.endsWith('/messages/replace')) {
      const body = JSON.parse(init.body);
      posts.push(body);
      assert.equal(body.message_id, 'user-from-task');
      assert.equal(body.previous_task_id, 'task-old');
      return stream({ type: 'conversation.created', conversation_id: 'original' }, { type: 'text.delta', delta: '重试回答' }, done);
    }
    if (path.startsWith('/api/v1/chat/tasks/')) {
      const requestedTaskId = decodeURIComponent(path.slice('/api/v1/chat/tasks/'.length));
      snapshots.push(requestedTaskId);
      const taskId = snapshots.length === 1 ? 'task-old' : requestedTaskId;
      return json({ task_id: taskId, conversation_id: 'original', user_id: 'u', user_message_id: snapshots.length === 1 ? 'user-from-task' : 'user-new' });
    }
    throw new Error('unexpected product endpoint: ' + path);
  })['alpha-web-material'];
  const repository = memoryResearchRepository();
  const store = createResearchTurns({ repository, getEvaluator: () => evaluator });
  const session = { conversationId: 'original', userId: 'u', teamType: 'material' };
  const run = { runId: 'retry-legacy', serviceKey: 'alpha-web-material', origin: 'manual', status: 'done',
    question: '首问', answer: '首答', run: { status: 'done', serviceAddress: evaluator.serviceAddress, details: { productSession: session } } };
  repository.seed(run.runId, [{ id: 'turn', after: 0, question: '问', answer: '原回答', status: 'done', taskId: 'task-old', productSession: session }]);

  await store.retry(run, 'turn', 'u', 'retry-legacy-key');
  await until(() => store.get(run.runId), rows => rows[0].status === 'done');
  assert.equal(posts.length, 1);
  assert.deepEqual(snapshots, ['task-old', posts[0].task_id]);
  assert.equal((await repository.read(run.runId))[0].answer, '重试回答');

  const unsafe = { ...run, runId: 'retry-unsafe', run: { ...run.run, details: { productSession: { ...session, taskId: 'root-task', messageId: 'root-user' } } } };
  repository.seed(unsafe.runId, [{ id: 'turn', after: 0, question: '问', answer: '原回答', status: 'done', productSession: session,
    productMessageIds: [{ userMessageId: 'user-without-task' }] }]);
  await assert.rejects(store.retry(unsafe, 'turn', 'u', 'retry-unsafe-key'), { status: 409 });
  assert.equal(posts.length, 1);
});

test('产品首问、追问和历史轮重试直接上传本账号的附件，逐文件失败时停止发送', async t => {
  const { mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { createInputFileStore } = require('../src/input-files/store');
  const directory = mkdtempSync(join(tmpdir(), 'eval-product-inputs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const inputFiles = createInputFileStore({ directory, secret: 'x'.repeat(32) });
  const key = 'alpha-web-material';
  const files = ['首问.csv', '截图.png'].map(name => inputFiles.upload('alice', { name, content: Buffer.from(name).toString('base64') }));
  const posts = [], uploads = [];
  let failUpload = false;
  const evaluators = createProductEvaluators(config, async (target, init) => {
    const path = new URL(target).pathname;
    if (path.endsWith('/login')) return json({ user_id: 'product-alice', token: 'fixture' });
    if (path === '/api/v1/conversation/conversation') return json({ conversation: { id: 'c1' } });
    assert.equal(init.headers.Authorization, 'Bearer fixture');
    if (path === '/api/v1/uploadFile') {
      const file = init.body.get('files');
      assert.equal(await file.text(), file.name);
      uploads.push({ name: file.name, task: init.body.get('taskid') });
      return Response.json({ code: 200, file_metadata: failUpload ? [] : [{ original_filename: file.name, storage_key: file.name }] });
    }
    if (path.endsWith('/messages/replace') || path.endsWith('/messages')) {
      const body = JSON.parse(init.body);
      posts.push(body);
      return stream({ type: 'conversation.created', conversation_id: body.conversation_id || 'c' + posts.length },
        { type: 'message.created', message_id: 'assistant-' + posts.length, user_message_id: 'user-' + posts.length },
        { type: 'text.delta', delta: '回答' }, done);
    }
    const body = posts.at(-1);
    assert.ok(path.endsWith(body.task_id));
    return json({ task_id: body.task_id, conversation_id: body.conversation_id || 'c' + posts.length });
  });
  const runs = new Map();
  const repository = { findIdempotent: async () => null, createIdempotent: async job => ({ created: true, runId: job.runId }),
    save: async job => runs.set(job.runId, structuredClone(job)), get: async id => runs.get(id) };
  const service = createUnifiedEvaluationService({ evaluators, inputFiles, repository, getServiceKeys: () => [key] });
  const body = { question: '读取首问文件', serviceKey: key, attachmentIds: [files[0].id] };
  await assert.rejects(service.createRun(body, { scope: 'evaluation-user:bob', key: 'denied' }), /无法访问/);
  const { runId } = await service.createRun(body, { scope: 'evaluation-user:alice', key: 'first' });
  const first = await until(() => service.get(runId), row => row.status === 'done');
  const turns = createResearchTurns({ repository: memoryResearchRepository(), inputFiles, getEvaluator: () => evaluators[key] });
  await turns.start(first, { question: '读取截图', after: 0, attachmentIds: [files[1].id] }, 'a', 'alice');
  const get = () => turns.get(runId);
  const rows = await until(get, result => result[0].status === 'done');
  assert.equal(rows[0].files[0].name, files[1].name);
  await turns.retry(first, 'a', 'alice', 'retry-a');
  await until(get, result => result[0].status === 'done');
  assert.deepEqual(posts.map(post => post.file_metadata.map(file => file.storage_key)),
    [[files[0].name], [files[1].name], [files[1].name]]);
  assert.deepEqual(uploads.map(file => file.task), [posts[0].task_id, posts[1].task_id, posts[2].task_id]);
  failUpload = true;
  await turns.start(first, { question: '再次查看截图', after: 1, attachmentIds: [files[1].id] }, 'b', 'alice');
  await until(get, result => result[1]?.status === 'failed');
  assert.equal(posts.length, 3);
});

test('简易工作台用产品限定的材料检测模块承载高级研究对话', async () => {
  let payload;
  const evaluators = createProductEvaluators(config, async (target, init) => {
    if (new URL(target).pathname.endsWith('/login')) return json({ user_id: 'u', token: 'fixture', workspace_scope: 'material_inspection_only' });
    if (new URL(target).pathname.endsWith('/conversation/conversation')) return json({ conversation: { id: 'c' } });
    payload = JSON.parse(init.body);
    return stream({ type: 'conversation.created', conversation_id: 'c' }, { type: 'text.delta', delta: '回答' }, done);
  });
  const result = await (await evaluators['alpha-web-research'].startQuestionRun({ question: '测试' })).completion;
  assert.equal(result.status, 'done');
  assert.equal(payload.model_id, 'intelligent-material-inspection');
  assert.equal(payload.team_type, 'advanced_research');
});

test('重试已提交但事件流丢失时从同一任务查回结果', async () => {
  let postedTask;
  let submissions = 0;
  const evaluator = createProductEvaluators(config, async (target, init) => {
    const path = new URL(target).pathname;
    if (path.endsWith('/login')) return json({ user_id: 'u', token: 'fixture' });
    if (path.endsWith('/messages/replace')) {
      submissions++;
      postedTask = JSON.parse(init.body).task_id;
      return stream({ type: 'text.delta', delta: '部分内容' });
    }
    if (path.endsWith('/events')) return new Response('', { status: 410 });
    assert.ok(path.endsWith('/tasks/' + postedTask));
    return json({ task_id: postedTask, conversation_id: 'original', user_message_id: 'user-first',
      messages: [{ role: 'assistant', external_id: 'assistant-first', content: '最终回答', task_id: postedTask }], terminal: done });
  })['alpha-web-material'];
  let answer = '';
  const run = await evaluator.startQuestionRun({ question: '首问', productRetry: true,
    productSession: { conversationId: 'original', taskId: 'original-task', messageId: 'user-first', userId: 'u', teamType: 'material' } },
  { onText: text => { answer += text; }, onTextReset: () => { answer = ''; } });
  const result = await run.completion;
  assert.equal(result.status, 'done');
  assert.equal(answer, '最终回答');
  assert.equal(result.details.productSession.messageId, 'user-first');
  assert.equal(submissions, 1);
});
