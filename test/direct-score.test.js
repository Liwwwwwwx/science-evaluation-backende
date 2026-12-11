const test = require('node:test');
const assert = require('node:assert/strict');
const { createDirectScoreService, segmentsOf } = require('../src/scoring/direct-score');
const { createApp } = require('../src/app');

const question = '比较两种材料并说明选择依据';
const answer = '材料甲导热更好，材料乙重量更轻。';
const standard = '比较导热和重量，并说明选择依据';
const response = { score: 80, summary: '综合参考分，标准未指定权重', criteria: [{ criterion: '比较导热和重量', status: 'met', reason: '两者均有比较', evidence: '材料甲导热更好' }], suggestions: ['补充选择依据'] };
const client = (handler, configured = true) => ({ model: 'test-model', isConfigured: () => configured, callJson: handler });

test('直接评分使用给定题目、标准及输出，独立展示各评委结果', async () => {
  const prompts = [];
  const service = createDirectScoreService({ clients: { deepSeekScore: client(async prompt => { prompts.push(prompt); return response; }), qwenScore: client(async () => { throw Error('unavailable'); }) } });
  const result = await service.score({ question, standard, answer });
  assert.equal(result.scores.deepSeekScore.score, 80);
  assert.equal(result.scores.deepSeekScore.criteria[0].evidence, '材料甲导热更好');
  assert.equal(result.scores.qwenScore.status, 'failed');
  for (const value of [question, standard, answer]) assert.ok(prompts[0].includes(value));
});

test('无法核对证据或标准时保留参考分，但不展示未经验证的引用', async () => {
  const invalidEvidence = { ...response, criteria: [{ ...response.criteria[0], evidence: '不存在的引用' }] };
  const service = createDirectScoreService({ clients: { deepSeekScore: client(async () => invalidEvidence), qwenScore: client(async () => ({ ...response, criteria: [{ ...response.criteria[0], criterion: '无关要求' }] })) } });
  const result = await service.score({ question, standard, answer });
  assert.equal(result.scores.deepSeekScore.score, 80);
  assert.equal(result.scores.deepSeekScore.provisional, true);
  assert.equal(result.scores.deepSeekScore.criteria[0].status, 'unclear');
  assert.equal(result.scores.deepSeekScore.criteria[0].evidence, null);
  assert.equal(result.scores.deepSeekScore.criteria[0].evidenceUnverified, true);
  assert.ok(result.scores.deepSeekScore.evidenceWarning);
  assert.equal(result.scores.qwenScore.score, 80);
  assert.equal(result.scores.qwenScore.criteria[0].standardUnverified, true);
  assert.equal(result.scores.qwenScore.provisional, true);
});

test('题库关联标准的评价项不完整时保留参考分并列出缺项', async () => {
  const saved = JSON.stringify({ evaluationCriteria: [{ name: '比较导热和重量' }, { name: '说明选择依据' }] });
  const service = createDirectScoreService({ clients: { deepSeekScore: client(async () => response) } });
  const result = await service.score({ question, standard: saved, answer });
  assert.equal(result.scores.deepSeekScore.score, 80);
  assert.equal(result.scores.deepSeekScore.provisional, true);
  assert.match(result.scores.deepSeekScore.evidenceWarning, /未获得评价/);
  assert.equal(result.scores.deepSeekScore.criteria[1].criterion, '说明选择依据');
  assert.equal(result.scores.deepSeekScore.criteria[1].status, 'unclear');
});

test('逐项引用标准描述原文时不会误判为漏评', async () => {
  const saved = JSON.stringify({ evaluationCriteria: [{ name: '导热比较', description: '比较导热和重量' }] });
  const service = createDirectScoreService({ clients: { deepSeekScore: client(async () => response) } });
  const result = await service.score({ question, standard: saved, answer });
  assert.equal(result.scores.deepSeekScore.score, 80);
  assert.equal(result.scores.deepSeekScore.evidenceWarning, null);
});

test('原文片段编号还原真实内容，关联标准编号允许使用不同的显示文字', async () => {
  const saved = JSON.stringify({ evaluationCriteria: [{ name: '导热比较', description: '比较导热和重量' }] });
  const judge = { ...response, criteria: [{ id: 'C1', criterion: '模型改写的名称', status: 'met', reason: '已比较', evidence: ['A1'] }] };
  const service = createDirectScoreService({ clients: { deepSeekScore: client(async () => judge) } });
  const result = await service.score({ question, standard: saved, answer });
  assert.equal(result.scores.deepSeekScore.criteria[0].criterion, '导热比较');
  assert.equal(result.scores.deepSeekScore.criteria[0].evidence, answer);
  assert.equal(result.scores.deepSeekScore.provisional, false);
});

test('输出分片保留完整原文和 Unicode 字符，并控制片段数量', () => {
  const input = `${'a\n'.repeat(149)}😀${'b'.repeat(400)}`;
  const chunks = segmentsOf(input);
  assert.equal(chunks.map(item => item.text).join(''), input);
  assert.ok(chunks.length <= 3);
  assert.ok(chunks.every(item => !/[\uD800-\uDBFF]$/.test(item.text)));
});

test('模型未给分时重试一次；重复失败不伪造分数或复制另一家结果', async () => {
  let calls = 0;
  const service = createDirectScoreService({ clients: {
    deepSeekScore: client(async () => { calls++; return calls === 1 ? { ...response, score: null } : { ...response, score: '85/100' }; }),
    qwenScore: client(async () => ({ ...response, score: null })),
  } });
  const result = await service.score({ question, standard, answer });
  assert.equal(result.scores.deepSeekScore.score, 85);
  assert.equal(result.scores.deepSeekScore.attempts, 2);
  assert.equal(result.scores.qwenScore.status, 'failed');
  assert.match(result.scores.qwenScore.error, /未返回有效分数/);
  assert.equal(Object.hasOwn(result.scores.qwenScore, 'score'), false);
});

test('模型只返回分数时保留参考分，标明评价不完整', async () => {
  const service = createDirectScoreService({ clients: { deepSeekScore: client(async () => ({ score: 72 })) } });
  const result = await service.score({ question, standard, answer });
  assert.equal(result.scores.deepSeekScore.score, 72);
  assert.equal(result.scores.deepSeekScore.provisional, true);
  assert.match(result.scores.deepSeekScore.evidenceWarning, /逐项评价/);
});

test('凭据脱敏、无模型、并发上限及超时均明确处理', async () => {
  let prompt = '';
  const service = createDirectScoreService({ clients: { deepSeekScore: client(async p => { prompt = p; return response; }) } });
  const result = await service.score({ question, standard, answer: `${answer}\nPASSWORD=temporary-example-password` });
  assert.equal(result.redacted, true);
  assert.ok(!prompt.includes('temporary-example-password'));
  await assert.rejects(createDirectScoreService({ clients: {} }).score({ question, standard, answer }), { status: 503 });
  const busy = createDirectScoreService({ clients: { deepSeekScore: client(() => new Promise(() => {})) }, maxActive: 1, timeoutMs: 20 });
  const first = busy.score({ question, standard, answer });
  // 已满时直接返回繁忙，甚至不会进入附件格式校验。
  await assert.rejects(busy.score({ question, standard, answer, attachments: 'invalid' }), { status: 429 });
  assert.equal((await first).scores.deepSeekScore.status, 'failed');
});

test('跨分片凭据先整体脱敏，编号证据还原为原文', async () => {
  const original = `${'甲'.repeat(285)} PASSWORD=temporary-example-password 后续说明😀`;
  let prompt;
  const judge = { ...response, criteria: [{ ...response.criteria[0], evidence: ['A1', 'A2'] }] };
  const service = createDirectScoreService({ clients: { deepSeekScore: client(async p => { prompt = p; return judge; }) } });
  const result = await service.score({ question, standard, answer: original });
  assert.equal(result.redacted, true);
  assert.ok(!prompt.includes('temporary-example-password'));
  assert.ok(!prompt.includes('example-password'));
  assert.equal(result.scores.deepSeekScore.criteria[0].evidence, segmentsOf(original).map(segment => segment.text).join('\n'));
  assert.equal(result.scores.deepSeekScore.provisional, false);
});

test('直接评分对登录用户和服务令牌分别限制每 15 分钟调用次数', async t => {
  let calls = 0;
  const directScore = { async score() { calls++; return {}; } };
  const authService = { async authenticate(value) { return { id: value, permissions: ['team-services:write'] }; } };
  const server = createApp({ token: 'z'.repeat(32), directScore, authService, publicOrigin: 'http://localhost' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/evaluation/direct-score`;
  const body = JSON.stringify({ question, answer, standard: { type: 'text', text: standard } });
  const send = headers => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  const user = { cookie: 'evaluation_session=alice', origin: 'http://localhost' };
  for (let i = 0; i < 20; i++) assert.equal((await send(user)).status, 200);
  const limited = await send(user);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, 'DIRECT_SCORE_RATE_LIMITED');
  assert.equal((await send({ cookie: 'evaluation_session=bob', origin: 'http://localhost' })).status, 200);
  const token = { authorization: `Bearer ${'z'.repeat(32)}` };
  for (let i = 0; i < 20; i++) assert.equal((await send(token)).status, 200);
  assert.equal((await send(token)).status, 429);
  assert.equal(calls, 41);
});

test('接口要求登录、写权限和同源；关联标准必须属于当前题目版本', async t => {
  const authService = { async authenticate(value) { if (!value) throw Object.assign(Error('请登录'), { status: 401 }); return { id: 'u', permissions: value === 'reader' ? ['team-services:read'] : value === 'write-only' ? ['team-services:write'] : ['team-services:read', 'team-services:write'] }; } };
  const standardId = '11111111-1111-4111-8111-111111111111';
  let called = 0;
  const directScore = { async score(input) { called++; return { input }; } };
  const questionBank = { async get(id, version) { assert.equal(id, 'q'); assert.equal(version, 'v1'); return { question, status: 'active' }; } };
  const standardsRepository = { async list() { return { items: [{ id: standardId, question, content: { evaluationCriteria: [{ name: '比较导热和重量' }] } }] }; } };
  const server = createApp({ token: 'x'.repeat(32), authService, directScore, questionBank, standardsRepository, publicOrigin: 'http://localhost' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/evaluation/direct-score`;
  const payload = { question, answer, standard: { type: 'saved', questionId: 'q', datasetVersion: 'v1', id: standardId } };
  const send = (headers, body = payload) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await send({ origin: 'http://localhost' })).status, 401);
  assert.equal((await send({ origin: 'http://localhost', cookie: 'evaluation_session=reader' })).status, 403);
  assert.equal((await send({ origin: 'http://localhost', cookie: 'evaluation_session=write-only' })).status, 403);
  assert.equal((await send({ origin: 'http://evil', cookie: 'evaluation_session=writer' })).status, 403);
  const headers = { origin: 'http://localhost', cookie: 'evaluation_session=writer' };
  assert.equal((await send(headers, { ...payload, standard: { ...payload.standard, id: '22222222-2222-4222-8222-222222222222' } })).status, 404);
  assert.equal((await send(headers, { ...payload, question: '另一道题目内容不同' })).status, 409);
  const result = await (await send(headers)).json();
  assert.equal(called, 1);
  assert.match(result.input.standard, /比较导热和重量/);
  assert.equal(result.input.answer, answer);
});

test('受信服务端可用 Bearer 服务令牌直接评分，错误令牌仍按未登录处理', async t => {
  let called = 0;
  const directScore = { async score(input) { called++; return { input }; } };
  const authService = { async authenticate() { throw Object.assign(Error('请先登录'), { status: 401 }); } };
  const server = createApp({ token: 'y'.repeat(40), directScore, authService, publicOrigin: 'http://localhost' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/evaluation/direct-score`;
  const body = JSON.stringify({ question, answer, standard: { type: 'text', text: standard } });
  // 错误令牌：回落会话路径，未登录返回 401。
  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' }, body })).status, 401);
  // 正确令牌：无需会话与 Origin，直接评分。
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${'y'.repeat(40)}` }, body });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).input.answer, answer);
  assert.equal(called, 1);
  // 令牌调用方输入缺失标准时走正常参数校验，不依赖登录服务。
  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${'y'.repeat(40)}` }, body: JSON.stringify({ question, answer }) })).status, 400);
});

test('文字附件随答案发送，评委引用附件片段时还原文件名', async () => {
  let prompt = "";
  const judge = { ...response, criteria: [{ id: 'C1', criterion: '比较导热和重量', status: 'met', reason: '附件给出了比较', evidence: ['F1'] }] };
  const service = createDirectScoreService({ clients: {
    deepSeekScore: { model: 'test-model', supportsImages: false, isConfigured: () => true, callJson: async value => { prompt = value; return judge; } },
  } });
  const content = Buffer.from('附件内容：材料甲导热更好。', 'utf8').toString('base64');
  const result = await service.score({ question, standard, answer: '', attachments: [{ filename: 'notes.md', content }] });
  assert.match(prompt, /文字附件片段/);
  assert.match(prompt, /notes\.md/);
  assert.match(prompt, /材料甲导热更好/);
  assert.match(result.scores.deepSeekScore.criteria[0].evidence, /\[附件：notes\.md\]/);
  assert.equal(result.attachments[0].state, 'included');
});

test('图片附件只发给支持视觉的评委，未接收时明确提示', async () => {
  const calls = {};
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const imageJudge = { ...response, criteria: [{ ...response.criteria[0], evidence: ['attachment:1'] }] };
  const service = createDirectScoreService({ clients: {
    deepSeekScore: { model: 'vision-model', supportsImages: true, isConfigured: () => true, callJson: async (prompt, options) => { calls.vision = { prompt, options }; return imageJudge; } },
    qwenScore: { model: 'text-model', supportsImages: false, isConfigured: () => true, callJson: async (prompt, options) => { calls.text = { prompt, options }; return response; } },
  } });
  const result = await service.score({ question, standard, answer, attachments: [{ filename: 'chart.png', content: png }] });
  assert.equal(calls.vision.options.images.length, 1);
  assert.match(calls.vision.prompt, /本次请求附带图片附件编号/);
  assert.equal(calls.text.options.images, undefined);
  assert.match(calls.text.prompt, /没有附带图片/);
  assert.equal(result.scores.deepSeekScore.imagesSent, 1);
  assert.equal(result.scores.deepSeekScore.attachmentWarning, null);
  assert.match(result.scores.deepSeekScore.criteria[0].evidence, /图片附件：chart\.png/);
  assert.equal(result.scores.qwenScore.imagesSent, 0);
  assert.match(result.scores.qwenScore.attachmentWarning, /本评委未接收图片/);
});

test('无法读取的附件不冒充已评分内容，并在提示中列出', async () => {
  let prompt = "";
  const service = createDirectScoreService({ clients: {
    deepSeekScore: { model: 'test-model', supportsImages: false, isConfigured: () => true, callJson: async value => { prompt = value; return response; } },
  } });
  const content = Buffer.from([0x00, 0x01, 0x02, 0x03]).toString('base64');
  const result = await service.score({ question, standard, answer, attachments: [{ filename: 'blob.bin', content }] });
  assert.equal(result.attachments[0].state, 'unreadable');
  assert.match(prompt, /无法读取正文，未纳入评分/);
  assert.match(result.scores.deepSeekScore.attachmentWarning, /无法读取正文：blob\.bin/);
});

test('附件数量和大小受限', async () => {
  const service = createDirectScoreService({ clients: { deepSeekScore: client(async () => response) } });
  const content = Buffer.from('附件').toString('base64');
  await assert.rejects(service.score({ question, standard, answer, attachments: Array.from({ length: 7 }, (_, index) => ({ filename: `a${index}.txt`, content })) }), /最多随答案提交 6 个附件/);
  await assert.rejects(service.score({ question, standard, answer, attachments: [{ filename: 'bad.txt', content: 'not-base64!' }] }), /内容无效/);
});

test('常规大小的 CSV 不再被旧上限截断，行数完整交给评委', async () => {
  let prompt = "";
  const service = createDirectScoreService({ clients: {
    deepSeekScore: { model: 'test-model', supportsImages: false, isConfigured: () => true, callJson: async value => { prompt = value; return response; } },
  } });
  const rows = ['coordinate_x,coordinate_y,load_mN,status', ...Array.from({ length: 441 }, (_, index) => `${index}.000,${(index * 7) % 500}.500,${(index / 7).toFixed(6)},contact`)];
  const content = Buffer.from(rows.join('\n'), 'utf8').toString('base64');
  const result = await service.score({ question, standard, answer, attachments: [{ filename: 'bonding_points.csv', content }] });
  assert.equal(result.attachments[0].state, 'included');
  assert.equal(result.attachments[0].totalLines, 442);
  assert.match(prompt, /440\.000,.*contact/);
});

test('附件正文不再截断，超过六万字符也完整交给评委', async () => {
  let prompt = "";
  const service = createDirectScoreService({ clients: {
    deepSeekScore: { model: 'test-model', supportsImages: false, isConfigured: () => true, callJson: async value => { prompt = value; return response; } },
  } });
  const rows = ['x,y,z,payload', ...Array.from({ length: 1100 }, (_, index) => `${index}.000,${index * 3}.500,${index / 7},${'p'.repeat(40)}`)];
  const content = Buffer.from(rows.join('\n'), 'utf8').toString('base64');
  const result = await service.score({ question, standard, answer, attachments: [{ filename: 'big.csv', content }] });
  const attachment = result.attachments[0];
  assert.equal(attachment.state, 'included');
  assert.ok(attachment.characters > 60000);
  assert.equal(attachment.totalLines, 1101);
  assert.match(prompt, /1099\.000,.*p{10}/);
  assert.doesNotMatch(prompt, /未纳入评分/);
  assert.equal(result.scores.deepSeekScore.attachmentWarning, null);
});

test('模型上下文超限时明确失败且不重试', async () => {
  let calls = 0;
  const service = createDirectScoreService({ clients: {
    deepSeekScore: { model: 'test-model', supportsImages: false, isConfigured: () => true, callJson: async () => { calls++; throw Object.assign(new Error('输入超出模型上下文'), { code: 'MODEL_CONTEXT_EXCEEDED' }); } },
  } });
  const result = await service.score({ question, standard, answer });
  assert.equal(calls, 1);
  assert.equal(result.scores.deepSeekScore.status, 'failed');
  assert.match(result.scores.deepSeekScore.error, /超出模型上下文/);
});

test('评委接口把上下文超限识别为独立错误', async () => {
  const { createJudgeClient } = require('../src/scoring/clients');
  const client = createJudgeClient({ apiKey: 'k', baseUrl: 'https://example.com', model: 'm', fetch: async () => new Response(JSON.stringify({ error: { message: "This model's maximum context length is 65536 tokens" } }), { status: 400, headers: { 'content-type': 'application/json' } }) });
  await assert.rejects(client.callJson('hi'), error => error.code === 'MODEL_CONTEXT_EXCEEDED');
});

test('CSV 程序核验结果可直接作为依据，不再标记待核验', async () => {
  let prompt = "";
  const judge = { ...response, criteria: [{ id: 'C1', criterion: '比较导热和重量', status: 'met', reason: 'CSV 统计与判断一致', evidence: ['CHECK:1'] }] };
  const service = createDirectScoreService({ clients: {
    deepSeekScore: { model: 'test-model', supportsImages: false, isConfigured: () => true, callJson: async value => { prompt = value; return judge; } },
  } });
  const rows = ['row_0based,col_0based,x_um,y_um,force_mN,state', '0,0,-500,-500,1.5,有效接触', '0,1,-450,-500,0,未接触', '1,1,-450,-450,2.5,有效接触'];
  const content = Buffer.from(rows.join('\n'), 'utf8').toString('base64');
  const result = await service.score({ question, standard, answer: '', attachments: [{ filename: 'points.csv', content }] });
  assert.match(prompt, /程序核验/);
  assert.match(prompt, /CHECK:1（points\.csv）/);
  const criterion = result.scores.deepSeekScore.criteria[0];
  assert.equal(criterion.evidenceUnverified, undefined);
  assert.match(criterion.evidence, /\[程序核验：points\.csv\]/);
  assert.match(criterion.evidence, /坐标对 \(row_0based,col_0based\) 唯一 3\/3/);
  assert.equal(result.attachments[0].checked, true);
});

test('评委直接引用程序核验统计文字时也能还原来源', async () => {
  const judge = { ...response, criteria: [{ id: 'C1', criterion: '比较导热和重量', status: 'met', reason: '统计一致', evidence: ['坐标对 (row_0based,col_0based) 唯一 3/3'] }] };
  const service = createDirectScoreService({ clients: {
    deepSeekScore: { model: 'test-model', supportsImages: false, isConfigured: () => true, callJson: async () => judge },
  } });
  const rows = ['row_0based,col_0based,x_um,y_um', '0,0,-500,-500', '0,1,-450,-500', '1,1,-450,-450'];
  const content = Buffer.from(rows.join('\n'), 'utf8').toString('base64');
  const result = await service.score({ question, standard, answer: '', attachments: [{ filename: 'points.csv', content }] });
  const criterion = result.scores.deepSeekScore.criteria[0];
  assert.equal(criterion.evidenceUnverified, undefined);
  assert.match(criterion.evidence, /\[程序核验：points\.csv\]/);
});
