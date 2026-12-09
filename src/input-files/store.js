const fs = require('node:fs');
const path = require('node:path');
const { createHash, createHmac, randomUUID, timingSafeEqual } = require('node:crypto');
const { TeamServiceError } = require('../errors');

const FILE_ID = /^[a-f0-9]{64}$/;
const LIBRARY_PATH = '/api/evaluation/unified/input-files';
const DELIVERY_PATH = '/api/evaluation/input-file-delivery';
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_BYTES = Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4096;
const MAX_FILES = 6;
const MAX_SELECTED_BYTES = 12 * 1024 * 1024;
const MAX_LIBRARY_BYTES = 100 * 1024 * 1024;
const MAX_LIBRARY_FILES = 200;
const DELIVERY_MS = 2 * 60 * 60 * 1000;
const TYPES = { '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.json': 'application/json', '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
const digest = value => createHash('sha256').update(value).digest('hex');
const fail = (status, code, message) => new TeamServiceError(status, code, message);
const missing = () => fail(404, 'INPUT_FILE_NOT_FOUND', '文件不存在或无法访问');

function supportsInputFiles(evaluator) {
  return evaluator?.supportsInputFiles === true;
}

function attachmentIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_FILES || value.some(id => typeof id !== 'string' || !FILE_ID.test(id)) ||
      new Set(value).size !== value.length) throw fail(400, 'INPUT_FILES_INVALID', '每次最多选择 6 个不同的附件');
  return value;
}

function accountFromScope(scope) {
  return typeof scope === 'string' && scope.startsWith('evaluation-user:') ? scope.slice('evaluation-user:'.length) : null;
}

function resolveInputFiles(store, userId, evaluator, ids) {
  if (!ids.length) return [];
  if (!supportsInputFiles(evaluator)) {
    throw fail(400, 'INPUT_FILES_SERVICE_UNSUPPORTED', '该服务尚未接入附件提问');
  }
  if (!store || !userId) throw fail(503, 'INPUT_FILES_UNAVAILABLE', '附件存储暂不可用');
  const files = store.select(userId, ids);
  if (evaluator.serviceAdapterKey !== 'alpha-web' && !store.deliveryReady) throw fail(409, 'INPUT_FILE_DELIVERY_UNAVAILABLE', '文件已保存。当前环境尚未配置团队服务可访问的附件下载地址');
  return files;
}

function runFileInputs(store, userId, evaluator, files, history) {
  if (evaluator.serviceAdapterKey === 'alpha-web' && (files?.length || history?.some(item => item.files?.length))) {
    return { productFiles: files || [], readProductFile: id => store.read(userId, id) };
  }
  return files?.length ? { inputFileMetadata: () => store.delivery(userId, files) } : {};
}

function createInputFileStore({ directory, deliveryOrigin, secret, now = Date.now }) {
  if (!directory || typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw Error('附件存储配置无效');
  const origin = deliveryOrigin ? new URL(deliveryOrigin) : null;
  if (origin && (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.origin !== deliveryOrigin)) {
    throw Error('附件下载地址必须为 HTTP 或 HTTPS 源地址');
  }
  const accountKey = id => digest(String(id));
  const userDirectory = owner => path.join(directory, owner);
  const fileDirectory = (owner, id) => path.join(userDirectory(owner), id);
  const info = (owner, id) => {
    if (!FILE_ID.test(id)) throw missing();
    try { return JSON.parse(fs.readFileSync(path.join(fileDirectory(owner, id), 'info.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') throw missing(); throw error; }
  };

  function listByKey(owner) {
    let names;
    try { names = fs.readdirSync(userDirectory(owner)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return names.filter(name => FILE_ID.test(name)).map(id => info(owner, id))
      .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt) || a.id.localeCompare(b.id));
  }

  function upload(userId, input) {
    const name = typeof input?.name === 'string' ? input.name.trim().normalize('NFC') : '';
    const type = TYPES[path.extname(name).toLowerCase()];
    if (!name || !name.isWellFormed() || Buffer.byteLength(name) > 240 || /[/\\\u0000-\u001f\u007f]/.test(name) || !type) {
      throw fail(400, 'INPUT_FILE_TYPE_INVALID', '请上传 TXT、Markdown、CSV、TSV、JSON、PDF、DOCX、PNG、JPEG 或 WebP 文件');
    }
    const encoded = input.content;
    if (typeof encoded !== 'string' || !encoded.length || encoded.length % 4 !== 0 || !/^[a-z0-9+/]+={0,2}$/i.test(encoded)) {
      throw fail(400, 'INPUT_FILE_CONTENT_INVALID', '文件为空或内容无法读取');
    }
    const content = Buffer.from(encoded, 'base64');
    if (!content.length || content.toString('base64') !== encoded) throw fail(400, 'INPUT_FILE_CONTENT_INVALID', '文件内容无法读取');
    if (content.length > MAX_FILE_BYTES) throw fail(413, 'INPUT_FILE_TOO_LARGE', '单个文件不能超过 4 MB');
    const owner = accountKey(userId);
    const fileHash = digest(content);
    const id = digest(name + '\0' + fileHash);
    const existing = listByKey(owner);
    const previous = existing.find(file => file.id === id);
    if (previous) return previous;
    if (existing.length >= MAX_LIBRARY_FILES || existing.reduce((total, file) => total + file.size, content.length) > MAX_LIBRARY_BYTES) {
      throw fail(409, 'INPUT_FILE_STORAGE_FULL', '个人附件空间已满');
    }
    const record = { id, name, size: content.length, type, uploadedAt: new Date(now()).toISOString(), fileHash };
    fs.mkdirSync(userDirectory(owner), { recursive: true, mode: 0o700 });
    const staging = path.join(userDirectory(owner), '.upload-' + randomUUID());
    fs.mkdirSync(staging, { mode: 0o700 });
    try {
      fs.writeFileSync(path.join(staging, 'content'), content, { mode: 0o600 });
      fs.writeFileSync(path.join(staging, 'info.json'), JSON.stringify(record), { mode: 0o600 });
      fs.renameSync(staging, fileDirectory(owner, id));
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) return info(owner, id);
      throw error;
    }
    return record;
  }

  function select(userId, ids) {
    const files = attachmentIds(ids).map(id => info(accountKey(userId), id));
    if (files.reduce((total, file) => total + file.size, 0) > MAX_SELECTED_BYTES) {
      throw fail(413, 'INPUT_FILES_TOO_LARGE', '每次发送的附件合计不能超过 12 MB');
    }
    return files;
  }

  function signature(owner, id, expires) {
    return createHmac('sha256', secret).update(`evaluation-input-file:${owner}:${id}:${expires}`).digest('hex');
  }

  function delivery(userId, files) {
    const owner = accountKey(userId);
    const expires = now() + DELIVERY_MS;
    return files.map(file => {
      const url = new URL(`${DELIVERY_PATH}/${file.id}/${encodeURIComponent(file.name)}`, origin);
      url.searchParams.set('token', `${owner}.${expires}.${signature(owner, file.id, expires)}`);
      return { original_filename: file.name, size: file.size, content_type: file.type, file_hash: file.fileHash,
        preview_url: url.href, download_url: url.href };
    });
  }

  function read(owner, id, head) {
    const file = info(owner, id);
    return { file, body: head ? null : fs.readFileSync(path.join(fileDirectory(owner, id), 'content')) };
  }

  function readDelivery(id, token, head) {
    if (!FILE_ID.test(id) || typeof token !== 'string') throw missing();
    const match = /^([a-f0-9]{64})\.(\d{13})\.([a-f0-9]{64})$/.exec(token);
    if (!match) throw missing();
    const [, owner, expires, proof] = match;
    const remaining = Number(expires) - now();
    if (remaining <= 0 || remaining > DELIVERY_MS ||
        !timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(signature(owner, id, expires), 'hex'))) throw missing();
    return read(owner, id, head);
  }

  return { deliveryReady: Boolean(origin), upload, select, delivery, readDelivery,
    list: userId => listByKey(accountKey(userId)), read: (userId, id, head) => read(accountKey(userId), id, head) };
}

module.exports = { runFileInputs, createInputFileStore, supportsInputFiles, resolveInputFiles, attachmentIds, accountFromScope, LIBRARY_PATH, DELIVERY_PATH, MAX_REQUEST_BYTES };
