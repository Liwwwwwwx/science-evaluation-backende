const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');
const { TeamServiceError } = require('../errors');

const MAX_BYTES = 1024 * 1024;
const MAX_REQUEST_BYTES = 64 * 1024;
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
function invalid(message) { throw new TeamServiceError(400, 'SERVICE_SETTINGS_INVALID', message); }
function json(text, label) {
  try { return JSON.parse(text); } catch { invalid(`${label}不是有效的 JSON`); }
}
function fieldPath(value, label, optional = false) {
  if (optional && value === '') return '';
  if (typeof value !== 'string' || value.length > 200 || !/^(\$|[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*)$/.test(value)
      || value.split('.').some(key => FORBIDDEN.has(key))) invalid(`${label}请填写字段路径，例如 data.answer`);
  return value;
}
function readPath(value, path) {
  if (path === '$') return value;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

function validateProtocol(input, address) {
  if (address && !/^wss?:\/\//.test(address)) invalid('接入地址仅支持 ws:// 或 wss://');
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('请填写自定义接入配置');
  if (typeof input.requestJson !== 'string' || Buffer.byteLength(input.requestJson) > MAX_REQUEST_BYTES) invalid('请求 JSON 不能超过 64 KiB');
  const request = json(input.requestJson, '请求');
  if (!request || typeof request !== 'object' || Array.isArray(request)) invalid('请求 JSON 必须是一个对象');
  let hasQuestion = false;
  function inspect(value, depth = 0) {
    if (depth > 20) invalid('请求 JSON 嵌套过深');
    if (typeof value === 'string') {
      for (const match of value.matchAll(/\{\{(.*?)\}\}/g)) {
        if (!['question', 'taskId', 'history', 'files'].includes(match[1])) invalid('请求只支持 {{question}}、{{taskId}}、{{history}}、{{files}} 变量');
        if (match[1] === 'question') hasQuestion = true;
        if (['history', 'files'].includes(match[1]) && value !== match[0]) invalid(`${match[0]} 必须独占一个字段值`);
      }
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (FORBIDDEN.has(key) || key.includes('{{')) invalid('请求 JSON 包含不支持的字段名');
        inspect(child, depth + 1);
      }
    }
  }
  inspect(request);
  if (!hasQuestion) invalid('请求 JSON 需要包含 {{question}}，用于填入每道测评题目');
  const textPath = fieldPath(input.textPath, '回答字段');
  if (!['append', 'replace'].includes(input.textMode)) invalid('回答接收方式无效');
  const donePath = fieldPath(input.donePath ?? '', '结束字段', true);
  if (!donePath) invalid('WebSocket 需要填写结束字段，避免把连接断开误认为回答完成');
  const doneValueJson = input.doneValueJson ?? 'true';
  if (typeof doneValueJson !== 'string' || doneValueJson.length > 1000) invalid('结束值无效');
  const doneValue = json(doneValueJson, '结束值');
  if (doneValue !== null && typeof doneValue === 'object') invalid('结束值只能是字符串、数字、布尔值或 null');
  return { requestJson: input.requestJson, textPath, textMode: input.textMode, donePath, doneValueJson,
    errorPath: fieldPath(input.errorPath ?? '', '错误字段', true) };
}

function renderRequest(protocol, { question, taskId, history = [], files = [] }) {
  function render(value) {
    if (typeof value === 'string') {
      if (value === '{{history}}') return history;
      if (value === '{{files}}') return files;
      return value.replace(/\{\{(question|taskId)\}\}/g, (_, key) => key === 'question' ? question : taskId);
    }
    if (Array.isArray(value)) return value.map(render);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, render(child)]));
    return value;
  }
  const payload = render(JSON.parse(protocol.requestJson));
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_BYTES) invalid('填入题目后的请求超过 1 MiB');
  return payload;
}

function redact(value, depth = 0) {
  if (depth > 20) return '[内容过深]';
  if (Array.isArray(value)) return value.map(item => redact(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
    /token|secret|password|authorization|api[-_]?key|cookie/i.test(key) ? '[已隐藏]' : redact(child, depth + 1)]));
  if (typeof value === 'string') return value
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, '$1 [已隐藏]')
    .replace(/(\b(?:access_token|refresh_token|token|secret|password|authorization|api[-_]?key|cookie)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[已隐藏]');
  return value;
}

// 地址必须由 service-settings 校验后传入；底层传输单独导出以便使用本地假服务验证。
function runJsonExchange({ address, protocol, payload, timeoutMs = 60 * 60 * 1000, maxReceivedBytes = MAX_BYTES, diagnostics = false,
  onText = () => {}, onTextReset = () => {}, onJsonFrame, signal }) {
  const started = Date.now();
  let socket, timer, settled = false, connected = false, messageCount = 0, bytes = 0, answer = '';
  const frames = [];
  let previewBytes = 0, previewsTruncated = false, ignoredTextFrames = 0;
  const doneValue = JSON.parse(protocol.doneValueJson);
  let resolve;
  const completion = new Promise(done => { resolve = done; });
  const abort = () => finish('测试或运行已取消；上游任务是否停止无法确认');
  function finish(error = null) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
    resolve({ status: error ? 'error' : 'done', error, elapsedMs: Date.now() - started,
      ...(diagnostics ? { connected, messageCount, answer: redact(answer).slice(0, 8000), frames, previewsTruncated, ignoredTextFrames,
        request: JSON.stringify(redact(payload), null, 2).slice(0, 8000) } : {}) });
  }
  function receive(raw) {
    if (settled) return;
    messageCount++;
    let data;
    let plainText = false;
    try { data = JSON.parse(raw); } catch { data = raw; plainText = true; }
    if (onJsonFrame && data && typeof data === 'object' && !Array.isArray(data)) {
      try {
        const action = onJsonFrame(data);
        if (action === true) { finish(); return; }
        if (action === false) return;
      } catch { finish('无法解析服务结果'); return; }
    }
    if (diagnostics) {
      const preview = plainText ? `[文本] ${redact(raw)}` : `[JSON] ${JSON.stringify(redact(data), null, 2)}`;
      if (frames.length < 20 && previewBytes < 32000) {
        const bounded = preview.slice(0, Math.min(4000, 32000 - previewBytes));
        frames.push(bounded); previewBytes += bounded.length;
        if (bounded.length < preview.length) previewsTruncated = true;
      } else previewsTruncated = true;
    }
    const upstreamError = protocol.errorPath && readPath(data, protocol.errorPath);
    if (upstreamError) { finish('对方返回错误，请查看回包和错误字段'); return; }
    // 文本结束帧是控制消息，不能被拼入回答；仅有开始/结束标记不算问答通过。
    const done = Object.is(readPath(data, protocol.donePath), doneValue);
    if (protocol.donePath === '$' && done) {
      finish(answer.trim() ? null : '已收到结束标记，但未提取到回答，请检查回答字段'); return;
    }
    // 明确选择 [end] 作为文本结束标记时，匹配常用的 [start]/[end] 成对协议。
    if (typeof data === 'string' && protocol.donePath === '$' && doneValue === '[end]' && data === '[start]') return;
    if (plainText && protocol.textPath !== '$') ignoredTextFrames++;
    // $ 保留文本原始值（数字、布尔和 null 也可能是正文），JSON 对象/数组事件不拼入正文。
    const text = protocol.textPath === '$'
      ? (typeof data === 'string' ? data : data === null || typeof data !== 'object' ? raw : undefined)
      : readPath(data, protocol.textPath);
    if (text !== undefined && text !== null && typeof text !== 'string') { finish('回答字段不是字符串，请调整字段路径'); return; }
    if (typeof text === 'string') {
      const next = protocol.textMode === 'replace' ? text : answer + text;
      if (Buffer.byteLength(next) > MAX_BYTES) { finish('回答超过 1 MiB 上限'); return; }
      if (protocol.textMode === 'replace') onTextReset();
      answer = next; onText(text);
    }
    if (done) finish(answer.trim() ? null : '已收到结束标记，但未提取到回答，请检查回答字段');
  }
  timer = setTimeout(() => finish(connected ? '等待超时，尚未收到完整回答；上游任务是否停止无法确认' : '连接超时'), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) { abort(); return { completion, cancel: abort }; }
  try {
    socket = new WebSocket(address, { followRedirects: false, maxPayload: MAX_BYTES, handshakeTimeout: Math.min(timeoutMs, 15000) });
    socket.on('open', () => { if (!settled) { connected = true; socket.send(JSON.stringify(payload)); } });
    socket.on('message', (raw, binary) => {
      bytes += raw.length;
      if (binary) finish('暂不支持二进制 WebSocket 消息');
      else if (bytes > maxReceivedBytes) finish(`累计回包超过 ${maxReceivedBytes / MAX_BYTES} MiB 上限`);
      else receive(raw.toString());
    });
    socket.on('error', () => finish('WebSocket 连接或传输失败，请检查地址、TLS 和服务状态'));
    socket.on('close', () => finish('连接已关闭，但未收到结束标记'));
  } catch { finish('无法发起请求，请检查接入配置'); }
  return { completion, cancel: abort };
}

function createJsonEvaluator(address, config) {
  const protocol = validateProtocol(config, address);
  const supportsInputFiles = JSON.stringify(JSON.parse(protocol.requestJson)).includes('"{{files}}"');
  return {
    serviceAddress: address, serviceAdapterKey: 'custom-json', scoreMode: 'none', supportsInputFiles,
    async startQuestionRun({ question, history = [], inputFileMetadata }, { onText, onTextReset } = {}) {
      const taskId = `evaluation-${randomUUID()}`;
      const payload = renderRequest(protocol, { question, taskId, history, files: supportsInputFiles ? inputFileMetadata?.() : undefined });
      const exchange = runJsonExchange({ address, protocol, payload, onText, onTextReset });
      return { run: { id: taskId }, completion: exchange.completion, cancel: exchange.cancel };
    },
    async getRunQuality() { return { status: 'absent', quality: null, error: null }; },
  };
}

module.exports = { validateProtocol, renderRequest, runJsonExchange, createJsonEvaluator };
