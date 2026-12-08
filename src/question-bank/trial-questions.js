const { generateBatchQuestions } = require('./batch-generation');
const { DEFAULT_SCHEME, sharedCombinedCount, validateScheme } = require('../runs/batch-scheme');

// 两个 RSI 的配比题共用题面；旧服务和对比逻辑仅用于历史方案兼容。
const COMPOSITION_TOPIC = '航空航天材料与高温合金：仅限镍基/钴基高温合金或航空铝合金的成分/配比设计，要求给出 wt.% 具体成分（合计100%）、目标性能数值门槛和2–3组候选配比并排序；不要出工艺优化、热处理、涂层、凝固或机理解释题';
const SPECIAL_GENERATION = new Set(['alloy', 'synthesis', 'alpha-rsi', 'alpha-combined-rsi', 'new-material', 'new-material-rsi']);

// rsiQuestionLayout 未指定时按旧布局出题，已保存的旧计划恢复时保持原题面。
async function generateTrialQuestions({ generator, scheme = DEFAULT_SCHEME, rsiQuestionLayout = 'shared-v1' } = {}) {
  scheme = validateScheme(scheme);
  const out = {};
  const count = key => scheme.services[key] || 0;
  async function generate(input, total) {
    const items = await generateBatchQuestions({ generator, input, count: total });
    return items.map(item => item.question);
  }
  const generateService = (serviceKey, total, options = {}) => generate({ generationMode: 'service', serviceKey, ...options }, total);

  if (count('alloy')) {
    out.alloy = await generate({ serviceKey: 'alloy', focus: 'composition', topic: COMPOSITION_TOPIC }, count('alloy'));
    if (scheme.compareAlloyAlpha) out['alpha-rsi'] = [...out.alloy];
  }
  if (count('synthesis')) {
    out.synthesis = await generateService('synthesis', count('synthesis'));
    if (scheme.compareSynthesisAlpha) out['alpha-rsi'] = [...out.synthesis];
  }
  const commonRsi = count('alpha-rsi'); const commonCombined = count('alpha-combined-rsi');
  const sharedCombined = sharedCombinedCount(scheme, rsiQuestionLayout);
  if (commonRsi || sharedCombined) {
    let shared = out['alpha-rsi'] || [];
    const needed = Math.max(commonRsi, sharedCombined);
    if (shared.length < needed) shared = [...shared, ...await generateService('alpha-rsi', needed - shared.length, { questionKind: 'composition' })];
    if (commonRsi && !out['alpha-rsi']) out['alpha-rsi'] = shared.slice(0, commonRsi);
    if (sharedCombined) out['alpha-combined-rsi'] = shared.slice(0, sharedCombined);
  }
  // 1109 中不与 1110 共用题面的题都带制备要求：方案里的制备专项，加上未选 1110 时的全部 1109 题。
  const manufacturing = scheme.rsiManufacturingCount + commonCombined - sharedCombined;
  if (manufacturing) {
    const special = await generateService('alpha-combined-rsi', manufacturing, { questionKind: 'manufacturing' });
    out['alpha-combined-rsi'] = [...(out['alpha-combined-rsi'] || []), ...special];
  }
  for (const [key, total] of Object.entries(scheme.services)) {
    if (total && !SPECIAL_GENERATION.has(key)) out[key] = await generateService(key, total);
  }
  const legacyMaterial = count('new-material');
  const materialRsi = count('new-material-rsi');
  if (legacyMaterial || materialRsi) {
    const shared = await generateService(materialRsi ? 'new-material-rsi' : 'new-material', Math.max(legacyMaterial, materialRsi));
    if (legacyMaterial) out['new-material'] = shared.slice(0, legacyMaterial);
    if (materialRsi) out['new-material-rsi'] = shared.slice(0, materialRsi);
  }
  return Object.fromEntries(Object.keys(scheme.services).filter(key => out[key]).map(key => [key, out[key]]));
}

module.exports = { generateTrialQuestions };
