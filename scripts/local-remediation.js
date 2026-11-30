// node scripts/local-remediation.js <本地记录目录> from-run|plan|run-version|receive|show <计划文件|模拟回执文件|整单号>
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const { openFromScores, freezePlan, acceptMockReceipt, currentTicket } = require('../src/remediation/local');
const [root, action, input, mockFile] = process.argv.slice(2);
if (!root || !input) throw new Error('需要本地记录目录、动作和输入');
const handlers = {
  'from-run': () => {
    const run = JSON.parse(fs.readFileSync(input));
    return openFromScores(root,run,run.run.scoring,run.scores);
  },
  plan: () => freezePlan(root, JSON.parse(fs.readFileSync(input))),
  'run-version': () => {
    const version = JSON.parse(fs.readFileSync(input));
    const service = JSON.parse(fs.readFileSync(mockFile));
    assert.match(version.issueId, /^FIX-[a-f0-9]{16}$/);
    for (const key of ['issueId','fixVersion','service']) assert.equal(service[key],version[key]);
    const plan = JSON.parse(fs.readFileSync(path.join(root,version.issueId,'plan.json')));
    // 模拟服务按题目与版本提供回答，不接收验收预期，也不提供通过标记。
    const answers = plan.cases.map(({kind,question}) => {
      const questionHash = createHash('sha256').update(question).digest('hex');
      const matches = service.answers.filter(a=>a.kind === kind && a.questionHash === questionHash);
      assert.equal(matches.length,1,'该版模拟服务必须能唯一回答复测题');
      return matches[0];
    });
    return acceptMockReceipt(root,{...version,answers});
  },
  receive: () => acceptMockReceipt(root, JSON.parse(fs.readFileSync(input))),
  show: () => currentTicket(root,input),
};
if (!Object.hasOwn(handlers,action)) throw new Error('支持 from-run、plan、run-version、receive、show');
console.log(JSON.stringify(handlers[action](), null, 2));
