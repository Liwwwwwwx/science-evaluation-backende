const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inspectGeometry } = require('../src/scoring/geometry-inspection');
const { readScoringAttachments } = require('../src/scoring/attachments');

function binaryStl() {
  const body = Buffer.alloc(84 + 50);
  body.write('fixture triangle', 0, 'ascii'); body.writeUInt32LE(1, 80);
  body.writeFloatLE(0, 96); body.writeFloatLE(0, 100); body.writeFloatLE(0, 104);
  body.writeFloatLE(1, 108); body.writeFloatLE(0, 112); body.writeFloatLE(0, 116);
  body.writeFloatLE(0, 120); body.writeFloatLE(1, 124); body.writeFloatLE(0, 128);
  return body;
}

function glbFixture({ node = { mesh: 0 }, min = [0, 0, 0], max = [1, 1, 0], indexValue = 2 } = {}) {
  const bin = Buffer.alloc(42);
  for (const [offset, values] of [[0, [0, 0, 0]], [12, [1, 0, 0]], [24, [0, 1, 0]]]) values.forEach((v, i) => bin.writeFloatLE(v, offset + i * 4));
  bin.writeUInt16LE(0, 36); bin.writeUInt16LE(1, 38); bin.writeUInt16LE(indexValue, 40);
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, scenes: [{ nodes: [0] }], nodes: [node], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], buffers: [{ byteLength: bin.length }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min, max }, { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }] }));
  const aligned = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 0x20)]);
  const chunk = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32LE(data.length, 0); h.writeUInt32LE(type, 4); return Buffer.concat([h, data]); };
  const jsonChunk = chunk(0x4e4f534a, aligned); const binChunk = chunk(0x004e4942, bin); const out = Buffer.alloc(12); out.writeUInt32LE(0x46546c67, 0); out.writeUInt32LE(2, 4); out.writeUInt32LE(12 + jsonChunk.length + binChunk.length, 8); return Buffer.concat([out, jsonChunk, binChunk]);
}

test('STL 基础解析返回边界和三角面，并且非封闭网格不臆造体积', async () => {
  const result = await inspectGeometry(binaryStl(), 'stl');
  assert.equal(result.status, 'partial'); assert.equal(result.reportKind, 'geometry_basic'); assert.equal(result.source, 'programmatic_geometry_inspection'); assert.equal(result.units, null);
  assert.equal(result.triangles, 1); assert.equal(result.topology.closed, false); assert.equal(result.topology.volumeReported, false);
  assert.deepEqual(result.localBounds, { min: [0, 0, 0], max: [1, 1, 0], size: [1, 1, 0] });
});

test('GLB 基础解析读取节点、网格、顶点、三角面和边界', async () => {
  const result = await inspectGeometry(glbFixture(), 'glb');
  assert.equal(result.status, 'partial'); assert.equal(result.version, 2); assert.equal(result.meshes, 1); assert.equal(result.vertexCount, 3); assert.equal(result.triangleCount, 1);
  assert.deepEqual(result.localBounds, { min: [0, 0, 0], max: [1, 1, 0], size: [1, 1, 0] }); assert.deepEqual(result.worldBounds, result.localBounds);
});

test('GLB 包围盒读取实际 BIN，应用节点平移，不采信伪造 accessor.min/max', async () => {
  const result = await inspectGeometry(glbFixture({ node: { mesh: 0, translation: [10, 20, 30] }, min: [100, 100, 100], max: [200, 200, 200] }), 'glb');
  assert.equal(result.status, 'partial'); assert.deepEqual(result.localBounds, { min: [0, 0, 0], max: [1, 1, 0], size: [1, 1, 0] });
  assert.deepEqual(result.worldBounds, { min: [10, 20, 30], max: [11, 21, 30], size: [1, 1, 0] }); assert.equal(result.nodeTransformsApplied, true);
});

test('GLB 旋转场景包围盒基于真实顶点，不用局部 AABB 八角近似', async () => {
  const result = await inspectGeometry(glbFixture({ node: { mesh: 0, rotation: [0, 0, 0.3826834324, 0.9238795325] } }), 'glb');
  assert.equal(result.nodeTransformsApplied, true); assert.deepEqual(result.worldBounds, { min: [-0.707107, 0, 0], max: [0.707107, 0.707107, 0], size: [1.414214, 0.707107, 0] });
});

test('畸形 GLB 索引、STL 非有限值和 ASCII 结构错误均不标为已核验', async () => {
  const badGlb = await inspectGeometry(glbFixture({ indexValue: 99 }), 'glb'); assert.equal(badGlb.status, 'geometry_unverified'); assert.match(badGlb.reason, /索引/);
  const badStlBody = binaryStl(); badStlBody.writeFloatLE(Number.NaN, 96); const badStl = await inspectGeometry(badStlBody, 'stl'); assert.equal(badStl.status, 'geometry_unverified'); assert.equal(badStl.topology.nonFiniteValues, 1);
  const badAscii = await inspectGeometry(Buffer.from('solid broken\nvertex 0 0 0\nendsolid broken\n'), 'stl'); assert.equal(badAscii.status, 'geometry_unverified');
});

test('取消几何解析会向上抛出取消信号，不把文件伪装成未核验结果继续评分', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(inspectGeometry(glbFixture(), 'glb', { signal: controller.signal }), error => error?.name === 'AbortError');
});

test('STEP 解析线程可生成基础几何报告，不能把实体头信息当作几何通过', async () => {
  const result = await inspectGeometry(Buffer.from('ISO-10303-21;\n#1=PRODUCT(\'fixture\',\'fixture\',\'fixture\',());\nEND-ISO-10303-21;'), 'step');
  assert.equal(result.status, 'geometry_unverified'); assert.match(result.reason, /OpenCascade/);
});

test('几何文件纳入附件覆盖，解析失败的 STEP 保留未核验状态', async () => {
  const base = 'https://files.example.test'; const files = [{ name: 'mesh.stl', url: `${base}/alloy/tasks/task-1/assets/mesh.stl` }, { name: 'model.step', url: `${base}/alloy/tasks/task-1/assets/model.step` }];
  const job = { nativeRunId: 'task-1', run: { status: 'done', serviceAddress: `${base}/start`, details: { artifacts: files } }, serviceKey: 'alpha-rsi' };
  const result = await readScoringAttachments(job, { includeFixedReviewFiles: true, redact: value => value,
    readArtifact: async (_run, index) => ({ body: index === 0 ? binaryStl() : Buffer.from('ISO-10303-21;\n#1=PRODUCT(\'fixture\',\'fixture\',\'fixture\',());') }) });
  assert.deepEqual(result.attachmentCoverage.files.map(file => file.state), ['partial', 'geometry_unverified']);
  assert.match(result.attachments[0].text, /triangles/); assert.match(result.attachments[1].text, /OpenCascade/);
});
