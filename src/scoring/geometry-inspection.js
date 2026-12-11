const { once } = require('node:events');
const { Worker } = require('node:worker_threads');
const { createHash } = require('node:crypto');

const MAX_GEOMETRY_BYTES = 32 * 1024 * 1024;
const MAX_TRIANGLES = 300_000;
const MAX_VERTICES = 1_000_000;
const GEOMETRY_TYPES = new Set(['glb', 'gltf', 'stl', 'step', 'stp']);

function finiteBounds() { return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }; }
function addPoint(bounds, x, y, z) {
  if (![x, y, z].every(Number.isFinite)) return false;
  bounds.min[0] = Math.min(bounds.min[0], x); bounds.min[1] = Math.min(bounds.min[1], y); bounds.min[2] = Math.min(bounds.min[2], z);
  bounds.max[0] = Math.max(bounds.max[0], x); bounds.max[1] = Math.max(bounds.max[1], y); bounds.max[2] = Math.max(bounds.max[2], z); return true;
}
function normalizeBounds(bounds) {
  if (!Number.isFinite(bounds.min[0])) return null;
  const min = bounds.min.map(value => Number(value.toFixed(6))); const max = bounds.max.map(value => Number(value.toFixed(6)));
  return { min, max, size: max.map((value, index) => Number((value - min[index]).toFixed(6))) };
}
function geometryReport(format, details, status = 'partial') {
  return { status, reportKind: 'geometry_basic', source: 'programmatic_geometry_inspection', format, units: null,
    inspection: '程序生成的基础几何检查（只读解析，不能单独证明设计符合要求）',
    limitations: ['仅核对报告中列出的基础几何字段', '未判断设计是否满足题目、标准或工程性能要求', '单位未从模型文件可靠推断'], ...details };
}
function vertexKey(point) { return point.map(value => Number(value).toPrecision(12)).join(','); }

function topologyState() { return { edges: new Map(), degenerateTriangles: 0, nonFiniteValues: 0, triangles: 0, bounds: finiteBounds() }; }
function addTriangle(state, tri) {
  state.triangles++;
  if (!tri.every(point => point.every(Number.isFinite))) { state.nonFiniteValues++; return; }
  tri.forEach(point => addPoint(state.bounds, ...point));
  const [a, b, c] = tri; const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]; const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const cross = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
  const scale = Math.max(1, ...tri.flat().map(value => Math.abs(value)));
  if (!cross.every(Number.isFinite) || cross.reduce((sum, value) => sum + value * value, 0) <= 1e-24 * scale * scale) state.degenerateTriangles++;
  const keys = tri.map(vertexKey);
  for (const [from, to] of [[keys[0], keys[1]], [keys[1], keys[2]], [keys[2], keys[0]]]) {
    const edge = [from, to].sort().join('|'); const entry = state.edges.get(edge) || { forward: 0, reverse: 0 };
    if (from < to) entry.forward++; else entry.reverse++; state.edges.set(edge, entry);
  }
}
function finishStl(state, encoding) {
  const edgeCounts = [...state.edges.values()]; const closed = state.triangles > 0 && state.nonFiniteValues === 0 && state.degenerateTriangles === 0 && edgeCounts.length > 0 && edgeCounts.every(edge => edge.forward + edge.reverse === 2);
  const orientationConsistent = closed && edgeCounts.every(edge => edge.forward === 1 && edge.reverse === 1);
  const status = state.nonFiniteValues || state.degenerateTriangles ? 'geometry_unverified' : 'partial';
  return geometryReport('stl', { encoding, triangles: state.triangles, localBounds: normalizeBounds(state.bounds), topology: {
    closed, orientationConsistent, degenerateTriangles: state.degenerateTriangles, nonFiniteValues: state.nonFiniteValues, selfIntersectionChecked: false, volumeReported: false,
  }, reason: state.nonFiniteValues ? '网格含 NaN 或 Infinity，不能据此确认实体几何' : state.degenerateTriangles ? '网格含退化三角面，不能据此确认实体几何' : orientationConsistent ? '基础拓扑通过；未执行自交检查，因此不报告实体体积' : '网格未通过封闭性或方向一致性检查，不能据此确认实体几何' }, status);
}
function parseAsciiStl(body) {
  const text = body.toString('utf8'); const lines = text.split(/\r?\n/); let state = 'start'; let triangle = []; const parsed = topologyState(); let sawSolid = false; let sawEnd = false;
  const number = '[-+]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][-+]?\\d+)?';
  for (const rawLine of lines) {
    const line = rawLine.trim(); if (!line) continue; const lower = line.toLowerCase();
    if (state === 'start') { if (!lower.startsWith('solid')) return null; sawSolid = true; state = 'facetOrEnd'; continue; }
    if (state === 'facetOrEnd') { if (lower.startsWith('endsolid')) { sawEnd = true; state = 'done'; continue; } const facet = new RegExp(`^facet\\s+normal\\s+(${number})\\s+(${number})\\s+(${number})$`, 'i').exec(line); if (!facet) return null; state = 'outer'; continue; }
    if (state === 'outer') { if (lower !== 'outer loop') return null; triangle = []; state = 'vertex'; continue; }
    if (state === 'vertex') { const vertex = new RegExp(`^vertex\\s+(${number})\\s+(${number})\\s+(${number})$`, 'i').exec(line); if (!vertex) return null; triangle.push([Number(vertex[1]), Number(vertex[2]), Number(vertex[3])]); if (triangle.length === 3) state = 'endloop'; continue; }
    if (state === 'endloop') { if (lower !== 'endloop') return null; state = 'endfacet'; continue; }
    if (state === 'endfacet') { if (lower !== 'endfacet') return null; addTriangle(parsed, triangle); if (parsed.triangles > MAX_TRIANGLES) return geometryReport('stl', { reason: '三角面数量超过解析保护上限' }, 'geometry_unverified'); state = 'facetOrEnd'; continue; }
    if (state === 'done') return null;
  }
  return sawSolid && sawEnd && state === 'done' && parsed.triangles > 0 ? finishStl(parsed, 'ascii') : null;
}
function parseBinaryStl(body) {
  if (body.length < 84) return null; const count = body.readUInt32LE(80); const expected = 84 + count * 50;
  if (!count || count > MAX_TRIANGLES || expected !== body.length) return null; const parsed = topologyState();
  for (let offset = 84; offset < body.length; offset += 50) { const tri = []; for (let vertex = 0; vertex < 3; vertex++) { const base = offset + 12 + vertex * 12; tri.push([body.readFloatLE(base), body.readFloatLE(base + 4), body.readFloatLE(base + 8)]); } addTriangle(parsed, tri); }
  return finishStl(parsed, 'binary');
}
function parseStl(body) {
  if (body.length > MAX_GEOMETRY_BYTES) return geometryReport('stl', { reason: '文件超过几何解析保护上限' }, 'geometry_unverified');
  const binary = parseBinaryStl(body); if (binary) return binary; const ascii = parseAsciiStl(body); if (ascii) return ascii;
  return geometryReport('stl', { reason: 'STL 结构无效，未能可靠识别完整的 facet/loop/vertex 结构' }, 'geometry_unverified');
}

function readComponent(bin, offset, componentType) { if (componentType === 5121) return bin.readUInt8(offset); if (componentType === 5123) return bin.readUInt16LE(offset); if (componentType === 5125) return bin.readUInt32LE(offset); if (componentType === 5126) return bin.readFloatLE(offset); return null; }
function accessorInfo(json, bin, index, expectedType, limit = MAX_VERTICES) {
  if (!Number.isInteger(index) || index < 0 || !Array.isArray(json.accessors) || !json.accessors[index]) return { ok: false, reason: 'accessor 缺失' };
  const accessor = json.accessors[index]; if (!Number.isInteger(accessor.count) || accessor.count < 0 || accessor.count > limit || accessor.type !== expectedType) return { ok: false, reason: 'accessor 类型或数量无效' };
  const componentSize = { 5121: 1, 5123: 2, 5125: 4, 5126: 4 }[accessor.componentType]; if (!componentSize) return { ok: false, reason: 'accessor componentType 不支持' };
  if (!Number.isInteger(accessor.bufferView) || !json.bufferViews?.[accessor.bufferView]) return { ok: false, reason: 'bufferView 缺失' };
  const view = json.bufferViews[accessor.bufferView]; if (view.buffer !== undefined && view.buffer !== 0) return { ok: false, reason: 'bufferView 未引用 GLB BIN 缓冲区' }; if (!Number.isInteger(view.byteLength) || view.byteLength < 0) return { ok: false, reason: 'bufferView byteLength 无效' }; if (accessor.sparse) return { ok: false, reason: '暂不支持 sparse accessor' }; const components = expectedType === 'VEC3' ? 3 : 1; const elementSize = componentSize * components; const stride = view.byteStride || elementSize; const viewStart = Number(view.byteOffset || 0); const accessorOffset = Number(accessor.byteOffset || 0); const start = viewStart + accessorOffset;
  if (!Number.isInteger(viewStart) || !Number.isInteger(accessorOffset) || !Number.isInteger(stride) || stride < elementSize || stride % componentSize !== 0 || start < 0 || view.byteLength < accessorOffset + stride * Math.max(0, accessor.count - 1) + elementSize || start + stride * Math.max(0, accessor.count - 1) + elementSize > bin.length) return { ok: false, reason: 'bufferView 范围或步长无效' };
  return { ok: true, accessor, start, stride };
}
function readPositionAccessor(json, bin, index) {
  const info = accessorInfo(json, bin, index, 'VEC3'); if (!info.ok) return info; if (info.accessor.componentType !== 5126 || info.accessor.normalized) return { ok: false, reason: 'POSITION 必须是未归一化的 FLOAT VEC3' };
  const bounds = finiteBounds(); const values = []; for (let i = 0; i < info.accessor.count; i++) { const offset = info.start + i * info.stride; const point = [bin.readFloatLE(offset), bin.readFloatLE(offset + 4), bin.readFloatLE(offset + 8)]; if (!point.every(Number.isFinite)) return { ok: false, reason: 'POSITION 含 NaN 或 Infinity' }; addPoint(bounds, ...point); values.push(point); }
  return { ok: true, count: info.accessor.count, values, localBounds: normalizeBounds(bounds) };
}
function readIndexAccessor(json, bin, index, vertexCount) {
  if (index === undefined || index === null) return { ok: true, count: vertexCount, indexed: false }; const info = accessorInfo(json, bin, index, 'SCALAR', MAX_VERTICES * 3); if (!info.ok) return info;
  if (![5121, 5123, 5125].includes(info.accessor.componentType)) return { ok: false, reason: '索引 componentType 无效' };
  for (let i = 0; i < info.accessor.count; i++) { const value = readComponent(bin, info.start + i * info.stride, info.accessor.componentType); if (!Number.isInteger(value) || value < 0 || value >= vertexCount) return { ok: false, reason: '索引越界或不是整数' }; }
  return { ok: true, count: info.accessor.count, indexed: true };
}

function matrixIdentity() { return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }
function matrixMultiply(a, b) { const out = Array(16).fill(0); for (let column = 0; column < 4; column++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) out[column * 4 + row] += a[k * 4 + row] * b[column * 4 + k]; return out; }
function nodeMatrix(node) {
  if (Array.isArray(node.matrix)) return node.matrix.length === 16 && node.matrix.every(Number.isFinite) ? node.matrix : null; const t = node.translation || [0, 0, 0]; const s = node.scale || [1, 1, 1]; const rawQ = node.rotation || [0, 0, 0, 1]; if (![...t, ...s, ...rawQ].every(Number.isFinite)) return null;
  const qLength = Math.hypot(...rawQ); if (!Number.isFinite(qLength) || qLength < 1e-12) return null; const q = rawQ.map(value => value / qLength); const [x, y, z, w] = q; const xx = x * x; const yy = y * y; const zz = z * z; const xy = x * y; const xz = x * z; const yz = y * z; const wx = w * x; const wy = w * y; const wz = w * z;
  return [(1 - 2 * (yy + zz)) * s[0], (2 * (xy + wz)) * s[0], (2 * (xz - wy)) * s[0], 0, (2 * (xy - wz)) * s[1], (1 - 2 * (xx + zz)) * s[1], (2 * (yz + wx)) * s[1], 0, (2 * (xz + wy)) * s[2], (2 * (yz - wx)) * s[2], (1 - 2 * (xx + yy)) * s[2], 0, t[0], t[1], t[2], 1];
}
function transformPoint(matrix, point) { const w = matrix[3] * point[0] + matrix[7] * point[1] + matrix[11] * point[2] + matrix[15]; if (!Number.isFinite(w) || Math.abs(w) < 1e-12) return null; const p = [matrix[0] * point[0] + matrix[4] * point[1] + matrix[8] * point[2] + matrix[12], matrix[1] * point[0] + matrix[5] * point[1] + matrix[9] * point[2] + matrix[13], matrix[2] * point[0] + matrix[6] * point[1] + matrix[10] * point[2] + matrix[14]]; return w !== 1 ? p.map(value => value / w) : p; }
function boundsCorners(bounds) { if (!bounds) return []; const [x0, y0, z0] = bounds.min; const [x1, y1, z1] = bounds.max; return [[x0, y0, z0], [x0, y0, z1], [x0, y1, z0], [x0, y1, z1], [x1, y0, z0], [x1, y0, z1], [x1, y1, z0], [x1, y1, z1]]; }

function parseGlb(body) {
  if (body.length > MAX_GEOMETRY_BYTES || body.length < 20 || body.readUInt32LE(0) !== 0x46546c67) return geometryReport('glb', { reason: 'GLB 文件头或大小无效' }, 'geometry_unverified');
  const version = body.readUInt32LE(4); const declaredLength = body.readUInt32LE(8); if (version !== 2 || declaredLength !== body.length) return geometryReport('glb', { version, reason: '仅支持长度严格匹配的有效 GLB 2.0 文件' }, 'geometry_unverified');
  let offset = 12; let json = null; let bin = null;
  while (offset + 8 <= declaredLength) {
    const length = body.readUInt32LE(offset); const type = body.readUInt32LE(offset + 4); offset += 8; if (length > body.length - offset) return geometryReport('glb', { version, reason: 'GLB 分块长度无效' }, 'geometry_unverified');
    const chunk = body.subarray(offset, offset + length); offset += length;
    if (type === 0x4e4f534a) { try { json = JSON.parse(chunk.toString('utf8').replace(/\s+$/, '')); } catch { return geometryReport('glb', { version, reason: 'GLB JSON 分块无法解析' }, 'geometry_unverified'); } }
    if (type === 0x004e4942) { if (bin) return geometryReport('glb', { version, reason: 'GLB 含多个 BIN 分块' }, 'geometry_unverified'); bin = chunk; }
  }
  const unsupportedExtensions = new Set(['EXT_meshopt_compression', 'KHR_draco_mesh_compression']); const hasUnsupportedCompression = [...(json.extensionsUsed || []), ...(json.extensionsRequired || []), ...((json.bufferViews || []).flatMap(view => Object.keys(view.extensions || {}))), ...((json.meshes || []).flatMap(mesh => (mesh.primitives || []).flatMap(primitive => Object.keys(primitive.extensions || {}))))].some(extension => unsupportedExtensions.has(extension));
  if (offset !== declaredLength || !json || !bin || !Array.isArray(json.buffers) || json.buffers.length !== 1 || json.buffers[0]?.uri !== undefined || !Number.isInteger(json.buffers[0]?.byteLength) || json.buffers[0].byteLength > bin.length || !Array.isArray(json.meshes) || !Array.isArray(json.bufferViews) || !Array.isArray(json.accessors) || hasUnsupportedCompression) return geometryReport('glb', { version, reason: hasUnsupportedCompression ? '暂不支持 meshopt/Draco 压缩几何' : 'GLB 缺少必要 JSON/BIN 数据' }, 'geometry_unverified');
  const primitives = []; let vertexCount = 0; let triangleCount = 0; const local = finiteBounds(); let invalidReason = null;
  for (let meshIndex = 0; meshIndex < json.meshes.length; meshIndex++) for (const primitive of json.meshes[meshIndex]?.primitives || []) {
    const position = readPositionAccessor(json, bin, primitive.attributes?.POSITION); const mode = primitive.mode === undefined ? 4 : primitive.mode; const indices = position.ok ? readIndexAccessor(json, bin, primitive.indices, position.count) : { ok: false, reason: position.reason };
    if (!position.ok || !indices.ok) { invalidReason ||= position.ok ? indices.reason : position.reason; continue; }
    primitives.push({ meshIndex, localBounds: position.localBounds, values: position.values }); vertexCount += position.count; if (mode === 4) { if (indices.count % 3 !== 0) invalidReason ||= 'TRIANGLES 索引数量不是 3 的倍数'; else triangleCount += Math.floor(indices.count / 3); }
    if (position.localBounds) { addPoint(local, ...position.localBounds.min); addPoint(local, ...position.localBounds.max); }
  }
  if (vertexCount > MAX_VERTICES) invalidReason ||= '顶点数量超过解析保护上限'; if (triangleCount > MAX_TRIANGLES) invalidReason ||= '三角面数量超过解析保护上限'; if (!vertexCount) invalidReason ||= '没有可核验的 POSITION 顶点';
  const dynamicFeatures = (Array.isArray(json.skins) && json.skins.length > 0) || (Array.isArray(json.nodes) && json.nodes.some(node => node.skin !== undefined)) || (Array.isArray(json.meshes) && json.meshes.some(mesh => (mesh.primitives || []).some(primitive => Array.isArray(primitive.targets) && primitive.targets.length > 0))); if (dynamicFeatures) invalidReason ||= '含 skin 或 morph 动态变形，静态包围盒未作为完整场景核验';
  let world = finiteBounds(); let transformError = false; const nodes = Array.isArray(json.nodes) ? json.nodes : []; const scenes = Array.isArray(json.scenes) ? json.scenes : []; const visiting = new Set();
  const visit = (nodeIndex, parent) => {
    if (!Number.isInteger(nodeIndex) || !nodes[nodeIndex] || visiting.has(nodeIndex)) { transformError = true; return; } visiting.add(nodeIndex); const node = nodes[nodeIndex]; const matrix = nodeMatrix(node); if (!matrix) { transformError = true; visiting.delete(nodeIndex); return; } const current = matrixMultiply(parent, matrix);
    if (node.mesh !== undefined && (!Number.isInteger(node.mesh) || !json.meshes[node.mesh])) transformError = true;
    if (Number.isInteger(node.mesh)) for (const item of primitives.filter(value => value.meshIndex === node.mesh)) for (const point of item.values) { const transformed = transformPoint(current, point); if (!transformed || !addPoint(world, ...transformed)) transformError = true; }
    for (const child of node.children || []) visit(child, current); visiting.delete(nodeIndex);
  };
  const sceneIndex = Number.isInteger(json.scene) ? json.scene : 0; const roots = scenes[sceneIndex]?.nodes || nodes.map((_, index) => index).filter(index => !nodes.some(node => (node.children || []).includes(index))); for (const root of roots) visit(root, matrixIdentity());
  const worldBounds = transformError || !Number.isFinite(world.min[0]) ? null : normalizeBounds(world); const details = { version, scenes: scenes.length, nodes: nodes.length, meshes: json.meshes.length, primitives: primitives.length, vertexCount, triangleCount, units: 'm (glTF 规范约定；未验证生产方是否额外缩放)', localBounds: normalizeBounds(local), worldBounds, nodeTransformsApplied: !transformError && Boolean(worldBounds), limitations: ['仅核对实际 BIN 中的位置和索引，不采信 accessor.min/max 作为实算结果', '包围盒同时提供网格局部坐标和应用节点变换后的场景坐标', 'glTF 规范约定单位为米，但生产方额外缩放未独立验证'] };
  return geometryReport('glb', { ...details, ...(invalidReason || transformError ? { reason: invalidReason || '节点变换或场景引用无效' } : {}) }, invalidReason || transformError ? 'geometry_unverified' : 'partial');
}

function parseGltf() { return geometryReport('gltf', { reason: 'GLTF 可能引用外部缓冲区；当前评分读取器未跟随外部资源，只保留文件存在记录，未核验几何' }, 'geometry_unverified'); }
function parseStepFallback(body) { const text = body.toString('latin1'); const header = text.slice(0, 200); const entityCount = (text.match(/#\d+\s*=\s*[A-Z0-9_]+/g) || []).length; return geometryReport('step', { reason: 'OpenCascade 未返回可核验网格；仅识别文件头和实体数量，未核验形状、尺寸或实体有效性', header: header.includes('ISO-10303') ? 'ISO-10303' : null, entityCount }, 'geometry_unverified'); }
function summarizeOcct(result) {
  if (!result?.success || !Array.isArray(result.meshes)) return geometryReport('step', { reason: 'OpenCascade 无法解析 STEP 几何' }, 'geometry_unverified');
  const bounds = finiteBounds(); let vertices = 0; let triangles = 0; let invalid = false;
  for (const mesh of result.meshes) { const positions = mesh?.attributes?.position?.array; const indices = mesh?.index?.array; if (!Array.isArray(positions) || positions.length % 3 !== 0 || positions.length / 3 > MAX_VERTICES || !positions.every(Number.isFinite)) { invalid = true; continue; } vertices += positions.length / 3; for (let i = 0; i < positions.length; i += 3) addPoint(bounds, positions[i], positions[i + 1], positions[i + 2]); if (Array.isArray(indices)) { if (indices.length % 3 !== 0 || indices.some(index => !Number.isInteger(index) || index < 0 || index >= positions.length / 3)) invalid = true; else triangles += indices.length / 3; } }
  if (!vertices || vertices > MAX_VERTICES || triangles > MAX_TRIANGLES) invalid = true;
  return geometryReport('step', { units: 'millimeter', success: true, meshCount: result.meshes.length, vertexCount: vertices, triangleCount: triangles, localBounds: normalizeBounds(bounds), worldBounds: normalizeBounds(bounds), nodeTransformsApplied: false, limitations: ['OpenCascade 按 millimeter 请求输出三角网格；不代表原始 CAD 文件的工程单位语义已独立确认', '包围盒来自三角化网格近似，不等于精确 BRep 包围盒', '仅核对三角化网格的基础数量和包围盒，不判定实体拓扑或设计合规'], ...(invalid ? { reason: 'OpenCascade 输出含无效或超限网格，未作为完整几何核验' } : {}) }, invalid ? 'geometry_unverified' : 'partial');
}
function parseStepInWorker(body) {
  try { const occtimportjs = require('occt-import-js'); return occtimportjs({ printErr: () => {}, print: () => {} }).then(occt => summarizeOcct(occt.ReadStepFile(new Uint8Array(body), { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.001, angularDeflection: 0.5 }))); } catch { return Promise.resolve(parseStepFallback(Buffer.from(body))); }
}
function parseGeometrySync(body, type) { if (!Buffer.isBuffer(body) || !GEOMETRY_TYPES.has(type)) return null; if (type === 'glb') return parseGlb(body); if (type === 'gltf') return parseGltf(body); if (type === 'stl') return parseStl(body); if (type === 'step' || type === 'stp') return parseStepInWorker(body); return null; }

async function inspectGeometry(body, type, { signal, timeoutMs = 20_000 } = {}) {
  if (!Buffer.isBuffer(body) || !GEOMETRY_TYPES.has(type)) return null;
  const source = { bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') };
  if (body.length > MAX_GEOMETRY_BYTES) return geometryReport(type, { ...source, reason: '文件超过几何解析保护上限' }, 'geometry_unverified'); signal?.throwIfAborted();
  const worker = new Worker(require.resolve('./geometry-inspection-worker'), { workerData: { body, type }, env: {}, resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 } }); const timeout = AbortSignal.timeout(timeoutMs); const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try { const [result] = await once(worker, 'message', { signal: stop }); return { ...result, ...source }; } catch (error) { if (signal?.aborted) throw signal.reason || error; return geometryReport(type, { ...source, reason: '几何解析超过时间限制或线程异常退出' }, 'geometry_unverified'); } finally { await worker.terminate(); }
}

module.exports = { inspectGeometry, parseGeometrySync, summarizeOcct, geometryReport, MAX_GEOMETRY_BYTES, MAX_TRIANGLES, MAX_VERTICES };
