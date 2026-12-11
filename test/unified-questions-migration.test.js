const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const socket = process.env.EVALUATION_TEST_PG_SOCKET || '';
test('隔离数据库：开放测试题并入统一题目表，测试集配置和迁移可重复执行', { skip: !socket && !process.env.PGLITE_PACKAGE }, async t => {
  let db;
  if (socket) {
    if (!/^\/tmp\/evaluation-auth-pg\.[A-Za-z0-9]+$/.test(socket)) throw new Error('测试只允许专用临时数据库 socket');
    const { Pool } = require('pg');
    const pool = new Pool({ host: socket, port: 55481, database: 'science_evaluation', max: 1 });
    t.after(() => pool.end());
    const check = await pool.query("SELECT to_regclass('public.eval_questions') AS existing");
    assert.equal(check.rows[0].existing, null, '测试必须使用空的隔离库');
    db = { exec: sql => pool.query(sql), query: (sql, params) => pool.query(sql, params) };
  } else {
    const { PGlite } = require(process.env.PGLITE_PACKAGE);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'science-unified-questions-pglite-'));
    db = new PGlite(root);
    await db.exec('CREATE DATABASE science_evaluation'); await db.close();
    db = new PGlite(root, { database: 'science_evaluation' }); t.after(() => db.close());
  }

  await db.exec(`CREATE TABLE public.eval_questions (
    id text NOT NULL, layer text NOT NULL, service_key text, source_type text NOT NULL,
    question text NOT NULL, fingerprint text, criteria jsonb, criteria_version text,
    dataset_version text NOT NULL, status text NOT NULL DEFAULT 'active', retired_reason text,
    created_at timestamptz NOT NULL DEFAULT now(), domain_key text, test_set text,
    applicable_services text[], UNIQUE (id, dataset_version)
  );
  INSERT INTO public.eval_questions (id, layer, source_type, question, dataset_version, test_set)
  VALUES ('m1', 'base', 'fixed', '材料题一', 'v1', '材料研发测试案例集'),
    ('moe1', 'base', 'fixed', '物理题一', 'v1', 'MOE 专项'),
    ('foam1', 'base', 'fixed', '流体题一', 'v1', 'OpenFOAM 参数算例');`);
  for (const name of ['028_open_tests.sql', '029_open_test_enabled.sql', '030_open_test_batch_mode.sql']) {
    await db.exec(fs.readFileSync(path.join(__dirname, '../migrations', name), 'utf8'));
  }
  await db.query(`INSERT INTO public.evaluation_open_test_sets (id,name,description)
    VALUES ('11111111-1111-4111-8111-111111111111','芯片封装仿真平台·开放式测试题库','说明')`);
  await db.query(`INSERT INTO public.evaluation_open_test_questions
    (id,set_id,ordinal,scenario,prompt,acceptance,evidence,position,enabled) VALUES
    ('22222222-2222-4222-8222-222222222222','11111111-1111-4111-8111-111111111111','01','场景一','开放题一','要点一','证据一',0,true),
    ('33333333-3333-4333-8333-333333333333','11111111-1111-4111-8111-111111111111','02','场景二','开放题二','要点二','证据二',1,false)`);

  const migration = fs.readFileSync(path.join(__dirname, '../migrations/032_unified_questions.sql'), 'utf8');
  await db.exec(migration); await db.exec(migration);

  const columns = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name='eval_questions' AND column_name IN ('scoring_standard','enabled','position')");
  assert.deepEqual(columns.rows.map(row => row.column_name).sort(), ['enabled', 'position', 'scoring_standard']);
  const sets = await db.query('SELECT name, service_key, concurrency FROM public.evaluation_test_sets ORDER BY name');
  assert.deepEqual(sets.rows, [
    { name: 'MOE 专项', service_key: 'physics-moe', concurrency: 5 },
    { name: 'OpenFOAM 参数算例', service_key: 'openfoam', concurrency: 1 },
    { name: '材料研发测试案例集', service_key: null, concurrency: 5 },
    { name: '芯片封装仿真平台·开放式测试题库', service_key: 'advanced_research', concurrency: 2 }
  ]);
  const open = await db.query("SELECT id, test_set, enabled, position, scoring_standard FROM public.eval_questions WHERE source_type='open-test' ORDER BY position");
  assert.equal(open.rows.length, 2);
  assert.equal(open.rows[0].scoring_standard.scenario, '场景一');
  assert.equal(open.rows[0].scoring_standard.acceptance, '要点一');
  assert.equal(open.rows[1].enabled, false);
});
