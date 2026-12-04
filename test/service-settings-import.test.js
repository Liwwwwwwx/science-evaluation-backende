const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServiceSettings } = require('../src/runs/service-settings');
const { previewServiceImport } = require('../src/runs/service-settings-import');
const { createApp } = require('../src/app');

function fixture(defaults = {}) {
  let row = { version: 3, overrides: {} }, writes = 0;
  const client = { release() {}, async query(sql, args) {
    if (sql.startsWith('SELECT version, overrides')) return { rows: [structuredClone(row)] };
    if (sql.includes('information_schema.tables')) return { rows: [] };
    if (sql.startsWith('UPDATE public.evaluation_service_settings')) { writes++; row = { version: row.version + 1, overrides: JSON.parse(args[0]) }; return { rows: [structuredClone(row)] }; }
    return { rows: [] };
  } };
  const settings = createServiceSettings({ pool: { query: client.query, connect: async () => client }, defaults, factories: {} });
  return { settings, writes: () => writes };
}
const row = (values, number = 7) => ({ row: number, values });
function workbook() {
  return { version: 3, sheets: {
    services: [row({ '服务标识': 'custom-team-qa', '服务名称': '团队问答', '服务地址': 'ws://8.8.8.8/start', '允许测评': '否', '最大并发': 2,
      '接入方式': '自定义JSON', '请求JSON': '{"question":"{{question}}"}', '回答字段': 'data.answer', '回答接收方式': '逐段追加', '结束字段': 'done', '结束值JSON': true, '错误字段': 'error', '出题提示词': '  保留提示词前后空白\n' })],
    scenarios: [row({ '服务标识': 'custom-team-qa', '场景标识': 'general', '场景名称': '一般问答', '场景说明': '先说明依据', '题型': '' })],
    examples: [row({ '服务标识': 'custom-team-qa', '场景标识': 'general', '序号': 2, '题目示例': '第二条完整问题' }), row({ '服务标识': 'custom-team-qa', '场景标识': 'general', '序号': 1, '题目示例': '第一条完整问题' }, 8)],
  } };
}
function namedWorkbook() {
  const input = workbook(); input.referenceMode = 'name';
  delete input.sheets.services[0].values['服务标识'];
  for (const type of ['scenarios', 'examples']) for (const record of input.sheets[type]) {
    record.values['服务名称'] = '团队问答'; record.values['场景名称'] = '一般问答';
    delete record.values['服务标识']; delete record.values['场景标识'];
  }
  return input;
}

test('名称模板自动生成内部编号，重复导入复用服务和场景编号而不重复创建', async () => {
  const { settings, writes } = fixture(); const input = namedWorkbook();
  const preview = await previewServiceImport(settings, input);
  assert.deepEqual(preview.errors, []); assert.equal(writes(), 0);
  assert.match(preview.items[0].key, /^custom-[a-f0-9-]+$/);
  assert.match(preview.items[0].generation.scenarios[0].id, /^scene-[a-f0-9-]+$/);
  const saved = await settings.save({ version: preview.version, items: preview.items }, 'admin');
  const same = await previewServiceImport(settings, { ...input, version: saved.version });
  assert.deepEqual(same.summary, { create: 0, update: 0, unchanged: 1 });
  input.version = saved.version; input.sheets.services[0].values['最大并发'] = 1;
  const changed = await previewServiceImport(settings, input);
  assert.equal(changed.items[0].key, preview.items[0].key);
  assert.equal(changed.items[0].generation.scenarios[0].id, preview.items[0].generation.scenarios[0].id);
});

test('名称模板拒绝表内重名及悬空关联，平台同名服务或同名场景也不能被猜测更新', async () => {
  for (const mutate of [
    input => input.sheets.services.push(structuredClone(input.sheets.services[0])),
    input => input.sheets.scenarios.push(structuredClone(input.sheets.scenarios[0])),
    input => { input.sheets.scenarios[0].values['服务名称'] = '不存在的服务'; },
    input => { input.sheets.examples[0].values['场景名称'] = '不存在的场景'; },
  ]) {
    const { settings } = fixture(); const input = namedWorkbook(); mutate(input);
    const preview = await previewServiceImport(settings, input);
    assert.ok(preview.errors.length); assert.deepEqual(preview.items, []);
    assert.ok(preview.errors.every(e => !e.column.includes('标识')));
  }
  const { settings } = fixture(); const existing = await settings.list();
  const base = { ...existing.items[0], label: '团队问答', generation: { prompt: '', scenarios: [
    { id: 'one', name: '一般问答', description: '', examples: [] }, { id: 'two', name: '一般问答', description: '', examples: [] },
  ] } };
  const proxy = { validateItem: settings.validateItem, list: async () => ({ ...existing, items: [base, { ...base, key: 'literature' }] }) };
  assert.ok((await previewServiceImport(proxy, namedWorkbook())).errors.some(e => e.message.includes('同名服务')));
  proxy.list = async () => ({ ...existing, items: [base] });
  assert.ok((await previewServiceImport(proxy, namedWorkbook())).errors.some(e => e.message.includes('同名场景')));
});

test('不同服务可使用相同场景名，题目按两个名称关联；未知关联模式拒绝', async () => {
  const { settings } = fixture(); const input = namedWorkbook();
  for (const type of ['services', 'scenarios', 'examples']) {
    const copies = input.sheets[type].map(record => { const copy = structuredClone(record); copy.values['服务名称'] = '第二个服务'; if (type === 'examples') copy.values['题目示例'] += '（第二个）'; return copy; });
    input.sheets[type].push(...copies);
  }
  const preview = await previewServiceImport(settings, input);
  assert.deepEqual(preview.errors, []); assert.equal(preview.summary.create, 2);
  assert.notEqual(preview.items[0].generation.scenarios[0].id, preview.items[1].generation.scenarios[0].id);
  assert.ok(preview.items[1].generation.scenarios[0].examples.every(x => x.endsWith('（第二个）')));
  await assert.rejects(previewServiceImport(settings, { ...input, referenceMode: 'guess' }), { code: 'SERVICE_IMPORT_INVALID' });
});

test('预览不写数据库，按标识关联场景并按序号排序，确认后一次保存且保留其他服务', async () => {
  const { settings, writes } = fixture();
  const input = workbook();
  const preview = await previewServiceImport(settings, input);
  assert.deepEqual(preview.errors, []);
  assert.deepEqual(preview.summary, { create: 1, update: 0, unchanged: 0 });
  assert.equal(writes(), 0);
  assert.equal(preview.items[0].maxConcurrency, 2);
  assert.equal(preview.items[0].protocol.doneValueJson, 'true');
  assert.equal(preview.items[0].generation.prompt, '  保留提示词前后空白\n');
  assert.deepEqual(preview.items[0].generation.scenarios[0].examples, ['第一条完整问题', '第二条完整问题']);
  const saved = await settings.save({ version: preview.version, items: preview.items }, 'admin');
  assert.equal(writes(), 1); assert.equal(saved.version, 4);
  assert.equal(saved.items.find(item => item.key === 'custom-team-qa').maxConcurrency, 2);
  assert.ok(saved.items.some(item => item.key === 'literature'));
  const unchanged = await previewServiceImport(settings, { ...input, version: 4 });
  assert.equal(unchanged.items.length, 0); assert.equal(unchanged.summary.unchanged, 1);
});

test('重复服务、悬空场景、重复示例和错误 JSON 按表名行号报错，整批不可保存', async () => {
  for (const mutate of [
    input => input.sheets.services.push({ ...structuredClone(input.sheets.services[0]), row: 8 }),
    input => { input.sheets.scenarios[0].values['服务标识'] = 'custom-missing'; },
    input => { input.sheets.examples[1].values['序号'] = 2; },
    input => { input.sheets.services[0].values['请求JSON'] = 'invalid'; },
    input => { input.sheets.services[0].values['最大并发'] = 0; },
    input => { input.sheets.scenarios[0].values['场景标识'] = 'UPPER CASE'; },
    input => { input.sheets.examples[0].values['题目示例'] = 'x'.repeat(10001); },
  ]) {
    const { settings, writes } = fixture(); const input = workbook(); mutate(input);
    const preview = await previewServiceImport(settings, input);
    assert.ok(preview.errors.length); assert.ok(preview.errors.every(error => error.sheet && error.row >= 7 && error.message));
    assert.deepEqual(preview.items, []); assert.equal(writes(), 0);
  }
});

test('保留现有模式不覆盖原协议，删除表内场景会在预览中显示数量变化', async () => {
  const { settings } = fixture(); const input = workbook();
  let preview = await previewServiceImport(settings, input);
  await settings.save({ version: preview.version, items: preview.items }, 'admin');
  const oldProtocol = preview.items[0].protocol;
  input.version = 4; input.sheets.services[0].values['接入方式'] = '保留现有';
  for (const key of ['请求JSON', '回答字段', '回答接收方式', '结束字段', '结束值JSON', '错误字段']) input.sheets.services[0].values[key] = '';
  input.sheets.scenarios = []; input.sheets.examples = [];
  preview = await previewServiceImport(settings, input);
  assert.deepEqual(preview.errors, []); assert.deepEqual(preview.items[0].protocol, oldProtocol);
  assert.deepEqual(preview.changes[0].before, { scenarios: 1, examples: 2 });
  assert.deepEqual(preview.changes[0].after, { scenarios: 0, examples: 0 });
  input.sheets.services[0].values['请求JSON'] = '{"new":"ignored?"}';
  assert.ok((await previewServiceImport(settings, input)).errors.some(error => error.column === '接入方式'));
});

test('保留默认地址不写入覆盖值；只出题服务不能被 Excel 开启执行；航空文献上限为 1', async () => {
  const withDefault = fixture({ 'mission-material': { serviceAddress: 'ws://8.8.8.8/start' } });
  const preserved = await previewServiceImport(withDefault.settings, { version: 3, sheets: {
    services: [row({ '服务标识': 'mission-material', '服务名称': '主服务改名', '服务地址': 'ws://8.8.8.8/start', '接入方式': '保留现有', '最大并发': 5, '允许测评': '是' })], scenarios: [], examples: [],
  } });
  assert.deepEqual(preserved.errors, []); assert.equal(preserved.items[0].address, null);
  const { settings } = fixture();
  for (const [key, mode, concurrency, enabled, errorColumn] of [
    ['alloy', '仅出题', '', '是', ''], ['literature-aircraft', '保留现有', 2, '否', '最大并发'], ['custom-new', '保留现有', 1, '否', '接入方式'],
  ]) {
    const input = { version: 3, sheets: { services: [row({ '服务标识': key, '服务名称': '测试服务', '服务地址': '', '接入方式': mode, '最大并发': concurrency, '允许测评': enabled })], scenarios: [], examples: [] } };
    const preview = await previewServiceImport(settings, input);
    assert.ok(preview.errors.some(error => error.column === errorColumn));
  }
});

test('预览与确认都检查版本，保存前再次验证并发与协议，不能用篡改预览绕过', async () => {
  const { settings, writes } = fixture(); const input = workbook();
  await assert.rejects(previewServiceImport(settings, { ...input, version: 2 }), { code: 'SERVICE_SETTINGS_CONFLICT' });
  const preview = await previewServiceImport(settings, input);
  await settings.save({ version: 3, items: [{ key: 'literature', enabled: false }] }, 'admin');
  await assert.rejects(settings.save({ version: preview.version, items: preview.items }, 'admin'), { code: 'SERVICE_SETTINGS_CONFLICT' });
  await assert.rejects(settings.save({ version: 4, items: [{ ...preview.items[0], maxConcurrency: 99 }] }, 'admin'), { code: 'SERVICE_SETTINGS_INVALID' });
  assert.equal(writes(), 1);
});

test('Excel 预览接口仅允许同源管理员，不执行保存', async t => {
  const { settings, writes } = fixture();
  const server = createApp({ token: 'test'.repeat(8), serviceSettings: settings, publicOrigin: 'http://localhost',
    authService: { async authenticate(id) { if (!id) throw Object.assign(new Error('请登录'), { status: 401 }); return { id, username: id, permissions: ['team-services:read', 'team-services:write'] }; } } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/evaluation/unified/service-settings/import-preview`;
  const send = (user, origin = 'http://localhost') => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: `evaluation_session=${user}`, origin }, body: JSON.stringify(workbook()) });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await send('member')).status, 403);
  assert.equal((await send('admin', 'http://other.invalid')).status, 403);
  const response = await send('admin'); assert.equal(response.status, 200); assert.equal((await response.json()).summary.create, 1); assert.equal(writes(), 0);
});

const socket = process.env.EVALUATION_SETTINGS_TEST_PG_SOCKET;
test('隔离 PostgreSQL：整批新增、原子失败、版本冲突和 JSONB 配置回读', { skip: !socket }, async t => {
  assert.match(socket, /^\/tmp\/science-settings-pg\.[A-Za-z0-9]+$/);
  const { Pool } = require('pg'); const fs = require('node:fs'); const path = require('node:path');
  const pool = new Pool({ host: socket, port: 55418, database: 'science_evaluation', user: 'postgres' }); t.after(() => pool.end());
  await pool.query(fs.readFileSync(path.resolve(__dirname, '../migrations/016_evaluation_service_settings.sql'), 'utf8'));
  const settings = createServiceSettings({ pool, defaults: {}, factories: {} });
  const input = namedWorkbook(); input.version = (await settings.list()).version;
  const second = structuredClone(input.sheets.services[0]); second.row = 8; second.values['服务名称'] = '第二个服务'; input.sheets.services.push(second);
  const preview = await previewServiceImport(settings, input);
  assert.deepEqual(preview.errors, []);
  const saved = await settings.save({ version: preview.version, items: preview.items }, 'admin');
  const row = saved.items.find(item => item.label === '团队问答');
  assert.equal(row.maxConcurrency, 2); assert.equal(row.generation.scenarios[0].examples.length, 2);
  assert.deepEqual(row.protocol, preview.items[0].protocol);
  const repeated = await previewServiceImport(settings, { ...input, version: saved.version });
  assert.deepEqual(repeated.errors, []);
  assert.deepEqual(repeated.summary, { create: 0, update: 0, unchanged: 2 });
  assert.deepEqual(repeated.items, []);
  await assert.rejects(settings.save({ version: preview.version, items: preview.items }, 'admin'), { code: 'SERVICE_SETTINGS_CONFLICT' });
  await assert.rejects(settings.save({ version: saved.version, items: [{ ...preview.items[0], label: '不应被保存' }, { ...preview.items[1], maxConcurrency: 99 }] }, 'admin'));
  assert.equal((await settings.list()).items.find(item => item.key === row.key).label, '团队问答');
  assert.equal((await settings.list()).version, saved.version);
});


test('JSONB 字段顺序不触发假更新，实际值和示例顺序变化仍可识别', async () => {
  const { settings } = fixture(); const input = namedWorkbook();
  const preview = await previewServiceImport(settings, input);
  const saved = await settings.save({ version: preview.version, items: preview.items }, 'admin');
  const reorder = value => Array.isArray(value) ? value.map(reorder) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reorder(child)])) : value;
  const proxy = { validateItem: settings.validateItem, list: async () => reorder(saved) };
  input.version = saved.version;
  const repeated = await previewServiceImport(proxy, input);
  assert.deepEqual(repeated.summary, { create: 0, update: 0, unchanged: 1 });
  input.sheets.services[0].values['结束值JSON'] = false;
  assert.deepEqual((await previewServiceImport(proxy, input)).changes[0].fields, ['接入规则']);
  input.sheets.services[0].values['结束值JSON'] = true;
  input.sheets.examples[0].values['序号'] = 1; input.sheets.examples[1].values['序号'] = 2;
  assert.deepEqual((await previewServiceImport(proxy, input)).changes[0].fields, ['出题配置']);
});
