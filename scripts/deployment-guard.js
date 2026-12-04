'use strict';

// 仅供服务器上的发布脚本调用。凭据从私有环境文件读取，不放入命令行。
async function deploymentGuard(action, { env = process.env, request = fetch } = {}) {
  if (!['prepare', 'resume'].includes(action)) throw Error('Invalid deployment guard action');
  const port = Number(env.PORT || 7714);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !env.EVALUATION_SERVICE_TOKEN) throw Error('Deployment guard configuration unavailable');
  let response;
  try {
    response = await request(`http://127.0.0.1:${port}/api/internal/deployment/${action}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${env.EVALUATION_SERVICE_TOKEN}` },
    });
  } catch {
    throw Error('Cannot verify running backend; deployment deferred');
  }
  // 老版本没有该接口，只有未配置追问目录时才允许首次升级。
  if (response.status === 404 && !env.EVALUATION_RESEARCH_TURNS_DIR) return;
  if (response.status === 409) throw Error('Active follow-ups: deployment deferred; rerun after completion');
  if (!response.ok) throw Error('Deployment guard unavailable; verify backend version and configuration before deployment');
  const result = await response.json().catch(() => null);
  if (result?.ok !== true) throw Error('Invalid deployment guard response; deployment deferred');
}

if (require.main === module) deploymentGuard(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { deploymentGuard };
