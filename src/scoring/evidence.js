const { scoreView } = require('./score-view');
const { redact } = require('./redact');
const REASONS = {
  EMPTY_EVIDENCE: '未提供引用', TOO_MANY_REFERENCES: '引用超过每项最多 5 条的限制',
  IMAGE_NOT_SENT: '引用的图片不在本次实际发送清单中', PASSAGE_NOT_FOUND: '引用的片段编号不存在',
  SOURCE_OUT_OF_SCOPE: '引用来源不在本项允许核验的范围内', SOURCE_NOT_FOUND: '引用来源不存在或未读取',
  INVALID_EVIDENCE_FORMAT: '引用格式无效', QUOTE_TOO_SHORT: '引用少于 3 个有效字符', QUOTE_TOO_LONG: '引用超过 500 字符',
  QUOTE_NOT_FOUND: '在指定来源中找不到逐字一致的原文', SCOPE_MISMATCH: '整体检查范围与题目要求不一致',
  SCOPE_INCOMPLETE: '材料覆盖不完整，不能声明已检查全部内容',
};

// 诊断只保存引用字段，不保存任意模型对象；先脱敏再限长，防止截断破坏凭据匹配。
function evidenceDiagnostic(value, reasonCode, details = {}) {
  let submittedEvidenceTruncated = false;
  const clean = text => {
    if (typeof text !== 'string') return null;
    const safe = redact(text).replace(/https?:\/\/[^\s<>"']+/gi, '[链接已隐藏]');
    submittedEvidenceTruncated ||= safe.length > 1200;
    return safe.slice(0, 1200);
  };
  const items = Array.isArray(value) ? value : value == null ? [] : [value];
  const submittedEvidence = items.slice(0, 6).map(item => typeof item === 'string' ? clean(item)
    : item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(['ref', 'source', 'quote'].filter(key => Object.hasOwn(item, key)).map(key => [key, clean(item[key])])) : null);
  return { reasonCode, reason: REASONS[reasonCode], submittedEvidence,
    ...(submittedEvidenceTruncated ? { submittedEvidenceTruncated: true } : {}),
    ...(items.length > 6 ? { omittedReferences: items.length - 6 } : {}), ...details };
}
// 只接纳可在指定来源中逐字找到的引用；格式修正不能拼接或补造原文。
function sources(input, scope = 'output') {
  const entries = [
    { id: 'answer', text: input.answer || '', kind: 'output' },
    { id: 'structured', text: input.structured || '', kind: 'output' },
    ...(input.attachments || []).map(file => ({ id: file.id, text: file.text, kind: 'output' })),
    ...(input.process?.messages || []).map(m => ({ id: m.id, text: m.text || '', kind: 'process' })),
  ];
  return entries.filter(e => typeof e.id === 'string' && typeof e.text === 'string' && (scope === 'all' || e.kind === scope));
}

function passages(input, scope = 'all') {
  const result = [];
  for (const source of sources(input,scope)) {
    let ranges = [[0, source.text.length]];
    if (source.id === 'answer' && !input.displayAnswer) {
      // 前序日志可能截在思考块或代码块内，最终答案须独立按展示规则解析。
      const split = input.finalAnswerStart ?? 0;
      ranges = split ? [...(input.contextRanges || scoreView(source.text.slice(0, split)).ranges),
        ...scoreView(source.text.slice(split)).ranges.map(([start,end]) => [split + start, split + end])] : scoreView(source.text).ranges;
    }
    for (const [rangeStart, rangeEnd] of ranges) {
      // 将相邻短行合并为连续原文片段，避免长回答产生海量片段元数据。
      let start = rangeStart;
      while (start < rangeEnd) {
        let end = Math.min(start + 300, rangeEnd);
        // 不把UTF-16代理对拆成两个片段。
        if (end < rangeEnd && /[\uD800-\uDBFF]/.test(source.text[end-1]) && /[\uDC00-\uDFFF]/.test(source.text[end])) end--;
        result.push({id:`${source.id}:${start}`,source:source.id,text:source.text.slice(start,end)});
        start = end;
      }
    }
  }
  return result;
}

function evidence(value, input, scope = 'output') {
  const available = sources(input, scope);
  const knownPassages = new Map(passages(input,scope).map(p=>[p.id,p]));
  const items = Array.isArray(value) ? value : [value];
  const fail = (reasonCode, index) => ({ text: '', refs: [], valid: false,
    diagnostic: evidenceDiagnostic(value, reasonCode, { scope, ...(index === undefined ? {} : { referenceIndex: index }) }) });
  if (value == null || !items.length) return fail('EMPTY_EVIDENCE');
  if (items.length > 5) return fail('TOO_MANY_REFERENCES');
  const refs = [];
  for (const [index, item] of items.entries()) {
    let source;
    let quote;
    const imageId = typeof item === 'string' ? item : item && typeof item.ref === 'string' ? item.ref : '';
    if (/^image:\d+$/.test(imageId)) {
      const image = (input.images || []).find(entry => entry.id === imageId);
      if (!image) return fail('IMAGE_NOT_SENT', index);
      refs.push({ source: 'image', imageId, label: `图片 ${imageId.slice(6)}（视觉判断未独立核验）` });
      continue;
    }
    const ref = typeof item === 'string' ? knownPassages.get(item) : item && typeof item.ref === 'string' ? knownPassages.get(item.ref) : null;
    const submittedRef = typeof item === 'string' ? item : item?.ref;
    if (!ref && typeof submittedRef === 'string' && (/^(?:answer|structured|attachment:\d+|P\d+):\d+$/.test(submittedRef) || (item && typeof item === 'object' && 'ref' in item))) {
      const otherScope = scope !== 'all' && passages(input, 'all').some(part => part.id === submittedRef);
      return fail(otherScope ? 'SOURCE_OUT_OF_SCOPE' : 'PASSAGE_NOT_FOUND', index);
    }
    if (ref) { source=ref.source; quote=ref.text; }
    else if (typeof item === 'string') {
      quote = item.trim();
      // 兼容旧评委的单个字段包装；只有去掉包装后仍逐字匹配才接受。
      if (!available.some(s => s.text.includes(quote))) {
        const wrapped = /^(answer|structured|P\d+):\s*(['"“])([\s\S]*)(['"”])$/.exec(quote);
        if (wrapped && ((wrapped[2] === '“' && wrapped[4] === '”') || wrapped[2] === wrapped[4])) {
          source = wrapped[1]; quote = wrapped[3];
        }
      }
    } else if (item && typeof item === 'object') {
      source = item.source; quote = item.quote;
      if (typeof source !== 'string') return fail('INVALID_EVIDENCE_FORMAT', index);
    }
    if (typeof quote !== 'string') return fail('INVALID_EVIDENCE_FORMAT', index);
    if (quote.trim().length < 3) return fail('QUOTE_TOO_SHORT', index);
    if (quote.length > 500) return fail('QUOTE_TOO_LONG', index);
    if (source && !available.some(s => s.id === source)) return fail(sources(input, 'all').some(s => s.id === source) ? 'SOURCE_OUT_OF_SCOPE' : 'SOURCE_NOT_FOUND', index);
    const found = available.find(s => (!source || s.id === source) && s.text.includes(quote));
    if (!found) return fail('QUOTE_NOT_FOUND', index);
    refs.push({ source: found.id, quote });
  }
  return { text: refs.map(r => r.quote || r.label).join('\n'), refs, valid: true };
}

function completeScope(input, scope) {
  const attachmentsComplete = !input.attachmentCoverage?.files?.some(file => file.state !== 'included');
  return !input.truncated && !input.contextCompacted && attachmentsComplete && (scope === 'output' || (input.process?.recorded === true && !input.process?.truncated));
}

function scopeReviewDiagnostic(verification, value, input, scope) {
  if (verification?.scope !== undefined && verification.scope !== scope) return evidenceDiagnostic(value, 'SCOPE_MISMATCH', { scope, requestedScope: ['all', 'output'].includes(verification.scope) ? verification.scope : 'invalid' });
  const unread = (input.attachmentCoverage?.files || []).filter(file => file.state !== 'included');
  return evidenceDiagnostic(value, 'SCOPE_INCOMPLETE', { scope, inputTruncated: !!input.truncated,
    contextCompacted: !!input.contextCompacted, processIncomplete: scope === 'all' && (input.process?.recorded !== true || !!input.process?.truncated),
    unreadAttachments: unread.slice(0, 60).map(file => ({ id: String(file.id || '').slice(0, 100), state: String(file.state || '').slice(0, 40) })), unreadAttachmentCount: unread.length });
}

module.exports = { evidence, completeScope, passages, evidenceDiagnostic, scopeReviewDiagnostic };
