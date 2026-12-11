const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { userInfo } = require('node:os');
const argon2 = require('argon2');
const { createAuthRepository } = require('../src/auth/repository');
const { createAuthService } = require('../src/auth/service');

test('权限查询同时检查角色和用户关联的启用状态，并参数化用户 ID', async () => {
  const calls = [];
  const repo = createAuthRepository({ query: async (sql, params) => {
    calls.push({ sql, params });
    return { rows: sql.includes('current_database()') ? [{ name: 'science_evaluation' }] : [{ code: 'team-services:read' }] };
  } });
  assert.deepEqual(await repo.permissions("user'1"), ['team-services:read']);
  const { sql, params } = calls[1];
  assert.match(sql, /JOIN public\.admin_roles r ON r\.id=ur\.role_id/);
  assert.match(sql, /ur\.is_active=true AND r\.is_active=true/);
  assert.deepEqual(params, ["user'1"]);
});

// 显式启用后只连接本机已有库；所有测试数据放在当前连接的临时表中。
test('本地 PostgreSQL：角色停用即时撤销已有会话权限，启用角色和停用关联分别生效', {
  skip: process.env.EVALUATION_AUTH_LOCAL_PG_TEST !== '1',
}, async t => {
  const client = new Client({ host: '127.0.0.1', port: 5432, database: 'science_evaluation', user: userInfo().username, connectionTimeoutMillis: 2000 });
  await client.connect();
  t.after(() => client.end());
  await client.query(`
    CREATE TEMP TABLE admin_permissions (id int PRIMARY KEY, code text);
    CREATE TEMP TABLE admin_roles (id int PRIMARY KEY, is_active boolean);
    CREATE TEMP TABLE admin_role_permissions (role_id int, permission_id int);
    CREATE TEMP TABLE admin_user_roles (user_id text, role_id int, is_active boolean);
    INSERT INTO admin_permissions VALUES (1, 'team-services:read'), (2, 'team-services:write');
    INSERT INTO admin_roles VALUES (1, true), (2, false), (3, true);
    INSERT INTO admin_role_permissions VALUES (1, 1), (2, 2), (3, 2);
    INSERT INTO admin_user_roles VALUES ('alice', 1, true), ('alice', 2, true), ('alice', 3, false);
  `);
  // 执行生产权限查询，仅把固定 public 表名切换到会话临时表，绝不修改真实权限数据。
  const repo = createAuthRepository({ query: (sql, params) => client.query(sql.replaceAll('public.admin_', 'pg_temp.admin_'), params) });
  const user = { id: 'alice', username: 'alice', password_hash: await argon2.hash('test-password'), token_version: 1 };
  const sessions = new Map();
  const service = createAuthService({
    permissions: repo.permissions, userByName: async () => user,
    createSession: async (hash, value) => sessions.set(hash, value), session: async hash => sessions.get(hash),
  });
  assert.deepEqual(await repo.permissions('alice'), ['team-services:read']);
  assert.deepEqual(await repo.permissions('bob'), []);
  const { token } = await service.login({ username: 'alice', password: 'test-password' });
  assert.deepEqual((await service.authenticate(token)).permissions, ['team-services:read']);

  await client.query('UPDATE pg_temp.admin_roles SET is_active=false WHERE id=1');
  await assert.rejects(service.authenticate(token), { status: 403, code: 'FORBIDDEN' });
  await assert.rejects(service.login({ username: 'alice', password: 'test-password' }), { status: 403, code: 'FORBIDDEN' });

  await client.query('UPDATE pg_temp.admin_roles SET is_active=true WHERE id IN (1, 2)');
  assert.deepEqual((await service.authenticate(token)).permissions.sort(), ['team-services:read', 'team-services:write']);
  await client.query('UPDATE pg_temp.admin_user_roles SET is_active=false WHERE role_id=2');
  assert.deepEqual((await service.authenticate(token)).permissions, ['team-services:read']);
});
