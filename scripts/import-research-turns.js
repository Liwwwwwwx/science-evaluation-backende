'use strict';

// 仅用于一次性导入旧 JSON。默认只读预览；运行时服务不依赖此脚本或文件目录。
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { Pool } = require('pg');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const allowed = new Set(['id', 'after', 'question', 'answer', 'status', 'error', 'files', 'artifactDetails',
  'materialConditions', 'materialConditionsSent', 'taskId', 'effectiveQuestion', 'progress']);

function readLegacy(directory) {
  return fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort().map(name => {
    const id = name.slice(0, -5).toLowerCase(), filename = path.join(directory, name);
    if (!UUID.test(id) || !fs.lstatSync(filename).isFile() || fs.statSync(filename).size > 10 * 1024 * 1024) throw Error('旧追问文件名或大小无效');
    let turns;
    try { turns = JSON.parse(fs.readFileSync(filename, 'utf8')); } catch { throw Error('旧追问 JSON 无法解析'); }
    if (!Array.isArray(turns)) throw Error('旧追问记录必须是轮次数组');
    const seen = new Set();
    for (const turn of turns) {
      if (!turn || typeof turn.id !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(turn.id) || seen.has(turn.id)
          || typeof turn.question !== 'string' || typeof turn.answer !== 'string' || !Number.isInteger(turn.after) || turn.after < 0
          || Object.keys(turn).some(key => !allowed.has(key))) throw Error('旧追问轮次字段无效');
      if (!['done', 'failed', 'running'].includes(turn.status)) throw Error('旧追问状态无效');
      seen.add(turn.id);
    }
    return { id, turns };
  });
}

async function importResearchTurns({ pool, directory, apply = false, markInterrupted = false }) {
  const records = readLegacy(directory);
  const runningTurns = records.reduce((sum, record) => sum + record.turns.filter(turn => turn.status === 'running').length, 0);
  if (apply && runningTurns && !markInterrupted) throw Error('旧文件仍有运行中轮次；核对原后端后才能使用 --mark-interrupted 导入为中断状态');
  if (markInterrupted) for (const record of records) record.turns = record.turns.map(turn => turn.status === 'running'
    ? { ...turn, status: 'failed', error: '迁移时原执行状态未确认，请核对服务后再重新生成。' } : turn);
  const client = await pool.connect();
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '10s'");
    const database = (await client.query('SELECT current_database() AS name')).rows[0].name;
    if (!['science_admin', 'science_evaluation'].includes(database)) throw Error('导入只允许使用测评数据库');
    const schemaReady = (await client.query("SELECT to_regclass('public.evaluation_research_turns') IS NOT NULL AND to_regclass('public.evaluation_research_turn_control') IS NOT NULL AS ready")).rows[0].ready;
    if (apply && !schemaReady) throw Error('请先审核并执行 026_research_turns.sql');
    if (apply) {
      await client.query('SELECT id FROM public.evaluation_research_turn_control WHERE id=1 FOR UPDATE');
      await client.query('LOCK TABLE public.evaluation_research_turns IN SHARE ROW EXCLUSIVE MODE');
      const active = (await client.query('SELECT 1 FROM public.evaluation_research_turns WHERE active_token IS NOT NULL AND lease_until > clock_timestamp() LIMIT 1')).rowCount;
      if (active) throw Error('目标数据库还有追问正在生成，请稍后导入');
    }
    const parents = (await client.query('SELECT id,origin,batch_id,owner_user_id FROM public.unified_evaluation_runs WHERE id=ANY($1::uuid[])', [records.map(record => record.id)])).rows;
    const existing = schemaReady ? (await client.query('SELECT run_id,turns FROM public.evaluation_research_turns WHERE run_id=ANY($1::uuid[])', [records.map(record => record.id)])).rows : [];
    let identical = 0, imported = 0;
    for (const record of records) {
      const parent = parents.find(row => row.id === record.id);
      if (!parent || parent.origin !== 'manual' || parent.batch_id || !parent.owner_user_id) throw Error('有旧追问找不到所属人工运行或账号；未导入任何记录');
      const previous = existing.find(row => row.run_id === record.id);
      if (previous) {
        if (!isDeepStrictEqual(previous.turns, record.turns)) throw Error('目标库已有不同追问，不能覆盖；未导入任何记录');
        identical++; continue;
      }
      if (apply) await client.query('INSERT INTO public.evaluation_research_turns(run_id,turns) VALUES ($1,$2::jsonb)', [record.id, JSON.stringify(record.turns)]);
      imported++;
    }
    await client.query('COMMIT');
    return { mode: apply ? 'apply' : 'dry-run', database, schemaReady, files: records.length,
      turns: records.reduce((sum, record) => sum + record.turns.length, 0), identical, runningTurns,
      requiresInterruptionConfirmation: runningTurns > 0 && !markInterrupted,
      ...(apply ? { imported } : { wouldImport: imported }) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function main() {
  const args = process.argv.slice(2), directory = args[0];
  if (!directory || args.slice(1).some(arg => !['--apply', '--dry-run', '--mark-interrupted'].includes(arg)) || args.length > 3 || (args.includes('--apply') && args.includes('--dry-run'))) throw Error('用法：node --env-file=.env.local scripts/import-research-turns.js <旧目录> [--dry-run|--apply] [--mark-interrupted]');
  if (!process.env.EVALUATION_DATABASE_URL) throw Error('缺少 EVALUATION_DATABASE_URL');
  const pool = new Pool({ connectionString: process.env.EVALUATION_DATABASE_URL, connectionTimeoutMillis: 5000 });
  try { console.log(JSON.stringify(await importResearchTurns({ pool, directory, apply: args.includes('--apply'), markInterrupted: args.includes('--mark-interrupted') }))); }
  finally { await pool.end(); }
}
if (require.main === module) main().catch(error => {
  // 数据库错误只输出错误码，避免连接信息或 JSON 内容进入日志。
  console.error(error.code ? `追问导入失败：${error.code}` : error.message);
  process.exitCode = 1;
});
module.exports = { readLegacy, importResearchTurns };
