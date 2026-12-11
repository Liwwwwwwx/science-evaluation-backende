const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { createHash } = require('node:crypto');
const { prepareScoringImage } = require('../src/scoring/image-preview');
const { readRunImageUrls, discoverRunImages } = require('../src/scoring/images');
const { createJudgeClient } = require('../src/scoring/clients');
const { createScoringService } = require('../src/scoring/service');
const { aggregateJudgeRounds } = require('../src/scoring/three-rounds');
const { scoringFailure } = require('../src/scoring/errors');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const pixels = (width, height) => sharp({ create: { width, height, channels: 4, background: { r: 20, g: 60, b: 90, alpha: 0.5 } } }).png().toBuffer();

test('长边超过 4096 才等比缩小，保留透明度和原图字节，刚好边界不改', async () => {
  for (const [width, height] of [[4771, 2694], [1000, 5000]]) {
    const body = await pixels(width, height); const before = digest(body);
    const result = await prepareScoringImage(body);
    const preview = Buffer.from(result.dataUrl.split(',')[1], 'base64');
    const metadata = await sharp(preview).metadata();
    assert.equal(Math.max(metadata.width, metadata.height), 4096);
    assert.ok(Math.abs(metadata.width / metadata.height - width / height) < 0.002);
    assert.equal(metadata.hasAlpha, true);
    assert.equal(result.preview.originalWidth, width); assert.equal(result.preview.originalHeight, height);
    assert.equal(digest(body), before); assert.notEqual(result.preview.sha256, before);
  }
  assert.equal(await prepareScoringImage(await pixels(4096, 100)), null);
  assert.equal(await prepareScoringImage(await pixels(200, 100)), null);
});

test('损坏图片、解码保护和取消均明确终止，不悄悄发送原始超大图片', async () => {
  await assert.rejects(prepareScoringImage(Buffer.from('not an image')), { code: 'IMAGE_PREPARATION_FAILED' });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(prepareScoringImage(await pixels(12, 12), { signal: controller.signal }), { name: 'AbortError' });
});

test('图片去重仍按原图，缩小副本替换图片输入，原图地址和产物记录保持原样', async () => {
  const large = await pixels(4729, 3270); const small = await pixels(100, 80);
  const job = { serviceKey: 'mission-material', run: { serviceAddress: 'https://files.test', details: { artifacts:
    ['large.png', 'copy.png', 'small.png'].map(name => ({ name, url: `https://files.test/files/${name}` })) } } };
  const before = JSON.stringify(job);
  const result = await readRunImageUrls(job, discoverRunImages(job), {
    resolveArtifactUrl: async (run, index) => run.run.details.artifacts[index].url,
    readArtifact: async (run, index) => ({ filename: run.run.details.artifacts[index].name,
      body: run.run.details.artifacts[index].name === 'small.png' ? small : large }) });
  assert.equal(result.duplicates, 1); assert.equal(result.images.length, 2);
  assert.equal(result.images[0].url, undefined); assert.match(result.images[0].dataUrl, /^data:image\/png;base64,/);
  assert.deepEqual([result.images[0].preview.width, result.images[0].preview.height], [4096, 2832]);
  assert.equal(result.images[0].sha256, digest(large));
  assert.equal(result.images[1].url, 'https://files.test/files/small.png');
  assert.equal(JSON.stringify(job), before);
});

test('API 错误按原因分类，拒绝把签名地址或上游敏感内容写入结果', async () => {
  for (const [status, message, code] of [
    [400, 'The image is too large to process: its width and height must each be at most 4096 pixels.', 'MODEL_IMAGE_DIMENSIONS'],
    [400, 'Failed to download image https://private.test/a?X-Amz-Signature=secret', 'MODEL_IMAGE_FETCH_FAILED'],
    [400, 'maximum context length exceeded', 'MODEL_CONTEXT_EXCEEDED'],
    [401, 'api key secret-invalid', 'MODEL_AUTH_FAILED'],
    [429, 'too many requests', 'MODEL_RATE_LIMIT'],
    [503, 'provider private diagnostics', 'MODEL_SERVICE_UNAVAILABLE'],
    [400, 'unknown field Authorization: Bearer secret', 'MODEL_REQUEST_REJECTED'],
  ]) {
    const client = createJudgeClient({ apiKey: 'not-real', baseUrl: 'https://model.test', model: 'fixture', fetch: async () => new Response(JSON.stringify({ error: { message } }), { status }) });
    await assert.rejects(client.callJson('test'), error => {
      assert.equal(error.code, code); assert.equal(error.httpStatus, status);
      assert.doesNotMatch(JSON.stringify(scoringFailure(error)), /secret|private\.test|Bearer|Authorization/); return true;
    });
  }
});

test('截断输出和请求超时有各自提示', async () => {
  const client = createJudgeClient({ apiKey: 'not-real', baseUrl: 'https://model.test', model: 'fixture', fetch: async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{' } }] })) });
  await assert.rejects(client.callJson('test'), { code: 'MODEL_OUTPUT_LIMIT' });
  assert.equal(scoringFailure(new DOMException('deadline', 'TimeoutError')).errorCode, 'MODEL_TIMEOUT');
});

test('确定性拒绝只发一次，主评分错误保留具体原因', async () => {
  let calls = 0;
  const client = { model: 'fixture', isConfigured: () => true, async callJson(prompt) {
    if (prompt.startsWith('仅根据题目')) return { requirements: [{ requirement: '说明结果', critical: true }], visualAidsApplicable: false, visualAidsReason: '文字' };
    calls++; throw Object.assign(Error('upstream secret'), { code: 'MODEL_IMAGE_DIMENSIONS', httpStatus: 400 });
  } };
  const result = await createScoringService({ clients: { deepSeekScore: client } }).score({ origin: 'manual', question: '说明结果', answer: '结果正文', run: { status: 'done', details: {} } });
  const score = result.scores.deepSeekScore;
  assert.equal(calls, 1); assert.equal(score.status, 'failed'); assert.equal(score.rounds.length, 1);
  assert.equal(score.errorCode, 'MODEL_IMAGE_DIMENSIONS'); assert.match(score.error, /4096/); assert.doesNotMatch(score.error, /secret/);
  const failure = { status: 'failed', model: 'fixture', attempts: 1, error: '评委请求超时，请稍后重评' };
  assert.match(aggregateJudgeRounds([failure, failure, failure]).error, /请求超时/);
});

test('超大 GIF 保留多帧，不把动画静默变成首帧', async () => {
  const width = 4200, pageHeight = 10;
  const raw = Buffer.alloc(width * pageHeight * 2 * 4, 255);
  raw.fill(0, width * pageHeight * 4); // 第二帧与第一帧不同，避免编码器合并。
  const body = await sharp(raw, { raw: { width, height: pageHeight * 2, pageHeight, channels: 4 } }).gif({ delay: [100, 200] }).toBuffer();
  assert.equal((await sharp(body).metadata()).pages, 2);
  const result = await prepareScoringImage(body);
  const output = await sharp(Buffer.from(result.dataUrl.split(',')[1], 'base64')).metadata();
  assert.equal(output.pages, 2); assert.equal(output.width, 4096);
  assert.match(result.dataUrl, /^data:image\/gif/);
});
