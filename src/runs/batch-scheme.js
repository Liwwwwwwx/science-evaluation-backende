const { TeamServiceError } = require('../errors');
const { ACTIVE_SERVICE_KEYS, CUSTOM_KEY } = require('./service-settings');
const { MOE_SERVICE } = require('../moe/policy');

// 旧服务键仍用于读取历史快照；新批次只执行当前服务。
const INACTIVE_SERVICE_KEYS = ['alloy', 'synthesis'];
const SERVICE_KEYS = [...new Set(['mission-material', 'advanced_research', 'literature', 'literature-aircraft', ...INACTIVE_SERVICE_KEYS, 'new-material', 'alpha-rsi', 'alpha-combined-rsi', 'new-material-rsi', ...ACTIVE_SERVICE_KEYS, MOE_SERVICE])];
const MAX_CONCURRENCY = 5;
// 新批次的 RSI 题面布局；shared-v1 的历史快照继续按原规则解释。
const RSI_QUESTION_LAYOUT = 'shared-v2';
const RSI_QUESTION_LAYOUTS = ['shared-v1', RSI_QUESTION_LAYOUT];
// 新方案只按服务分配题数；旧方案的航空/合成两池在读取时合并为服务题数。
const DEFAULT_SCHEME = Object.freeze({
  services: {
    'mission-material': 20, advanced_research: 0, literature: 50, 'literature-aircraft': 50, alloy: 0,
    synthesis: 0, 'new-material': 0, 'alpha-rsi': 50, 'alpha-combined-rsi': 50, 'new-material-rsi': 0,
  },
  rsiManufacturingCount: 0,
  compareAlloyAlpha: false,
  compareSynthesisAlpha: false,
});

function invalid(message) { throw new TeamServiceError(400, 'BATCH_SCHEME_INVALID', message); }
function count(value) { return Number.isInteger(value) && value >= 0 && value <= 100; }
function isBatchServiceKey(key) { return SERVICE_KEYS.includes(key) || CUSTOM_KEY.test(key); }
function serviceKeys(input) { return [...SERVICE_KEYS, ...Object.keys(input).filter(key => CUSTOM_KEY.test(key)).sort()]; }
function validateConcurrency(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !isBatchServiceKey(key))) invalid('服务并发配置无效');
  const normalized = {};
  for (const key of serviceKeys(input)) {
    const value = input[key] ?? MAX_CONCURRENCY;
    if (!Number.isInteger(value) || value < 1 || value > MAX_CONCURRENCY) invalid(`服务并发须为1至${MAX_CONCURRENCY}的整数`);
    normalized[key] = value;
  }
  return normalized;
}

function legacyCounts(input) {
  if (!input || typeof input !== 'object' || !input.services || typeof input.services !== 'object') return null;
  const values = Object.values(input.services);
  return input.pools != null || values.some(value => value && typeof value === 'object');
}

function normalizeLegacy(input) {
  if (!legacyCounts(input)) return input;
  const { pools, ...rest } = input;
  const services = {};
  for (const key of Object.keys(input.services)) {
    const value = input.services[key];
    services[key] = value && typeof value === 'object'
      ? (Number(value.aviation) || 0) + (Number(value.synthesis) || 0)
      : value;
  }
  return { ...rest, services };
}

function validateScheme(input) {
  const source = normalizeLegacy(input);
  if (!source || typeof source !== 'object' || Array.isArray(source) || Object.keys(source).some(key => !['services', 'concurrency', 'compareSynthesisAlpha', 'compareAlloyAlpha', 'rsiManufacturingCount', 'includeNewMaterial'].includes(key))) invalid('方案格式无效');
  const { services } = source;
  const concurrency = source.concurrency === undefined ? undefined : validateConcurrency(source.concurrency);
  if (source.compareSynthesisAlpha !== undefined && typeof source.compareSynthesisAlpha !== 'boolean') invalid('同题对比配置无效');
  if (source.compareAlloyAlpha !== undefined && typeof source.compareAlloyAlpha !== 'boolean') invalid('同题对比配置无效');
  if (source.includeNewMaterial !== undefined && typeof source.includeNewMaterial !== 'boolean') invalid('新材料题量配置无效');
  const compareAlloyAlpha = source.compareAlloyAlpha === true;
  const compareSynthesisAlpha = source.compareSynthesisAlpha === true;
  if (compareAlloyAlpha && compareSynthesisAlpha) invalid('不能同时开启两种同题对比');
  if (!services || typeof services !== 'object' || Array.isArray(services) || Object.keys(services).some(key => !isBatchServiceKey(key))) invalid('服务或对比组合无效');
  const normalized = {}; let total = 0;
  for (const key of serviceKeys(services)) {
    const value = services[key] ?? 0;
    if (!count(value)) invalid('服务题量须为0至100的整数');
    normalized[key] = value; total += value;
  }
  const rsiManufacturingCount = source.rsiManufacturingCount ?? 0;
  if (!count(rsiManufacturingCount) || normalized['alpha-combined-rsi'] + rsiManufacturingCount > 100) invalid('1109 配比题与制备专项合计须为0至100题');
  total += rsiManufacturingCount;
  if (!total || total > 400) invalid('每批运行次数须为1至400次');
  if (compareAlloyAlpha) {
    if (!normalized.alloy) invalid('同题对比要求合金材料至少分配一道题');
    if (normalized['alpha-rsi'] !== normalized.alloy) invalid('同题对比要求1110与合金材料使用相同数量的题目');
  }
  if (compareSynthesisAlpha && (!normalized.synthesis || normalized['alpha-rsi'] !== normalized.synthesis)) invalid('同题对比要求合成制备与1110使用相同数量的题目');
  return { services: normalized, rsiManufacturingCount, compareAlloyAlpha, compareSynthesisAlpha, ...(source.includeNewMaterial === true ? { includeNewMaterial: true } : {}), ...(concurrency === undefined ? {} : { concurrency }) };
}

// 已保存的计划只能按原快照执行。没有配置快照的早期计划固定包含已停用的服务。
function assertExecutableScheme(config) {
  if (!config || config.compareAlloyAlpha || config.compareSynthesisAlpha ||
      INACTIVE_SERVICE_KEYS.some(key => config.services[key]) ||
      (config.services['new-material'] && !config.includeNewMaterial)) {
    throw new Error('旧批次包含已停用的服务或对比，已暂停派发；历史记录保留');
  }
}

// 只投影新批次使用的配置，不修改数据库中的旧配置或已生成的批次快照。
function upgradeComparisonScheme(input, { allowEmpty = false } = {}) {
  const config = validateScheme(input);
  const services = { ...config.services };
  const inactive = config.includeNewMaterial ? INACTIVE_SERVICE_KEYS : [...INACTIVE_SERVICE_KEYS, 'new-material'];
  for (const key of inactive) services[key] = 0;
  const concurrency = config.concurrency && { ...config.concurrency };
  if (concurrency) for (const key of inactive) concurrency[key] = MAX_CONCURRENCY;
  const current = {
    ...config,
    services,
    compareSynthesisAlpha: false,
    compareAlloyAlpha: false,
    ...(concurrency ? { concurrency } : {}),
  };
  if (allowEmpty && !Object.values(services).some(Boolean) && !current.rsiManufacturingCount) return current;
  return validateScheme(current);
}

// 1109 中与 1110 共用题面、不带制备要求的题数，其余为制备专项。
// v2 起未选 1110 时不存在共同配比题，1109 的题全部带制备要求。
function sharedCombinedCount(config, layout) {
  const selected = key => Number(config.services[key]) || 0;
  return layout === RSI_QUESTION_LAYOUT && !selected('alpha-rsi') ? 0 : selected('alpha-combined-rsi');
}

module.exports = { DEFAULT_SCHEME, SERVICE_KEYS, INACTIVE_SERVICE_KEYS, MAX_CONCURRENCY, RSI_QUESTION_LAYOUT, RSI_QUESTION_LAYOUTS, isBatchServiceKey, sharedCombinedCount, validateConcurrency, validateScheme, assertExecutableScheme, upgradeComparisonScheme };
