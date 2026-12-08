const { randomUUID } = require('node:crypto');
const { renderRequest, runJsonExchange } = require('./json-service');

const SELF_ITERATION_KEY = 'self-iteration';
const SELF_ITERATION_USER = 'science-evaluation';
const TERMINAL_TYPE = 'turn_complete';
// 一次迭代会推送多批数据与进度事件；通用传输仍限制单帧和最终正文大小。
const MAX_RECEIVED_BYTES = 64 * 1024 * 1024;
const protocol = {
  requestJson: JSON.stringify({ idea: '{{question}}', taskid: '{{taskId}}', user_name: SELF_ITERATION_USER, file_metadata: [] }),
  textPath: 'content', textMode: 'replace', donePath: 'type', doneValueJson: JSON.stringify(TERMINAL_TYPE), errorPath: '',
};
const stateCode = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : null;

function scoringAllowedForSelfIteration(job) {
  if (job.serviceKey !== SELF_ITERATION_KEY && job.run?.adapterKey !== SELF_ITERATION_KEY) return true;
  const terminal = job.run?.details?.result;
  return job.status !== 'cancelled' && job.run?.status === 'done' && terminal?.type === TERMINAL_TYPE &&
    terminal.status === 'SUCCEEDED' && terminal.finalContentAvailable === true;
}

function createSelfIterationEvaluator(address) {
  return {
    serviceAddress: address, serviceAdapterKey: SELF_ITERATION_KEY, maxConcurrency: 1, scoreMode: 'none',
    async startQuestionRun({ question }, { onText, onState, onTextReset } = {}) {
      const id = `evaluation-self-iteration-${randomUUID()}`;
      const payload = renderRequest(protocol, { question, taskId: id });
      let progress = {};
      let result = null;
      const exchange = runJsonExchange({ address, protocol, payload, maxReceivedBytes: MAX_RECEIVED_BYTES, onText, onTextReset, onJsonFrame(frame) {
        if (frame.taskid != null && frame.taskid !== id) return false;
        if (frame.type === TERMINAL_TYPE) {
          if (frame.taskid !== id) return false;
          const status = stateCode(frame.status);
          result = { type: TERMINAL_TYPE, status, finalContentAvailable: typeof frame.content === 'string' && !!frame.content.trim() };
          return;
        }
        // 进度错误以及排队、计算中回包都不改变最终判定。
        if (frame.taskid === id) {
          const next = {
            stage: stateCode(frame.stage) || progress.stage || null,
            status: stateCode(frame.status) || progress.status || null,
            timeoutSeconds: Number.isSafeInteger(frame.timeout_seconds) && frame.timeout_seconds > 0 ? frame.timeout_seconds : progress.timeoutSeconds || null,
          };
          if (Object.keys(next).some(key => next[key] !== progress[key])) {
            progress = next;
            onState?.({ selfIterationProgress: progress });
          }
        }
        if (frame.ignore === true || (frame.content != null && typeof frame.content !== 'string')) return false;
      } });
      const completion = exchange.completion.then(response => {
        let error = response.error;
        if (!result) error = `未收到本次任务的结束回包。${error || ''}`;
        else if (result.status !== 'SUCCEEDED') error = `自我迭代结束，服务状态为 ${result.status || '未知'}。`;
        else if (!result.finalContentAvailable) error = '服务返回 SUCCEEDED，结束回包缺少答案。';
        return { ...response, status: error ? 'error' : 'done', taskid: id, error, details: { result, selfIterationProgress: progress } };
      });
      return { run: { id }, completion, cancel: exchange.cancel };
    },
    async getRunQuality() { return { status: 'absent', quality: null, error: null }; },
  };
}

module.exports = { SELF_ITERATION_KEY, SELF_ITERATION_USER, createSelfIterationEvaluator, scoringAllowedForSelfIteration };
