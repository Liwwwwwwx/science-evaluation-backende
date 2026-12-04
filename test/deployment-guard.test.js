const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createApp } = require('../src/app');
const { deploymentGuard } = require('../scripts/deployment-guard');

test('发布保护只接受服务令牌，运行中拒绝发布，失败后可解除暂停', async t => {
  const token = 'test-deployment-token-01234567890123456789';
  let active = true, paused = false;
  const server = createApp({ token, researchTurns: {
    prepareDeployment() { if (active) throw Error('busy'); paused = true; },
    resumeAfterDeployment() { paused = false; },
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/api/internal/deployment`;
  const env = { PORT: String(port), EVALUATION_SERVICE_TOKEN: token, EVALUATION_RESEARCH_TURNS_DIR: '/private/turns' };
  assert.equal((await fetch(base + '/prepare', { method: 'POST' })).status, 401);
  assert.equal((await fetch(base + '/prepare', { method: 'POST', headers: { cookie: 'evaluation_session=user' } })).status, 401);
  assert.equal((await fetch(base + '/prepare', { headers: { authorization: `Bearer ${token}` } })).status, 405);
  await assert.rejects(deploymentGuard('prepare', { env }), /Active follow-ups/);
  assert.equal(paused, false);
  active = false;
  await deploymentGuard('prepare', { env });
  assert.equal(paused, true);
  await deploymentGuard('resume', { env });
  assert.equal(paused, false);
});

test('旧版本仅在未配置追问时可升级，连接和认证失败不放行', async () => {
  const env = { EVALUATION_SERVICE_TOKEN: 'test-token' };
  const missing = async () => new Response('', { status: 404 });
  await deploymentGuard('prepare', { env, request: missing });
  await assert.rejects(deploymentGuard('prepare', { env: { ...env, EVALUATION_RESEARCH_TURNS_DIR: '/private/turns' }, request: missing }), /guard unavailable/);
  for (const status of [401, 500]) await assert.rejects(deploymentGuard('prepare', { env, request: async () => new Response('', { status }) }));
  await assert.rejects(deploymentGuard('prepare', { env, request: async () => { throw Error('network error'); } }), /Cannot verify/);
  await assert.rejects(deploymentGuard('prepare', { env, request: async () => Response.json({}) }), /Invalid deployment guard response/);
});

test('发布脚本在检查失败后解除暂停；已停止的服务不请求运行中保护', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'evaluation-deploy-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin'); fs.mkdirSync(bin);
  const executable = (name, body) => fs.writeFileSync(path.join(bin, name), '#!/bin/bash\n' + body, { mode: 0o700 });
  executable('flock', 'exit 0\n');
  executable('npm', 'exit 0\n');
  executable('tar', 'cat >/dev/null\n');
  executable('sudo', 'echo unexpected-restart >> "$TEST_LOG"; exit 99\n');
  executable('systemctl', 'case "$*" in *ActiveState*) echo "$TEST_BACKEND_STATE";; *MainPID*) echo 0;; *) exit 99;; esac\n');
  executable('node', `case "\${!#}" in
prepare) echo prepare >> "$TEST_LOG"; exit "$TEST_PREPARE_EXIT";;
resume) echo resume >> "$TEST_LOG"; exit 0;;
-) cat >/dev/null; echo database-check >> "$TEST_LOG"; exit 17;;
*) exit 99;; esac
`);
  const original = fs.readFileSync(path.join(__dirname, '../ops/deploy.sh'), 'utf8');
  assert.equal(original.split('root=/data/science-evaluation').length, 2);
  const script = path.join(directory, 'deploy.sh');
  fs.writeFileSync(script, original.replace('root=/data/science-evaluation', 'root="$TEST_DEPLOY_ROOT"'));
  for (const [index, state, prepareExit, expected] of [
    [0, 'active', '0', ['prepare', 'database-check', 'resume']],
    [1, 'active', '1', ['prepare', 'resume']],
    [2, 'inactive', '0', ['database-check']],
  ]) {
    const root = path.join(directory, 'root-' + index), log = path.join(directory, 'log-' + index);
    fs.mkdirSync(path.join(root, 'releases/backend'), { recursive: true });
    const result = spawnSync('bash', [script, 'backend', 'a'.repeat(40)], { encoding: 'utf8', input: '', env: {
      ...process.env, PATH: bin + path.delimiter + process.env.PATH,
      TEST_DEPLOY_ROOT: root, TEST_LOG: log, TEST_BACKEND_STATE: state, TEST_PREPARE_EXIT: prepareExit,
    } });
    assert.notEqual(result.status, 0, result.stderr);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), expected);
    assert.equal(fs.existsSync(path.join(root, 'current-backend')), false);
  }
});
