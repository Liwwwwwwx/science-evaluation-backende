const { canManageAccounts } = require('../auth/accounts');
const { TeamServiceError } = require('../errors');

async function handleServiceProfile({ req, res, url, user, serviceProfile, reply }) {
  if (!canManageAccounts(user)) throw new TeamServiceError(403, 'FORBIDDEN', '仅 admin 可查看服务画像');
  if (!serviceProfile) throw new TeamServiceError(503, 'SERVICE_PROFILE_UNAVAILABLE', '服务画像尚未配置');
  if (req.method !== 'GET') throw new TeamServiceError(405, 'METHOD_NOT_ALLOWED', '请求方式不支持');
  const days = Number(url.searchParams.get('days') || 30);
  return reply(res, 200, await serviceProfile.get({
    serviceKey: url.searchParams.get('service') || '',
    days,
    judge: url.searchParams.get('judge') || 'deepSeekScore',
  }));
}

module.exports = { handleServiceProfile };
