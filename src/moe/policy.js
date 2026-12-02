'use strict';

const { createHash } = require('node:crypto');
const { TeamServiceError } = require('../errors');
const { builtinRule, snapshotRule } = require('../scoring/rules');

const MOE_TEST_SET = 'MOE 专项';
const MOE_SERVICE = 'physics-moe';
const MOE_MODEL = 'qwen3.8-flash';
const MOE_QUESTION_MAX = 4000;
const DEFAULT_SETTINGS = Object.freeze({ nightly: false, time: '22:00', passScore: null, requireCritical: false });

function validateSettings(value) {
  if (!value || typeof value.nightly !== 'boolean' || typeof value.requireCritical !== 'boolean'
    || typeof value.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)
    || !(value.passScore === null || Number.isFinite(value.passScore) && value.passScore >= 0 && value.passScore <= 100)) {
    throw new TeamServiceError(400, 'MOE_SETTINGS_INVALID', '请输入有效的测评时间和 0 至 100 分的合格线');
  }
  if (value.nightly && value.passScore === null) throw new TeamServiceError(400, 'MOE_STANDARD_REQUIRED', '请先设置专项合格线');
  return { nightly: value.nightly, time: value.time, passScore: value.passScore, requireCritical: value.requireCritical };
}

function policyKey(settings) {
  return createHash('sha256').update(JSON.stringify([1, MOE_SERVICE, MOE_MODEL, settings.passScore, settings.requireCritical])).digest('hex');
}

function buildRule(settings, version) {
  const config = builtinRule().config;
  return snapshotRule({
    id: 'moe-v1',
    name: MOE_TEST_SET,
    version,
    config: {
      ...config,
      weights: { readability: 0, professionalism: 100, visualAids: 0 },
      passScore: settings.passScore,
      contentInstructions: '使用本题已确认的评价标准进行百分制评分。专业性分数表示对全部适用评价项的综合完成度。按每项核对方法检查实物和证据，关注缺失和科学错误。格式、篇幅仅在本题标准要求时计分。',
    },
  });
}

function decideMoe(quality, settings) {
  const score = quality?.total;
  if (!Number.isFinite(score) || quality.source?.truncated || quality.evaluationIssues?.length || settings.passScore === null) return 'unclear';
  if (score < settings.passScore) return 'not_qualified';
  if (!settings.requireCritical) return 'qualified';
  const critical = (quality.taskCompletion?.requirements || []).filter(item => item.critical);
  if (critical.some(item => ['partial', 'missing'].includes(item.status))) return 'not_qualified';
  return critical.every(item => item.status === 'met') ? 'qualified' : 'unclear';
}

function resultOf(run, settings) {
  if (!run?.runId) return { status: 'not_run', score: null, reason: '' };
  if (['queued', 'running', 'scoring'].includes(run.status)) return { status: run.status, score: null, reason: '' };
  if (run.status !== 'done' || run.executionStatus !== 'done') {
    return { status: 'failed', score: null, reason: run.error || '执行失败或未完成' };
  }
  const judge = run.scores?.qwenScore;
  const quality = judge?.quality;
  const score = Number.isFinite(quality?.total) ? quality.total : null;
  const reviewed = judge?.status === 'ready' && judge.model === MOE_MODEL && !judge.reviewReasons?.length;
  if (reviewed && settings.passScore === null && score !== null && !quality.source?.truncated && !quality.evaluationIssues?.length) {
    return { status: 'scored', score, reason: '已评分，发起时未设合格线' };
  }
  const verdict = reviewed ? decideMoe(quality, settings) : 'unclear';
  if (verdict === 'unclear') return { status: 'unscored', score, reason: judge?.error || run.scoreError || '评分证据不足，待核验' };
  const unmet = (quality.taskCompletion?.requirements || []).filter(item => ['partial', 'missing'].includes(item.status));
  const issue = unmet.find(item => item.critical) || unmet[0];
  const reason = issue?.note || quality.gaps?.[0] || quality.comment || '';
  return { status: verdict === 'qualified' ? 'passed' : 'below', score, reason, issueId: issue?.id || null,
    issue: issue?.requirement || null, suggestion: quality.suggestions?.[0] || '' };
}

module.exports = { MOE_TEST_SET, MOE_SERVICE, MOE_MODEL, MOE_QUESTION_MAX, DEFAULT_SETTINGS, validateSettings, policyKey, buildRule, decideMoe, resultOf };
