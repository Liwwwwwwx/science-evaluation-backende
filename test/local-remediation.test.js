const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {createScoringService} = require('../src/scoring/service');
const {freezePlan,acceptMockReceipt,currentTicket,openFromScores} = require('../src/remediation/local');
const digest = text=>createHash('sha256').update(text).digest('hex');

test('普通本地三评入口自动建单，两题按各自冻结值验收并保留历版',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'evaluation-remediation-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const job={origin:'automation',runId:'offline-test',serviceKey:'advanced_research',question:'判断模型是否过热并说明依据',answer:'过热证据为读数变化。',run:{status:'done'}};
  const rubric={requirements:[{requirement:'判断模型是否过热',critical:true}],visualAidsApplicable:false,visualAidsReason:'文字即可'};
  let judges=0;
  const client={model:'fixture',isConfigured:()=>true,callJson:async p=>{
    if(p.includes('仅根据题目'))return rubric;
    judges++;
    return {dimensions:{readability:{score:70,note:'清楚'},professionalism:{score:50,note:'过热结论缺证据'}},
      comment:'需补充独立测量',suggestions:['对照温度计实测'],requirements:[{id:'R1',status:'partial',note:'证据不足',evidence:job.answer}]};
  }};
  const result=await createScoringService({remediationDir:root,clients:{deepSeekScore:client,qwenScore:client}}).score(job);
  assert.equal(judges,6);
  const id=result.scoring.localRemediation.id;
  assert.equal(openFromScores(root,job,result.scoring,result.scores).id,id);
  assert.equal(openFromScores(root,job,result.scoring,{...result.scores,qwenScore:{status:'failed'}}),null);
  const ticket=JSON.parse(fs.readFileSync(path.join(root,id,'ticket.json')));
  assert.deepEqual(ticket.verificationTargets.map(t=>t.key),['R1']);
  const plan={issueId:id,sourceHash:ticket.source.sourceHash,cases:['original','transfer'].map(kind=>({
    kind,question:kind==='original'?job.question:'换到另一环境，传感器的实测误差是多少？',
    checks:[{target:'R1',field:'error',label:'误差',expected:0.5,tolerance:0.01}]}))};
  const planHash=freezePlan(root,plan);
  const receipt=n=>({issueId:id,mode:'local_simulation',service:ticket.service,fixVersion:'mock-'+n,previousVersion:n===1?null:'mock-'+(n-1),revision:n,planHash,
    answers:plan.cases.map(c=>({issueId:id,kind:c.kind,fixVersion:'mock-'+n,questionHash:digest(c.question),fields:{error:0.501}}))});
  const v1=receipt(1);delete v1.answers[1].fields.error;
  assert.equal(acceptMockReceipt(root,v1).status,'待继续整改');
  assert.throws(()=>acceptMockReceipt(root,receipt(1)));
  const invalid=receipt(2);invalid.answers[0].fixVersion='mock-1';assert.throws(()=>acceptMockReceipt(root,invalid));
  const wrongPlan=structuredClone(plan);wrongPlan.cases[1].checks[0].expected=30;assert.throws(()=>freezePlan(root,wrongPlan));
  const v2=receipt(2);assert.equal(acceptMockReceipt(root,v2).status,'已关闭（本地模拟）');
  assert.equal(acceptMockReceipt(root,v2).status,currentTicket(root,id).status);
  assert.equal(currentTicket(root,id).history.length,2);
  assert.throws(()=>acceptMockReceipt(root,receipt(3)));
});
