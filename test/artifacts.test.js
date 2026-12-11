const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readRunArtifact, MAX_ARTIFACT_BYTES } = require('../src/runs/artifacts');
const { withAnswerArtifacts } = require('../src/runs/answer-artifacts');
const { createUnifiedEvaluationService } = require('../src/runs/unified-evaluation.service');
const { createApp } = require('../src/app');
const { createArtifactSigner } = require('../src/runs/artifact-signer');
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

function moeArtifact(query) {
  const uuid = '11111111-1111-4111-8111-111111111111';
  const taskId = `evaluation-physics-moe-${uuid}`;
  const key = `moe/${uuid}/artifact/plot.png`;
  const bucket = 'jupyterfile-shell';
  const address = `https://www.science42.tech/minio/${bucket}/${key}?${query}`;
  const sample = { ...run(address), serviceKey: 'physics-moe', nativeRunId: taskId };
  sample.run.details.protocolFrames = [{ type:'turn_complete', data:{ run_id:'upstream-run', conversation_id:taskId } }];
  sample.run.details.displayEvents = [{ type:'display.artifact', run_id:'upstream-run', file_metadata:[{ taskid:'upstream-run', storage_key:key, download_url:address }] }];
  return { sample, bucket, key, address };
}

test('已登记的过期 MoE 产物续签时保留对象版本，仍用原文件名和类型', async () => {
  for (const query of ['Expires=1&Signature=fixture', 'X-Amz-Date=20000101T000000Z&X-Amz-Expires=60&X-Amz-Signature=fixture']) {
    const { sample, bucket, key } = moeArtifact(query + '&versionId=old-version');
    await assert.rejects(readRunArtifact(sample, 0, { fetchImpl: assert.fail }), { status:410, code:'ARTIFACT_LINK_EXPIRED' });
    const result = await readRunArtifact(sample, 0, {
      signArtifact: async object => {
        assert.deepEqual(object, { bucket, key, versionId:'old-version' });
        return 'https://storage.example.test/plot.png?new-signature=fixture';
      },
      fetchImpl: async (url, options) => {
        assert.equal(url.origin, 'https://storage.example.test');
        assert.equal(options.redirect, 'error');
        return new Response('image bytes');
      },
    });
    assert.equal(result.contentType, 'image/png');
    assert.equal(result.filename, 'plot.png');
    assert.equal(result.body.toString(), 'image bytes');
  }
});

const evaluationBucket = 'jupyterfile-science-evaluation';
const literatureBucket = 'materials-literature-results';
const objectUrl = (bucket, key) => `https://www.science42.tech/minio/${bucket}/${key}?Expires=1&Signature=fixture`;
const taskDigest = taskId => createHash('sha256').update(taskId).digest('hex');

test('不同模块的任务目录及自动重试目录共享一个续签入口', async () => {
  const cases = [
    ['mission-material', 'react_task-1_s3', 'answer_link'],
    ['advanced_research', 'task-1', 'answer_link'],
    ['alpha-combined-rsi', 'task-1'],
    ['new-material-rsi', 'task-1'],
    ['self-iteration', 'retry-2'],
    ['openfoam', 'evaluation-openfoam-11111111-1111-4111-8111-111111111111', 'openfoam_result'],
    ['lean-proof', 'evaluation-lean-proof-11111111-1111-4111-8111-111111111111', 'nexus_result'],
    ['custom-example', 'task-1'],
  ];
  for (const [serviceKey, taskId, source] of cases) {
    const key = `agent_outputs/${taskId}/plot.png`;
    const job = { ...run(objectUrl(evaluationBucket, key)), serviceKey };
    if (source === 'openfoam_result' || source === 'nexus_result') job.nativeRunId = taskId;
    job.run.details.autoRetry = { taskId:'retry-2' };
    Object.assign(job.run.details.artifacts[0], { name:'plot.png', source });
    job.run.details.result = { type:source };
    const result = await readRunArtifact(job, 0, {
      signArtifact: async object => {
        assert.deepEqual(object, { bucket:evaluationBucket, key, versionId:null });
        return 'https://storage.example.test/replacement';
      },
      fetchImpl: async url => {
        assert.equal(url.host, 'storage.example.test');
        return new Response('new bytes');
      },
    });
    assert.equal(result.body.toString(), 'new bytes', serviceKey);
    job.run.details.artifacts[0].url = objectUrl(evaluationBucket, key.replace(taskId, 'other-task'));
    await assert.rejects(readRunArtifact(job, 0, { signArtifact:assert.fail, fetchImpl:assert.fail }), { status:403 });
  }
});

test('文献检索与 Mission 文献子任务按保存的任务哈希续签', async () => {
  for (const [serviceKey, taskid] of [['literature', 'task-1'], ['mission-material', 'react_task-1_s2']]) {
    const key = `agent_outputs/${taskDigest(taskid)}/sha/report.pdf`;
    const job = { ...run(objectUrl(literatureBucket, key)), serviceKey };
    const [file] = job.run.details.artifacts;
    Object.assign(file, { bucket:literatureBucket, storage_key:key, taskid, name:'report.pdf' });
    const result = await readRunArtifact(job, 0, {
      signArtifact: async object => {
        assert.deepEqual(object, { bucket:literatureBucket, key, versionId:null });
        return 'https://storage.example.test/replacement';
      },
      fetchImpl: async () => new Response('pdf bytes'),
    });
    assert.equal(result.contentType, 'application/pdf');
    const other = `agent_outputs/${taskDigest('other-task')}/sha/report.pdf`;
    Object.assign(file, { url:objectUrl(literatureBucket, other), storage_key:other });
    await assert.rejects(readRunArtifact(job, 0, { signArtifact:assert.fail, fetchImpl:assert.fail }), { status:403 });
  }
});

test('独立编号的存储文件必须带产物登记，且由已授权服务提供才续签', async () => {
  const producer = 'ws://127.0.0.1:1115/new-material/start';
  const env = { EVALUATION_ARTIFACT_S3_ENDPOINT:'http://127.0.0.1:9099',
    EVALUATION_ARTIFACT_S3_ACCESS_KEY:'fixture-access', EVALUATION_ARTIFACT_S3_SECRET_KEY:'fixture-secret' };
  for (const [bucket, key] of [[evaluationBucket, 'agent_outputs/qe/job-123/report.csv'], [literatureBucket, 'literature/csv/report.csv']]) {
    const job = { ...run(objectUrl(bucket, key)), serviceKey:'custom-example' };
    job.run.serviceAddressSource = 'run';
    const [file] = job.run.details.artifacts;
    Object.assign(file, { bucket, storage_key:key, taskid:'task-1', job_id:'job-123' });
    const approved = createArtifactSigner({ ...env, EVALUATION_ARTIFACT_TRUSTED_PRODUCERS:producer });
    await assert.rejects(readRunArtifact(job, 0, { signArtifact:createArtifactSigner(env), fetchImpl:assert.fail }), { status:410 });
    const result = await readRunArtifact(job, 0, { signArtifact:approved, fetchImpl: async url => {
      assert.equal(url.pathname, `/${bucket}/${key}`);
      return new Response('renewed');
    } });
    assert.equal(result.body.toString(), 'renewed');
    job.run.serviceAddressSource = 'configuration';
    await assert.rejects(readRunArtifact(job, 0, { signArtifact:approved, fetchImpl:assert.fail }), { status:410 });
    file.taskid = 'other-task';
    await assert.rejects(readRunArtifact(job, 0, { signArtifact:assert.fail, fetchImpl:assert.fail }), { status:403 });
  }
});

test('普通上游地址和外部伪造存储地址不会触发对象续签', async () => {
  const plain = 'http://127.0.0.1:1115/files/a.png?Expires=1&Signature=fixture';
  assert.equal((await readRunArtifact(run(plain), 0, { signArtifact:assert.fail, fetchImpl: async url => {
    assert.equal(url.href, plain);
    return new Response('original');
  } })).body.toString(), 'original');
  const forged = objectUrl(evaluationBucket, 'agent_outputs/task-1/a.png').replace('www.science42.tech', 'other.test');
  await assert.rejects(readRunArtifact(run(forged), 0, { signArtifact:assert.fail, fetchImpl:assert.fail }), { status:403 });
});

test('自我迭代结束后只登记当前任务目录的无扩展名图表与下载项', async () => {
  const origin = 'http://self-iteration.test:1102';
  const taskId = 'evaluation-self-iteration-11111111-1111-4111-8111-111111111111';
  const folder = `${origin}/alpha/runs/alpha-agent-340baa014ba2c7838d72a3a8e8f8cfab3a7df5a7`;
  const image = `${folder}/previews/asset-${'b'.repeat(16)}`;
  const table = `${folder}/files/asset-${'c'.repeat(16)}`;
  const external = image.replace('self-iteration.test', 'other.test');
  const foreign = image.replace(/alpha-agent-[a-f\d]{40}/, `alpha-agent-${'a'.repeat(40)}`);
  const job = { serviceKey:'self-iteration', nativeRunId:taskId, status:'error', answer:`![流程图](${image}) [统计数据](${table}) ![外链](${external}) ![另一任务](${foreign})`,
    run:{ serviceAddress:'ws://self-iteration.test:1102/alpha', serviceAddressSource:'run',
      details:{ result:{ type:'turn_complete', status:'FAILED', finalContentAvailable:true } } } };
  const snapshot = await withAnswerArtifacts(job);
  assert.deepEqual(snapshot.run.details.artifacts.map(({name,url}) => [name,url]), [['流程图',image],['统计数据',table]]);
  const result = await readRunArtifact(snapshot, 1, { fetchImpl:async url => {
    assert.equal(url.href,table);
    return new Response('point,value', { headers:{ 'content-type':'text/csv; charset=utf-8' } });
  } });
  assert.equal(result.filename, '统计数据.csv');
  assert.equal(result.contentType, 'text/csv; charset=utf-8');
  await assert.rejects(readRunArtifact(snapshot,0,{ fetchImpl:async () => new Response('<svg/>', { headers:{'content-type':'image/svg+xml'} }) }), { status:415 });
  snapshot.run.details.artifacts[0].url = foreign;
  await assert.rejects(readRunArtifact(snapshot,0,{ fetchImpl:assert.fail }),{ status:403,code:'ARTIFACT_ORIGIN_INVALID' });
  job.run.serviceAddressSource = 'configuration';
  assert.equal((await withAnswerArtifacts(job)).run.details.artifacts, undefined);
});

test('有效的链接沿用原地址，正文猜出的链接和其他任务的链接无法触发续签', async () => {
  const valid = moeArtifact('Expires=9999999999&Signature=fixture');
  await readRunArtifact(valid.sample, 0, { signArtifact: assert.fail, fetchImpl: async url => {
    assert.equal(url.href, valid.address);
    return new Response('still valid');
  } });
  const expired = moeArtifact('Expires=1&Signature=fixture');
  const record = expired.sample.run.details.artifacts[0];
  record.source = 'answer_link';
  expired.sample.run.details.displayEvents = [];
  await assert.rejects(readRunArtifact(expired.sample, 0, { signArtifact: assert.fail,
    fetchImpl: async () => new Response('', { status:403 }) }), { code:'ARTIFACT_UPSTREAM_FAILED' });
  record.url = record.url.replace('/11111111-', '/22222222-');
  await assert.rejects(readRunArtifact(expired.sample, 0, { signArtifact: assert.fail, fetchImpl: assert.fail }), { status:403 });
});

test('只对存储明确报出的过期续签，续签后找不到对象时返回明确错误', async () => {
  const { sample, address } = moeArtifact('Expires=9999999999&Signature=fixture');
  const signArtifact = async () => 'https://storage.example.test/plot.png?new-signature=fixture';
  await assert.rejects(readRunArtifact(sample, 0, {
    signArtifact,
    fetchImpl: async url => url.href === address
      ? new Response('<Error><Message>Request has expired</Message></Error>', { status:403 })
      : new Response('', { status:404 }),
  }), { status:404, code:'ARTIFACT_NOT_FOUND' });
  await assert.rejects(readRunArtifact(sample, 0, {
    signArtifact: assert.fail,
    fetchImpl: async url => {
      assert.equal(url.href, address);
      return new Response('<Error><Message>Access Denied.</Message></Error>', { status:403 });
    },
  }), { status:502, code:'ARTIFACT_UPSTREAM_FAILED' });
});

test('同一个鉴权文件入口为 MoE、Mission 和追问产物续签，其他账号无法触发', async t => {
  const http = require('node:http');
  const { sample, bucket, key } = moeArtifact('Expires=1&Signature=fixture');
  const mission = { ...run(objectUrl(evaluationBucket, 'agent_outputs/task-1/plot.png')), serviceKey:'mission-material', origin:'manual', status:'done' };
  mission.run.status = 'done';
  const turn = { ...run(objectUrl(evaluationBucket, 'agent_outputs/turn-2/plot.png')), serviceKey:mission.serviceKey, nativeRunId:'turn-2' };
  const paths = new Set([`/${bucket}/${key}`, `/${evaluationBucket}/agent_outputs/task-1/plot.png`, `/${evaluationBucket}/agent_outputs/turn-2/plot.png`]);
  let received = 0;
  const storage = http.createServer((req, res) => {
    received++;
    const url = new URL(req.url, 'http://localhost');
    if (req.method !== 'GET' || !paths.has(url.pathname) ||
        !/^[a-f0-9]{64}$/.test(url.searchParams.get('X-Amz-Signature') || '') ||
        url.searchParams.get('X-Amz-Expires') !== '300') {
      res.writeHead(400); res.end(); return;
    }
    res.end('fixture image');
  });
  await new Promise(resolve => storage.listen(0, '127.0.0.1', resolve)); t.after(() => storage.close());
  const signer = createArtifactSigner({
    EVALUATION_ARTIFACT_S3_ENDPOINT: `http://127.0.0.1:${storage.address().port}`,
    EVALUATION_ARTIFACT_S3_ACCESS_KEY:'fixture-access',
    EVALUATION_ARTIFACT_S3_SECRET_KEY:'fixture-secret',
  });
  const moeId = '11111111-1111-4111-8111-111111111111';
  const missionId = '22222222-2222-4222-8222-222222222222';
  const server = createApp({ token:'x'.repeat(32), publicOrigin:'http://localhost', readArtifact: (run, index) => readRunArtifact(run, index, { signArtifact:signer }),
    authService:{ authenticate: async id => ({ id, permissions:['team-services:read'] }) },
    evaluations:{ assertRunAccess: async (_id, owner) => {
      if (owner !== 'owner') throw Object.assign(new Error('不存在'), { status:404 });
      return { owned:true };
    }, get: async id => id === moeId ? sample : mission },
    researchTurns:{ artifactSnapshot: async (parent, round) => {
      assert.equal(parent, mission);
      assert.equal(round, 2);
      return turn;
    } } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const root = `http://127.0.0.1:${server.address().port}/api/evaluation/unified/runs`;
  for (const [index, path] of [`${moeId}/artifacts/0`, `${missionId}/artifacts/0`, `${missionId}/turns/2/artifacts/0`].entries()) {
    const url = `${root}/${path}`;
    assert.equal((await fetch(url, { headers:{ cookie:'evaluation_session=another' } })).status, 404);
    assert.equal(received, index);
    const result = await fetch(url, { headers:{ cookie:'evaluation_session=owner' } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('content-type'), 'image/png');
    assert.equal(result.headers.get('location'), null);
    assert.equal(await result.text(), 'fixture image');
    assert.equal(received, index + 1);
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

test('高级研究会话前缀任务只允许同会话本任务产物', async () => {
  const root = 'https://www.science42.tech/minio/jupyterfile-science-evaluation/agent_outputs/';
  const taskId = 'conv_123_456/evaluation-advanced_research-abc';
  const sample = { nativeRunId: taskId, serviceKey: 'advanced_research',
    run: { serviceAddress: 'ws://xa1.puhuacloud.com:23513/start', details: { artifacts: [{ url: root + 'conv_123_456/evaluation-advanced_research-abc/plot.png' }] } } };
  const result = await readRunArtifact(sample, 0, { fetchImpl: async () => new Response('png') });
  assert.equal(result.contentType, 'image/png');
  for (const url of [
    root + 'conv_999_999/evaluation-advanced_research-abc/plot.png',
    root + 'evaluation-advanced_research-abc/plot.png',
    root + 'conv_123_456/other-task/plot.png',
    'http://127.0.0.1:8080/minio/jupyterfile-science-evaluation/agent_outputs/react_conv_123_456/evaluation-advanced_research-abc_s1/private.json',
  ]) {
    sample.run.details.artifacts[0].url = url;
    await assert.rejects(readRunArtifact(sample, 0), { status: 403 });
  }
});

test('高级研究会话子任务的编码路径只允许对应子任务', async () => {
  const native = 'conv_123_456/evaluation-advanced_research-abc';
  const child = 'react_conv_123_456%2Fevaluation-advanced_research-abc_s1';
  const root = 'https://www.science42.tech/minio/jupyterfile-science-evaluation/agent_outputs/';
  const sample = { nativeRunId: native, serviceKey: 'advanced_research', run: { serviceAddress: 'ws://xa1.puhuacloud.com:23513/start', details: { artifacts: [{
    url: root + 'react_conv_123_456%25252Fevaluation-advanced_research-abc_s1/file.stl',
    taskid: child, bucket: 'jupyterfile-science-evaluation',
    storage_key: 'agent_outputs/react_conv_123_456%252Fevaluation-advanced_research-abc_s1/file.stl',
  }] } } };
  const result = await readRunArtifact(sample, 0, { fetchImpl: async () => new Response('stl') });
  assert.equal(result.body.toString(), 'stl');
  sample.run.details.artifacts[0].taskid = 'react_conv_999_999%2Fevaluation-advanced_research-abc_s1';
  await assert.rejects(readRunArtifact(sample, 0), { status: 403 });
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

test('ALPHA 产品文件按任务与存储路径读取，过期链接由产品账号续签', async () => {
  const taskId = 'eval_11111111-1111-4111-8111-111111111111';
  const child = `react_${taskId}_s2`;
  const key = `agent_outputs/${child}/result.csv`;
  const bucket = 'jupyterfile-example';
  const url = `https://www.science42.tech/minio/${bucket}/${key}`;
  const sample = { serviceKey: 'alpha-web-material', nativeRunId: taskId, run: { details: {
    productSession: { taskId, userId: 'owner' }, artifacts: [{ source: 'alpha_product', url, taskid: child, bucket, storage_key: key }],
  } } };
  const options = {
    fetchImpl: async url => url.search ? new Response('data') : new Response('', { status: 403 }),
    refreshProductArtifact: async (original, owner) => { assert.equal(owner, 'owner'); return original + '?new=1'; },
  };
  assert.equal((await readRunArtifact(sample, 0, options)).body.toString(), 'data');
  await assert.rejects(readRunArtifact(sample, 0, { ...options, refreshProductArtifact: () => url.replace('result.csv','other.csv') }), { status: 410 });
  sample.run.details.artifacts[0].taskid = 'another-task';
  await assert.rejects(readRunArtifact(sample, 0, options), { status: 403 });
});

test('ALPHA 产品哈希目录与会话目录产物按任务身份读取', async () => {
  const conversationId = 'conv_111111111111_1';
  const taskId = `${conversationId}/22222222-2222-4222-8222-222222222222`;
  const fileTask = `react_${encodeURIComponent(taskId)}_${'a'.repeat(32)}_s1`;
  const bucket = 'jupyterfile-example';
  const files = [
    { source: 'alpha_product', taskid: fileTask, bucket, storage_key: `agent_outputs/${createHash('sha256').update(fileTask).digest('hex')}/model.stl` },
    { source: 'alpha_product', taskid: fileTask, bucket, storage_key: `agent_outputs/${conversationId}/work.png` },
  ];
  for (const file of files) {
    const sample = { serviceKey: 'alpha-web-material', nativeRunId: taskId, run: { details: {
      productSession: { taskId, userId: 'owner', conversationId }, artifacts: [{ ...file, url: `https://www.science42.tech/minio/${bucket}/${file.storage_key}` }],
    } } };
    assert.equal((await readRunArtifact(sample, 0, { fetchImpl: async () => new Response('data') })).body.toString(), 'data');
  }
});
