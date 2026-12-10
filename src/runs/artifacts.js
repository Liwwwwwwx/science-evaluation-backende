const { createHash } = require('node:crypto');
const { TeamServiceError } = require('../errors');
const { taskDirectoryPath } = require('./service-address');
const { OPENFOAM_KEY, openFoamArtifactName } = require('./openfoam-evaluator');
const { LEAN_PROOF_KEY, VERIFIED_SOURCE, leanProofArtifactName, allowsVerifiedSource } = require('./lean-proof-evaluator');
const { SELF_ITERATION_KEY, SELF_ITERATION_USER } = require('./self-iteration-evaluator');
const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;
const ANSWER_ARTIFACT_SOURCE = 'answer_link';
const SOURCE_EXTENSIONS = new Set(['py', 'js', 'jsx', 'ts', 'tsx', 'sh', 'sql', 'c', 'cpp', 'h', 'hpp', 'm', 'r', 'jl', 'f90', 'lean']);
const SCIENCE_ORIGIN = 'https://www.science42.tech';
const EVALUATION_BUCKET = 'jupyterfile-science-evaluation';
const LITERATURE_BUCKET = 'materials-literature-results';
const CONTENT_TYPES = {
  avif: 'image/avif', bmp: 'image/bmp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', stl: 'model/stl', step: 'application/step', stp: 'application/step',
  pdf: 'application/pdf', zip: 'application/zip', npz: 'application/octet-stream',
  csv: 'text/csv; charset=utf-8', tsv: 'text/tab-separated-values; charset=utf-8', json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ipynb: 'application/json',
};
for (const extension of [...SOURCE_EXTENSIONS, 'md', 'markdown', 'log', 'jsonl', 'html', 'css', 'scss', 'xml', 'yaml', 'yml', 'toml', 'ini', 'txt', 'cif']) {
  CONTENT_TYPES[extension] = 'text/plain; charset=utf-8';
}
function fail(status, code, message) { throw new TeamServiceError(status, code, message); }

function taskIdAccepted(id) {
  return typeof id === 'string' && (/^[A-Za-z0-9_-]{1,200}$/.test(id) || /^conv_\d+_\d+\/[A-Za-z0-9_-]{1,200}$/.test(id));
}

function runTaskIds(run) {
  return [run?.nativeRunId || run?.run?.taskId, run?.run?.details?.autoRetry?.taskId]
    .filter(taskIdAccepted);
}

function isSelfIterationOutput(run, url, service) {
  if (run?.serviceKey !== SELF_ITERATION_KEY || run.run?.serviceAddressSource !== 'run' ||
      run.run?.details?.result?.type !== 'turn_complete' || run.run.details.result.finalContentAvailable !== true ||
      url.search || url.hash) return false;
  const directory = /^\/alpha\/runs\/alpha-agent-([a-f0-9]{40})\/(?:files|previews)\/asset-[a-f0-9]{16}$/.exec(url.pathname);
  const taskid = run.nativeRunId || run.run.taskId;
  if (!directory || !/^evaluation-self-iteration-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(taskid || '')) return false;
  // 自我迭代服务用提交时的 taskid 和 user_name 的紧凑 JSON 生成运行目录。
  const digest = createHash('sha256').update(JSON.stringify({ taskid, user_name: SELF_ITERATION_USER })).digest('hex').slice(0, 40);
  if (directory[1] !== digest) return false;
  try {
    service ||= new URL(run.run.serviceAddress.replace(/^ws/i, 'http'));
    return url.origin === service.origin && !url.username && !url.password;
  } catch { return false; }
}

function physicsMoeArtifactAllowed(run, url, fromAnswer) {
  if (run?.serviceKey !== 'physics-moe' || url.origin !== SCIENCE_ORIGIN) return false;
  const details = run.run?.details;
  if (!Array.isArray(details?.protocolFrames)) return false;
  const completed = details.protocolFrames.findLast(frame => frame?.type === 'turn_complete')?.data;
  const taskId = run.nativeRunId || run.run?.taskId;
  const conversation = typeof taskId === 'string' && /^evaluation-physics-moe-([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.exec(taskId);
  if (!conversation || !completed?.run_id || completed.conversation_id !== taskId) return false;
  const keyPrefixes = [`moe/${taskId}/`, `moe/${conversation[1]}/`];
  const bucket = /^\/minio\/(jupyterfile-(?:shell|dev-user|science-evaluation))\//.exec(url.pathname)?.[1];
  if (!bucket) return false;
  if (fromAnswer) return keyPrefixes.some(prefix => url.pathname.startsWith(`/minio/${bucket}/${prefix}`));
  return Array.isArray(details.displayEvents) && details.displayEvents.some(frame => frame?.type === 'display.artifact' && frame.run_id === completed.run_id
    && Array.isArray(frame.file_metadata) && frame.file_metadata.some(file => {
      const key = file?.storage_key;
      return file?.taskid === completed.run_id && typeof key === 'string' && keyPrefixes.some(prefix => key.startsWith(prefix))
        && url.pathname === `/minio/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`
        && (file.download_url === url.href || file.preview_url === url.href);
    }));
}

function storageObject(run, url, file) {
  if (url.origin !== SCIENCE_ORIGIN || /%(?:2f|5c|00|25)/i.test(url.pathname)) return null;
  const [, root, bucket, directory, folder, ...rest] = url.pathname.split('/');
  if (root !== 'minio' || !rest.length || !rest.at(-1)) return null;
  const key = [directory, folder, ...rest].map(segment => {
    try { return decodeURIComponent(segment); } catch { return null; }
  });
  if (key.some(segment => !segment)) return null;
  const object = { bucket, key: key.join('/'), versionId: url.searchParams.get('versionId') || null };
  if (physicsMoeArtifactAllowed(run, url, false)) return object;

  const taskIds = runTaskIds(run);
  const adapter = run.run?.adapterKey || run.serviceKey;
  const mission = ['mission-material', 'advanced_research'].includes(adapter);
  const belongsToRun = taskId => taskIds.some(id => taskId === id || (mission
    && typeof taskId === 'string' && taskId.startsWith(`react_${id}_s`)
    && /^\d+$/.test(taskId.slice(`react_${id}_s`.length))));
  const nestedTaskId = [folder, rest[0]].map(segment => {
    try { return decodeURIComponent(segment); } catch { return null; }
  }).join('/');
  if (bucket === EVALUATION_BUCKET && directory === 'agent_outputs' && (belongsToRun(folder) || belongsToRun(nestedTaskId))) return object;
  if (bucket === LITERATURE_BUCKET && directory === 'agent_outputs' && taskIds.some(id =>
    createHash('sha256').update(id).digest('hex') === folder)) return object;

  // 带独立文件夹的产物先匹配保存的任务和存储记录，续签时再校验生产它的服务地址。
  if (file?.source === ANSWER_ARTIFACT_SOURCE || file?.bucket !== bucket || file.storage_key !== object.key || !belongsToRun(file.taskid)) return null;
  if (bucket === EVALUATION_BUCKET && directory === 'agent_outputs' && folder !== 'qe') return object;
  if (bucket === LITERATURE_BUCKET && directory === 'agent_outputs' &&
      createHash('sha256').update(file.taskid).digest('hex') === folder) return object;
  const literatureLibrary = bucket === LITERATURE_BUCKET && directory === 'literature' && ['public-pdf', 'csv'].includes(folder);
  const qeOutput = bucket === EVALUATION_BUCKET && directory === 'agent_outputs' && folder === 'qe'
    && rest.length > 1 && /^[A-Za-z0-9_-]{1,200}$/.test(String(file.job_id ?? '')) && rest[0] === String(file.job_id);
  if (literatureLibrary || qeOutput) {
    const producerAddress = run.run?.serviceAddressSource === 'run' ? run.run.serviceAddress : '';
    return { ...object, producerAddress: producerAddress || '' };
  }
  return null;
}

function decodedArtifactPath(value) {
  let decoded = value;
  for (let i = 0; i < 3; i++) {
    let next;
    try { next = decodeURIComponent(decoded); } catch { return null; }
    if (next === decoded) break;
    decoded = next;
  }
  if (decoded.includes('\\') || decoded.includes('\0') || decoded.split('/').some(segment => segment === '..' || segment === '.')) return null;
  return decoded;
}

function missionChildArtifact(run, url, file) {
  const native = run?.nativeRunId || run?.run?.taskId;
  if (typeof native !== 'string' || typeof file?.taskid !== 'string') return false;
  let task;
  try { task = decodeURIComponent(file.taskid); } catch { return false; }
  const prefix = `react_${native}_`;
  if (!task.startsWith(prefix) || !/^(?:[a-f0-9]{32}_)?s\d+$/.test(task.slice(prefix.length))) return false;
  if (url.origin !== SCIENCE_ORIGIN) return false;
  const path = decodedArtifactPath(url.pathname);
  return Boolean(path && path.startsWith(`/minio/${EVALUATION_BUCKET}/agent_outputs/${task}/`));
}

// 判断地址是否属于当前运行可读取的产物来源；图片发现用它区分运行产物和正文外部引用。
function artifactOriginAllowed(run, href, { fromAnswer = false, file } = {}) {
  let url;
  try { url = new URL(href); } catch { return false; }
  const childArtifact = missionChildArtifact(run, url, file);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (!childArtifact && /%(?:2f|5c|00|25)/i.test(url.pathname))) return false;
  let service;
  try {
    service = new URL(run?.run?.serviceAddress);
    if (service.protocol === 'ws:') service.protocol = 'http:';
    if (service.protocol === 'wss:') service.protocol = 'https:';
  } catch { /* 固定对象存储可按任务身份单独核对。 */ }
  const taskIds = runTaskIds(run);
  const taskPath = service ? taskDirectoryPath(service.pathname, run?.serviceKey) : '';
  const taskAsset = taskIds.some(taskid => url.pathname.startsWith(`${taskPath}/${encodeURIComponent(taskid)}/assets/`) ||
    url.pathname.startsWith(`${taskPath}/${taskid}/assets/`) ||
    (['alpha-rsi', 'alpha-combined-rsi'].includes(run?.serviceKey) && url.pathname.startsWith(`/alloy/tasks/${encodeURIComponent(taskid)}/assets/`)));
  const sameService = url.origin === service?.origin;
  const storedAsset = storageObject(run, url, fromAnswer ? undefined : file);
  const selfIterationOutput = isSelfIterationOutput(run, url, service);
  if (fromAnswer) {
    // 正文不能声明与本次任务无关的 /files/ 文件或公共模型是本次交付。
    return Boolean(storedAsset || childArtifact || selfIterationOutput || physicsMoeArtifactAllowed(run, url, true) ||
      (sameService && taskAsset && run?.run?.serviceAddressSource !== 'configuration'));
  }
  const publicAsset = url.origin === SCIENCE_ORIGIN && url.pathname.startsWith('/alpha/materials/modelfiles/');
  return Boolean(storedAsset || childArtifact || selfIterationOutput || (service && ((sameService && (taskAsset || url.pathname.startsWith('/files/'))) || publicAsset)));
}

// ALPHA 的子团队与主任务可以写入同一产品账号的桶；下载只接受本轮明确返回的对象。
function productArtifactAllowed(run, file) {
  const session = run.run?.details?.productSession;
  const taskId = run.nativeRunId || run.run?.taskId;
  const legacyTask = /^eval_[a-f0-9-]{36}$/i.test(taskId);
  const conversationTask = /^conv_[A-Za-z0-9_-]+\/[A-Za-z0-9_-]{1,200}$/.test(taskId);
  if (!session?.userId || session.taskId !== taskId || (!legacyTask && !conversationTask)) return false;
  const childPrefixes = [...new Set([taskId, encodeURIComponent(taskId), encodeURIComponent(encodeURIComponent(taskId))])]
    .map(value => `react_${value}_`);
  const childTask = typeof file.taskid === 'string' && childPrefixes.some(prefix =>
    file.taskid.startsWith(prefix) && /^(?:[a-f0-9]{32}_)?s\d+$/.test(file.taskid.slice(prefix.length)));
  if (file.taskid !== taskId && !childTask) return false;
  if (!/^jupyterfile-[a-z0-9-]+$/.test(file.bucket) || typeof file.storage_key !== 'string' ||
      !file.storage_key.startsWith('agent_outputs/') ||
      file.storage_key.split('/').some(part => !part || part === '.' || part === '..')) return false;
  // 产品产物目录可能是任务号、会话号或任务号哈希，先核对首段再校验完整对象地址。
  const roots = new Set([file.taskid, encodeURIComponent(file.taskid),
    createHash('sha256').update(file.taskid).digest('hex'), session.conversationId]);
  if (!roots.has(file.storage_key.split('/')[1])) return false;
  try {
    const url = new URL(file.url);
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return false; }
    return url.origin === SCIENCE_ORIGIN && !url.username && !url.password && !url.hash
      && pathname === `/minio/${file.bucket}/${file.storage_key}`;
  } catch { return false; }
}

function runArtifactAllowed(run, file) {
  if (file?.source === 'alpha_product') return ['alpha-web-material', 'alpha-web-ic', 'alpha-web-research'].includes(run.serviceKey) && productArtifactAllowed(run, file);
  if (file?.source === VERIFIED_SOURCE) return allowsVerifiedSource(run, file);
  if (file?.source === 'openfoam_result') {
    const name = openFoamArtifactName(run?.nativeRunId || run?.run?.taskId, file.url);
    return run?.serviceKey === OPENFOAM_KEY && run.run?.details?.result?.type === 'openfoam_result' &&
      Boolean(name && name === file.name);
  }
  if (file?.source === 'nexus_result') {
    const name = leanProofArtifactName(run?.nativeRunId || run?.run?.taskId, file.url);
    return run?.serviceKey === LEAN_PROOF_KEY && run.run?.details?.result?.type === 'nexus_result' &&
      Boolean(name && name === file.name);
  }
  return artifactOriginAllowed(run, file?.url, { fromAnswer: file?.source === ANSWER_ARTIFACT_SOURCE, file });
}

function artifactContentType(extension) {
  return Object.hasOwn(CONTENT_TYPES, extension) ? CONTENT_TYPES[extension] : null;
}

function artifactFileInfo(run, file) {
  if (file?.source === VERIFIED_SOURCE) {
    const extension = file.name?.split('.').pop()?.toLowerCase();
    return artifactContentType(extension) ? { filename: file.name, extension } : null;
  }
  let url;
  let filename;
  try {
    url = new URL(file?.url);
    filename = decodeURIComponent(url.pathname.split('/').pop());
  } catch { return null; }
  const extension = filename.split('.').pop().toLowerCase();
  if (artifactContentType(extension)) return { filename, extension };
  if (!isSelfIterationOutput(run, url)) return null;
  if (url.pathname.includes('/previews/')) return { filename: file.name || filename, extension: 'png', typeFromResponse: 'image' };
  return { filename: file.name || filename, extension: '', typeFromResponse: 'file' };
}

function isSignedUrlExpired(url, at = Date.now()) {
  const query = url.searchParams;
  const legacy = query.get('Expires');
  if (query.has('Signature') && /^\d{1,12}$/.test(legacy || '')) return Number(legacy) * 1000 <= at;
  const issued = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(query.get('X-Amz-Date') || '');
  const ttl = query.get('X-Amz-Expires');
  if (!query.has('X-Amz-Signature') || !issued || !/^\d{1,7}$/.test(ttl || '')) return false;
  const [, year, month, day, hour, minute, second] = issued;
  return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`) + Number(ttl) * 1000 <= at;
}

async function storageReportedExpiry(response) {
  if (response.status !== 403 || !response.body) return false;
  const reader = response.body.getReader();
  const bytes = [];
  let remaining = 4096;
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.subarray(0, remaining));
      remaining -= chunk.length;
      bytes.push(chunk);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return /<Code>ExpiredToken<\/Code>|<Message>Request has expired\.?<\/Message>/i.test(Buffer.concat(bytes).toString('utf8'));
}

function checkedArtifact(run, index) {
  const files = run.run?.details?.artifacts;
  if (!Number.isInteger(index) || index < 0 || !Array.isArray(files) || !files[index]) fail(404, 'ARTIFACT_NOT_FOUND', '产物不存在');
  const file = files[index];
  if (!runArtifactAllowed(run, file)) fail(403, 'ARTIFACT_ORIGIN_INVALID', '产物来源不在当前运行允许范围，请使用原始文件地址');
  return file;
}

async function renewProductUrl(run, file, url, refreshProductArtifact, signal) {
  const renewed = await refreshProductArtifact?.(file.url, run.run.details.productSession.userId, signal);
  if (!renewed || !productArtifactAllowed(run, { ...file, url: renewed }) ||
    new URL(renewed).searchParams.get('versionId') !== url.searchParams.get('versionId')) {
    fail(410, 'ARTIFACT_LINK_EXPIRED', '产品文件链接已失效，未能取得同一文件的新链接');
  }
  return new URL(renewed);
}

async function renewStorageUrl(object, signArtifact) {
  if (!signArtifact) fail(410, 'ARTIFACT_LINK_EXPIRED', '产物链接已过期，当前未配置自动续签');
  const { producerAddress, ...location } = object;
  let renewed;
  try { renewed = await signArtifact(location, producerAddress); }
  catch { fail(502, 'ARTIFACT_REFRESH_FAILED', '产物链接续签失败，请稍后重试'); }
  if (!renewed) fail(410, 'ARTIFACT_LINK_EXPIRED', '产物链接已过期，当前服务未获续签授权');
  return new URL(renewed);
}

async function getRunArtifactUrl(run, index, { signal, signArtifact, refreshProductArtifact } = {}) {
  const file = checkedArtifact(run, index);
  if (file.source === VERIFIED_SOURCE) return null;
  const url = new URL(file.url);
  // 续签到足够覆盖评分的重复调用，且保留退出时的原文件版本。
  if (!isSignedUrlExpired(url, Date.now() + 15 * 60 * 1000)) return url.href;
  const timeout = AbortSignal.timeout(15000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  if (file.source === 'alpha_product') return (await renewProductUrl(run, file, url, refreshProductArtifact, requestSignal)).href;
  const object = storageObject(run, url, file);
  if (!object) fail(410, 'ARTIFACT_LINK_EXPIRED', '产物链接已过期');
  const renewed = await renewStorageUrl(object, signArtifact);
  if (!runArtifactAllowed(run, { ...file, url: renewed.href }) || renewed.pathname !== url.pathname ||
    renewed.searchParams.get('versionId') !== url.searchParams.get('versionId')) {
    fail(410, 'ARTIFACT_LINK_EXPIRED', '未能取得同一文件的新链接');
  }
  return renewed.href;
}

async function readRunArtifact(run, index, { fetchImpl = fetch, maxBytes = MAX_ARTIFACT_BYTES, signal, signArtifact, refreshProductArtifact } = {}) {
  const file = checkedArtifact(run, index);
  if (file.source === VERIFIED_SOURCE) {
    const body = Buffer.from(file.content);
    if (body.length > maxBytes) fail(413, 'ARTIFACT_TOO_LARGE', '产物超过读取大小上限');
    return { body, contentType: artifactContentType(file.name.split('.').pop()), filename: file.name };
  }
  const url = new URL(file.url);
  const info = artifactFileInfo(run, file);
  if (!info) fail(415, 'ARTIFACT_TYPE_UNSUPPORTED', '此文件类型请从原始地址下载');
  let { filename } = info;
  let contentType = artifactContentType(info.extension);
  try {
    const timeout = AbortSignal.timeout(15000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const productFile = file.source === 'alpha_product';
    const object = productFile ? null : storageObject(run, url, file);
    const fetchArtifact = address => fetchImpl(address, { redirect: 'error', signal: requestSignal });
    let response = (object || productFile) && isSignedUrlExpired(url) ? null : await fetchArtifact(url);
    if (productFile && (!response || [401, 403].includes(response.status))) {
      await response?.body?.cancel();
      response = await fetchArtifact(await renewProductUrl(run, file, url, refreshProductArtifact, requestSignal));
    }
    const refresh = object && (!response || await storageReportedExpiry(response));
    if (refresh) {
      const renewed = await renewStorageUrl(object, signArtifact);
      try { response = await fetchArtifact(renewed); }
      catch { fail(502, 'ARTIFACT_REFRESH_FAILED', '续签后仍无法读取原产物'); }
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (refresh && response.status === 404) fail(404, 'ARTIFACT_NOT_FOUND', '原产物已无法从存储中找到');
      if (refresh) fail(502, 'ARTIFACT_REFRESH_FAILED', '续签后仍无法读取原产物');
      fail(502, 'ARTIFACT_UPSTREAM_FAILED', '产物读取失败，文件可能已过期');
    }
    if (info.typeFromResponse) {
      const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      const allowed = Object.entries(CONTENT_TYPES).find(([, value]) => value.split(';')[0] === mime && (info.typeFromResponse === 'file' || value.startsWith('image/')));
      if (info.typeFromResponse === 'image' && !allowed) {
        await response.body?.cancel();
        fail(415, 'ARTIFACT_TYPE_UNSUPPORTED', '上游未返回可预览的图片');
      }
      contentType = allowed?.[1] || 'application/octet-stream';
      if (allowed && !filename.toLowerCase().endsWith(`.${allowed[0]}`)) filename += `.${allowed[0]}`;
    }
    if (Number(response.headers.get('content-length')) > maxBytes) { await response.body?.cancel(); fail(413, 'ARTIFACT_TOO_LARGE', '产物超过读取大小上限'); }
    const reader = response.body.getReader(); const chunks = []; let length = 0;
    try {
      while (true) {
        const part = await reader.read(); if (part.done) break;
        length += part.value.length; if (length > maxBytes) fail(413, 'ARTIFACT_TOO_LARGE', '产物超过读取大小上限');
        chunks.push(Buffer.from(part.value));
      }
    } finally { await reader.cancel().catch(() => {}); }
    return { body: Buffer.concat(chunks), contentType, filename };
  } catch (error) {
    if (error instanceof TeamServiceError) throw error;
    fail(502, 'ARTIFACT_UPSTREAM_FAILED', '产物读取失败，请重试或使用原始地址');
  }
}
module.exports = { readRunArtifact, getRunArtifactUrl, artifactOriginAllowed, runArtifactAllowed, artifactContentType, artifactFileInfo, SOURCE_EXTENSIONS, ANSWER_ARTIFACT_SOURCE, MAX_ARTIFACT_BYTES };
