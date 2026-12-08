// 幂等导入开放式测试题库；重复执行不会覆盖已填写的验收要点和应有证据。
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');

async function main() {
  const connectionString = process.env.EVALUATION_DATABASE_URL;
  if (!connectionString) throw new Error('缺少 EVALUATION_DATABASE_URL');
  const fixture = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'open-test-set.json'), 'utf8'));
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const { rows: [db] } = await client.query('SELECT current_database() AS name');
    if (!['science_admin', 'science_evaluation'].includes(db.name)) throw new Error('只允许写入测评数据库');
    const { rows: [table] } = await client.query("SELECT to_regclass('public.evaluation_open_test_sets') IS NOT NULL AS ready");
    if (!table.ready) throw new Error('请先执行 migrations/028_open_tests.sql');
    await client.query('BEGIN');
    const existing = await client.query('SELECT id FROM public.evaluation_open_test_sets WHERE name = $1', [fixture.name]);
    let setId = existing.rows[0]?.id;
    if (!setId) {
      setId = randomUUID();
      await client.query('INSERT INTO public.evaluation_open_test_sets(id, name, description) VALUES($1,$2,$3)', [setId, fixture.name, fixture.description || '']);
    }
    for (const [index, item] of fixture.questions.entries()) {
      await client.query(`
        INSERT INTO public.evaluation_open_test_questions(id, set_id, ordinal, scenario, prompt, acceptance, evidence, position)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (set_id, ordinal) DO UPDATE SET
          scenario = EXCLUDED.scenario,
          prompt = EXCLUDED.prompt,
          position = EXCLUDED.position,
          updated_at = now()`,
        [randomUUID(), setId, item.ordinal, item.scenario || '', item.prompt, item.acceptance || '', item.evidence || '', index]);
    }
    await client.query('COMMIT');
    console.log(`开放式测试题库已就绪：${fixture.name}（${fixture.questions.length} 题）`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error('导入开放式测试题库失败：', error.message);
  process.exitCode = 1;
});
