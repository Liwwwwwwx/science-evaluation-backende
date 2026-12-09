const test = require('node:test');
const assert = require('node:assert/strict');
const { createEmailSettings, normalizeConfig } = require('../src/notifications/email-settings');

test('邮件配置校验发件人、收件人和启用条件', () => {
  const value = normalizeConfig({ enabled: true, senderName: 'Science', senderEmail: 'From@Example.com ', recipients: ['to@example.com', 'TO@example.com', 'other@example.com'] });
  assert.deepEqual(value, { enabled: true, senderName: 'Science', senderEmail: 'from@example.com', recipients: ['to@example.com', 'other@example.com'] });
  assert.throws(() => normalizeConfig({ enabled: true, senderEmail: '', recipients: ['to@example.com'] }), { code: 'EMAIL_SETTINGS_INVALID' });
  assert.throws(() => normalizeConfig({ enabled: true, senderEmail: 'bad', recipients: ['to@example.com'] }), { code: 'EMAIL_SETTINGS_INVALID' });
  assert.throws(() => normalizeConfig({ enabled: true, senderEmail: 'from@example.com', recipients: [] }), { code: 'EMAIL_SETTINGS_INVALID' });
});

test('邮件发送使用配置的发件人、收件人和 SMTP 环境', async () => {
  const pool = { query: async sql => {
    if (sql.includes('current_database')) return { rows: [{ name: 'science_evaluation' }] };
    if (sql.includes('to_regclass')) return { rows: [{ ready: true }] };
    if (sql.startsWith('SELECT enabled')) return { rows: [{ enabled: true, sender_name: 'Science', sender_email: 'from@example.com', recipients: ['to@example.com'], version: 1 }] };
    throw new Error(`unexpected query: ${sql}`);
  } };
  let sent = null;
  const service = createEmailSettings({ pool, env: { EVALUATION_SMTP_HOST: 'smtp.example.com', EVALUATION_SMTP_USER: 'smtp-user', EVALUATION_SMTP_PASSWORD: 'secret', EVALUATION_SMTP_PORT: '465' }, transportFactory: () => ({ sendMail: async message => { sent = message; } }) });
  const result = await service.send({ date: '2026-12-03', markdown: '# 日报', url: 'https://example.com/daily-reports/2026-12-03' });
  assert.equal(result.sent, true);
  assert.deepEqual(sent.from, { name: 'Science', address: 'from@example.com' });
  assert.deepEqual(sent.to, ['to@example.com']);
  assert.match(sent.subject, /2026-12-03/);
  assert.match(sent.text, /https:\/\/example.com/);
});

test('SMTP 未配置时不尝试发送', async () => {
  const service = createEmailSettings({ pool: { query: async () => { throw new Error('不应查询数据库'); } }, env: {} });
  assert.deepEqual(await service.send({ date: '2026-12-03' }), { sent: false, reason: 'smtp-unconfigured' });
});

test('日报邮件配置只允许内置 admin 读写，即使其他成员有测评写权限', async () => {
  const { handleDailyReports } = require('../src/daily-reports/http');
  const permissions = ['team-services:read', 'team-services:write'];
  const calls = [];
  const context = {
    url: new URL('http://localhost/api/evaluation/unified/daily-reports/email-settings'),
    reports: {}, publicOrigin: 'http://localhost',
    emailSettings: {
      get: async () => { calls.push('get'); return {}; },
      save: async () => { calls.push('save'); return {}; },
      smtp: () => ({ configured: false }),
    },
    readBody: async () => ({}), reply: (_res, status) => status,
  };
  for (const method of ['GET', 'POST']) {
    const req = { method, headers: { origin: context.publicOrigin } };
    await assert.rejects(handleDailyReports({ ...context, req, user: { username: 'member', permissions } }), { status: 403 });
  }
  assert.deepEqual(calls, []);
  for (const method of ['GET', 'POST']) {
    const req = { method, headers: { origin: context.publicOrigin } };
    assert.equal(await handleDailyReports({ ...context, req, user: { id: '1', username: 'admin', permissions } }), 200);
  }
  assert.deepEqual(calls, ['get', 'save']);
});
