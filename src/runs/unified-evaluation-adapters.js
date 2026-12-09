// 将现有服务接口约束在适配边界内；原生运行与评分语义保持不变。
const { withWaitingRetry } = require('./followup-retry');
const { MOE_SERVICE } = require('../moe/policy');
const { OPENFOAM_KEY } = require('./openfoam-evaluator');
const { LEAN_PROOF_KEY } = require('./lean-proof-evaluator');
const { SELF_ITERATION_KEY } = require('./self-iteration-evaluator');
function createUnifiedEvaluationAdapters(evaluators = {}, { adapterKeys = {} } = {}) {
  return Object.fromEntries(Object.entries(evaluators).map(([serviceKey, evaluator]) => {
    // 自定义服务的 key 不代表底层协议；复用 alpha RSI 时不能再包一层等待重试。
    const adapterKey = adapterKeys[serviceKey] || evaluator?.serviceAdapterKey || evaluator?.adapterKey || serviceKey;
    const runtime = ['alpha-web', 'alpha-rsi', 'alpha-combined-rsi', 'custom-json', OPENFOAM_KEY, LEAN_PROOF_KEY, SELF_ITERATION_KEY, MOE_SERVICE].includes(adapterKey) ? evaluator : withWaitingRetry(evaluator);
    return [serviceKey, {
      start(body, onText, onState, onTextReset) {
        return runtime.startQuestionRun(body, { onText, onState, onTextReset });
      },
      async startCase(caseDef, onText) {
        let completion;
        const run = await evaluator.startCaseRun(caseDef, { beginCase(_run, execute) { completion = Promise.resolve().then(() => execute(onText)); } });
        if (!completion) throw new Error('case adapter did not start execution');
        return { run, completion };
      },
      async readScores(nativeRunId) {
        const quality = await evaluator.getRunQuality(nativeRunId);
        if (!quality || typeof quality.status !== 'string') throw new Error('invalid score response');
        return { quality };
      },
    }];
  }));
}
module.exports = { createUnifiedEvaluationAdapters };
