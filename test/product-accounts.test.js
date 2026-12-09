const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { createApp } = require('../src/app');
const { createProductEvaluators } = require('../src/runs/alpha-product-chat');
const { createProductAccounts } = require('../src/runs/product-accounts');

test('个人绑定只由当前用户读写，换绑及解绑后历史产品会话不会切换身份', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'product-account-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const env = { EVALUATION_ALPHA_ACCOUNTS_DIR: directory, EVALUATION_SERVICE_TOKEN: randomBytes(32).toString('hex'),
    EVALUATION_ALPHA_WEB_ORIGIN: 'https://product.invalid', EVALUATION_ALPHA_WEB_ACCOUNT: 'shared', EVALUATION_ALPHA_WEB_PASSWORD: 'fixture-valid' };
  const remote = async (url, init) => {
    assert.ok(url.endsWith('/user/login'));
    const { account, password } = JSON.parse(init.body);
    if (password !== 'fixture-valid') return Response.json({ code: 401 });
    return Response.json({ code: 200, data: { token: 'fixture-token', user_id: account + '-uid' } });
  };
  const defaults = createProductEvaluators(env, remote);
  const accounts = createProductAccounts(env, defaults, remote);
  const origin = 'https://evaluation.invalid';
  const server = createApp({ publicOrigin: origin, productAccounts: accounts, token: env.EVALUATION_SERVICE_TOKEN,
    authService: { authenticate: async cookie => {
      if (!['one', 'two'].includes(cookie)) throw Object.assign(Error('请登录'), { status: 401 });
      return { id: cookie, permissions: ['team-services:read'] };
    } } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/evaluation/unified/product-account';
  const api = (user, method = 'GET', body, from = origin) => fetch(endpoint, { method,
    headers: { Cookie: 'evaluation_session=' + user, Origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const valid = { account: 'personal', password: 'fixture-valid', owner: 'two' };
  assert.equal((await api('guest')).status, 401);
  assert.equal((await api('one', 'POST', valid, 'https://other.invalid')).status, 403);
  assert.deepEqual(await (await api('one', 'POST', valid)).json(), { account: 'personal', hasDefault: true });
  assert.deepEqual(await (await api('two')).json(), { account: null, hasDefault: true });
  const file = path.join(directory, (await fs.readdir(directory))[0]);
  const encrypted = await fs.readFile(file);
  for (const field of ['personal', 'fixture-valid', 'fixture-token']) assert.equal(encrypted.includes(field), false);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await api('one', 'POST', { ...valid, password: 'wrong' })).status, 502);
  const session = { credentialOwner: 'one', userId: 'personal-uid' };
  const key = 'alpha-web-material';
  const restored = createProductAccounts(env, defaults, remote);
  assert.equal(await (await restored.resolve('one', session))[key].verifyAccount(), session.userId);
  assert.strictEqual(await restored.resolve('two'), defaults);
  assert.strictEqual(await restored.resolve('one', { userId: 'shared-uid' }), defaults);
  await assert.rejects(restored.resolve('two', session), { status: 403 });
  await api('one', 'POST', { ...valid, account: 'replacement' });
  await assert.rejects(restored.resolve('one', session), { status: 409 });
  assert.equal(await (await restored.resolve('one'))[key].verifyAccount(), 'replacement-uid');
  await api('two', 'POST', { ...valid, account: 'second' });
  await api('one', 'DELETE');
  await assert.rejects(restored.resolve('one', session), { status: 409 });
  assert.strictEqual(await restored.resolve('one'), defaults);
  assert.equal(await (await restored.resolve('two'))[key].verifyAccount(), 'second-uid');
  await fs.writeFile(file, encrypted.subarray(1));
  await assert.rejects(restored.resolve('one'), { code: 'PRODUCT_REBIND_REQUIRED' });
  assert.equal((await restored.get('one')).needsRebind, true);
  await api('one', 'POST', valid);
  assert.equal(await (await restored.resolve('one', session))[key].verifyAccount(), session.userId);
});
