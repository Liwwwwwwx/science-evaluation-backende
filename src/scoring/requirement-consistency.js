// 只查评委自身的矛盾。限定到能定位的要求和明确质疑证据的短句。
const unsupported = /(?:缺少|缺乏|缺|没有|未给出|未提供|不足以|不能|无法|未经|未能|尚未).{0,35}?(?:证据|依据|观测|实测|对照|证实|证明|支持|支撑|推导|验证)|(?:证据|依据|支撑)(?:明显不足|不足|缺失|不充分)|(?:归因|结论)未经验证/u;
const startsWithDeficit = /^(?:但|却|且|仍|也|尚)?(?:缺少|缺乏|缺|没有|未提供|未给出|依据不足|证据不足|无法证实)/u;
const caveat = /如果|假如|即使|若|并非|并不缺|不缺|并未缺|无须|无需|避免|(?:正确|如实|审慎)(?:指出|说明|承认)|已说明.{0,8}(?:局限|证据不足)|未(?:据此)?断言/u;
const incidental = /(?:参数|系数|常数|取值|边界条件)(?:本身|的来源|的选取)?(?:仍|尚|也|未经|不)?(?:缺|没有|未|依据不足|证据不足)/u;
const claim = /结论|归因|判定|判断|断定|断言|等同|当作|作为|证实|证明/u;

function targets(requirement) {
  // 保留结论对象，跳过“根据…判断…”的前提；“是否”只描述问法。
  const subject = requirement.split(/判断|判定|确定是否|验证是否/u).at(-1) || requirement;
  return subject.replace(/是否/g, '').split(/给出|提供|分析|解释|说明|推断|论证|以及|[，。、；：]/u)
    .flatMap(part => part.trim().match(/[\p{Script=Han}]{4,}|[a-zA-Z][\w-]{3,}/gu) || []);
}

function markRequirementConflicts(score) {
  const q = score?.quality;
  const requirements = q?.taskCompletion?.requirements;
  if (!Array.isArray(requirements)) return score;
  const items = requirements.map(r => ({ ...r, targets: targets(r.requirement || '') }));
  const found = new Map();
  function inspect(text, source, owner) {
    if (typeof text !== 'string') return;
    for (const sentence of text.split(/[。！？；;\n]|(?<!\d)\.(?:\s|$)/u)) {
      const clauses = sentence.split(/[,，]|但是|但(?!凡)/u).map(s => s.trim());
      for (const [i, clause] of clauses.entries()) {
        if (!unsupported.test(clause) || caveat.test(clause) || incidental.test(clause)) continue;
        const prev = clauses[i - 1] || '';
        const usePrevious = startsWithDeficit.test(clause) && claim.test(prev) && !/正确|合理|已证实/u.test(prev);
        const context = usePrevious ? prev + '，' + clause : clause;
        if (caveat.test(context)) continue;
        const ids = context.match(/(?<![A-Za-z0-9_])R\d+(?![A-Za-z0-9_])/g) || [];
        const matches = items.filter(r => ids.length ? ids.includes(r.id) : r.targets.some(t => context.includes(t)));
        if (matches.length > 1) continue;
        const scopedConclusion = !ids.length && /(?:该项|本项|该|核心)(?:的)?(?:结论|判断|归因)/u.test(context);
        const r = matches[0] || (scopedConclusion ? owner : null);
        if (r?.status !== 'met' || (owner && owner.id !== r.id) || found.has(r.id)) continue;
        found.set(r.id, { path: 'requirements.' + r.id, code: 'MET_WITH_UNSUPPORTED_CONCLUSION', source, detail: context });
      }
    }
  }
  for (const r of items) inspect(r.note, 'requirements.' + r.id + '.note', r);
  for (const criterion of q.criteria || []) inspect(criterion?.note, 'criteria.' + criterion?.id + '.note');
  (q.gaps || []).forEach((s, i) => inspect(s, 'gaps[' + i + ']'));
  inspect(q.dimensions?.professionalism?.note, 'dimensions.professionalism.note');
  inspect(q.comment, 'comment');
  (q.attributionReview || []).forEach((row, i) => inspect(row?.judgment, 'attributionReview[' + i + '].judgment'));
  const prior = q.evaluationIssues || [];
  const issues = [...found.values()].filter(issue => !prior.some(p => p.path === issue.path && p.code === issue.code));
  if (!issues.length) return score;
  return { ...score, repairStatus: 'needs_review', quality: { ...q, evaluationIssues: [...prior, ...issues] } };
}

module.exports = { markRequirementConflicts };
