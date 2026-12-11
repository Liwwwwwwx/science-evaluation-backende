const { artifactFileInfo, getRunArtifactUrl } = require('../runs/artifacts');
const { OPENFOAM_KEY } = require('../runs/openfoam-evaluator');
const { LEAN_PROOF_KEY, VERIFIED_SOURCE } = require('../runs/lean-proof-evaluator');
const { scoreView } = require('./score-view');

const ACCEPTANCE_FIELDS = new Set([
  'type', 'status', 'ok', 'error', 'summary', 'target', 'verification', 'validation', 'checks', 'metrics',
  'constraints', 'objectives', 'solution', 'solutions', 'candidates', 'pareto_front', 'best_candidate',
  'selected_candidate', 'priority_candidate_id', 'case_results', 'delivery_summary', 'delivery_completeness',
  'completed', 'finalContentAvailable', 'final_state', 'outcome',
]);

const FILE_REQUIREMENTS = [
  [/\b(?:csv|tsv|xlsx|excel)\b|表格文件|数据表|数据文件|表格附件|计算明细/i, /^(?:csv|tsv|xlsx)$/],
  [/\b(?:json|jsonl)\b|结构化文件/i, /^(?:json|jsonl)$/],
  [/\b(?:pdf|docx)\b|报告文件|报告附件|文档附件/i, /^(?:pdf|docx|md|markdown)$/],
  [/\b(?:zip|ipynb)\b|压缩包|归档文件|notebook/i, /^(?:zip|ipynb)$/],
  [/源代码|源码|代码文件|脚本文件/i, /^(?:py|js|jsx|ts|tsx|sh|sql|c|cpp|h|hpp|m|r|jl|f90|lean)$/],
];

const STORAGE_SIGNING = /^(?:AWSAccessKeyId|Signature|Expires|X-Amz-(?:Algorithm|Credential|Date|Expires|SignedHeaders|Signature|Security-Token|Content-Sha256)|versionId|response-content-(?:disposition|type))$/i;
const PRIVATE_QUERY = /(?:token|signature|password|secret|credential|authorization|cookie|api[_-]?key|access[_-]?key)/i;
const SIGNED_URL = /https?:\/\/[^\s<>"'`)]+/gi;

function stripSignedLinks(text) {
  return text.replace(SIGNED_URL, value => /[?&](?:AWSAccessKeyId|Signature|X-Amz-[\w-]+)=/i.test(value) ? value.split('?')[0] : value);
}

function singleRunInput(job, conversation) {
  return !conversation && job?.origin === 'manual' && !job.batchId && !job.run?.openTest && !job.run?.moe;
}

function resultEvidence(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const evidence = Object.fromEntries(Object.entries(value).filter(([key]) => ACCEPTANCE_FIELDS.has(key)));
  const result = value.result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const fields = Object.entries(result).filter(([key]) => ACCEPTANCE_FIELDS.has(key));
    if (fields.length) evidence.result = Object.fromEntries(fields);
  }
  return Object.keys(evidence).length ? evidence : null;
}

function visibleAnswer(job, redact) {
  const details = job.run?.details || {};
  const content = typeof job.answer === 'string' ? job.answer : '';
  const events = Array.isArray(details.displayEvents) ? details.displayEvents : [];
  const messages = Array.isArray(details.productMessages) ? details.productMessages : [];
  const sectionStarts = messages.length > 1 && messages[0]?.textStart === 0 && messages[0]?.eventStart === 0 && messages.every((message, index) =>
    Number.isSafeInteger(message?.textStart) && message.textStart >= (messages[index - 1]?.textStart ?? 0) && message.textStart <= content.length &&
    Number.isSafeInteger(message?.eventStart) && message.eventStart >= (messages[index - 1]?.eventStart ?? 0) && message.eventStart <= events.length)
    ? messages : [{ textStart: 0, eventStart: 0 }];
  const parts = [];
  const append = value => { if (value.trim()) parts.push(value.trim()); };
  const clean = value => redact(stripSignedLinks(value).replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[内嵌图片]'));
  const output = event => {
    const raw = ['end', 'exit'].includes(event.phase) && typeof event.content === 'string' ? event.content : event.delta;
    if (typeof raw !== 'string') return;
    const body = clean(scoreView(raw).compact);
    if (!body.trim()) return;
    const title = event.type === 'display.final_answer' ? '最终总结' : `团队输出 · ${clean(String(event.team?.name || '未命名团队'))}`;
    append(`【${title}】\n${body}`);
  };
  for (const [index, start] of sectionStarts.entries()) {
    const next = sectionStarts[index + 1];
    const view = scoreView(content.slice(start.textStart, next?.textStart));
    const sectionEvents = events.slice(start.eventStart, next?.eventStart);
    const offset = event => Number.isFinite(event.text_offset) ? Math.max(0, event.text_offset) : Infinity;
    const teams = sectionEvents.filter(event => event?.type === 'display.team_output')
      .sort((a, b) => offset(a) - offset(b) || Number(a.received_order ?? a.seq ?? 0) - Number(b.received_order ?? b.seq ?? 0));
    let cursor = 0;
    for (const event of teams) {
      const raw = offset(event);
      let position = cursor;
      while (position < view.offsets.length && view.offsets[position] < raw) position++;
      if (position > 0 && position < view.compact.length && !view.compact.slice(position - 2, position + 1).includes('\n\n')) {
        const boundary = view.compact.indexOf('\n\n', position);
        position = boundary >= 0 ? boundary + 2 : view.compact.length;
      }
      append(clean(view.compact.slice(cursor, position)));
      output(event);
      cursor = position;
    }
    append(clean(view.compact.slice(cursor)));
    for (const event of sectionEvents.filter(event => event?.type === 'display.final_answer')) output(event);
  }
  return parts.join('\n\n');
}

function requestedAttachment(job, rubric) {
  const requirements = [job.question, ...(rubric.requirements || []).map(item => item.requirement)]
    .filter(value => typeof value === 'string').join('\n').normalize('NFKC').toLowerCase();
  return file => {
    if (job.serviceKey === OPENFOAM_KEY || (job.serviceKey === LEAN_PROOF_KEY && file.source === VERIFIED_SOURCE)) return true;
    if (job.serviceKey === 'alpha-rsi' && file.type === 'json' &&
      Array.isArray(job.run?.details?.result?.artifacts) && /(?:最多|至多|不超过)\s*\d+\s*组/.test(requirements)) return true;
    const name = file.filename.normalize('NFKC').toLowerCase();
    return (name && requirements.includes(name)) ||
      (file.type && requirements.includes(`.${file.type}`)) ||
      FILE_REQUIREMENTS.some(([match, types]) => match.test(requirements) && types.test(file.type));
  };
}

function sendableArtifactUrl(address) {
  if (!address) return null;
  const url = new URL(address);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 8192) return null;
  const storage = url.origin === 'https://www.science42.tech' && url.pathname.startsWith('/minio/');
  for (const name of url.searchParams.keys()) {
    if (PRIVATE_QUERY.test(name) && (!storage || !STORAGE_SIGNING.test(name))) return null;
  }
  return url.href;
}

async function artifactLinks(job, { resolveArtifactUrl = getRunArtifactUrl, signal, redact }) {
  const records = Array.isArray(job.run?.details?.artifacts) ? job.run.details.artifacts : [];
  const byUrl = new Map();
  const files = await Promise.all(records.map(async (file, index) => {
    if (!file) return null;
    const filename = redact(String(file.name || artifactFileInfo(job, file)?.filename || '文件')).slice(0, 200);
    let url = null;
    try { url = sendableArtifactUrl(await resolveArtifactUrl(job, index, { signal })); }
    catch { /* 失效或来源不合规的地址只保留文件名。 */ }
    if (typeof file.url === 'string') {
      try { byUrl.set(new URL(file.url).href, url); } catch { /* 无效地址不能进入图片候选。 */ }
    }
    return { id: `attachment:${index + 1}`, filename, url };
  }));
  return { files: files.filter(Boolean), byUrl };
}

module.exports = { singleRunInput, visibleAnswer, resultEvidence, requestedAttachment, artifactLinks, sendableArtifactUrl, stripSignedLinks };
