const { randomUUID } = require('node:crypto');
const { generateTrialQuestions } = require('../question-bank/trial-questions');
const { DEFAULT_SCHEME, assertExecutableScheme, RSI_QUESTION_LAYOUT, RSI_QUESTION_LAYOUTS, sharedCombinedCount, validateScheme, upgradeComparisonScheme } = require('./batch-scheme');

function createTrialBatchService({ repository, evaluations, generator, scoring, serviceAddresses, getServiceState, schemes = null } = {}) {
  if (!repository || !evaluations || !generator || (!serviceAddresses && !getServiceState)) throw new Error('试运行依赖不完整');
  const serviceState = getServiceState || (() => ({ addresses: serviceAddresses, paused: [] }));
  async function prepare(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) throw new Error('试运行日期无效');
    const id = randomUUID();
    const ruleSnapshot = scoring?.snapshotRule ? await scoring.snapshotRule() : null;
    const selected = schemes ? await schemes.nightly() : null;
    const config = selected ? upgradeComparisonScheme(selected.config, { allowEmpty: true }) : validateScheme(DEFAULT_SCHEME);
    const { addresses, paused, labels, version: serviceSettingsVersion } = await serviceState();
    for (const key of paused) config.services[key] = 0;
    if (paused.includes('alpha-combined-rsi')) config.rsiManufacturingCount = 0;
    const configSnapshot = { config, scheme: selected ? { id: selected.id, name: selected.name, version: selected.version } : null, rsiQuestionLayout: RSI_QUESTION_LAYOUT };
    if (labels) configSnapshot.serviceLabels = labels;
    if (!await repository.create({ date, id, serviceAddresses: addresses, ruleSnapshot, configSnapshot, serviceSettingsVersion })) return repository.get(date);
    try {
      const selectedKeys = Object.keys(config.services).filter(key => config.services[key] > 0);
      if (config.rsiManufacturingCount && !selectedKeys.includes('alpha-combined-rsi')) selectedKeys.push('alpha-combined-rsi');
      if (!selectedKeys.length) throw Object.assign(new Error('夜间方案没有可测服务，请调整配置'), { code: 'TRIAL_SERVICES_MISSING' });
      if (selectedKeys.some(key => !addresses[key])) throw Object.assign(new Error('自动测评服务配置不完整'), { code: 'TRIAL_SERVICES_MISSING' });
      const items = await generateTrialQuestions({ generator, scheme: config, rsiQuestionLayout: RSI_QUESTION_LAYOUT });
      if (!await repository.ready(id, items)) throw new Error('试运行计划状态已变化');
    } catch (error) {
      // 只持久化受控错误，避免把模型或配置中的敏感信息写入数据库。
      await repository.fail(id, ['BATCH_QUESTIONS_INSUFFICIENT', 'TRIAL_SERVICES_MISSING'].includes(error.code) ? error.message : '随机题生成或计划保存失败');
      throw error;
    }
    return repository.get(date);
  }
  async function dispatch(date) {
    const plan = await repository.get(date);
    if (!plan || plan.state !== 'dispatching') return plan;
    await dispatchPlan(plan, repository);
    return repository.get(date);
  }
  async function dispatchPlan(plan, targetRepository) {
    const config = plan.configSnapshot ? validateScheme(plan.configSnapshot.config || plan.configSnapshot) : null;
    assertExecutableScheme(config);
    // 题型标记随计划保存的布局解释：旧计划不因出题规则调整而改标。
    const rsiLayout = plan.configSnapshot?.rsiQuestionLayout;
    const rsiKinds = RSI_QUESTION_LAYOUTS.includes(rsiLayout);
    const targets = Object.fromEntries(Object.entries(config.services).filter(([, count]) => count > 0));
    if (config.rsiManufacturingCount) targets['alpha-combined-rsi'] = (targets['alpha-combined-rsi'] || 0) + config.rsiManufacturingCount;
    if (!plan.items || Object.keys(plan.items).length !== Object.keys(targets).length || Object.entries(targets).some(([key, count]) => !Array.isArray(plan.items[key]) || plan.items[key].length !== count || plan.items[key].some(question => typeof question !== 'string' || question.trim().length < 8 || question.length > 500))) throw new Error('试运行题目快照无效');
    const { addresses } = await serviceState();
    if (Object.keys(targets).some(key => !addresses[key] || plan.serviceAddresses?.[key] !== addresses[key])) throw new Error('服务已停用或地址已变化，试运行暂停');
    let failed = false;
    for (const [serviceKey, questions] of Object.entries(plan.items)) {
      for (const [index, question] of questions.entries()) {
        try {
          const questionKind = rsiKinds && ['alpha-rsi', 'alpha-combined-rsi'].includes(serviceKey)
            ? serviceKey === 'alpha-combined-rsi' && index >= sharedCombinedCount(config, rsiLayout) ? 'manufacturing' : 'composition'
            : null;
          await evaluations.createBatchRun({ serviceKey, question, batchId: plan.id, sourceType: 'random', ...(questionKind ? { questionKind } : {}), ...(config.concurrency ? { concurrencyLimits: config.concurrency } : {}), ...(plan.ownerUserId ? { ownerUserId: plan.ownerUserId } : {}) }, { key: `${plan.id}:${serviceKey}:${index}`, ruleSnapshot: plan.ruleSnapshot, expectedAddress: addresses[serviceKey] });
        } catch { failed = true; }
      }
    }
    // 错误可能是存储响应未知，保留原计划和幂等键；下一次只恢复原批次。
    if (failed) throw new Error('部分试运行派发状态未知，将按原幂等键恢复');
    await targetRepository.submitted(plan.id);
  }
  return { prepare, dispatch, dispatchPlan };
}
module.exports = { createTrialBatchService };
