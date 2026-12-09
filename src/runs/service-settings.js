const { isIPv4 } = require('node:net');
const { TeamServiceError } = require('../errors');
const { ADVANCED_RESEARCH_GATEWAY } = require('./service-address');

const { PRODUCT_TEAMS } = require('./alpha-product-chat');
const { defaultGenerationConfig } = require('../question-bank/generation-config');
const { randomUUID } = require('node:crypto');
const { validateProtocol, renderRequest, runJsonExchange, createJsonEvaluator } = require('./json-service');
const { OPENFOAM_KEY } = require('./openfoam-evaluator');
const { LEAN_PROOF_KEY } = require('./lean-proof-evaluator');
const { SELF_ITERATION_KEY } = require('./self-iteration-evaluator');

const SERVICE_LABELS = Object.freeze({
  'mission-material': 'Mission 主服务',
  advanced_research: 'Mission 高级研究',
  'alpha-rsi': '材料配比 RSI',
  'alpha-combined-rsi': '配比+制备 RSI',
  literature: '文献检索',
  'literature-aircraft': '航空文献',
  'new-material': '新材料',
  'new-material-rsi': '新材料 RSI',
  [OPENFOAM_KEY]: 'OpenFoam服务',
  [LEAN_PROOF_KEY]: '数学形式化证明',
  [SELF_ITERATION_KEY]: '自我迭代',
});
// 旧题库仍允许按这两个服务出题，但它们没有可发起的测评协议。
const GENERATION_ONLY_SERVICE_LABELS = Object.freeze({ alloy: '合金材料', synthesis: '合成制备' });
const GENERATION_ONLY_SERVICE_KEYS = Object.keys(GENERATION_ONLY_SERVICE_LABELS);
// 已停用但仍可能出现在历史题目和运行记录中的服务；不加入 ACTIVE_SERVICE_KEYS，避免它们重新出现在可发起列表。
const HISTORICAL_SERVICE_LABELS = Object.freeze({ ...GENERATION_ONLY_SERVICE_LABELS, 'physics-moe': 'Physics MoE' });
const ACTIVE_SERVICE_KEYS = Object.keys(SERVICE_LABELS);
const SPECIALTY_SERVICE_KEYS = [OPENFOAM_KEY, LEAN_PROOF_KEY, SELF_ITERATION_KEY];
const SERVICE_ADAPTERS = Object.freeze(ACTIVE_SERVICE_KEYS.map(key => ({ key, label: SERVICE_LABELS[key] })));
const CUSTOM_KEY = /^custom-[a-z0-9][a-z0-9-]{0,62}$/;
const concurrencyCeiling = key => key === 'literature-aircraft' || SPECIALTY_SERVICE_KEYS.includes(key) ? 1 : 5;
const ACTIVE_WORK = {
  unified_evaluation_runs: "status = 'queued'",
  evaluation_manual_batch_plans: "state IN ('generating', 'dispatching')",
  evaluation_trial_batch_plans: "state IN ('generating', 'dispatching')",
  evaluation_mission_daily_plans: "state = 'dispatching'",
};

function invalid(message) { throw new TeamServiceError(400, 'SERVICE_SETTINGS_INVALID', message); }

function publicIPv4(host) {
  if (!isIPv4(host)) return false;
  const [first, second, third] = host.split('.').map(Number);
  return first > 0 && first < 224 && first !== 10 && first !== 127
    && !(first === 100 && second >= 64 && second <= 127)
    && !(first === 169 && second === 254)
    && !(first === 172 && second >= 16 && second <= 31)
    && !(first === 192 && (second === 0 || second === 168 || (second === 88 && third === 99)))
    && !(first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100)))
    && !(first === 203 && second === 0 && third === 113);
}

function validateAddress(input, key, { adapterKey = key, label = SERVICE_LABELS[key] || key, customProtocol = false } = {}) {
  if (input === null) return null;
  if (adapterKey === 'advanced_research' && typeof input === 'string' && input.trim() === ADVANCED_RESEARCH_GATEWAY) return ADVANCED_RESEARCH_GATEWAY;
  const match = typeof input === 'string' && input.length <= 512 && /^(wss?):\/\/([0-9.]+)(?::([1-9][0-9]{0,4}))?(\/[A-Za-z0-9._~/-]*)$/.exec(input.trim());
  if (!match || !publicIPv4(match[2]) || (match[3] && Number(match[3]) > 65535)
      || match[4].split('/').some(segment => segment === '.' || segment === '..')
      || (!customProtocol && ['new-material', 'new-material-rsi'].includes(adapterKey) && !/\/start\/?$/.test(match[4]))) {
    invalid(`${label}：请填写 ws:// 或 wss:// 开头的完整公网 IPv4 地址和接口路径，不含账号、密码或查询参数`);
  }
  return new URL(match[0]).href;
}

async function lockBatchStart(client, version) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('evaluation-batch-start'))");
  if (version == null) return;
  const { rows: [table] } = await client.query("SELECT to_regclass('public.evaluation_service_settings') IS NOT NULL AS ready");
  const current = table.ready ? (await client.query('SELECT version FROM public.evaluation_service_settings WHERE id = 1')).rows[0]?.version : 0;
  if ((current ?? 0) !== version) throw new TeamServiceError(409, 'SERVICE_SETTINGS_CHANGED', '测评服务配置已更新，请刷新后重试');
}

function createServiceSettings({ pool, defaults, factories, localGeneration = {}, productServiceKeys = [] }) {
  const activeKeys = ACTIVE_SERVICE_KEYS.filter(key => !SPECIALTY_SERVICE_KEYS.includes(key) || Object.hasOwn(factories, key));
  const adapters = SERVICE_ADAPTERS.filter(adapter => activeKeys.includes(adapter.key));
  const localGenerationItems = new Map(Object.entries(localGeneration).map(([key, generation]) => {
    if (!SPECIALTY_SERVICE_KEYS.includes(key) || activeKeys.includes(key)) invalid('本地出题服务标识无效');
    return [key, { key, label: SERVICE_LABELS[key], adapterKey: key, generation: validateGeneration(generation, key) }];
  }));
  for (const key of productServiceKeys) {
    localGenerationItems.set(key, { key, label: PRODUCT_TEAMS[key].label, adapterKey: key, generation: defaultGenerationConfig(key) });
  }
  const cached = new Map();
  let activeTests = 0;

  async function read(client = pool) {
    try {
      const { rows } = await client.query('SELECT version, overrides FROM public.evaluation_service_settings WHERE id = 1');
      return rows[0] || null;
    } catch (error) {
      if (error.code === '42P01') return null;
      throw error;
    }
  }

  function generationFor(setting, adapterKey) {
    const defaultsForAdapter = SPECIALTY_SERVICE_KEYS.includes(adapterKey)
      ? { prompt: '', scenarios: [] } : defaultGenerationConfig(adapterKey);
    const source = setting?.generation && typeof setting.generation === 'object' ? setting.generation : defaultsForAdapter;
    const fallbackScenarios = Array.isArray(defaultsForAdapter.scenarios) ? defaultsForAdapter.scenarios : [];
    const scenarios = Array.isArray(source.scenarios) ? source.scenarios : fallbackScenarios;
    return {
      prompt: typeof source.prompt === 'string' ? source.prompt : String(defaultsForAdapter.prompt || ''),
      scenarios: scenarios.map(item => ({
        id: item?.id,
        name: item?.name,
        description: typeof item?.description === 'string' ? item.description : '',
        examples: Array.isArray(item?.examples) ? item.examples.filter(example => typeof example === 'string') : [],
        ...(item?.questionKind ? { questionKind: item.questionKind } : {}),
      })),
    };
  }

  function describe(row) {
    const overrides = row?.overrides && typeof row.overrides === 'object' ? row.overrides : {};
    const customKeys = Object.keys(overrides).filter(key => CUSTOM_KEY.test(key) && !overrides[key]?.deleted);
    const keys = [
      ...activeKeys.filter(key => !overrides[key]?.deleted),
      ...GENERATION_ONLY_SERVICE_KEYS.filter(key => !overrides[key]?.deleted),
      ...customKeys,
    ];
    const items = keys.map(key => {
      const setting = overrides[key] || {};
      const generationOnly = GENERATION_ONLY_SERVICE_KEYS.includes(key);
      const adapterKey = ACTIVE_SERVICE_KEYS.includes(key) || generationOnly ? key : setting.adapterKey;
      const label = setting.label || SERVICE_LABELS[key] || GENERATION_ONLY_SERVICE_LABELS[key] || key;
      const defaultAddress = generationOnly ? null : defaults[key]?.serviceAddress || null;
      const address = generationOnly ? null : setting.address ?? null;
      return { key, label, adapterKey, address, defaultAddress, maxConcurrency: generationOnly ? null : setting.maxConcurrency ?? concurrencyCeiling(key), concurrencyCeiling: generationOnly ? null : concurrencyCeiling(key), protocol: generationOnly ? null : setting.protocol ?? null, enabled: generationOnly ? false : setting.enabled ?? Boolean(defaultAddress), ...(generationOnly ? { generationOnly: true } : {}), generation: generationFor(setting, adapterKey) };
    });
    return { storageReady: !!row, version: row?.version ?? 0, items, adapters };
  }

  // 保留已删除服务的最后名称，供运行/历史展示使用；删除项不能重新出现在可配置列表中。
  function labelMap(row) {
    const overrides = row?.overrides && typeof row.overrides === 'object' ? row.overrides : {};
    const labels = { ...HISTORICAL_SERVICE_LABELS, ...SERVICE_LABELS };
    const knownKeys = new Set([...ACTIVE_SERVICE_KEYS, ...GENERATION_ONLY_SERVICE_KEYS]);
    for (const [key, setting] of Object.entries(overrides)) {
      if (!knownKeys.has(key) && !CUSTOM_KEY.test(key)) continue;
      if (typeof setting?.label === 'string' && setting.label.trim()) labels[key] = setting.label.trim();
    }
    return labels;
  }

  async function runtime() {
    const row = await read();
    const { items, version } = describe(row);
    const evaluators = {};
    const paused = [];
    for (const item of items) {
      if (item.generationOnly) continue;
      if (!item.enabled) {
        if (row?.overrides[item.key]?.enabled === false) paused.push(item.key);
        continue;
      }
      if (!item.address && !item.protocol) {
        if (defaults[item.key]) {
          defaults[item.key].maxConcurrency = item.maxConcurrency;
          evaluators[item.key] = defaults[item.key];
        }
        continue;
      }
      const adapterKey = item.protocol ? 'custom-json' : item.adapterKey || item.key;
      const factory = item.protocol ? address => createJsonEvaluator(address, item.protocol) : factories[adapterKey];
      if (typeof factory !== 'function') continue;
      const address = validateAddress(item.address || item.defaultAddress, item.key, { adapterKey: item.adapterKey, label: item.label, customProtocol: !!item.protocol });
      const protocolKey = JSON.stringify(item.protocol);
      let entry = cached.get(item.key);
      if (entry?.address !== address || entry?.adapterKey !== adapterKey || entry?.protocolKey !== protocolKey) {
        const evaluator = factory(address, { adapterKey, serviceKey: item.key, label: item.label });
        // 统一运行层按该元数据选择原协议路径；服务 key 本身可能是 custom-*。
        if (evaluator && typeof evaluator === 'object') evaluator.serviceAdapterKey = adapterKey;
        entry = { address, adapterKey, protocolKey, evaluator };
        cached.set(item.key, entry);
      }
      evaluators[item.key] = entry.evaluator;
      if (entry.evaluator) entry.evaluator.maxConcurrency = item.maxConcurrency;
    }
    return { evaluators, paused, version, labels: labelMap(row) };
  }

  function validateGeneration(generation, adapterKey) {
    if (generation === undefined) return generationFor(null, adapterKey);
    if (!generation || typeof generation !== 'object' || Array.isArray(generation) || typeof generation.prompt !== 'string' || generation.prompt.length > 30000 || !Array.isArray(generation.scenarios) || generation.scenarios.length > 100) invalid('出题配置格式无效');
    const scenarios = generation.scenarios.map((scenario, index) => {
      if (!scenario || typeof scenario !== 'object' || typeof scenario.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(scenario.id) || typeof scenario.name !== 'string' || !scenario.name.trim() || scenario.name.length > 160 || typeof scenario.description !== 'string' || scenario.description.length > 10000 || !Array.isArray(scenario.examples) || scenario.examples.length > 100 || scenario.examples.some(example => typeof example !== 'string' || example.length > 10000)) invalid(`第 ${index + 1} 个出题场景格式无效`);
      if (scenario.questionKind !== undefined && !['composition', 'manufacturing'].includes(scenario.questionKind)) invalid('出题场景类型无效');
      return { id: scenario.id, name: scenario.name.trim(), description: scenario.description, examples: scenario.examples, ...(scenario.questionKind ? { questionKind: scenario.questionKind } : {}) };
    });
    const seen = new Set();
    if (scenarios.some(scenario => seen.has(scenario.id) || (seen.add(scenario.id), false))) invalid('出题场景 ID 不能重复');
    return { prompt: generation.prompt, scenarios };
  }

  function validateItem(item) {
    if (!item || typeof item !== 'object' || typeof item.key !== 'string') invalid('服务配置或版本无效');
    const builtIn = activeKeys.includes(item.key);
    const generationOnly = GENERATION_ONLY_SERVICE_KEYS.includes(item.key);
    if (!builtIn && !generationOnly && !CUSTOM_KEY.test(item.key)) invalid('服务标识无效');
    if (item.deleted === true) return;
    if (item.maxConcurrency !== undefined && (!Number.isInteger(item.maxConcurrency) || item.maxConcurrency < 1 || item.maxConcurrency > concurrencyCeiling(item.key))) invalid(`最大并发需为 1 到 ${concurrencyCeiling(item.key)} 的整数`);
    if (item.label !== undefined && (typeof item.label !== 'string' || !item.label.trim() || item.label.length > 100)) invalid('服务名称无效');
    if (!builtIn && (typeof item.label !== 'string' || !item.label.trim() || item.label.length > 100)) invalid('自定义服务名称无效');
    if (generationOnly) {
      if (item.adapterKey !== undefined && item.adapterKey !== item.key) invalid('服务协议无效');
      if (item.enabled !== undefined && typeof item.enabled !== 'boolean') invalid('服务或启用状态无效');
      if (item.enabled === true || (item.address !== undefined && item.address !== null && item.address !== '')) invalid('该服务仅支持出题配置，不能发起测评');
      return { ...item, adapterKey: item.key, address: null, enabled: false, ...(item.generation !== undefined ? { generation: validateGeneration(item.generation, item.key) } : {}) };
    }
    const adapterKey = builtIn ? item.key : item.protocol ? 'custom-json' : item.adapterKey;
    if ((SPECIALTY_SERVICE_KEYS.includes(item.key) && item.protocol !== undefined) ||
        (!builtIn && SPECIALTY_SERVICE_KEYS.includes(adapterKey))) invalid('专项服务须使用自身的固定协议和服务标识');
    if (!item.protocol && !adapters.some(adapter => adapter.key === adapterKey)) invalid('服务协议无效');
    if (item.protocol === null) invalid('不能清空接入规则，请保留现有配置或填写新的规则');
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') invalid('服务或启用状态无效');
    const address = item.address === undefined ? undefined : validateAddress(item.address, item.key, { adapterKey, label: item.label || SERVICE_LABELS[item.key], customProtocol: !!item.protocol });
    const protocol = item.protocol === undefined ? undefined : validateProtocol(item.protocol, address || defaults[item.key]?.serviceAddress || '');
    if (item.enabled && address == null && !defaults[item.key]?.serviceAddress) invalid(`${item.label || SERVICE_LABELS[item.key]}启用前需要填写服务地址`);
    return { ...item, adapterKey, ...(protocol ? { protocol } : {}), ...(address !== undefined ? { address } : {}), ...(item.generation !== undefined ? { generation: validateGeneration(item.generation, adapterKey) } : {}) };
  }

  async function save(input, userId) {
    if (!input || !Number.isInteger(input.version) || input.version < 0 || !Array.isArray(input.items) || !input.items.length || input.items.length > 100) invalid('服务配置或版本无效');
    const changed = {};
    const seen = new Set();
    for (const item of input.items) {
      if (!item || typeof item.key !== 'string' || seen.has(item.key)) invalid('服务或启用状态无效');
      seen.add(item.key);
      if (item.deleted !== undefined && typeof item.deleted !== 'boolean') invalid('服务删除状态无效');
      if (item.deleted === true) {
        if (!ACTIVE_SERVICE_KEYS.includes(item.key) && !GENERATION_ONLY_SERVICE_KEYS.includes(item.key) && !CUSTOM_KEY.test(item.key)) invalid('服务标识无效');
        changed[item.key] = { deleted: true };
        continue;
      }
      const value = validateItem(item);
      const generationOnly = GENERATION_ONLY_SERVICE_KEYS.includes(item.key);
      changed[item.key] = {
        ...(value.label !== undefined ? { label: value.label.trim() } : {}),
        ...((value.key.startsWith('custom-') || generationOnly) ? { adapterKey: value.adapterKey } : {}),
        ...(generationOnly ? { address: null, enabled: false } : value.address !== undefined ? { address: value.address } : {}),
        ...(!generationOnly && value.enabled !== undefined ? { enabled: value.enabled } : {}),
        ...(value.generation !== undefined ? { generation: value.generation } : {}),
        ...(value.protocol !== undefined ? { protocol: value.protocol } : {}),
        ...(!generationOnly && value.maxConcurrency !== undefined ? { maxConcurrency: value.maxConcurrency } : {}),
      };
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // 批次创建在同一把事务锁内复核读到的版本。先拿锁再查待派发任务，避免使用旧事务快照。
      await lockBatchStart(client);
      const row = await read(client);
      if (!row) throw new TeamServiceError(503, 'SERVICE_SETTINGS_UNAVAILABLE', '服务配置存储尚未启用');
      if (row.version !== input.version) throw new TeamServiceError(409, 'SERVICE_SETTINGS_CONFLICT', '服务配置已被更新，请刷新后再保存');
      const present = await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])", [Object.keys(ACTIVE_WORK)]);
      const tables = new Set(present.rows.map(entry => entry.table_name));
      const pending = Object.entries(ACTIVE_WORK).filter(([table]) => tables.has(table)).map(([table, where]) => `EXISTS(SELECT 1 FROM public.${table} WHERE ${where})`);
      const merged = { ...row.overrides };
      for (const [key, value] of Object.entries(changed)) {
        const existing = { ...(merged[key] || {}) };
        if (value.deleted !== true) delete existing.deleted;
        merged[key] = { ...existing, ...value };
        // 对合并结果再校验，防止部分更新绕过 WebSocket 结束字段等检查。
        if (!merged[key].deleted) validateItem({ ...merged[key], key });
      }
      const { rows } = await client.query(`UPDATE public.evaluation_service_settings
        SET version = version + 1, overrides = $1::jsonb, updated_by = $2, updated_at = now()
        WHERE id = 1 AND NOT (${pending.join(' OR ') || 'false'}) RETURNING version, overrides`, [JSON.stringify(merged), userId]);
      if (!rows[0]) throw new TeamServiceError(409, 'SERVICE_SETTINGS_BUSY', '还有排队任务或批次正在派发，请稍后保存');
      await client.query('COMMIT');
      return describe(rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    list: async ({ includeLocalGeneration = false } = {}) => {
      const config = describe(await read());
      if (includeLocalGeneration) config.items.push(...localGenerationItems.values());
      return config;
    },
    labels: async () => labelMap(await read()),
    runtime,
    save,
    validateItem,
    test: async (input, { signal } = {}) => {
      if (!input || typeof input !== 'object') invalid('测试请求无效');
      const address = validateAddress(input.address, input.key || 'custom-test', { adapterKey: input.key, label: '测试地址', customProtocol: true });
      if (!address) invalid('请先填写测试地址');
      const protocol = validateProtocol(input.protocol, address);
      if (typeof input.question !== 'string' || !input.question.trim() || input.question.length > 10000) invalid('测试问题请填写 1 到 10000 个字符');
      const payload = renderRequest(protocol, { question: input.question, taskId: `test-${randomUUID()}` });
      if (activeTests >= 2) throw new TeamServiceError(429, 'SERVICE_TEST_BUSY', '已有连接测试正在进行，请稍后再试');
      activeTests++;
      try { return await runJsonExchange({ address, protocol, payload, timeoutMs: 15000, diagnostics: true, signal }).completion; }
      finally { activeTests--; }
    },
    keys: async () => describe(await read()).items.filter(item => !item.generationOnly).map(item => item.key),
    getGenerationService: async key => {
      if (localGenerationItems.has(key)) return localGenerationItems.get(key);
      const item = describe(await read()).items.find(value => value.key === key);
      return item ? { key: item.key, label: item.label, adapterKey: item.adapterKey, generation: item.generation } : null;
    },
  };
}

module.exports = { ACTIVE_SERVICE_KEYS, CUSTOM_KEY, SERVICE_LABELS, GENERATION_ONLY_SERVICE_KEYS, GENERATION_ONLY_SERVICE_LABELS, HISTORICAL_SERVICE_LABELS, SERVICE_ADAPTERS, createServiceSettings, lockBatchStart, validateAddress };
