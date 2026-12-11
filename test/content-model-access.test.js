const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { builtinRule } = require('../src/scoring/rules');

const origin = 'http://localhost';
const token = 'test-service-token'.repeat(2);
const id = '11111111-1111-4111-8111-111111111111';
const bank = '/api/question-bank';
const evaluation = '/api/evaluation';
const moePath = evaluation + '/unified/moe';
const standardsPath = evaluation + '/standards';
const machineGeneration = '/api/admin/team-services/evaluations/question-bank/generate';
const question = '请比较两种头盔材料。';

async function fixture(t) {
  const calls = [];
  const record = name => () => { calls.push(name); return {}; };
  const questionBank = { get: async questionId => ({ status: 'active', question,
    serviceKey: questionId === 'fixed' ? 'blocked' : null,
    applicableServices: questionId === 'domain' ? ['blocked'] : [] }) };
  for (const name of ['import', 'saveRandom', 'saveScenario', 'setDomain', 'update', 'retire', 'restore']) questionBank[name] = record(name);
  const server = createApp({ token, publicOrigin: origin, questionBankWriteEnabled: true, rulesWriteEnabled: true,
    runWriteEnabled: true, reportWriteEnabled: true, questionBank,
    authService: { async authenticate(name) {
      if (!name) throw Object.assign(new Error('请登录'), { status: 401 });
      const permissions = ['team-services:read', 'team-services:write'];
      if (['legacy', 'admin'].includes(name)) return { id: name, username: name, permissions };
      const mode = name === 'viewer' ? 'read_only' : name === 'multiround' ? 'multi' : 'single';
      return { id: name, username: name, permissions, evaluationAccess: { mode,
        serviceKeys: ['viewer', 'empty'].includes(name) ? [] : ['allowed'], allowManualBatch: false } };
    } },
    openTests: { updateQuestion: record('edit-open') },
    moe: { importQuestions: record('moe-import'), importDocument: record('moe-doc'), extractDocument: record('extract') },
    standardsRepository: { list: async () => ({ items: [{ id, question, content: {} }] }),
      save: record('save-standard'), confirm: record('confirm') },
    rules: { catalog: () => ({ active: builtinRule(), storageReady: true }), create: record('create-rule'), change: record('change-rule') },
    generator: { generate: record('generate') }, directScore: { score: record('score') },
    standards: { generate: record('standard'), suggestConditions: record('suggest') }, dailyReports: { request: record('report') },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function request(actor, path, method = 'POST', body = {}) {
    const headers = { origin, 'content-type': 'application/json', 'idempotency-key': id };
    if (actor === 'machine') headers.authorization = 'Bearer ' + token;
    else headers.cookie = 'evaluation_session=' + actor;
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers, body: method === 'GET' ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  return { calls, request };
}

test('公共题库和规则的每种修改都只允许 admin，普通账号保留读取', async t => {
  const { calls, request } = await fixture(t);
  const mutations = [
    ...[['import', 'POST', 201], ['random-save', 'POST'], ['scenario-save', 'POST', 201], ['update', 'PUT'], ['domain', 'PUT'], ['delete', 'DELETE'], ['restore', 'POST']].map(([path, method, code]) => [bank + '/' + path, method, code]),
    [evaluation + '/question-standards'], [evaluation + '/question-standards/' + id + '/confirm'],
    [moePath + '/import', 'POST', 201], [moePath + '/import-document', 'POST', 201],
    [evaluation + '/unified/open-tests/set/questions/' + id],
    [evaluation + '/rules', 'POST', 201],
    ...['save', 'publish', 'activate', 'archive'].map(action => [evaluation + '/rules/' + id + '/' + action]),
  ];
  for (const [path, method = 'POST', status = 200] of mutations) {
    for (const actor of ['single', 'legacy', 'viewer']) {
      assert.equal((await request(actor, path, method, { id, username: 'admin' })).status, 403, path);
    }
    assert.equal((await request('admin', path, method, { id })).status, status, path);
  }
  assert.equal(calls.length, mutations.length);
  for (const actor of ['admin', 'single', 'viewer']) {
    assert.equal((await request(actor, bank + '/access', 'GET')).body.access.canManageQuestions, actor === 'admin');
    assert.equal((await request(actor, evaluation + '/rules', 'GET')).body.canWrite, actor === 'admin');
  }
});

test('付费请求在调用模型前核对账号、服务和所选题目，保留老账号执行权限', async t => {
  const { calls, request } = await fixture(t);
  const operations = [
    [bank + '/generate', { serviceKey: 'allowed', count: 1 }], [standardsPath, { question }],
    [standardsPath + '/condition-suggestions', { question }], [evaluation + '/direct-score', { question, standard: { type: 'text', text: '标准' } }],
    [evaluation + '/unified/daily-reports/2026-12-10/generate', {}],
  ];
  for (const actor of ['viewer', 'empty']) {
    for (const [path, body] of operations) assert.equal((await request(actor, path, 'POST', body)).status, 403, path);
  }
  assert.equal((await request('single', bank + '/generate', 'POST', { serviceKey: ' blocked ' })).status, 403);
  for (const questionId of ['fixed', 'domain']) {
    const questionRef = { questionId, datasetVersion: 'v1' };
    const body = { question, questionRef, serviceKey: 'allowed' };
    assert.equal((await request('single', standardsPath, 'POST', body)).status, 403);
    assert.equal((await request('single', evaluation + '/direct-score', 'POST', { ...body, standard: { type: 'saved', id, ...questionRef } })).status, 403);
  }
  assert.deepEqual(calls, []);
  for (const actor of ['single', 'multiround', 'legacy']) {
    for (const [path, body] of operations) assert.ok([200, 202].includes((await request(actor, path, 'POST', body)).status), path);
  }
  assert.equal(calls.length, operations.length * 3);
});

test('出题与标准分别限额，补全与标准共用额度，并发请求和内部令牌受限', async t => {
  const { calls, request } = await fixture(t);
  const responses = await Promise.all(Array.from({ length: 21 }, () => request('single', bank + '/generate')));
  assert.equal(responses.filter(r => r.status === 200).length, 20);
  assert.equal(responses.find(r => r.status === 429)?.body.error.code, 'GENERATION_RATE_LIMITED');
  assert.equal(calls.filter(x => x === 'generate').length, 20);
  for (let i = 0; i < 20; i++) {
    assert.equal((await request('single', i % 2 ? standardsPath : standardsPath + '/condition-suggestions')).status, 200);
    assert.equal((await request('machine', machineGeneration)).status, 200);
    assert.equal((await request('machine', standardsPath)).status, 200);
  }
  assert.equal((await request('single', standardsPath + '/condition-suggestions')).status, 429);
  assert.equal((await request('machine', machineGeneration)).status, 429);
  assert.equal((await request('machine', standardsPath + '/condition-suggestions')).status, 429);
  assert.equal((await request('multiround', standardsPath)).status, 200);
  assert.equal((await request('multiround', bank + '/generate')).status, 200);
});

test('场景题生成要求多轮和目标服务权限，与单题共用出题限额', async t => {
  const { calls, request } = await fixture(t);
  const generate = (actor, serviceKey) => request(actor, bank + '/generate', 'POST', { questionFormat: 'scenario', serviceKey });
  assert.equal((await generate('single', 'allowed')).status, 403);
  assert.equal((await generate('multiround', 'blocked')).status, 403);
  assert.deepEqual(calls, []);
  assert.equal((await generate('multiround', 'allowed')).status, 200);
  for (let i = 0; i < 19; i++) assert.equal((await request('multiround', bank + '/generate')).status, 200);
  assert.equal((await generate('multiround', 'allowed')).status, 429);
});
