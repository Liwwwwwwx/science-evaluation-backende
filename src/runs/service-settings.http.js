const { canManageAccounts } = require('../auth/accounts');
const { TeamServiceError } = require('../errors');
const { previewServiceImport } = require('./service-settings-import');

async function handleServiceSettings({ req, res, user, serviceSettings, publicOrigin, readBody, reply, test = false, preview = false }) {
  if (!canManageAccounts(user)) throw new TeamServiceError(403, 'FORBIDDEN', '仅 admin 可管理测评服务');
  if (!serviceSettings) throw new TeamServiceError(503, 'SERVICE_SETTINGS_UNAVAILABLE', '服务配置存储尚未启用');
  if (!test && !preview && req.method === 'GET') return reply(res, 200, await serviceSettings.list());
  if (req.method !== 'POST') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
  if (req.headers.origin !== publicOrigin || req.headers['sec-fetch-site'] === 'cross-site') throw new TeamServiceError(403, 'INVALID_ORIGIN', '请求来源无效');
  if (preview) return reply(res, 200, await previewServiceImport(serviceSettings, await readBody(req, 512 * 1024)));
  if (test) {
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    try {
      const result = await serviceSettings.test(await readBody(req, 128 * 1024), { signal: controller.signal });
      if (!res.destroyed) return reply(res, 200, result);
      return;
    } finally { res.off('close', disconnect); }
  }
  // 出题配置包含提示词和多个案例，单次保存可能超过旧的 8 KiB 地址配置上限。
  return reply(res, 200, await serviceSettings.save(await readBody(req, 512 * 1024), String(user.id)));
}

module.exports = { handleServiceSettings };
