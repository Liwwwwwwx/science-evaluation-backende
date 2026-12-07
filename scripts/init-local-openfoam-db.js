const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { LOCAL_DB, LOCAL_DB_CONNECTION } = require('../src/runs/local-evaluation');

async function initialize() {
  const admin = new Client({ ...LOCAL_DB_CONNECTION, database: 'postgres' });
  await admin.connect();
  try {
    const { rows: [server] } = await admin.query('SELECT inet_server_addr() AS address');
    if (server.address !== '127.0.0.1') throw new Error('仅允许初始化本机 PostgreSQL');
    const existing = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [LOCAL_DB]);
    if (!existing.rowCount) await admin.query(`CREATE DATABASE "${LOCAL_DB}"`);
  } finally { await admin.end(); }

  const local = new Client({ ...LOCAL_DB_CONNECTION, database: LOCAL_DB });
  await local.connect();
  try {
    const { rows: [server] } = await local.query("SELECT current_database() AS name, inet_server_addr() AS address, to_regclass('public.evaluation_user_run_history') IS NOT NULL AS ready");
    if (server.name !== LOCAL_DB || server.address !== '127.0.0.1') throw new Error('本机 OpenFoam 数据库校验失败');
    if (server.ready) return;
    await local.query('BEGIN');
    await local.query(`CREATE TABLE public.auth_users (id text PRIMARY KEY, username text);
      INSERT INTO public.auth_users (id, username) VALUES ('local-openfoam-schema-admin', 'admin')`);
    for (const migration of ['003_evaluation_runs.sql', '010_user_run_history.sql', '011_run_ownership.sql']) {
      const sql = readFileSync(path.join(__dirname, '../migrations', migration), 'utf8')
        .replace("'science_admin', 'science_evaluation'", `'${LOCAL_DB}'`)
        .replace(/^BEGIN;\s*$/m, '').replace(/^COMMIT;\s*$/m, '');
      await local.query(sql);
    }
    await local.query('COMMIT');
  } finally { await local.end(); }
}

initialize().then(() => console.log('本地 OpenFoam 数据库已就绪')).catch(error => {
  console.error('本地 OpenFoam 数据库初始化失败', error.code || error.message);
  process.exitCode = 1;
});
