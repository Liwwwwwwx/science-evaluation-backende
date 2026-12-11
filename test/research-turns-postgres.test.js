const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { createResearchTurnRepository } = require('../src/runs/research-turns.repository');
const { createResearchTurns } = require('../src/runs/research-turns');
const { ADVANCED_RESEARCH_GATEWAY } = require('../src/runs/service-address');
const { importResearchTurns } = require('../scripts/import-research-turns');

const socket = process.env.EVALUATION_RESEARCH_TEST_PG_SOCKET;
async function eventually(read, check) {
  for (let i = 0; i < 100; i++) {
    const value = await read(); if (check(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('数据库状态未在预期时间更新');
}

test('隔离 PostgreSQL：追问持久化、跨实例互斥、停止、发布保护及旧文件导入', { skip: !socket }, async t => {
  assert.match(socket, /^\/tmp\/evaluation-research-pg\.[A-Za-z0-9]+$/);
  const pool = new Pool({ host: socket, port: 55489, database: 'science_evaluation' });
  const otherPool = new Pool({ host: socket, port: 55489, database: 'science_evaluation' });
  t.after(async () => { await pool.end(); await otherPool.end(); });
  const repo = createResearchTurnRepository(pool), otherRepo = createResearchTurnRepository(otherPool);
  assert.equal(await repo.storageReady(), false);
  await assert.rejects(repo.read(randomUUID()), { code: 'RESEARCH_TURNS_MIGRATION_REQUIRED' });
  await pool.query(fs.readFileSync(path.join(__dirname, '../migrations/003_evaluation_runs.sql'), 'utf8'));
  await pool.query('ALTER TABLE unified_evaluation_runs ADD COLUMN owner_user_id text');
  const migration = fs.readFileSync(path.join(__dirname, '../migrations/026_research_turns.sql'), 'utf8');
  await pool.query(migration); await pool.query(migration);
  assert.equal(await repo.storageReady(), true);
  const calls = [];
  const evaluator = { serviceAddress: ADVANCED_RESEARCH_GATEWAY, async startQuestionRun(body, options) {
    let finish; const completion = new Promise(resolve => { finish = resolve; });
    const call = { body, options, finish, cancelled: false }; calls.push(call);
    return { run: { id: randomUUID() }, completion, cancel() { call.cancelled = true; finish({ status: 'error', error: '已取消' }); } };
  } };
  const service = repository => createResearchTurns({ repository, getEvaluator: async () => evaluator, heartbeatMs: 15 });
  const a = service(repo), b = service(otherRepo);
  async function run(id = randomUUID()) {
    await pool.query("INSERT INTO unified_evaluation_runs(id,service_key,origin,question,status,started_at,owner_user_id) VALUES ($1,'advanced_research','manual','原题','done',now(),'owner')", [id]);
    return { runId: id, serviceKey: 'advanced_research', origin: 'manual', status: 'done', question: '原题', answer: '首轮答案',
      run: { status: 'done', serviceAddress: ADVANCED_RESEARCH_GATEWAY, details: {} } };
  }
  await t.test('跨实例只发一次，流式正文入库，异地停止后可继续重试，重建服务恢复历史', async () => {
    const record = await run(), before = calls.length;
    await Promise.all([a.start(record, { question: '追问', after: 0 }, 'first'), b.start(record, { question: '追问', after: 0 }, 'first')]);
    assert.equal(calls.length - before, 1);
    const call = calls.at(-1); call.options.onText('正在生成的正文');
    await eventually(() => b.get(record.runId), rows => rows[0]?.answer === '正在生成的正文');
    await assert.rejects(b.prepareDeployment(), { status: 409 });
    await b.stop(record, 'first');
    const stopped = await eventually(() => b.get(record.runId), rows => rows[0]?.status === 'failed');
    assert.equal(stopped[0].answer, '正在生成的正文'); assert.equal(call.cancelled, true);
    const retries = await Promise.allSettled([a.retry(record, 'first', 'owner'), b.retry(record, 'first', 'owner')]);
    assert.equal(retries.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(calls.length - before, 2);
    await assert.rejects(b.remove(record, 'first'), { status: 409 });
    calls.at(-1).finish({ status: 'done', details: { result: { answer: '重试后的完整答案' } } });
    await eventually(() => b.get(record.runId), rows => rows[0]?.status === 'done');
    assert.equal((await service(createResearchTurnRepository(otherPool)).get(record.runId))[0].answer, '重试后的完整答案');
    assert.deepEqual(await b.remove(record, 'first'), []);
  });
  await t.test('租约失效保留部分回答，旧执行不能覆盖新结果', async () => {
    const record = await run();
    const first = await repo.claim(record.runId, rows => { rows.push({ id: 'turn', question: '问', answer: '', after: 0, status: 'running' }); return { turnId: 'turn' }; });
    await repo.update(record.runId, first.token, { ...first.turns[0], answer: '已保存部分' });
    await pool.query("UPDATE evaluation_research_turns SET lease_until=now()-interval '1 second' WHERE run_id=$1", [record.runId]);
    const recovered = await otherRepo.read(record.runId);
    assert.equal(recovered[0].status, 'failed'); assert.equal(recovered[0].answer, '已保存部分');
    assert.ok(recovered[0].finishedAt);
    const next = await otherRepo.claim(record.runId, rows => { rows[0].status = 'running'; return { turnId: 'turn' }; });
    assert.equal((await repo.update(record.runId, first.token, { ...first.turns[0], answer: '迟到结果', status: 'done' }, true)).accepted, false);
    await otherRepo.update(record.runId, next.token, { ...next.turns[0], answer: '新结果', status: 'done' }, true);
    assert.equal((await repo.read(record.runId))[0].answer, '新结果');
  });
  await t.test('单轮重试租约失效时恢复原回答和文件', async () => {
    const record = await run();
    const original = { id: 'turn', question: '问', answer: '原答', status: 'done', artifactDetails: { artifacts: [{ name: '原文件' }] } };
    const claim = await repo.claim(record.runId, rows => {
      rows.push({ id: 'turn', status: 'running', retryPrevious: original, retryKey: 'retry', answer: '部分新答' });
      return { turnId: 'turn' };
    });
    await pool.query("UPDATE evaluation_research_turns SET lease_until=now()-interval '1 second' WHERE run_id=$1", [record.runId]);
    const [recovered] = await otherRepo.read(record.runId);
    assert.equal(recovered.status, 'done');
    assert.equal(recovered.answer, '原答');
    assert.equal(recovered.retryKey, 'retry');
    assert.equal(recovered.retryError, '上一次追问已中断，可以重新生成。');
    assert.ok(recovered.finishedAt);
    assert.equal((await repo.update(record.runId, claim.token, { ...original, answer: '迟到的新答' }, true)).accepted, false);
  });
  await t.test('发布暂停跨进程生效，解除或到期后才能派发', async () => {
    const record = await run();
    await a.prepareDeployment();
    await assert.rejects(b.start(record, { question: '发布时追问', after: 0 }, 'new'), { status: 503 });
    await b.resumeAfterDeployment();
    await a.prepareDeployment();
    await pool.query("UPDATE evaluation_research_turn_control SET deployment_until=now()-interval '1 second'");
    await b.start(record, { question: '发布完成', after: 0 }, 'new');
    calls.at(-1).finish({ status: 'done', details: { result: { answer: '完成' } } });
    await eventually(() => a.get(record.runId), rows => rows[0]?.status === 'done');
  });
  await t.test('旧文件默认预览、重复导入跳过、冲突整批回滚，原文件不变', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-turn-import-'));
    try {
      const record = await run('00000000-0000-4000-8000-000000000099');
      const turns = [{ id: 'old', after: 0, question: '旧问题', answer: '旧答案', status: 'done', artifactDetails: { artifacts: [{ name: 'report.txt', url: 'https://example.test/report.txt' }] } }];
      const file = path.join(directory, record.runId + '.json'), content = JSON.stringify(turns);
      fs.writeFileSync(file, content);
      assert.equal((await importResearchTurns({ pool, directory })).wouldImport, 1);
      assert.deepEqual(await repo.read(record.runId), []);
      assert.equal((await importResearchTurns({ pool, directory, apply: true })).imported, 1);
      assert.equal((await importResearchTurns({ pool, directory, apply: true })).identical, 1);
      assert.deepEqual(await repo.read(record.runId), turns);
      const earlier = await run('00000000-0000-4000-8000-000000000001');
      fs.writeFileSync(path.join(directory, earlier.runId + '.json'), content);
      await pool.query("UPDATE evaluation_research_turns SET turns='[]'::jsonb WHERE run_id=$1", [record.runId]);
      await assert.rejects(importResearchTurns({ pool, directory, apply: true }), /不能覆盖/);
      assert.equal((await pool.query('SELECT 1 FROM evaluation_research_turns WHERE run_id=$1', [earlier.runId])).rowCount, 0);
      assert.equal(fs.readFileSync(file, 'utf8'), content);
      fs.unlinkSync(path.join(directory, earlier.runId + '.json'));
      fs.unlinkSync(file);
      const running = await run();
      fs.writeFileSync(path.join(directory, running.runId + '.json'), JSON.stringify([{ ...turns[0], status: 'running' }]));
      assert.equal((await importResearchTurns({ pool, directory })).requiresInterruptionConfirmation, true);
      await assert.rejects(importResearchTurns({ pool, directory, apply: true }), /mark-interrupted/);
      assert.equal((await importResearchTurns({ pool, directory, apply: true, markInterrupted: true })).imported, 1);
      assert.equal((await repo.read(running.runId))[0].status, 'failed');
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
});
