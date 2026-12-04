const { TeamServiceError } = require('../errors');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const SHEETS = { services: '服务配置', scenarios: '出题场景', examples: '题目示例' };
const HEADERS = {
  services: ['服务标识', '服务名称', '服务地址', '允许测评', '最大并发', '接入方式', '请求JSON', '回答字段', '回答接收方式', '结束字段', '结束值JSON', '错误字段', '出题提示词', '维护说明'],
  scenarios: ['服务标识', '场景标识', '场景名称', '场景说明', '题型'],
  examples: ['服务标识', '场景标识', '序号', '题目示例'],
};
const NAME_HEADERS = {
  services: HEADERS.services.slice(1),
  scenarios: ['服务名称', '场景名称', '场景说明', '题型'],
  examples: ['服务名称', '场景名称', '序号', '题目示例'],
};
const LIMITS = { services: 100, scenarios: 500, examples: 5000 };
function invalid(message) { throw new TeamServiceError(400, 'SERVICE_IMPORT_INVALID', message); }
function rowError(column, message) { throw Object.assign(new Error(message), { column }); }
function text(values, column, required = false) {
  const value = values[column];
  if (value != null && typeof value !== 'string') rowError(column, '请使用文本单元格');
  const result = ['请求JSON', '出题提示词', '场景说明', '题目示例'].includes(column) ? value || '' : (value || '').trim();
  if (required && !result.trim()) rowError(column, '此项必填');
  return result;
}
function positiveInteger(values, column, max) {
  const value = values[column];
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '' || !/^\d+$/.test(String(value))) rowError(column, `请填写 1 到 ${max} 的整数`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) rowError(column, `请填写 1 到 ${max} 的整数`);
  return number;
}
function yesNo(value) {
  if (value === true || value === '是') return true;
  if (value === false || value === '否') return false;
  rowError('允许测评', '请填写“是”或“否”');
}

async function previewServiceImport(serviceSettings, input) {
  if (!input || !Number.isInteger(input.version) || !input.sheets || typeof input.sheets !== 'object') invalid('导入格式无效，请重新选择模板文件');
  if (input.referenceMode !== undefined && !['key', 'name'].includes(input.referenceMode)) invalid('导入关联方式无效');
  const byName = input.referenceMode === 'name';
  for (const [key, max] of Object.entries(LIMITS)) {
    const rows = input.sheets[key];
    if (!Array.isArray(rows) || rows.length > max) invalid(`${SHEETS[key]}最多 ${max} 行`);
    for (const record of rows) {
      if (!record || !Number.isInteger(record.row) || record.row < 1 || record.row > 10000 || !record.values || typeof record.values !== 'object' || Array.isArray(record.values)) invalid(`${SHEETS[key]}行格式无效`);
      if (Object.values(record.values).some(value => value != null && !['string', 'number', 'boolean'].includes(typeof value))) invalid(`${SHEETS[key]}包含不支持的单元格类型`);
    }
  }
  if (!input.sheets.services.length) invalid('服务配置至少需要一行服务');
  const current = await serviceSettings.list();
  if (!current.storageReady) throw new TeamServiceError(503, 'SERVICE_SETTINGS_UNAVAILABLE', '服务配置存储尚未启用');
  if (input.version !== current.version) throw new TeamServiceError(409, 'SERVICE_SETTINGS_CONFLICT', '配置已更新，请重新读取后再导入');
  const existing = new Map(current.items.map(item => [item.key, item]));
  const services = new Map(), scenarios = new Map(), errors = [];
  const serviceNames = new Map(), scenarioNames = new Map();
  const namedPair = (service, scenario) => JSON.stringify([service, scenario]);
  const addError = (sheet, record, error) => {
    if (errors.length < 200) errors.push({ sheet: SHEETS[sheet], row: record.row, column: error.column || '', message: error.message });
  };
  for (const record of input.sheets.services) {
    try {
      const values = record.values;
      const label = text(values, '服务名称', true);
      let key;
      if (byName) {
        if (serviceNames.has(label)) rowError('服务名称', '同一服务名称只能出现一次');
        const matches = current.items.filter(item => item.label.trim() === label);
        if (matches.length > 1) rowError('服务名称', '平台存在多个同名服务，请先在平台修改为不同名称后再导入');
        key = matches[0]?.key || `custom-${randomUUID()}`;
      } else key = text(values, '服务标识', true);
      if (services.has(key)) rowError('服务标识', '同一服务标识只能出现一次');
      const old = existing.get(key);
      if (!old && !/^custom-[a-z0-9][a-z0-9-]{0,62}$/.test(key)) rowError('服务标识', '新增服务请使用 custom- 开头的小写字母、数字和短横线');
      const mode = text(values, '接入方式', true);
      if (!['保留现有', '自定义JSON', '仅出题'].includes(mode)) rowError('接入方式', '请填写保留现有、自定义JSON或仅出题');
      if (mode === '保留现有' && !old) rowError('接入方式', '新服务必须填写自定义JSON接入规则');
      if ((mode === '仅出题') !== !!old?.generationOnly) rowError('接入方式', '仅已有的仅出题服务可以使用“仅出题”');
      const enabled = yesNo(values['允许测评']);
      const maxConcurrency = old?.generationOnly ? undefined : positiveInteger(values, '最大并发', old?.concurrencyCeiling || 5);
      if (old?.generationOnly && values['最大并发'] != null && String(values['最大并发']).trim()) rowError('最大并发', '仅出题服务请留空');
      const address = text(values, '服务地址');
      const item = {
        key, label, enabled,
        address: old && !old.address && address === (old.defaultAddress || '') ? null : address || null,
        adapterKey: old?.adapterKey || 'custom-json',
        ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
        generation: { prompt: text(values, '出题提示词'), scenarios: [] },
      };
      const protocolColumns = HEADERS.services.slice(6, 12);
      if (mode === '自定义JSON') {
        item.protocol = {
          requestJson: text(values, '请求JSON', true), textPath: text(values, '回答字段', true),
          textMode: ({ '逐段追加': 'append', '整段替换': 'replace', append: 'append', replace: 'replace' })[text(values, '回答接收方式', true)],
          donePath: text(values, '结束字段', true),
          doneValueJson: typeof values['结束值JSON'] === 'boolean' || typeof values['结束值JSON'] === 'number' ? JSON.stringify(values['结束值JSON']) : text(values, '结束值JSON', true),
          errorPath: text(values, '错误字段'),
        };
      } else {
        if (protocolColumns.some(column => values[column] != null && String(values[column]).trim())) rowError('接入方式', '保留现有或仅出题时，请将请求及回包规则列留空，避免填写内容被忽略');
        if (old?.protocol) item.protocol = old.protocol;
      }
      const entry = { item, old, record };
      services.set(key, entry);
      serviceNames.set(label, entry);
    } catch (error) { addError('services', record, error); }
  }
  for (const record of input.sheets.scenarios) {
    try {
      const values = record.values;
      const serviceName = byName ? text(values, '服务名称', true) : '';
      const name = text(values, '场景名称', true);
      const parent = byName ? serviceNames.get(serviceName) : services.get(text(values, '服务标识', true));
      if (!parent) rowError(byName ? '服务名称' : '服务标识', '找不到对应的有效服务配置行');
      const key = parent.item.key;
      let id;
      if (byName) {
        if (scenarioNames.has(namedPair(serviceName, name))) rowError('场景名称', '同一服务下的场景名称不能重复');
        const matches = (parent.old?.generation.scenarios || []).filter(item => item.name.trim() === name);
        if (matches.length > 1) rowError('场景名称', '平台中该服务存在多个同名场景，请先区分名称后再导入');
        id = matches[0]?.id || `scene-${randomUUID()}`;
      } else {
        id = text(values, '场景标识', true);
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) rowError('场景标识', '请使用不超过 64 位的小写字母、数字、短横线或下划线');
      }
      const pair = `${key}/${id}`;
      if (scenarios.has(pair)) rowError('场景标识', '同一服务下的场景标识重复');
      const kind = text(values, '题型');
      const kinds = { '配比': 'composition', '制备': 'manufacturing', composition: 'composition', manufacturing: 'manufacturing' };
      if (kind && !kinds[kind]) rowError('题型', '可留空，或填写配比、制备');
      const scenario = { id, name, description: text(values, '场景说明'), examples: [], ...(kind ? { questionKind: kinds[kind] } : {}) };
      if (scenario.name.length > 160) rowError('场景名称', '不能超过 160 个字符');
      if (scenario.description.length > 10000) rowError('场景说明', '不能超过 10000 个字符');
      if (parent.item.generation.scenarios.length >= 100) rowError(byName ? '场景名称' : '场景标识', '每个服务最多 100 个场景');
      parent.item.generation.scenarios.push(scenario);
      const entry = { scenario, examples: new Map() };
      scenarios.set(pair, entry);
      if (byName) scenarioNames.set(namedPair(serviceName, name), entry);
    } catch (error) { addError('scenarios', record, error); }
  }
  for (const record of input.sheets.examples) {
    try {
      const values = record.values;
      const parent = byName
        ? scenarioNames.get(namedPair(text(values, '服务名称', true), text(values, '场景名称', true)))
        : scenarios.get(`${text(values, '服务标识', true)}/${text(values, '场景标识', true)}`);
      if (!parent) rowError(byName ? '场景名称' : '场景标识', '找不到对应的有效出题场景行，请同时核对服务和场景');
      const order = positiveInteger(values, '序号', 100);
      if (parent.examples.has(order)) rowError('序号', '同一场景下的示例序号重复');
      const example = text(values, '题目示例', true);
      if (example.length > 10000) rowError('题目示例', '不能超过 10000 个字符');
      parent.examples.set(order, example);
    } catch (error) { addError('examples', record, error); }
  }
  for (const { scenario, examples } of scenarios.values()) scenario.examples = [...examples].sort(([a], [b]) => a - b).map(([, value]) => value);
  const items = [], changes = [];
  const fieldLabels = { label: '名称', address: '地址', enabled: '启用状态', maxConcurrency: '最大并发', protocol: '接入规则', generation: '出题配置' };
  for (const { item, old, record } of services.values()) {
    try {
      const normalized = serviceSettings.validateItem(item);
      const fields = Object.keys(fieldLabels).filter(key => !isDeepStrictEqual(normalized[key] ?? null, old?.[key] ?? null)).map(key => fieldLabels[key]);
      if (!old || fields.length) items.push(normalized);
      const count = value => ({ scenarios: value?.generation.scenarios.length || 0, examples: value?.generation.scenarios.reduce((sum, row) => sum + row.examples.length, 0) || 0 });
      changes.push({ key: item.key, label: item.label, row: record.row, action: !old ? 'create' : fields.length ? 'update' : 'unchanged', fields,
        before: old ? count(old) : null, after: count(item), maxConcurrency: item.maxConcurrency ?? null, enabled: item.enabled });
    } catch (error) { addError('services', record, error); }
  }
  return { version: current.version, items: errors.length ? [] : items, changes, errors,
    summary: { create: changes.filter(row => row.action === 'create').length, update: changes.filter(row => row.action === 'update').length, unchanged: changes.filter(row => row.action === 'unchanged').length } };
}

module.exports = { previewServiceImport, HEADERS, NAME_HEADERS, SHEETS };
