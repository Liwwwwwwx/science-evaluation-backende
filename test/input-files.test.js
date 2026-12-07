const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocketServer } = require('ws');
const { createApp } = require('../src/app');
const { createInputFileStore, LIBRARY_PATH } = require('../src/input-files/store');
const { createMissionEvaluator } = require('../src/runs/mission-evaluator');
const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');
const { createResearchTurns } = require('../src/runs/research-turns');
const { memoryResearchRepository } = require('./research-turns-fixture');

async function waitFor(read, until) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const value = await read();
    if (until(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error('测试运行未结束');
}

test('个人附件保存、隔离并在首问和追问中通过限时地址送达', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evaluation-input-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let requestHandler;
  const server = http.createServer((req, res) => requestHandler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let time = Date.now();
  const options = { directory: path.join(root, 'files'), deliveryOrigin: origin, secret: 'f'.repeat(32), now: () => time };
  const inputFiles = createInputFileStore(options);

  const frames = [];
  const ws = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(ws, 'listening');
  t.after(() => new Promise(resolve => ws.close(resolve)));
  ws.on('connection', socket => socket.on('message', async raw => {
    const frame = JSON.parse(raw);
    const texts = [];
    for (const file of frame.file_metadata) {
      const response = await fetch(file.preview_url);
      texts.push(response.ok ? await response.text() : '');
    }
    frames.push({ frame, texts });
    socket.send('[start]读取结果：' + texts.join('、') + '[end]', () => socket.close(1000));
  }));
  const mission = createMissionEvaluator({ url: 'ws://127.0.0.1:' + ws.address().port + '/start', timeoutMs: 3000 });
  const evaluators = { 'mission-material': mission, advanced_research: createMissionEvaluator({
    url: 'ws://127.0.0.1:' + ws.address().port + '/start', serviceKey: 'advanced_research', timeoutMs: 3000,
  }), 'custom-dft': { ...mission, serviceAdapterKey: 'mission-material' } };
  const saved = new Map();
  const keys = new Map();
  const repository = {
    async get(id) { return saved.get(id); },
    async findIdempotent(scope, key) { return keys.get(scope + key); },
    async createIdempotent(row, scope, key, hash) {
      keys.set(scope + key, { runId: row.runId, hash });
      saved.set(row.runId, row);
      return { created: true, runId: row.runId };
    },
    async save(row) { saved.set(row.runId, row); },
    async getAccess(id) { return saved.has(id) ? { origin: 'manual', owner_user_id: 'alice' } : null; },
  };
  const authService = { async authenticate(session) {
    if (!session) throw Object.assign(Error('请登录'), { status: 401 });
    return { id: session, permissions: ['team-services:read', 'team-services:write'] };
  } };
  const evaluations = createUnifiedEvaluationService({ evaluators, inputFiles, repository, getServiceKeys: async () => Object.keys(evaluators) });
  const researchTurns = createResearchTurns({ repository: memoryResearchRepository(), inputFiles, getEvaluator: async () => mission });
  requestHandler = createApp({ token: 'f'.repeat(32), inputFiles, evaluations, researchTurns, authService,
    publicOrigin: origin, runWriteEnabled: true }).listeners('request')[0];

  const get = (target, session = 'alice') => fetch(origin + target, { headers: { cookie: 'evaluation_session=' + session } });
  const post = (target, body, key, session = 'alice') => fetch(origin + target, { method: 'POST', headers: {
    'Content-Type': 'application/json', 'Idempotency-Key': key, cookie: 'evaluation_session=' + session, origin,
  }, body: JSON.stringify(body) });
  const { items } = await (await get('/api/evaluation/unified/services')).json();
  assert.equal(items.find(item => item.key === 'mission-material').supportsInputFiles, true);
  assert.equal(items.find(item => item.key === 'advanced_research').supportsInputFiles, true);
  const bytes = 'ALICE-PROBE-7920';
  const input = { name: '测试文件.txt', content: Buffer.from(bytes).toString('base64') };
  const firstUpload = await post(LIBRARY_PATH, input, 'upload-1');
  assert.equal(firstUpload.status, 201);
  const { file } = await firstUpload.json();
  assert.equal(file.name, input.name);
  const duplicate = await (await post(LIBRARY_PATH, input, 'upload-retry')).json();
  assert.equal(duplicate.file.id, file.id);
  const freshStore = createInputFileStore(options);
  assert.deepEqual(freshStore.list('alice'), [file]);
  assert.deepEqual((await (await get(LIBRARY_PATH, 'bob')).json()).files, []);
  assert.equal((await get(LIBRARY_PATH + '/' + file.id, 'bob')).status, 404);
  assert.equal(await (await get(LIBRARY_PATH + '/' + file.id)).text(), bytes);

  const runs = '/api/evaluation/unified/runs';
  const body = { serviceKey: 'mission-material', question: '读附件', attachmentIds: [file.id] };
  assert.equal((await post(runs, body, 'foreign', 'bob')).status, 404);
  assert.equal(frames.length, 0);
  const start = await post(runs, body, 'r1');
  assert.equal(start.status, 201);
  const { runId } = await start.json();
  const runPath = runs + '/' + runId;
  const first = await waitFor(async () => (await get(runPath)).json(), run => run.status === 'done');
  assert.equal(first.canAttachFiles, true);
  assert.deepEqual(first.run.inputFiles, [file]);
  assert.match(first.answer, new RegExp(bytes));
  assert.equal(JSON.stringify(first).includes('?token='), false);

  const secondUpload = await (await post(LIBRARY_PATH, { name: '第二份.txt', content: Buffer.from('SECOND-2930').toString('base64') }, 'upload-2')).json();
  const followup = { question: '读这次的新文件', after: 0, attachmentIds: [secondUpload.file.id] };
  const accepted = await post(runPath + '/turns', followup, 'turn');
  assert.equal(accepted.status, 202);
  const chat = await waitFor(async () => (await get(runPath + '/turns')).json(), data => data.turns?.[0]?.status === 'done');
  assert.deepEqual(chat.turns[0].files, [secondUpload.file]);
  assert.match(chat.turns[0].answer, /SECOND-2930/);
  assert.equal(frames.length, 2);
  assert.equal(JSON.parse(frames[1].frame.idea).history.length, 2);
  assert.equal((await post(runPath + '/turns', { ...followup, attachmentIds: [file.id] }, 'turn')).status, 409);
  assert.equal((await post(runs, { ...body, attachmentIds: [] }, 'r1')).status, 409);
  assert.equal(items.find(item => item.key === 'custom-dft').supportsInputFiles, true);
  const dftStart = await post(runs, { ...body, serviceKey: 'custom-dft' }, 'dft');
  assert.equal(dftStart.status, 201);
  const dftPath = runs + '/' + (await dftStart.json()).runId;
  const dft = await waitFor(async () => (await get(dftPath)).json(), run => run.status === 'done');
  assert.equal(dft.canFollowUp, false);
  assert.equal(dft.canAttachFiles, false);
  assert.deepEqual(dft.run.inputFiles, [file]);
  assert.match(dft.answer, new RegExp(bytes));
  assert.equal(frames[2].frame.idea, body.question);
  assert.equal(frames[2].frame.has_context, false);
  assert.equal((await post(dftPath + '/turns', followup, 'dft-followup')).status, 409);
  assert.equal(frames.length, 3);
  const deliveryUrl = new URL(frames[0].frame.file_metadata[0].download_url);
  const head = await fetch(deliveryUrl, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(bytes));
  time += 2 * 60 * 60 * 1000 + 1;
  assert.equal((await fetch(deliveryUrl)).status, 404);
  assert.equal(await (await get(LIBRARY_PATH + '/' + file.id)).text(), bytes);
});

test('各 WebSocket 适配器在首问原样发送附件元数据', async t => {
  const { createAlphaRsiEvaluator } = require('../src/runs/alpha-rsi-evaluator');
  const { createLiteratureEvaluator } = require('../src/runs/literature-evaluator');
  const { createMaterialEvaluator } = require('../src/runs/material-evaluator');
  const ws = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(ws, 'listening');
  t.after(() => new Promise(resolve => {
    for (const socket of ws.clients) socket.terminate();
    ws.close(resolve);
  }));
  const url = 'ws://127.0.0.1:' + ws.address().port + '/start';
  const metadata = [{ original_filename: '结构.txt', download_url: 'https://files.example.net/sample' }];
  const adapters = [
    createAlphaRsiEvaluator({ url }),
    createAlphaRsiEvaluator({ url, taskPrefix: 'evaluation-alpha-combined-rsi' }),
    ...['literature', 'literature-aircraft'].map(serviceKey => createLiteratureEvaluator({ serviceKey, url })),
    ...['new-material', 'new-material-rsi'].map(serviceKey => createMaterialEvaluator({ serviceKey, url })),
    createMissionEvaluator({ serviceKey: 'physics-moe', url }),
  ];
  for (const evaluator of adapters) {
    assert.equal(evaluator.supportsInputFiles, true);
    const received = new Promise(resolve => ws.once('connection', socket => {
      socket.once('message', raw => resolve(JSON.parse(raw)));
    }));
    const started = await evaluator.startQuestionRun({ question: '读附件', inputFileMetadata: () => metadata }, { onText() {} });
    try {
      const frame = await received;
      assert.deepEqual(frame.file_metadata, metadata);
      assert.equal(frame.idea || frame.instruction, '读附件');
      assert.equal(frame.history, undefined);
    } finally {
      started.cancel();
      await started.completion;
    }
  }
});
