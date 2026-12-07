const assert = require('node:assert/strict');
const { test } = require('node:test');
const { WebSocketServer } = require('ws');
const { createOpenFoamEvaluator } = require('../src/runs/openfoam-evaluator');
const { readRunArtifact } = require('../src/runs/artifacts');

async function run(t, frameFor) {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => upstream.once('listening', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  upstream.on('connection', socket => socket.once('message', raw => {
    const request = JSON.parse(raw);
    assert.equal(request.idea, '溃坝测试');
    socket.send('[start]');
    socket.send('求解输出');
    for (const frame of frameFor(request.taskid)) socket.send(JSON.stringify(frame));
    socket.send('[end]');
  }));
  const evaluator = createOpenFoamEvaluator(`ws://127.0.0.1:${upstream.address().port}/start`);
  const started = await evaluator.startQuestionRun({ question: '溃坝测试' });
  return { id: started.run.id, completion: await started.completion };
}

function file(taskId, name) {
  const bucket = 'jupyterfile-science-evaluation';
  const storageKey = `agent_outputs/${taskId}/${name}`;
  return { taskid: taskId, original_filename: name, bucket, storage_key: storageKey, preview_url: `https://www.science42.tech/minio/${bucket}/${storageKey}` };
}

test('OpenFoam 读取本任务结果并仅允许下载本任务产物', async t => {
  const { id, completion } = await run(t, taskid => [{ type: 'openfoam_result', taskid, status: 'completed',
    summary: { completed: true, final_time: 0.2, reached_end_time: true, delivery_completeness: { status: 'incomplete' } },
    file_metadata: [file(taskid, 'run.log'), { ...file(taskid, 'wrong.png'), taskid: 'other' },
      { ...file(taskid, 'foreign.zip'), preview_url: 'https://example.invalid/foreign.zip' }] }]);
  assert.equal(completion.status, 'done');
  assert.equal(completion.details.result.summary.final_time, 0.2);
  assert.equal(completion.details.result.summary.delivery_status, 'incomplete');
  assert.deepEqual(completion.details.artifacts.map(x => x.name), ['run.log']);
  const snapshot = { serviceKey: 'openfoam', nativeRunId: id, run: { details: completion.details } };
  const result = await readRunArtifact(snapshot, 0, { fetchImpl: async () => new Response('OpenFOAM log') });
  assert.equal(result.filename, 'run.log');
  assert.equal(result.body.toString(), 'OpenFOAM log');
  await assert.rejects(readRunArtifact({ ...snapshot, nativeRunId: 'other' }, 0), { code: 'ARTIFACT_ORIGIN_INVALID' });
});

test('文本结束信号不能替代 OpenFoam 求解结果或覆盖失败状态', async t => {
  const mismatch = await run(t, () => [{ type: 'openfoam_result', taskid: 'other', status: 'completed', summary: { completed: true } }]);
  assert.equal(mismatch.completion.status, 'error');
  assert.equal(mismatch.completion.details.result, null);
  const failed = await run(t, taskid => [{ type: 'openfoam_result', taskid, status: 'failed', summary: { completed: false } }]);
  assert.equal(failed.completion.status, 'error');
  assert.equal(failed.completion.details.result.status, 'failed');
});
