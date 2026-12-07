const assert = require('node:assert/strict');
const { test } = require('node:test');
const { WebSocketServer } = require('ws');
const { createLeanProofEvaluator } = require('../src/runs/lean-proof-evaluator');
const { readRunArtifact } = require('../src/runs/artifacts');

async function exercise(t, verification, resultOwner = taskId => taskId) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.on('connection', socket => socket.once('message', raw => {
    const { taskid, idea, rp_first } = JSON.parse(raw);
    assert.equal(idea, '证明一元方程');
    assert.equal(rp_first, false);
    const bucket = 'jupyterfile-science-evaluation';
    const file = (id, name) => {
      const key = `agent_outputs/${id}/${name}`;
      return { taskid: id, bucket, original_filename: name, storage_key: key, preview_url: `https://www.science42.tech/minio/${bucket}/${key}` };
    };
    socket.send('[start]');
    socket.send('证明结果');
    socket.send(JSON.stringify({ type: 'nexus_progress', taskid, error: '某次证明尝试失败，继续搜索' }));
    socket.send(JSON.stringify({ type: 'nexus_result', taskid: resultOwner(taskid), target: { name: 'demo_lin_eq' }, status: 'SOLVED', verification }));
    socket.send(JSON.stringify({ type: 'generated_files', file_metadata: [file(taskid, 'proof.lean'), file('foreign', 'foreign.lean')] }));
    socket.send('[end]');
  }));
  const evaluator = createLeanProofEvaluator(`ws://127.0.0.1:${server.address().port}/start`);
  const run = await evaluator.startQuestionRun({ question: '证明一元方程' });
  return { id: run.run.id, completion: await run.completion };
}

const verified = { compile_ok: true, sorry: false, axioms: ['propext'], safeverify: { accepted: true } };

test('Lean 保留验证结果和本次证明文件，其他任务的文件不能下载', async t => {
  const { id, completion } = await exercise(t, verified);
  assert.equal(completion.status, 'done');
  assert.equal(completion.details.result.verification.safeVerifyPassed, true);
  assert.deepEqual(completion.details.artifacts.map(f => f.name), ['proof.lean']);
  const run = { serviceKey: 'lean-proof', nativeRunId: id, run: { details: completion.details } };
  const fetched = await readRunArtifact(run, 0, { fetchImpl: async () => new Response('theorem demo_lin_eq := by linarith') });
  assert.equal(fetched.filename, 'proof.lean');
  assert.equal(fetched.contentType, 'text/plain; charset=utf-8');
  await assert.rejects(readRunArtifact({ ...run, nativeRunId: 'other' }, 0), { code: 'ARTIFACT_ORIGIN_INVALID' });
});

test('来自其他任务的结果和未通过 SafeVerify 的证明不能判完成', async t => {
  const mismatch = await exercise(t, verified, () => 'foreign');
  assert.equal(mismatch.completion.status, 'error');
  assert.equal(mismatch.completion.details.result, null);
  const failed = await exercise(t, { ...verified, safeverify: { accepted: false } });
  assert.equal(failed.completion.status, 'error');
  assert.equal(failed.completion.details.result.verification.safeVerifyPassed, false);
  assert.equal(failed.completion.details.artifacts.length, 1);
});
