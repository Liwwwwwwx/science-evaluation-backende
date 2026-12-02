const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScoringService, packInput } = require('../src/scoring/service');
const { evidence, passages } = require('../src/scoring/evidence');

const rubric = { requirements: [{ requirement: '核验末尾结论', critical: true }], visualAidsApplicable: false, visualAidsReason: '无需图表' };

test('长 Mission 正文、团队输出与结构化结果的末尾进入两位评委输入，并可引用原文', async () => {
  const answer = '答'.repeat(75000) + '正文末尾';
  const teamOutput = '团队输出'.repeat(6000) + '团队末尾';
  const tail = '快照末尾证据'.repeat(30);
  const job = { serviceKey: 'mission-material', question: '核验完整任务结果的末尾结论', answer, run: { status: 'done', details: {
    displayEvents: [{ type: 'display.team_output', phase: 'end', event_id: 'team-1', team: { name: '材料团队' }, content: teamOutput }],
    result: { report: '结'.repeat(120000) + '结果末尾' }, snapshot: { ok: true, data: { report: '数'.repeat(80000) + tail } },
  } } };
  const prompts = [];
  const clients = Object.fromEntries(['deepSeekScore', 'qwenScore'].map(key => [key, { model: key, isConfigured: () => true, callJson: async prompt => {
    if (prompt.startsWith('仅根据题目')) return rubric;
    const input = JSON.parse(prompt.slice(prompt.indexOf('待评数据：') + '待评数据：'.length));
    prompts.push(input);
    const answerText = input.passages.filter(part => part.source === 'answer').map(part => part.text).join('');
    const structuredText = input.passages.filter(part => part.source === 'structured').map(part => part.text).join('');
    assert.ok(answerText.includes('正文末尾'));
    assert.ok(answerText.includes('团队末尾'));
    assert.ok(structuredText.includes('结果末尾'));
    assert.ok(structuredText.includes(tail));
    const last = input.passages.find(part => part.source === 'structured' && part.text.includes('快照末尾证据'));
    assert.ok(last);
    return { dimensions: Object.fromEntries(['readability', 'professionalism', 'visualAids'].map(name => [name, { score: name === 'visualAids' ? null : 80, note: '依据完整结果' }])),
      requirements: [{ id: 'R1', status: 'met', evidence: [last.id], note: '已核验末尾' }], comment: '已读取完整输入', suggestions: ['继续保留证据'] };
  } }]));
  const result = await createScoringService({ clients }).score(job);
  assert.equal(prompts.length, 6);
  assert.equal(result.scoring.inputVersion, 'run-artifacts-v4');
  for (const key of ['deepSeekScore', 'qwenScore']) {
    const score = result.scores[key];
    assert.equal(score.status, 'ready');
    assert.equal(score.quality.source.truncated, false);
    assert.ok(score.quality.source.answerChars > 60000);
    assert.ok(score.quality.source.structuredChars > 30000);
    assert.match(score.quality.taskCompletion.requirements[0].evidence, /快照末尾证据/);
  }
});

test('正文和合计预算边界、原记录截断及 Unicode 截断均保留不完整标记', () => {
  const exact = packInput({ answer: '答'.repeat(300000), run: { details: { result: { text: '结'.repeat(1000) } } } });
  assert.equal(exact.truncated, false);
  assert.throws(() => packInput({ answer: '答'.repeat(299999) + '🧪末尾' }), /完整保留最终答案/);
  const overTotal = packInput({ answer: '答'.repeat(200000), run: { details: { result: { text: '结'.repeat(400000) + '结构化尾部' } } } });
  assert.equal(overTotal.answer.length + overTotal.structured.length, 600000);
  assert.equal(overTotal.truncated, true);
  assert.ok(!overTotal.structured.includes('结构化尾部'));
  assert.equal(packInput({ answer: '正文', answerTruncated: true }).truncated, true);
  assert.equal(packInput({ answer: '正文', run: { details: { truncated: true } } }).truncated, true);
});

test('敏感内容脱敏引起长度变化时不误报截断', () => {
  const value = 'token=abcdefghijklmnopqrstuvwxyz0123456789';
  const input = packInput({ answer: `前文 ${value} 后文` });
  assert.equal(input.truncated, false);
  assert.ok(!input.answer.includes(value));
  assert.ok(input.answer.includes('后文'));
});

test('大量短行保持原文与证据偏移，不让片段数量随行数膨胀', () => {
  const answer = '内容\n'.repeat(40000) + '末尾证据';
  const input = { answer, structured: '', process: { messages: [] } };
  const parts = passages(input).filter(part => part.source === 'answer');
  assert.equal(parts.map(part => part.text).join(''), answer);
  assert.ok(parts.length <= Math.ceil(answer.length / 299));
  const last = parts.at(-1);
  assert.match(evidence([last.id], input).text, /末尾证据/);
});

test('超大服务快照只保留关键字段摘要，不把完整输入误判为截断', () => {
  const job = { answer: '正文'.repeat(1000), run: { status: 'done', details: { snapshot: { ok: true, data: {
    status: 'done', user_conclusion: '最终结论', requirement_assessment: { ok: true },
    all_candidates: Array.from({ length: 20 }, (_, index) => ({ id: `c${index}`, blob: 'x'.repeat(50000) })),
    review_delivery: { blob: 'y'.repeat(300000) },
  } } } } };
  const input = packInput(job);
  assert.equal(input.truncated, false);
  assert.equal(input.snapshotSummarized, true);
  assert.ok(input.structured.length < 600000);
  const parsed = JSON.parse(input.structured);
  assert.match(JSON.stringify(parsed.snapshot), /最终结论/);
  assert.ok(parsed.snapshot.data.all_candidates._summary);
  assert.ok(parsed.snapshot.data._summarizedFields.includes('review_delivery'));
});

test('日志中的伪标题与截断的思考块不会吞掉末尾完整答案或解除范围核验限制', () => {
  const { completeScope } = require('../src/scoring/evidence');
  const noise = '```md\n### 最终总结\n示例\n```\n<think>\n最终答案：隐藏\n' + '隐'.repeat(310000) + '</think>\n';
  const final = '### 最终总结\n降温估算为 36℃。\n' + '物理验证步骤🧪'.repeat(8000) + '独立观测为 28℃。';
  const packed = packInput({ answer: noise + final });
  assert.equal(packed.contextCompacted, true);
  assert.equal(packed.truncated, false);
  assert.equal(completeScope(packed, 'output'), false);
  const refs = passages(packed).filter(p => p.source === 'answer' && Number(p.id.split(':')[1]) >= packed.finalAnswerStart);
  assert.equal(refs.map(p => p.text).join(''), final);
  assert.equal(evidence([refs.at(-1).id], packed).valid, true);
});

test('正文预算不足时保留每张最终卡及跨总预算的结构化答案，过长最终卡明确报错', () => {
  const details = { displayEvents: [
    { type: 'display.final_answer', phase: 'end', content: '第一份完整报告' },
    { type: 'display.team_output', phase: 'end', content: '长'.repeat(320000) },
    { type: 'display.final_answer', phase: 'exit', content: '第二份完整报告🧪' },
  ], result: { log: '噪'.repeat(600000), answer: '结构化结束语' } };
  const input = packInput({ answer: '过程', run: { details } });
  const visible = passages(input).filter(p => p.source === 'answer').map(p => p.text).join('');
  for (const text of ['第一份完整报告', '第二份完整报告🧪', '结构化结束语']) assert.ok(visible.includes(text));
  assert.equal(input.truncated, true); // 结构化来源本身仍有省略
  details.displayEvents[0].content = '过'.repeat(300001);
  assert.throws(() => packInput({ run: { details } }), /完整保留最终答案/);
});

test('Markdown 机检在取样边界停止时不会将代码围栏误判为原文未闭合', async () => {
  const { checkMarkdown } = require('../src/scoring/markdown');
  const check = await checkMarkdown('```text\n' + '内'.repeat(130000) + '\n```');
  assert.equal(check.coverage, 'partial');
  assert.ok(!check.issues.some(i => i.id === 'FENCE_OPEN'));
});

test('只有结构化数据超限时，仍完整保留放得下的正文和最终答复', () => {
  const body = '条件'.repeat(22000);
  const result = { log: '长'.repeat(600000), answer: '模型的最终答复。' };
  const packed = packInput({ answer: body, run: { details: { result } } });
  assert.ok(packed.answer.startsWith(body));
  assert.ok(packed.answer.endsWith(result.answer));
  assert.equal(packed.contextCompacted, false);
  assert.equal(packed.truncated, true);
});

test('长运行保留前中后段不同的实测与错误，去重内容且逐条引用原文', () => {
  const code = '```python\n' + 'x = 42\n'.repeat(47000) + '```\n';
  const error = '```error\n第八轮校验失败：未写入模型。\n```';
  const hidden = '<think>这段不可用作证据。</think>\n';
  const body = ['初始条件与关键公式', hidden, code, '```result\n温降 -1142 ℃\n```', error,
    '中段消融对照', error, '末轮实验仍未完成', '### 最终总结\n估算 36℃，需要独立验证。'].join('\n\n');
  const input = packInput({ answer: body });
  const evidenceParts = passages(input).filter(p => p.source === 'answer');
  const visible = evidenceParts.map(p => p.text).join('');
  for (const expected of ['初始条件与关键公式','温降 -1142 ℃','中段消融对照','末轮实验仍未完成','估算 36℃']) assert.ok(visible.includes(expected));
  assert.equal(visible.match(/第八轮校验失败/g).length, 1);
  assert.ok(!visible.includes('这段不可用作证据'));
  assert.ok(input.finalAnswerStart <= 120000);
  assert.ok(evidenceParts.every(p => body.includes(p.text)), '每条证据均为连续原文');
});
