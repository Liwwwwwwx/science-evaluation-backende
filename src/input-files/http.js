const { LIBRARY_PATH, DELIVERY_PATH, MAX_REQUEST_BYTES } = require('./store');
const { TeamServiceError } = require('../errors');

function output(res, { file, body }) {
  const name = encodeURIComponent(file.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.size,
    'Content-Disposition': `attachment; filename*=UTF-8''${name}`, 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': 'sandbox; default-src \'none\'', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
  res.end(body);
}

async function handleInputFiles({ req, res, url, store, user, publicOrigin, runWriteEnabled, readBody, reply }) {
  if (!store) throw new TeamServiceError(503, 'INPUT_FILES_UNAVAILABLE', '附件存储尚未启用');
  if (!user.permissions.includes('team-services:read')) throw new TeamServiceError(403, 'FORBIDDEN', '没有文件查看权限');
  if (url.pathname === LIBRARY_PATH && req.method === 'GET') return reply(res, 200, { files: store.list(user.id), deliveryReady: store.deliveryReady });
  if (url.pathname === LIBRARY_PATH && req.method === 'POST') {
    if (!runWriteEnabled || !user.permissions.includes('team-services:write')) throw new TeamServiceError(403, 'FORBIDDEN', '没有文件上传权限');
    if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
    return reply(res, 201, { file: store.upload(user.id, await readBody(req, MAX_REQUEST_BYTES)) });
  }
  const id = url.pathname.slice(LIBRARY_PATH.length + 1);
  if (['GET', 'HEAD'].includes(req.method) && /^[a-f0-9]{64}$/.test(id)) return output(res, store.read(user.id, id, req.method === 'HEAD'));
  throw new TeamServiceError(404, 'INPUT_FILE_NOT_FOUND', '文件不存在或无法访问');
}

function handleInputFileDelivery({ req, res, url, store }) {
  const match = /^([a-f0-9]{64})\/[^/]+$/.exec(url.pathname.slice(DELIVERY_PATH.length + 1));
  if (!store || !match || !['GET', 'HEAD'].includes(req.method)) throw new TeamServiceError(404, 'INPUT_FILE_NOT_FOUND', '文件不存在或无法访问');
  return output(res, store.readDelivery(match[1], url.searchParams.get('token'), req.method === 'HEAD'));
}

module.exports = { handleInputFiles, handleInputFileDelivery };
