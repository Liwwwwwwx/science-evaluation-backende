const { randomUUID } = require('node:crypto');
const { renderRequest, runJsonExchange } = require('./json-service');
const { taskArtifactName, collectTaskArtifacts } = require('./local-task-artifacts');

const OPENFOAM_KEY = 'openfoam';
const RESULT_TYPE = 'openfoam_result';
const TASK_PREFIX = 'evaluation-openfoam-';
const protocol = {
  requestJson: JSON.stringify({ idea: '{{question}}', taskid: '{{taskId}}', user_name: 'science-evaluation', file_metadata: [] }),
  textPath: '$', textMode: 'append', donePath: '$', doneValueJson: '"[end]"', errorPath: 'error',
};

const openFoamArtifactName = (taskId, href) => taskArtifactName(taskId, href, TASK_PREFIX);

function readResult(frame, taskId) {
  const summary = frame.summary ?? {};
  const result = {
    type: RESULT_TYPE,
    status: frame.status === 'completed' && summary.completed === true ? 'completed' : 'failed',
    summary: {
      solver: typeof summary.solver === 'string' ? summary.solver.slice(0, 100) : null,
      solver_module: typeof summary.solver_module === 'string' ? summary.solver_module.slice(0, 100) : null,
      mesh_cells: Number.isSafeInteger(summary.mesh_cells) ? summary.mesh_cells : null,
      final_time: Number.isFinite(summary.final_time) ? summary.final_time : null,
      reached_end_time: summary.reached_end_time === true,
      delivery_status: typeof summary.delivery_completeness?.status === 'string' ? summary.delivery_completeness.status.slice(0, 100) : null,
    },
  };
  return { result, artifacts: collectTaskArtifacts(frame.file_metadata, taskId, TASK_PREFIX, RESULT_TYPE) };
}

function createOpenFoamEvaluator(address) {
  return {
    serviceAddress: address,
    serviceAdapterKey: OPENFOAM_KEY,
    maxConcurrency: 1,
    scoreMode: 'none',
    async startQuestionRun({ question }, { onText } = {}) {
      const id = TASK_PREFIX + randomUUID();
      const payload = renderRequest(protocol, { question, taskId: id });
      let details = { result: null, artifacts: [] };
      const exchange = runJsonExchange({ address, protocol, payload, onText, onJsonFrame(frame) {
        if (frame.type === RESULT_TYPE && frame.taskid === id) details = readResult(frame, id);
      } });
      const completion = exchange.completion.then(response => {
        const error = response.error || (!details.result ? '未收到本次任务的 OpenFoam 求解结果' :
          details.result.status !== 'completed' ? 'OpenFoam 求解未完成' : null);
        return { ...response, status: error ? 'error' : 'done', taskid: id, error, details };
      });
      return { run: { id }, completion, cancel: exchange.cancel };
    },
    async getRunQuality() { return { status: 'absent', quality: null, error: null }; },
  };
}

module.exports = { OPENFOAM_KEY, createOpenFoamEvaluator, openFoamArtifactName };
