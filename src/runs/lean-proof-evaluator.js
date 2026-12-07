const { randomUUID } = require('node:crypto');
const { renderRequest, runJsonExchange } = require('./json-service');
const { taskArtifactName, collectTaskArtifacts } = require('./local-task-artifacts');

const LEAN_PROOF_KEY = 'lean-proof';
const TASK_PREFIX = 'evaluation-lean-proof-';
const RESULT_TYPE = 'nexus_result';
const VERIFIED_SOURCE = 'nexus_verified_source';
const MAX_SOURCE_BYTES = 128 * 1024;
const ALLOWED_AXIOMS = new Set(['propext', 'Quot.sound', 'Classical.choice']);
const RESULT_STATES = new Set(['SOLVED', 'UNSOLVED', 'PARTIAL', 'BLOCKED', 'FAILED']);
const protocol = {
  requestJson: JSON.stringify({ idea: '{{question}}', taskid: '{{taskId}}', user_name: 'science-evaluation', file_metadata: [], rp_first: false }),
  // 形式化和证明搜索的进度帧也可能携带 error，最终以 nexus_result 的验证结果为准。
  textPath: '$', textMode: 'append', donePath: '$', doneValueJson: '"[end]"', errorPath: '',
};
const leanProofArtifactName = (taskId, href) => taskArtifactName(taskId, href, TASK_PREFIX);
const booleanOrNull = value => typeof value === 'boolean' ? value : null;
const shortText = (value, max) => typeof value === 'string' ? value.slice(0, max) : null;

function readResult(frame) {
  const checks = frame.verification;
  const axioms = Array.isArray(checks?.axioms) && checks.axioms.length <= 50 &&
    checks.axioms.every(a => typeof a === 'string' && a.length <= 128) ? checks.axioms : null;
  return {
    type: RESULT_TYPE,
    status: RESULT_STATES.has(frame.status) ? frame.status : 'UNKNOWN',
    target: { name: shortText(frame.target?.name, 200), statement: shortText(frame.target?.statement, 2000) },
    verification: {
      leanVersion: shortText(checks?.lean_version, 80),
      compilePassed: booleanOrNull(checks?.compile_ok),
      hasSorry: booleanOrNull(checks?.sorry),
      axioms,
      axiomsAllowed: axioms ? axioms.every(axiom => ALLOWED_AXIOMS.has(axiom)) : null,
      safeVerifyPassed: checks?.safeverify?.infrastructure_error ? null : booleanOrNull(checks?.safeverify?.accepted),
    },
  };
}

function isVerified(result) {
  const check = result?.verification;
  return result?.type === RESULT_TYPE && result.status === 'SOLVED' && check?.compilePassed === true &&
    check.hasSorry === false && check.axiomsAllowed === true && check.safeVerifyPassed === true;
}

function verifiedSourceFiles(frame, result, taskId) {
  const name = result.target.name;
  if (!isVerified(result) || !/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(name || '') ||
      typeof frame.proof !== 'string' || !frame.proof.trim() || Buffer.byteLength(frame.proof) > MAX_SOURCE_BYTES) return [];
  return [[`${name}_proof.lean`, frame.proof], [`${name}_verification.json`, JSON.stringify(result, null, 2)]]
    .map(([filename, content]) => ({ name: filename, content, size: Buffer.byteLength(content), taskId, source: VERIFIED_SOURCE }));
}

function allowsVerifiedSource(run, file) {
  const taskId = run?.nativeRunId || run?.run?.taskId;
  const result = run?.run?.details?.result;
  const name = result?.target?.name;
  return run?.serviceKey === LEAN_PROOF_KEY && isVerified(result) && typeof taskId === 'string' &&
    taskId.startsWith(TASK_PREFIX) && file.taskId === taskId && /^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(name || '') &&
    [`${name}_proof.lean`, `${name}_verification.json`].includes(file.name) &&
    typeof file.content === 'string' && !!file.content.trim() && Buffer.byteLength(file.content) <= MAX_SOURCE_BYTES;
}

function createLeanProofEvaluator(address) {
  return {
    serviceAddress: address, serviceAdapterKey: LEAN_PROOF_KEY, maxConcurrency: 1, scoreMode: 'none',
    async startQuestionRun({ question }, { onText } = {}) {
      const id = TASK_PREFIX + randomUUID();
      const payload = renderRequest(protocol, { question, taskId: id });
      let result = null;
      const artifacts = new Map();
      const exchange = runJsonExchange({ address, protocol, payload, onText, onJsonFrame(frame) {
        if (frame.type === RESULT_TYPE && frame.taskid === id) {
          result = readResult(frame);
          // 服务已返回通过验证的完整源码时，在本地保存原文，不等待对象存储上传。
          const verifiedFiles = verifiedSourceFiles(frame, result, id);
          if (verifiedFiles.length) {
            for (const file of verifiedFiles) artifacts.set(file.name, file);
            return true;
          }
        }
        if (frame.type !== 'generated_files' && !(frame.type === RESULT_TYPE && frame.taskid === id)) return;
        for (const file of collectTaskArtifacts(frame.file_metadata || frame.files, id, TASK_PREFIX, RESULT_TYPE)) {
          if (artifacts.size < 100 || artifacts.has(file.name)) artifacts.set(file.name, file);
        }
      } });
      const completion = exchange.completion.then(response => {
        const hasProof = [...artifacts.keys()].some(name => /\.lean$/i.test(name));
        const error = response.error || (!result ? '未收到本次任务的 Lean 验证结果' :
          !isVerified(result) ? '本次证明未获服务完整验证' : !hasProof ? '未收到本次任务的 Lean 证明文件' : null);
        return { ...response, status: error ? 'error' : 'done', taskid: id, error, details: { result, artifacts: [...artifacts.values()] } };
      });
      return { run: { id }, completion, cancel: exchange.cancel };
    },
    async getRunQuality() { return { status: 'absent', quality: null, error: null }; },
  };
}

module.exports = { LEAN_PROOF_KEY, VERIFIED_SOURCE, createLeanProofEvaluator, leanProofArtifactName, allowsVerifiedSource };
