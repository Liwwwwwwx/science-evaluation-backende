const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScoringService, packInput } = require('../src/scoring/service');
const { createSingleRunDeepSeekClient } = require('../src/scoring/clients');
const { passages } = require('../src/scoring/evidence');
const { getRunArtifactUrl } = require('../src/runs/artifacts');

test('单题保留全部页面正文，只投影终态验收字段', () => {
  const long = '正文'.repeat(160000);
  const first = '首条正文\n\n';
  const job = { answer: first + long + '尾部不能丢', run: { details: {
    productMessages: [{ textStart: 0, eventStart: 0 }, { textStart: first.length, eventStart: 2 }],
    displayEvents: [
      { type: 'display.team_output', phase: 'end', content: '<think>内部思考</think>团队正文', text_offset: first.length },
      { type: 'display.final_answer', phase: 'end', content: '首条总结' },
      { type: 'display.process.step', content: '界面步骤' },
      { type: 'display.final_answer', phase: 'end', content: '末条总结' },
    ],
    result: { status: 'completed', metrics: { massGrams: 430 }, answer: '重复正文', taskid: 'raw-task-id' },
    snapshot: { data: { verification: { safetyPassed: true }, history: ['内部快照'] } },
    protocolFrames: [{ type: 'trace', data: '内部诊断' }],
  } } };
  const packed = packInput(job, { single: true });
  assert.equal(packed.truncated, false);
  assert.ok(packed.answer.length > 300000);
  assert.equal(passages(packed).filter(p => p.source === 'answer').map(p => p.text).join(''), packed.answer);
  assert.match(packed.answer, /首条正文[\s\S]*团队正文[\s\S]*首条总结[\s\S]*尾部不能丢[\s\S]*末条总结/);
  assert.doesNotMatch(packed.answer, /内部思考|界面步骤/);
  assert.deepEqual(JSON.parse(packed.structured), { result: { status: 'completed', metrics: { massGrams: 430 } }, snapshot: { verification: { safetyPassed: true } } });
});

test('单题两位评委收到同一张图的 URL 和所需文件证据，多轮沿用原请求', async () => {
  const base = 'https://files.example.test';
  const names = ['results.csv', 'background.md', 'chart.png', 'same-chart.png'];
  const artifacts = names.map(name => ({ name, url: `${base}/files/${name}` }));
  const job = { origin: 'manual', serviceKey: 'mission-material', question: '请核对 results.csv 里的重量和交付图。', answer: '头盔最大质量为 430 g。',
    run: { status: 'done', serviceAddress: base, details: { artifacts } } };
  const read = [];
  const sent = [];
  const png = Buffer.from('89504e470d0a1a0a0011', 'hex');
  function model(name) {
    return { model: name, supportsImages: true, isConfigured: () => true, async callJson(prompt, options) {
      if (options.usageContext.stage === 'rubric') return {
        requirements: [{ requirement: '核对 results.csv 中的重量和交付图', critical: true }],
        visualAidsApplicable: true, visualAidsReason: '需要交付图', requiresImages: true,
      };
      const data = JSON.parse(prompt.split('\n').find(line => line.startsWith('待评数据：')).slice('待评数据：'.length));
      sent.push({ name, data, images: options.images });
      return {
        requirements: [{ id: 'R1', status: 'met', evidence: ['attachment:1:0', 'image:1'] }],
        dimensions: Object.fromEntries(['readability', 'professionalism', 'visualAids'].map(id => [id, { score: 83, note: '结果清楚' }])),
        comment: '有表和图', suggestions: [],
      };
    } };
  }
  const service = createScoringService({ clients: { deepSeekScore: model('deepseek-chat'), qwenScore: model('qwen3.8-flash') }, singleDeepSeekClient: model('deepseek-flash'),
    async readArtifact(run, index) {
      const { name } = run.run.details.artifacts[index];
      read.push(name);
      return { body: name.endsWith('.png') ? png : Buffer.from(name === 'results.csv' ? 'id,mass\nA,430' : '背景说明'), filename: name };
    },
    imageLoader: async () => [{ id: 'image:1', dataUrl: 'data:image/png;base64,AA==' }, { id: 'image:2', dataUrl: 'data:image/png;base64,AA==' }],
  });
  assert.equal(service.pending(job).deepSeekScore.model, 'deepseek-flash');
  const result = await service.score(job);
  assert.equal(result.scoring.inputVersion, 'single-run-links-v1');
  assert.equal(result.scores.deepSeekScore.status, 'ready');
  assert.deepEqual(read.sort(), ['chart.png', 'results.csv', 'same-chart.png']);
  assert.equal(sent.length, 6);
  assert.deepEqual(new Set(sent.map(request => request.name)), new Set(['deepseek-flash', 'qwen3.8-flash']));
  for (const request of sent) {
    assert.deepEqual(request.data.artifactLinks.map(file => file.url), artifacts.map(file => file.url));
    assert.deepEqual(request.data.attachments.map(file => file.id), ['attachment:1']);
    assert.equal(request.data.imageCoverage.duplicates, 1);
    assert.equal(request.data.truncated, false);
    assert.equal(request.images.length, 1);
    assert.equal(request.images[0].url, artifacts[2].url);
    assert.equal(request.images[0].dataUrl, undefined);
  }
  sent.length = 0;
  assert.equal(service.pending(job, null, { conversation: true }).deepSeekScore.model, 'deepseek-chat');
  const conversation = await service.score(job, undefined, { conversation: true });
  assert.equal(conversation.scoring.inputVersion, 'run-artifacts-v4');
  assert.equal(conversation.scores.deepSeekScore.model, 'deepseek-chat');
  assert.equal(sent[0].data.artifactLinks, undefined);
  assert.ok(sent.every(request => request.images.length === 2 && request.images[0].dataUrl.startsWith('data:')));
});

test('Flash 客户端以地址发送图像并保留非思考评分模式', async t => {
  t.mock.method(global, 'fetch', async (_, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'deepseek-flash');
    assert.deepEqual(body.thinking, { type: 'disabled' });
    assert.deepEqual(body.messages[1].content.at(-1), { type: 'image_url', image_url: { url: 'https://files.example.test/chart.png' } });
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] }));
  });
  const client = createSingleRunDeepSeekClient({ EVALUATION_DEEPSEEK_API_KEY: 'test-only' });
  assert.deepEqual(await client.callJson('核对结果', { images: [{ id: 'image:1', url: 'https://files.example.test/chart.png' }] }), { ok: true });
});

test('单题续期保留文件版本，并拒绝来自不同任务的地址', async () => {
  const host = 'https://www.science42.tech';
  const taskId = 'eval_9ad838cf-6a57-4879-80c3-0139ad965a32';
  const bucket = 'jupyterfile-science-evaluation';
  const storageKey = `agent_outputs/${taskId}/chart.png`;
  const originUrl = `${host}/minio/${bucket}/${storageKey}`;
  const expiring = `${originUrl}?versionId=first&Signature=test&Expires=${Math.floor(Date.now() / 1000) + 60}`;
  const job = { nativeRunId: taskId, serviceKey: 'alpha-web-material', run: { details: {
    productSession: { userId: 'fixture', taskId }, artifacts: [{ name: 'chart.png', url: expiring, source: 'alpha_product', taskid: taskId, bucket, storage_key: storageKey }],
  } } };
  const renew = await getRunArtifactUrl(job, 0, { refreshProductArtifact: async (url, owner) => {
    assert.equal(url, expiring);
    assert.equal(owner, 'fixture');
    return `${originUrl}?versionId=first&Signature=renewed`;
  } });
  assert.equal(new URL(renew).searchParams.get('versionId'), 'first');
  await assert.rejects(getRunArtifactUrl(job, 0, { refreshProductArtifact: async () => `${originUrl}?versionId=second` }), { code: 'ARTIFACT_LINK_EXPIRED' });
  await assert.rejects(getRunArtifactUrl(job, 0, { refreshProductArtifact: async () => expiring.replace(taskId, 'another-task') }), { code: 'ARTIFACT_LINK_EXPIRED' });
});
