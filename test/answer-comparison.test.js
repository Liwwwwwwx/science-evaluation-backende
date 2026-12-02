const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createAnswerComparison } = require('../src/runs/answer-comparison');
const { createJudgeClient } = require('../src/scoring/clients');

test('回答角色收到原题，不继承评分员提示或 JSON 输出格式', async () => {
  let input;
  const client = createJudgeClient({ apiKey: 'test', baseUrl: 'https://model.invalid', model: 'fake',
    fetch: async (_, request) => {
      input = JSON.parse(request.body);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '我的独立回答' } }] });
    } });
  assert.equal(await client.answer('同一份原题'), '我的独立回答');
  assert.equal(input.messages[1].content, '同一份原题');
  assert.equal(input.response_format, undefined);
  assert.doesNotMatch(input.messages[0].content, /评审员/);
});

test('同题对比按需触发，续跑只补缺失回答，三份文本共用评分清单并保留三轮', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-comparison-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const id = randomUUID(), question = '请比较双层板的热流密度';
  const run = { runId: id, status: 'done', question, answer: '正在处理', run: { details: {
    displayEvents: [{ type: 'display.final_answer', phase: 'end', content: '产品已给出热流密度' }] } } };
  const keys = ['deepSeekScore','qwenScore'], calls = [], graded = [];
  let failQwen = true;
  const clients = Object.fromEntries(keys.map(key => [key, {
    model: key, isConfigured: () => true, answer: async q => {
      assert.equal(q, question); calls.push(key); if (key === 'qwenScore' && failQwen) throw Error('测试失败');
      return key + '的回答';
    },
  }]));
  const rubric = { requirements: [{ requirement: '预测热流密度' }] };
  const scoreService = () => ({ score: async input => {
    assert.equal(input.question, question);
    if (graded.length) assert.deepEqual(input.run.scoring.rubric, rubric);
    graded.push(input.answer);
    return { scoring: { rubric }, scores: Object.fromEntries(keys.map(key => [key, {
      model: key, status: 'ready', medianRound: 2, quality: { total: 85, comment: '说明依据',
        taskCompletion: { requirements: [{ id: 'R1', requirement: '预测热流密度', status: 'met', note: '给出结果', evidence: input.answer }] },
        dimensions: { professional: { label: '专业性', applicable: true, score: 80, note: '可复算' } },
        suggestions: ['补充单位'],
      }, rounds: [84,85,86].map(total => ({ quality: { total } })),
    }])) };
  } });
  const create = () => createAnswerComparison({ directory, clients, scoreService });
  const service = create();
  async function waitFor(status) {
    for (let n = 0; n < 60; n++) {
      const value = service.get(id);
      if (value.status === status) return value;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('缺少状态 ' + status);
  }
  assert.equal(service.get(id).status, 'idle');
  assert.throws(() => service.start({ ...run, status: 'running' }), { status: 409 });
  assert.throws(() => service.start({ ...run, run: { outputClearedAt: '已清除' } }), { status: 409 });
  assert.deepEqual(calls, []);
  service.start(run); service.start(run);
  await waitFor('failed'); assert.deepEqual(calls, keys);
  failQwen = false; service.start(run);
  const value = await waitFor('done');
  assert.deepEqual(calls, [...keys, 'qwenScore']);
  assert.equal(graded[0], '产品已给出热流密度'); assert.equal(graded.length, 3);
  assert.deepEqual(value.rubric, ['预测热流密度']);
  assert.deepEqual(value.rows[0].judges.deepSeekScore.rounds, [84,85,86]);
  for (const row of value.rows) for (const key of keys) {
    const judge = row.judges[key];
    assert.equal(judge.requirements[0].evidence, row.answer);
    assert.equal(judge.medianRound, 2);
    assert.equal(judge.dimensions[0].score, 80);
    assert.deepEqual(judge.suggestions, ['补充单位']);
  }
  assert.deepEqual(create().start(run), value);
});
