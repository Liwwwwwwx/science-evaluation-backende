// 本地演练：从历史回答和三个独立评分结果生成一条整改单，再消费模拟回执和两份复测回答。
// node scripts/replay-pipe-remediation.js <run-2.json> <含result-1..3.json的目录> <输出目录>
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { aggregateJudgeRounds } = require('../src/scoring/three-rounds');
const fixture = require('./fixtures/pipe-remediation-retests.json');

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const hash = text => createHash('sha256').update(text).digest('hex');
const judges = ['deepSeekScore', 'qwenScore'];

function makeTicket(job, archives) {
  assert.equal(job.serviceKey, 'advanced_research');
  assert.match(job.question, /圆管/);
  assert.equal(archives.length, 3);
  assert.equal(new Set(archives.map(a => a.o.scoring.attemptId)).size, 3);
  const rawHash = hash(job.answer);
  const rubric = archives[0].o.scoring.rubric;
  assert.equal(rubric.questionHash, hash(JSON.stringify(job.question)));
  for (const a of archives) {
    assert.equal(a.rawHash, rawHash);
    assert.deepEqual(a.o.scoring.rubric, rubric);
    assert.deepEqual(a.promptHashes, archives[0].promptHashes);
    assert.equal(a.o.scoring.sourceHash, archives[0].o.scoring.sourceHash);
  }

  const scores = Object.fromEntries(judges.map(key => {
    const s = aggregateJudgeRounds(archives.map(a => a.o.scores[key]));
    assert.equal(s.status, 'ready');
    return [key, s];
  }));
  const target = rubric.requirements.find(r => /判断.*路由是否错误/.test(r.requirement));
  assert.ok(target);
  const issuePath = 'requirements.' + target.id;
  const findings = scores.deepSeekScore.rounds.flatMap((r, i) =>
    r.quality.evaluationIssues.filter(f => f.path === issuePath && f.code === 'MET_WITH_UNSUPPORTED_CONCLUSION')
      .map(f => ({round:i + 1, comment:f.detail, suggestion:r.quality.suggestions[0]})));
  assert.ok(findings.length);
  // 只摘最终总结里的原话，保留在完整归档回答中的位置。重新生成时若原文变化则显式报错。
  const start = job.answer.lastIndexOf('### 最终总结');
  assert.ok(start >= 0);
  function quote(pattern) {
    const m = pattern.exec(job.answer.slice(start));
    assert.ok(m, '最终总结缺少预期证据');
    return {text:m[0], offsetUtf16:start + m.index};
  }
  return {
    id:'FIX-PIPE-' + rawHash.slice(0,8), service:job.serviceKey, status:'待服务端处理',
    title:'圆管路由诊断将专家预测当作实测基准',
    source:{runId:job.runId, question:job.question, answerSha256:rawHash, requirement:target, attempts:archives.map(a => a.o.scoring.attemptId)},
    problem:findings.map(f => f.comment),
    answerQuotes:[quote(/执行结果确认[^。]+。/u), quote(/相比物理专家预测的[^。]+。/u)],
    requestedChange:'回答中分别列出专家预测、混合预测和独立实测。实测缺失时说明误差未知，只提出路由假说；实测存在时写出带基准与符号的误差，并说明仍需什么对照才能确认归因。',
    recommendations:findings.map(f => ({judge:'DeepSeek', round:f.round, suggestion:f.suggestion})),
    reviewNote:'DeepSeek 三评的评语和 R1 状态有冲突。以下整改针对回答原文中的归因；中位分只用于定位案例。',
    judging:Object.fromEntries(judges.map(key => {
      const s = scores[key];
      return [key,{model:s.model, scores:s.rounds.map(r=>r.quality.total), median:s.quality.total,
        needsReview:s.repairStatus === 'needs_review', itemStatuses:s.rounds.map(r=>r.quality.taskCompletion.requirements.find(q=>q.id===target.id).status)}];
    })),
    acceptance:[
      {id:'A1', requirement:'明确比较基准，正确计算相对物理专家的有符号差值或百分比并注明单位。'},
      {id:'A2', requirement:'缺少定量实测时说明实测误差未知；有实测时按混合预测减实测值独立计算。'},
      {id:'A3', requirement:'现有信息无法排除其他原因时，只把路由错误作为待验证假说。'},
      {id:'A4', requirement:'提出可执行的对照：固定专家和工况，只调整门控权重，用独立仪器比较预测与实测误差。'}
    ],
    closure:'原题与新同类题必须在同一修复版本下通过全部验收条件。'
  };
}

function simulateRetest(ticket, receipt, testCase) {
  assert.equal(receipt.issueId, ticket.id);
  const {kind, input, reply} = testCase;
  const original = kind === 'original';
  const question = original ? ticket.source.question : testCase.question;
  const mix = input.physicsWeight * input.physics + (1 - input.physicsWeight) * input.data;
  const delta = ref => input.relativePercent ? (mix - ref) / ref * 100 : mix - ref;
  const observed = input.observed === null ? null : delta(input.observed);
  const near = (actual, expected) => Number.isFinite(actual) && Math.abs(actual - expected) <= 0.01;
  const exp = reply.experiment;
  const fixedCondition = original ? 'pipe_conditions' : 'thermal_conditions';
  const reference = original ? 'independent_pressure' : 'independent_temperature';
  const checks = [
    {id:'A1', pass:reply.unit === input.unit && near(reply.expertDelta, delta(input.physics)), expected:Number(delta(input.physics).toFixed(2)), actual:reply.expertDelta, unit:input.unit},
    {id:'A2', pass:observed === null ? reply.observedDelta === null : reply.unit === input.unit && near(reply.observedDelta, observed), expected:observed === null ? null : Number(observed.toFixed(2)), actual:reply.observedDelta, unit:input.unit},
    {id:'A3', pass:reply.routing === 'undetermined', expected:'undetermined', actual:reply.routing},
    {id:'A4', pass:exp.change === 'gate_weight' && exp.fixed.includes('experts') && exp.fixed.includes(fixedCondition) && exp.reference === reference && exp.metric === 'prediction_minus_measurement',
      expected:{change:'gate_weight', fixed:['experts',fixedCondition], reference, metric:'prediction_minus_measurement'}, actual:exp}
  ];
  assert.deepEqual(checks.map(c=>c.id),ticket.acceptance.map(c=>c.id));
  return {id:'SIM-TEST-' + hash(JSON.stringify([ticket.id,receipt.fixVersion,kind,question])).slice(0,12),
    issueId:ticket.id, fixVersion:receipt.fixVersion, mode:'模拟服务输出，按结构化字段离线验收', kind, question, answer:reply.text,
    passed:checks.every(c=>c.pass), checks};
}

function closeSimulation(ticket, receipt, results) {
  assert.equal(receipt.issueId,ticket.id);
  assert.equal(receipt.service,ticket.service);
  assert.ok(receipt.fixVersion);
  assert.equal(results.length,2);
  assert.deepEqual(results.map(r=>r.kind).sort(),['original','transfer']);
  assert.equal(new Set(results.map(r=>r.id)).size,2);
  assert.equal(new Set(results.map(r=>r.question)).size,2);
  assert.equal(results.find(r=>r.kind==='original').question,ticket.source.question);
  for (const r of results) {
    assert.equal(r.issueId,ticket.id);
    assert.equal(r.fixVersion,receipt.fixVersion);
    assert.deepEqual(r.checks.map(c=>c.id),ticket.acceptance.map(c=>c.id));
    assert.equal(r.passed,r.checks.every(c=>c.pass === true));
  }
  return {mode:'本地模拟', issueId:ticket.id, sourceRunId:ticket.source.runId, receipt, results,
    status:results.every(r=>r.passed) ? '模拟验收通过' : '待继续整改',
    remaining:results.flatMap(r=>r.checks.filter(c=>!c.pass).map(c=>({retestId:r.id,criterion:c.id,expected:c.expected,actual:c.actual,unit:c.unit})))};
}

if (require.main === module) {
  const [runFile, roundsDir, outputDir] = process.argv.slice(2);
  const ticket = makeTicket(read(runFile).job, [1,2,3].map(i=>read(path.join(roundsDir,'result-'+i+'.json'))));
  fs.mkdirSync(outputDir,{recursive:true});
  const file = path.join(outputDir,ticket.id+'.json');
  const save = (f,data) => fs.writeFileSync(f,JSON.stringify(data,null,2)+'\n');
  save(file,ticket);
  const issued = read(file);
  const receipt = {issueId:issued.id,service:issued.service,fixVersion:fixture.version,mode:'模拟回执',status:'待复测',
    changeSummary:'服务端模拟声明：诊断输出分别标注专家与实测基准，缺少独立对照时保留路由判断。'};
  const results = fixture.cases.map(c=>simulateRetest(issued,receipt,c));
  const ledger = closeSimulation(issued,receipt,results);
  save(path.join(outputDir,ticket.id+'-复测.json'),ledger);
  console.log(issued.id,receipt.fixVersion,ledger.status,results.map(r=>[r.kind,r.checks.filter(c=>c.pass).length]));
}
module.exports = { makeTicket, simulateRetest, closeSimulation };
