const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, hkdfSync, randomBytes, createCipheriv, createDecipheriv, randomUUID } = require('node:crypto');
const { TeamServiceError } = require('../errors');
const { createProductEvaluators } = require('./alpha-product-chat');

function problem(status, message) { return new TeamServiceError(status, 'ALPHA_PRODUCT_ACCOUNT', message); }

function createProductAccounts(env, defaults, fetchImpl = fetch) {
  const origin = env.EVALUATION_ALPHA_WEB_ORIGIN;
  const directory = env.EVALUATION_ALPHA_ACCOUNTS_DIR || (env.EVALUATION_INPUT_FILES_DIR
    ? path.join(path.dirname(path.resolve(env.EVALUATION_INPUT_FILES_DIR)), 'alpha-product-accounts')
    : path.join(__dirname, '../../.local/alpha-product-accounts'));
  const secret = env.EVALUATION_ALPHA_ACCOUNTS_SECRET || env.EVALUATION_SERVICE_TOKEN;
  if (Buffer.byteLength(secret || '') < 32) throw Error('个人产品账号加密密钥至少需要 32 字节');
  const key = hkdfSync('sha256', secret, '', 'evaluation/alpha-product-accounts/v1', 32);
  const hasDefault = Boolean(env.EVALUATION_ALPHA_WEB_ACCOUNT && env.EVALUATION_ALPHA_WEB_PASSWORD);
  const filename = owner => path.join(directory, createHash('sha256').update(String(owner)).digest('hex'));
  const aad = owner => Buffer.from(JSON.stringify([origin, String(owner)]));
  const cache = new Map();

  async function read(owner) {
    let bytes;
    try { bytes = await fs.readFile(filename(owner)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    try {
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAAD(aad(owner));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
    } catch {
      throw new TeamServiceError(409, 'PRODUCT_REBIND_REQUIRED', '无法读取已保存的产品凭据，请重新绑定账号');
    }
  }

  function personal(owner, record) {
    return createProductEvaluators({ EVALUATION_ALPHA_WEB_ORIGIN: origin, EVALUATION_ALPHA_WEB_ACCOUNT: record.account,
      EVALUATION_ALPHA_WEB_PASSWORD: record.password }, fetchImpl, { owner: String(owner), userId: record.userId });
  }

  async function resolve(owner, session) {
    if (session && !session.credentialOwner) return defaults;
    if (session && String(owner) !== session.credentialOwner) throw problem(403, '仅创建此产品会话的测评账号可以继续操作');
    if (!owner) return defaults;
    const record = await read(owner);
    if (session && (!record || record.userId !== session.userId)) throw problem(409, '请重新绑定创建此对话时使用的 ALPHA 产品账号');
    if (!record) return defaults;
    const cached = cache.get(String(owner));
    if (cached?.revision === record.revision) return cached.evaluators;
    const evaluators = personal(owner, record);
    if (cache.size >= 128) cache.delete(cache.keys().next().value);
    cache.set(String(owner), { revision: record.revision, evaluators });
    return evaluators;
  }

  function view(record) { return { account: record?.account || null, hasDefault }; }
  return {
    resolve,
    async get(owner) {
      try { return view(await read(owner)); }
      catch (error) {
        if (error.code !== 'PRODUCT_REBIND_REQUIRED') throw error;
        return { ...view(null), needsRebind: true };
      }
    },
    async save(owner, input) {
      const account = typeof input.account === 'string' && input.account.trim();
      const password = input.password;
      if (!account || account.length > 256 || typeof password !== 'string' || !password || password.length > 1024) throw problem(400, '请输入有效的 ALPHA 账号和密码');
      const record = { account, password, revision: randomUUID() };
      record.userId = await Object.values(personal(owner, record))[0].verifyAccount();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aad(owner));
      const data = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const dest = filename(owner);
      const tmp = dest + '.' + record.revision;
      try {
        await fs.writeFile(tmp, Buffer.concat([iv, cipher.getAuthTag(), data]), { flag: 'wx', mode: 0o600 });
        await fs.rename(tmp, dest);
      } finally { await fs.rm(tmp, { force: true }); }
      cache.delete(String(owner));
      return view(record);
    },
    async clear(owner) {
      await fs.rm(filename(owner), { force: true });
      cache.delete(String(owner));
      return view(null);
    },
  };
}
module.exports = { createProductAccounts };
