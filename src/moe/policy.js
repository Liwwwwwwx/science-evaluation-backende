'use strict';

const { createHash } = require('node:crypto');
const { TeamServiceError } = require('../errors');
const { isReviewDecision } = require('../runs/review-policy');
const { builtinRule, snapshotRule } = require('../scoring/rules');

const MOE_TEST_SET = 'MOE 专项';
const MOE_SERVICE = 'physics-moe';
const MOE_MODEL = 'qwen3.8-flash';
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
      contentInstructions: '按本题已确认的评分准则逐项打分，总分由各准则得分相加；题目列为 required 的准则缺失时直接不合格。',
    },
  });
}

function decideMoe(quality, settings) {
  const score = quality?.total;
  if (!Number.isFinite(score) || quality.source?.truncated || settings.passScore === null) return 'unclear';
  if ((quality.criteria || []).some(item => item.category === 'required' && item.status === 'missing')) return 'not_qualified';
  if (score < settings.passScore) return 'not_qualified';
  if (!settings.requireCritical) return 'qualified';
  const critical = (quality.taskCompletion?.requirements || []).filter(item => item.critical);
  if (critical.some(item => ['partial', 'missing'].includes(item.status))) return 'not_qualified';
  return critical.every(item => item.status === 'met') ? 'qualified' : 'unclear';
}

function judgeState(run, key, label, requireModel) {
  const judge = run.scores?.[key];
  const quality = judge?.quality;
  const score = Number.isFinite(quality?.total) ? quality.total : null;
  const reviewCount = Array.isArray(judge?.reviewReasons) ? judge.reviewReasons.length : 0;
  const reviewed = judge?.status === 'ready' && (!requireModel || judge.model === requireModel);
  return { key, label, judge, quality, score, reviewed, reviewCount };
}

function resultOf(run, settings) {
  if (!run?.runId) return { status: 'not_run', score: null, reason: '' };
  if (['queued', 'running', 'scoring'].includes(run.status)) return { status: run.status, score: null, reason: '' };
  if (run.status === 'cancelled') return { status: 'cancelled', score: null, reason: run.error || '运行已取消' };
  if (run.status !== 'done' || run.executionStatus !== 'done') {
    return { status: 'failed', score: null, reason: run.error || '执行失败或未完成' };
  }
  const states = [
    judgeState(run, 'qwenScore', '千问', MOE_MODEL),
    judgeState(run, 'deepSeekScore', 'DeepSeek', null),
  ];
  // 切换双评委前的专项没有 DeepSeek 轮次（status=skipped 且无模型），按原千问口径读取历史结果。
  const legacySingleJudge = states[1].judge?.status === 'skipped' && !states[1].judge.model;
  const active = legacySingleJudge ? states.slice(0, 1) : states;
  const review = run.review && typeof run.review === 'object' && !Array.isArray(run.review) ? run.review : null;
  const reviewDecision = isReviewDecision(review?.decision) ? review.decision : null;
  const needsReview = !reviewDecision && active.some(state => state.reviewCount > 0);
  const applyReview = outcome => {
    if (!reviewDecision) return outcome;
    const base = { ...outcome, needsReview: false, reviewDecision, review };
    if (reviewDecision === 'passed') return { ...base, status: 'passed', reason: review?.note || '人工复核判定达标' };
    if (reviewDecision === 'below') return { ...base, status: 'below', cause: 'review', reason: review?.note || '人工复核判定未达标' };
    return base;
  };
  const numeric = active.map(state => state.score).filter(value => Number.isFinite(value));
  const score = numeric.length ? Math.min(...numeric) : null;
  const invalid = active.find(state => !state.reviewed);
  if (invalid) {
    const reason = invalid.judge?.error || run.scoreError || (active.length === 1 ? '评分证据不足，待核验' : `${invalid.label}评分未完成`);
    return applyReview({ status: 'unscored', score, needsReview, reason });
  }
  const missingJudge = active.find(state => (state.quality.criteria || []).some(item => item.category === 'required' && item.status === 'missing'));
  if (missingJudge) {
    const names = (missingJudge.quality.criteria || []).filter(item => item.category === 'required' && item.status === 'missing').map(item => item.name);
    return applyReview({ status: 'below', score, needsReview, cause: 'criteria', reason: active.length > 1 ? `${missingJudge.label}：关键准则缺失：${names.join('、')}` : `关键准则缺失：${names.join('、')}` });
  }
  if (settings.passScore === null) {
    const clean = active.every(state => state.score !== null && !state.quality.source?.truncated);
    return applyReview(clean ? { status: 'scored', score, needsReview, reason: '已评分，发起时未设合格线' } : { status: 'unscored', score, needsReview, reason: '评分证据不足，待核验' });
  }
  const verdicts = active.map(state => ({ ...state, verdict: decideMoe(state.quality, settings) }));
  const unclear = verdicts.find(state => state.verdict === 'unclear');
  if (unclear) return applyReview({ status: 'unscored', score, needsReview, reason: unclear.judge?.error || '评分证据不足，待核验' });
  const failed = verdicts.filter(state => state.verdict === 'not_qualified');
  if (failed.length) {
    const pick = failed.find(state => (state.quality.taskCompletion?.requirements || []).some(item => ['partial', 'missing'].includes(item.status))) || failed[0];
    const unmet = (pick.quality.taskCompletion?.requirements || []).filter(item => ['partial', 'missing'].includes(item.status));
    const issue = unmet.find(item => item.critical) || unmet[0];
    const missingCriteria = (pick.quality.criteria || []).filter(item => item.category === 'required' && item.status === 'missing');
    const detail = missingCriteria.length ? `关键准则缺失：${missingCriteria.map(item => item.name).join('、')}`
      : issue?.note || pick.quality.gaps?.[0] || pick.quality.comment || '';
    const reason = active.length > 1 ? `${pick.label}：${detail || '未达标'}` : detail || `${pick.label}未达标`;
    const cause = missingCriteria.length ? 'criteria'
      : Number.isFinite(pick.score) && Number.isFinite(settings.passScore) && pick.score < settings.passScore ? 'score'
      : 'critical';
    return applyReview({ status: 'below', score, needsReview, cause, passScore: settings.passScore, reason, issueId: issue?.id || null,
      issue: issue?.requirement || null, suggestion: pick.quality.suggestions?.[0] || '' });
  }
  return applyReview({ status: 'passed', score, needsReview, reason: active.length > 1 ? '两家评委均达标' : '' });
}

// 复核或重评后以当前结论为准。连续次数只属于同一次运行中仍未解决的同一验收项。
function currentOutcome(run, settings, saved) {
  if (!run) return saved || { ...resultOf(null, settings), runId: null };
  const current = { ...resultOf(run, settings), runId: run.runId };
  if (current.status === 'below' && current.issueId && saved?.runId === current.runId &&
      saved.status === 'below' && saved.issueId === current.issueId && saved.repeatCount > 0) {
    current.repeatCount = saved.repeatCount;
  }
  return current;
}

module.exports = { MOE_TEST_SET, MOE_SERVICE, MOE_MODEL, DEFAULT_SETTINGS, validateSettings, policyKey, buildRule, decideMoe, resultOf, currentOutcome };
