// 本地自动测评的整改记录。出单、验收计划与各版回执分别存档，回放不会覆盖历史。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const assert = require('node:assert/strict');

const hash = text => createHash('sha256').update(text).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const judges = ['deepSeekScore', 'qwenScore'];
const evidenceGap = /缺少|缺乏|无(?:独立|量化|推导|消融|实测)|未(?:提供|给出|验证)|不能证实|无法证实|不(?:足以|能证明)/u;

function saveOnce(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag:'wx', mode:0o600 });
  try {
    fs.linkSync(tmp, file);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    assert.deepEqual(read(file), data, '相同标识已绑定其他内容');
  } finally { fs.unlinkSync(tmp); }
}

function sourceQuote(answer, refs) {
  for (const ref of refs || []) {
    if (ref.source !== 'answer' || !ref.quote?.trim()) continue;
    const offset = answer.indexOf(ref.quote);
    if (offset >= 0) return { text:ref.quote, offsetUtf16:offset };
  }
  return null;
}

function openFromScores(root, job, scoring, scores) {
  if (!root || job.serviceKey !== 'advanced_research') return null;
  if (!judges.every(k => scores[k]?.status === 'ready' && scores[k].rounds?.length === 3 &&
      scores[k].rounds.every(r => r.status === 'ready' && r.quality))) return null;
  const findings = [];
  for (const judge of judges) {
    for (const [i, r] of scores[judge].rounds.entries()) {
      const q = r.quality;
      const add = (target, subject, finding, refs) => {
        const quote = sourceQuote(job.answer, refs);
        if (quote) findings.push({judge, round:i + 1, target, subject, finding, quote, suggestions:q.suggestions || []});
      };
      for (const item of q.taskCompletion.requirements) {
        const conflict = q.evaluationIssues?.find(f => f.path === 'requirements.' + item.id && f.code === 'MET_WITH_UNSUPPORTED_CONCLUSION');
        if (conflict || ['partial','missing'].includes(item.status)) {
          add(item.id, item.requirement, conflict?.detail || item.note, item.evidenceRefs);
        }
      }
      // 引用来自评委结构化归因行；同轮也须实际把依据不足列入扣分点。
      if ((q.gaps || []).some(g => evidenceGap.test(g))) {
        for (const row of q.attributionReview || []) {
          if (evidenceGap.test(row.judgment)) add('attribution', row.component, row.judgment, row.evidenceRefs);
        }
      }
    }
  }
  if (!findings.length) return null;
  assert.ok(job.runId && scoring.attemptId && scoring.sourceHash && scoring.rubric);
  assert.equal(scoring.rubric.questionHash, hash(JSON.stringify(job.question)));
  const source = {runId:job.runId, answerSha256:hash(job.answer), sourceHash:scoring.sourceHash,
    attemptId:scoring.attemptId, question:job.question, rubric:scoring.rubric};
  const id = 'FIX-' + hash(JSON.stringify([job.serviceKey, source.runId, source.answerSha256, source.attemptId])).slice(0,16);
  const ticket = {id, service:job.serviceKey, source, statusAtIssue:'待整改', findings,
    recommendations:[...new Set(findings.flatMap(f => f.suggestions))],
    judging:Object.fromEntries(judges.map(k => [k, {model:scores[k].model, rounds:scores[k].rounds.map(r=>r.quality.total),
      median:scores[k].quality.total, needsReview:scores[k].repairStatus === 'needs_review'}])),
    verificationTargets:[...new Set(findings.map(f=>f.target))].map(key=>({key,
      requirement:key === 'attribution' ? '定量归因须逐项有独立观测、对照或可复算推导；未识别的贡献明确标为未知。' : scoring.rubric.requirements.find(r=>r.id === key).requirement})),
    acceptance:'针对列出的问题冻结原题和一道新同类题的预期结果；同一修复版本两题逐项通过方可关闭。'};
  saveOnce(path.join(root, id, 'ticket.json'), ticket);
  return {id, statusAtIssue:ticket.statusAtIssue};
}

function versionFile(dir, n) { return path.join(dir, 'v' + n + '.json'); }

function freezePlan(root, plan) {
  assert.match(plan.issueId, /^FIX-[a-f0-9]{16}$/);
  const dir = path.join(root, plan.issueId);
  const ticket = read(path.join(dir, 'ticket.json'));
  assert.equal(plan.sourceHash, ticket.source.sourceHash);
  assert.deepEqual(plan.cases.map(c=>c.kind).sort(), ['original','transfer']);
  const original = plan.cases.find(c=>c.kind === 'original');
  assert.equal(original.question, ticket.source.question);
  assert.ok(plan.cases.every(c=>typeof c.question === 'string' && c.question.trim()));
  assert.equal(new Set(plan.cases.map(c=>c.question.trim())).size, 2);
  for (const c of plan.cases) {
    assert.ok(c.checks.length);
    assert.deepEqual([...new Set(c.checks.map(x=>x.target))].sort(), ticket.verificationTargets.map(t=>t.key).sort());
    assert.equal(new Set(c.checks.map(x=>x.field)).size, c.checks.length);
    for (const x of c.checks) {
      assert.ok(typeof x.field === 'string' && x.field && x.label && Object.hasOwn(x,'expected'));
      if (x.tolerance !== undefined) assert.ok(Number.isFinite(x.expected) && Number.isFinite(x.tolerance) && x.tolerance >= 0);
    }
  }
  saveOnce(path.join(dir, 'plan.json'), plan);
  return hash(JSON.stringify(plan));
}

function acceptMockReceipt(root, receipt) {
  assert.match(receipt.issueId, /^FIX-[a-f0-9]{16}$/);
  assert.equal(receipt.mode, 'local_simulation');
  const dir = path.join(root, receipt.issueId);
  const ticket = read(path.join(dir, 'ticket.json'));
  const plan = read(path.join(dir, 'plan.json'));
  assert.equal(receipt.service, ticket.service);
  assert.equal(receipt.planHash, hash(JSON.stringify(plan)));
  const n = receipt.revision;
  assert.ok(Number.isSafeInteger(n) && n > 0 && typeof receipt.fixVersion === 'string' && receipt.fixVersion.trim());
  const previous = n === 1 ? null : read(versionFile(dir, n - 1));
  assert.equal(receipt.previousVersion, previous?.receipt.fixVersion ?? null);
  assert.ok(!previous || previous.status === '待继续整改');
  for (let v = 1; v < n; v++) assert.notEqual(read(versionFile(dir,v)).receipt.fixVersion, receipt.fixVersion);
  assert.deepEqual(receipt.answers.map(a=>a.kind).sort(), ['original','transfer']);
  const results = plan.cases.map(c => {
    const a = receipt.answers.find(a=>a.kind === c.kind);
    assert.equal(a.issueId, ticket.id);
    assert.equal(a.fixVersion, receipt.fixVersion);
    assert.equal(a.questionHash, hash(c.question));
    const checks = c.checks.map(({field, label, expected, tolerance}) => {
      const actual = a.fields[field];
      const pass = Object.hasOwn(a.fields,field) && (tolerance === undefined ? isDeepStrictEqual(actual,expected)
        : Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance);
      return {field,label,expected,actual:actual === undefined ? null : actual,pass};
    });
    return {id:'SIM-' + hash(JSON.stringify([ticket.id, receipt.fixVersion, c.kind, a.questionHash])).slice(0,16),
      issueId:ticket.id,fixVersion:receipt.fixVersion,kind:c.kind,question:c.question,checks,passed:checks.every(x=>x.pass)};
  });
  const ledger = {issueId:ticket.id, receipt, results, status:results.every(r=>r.passed) ? '已关闭（本地模拟）' : '待继续整改'};
  saveOnce(versionFile(dir,n), ledger);
  return ledger;
}

function currentTicket(root, id) {
  assert.match(id, /^FIX-[a-f0-9]{16}$/);
  const dir = path.join(root,id);
  const ticket = read(path.join(dir,'ticket.json'));
  const history = [];
  for (let n = 1; fs.existsSync(versionFile(dir,n)); n++) {
    const ledger = read(versionFile(dir,n));
    history.push({version:ledger.receipt.fixVersion, status:ledger.status,
      results:ledger.results.map(r=>({id:r.id,kind:r.kind,passed:r.checks.filter(c=>c.pass).length,total:r.checks.length}))});
  }
  return {id, status:history.at(-1)?.status || ticket.statusAtIssue, history};
}

module.exports = { openFromScores, freezePlan, acceptMockReceipt, currentTicket };
