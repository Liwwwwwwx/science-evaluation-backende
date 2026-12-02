'use strict';

const { createHash } = require('node:crypto');

const MAX_RATIONALE = 2000;
const PLACEHOLDER_CASE = '<平台算例ID>';
const PLACEHOLDER_EXPERT = '<平台专家注册名>';

function cleanStringList(value, max = 20) {
  if (!Array.isArray(value)) return [];
  return value.map(item => typeof item === 'string' ? item.trim() : '').filter(Boolean).slice(0, max);
}

function cleanProbes(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const input = item.input && typeof item.input === 'object' && !Array.isArray(item.input) ? item.input : null;
    if (!input || typeof input.case !== 'string' || !input.case.trim()) return null;
    const maxMetrics = {};
    const maxSource = item.maxMetrics ?? item.max_metrics;
    if (maxSource && typeof maxSource === 'object' && !Array.isArray(maxSource)) {
      for (const [key, metric] of Object.entries(maxSource)) {
        const value = Number(metric);
        if (typeof key === 'string' && key.trim() && Number.isFinite(value)) maxMetrics[key.trim()] = value;
      }
    }
    if (!Object.keys(maxMetrics).length) return null;
    const expectedExpert = item.expectedExpert ?? item.expected_expert;
    return { input, max_metrics: maxMetrics,
      ...(item.requireFigures === true || item.require_figures === true ? { require_figures: true } : {}),
      ...(typeof expectedExpert === 'string' && expectedExpert.trim() ? { expected_expert: expectedExpert.trim() } : {}) };
  }).filter(Boolean);
}

function parseAcceptance(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const expectedCases = cleanStringList(value.expectedCases ?? value.expected_cases);
  const probes = cleanProbes(value.probes);
  const dataRef = value.dataRef ?? value.data_ref;
  const safeDataRef = dataRef && typeof dataRef === 'object' && !Array.isArray(dataRef) ? dataRef : null;
  if (!expectedCases.length && !probes.length && !safeDataRef) return null;
  return { expectedCases, probes, dataRef: safeDataRef };
}

function parseMapping(value) {
  if (!value) return {};
  let parsed;
  try { parsed = JSON.parse(value); } catch { return {}; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const mapping = {};
  for (const [key, item] of Object.entries(parsed)) {
    if (!item || typeof item !== 'object') continue;
    const caseId = typeof item.caseId === 'string' ? item.caseId.trim() : '';
    const expertRef = typeof item.expertRef === 'string' ? item.expertRef.trim() : '';
    const kind = ['new_physics', 'model_quality'].includes(item.kind) ? item.kind : '';
    const submitted = item.submitted === true;
    const acceptance = parseAcceptance(item.acceptance);
    if (caseId || expertRef || kind || submitted || acceptance) mapping[key] = { caseId, expertRef, kind, submitted, acceptance };
  }
  return mapping;
}

function titleOf(item) {
  const question = String(item.question || '').replace(/\s+/g, ' ').trim();
  return question.length > 80 ? `${question.slice(0, 79)}…` : question;
}

function eventIdOf(batchId, questionId, revision = 0) {
  const digest = createHash('sha256').update(String(questionId)).digest('hex').slice(0, 16);
  const base = `moe-batch-${batchId}-${digest}`;
  return revision > 0 ? `${base}-r${revision}` : base;
}

// 从已确认准则里给出验收指标建议；只作为表单预填，仍需人工确认保存。
function acceptanceSuggestion(item) {
  const criteria = Array.isArray(item.standard?.evaluationCriteria) ? item.standard.evaluationCriteria : [];
  if (!criteria.length) return null;
  const texts = criteria.map(criterion => `${criterion.name || ''} ${criterion.description || ''} ${criterion.howToJudge || ''}`);
  let limit = null;
  for (const text of texts) {
    for (const match of text.matchAll(/(?:≤|<=|不超过|小于|低于)\s*(\d+(?:\.\d+)?)\s*%/g)) {
      const value = Number(match[1]) / 100;
      if (value > 0) limit = limit === null ? value : Math.min(limit, value);
    }
    for (const match of text.matchAll(/(?:相对误差|相对 L2|relative_l2|relative l2)[^0-9%]{0,12}(\d*\.\d+)(?!\s*%)/gi)) {
      const value = Number(match[1]);
      if (value > 0 && value <= 1) limit = limit === null ? value : Math.min(limit, value);
    }
  }
  if (limit === null) return null;
  return { metric: 'relative_l2', limit, requireFigures: texts.some(text => /图|曲线|figure/i.test(text)) };
}

function qualityRationale({ batch, item, title }) {
  const outcome = item.outcome || {};
  const score = Number.isFinite(outcome.score) ? outcome.score : null;
  const passScore = Number.isFinite(batch.settings?.config?.passScore) ? batch.settings.config.passScore : null;
  const issue = [outcome.issueId ? `[${outcome.issueId}]` : '', outcome.issue].filter(Boolean).join(' ');
  const lines = [
    `Physics MoE 在“${title}”（数据集 ${item.datasetVersion}，标准 ${item.standardId}）的细则评分${score === null ? '未达到合格要求' : `为 ${score} 分`}${passScore === null ? '' : `，低于合格线 ${passScore} 分`}。`,
    issue || outcome.reason ? `未满足项：${[issue, outcome.reason].filter(Boolean).join('：')}` : '',
    outcome.suggestion ? `改进建议：${outcome.suggestion}` : '',
    `本轮：${batch.date} ${batch.trigger === 'nightly' ? '夜间测评' : '手动测评'}；运行 ${outcome.runId || '—'}。`,
    '该结论来自细则评分，用于提出训练或微调需求，不代表独立科学验证。',
  ];
  const text = lines.filter(Boolean).join('\n');
  return text.length > MAX_RATIONALE ? `${text.slice(0, MAX_RATIONALE - 1)}…` : text;
}

function criteriaLines(item, limit = 6) {
  const criteria = Array.isArray(item.standard?.evaluationCriteria) ? item.standard.evaluationCriteria : [];
  return criteria.slice(0, limit).map((criterion, index) => {
    const points = Number.isFinite(Number(criterion.points)) ? `（${Number(criterion.points)} 分）` : '';
    const description = String(criterion.description || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    const howToJudge = String(criterion.howToJudge || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    return `${index + 1}. ${criterion.name || '验收项'}${points}：${description}${howToJudge ? `；判断：${howToJudge}` : ''}`;
  });
}

function newPhysicsRationale({ batch, item, title }) {
  const outcome = item.outcome || {};
  const score = Number.isFinite(outcome.score) ? outcome.score : null;
  const passScore = Number.isFinite(batch.settings?.config?.passScore) ? batch.settings.config.passScore : null;
  const question = String(item.question || '').replace(/\s+/g, ' ').trim();
  const excerpt = question.length > 900 ? `${question.slice(0, 899)}…` : question;
  const issue = [outcome.issueId ? `[${outcome.issueId}]` : '', outcome.issue, outcome.reason].filter(Boolean).join('：');
  const criteria = criteriaLines(item);
  const lines = [
    `训练结论：首次提交，平台尚无该算例的专家；建议新增物理专家“${title}”。`,
    `当前评分 ${score === null ? '未记录' : `${score} 分`}${passScore === null ? '' : `，合格线 ${passScore} 分`}。`,
    `题目要求：${excerpt}`,
    item.taskType ? `任务类型：${item.taskType}。` : '',
    criteria.length ? `已确认验收准则：\n${criteria.join('\n')}` : '',
    issue ? `本轮评估未满足：${issue}` : '',
    outcome.suggestion ? `改进建议：${outcome.suggestion}` : '',
    `请补充输入/输出量及单位、边界或初始条件，并说明训练数据来源；建议用解析解或数值参考解按工况划分训练与验证集，给出预测图${passScore === null ? '' : `，复测需达到合格线 ${passScore} 分`}。`,
    `本轮：${batch.date} ${batch.trigger === 'nightly' ? '夜间测评' : '手动测评'}；运行 ${outcome.runId || '—'}。`,
  ];
  const text = lines.filter(Boolean).join('\n');
  return text.length > MAX_RATIONALE ? `${text.slice(0, MAX_RATIONALE - 1)}…` : text;
}

function buildSignal({ batch, item, mapping = {} }) {
  if (item.outcome?.status !== 'below') return null;
  const target = mapping[item.questionId] || {};
  const title = titleOf(item);
  const kind = target.kind || (target.submitted ? 'model_quality' : 'new_physics');
  const metrics = {};
  if (Number.isFinite(item.outcome.score)) metrics.eval_score = item.outcome.score;
  if (Number.isFinite(batch.settings?.config?.passScore)) metrics.pass_score = batch.settings.config.passScore;
  metrics.same_issue_rounds = Number.isInteger(item.outcome.repeatCount) && item.outcome.repeatCount > 0 ? item.outcome.repeatCount : 1;
  const mappingReady = kind === 'new_physics' ? true : Boolean(target.caseId && target.expertRef);
  const acceptance = parseAcceptance(target.acceptance);
  const expectedCases = acceptance ? (acceptance.expectedCases.length ? acceptance.expectedCases : target.caseId ? [target.caseId] : []) : [];
  const acceptanceSpec = acceptance && (expectedCases.length || acceptance.probes.length || acceptance.dataRef)
    ? {
      ...(expectedCases.length ? { expected_cases: expectedCases } : {}),
      ...(acceptance.probes.length ? { probes: acceptance.probes } : {}),
      ...(acceptance.dataRef ? { data_ref: acceptance.dataRef } : {}),
    }
    : null;
  return {
    questionId: item.questionId,
    datasetVersion: item.datasetVersion,
    title,
    mappingReady,
    suggestion: acceptanceSuggestion(item),
    payload: {
      kind,
      event_id: eventIdOf(batch.id, item.questionId),
      ...(target.caseId ? { case_id: target.caseId } : kind === 'model_quality' ? { case_id: PLACEHOLDER_CASE } : {}),
      ...(target.expertRef ? { expert_ref: target.expertRef } : kind === 'model_quality' ? { expert_ref: PLACEHOLDER_EXPERT } : {}),
      ...(kind === 'model_quality' ? { metrics } : {}),
      ...(acceptanceSpec ? { acceptance_spec: acceptanceSpec } : {}),
      rationale: kind === 'new_physics' ? newPhysicsRationale({ batch, item, title }) : qualityRationale({ batch, item, title }),
    },
  };
}

function buildPreview({ batch, items, mapping = {} }) {
  const signals = items.map(item => buildSignal({ batch, item, mapping })).filter(Boolean);
  return {
    batchId: batch.id,
    date: batch.date,
    mappingReady: signals.length > 0 && signals.every(item => item.mappingReady),
    note: signals.length
      ? '按未达标题生成新增专家需求；当前只支持单题手动发送，确认后提交到 Physics MoE RSI 创建待审提案，管理员审批并派发后才训练。'
      : '本轮没有未达标题目，不需要发送训练建议。',
    items: signals,
  };
}

module.exports = { buildPreview, buildSignal, parseMapping, parseAcceptance, acceptanceSuggestion, eventIdOf, MAX_RATIONALE, PLACEHOLDER_CASE, PLACEHOLDER_EXPERT };
