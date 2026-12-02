'use strict';

const { createHash } = require('node:crypto');

const MAX_RATIONALE = 2000;
const PLACEHOLDER_CASE = '<平台算例ID>';
const PLACEHOLDER_EXPERT = '<平台专家注册名>';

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
    if (caseId || expertRef || kind || submitted) mapping[key] = { caseId, expertRef, kind, submitted };
  }
  return mapping;
}

function titleOf(item) {
  const question = String(item.question || '').replace(/\s+/g, ' ').trim();
  return question.length > 80 ? `${question.slice(0, 79)}…` : question;
}

function eventIdOf(batchId, questionId) {
  const digest = createHash('sha256').update(String(questionId)).digest('hex').slice(0, 16);
  return `moe-batch-${batchId}-${digest}`;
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

function newPhysicsRationale({ batch, item, title }) {
  const outcome = item.outcome || {};
  const passScore = Number.isFinite(batch.settings?.config?.passScore) ? batch.settings.config.passScore : null;
  const question = String(item.question || '').replace(/\s+/g, ' ').trim();
  const excerpt = question.length > 600 ? `${question.slice(0, 599)}…` : question;
  const issue = [outcome.issueId ? `[${outcome.issueId}]` : '', outcome.issue, outcome.reason].filter(Boolean).join('：');
  const lines = [
    `首次提交：平台尚无该算例的专家。建议新增物理专家“${title}”。`,
    `题目要求：${excerpt}`,
    item.taskType ? `任务类型：${item.taskType}。` : '',
    issue ? `本轮评估未满足：${issue}` : '',
    `请补充输入/输出量及单位、边界或初始条件、训练数据与验收探针${passScore === null ? '' : `，复测需达到合格线 ${passScore} 分`}。`,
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
  return {
    questionId: item.questionId,
    datasetVersion: item.datasetVersion,
    title,
    mappingReady,
    payload: {
      kind,
      event_id: eventIdOf(batch.id, item.questionId),
      ...(target.caseId ? { case_id: target.caseId } : kind === 'model_quality' ? { case_id: PLACEHOLDER_CASE } : {}),
      ...(target.expertRef ? { expert_ref: target.expertRef } : kind === 'model_quality' ? { expert_ref: PLACEHOLDER_EXPERT } : {}),
      ...(kind === 'model_quality' ? { metrics } : {}),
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
      ? '首次提交按新增专家生成；映射中标记 submitted: true 后按微调生成。仅预览，尚未调用 Physics MoE RSI。'
      : '本轮没有未达标题目，不需要发送训练建议。',
    items: signals,
  };
}

module.exports = { buildPreview, buildSignal, parseMapping, eventIdOf, MAX_RATIONALE, PLACEHOLDER_CASE, PLACEHOLDER_EXPERT };
