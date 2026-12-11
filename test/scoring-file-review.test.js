const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildFileReview, withRunFileReview } = require('../src/scoring/file-review');
const { readScoringAttachments } = require('../src/scoring/attachments');
const coverage = files => ({ files });

test('已发现退化面同时显示缺陷和未验证范围，不把 closed=false 误报为孔洞', () => {
  const review = buildFileReview(coverage([{ id: 'attachment:12', filename: '头盔.stl', round: 3, state: 'geometry_unverified', geometryInspection: {
    format: 'stl', status: 'geometry_unverified', triangles: 98994, topology: { closed: false, orientationConsistent: false, degenerateTriangles: 4, nonFiniteValues: 0 },
  } }]));
  assert.equal(review.files[0].status, 'defective');
  assert.equal(review.files[0].issues[0].count, 4);
  assert.equal(review.files[0].round, 3);
  assert.equal(review.files[0].issues.length, 1);
  assert.match(review.files[0].summary, /4 个退化三角面/);
  assert.ok(review.files[0].limitations.some(item => item.includes('打印')));
  assert.match(review.summary, /文件有缺陷 1 份/);
});

test('读取失败、未支持、解析资源限制和基础检查各自分类，不宣称正常文本已经验证正确', () => {
  const review = buildFileReview(coverage([
    { filename: 'a.md', state: 'blocked' }, { filename: 'b.json', state: 'unreadable', reason: '文件链接已失效' },
    { filename: 'c.zip', state: 'unsupported' }, { filename: 'd.glb', state: 'partial', geometryInspection: { status: 'partial', vertexCount: 3 } },
    { filename: 'e.stl', state: 'geometry_unverified', geometryInspection: { status: 'geometry_unverified', reason: '三角面数量超过解析保护上限' } },
    { filename: 'f.md', state: 'included' },
    { filename: 'g.stl', state: 'geometry_unverified', geometryInspection: { status: 'geometry_unverified', reason: 'STL 结构无效，未能可靠识别完整的 facet/loop/vertex 结构' } },
  ]));
  assert.deepEqual(review.counts, { defective: 0, unreadable: 3, unverified: 3, readable: 1 });
  assert.match(review.files[1].summary, /链接已失效/);
  assert.match(review.files[2].summary, /不支持/);
  assert.match(review.files[3].summary, /基础几何检查/);
  assert.match(review.files[5].summary, /内容正确性以评委判断为准/);
});

test('未记录检查不补造结论，异常诊断进行脱敏', () => {
  assert.equal(buildFileReview(null), undefined);
  assert.equal(buildFileReview({ files: [] }), undefined);
  const review = buildFileReview(coverage([{ state: 'unreadable', reason: 'token=secret-value', filename: 'x.md' }, { state: 'unknown' }]));
  assert.doesNotMatch(JSON.stringify(review), /secret-value/);
  assert.equal(review.files[1].status, 'unverified');
  assert.match(review.files[1].summary, /未保存/);
});

test('历史首轮及多轮 GET 投影不修改输入、原分数或原始评委结论', () => {
  const score = { status: 'ready', quality: { total: 75, fixedReview: { checks: [{ id: 'B06', note: '原始判断' }] }, source: { attachmentCoverage: coverage([{ state: 'blocked', filename: 'x.md' }]) } } };
  const original = { scores: { deepSeekScore: score }, run: { conversation: { scores: { qwenScore: score } } } };
  const saved = JSON.stringify(original);
  const view = withRunFileReview(original);
  assert.equal(JSON.stringify(original), saved);
  for (const current of [view.scores.deepSeekScore, view.run.conversation.scores.qwenScore]) {
    assert.equal(current.quality.total, 75);
    assert.equal(current.quality.fixedReview.checks[0].note, '原始判断');
    assert.equal(current.quality.fileReview.files[0].status, 'unreadable');
  }
});

const job = type => ({ nativeRunId: 'task-1', serviceKey: 'alpha-rsi', run: { status: 'done', serviceAddress: 'https://files.example.test/start', details: { artifacts: [{ name: `file.${type}`, url: `https://files.example.test/alloy/tasks/task-1/assets/file.${type}` }] } } });
test('附件失败保存可行动原因，不透出原异常中的地址或凭据', async () => {
  for (const [code, expected] of [['ARTIFACT_LINK_EXPIRED', '链接已失效'], ['ARTIFACT_NOT_FOUND', '无法从存储中找到'], ['OTHER_ERROR', '下载失败']]) {
    const result = await readScoringAttachments(job('md'), { includeFixedReviewFiles: true, redact: value => value,
      readArtifact: async () => { throw Object.assign(new Error('https://private.invalid/?token=secret-value'), { code }); } });
    assert.match(result.attachmentCoverage.files[0].reason, new RegExp(expected));
    assert.doesNotMatch(JSON.stringify(result), /secret-value|private.invalid/);
  }
});

test('JSON解析失败与网页回包单独说明；取消仍终止评分', async () => {
  const malformed = await readScoringAttachments(job('json'), { includeFixedReviewFiles: true, redact: value => value, readArtifact: async () => ({ body: Buffer.from('{bad') }) });
  assert.equal(malformed.attachmentCoverage.files[0].reasonCode, 'CONTENT_PARSE_FAILED');
  const html = await readScoringAttachments(job('md'), { includeFixedReviewFiles: true, redact: value => value, readArtifact: async () => ({ body: Buffer.from('<html>sign in</html>') }) });
  assert.equal(html.attachmentCoverage.files[0].reasonCode, 'UNEXPECTED_CONTENT');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(readScoringAttachments(job('md'), { includeFixedReviewFiles: true, redact: value => value, signal: controller.signal }), { name: 'AbortError' });
});
