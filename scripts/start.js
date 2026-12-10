const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

function port(value, fallback) {
  const number = Number(value || fallback);
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('数据库隧道端口无效');
  return number;
}
function tunnelConfig(env) {
  if (env.EVALUATION_DB_TUNNEL_ENABLED !== 'true') return null;
  const host = String(env.EVALUATION_DB_TUNNEL_HOST || '').trim();
  const user = String(env.EVALUATION_DB_TUNNEL_USER || '').trim();
  if (!host || !user || host.startsWith('-') || user.startsWith('-')) throw new Error('数据库隧道服务器或用户未配置');
  const localPort = port(env.EVALUATION_DB_TUNNEL_LOCAL_PORT, 15433);
  let db;
  try { db = new URL(env.EVALUATION_DATABASE_URL); } catch { throw new Error('数据库连接未配置'); }
  if (!['127.0.0.1', 'localhost'].includes(db.hostname) || Number(db.port) !== localPort || db.pathname !== '/science_evaluation') throw new Error('数据库连接与本地隧道不匹配');
  return { host, user, localPort, remotePort: port(env.EVALUATION_DB_TUNNEL_REMOTE_PORT, 5432), sshPort: port(env.EVALUATION_DB_TUNNEL_SSH_PORT, 22) };
}
function isOpen(portNumber) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port: portNumber });
    const done = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(500); socket.once('connect', () => done(true)); socket.once('error', () => done(false)); socket.once('timeout', () => done(false));
  });
}
async function main() {
  const config = tunnelConfig(process.env);
  const backendPort = port(process.env.PORT, 7714);
  let ssh = null; let backend = null; let stopping = false;
  const stop = () => { if (stopping) return; stopping = true; backend?.kill('SIGTERM'); ssh?.kill('SIGTERM'); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    console.info(`本地启动器收到 ${signal}，正在停止评测后端与数据库隧道`);
    stop();
  });

  async function openTunnel() {
    if (await isOpen(config.localPort)) throw new Error('数据库隧道本地端口已被占用，未复用未知连接');
    if (stopping) return null;
    const connection = spawn('ssh', ['-N', '-C', '-L', `127.0.0.1:${config.localPort}:127.0.0.1:${config.remotePort}`, '-l', config.user, '-p', String(config.sshPort),
      '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', config.host], { stdio: 'inherit' });
    ssh = connection;
    let closed = false;
    connection.once('error', () => { if (!stopping) console.error('无法启动 SSH 进程'); });
    const disconnected = new Promise(resolve => connection.once('close', () => {
      closed = true;
      if (ssh === connection) ssh = null;
      resolve();
    }));
    for (let i = 0; i < 40 && !stopping && !closed; i++) {
      if (await isOpen(config.localPort) && !closed && !stopping) return { disconnected };
      await delay(200);
    }
    if (!closed) connection.kill('SIGTERM');
    await disconnected;
    if (stopping) return null;
    throw new Error('数据库隧道未就绪');
  }

  async function keepTunnel(tunnel) {
    while (!stopping) {
      await tunnel.disconnected;
      if (stopping) return;
      // 本地专项运行通过独立连接收取终态，SSH 中断只影响远端数据库访问。
      console.error('数据库隧道已断开，保留评测后端并重新连接');
      let retryMs = 2000;
      for (;;) {
        await delay(retryMs, undefined, { ref: false });
        if (stopping) return;
        try {
          tunnel = await openTunnel();
          if (!tunnel) return;
          console.info('数据库隧道已恢复');
          break;
        } catch (error) {
          console.error(error.message);
          retryMs = Math.min(retryMs * 2, 30000);
        }
      }
    }
  }

  if (await isOpen(backendPort)) throw new Error('评测后端端口已被占用，请检查现有实例');
  if (stopping) return;
  const tunnel = config ? await openTunnel() : null;
  if (stopping) return;
  const watch = process.argv.includes('--watch');
  const args = [...(watch ? ['--watch', '--watch-preserve-output'] : []), path.join(__dirname, '../src/server.js')];
  backend = spawn(process.execPath, args, { stdio: 'inherit', env: process.env });
  backend.once('error', () => { console.error('评测后端启动失败'); stop(); process.exitCode = 1; });
  backend.once('exit', (code, signal) => {
    if (stopping) return;
    console.error(`评测后端意外退出（${signal || code}）`);
    process.exitCode = code || 1;
    stop();
  });
  if (tunnel) void keepTunnel(tunnel);
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { tunnelConfig };
