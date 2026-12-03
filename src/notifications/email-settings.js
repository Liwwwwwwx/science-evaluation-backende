'use strict';

const nodemailer = require('nodemailer');

const DEFAULT_CONFIG = Object.freeze({ enabled: false, senderName: '', senderEmail: '', recipients: ['xianghuir@foxmail.com'] });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const failure = (status, code, message) => Object.assign(new Error(message), { status, code });

function text(value, max) {
  if (value == null) return '';
  if (typeof value !== 'string') throw failure(400, 'EMAIL_SETTINGS_INVALID', '邮件配置格式无效');
  const result = value.trim();
  if (result.length > max) throw failure(400, 'EMAIL_SETTINGS_INVALID', '邮件配置内容过长');
  return result;
}
function email(value) {
  const result = text(value, 200).toLowerCase();
  if (!result || !EMAIL_RE.test(result)) throw failure(400, 'EMAIL_SETTINGS_INVALID', '请输入有效的邮箱地址');
  return result;
}
function normalizeConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure(400, 'EMAIL_SETTINGS_INVALID', '邮件配置格式无效');
  if (typeof value.enabled !== 'boolean') throw failure(400, 'EMAIL_SETTINGS_INVALID', '请选择是否启用邮件日报');
  const senderName = text(value.senderName, 100);
  const senderEmail = value.senderEmail ? email(value.senderEmail) : '';
  if (!Array.isArray(value.recipients) || value.recipients.length > 20) throw failure(400, 'EMAIL_SETTINGS_INVALID', '收件人需为 0 至 20 个邮箱');
  const recipients = [...new Set(value.recipients.map(email))];
  if (value.enabled && (!senderEmail || !recipients.length)) throw failure(400, 'EMAIL_SETTINGS_INVALID', '启用邮件日报前请填写发件邮箱和至少一个收件人');
  return { enabled: value.enabled, senderName, senderEmail, recipients };
}

function createEmailSettings({ pool, env = process.env, transportFactory = nodemailer.createTransport } = {}) {
  let checked;
  async function db() {
    if (!checked) checked = pool.query('SELECT current_database() AS name').then(result => {
      if (!['science_admin', 'science_evaluation'].includes(result.rows[0]?.name)) throw new Error('邮件配置仅允许使用测评数据库');
      return pool;
    }).catch(error => { checked = null; throw error; });
    return checked;
  }
  async function storageReady() {
    const result = await (await db()).query("SELECT to_regclass('public.evaluation_email_settings') IS NOT NULL AS ready");
    return result.rows[0]?.ready === true;
  }
  async function get() {
    if (!await storageReady()) return { storageReady: false, config: { ...DEFAULT_CONFIG }, version: 0 };
    const { rows } = await (await db()).query('SELECT enabled,sender_name,sender_email,recipients,version FROM public.evaluation_email_settings WHERE id=1');
    const row = rows[0];
    if (!row) return { storageReady: true, config: { ...DEFAULT_CONFIG }, version: 0 };
    return { storageReady: true, version: row.version, config: { enabled: row.enabled === true, senderName: row.sender_name || '', senderEmail: row.sender_email || '', recipients: Array.isArray(row.recipients) ? row.recipients : [] } };
  }
  async function save(input, actor) {
    if (!await storageReady()) throw failure(503, 'EMAIL_SETTINGS_MIGRATION_REQUIRED', '邮件配置存储尚未迁移');
    const version = Number(input?.version);
    if (!Number.isInteger(version) || version < 0) throw failure(400, 'EMAIL_SETTINGS_VERSION_INVALID', '邮件配置版本无效');
    const config = normalizeConfig(input?.config);
    const result = await (await db()).query(`UPDATE public.evaluation_email_settings
      SET enabled=$1,sender_name=$2,sender_email=$3,recipients=$4::jsonb,version=version+1,updated_by=$5,updated_at=now()
      WHERE id=1 AND version=$6 RETURNING version`, [config.enabled, config.senderName, config.senderEmail, JSON.stringify(config.recipients), String(actor), version]);
    if (!result.rowCount) throw failure(409, 'EMAIL_SETTINGS_CHANGED', '邮件配置已被修改，请刷新后重试');
    return get();
  }
  function smtp() {
    const host = String(env.EVALUATION_SMTP_HOST || '').trim();
    const user = String(env.EVALUATION_SMTP_USER || '').trim();
    const pass = String(env.EVALUATION_SMTP_PASSWORD || '');
    const port = Number(env.EVALUATION_SMTP_PORT || 465);
    const secure = String(env.EVALUATION_SMTP_SECURE || 'true') !== 'false';
    return { host, user, pass, port, secure, configured: Boolean(host && user && pass && Number.isInteger(port) && port > 0) };
  }
  async function send({ date, markdown, url = '' } = {}) {
    const smtpConfig = smtp();
    if (!smtpConfig.configured) return { sent: false, reason: 'smtp-unconfigured' };
    const current = await get();
    const config = current.config;
    if (!current.storageReady || !config.enabled || !config.senderEmail || !config.recipients.length) return { sent: false, reason: 'disabled' };
    try {
      const transporter = transportFactory({ host: smtpConfig.host, port: smtpConfig.port, secure: smtpConfig.secure,
        auth: { user: smtpConfig.user, pass: smtpConfig.pass }, connectionTimeout: 10000,greetingTimeout: 10000, socketTimeout: 20000 });
      const body = [String(markdown || '').trim(), url ? `\n查看报告：${url}` : ''].filter(Boolean).join('\n\n');
      await transporter.sendMail({
        from: config.senderName ? { name: config.senderName, address: config.senderEmail } : config.senderEmail,
        to: config.recipients,
        subject: `【Science 测评日报】${date}`,
        text: body || `${date} 测评日报暂无可读内容。`,
      });
      return { sent: true };
    } catch (error) {
      return { sent: false, reason: 'request-failed', error: error?.message || '邮件发送失败' };
    }
  }
  return { storageReady, get, save, smtp, send };
}

module.exports = { createEmailSettings, normalizeConfig };
