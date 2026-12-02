const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readRunArtifact, MAX_ARTIFACT_BYTES } = require('../src/runs/artifacts');
const { withAnswerArtifacts } = require('../src/runs/answer-artifacts');
const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');
const { createApp } = require('../src/app');
function run(url = 'http://127.0.0.1:1115/new-material/tasks/task-1/assets/model.glb') {
  return { nativeRunId: 'task-1', run: { serviceAddress: 'ws://127.0.0.1:1115/new-material/start', details: { artifacts: [{ url }] } } };
}
test('产物只读代理按运行内索引读取，保持GLB字节并禁止重定向', async () => {
  let calls = 0;
  const result = await readRunArtifact(run(), 0, { fetchImpl: async (url, options) => {
    calls++; assert.equal(url.pathname, '/new-material/tasks/task-1/assets/model.glb'); assert.equal(options.redirect, 'error'); assert.ok(options.signal);
    return new Response(new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0]));
  } });
  assert.equal(calls, 1); assert.equal(result.contentType, 'model/gltf-binary'); assert.equal(result.filename, 'model.glb'); assert.deepEqual([...result.body], [103, 108, 84, 70, 0]);
});
test('代理拒绝缺失索引、任意URL、其他任务、凭据、重编码、SVG和未知类型', async () => {
  const never = async () => { throw Error('不应联网'); };
  for (const index of [-1, 1, 0.5, NaN]) await assert.rejects(readRunArtifact(run(), index, { fetchImpl: never }), { status: 404 });
  for (const url of ['http://evil.invalid/a.png', 'http://127.0.0.1:1115/new-material/tasks/other/assets/a.png', 'http://u:p@127.0.0.1:1115/files/a.png', 'http://127.0.0.1:1115/files/%252e.png', 'file:///tmp/a.png', 'http://127.0.0.1:1115/files/%2fetc.png']) await assert.rejects(readRunArtifact(run(url), 0, { fetchImpl: never }), { status: 403 });
  for (const extension of ['svg', 'exe']) await assert.rejects(readRunArtifact(run(`http://127.0.0.1:1115/files/a.${extension}`), 0, { fetchImpl: never }), { status: 415 });
});
test('自动重试产物允许已记录的第二次任务，拒绝其他任务', async () => {
  const sample = run('http://127.0.0.1:1115/new-material/tasks/task-2/assets/model.glb');
  sample.run.details.autoRetry = { taskId: 'task-2' };
  const result = await readRunArtifact(sample, 0, { fetchImpl: async () => new Response('retry') });
  assert.equal(result.body.toString(), 'retry');
  sample.run.details.artifacts[0].url = 'http://127.0.0.1:1115/new-material/tasks/other/assets/model.glb';
  await assert.rejects(readRunArtifact(sample, 0, { fetchImpl: async () => { throw Error('不应联网'); } }), { status: 403 });
});
test('代理允许固定公开产物源，对上游失败与大小超限给出可恢复错误', async () => {
  assert.equal((await readRunArtifact(run('https://www.science42.tech/alpha/materials/modelfiles/a.png'), 0, { fetchImpl: async () => new Response('png') })).contentType, 'image/png');
  for (const fetchImpl of [async () => new Response('', { status: 404 }), async () => { throw Error('redirect'); }]) await assert.rejects(readRunArtifact(run(), 0, { fetchImpl }), { status: 502 });
  await assert.rejects(readRunArtifact(run(), 0, { fetchImpl: async () => new Response('x', { headers: { 'content-length': String(MAX_ARTIFACT_BYTES + 1) } }) }), { status: 413 });
  await assert.rejects(readRunArtifact(run(), 0, { fetchImpl: async () => new Response(new Uint8Array(MAX_ARTIFACT_BYTES + 1)) }), { status: 413 });
});
test('Physics MoE 只读取本次对话登记过的产物', async () => {
  const uuid = '11111111-1111-4111-8111-111111111111';
  const taskId = `evaluation-physics-moe-${uuid}`;
  for (const [folder, bucket] of [[uuid, 'jupyterfile-shell'], [taskId, 'jupyterfile-dev-user']]) {
    const storageKey = `moe/${folder}/artifact/plot.png`;
    const url = `https://www.science42.tech/minio/${bucket}/${storageKey}?signature=fixture`;
    const sample = { ...run(url), serviceKey: 'physics-moe', nativeRunId: taskId };
    const details = sample.run.details;
    details.protocolFrames = [{ type: 'turn_complete', data: { run_id: 'upstream-run', conversation_id: taskId } }];
    details.displayEvents = [{ type: 'display.artifact', run_id: 'upstream-run', file_metadata: [{ taskid: 'upstream-run', storage_key: storageKey, download_url: url }] }];
    assert.equal((await readRunArtifact(sample, 0, { fetchImpl: async () => new Response('png') })).filename, 'plot.png');
    details.artifacts[0].url = url.replace('signature=fixture', 'signature=unregistered');
    await assert.rejects(readRunArtifact(sample, 0, { fetchImpl: async () => { throw Error('不应联网'); } }), { status: 403 });
    details.artifacts[0].url = url;
    details.protocolFrames[0].data.conversation_id = 'other';
    await assert.rejects(readRunArtifact(sample, 0, { fetchImpl: async () => { throw Error('不应联网'); } }), { status: 403 });
  }
});
test('1110 ALPHA 产物允许同源的本次 alloy 任务路径，拒绝其他任务和服务', async () => {
  const url = 'http://127.0.0.1:1115/alloy/tasks/task-1/assets/summary.md';
  const sample = { ...run(url), serviceKey: 'alpha-rsi' };
  const result = await readRunArtifact(sample, 0, { fetchImpl: async () => new Response('# summary') });
  assert.equal(result.contentType, 'text/plain; charset=utf-8');
  assert.equal(result.body.toString(), '# summary');
  const never = async () => { throw Error('不应联网'); };
  await assert.rejects(readRunArtifact({ ...run(url), serviceKey: 'alloy' }, 0, { fetchImpl: never }), { status: 403 });
  await assert.rejects(readRunArtifact({ ...run(url.replace('/task-1/', '/other/')), serviceKey: 'alpha-rsi' }, 0, { fetchImpl: never }), { status: 403 });
  await assert.rejects(readRunArtifact({ ...run(url.replace('127.0.0.1', 'example.com')), serviceKey: 'alpha-rsi' }, 0, { fetchImpl: never }), { status: 403 });
});
test('HTTP产物读取保留会话与读权限校验，无产物404，非法ID400', async t => {
  const server = createApp({ token: 'x'.repeat(32), publicOrigin: 'http://localhost', authService: { authenticate: async token => {
    if (!token) throw Object.assign(Error('请登录'), { status: 401 });
    return { id: token, permissions: token === 'reader' ? ['team-services:read'] : [] };
  } }, evaluations: { assertRunAccess: async () => ({ owned: true }), get: async () => run() } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const root = `http://127.0.0.1:${server.address().port}/api/evaluation/unified/runs`;
  const url = `${root}/11111111-1111-4111-8111-111111111111/artifacts/1`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { cookie: 'evaluation_session=denied' } })).status, 403);
  assert.equal((await fetch(url, { headers: { cookie: 'evaluation_session=reader' } })).status, 404);
  assert.equal((await fetch(`${root}/bad-id/artifacts/0`, { headers: { cookie: 'evaluation_session=reader' } })).status, 400);
  assert.equal((await fetch(url, { method: 'POST', headers: { cookie: 'evaluation_session=reader' } })).status, 405);
});


test('源码和表格扩展以不可执行的文本类型读取，同时保留来源校验', async () => {
  for (const extension of ['js', 'html', 'ts', 'py', 'markdown', 'tsv', 'jsonl']) {
    const result = await readRunArtifact(run(`http://127.0.0.1:1115/files/a.${extension}`), 0, { fetchImpl: async () => new Response('<script>alert(1)</script>') });
    assert.match(result.contentType, /^text\//);
  }
});

test('源码代理响应禁止嗅探和脚本执行', async t => {
  const http = require('node:http');
  const upstream = http.createServer((_req, res) => res.end('<script>alert(1)</script>'));
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); t.after(() => upstream.close());
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const sample = run(`${origin}/files/a.html`); sample.run.serviceAddress = `${origin}/start`;
  const server = createApp({ token: 'x'.repeat(32), publicOrigin: 'http://localhost', authService: { authenticate: async () => ({ id: 'reader', permissions: ['team-services:read'] }) }, evaluations: { assertRunAccess: async () => ({ owned: true }), get: async () => sample } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/evaluation/unified/runs/11111111-1111-4111-8111-111111111111/artifacts/0`, { headers: { cookie: 'evaluation_session=reader' } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/plain/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-security-policy'), /sandbox; default-src 'none'/);
});

test('Mission 文件只允许读取固定存储桶下本任务及其补充任务的产物', async () => {
  const root = 'https://www.science42.tech/minio/jupyterfile-science-evaluation/agent_outputs/';
  const sample = { ...run(root + 'task-1/plots/a.png'), serviceKey: 'advanced_research' };
  const result = await readRunArtifact(sample, 0, { fetchImpl: async () => new Response('png') });
  assert.equal(result.contentType, 'image/png');
  for (const url of [root + 'task-12/a.png', root + 'task-1/%252e/a.png', root.replace('science-evaluation', 'other') + 'task-1/a.png']) {
    sample.run.details.artifacts[0].url = url;
    await assert.rejects(readRunArtifact(sample, 0), { status: 403 });
  }
});

test('历史答卷的本任务文件链接补入产物列表，沿用原索引和运行读权限', async t => {
  const received = [];
  const upstream = require('node:http').createServer((req, res) => {
    received.push(req.url);
    res.end('def solve():\n    return 42\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  const root = origin + '/new-material/tasks/task-1/assets/';
  const id = '11111111-1111-4111-8111-111111111111';
  const sample = run(root + 'data.csv?signature=registered');
  Object.assign(sample, { runId: id, status: 'done', serviceKey: 'new-material',
    answer: [
      '[源码][source]',
      '[同源但无任务归属](' + origin + '/files/private.py)',
      '[其他任务](' + origin + '/new-material/tasks/another/assets/private.py)',
      '[外部地址](https://elsewhere.invalid/new-material/tasks/task-1/assets/example.py)',
      '\u0060' + root + 'inline.py\u0060',
      '<think>[隐藏](' + root + 'hidden.py)</think>',
      '',
      '[source]: ' + root + 'solver.py?signature=fixture',
      '[unused]: ' + root + 'not-linked.py',
    ].join('\n') });
  sample.run.serviceAddress = origin + '/new-material/start';
  sample.run.status = 'done';
  sample.run.details.displayEvents = [
    { type: 'display.final_answer', phase: 'end', content: '[数据](' + root + 'data.csv?signature=second)' },
    { type: 'display.team_output', phase: 'end', content: '<a href="' + root + 'model.zip">压缩包</a>' },
  ];
  const evaluations = createUnifiedEvaluationService({ repository: { get: async () => sample,
    getAccess: async () => ({ origin: 'manual', owner_user_id: 'owner' }) } });
  const server = createApp({ token: 'x'.repeat(32), publicOrigin: 'http://localhost', authService: { authenticate: async owner => ({ id: owner, permissions: ['team-services:read'] }) }, evaluations });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const api = 'http://127.0.0.1:' + server.address().port + '/api/evaluation/unified/runs/' + id;
  const owner = { headers: { cookie: 'evaluation_session=owner' } };
  const record = await (await fetch(api, owner)).json();
  assert.deepEqual(record.run.details.artifacts, [
    { url: root + 'data.csv?signature=registered' },
    { name: 'solver.py', url: root + 'solver.py?signature=fixture', source: 'answer_link' },
    { name: 'model.zip', url: root + 'model.zip', source: 'answer_link' },
  ]);
  assert.deepEqual(received, []);
  assert.equal(sample.run.details.artifacts.length, 1);
  assert.equal((await fetch(api + '/artifacts/1', { headers: { cookie: 'evaluation_session=other' } })).status, 404);
  const result = await fetch(api + '/artifacts/1', owner);
  assert.equal(result.status, 200);
  assert.match(result.headers.get('content-type'), /^text\/plain/);
  assert.match(await result.text(), /return 42/);
  assert.deepEqual(received, ['/new-material/tasks/task-1/assets/solver.py?signature=fixture']);
});

test('MOE 正文链接只接受同一已完成对话的文件目录', async () => {
  const uuid = '11111111-1111-4111-8111-111111111111';
  const taskId = 'evaluation-physics-moe-' + uuid;
  const root = 'https://www.science42.tech/minio/jupyterfile-shell/moe/';
  const link = root + uuid + '/out/solver.py?signature=fixture';
  const sample = { ...run(), serviceKey: 'physics-moe', nativeRunId: taskId, status: 'done',
    answer: '[源码](' + link + ') [另一任务](' + root + uuid.replace(/^1/, '2') + '/private.py)' };
  sample.run.details.artifacts = [];
  assert.deepEqual((await withAnswerArtifacts(sample)).run.details.artifacts, []);
  sample.run.details.protocolFrames = [{ type: 'turn_complete', data: { run_id: 'upstream-run', conversation_id: taskId } }];
  const resolved = await withAnswerArtifacts(sample);
  assert.deepEqual(resolved.run.details.artifacts, [{ name: 'solver.py', url: link, source: 'answer_link' }]);
  assert.equal((await readRunArtifact(resolved, 0, { fetchImpl: async () => new Response('print(42)') })).body.toString(), 'print(42)');
  assert.deepEqual(await withAnswerArtifacts(resolved), resolved);
});
