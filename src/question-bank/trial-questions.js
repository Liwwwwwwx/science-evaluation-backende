const { generateBatchQuestions } = require('./batch-generation');
const { DEFAULT_SCHEME, assertExecutableScheme, sharedCombinedCount, validateScheme } = require('../runs/batch-scheme');

const SPECIAL_GENERATION = new Set(['alpha-rsi', 'alpha-combined-rsi', 'new-material', 'new-material-rsi']);

// rsiQuestionLayout 未指定时按旧布局出题，已保存的旧计划恢复时保持原题面。
async function generateTrialQuestions({ generator, scheme = DEFAULT_SCHEME, rsiQuestionLayout = 'shared-v1' } = {}) {
  scheme = validateScheme(scheme);
  assertExecutableScheme(scheme);
  const out = {};
  const count = key => scheme.services[key] || 0;
  async function generateService(serviceKey, count, options = {}) {
    const input = { generationMode: 'service', serviceKey, ...options };
    const items = await generateBatchQuestions({ generator, input, count });
    return items.map(item => item.question);
  }

  const commonRsi = count('alpha-rsi'); const commonCombined = count('alpha-combined-rsi');
  const sharedCombined = sharedCombinedCount(scheme, rsiQuestionLayout);
  if (commonRsi || sharedCombined) {
    const shared = await generateService('alpha-rsi', Math.max(commonRsi, sharedCombined), { questionKind: 'composition' });
    if (commonRsi) out['alpha-rsi'] = shared.slice(0, commonRsi);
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
