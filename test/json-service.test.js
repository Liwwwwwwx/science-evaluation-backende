const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WebSocketServer } = require('ws');
const { createServer } = require('node:http');
const { validateProtocol, renderRequest, runJsonExchange, createJsonEvaluator } = require('../src/runs/json-service');
const { createServiceSettings, validateAddress } = require('../src/runs/service-settings');
const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');
const { createApp } = require('../src/app');

const config = (overrides = {}) => ({ requestJson: '{"question":"{{question}}","taskid":"{{taskId}}","history":"{{history}}"}',
  textPath: 'data.answer', textMode: 'append', donePath: 'done', doneValueJson: 'true', errorPath: 'error', ...overrides });

async function socketServer(t, handle) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  server.on('connection', socket => socket.once('message', raw => handle(socket, JSON.parse(raw))));
  t.after(async () => { for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)); });
  return `ws://127.0.0.1:${server.address().port}/test`;
}
function exchange(address, extra = {}) {
  return runJsonExchange({ address, protocol: config(), payload: { question: '连通测试' }, timeoutMs: 500, diagnostics: true, ...extra });
}

test('请求模板按 JSON 值替换：引号、换行、嵌套数组和历史保持原类型', () => {
  const protocol = validateProtocol(config(), 'ws://8.8.8.8/start');
  const question = '"quoted"\n{{taskId}}';
  const history = [{ role: 'user', content: 'previous' }];
  assert.deepEqual(renderRequest(protocol, { question, taskId: 'abc', history }), { question, taskid: 'abc', history });
});

test('接入规则拒绝 HTTP、错误 JSON、缺少题目或结束规则、危险路径和未知变量', () => {
  for (const address of ['http://8.8.8.8/test', 'https://8.8.8.8/test', 'ws://127.0.0.1/test', 'ws://169.254.169.254/test', 'ws://8.8.8.8/test?token=hidden', 'ws://8.8.8.8@127.0.0.1/test']) {
    assert.throws(() => validateAddress(address, 'custom-test', { customProtocol: true }), { code: 'SERVICE_SETTINGS_INVALID' });
  }
  assert.equal(validateAddress('wss://8.8.8.8:443/socket', 'custom-test', { customProtocol: true }), 'wss://8.8.8.8/socket');
  assert.throws(() => validateProtocol(config(), 'http://8.8.8.8/test'));
  for (const change of [{ requestJson: 'oops' }, { requestJson: '[]' }, { requestJson: '{"type":"ping"}' },
    { requestJson: '{"q":"{{question}}","x":"{{unsupported}}"}' }, { requestJson: '{"q":"{{question}}","x":"prefix {{history}}"}' },
    { donePath: '' }, { doneValueJson: '{"nested":true}' }, { textPath: '__proto__.secret' }, { textPath: 'constructor.name' }]) {
    assert.throws(() => validateProtocol(config(change), 'ws://8.8.8.8/test'), { code: 'SERVICE_SETTINGS_INVALID' });
  }
});

test('WebSocket 测试发送一次 JSON，区分握手消息并累积回答，收到结束标记才通过', async t => {
  let requests = 0;
  const address = await socketServer(t, (socket, body) => {
    requests++; assert.equal(body.question, '连通测试');
    socket.send(JSON.stringify({ type: 'connected' }));
    socket.send(JSON.stringify({ data: { answer: '你' }, api_key: 'fixture-hidden' }));
    socket.send(JSON.stringify({ data: { answer: '好' }, done: true }));
  });
  const result = await exchange(address).completion;
  assert.equal(result.status, 'done');
  assert.equal(result.connected, true);
  assert.equal(result.messageCount, 3);
  assert.equal(result.answer, '你好');
  assert.equal(requests, 1);
  assert.doesNotMatch(JSON.stringify(result), /fixture-hidden/);
});

test('实际统一测评使用自填 JSON 和整段替换规则，不套旧服务的自动重试', async t => {
  let requests = 0;
  const address = await socketServer(t, (socket, body) => {
    requests++; assert.equal(body.question, '请解释量子点的主要特征');
    assert.match(body.taskid, /^evaluation-/);
    socket.send(JSON.stringify({ data: { answer: '第一版' } }));
    socket.send(JSON.stringify({ data: { answer: '完整回答' }, done: true }));
  });
  const evaluator = createJsonEvaluator(address, config({ textMode: 'replace' }));
  const evaluations = createUnifiedEvaluationService({ evaluators: { 'custom-example': evaluator }, getServiceKeys: () => ['custom-example'] });
  const run = await evaluations.start({ serviceKey: 'custom-example', question: '请解释量子点的主要特征' });
  assert.equal((await run.nativeCompletion).status, 'done');
  const stored = await evaluations.get(run.runId);
  assert.equal(stored.answer, '完整回答');
  assert.equal(stored.run.adapterKey, 'custom-json');
  assert.equal(requests, 1);
});

test('自定义协议通过指定字段传递附件数组', async t => {
  const files = [{ original_filename: '结构.txt', download_url: 'https://files.example.net/sample' }];
  const received = [];
  const address = await socketServer(t, (socket, body) => {
    received.push(body);
    socket.send(JSON.stringify({ data: { answer: '回答' }, done: true }));
  });
  const evaluator = createJsonEvaluator(address, config({ requestJson: '{"q":"{{question}}","data":{"attachments":"{{files}}"}}' }));
  assert.equal(evaluator.supportsInputFiles, true);
  assert.equal(createJsonEvaluator(address, config()).supportsInputFiles, false);
  assert.throws(() => validateProtocol(config({ requestJson: '{"q":"{{question}}","files":"prefix {{files}}"}' })));
  const run = await evaluator.startQuestionRun({ question: '读附件', inputFileMetadata: () => files });
  assert.equal((await run.completion).status, 'done');
  assert.deepEqual(received, [{ q: '读附件', data: { attachments: files } }]);
});

test('字符串结束值与布尔结束值严格区分，只有握手不算通过', async t => {
  const address = await socketServer(t, socket => socket.send(JSON.stringify({ data: { answer: 'partial' }, done: 'true' })));
  const result = await exchange(address, { timeoutMs: 50 }).completion;
  assert.equal(result.connected, true);
  assert.equal(result.messageCount, 1);
  assert.equal(result.status, 'error');
  assert.match(result.error, /超时/);
});

test('上游断开、无回答结束、错误回包、非 JSON、非文本回答均不会显示测试通过', async t => {
  for (const [frame, expected] of [[null, /连接已关闭/], [{ done: true }, /未提取到回答/],
    [{ error: 'failed', done: true }, /对方返回错误/], ['not json', /超时/], [{ data: { answer: {} } }, /不是字符串/]]) {
    const address = await socketServer(t, socket => {
      if (frame === null) socket.close();
      else socket.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
    });
    const result = await exchange(address).completion;
    assert.equal(result.status, 'error'); assert.match(result.error, expected);
  }
});

test('取消和超大消息会及时断开连接', async t => {
  const address = await socketServer(t, () => {});
  const controller = new AbortController();
  const pending = exchange(address, { signal: controller.signal });
  controller.abort();
  assert.match((await pending.completion).error, /取消/);
  const large = await socketServer(t, socket => socket.send('x'.repeat(1024 * 1024 + 1)));
  assert.equal((await exchange(large).completion).status, 'error');
});

test('不跟随 WebSocket 重定向到其它地址', async t => {
  let targetCalls = 0;
  const target = await socketServer(t, () => { targetCalls++; });
  const server = createServer();
  server.on('upgrade', (_req, socket) => socket.end(`HTTP/1.1 302 Found\r\nLocation: ${target}\r\nContent-Length: 0\r\n\r\n`));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const result = await exchange(`ws://127.0.0.1:${server.address().port}/redirect`).completion;
  assert.equal(result.status, 'error'); assert.equal(targetCalls, 0);
});

// 持久化边界使用内存 SQL 替身，绝不连接配置中的数据库。
function settingsPool(initial = {}) {
  let row = { version: 0, overrides: initial };
  const client = {
    async query(sql, args) {
      if (sql.startsWith('SELECT version, overrides')) return { rows: [structuredClone(row)] };
      if (sql.includes('information_schema.tables')) return { rows: [] };
      if (sql.startsWith('UPDATE public.evaluation_service_settings')) {
        row = { version: row.version + 1, overrides: JSON.parse(args[0]) };
        return { rows: [structuredClone(row)] };
      }
      return { rows: [] };
    }, release() {},
  };
  return { query: client.query, async connect() { return client; } };
}

test('接入 JSON 保存和重新读取一致；运行缓存随规则更新；旧服务保持原适配器', async () => {
  const pool = settingsPool();
  const legacy = { serviceAddress: 'ws://legacy.invalid/start' };
  const options = { pool, defaults: { literature: legacy }, factories: {} };
  const settings = createServiceSettings(options);
  const item = { key: 'custom-example', label: '自填服务', address: 'ws://8.8.8.8/socket', protocol: config(), enabled: true };
  const saved = await settings.save({ version: 0, items: [item] }, 'admin');
  assert.deepEqual(saved.items.find(value => value.key === item.key).protocol, config());
  assert.deepEqual((await createServiceSettings(options).list()).items, saved.items);
  const first = await settings.runtime();
  assert.equal(first.evaluators.literature, legacy);
  assert.equal(first.evaluators[item.key].serviceAdapterKey, 'custom-json');
  assert.equal((await settings.runtime()).evaluators[item.key], first.evaluators[item.key]);
  await settings.save({ version: 1, items: [{ ...item, protocol: config({ textMode: 'replace' }) }] }, 'admin');
  assert.notEqual((await settings.runtime()).evaluators[item.key], first.evaluators[item.key]);
  await assert.rejects(settings.save({ version: 1, items: [item] }, 'admin'), { code: 'SERVICE_SETTINGS_CONFLICT' });
  await assert.rejects(settings.save({ version: 2, items: [{ ...item, protocol: null }] }, 'admin'));
  await assert.rejects(settings.test({ address: 'ws://127.0.0.1/start', protocol: config(), question: 'test' }), { code: 'SERVICE_SETTINGS_INVALID' });
});

test('测试接口仅允许同源 admin POST，不调用保存或测评运行入口', async t => {
  let calls = 0;
  const serviceSettings = {
    async test(input) { assert.equal(input.question, 'test'); calls++; return { connected: true, status: 'done', frames: [] }; },
    async save() { assert.fail('测试不可保存配置'); },
  };
  const authService = { async authenticate(id) {
    if (!id) throw Object.assign(new Error('请登录'), { status: 401 });
    return { id, username: id, permissions: ['team-services:read', 'team-services:write'] };
  } };
  const server = createApp({ token: 'test'.repeat(8), authService, serviceSettings, publicOrigin: 'http://localhost' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/evaluation/unified/service-settings/test`;
  const post = (session, origin = 'http://localhost') => fetch(url, { method: 'POST',
    headers: { cookie: `evaluation_session=${session}`, origin, 'content-type': 'application/json' }, body: '{"question":"test"}' });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await post('member')).status, 403);
  assert.equal((await post('admin', 'http://other.invalid')).status, 403);
  assert.equal((await fetch(url, { headers: { cookie: 'evaluation_session=admin' } })).status, 405);
  assert.equal((await post('admin')).status, 200);
  assert.equal(calls, 1);
});


test('Mission 混合帧：忽略开始帧与 JSON 事件，文本结束标记不进入回答', async t => {
  const address = await socketServer(t, socket => {
    for (const frame of ['[start]', '连通性测试成功', JSON.stringify({ type: 'display.final_answer', content: '重复的总结', phase: 'end' }), '[end]']) socket.send(frame);
  });
  const protocol = config({ textPath: '$', donePath: '$', doneValueJson: '"[end]"' });
  const received = [];
  const result = await exchange(address, { protocol, onText: text => received.push(text) }).completion;
  assert.equal(result.status, 'done'); assert.equal(result.answer, '连通性测试成功');
  assert.deepEqual(received, ['连通性测试成功']); assert.equal(result.messageCount, 4);
  assert.match(result.frames[0], /\[文本\] \[start\]/); assert.match(result.frames[2], /\[JSON\]/);
});

test('JSON 字段模式遇到非 JSON 帧会保留预览并继续等待真实回答', async t => {
  const address = await socketServer(t, socket => {
    socket.send('[start]'); socket.send('heartbeat');
    socket.send(JSON.stringify({ data: { answer: '完整回答' }, done: true }));
  });
  const result = await exchange(address).completion;
  assert.equal(result.status, 'done'); assert.equal(result.answer, '完整回答');
  assert.equal(result.ignoredTextFrames, 2); assert.match(result.frames[1], /heartbeat/);
});

test('文本模式保留独立数字和 JSON 原始值正文，结束控制帧不进入回答', async t => {
  for (const [frames, doneValueJson, expected] of [
    [['[start]', '结果为', '42', ' MPa', '[end]'], '"[end]"', '结果为42 MPa'],
    [['42', '[end]'], '"[end]"', '42'],
    [['-1.20e+3', 'true', 'false', 'null', '[end]'], '"[end]"', '-1.20e+3truefalsenull'],
    [['"正文"', '{"type":"event"}', '[1,2]', 'true'], 'true', '正文'],
  ]) {
    const address = await socketServer(t, socket => { for (const frame of frames) socket.send(frame); });
    const result = await exchange(address, { protocol: config({ textPath: '$', donePath: '$', doneValueJson }) }).completion;
    assert.equal(result.status, 'done'); assert.equal(result.answer, expected);
  }
});

test('只有文本开始结束、仅握手或缺少结束帧不能伪装完整问答成功', async t => {
  for (const frames of [['[start]', '[end]'], ['握手确认'], ['正文但没有结束标记']]) {
    const address = await socketServer(t, socket => { for (const frame of frames) socket.send(frame); socket.close(); });
    const result = await exchange(address, { protocol: config({ textPath: '$', donePath: '$', doneValueJson: '"[end]"' }) }).completion;
    assert.equal(result.status, 'error'); assert.equal(result.connected, true); assert.ok(result.frames.length);
  }
});

test('原始文本预览有界并隐藏常见凭据，解析不成功也能看到回包', async t => {
  const address = await socketServer(t, socket => {
    socket.send('token=private-fixture password="password-fixture" Authorization: Bearer bearer-fixture');
    for (let i = 0; i < 24; i++) socket.send('x'.repeat(6000));
    socket.close();
  });
  const result = await exchange(address).completion;
  assert.equal(result.status, 'error'); assert.equal(result.previewsTruncated, true);
  assert.ok(result.frames.length <= 20); assert.ok(result.frames.every(x => x.length <= 4000));
  assert.ok(result.frames.join('').length <= 32000);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture|password-fixture|bearer-fixture/);
  assert.match(result.frames[0], /已隐藏/);
});
