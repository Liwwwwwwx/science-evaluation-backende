const { createHash } = require('node:crypto');
const { readRunArtifact, getRunArtifactUrl, artifactOriginAllowed, runArtifactAllowed, MAX_ARTIFACT_BYTES } = require('../runs/artifacts');
const { scoreView } = require('./score-view');
const { prepareScoringImage } = require('./image-preview');
const { sendableArtifactUrl } = require('./single-run-input');

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_CANDIDATES = 100;
const MAX_REMOTE_IMAGE_TOTAL_BYTES = 64 * 1024 * 1024;
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|avif|svg)$/i;

function imageMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

function markdownImages(text, add) {
  let fence = '';
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !line.slice(marker[0].length).trim()) fence = '';
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    if (/^(?: {4}|\t)/.test(line)) continue;
    const visible = line.replace(/(`+)[^`]*\1/g, '');
    for (const match of visible.matchAll(/!\[[^\]\n]{0,500}\]\(\s*(?:<([^>\n]+)>|([^\s)]+))/g)) add(match[1] || match[2]);
  }
}

function discoverRunImages(job) {
  const details = job.run?.details || {};
  let base;
  try { base = new URL(job.run?.serviceAddress); if (base.protocol === 'ws:') base.protocol = 'http:'; if (base.protocol === 'wss:') base.protocol = 'https:'; } catch { base = undefined; }
  const found = []; const seen = new Set(); let overflow = false; let external = 0;
  function add(value, { artifact } = {}) {
    if (typeof value !== 'string' || !value.trim()) return;
    if (/^data:image\//i.test(value.trim())) {
      const data = value.trim();
      if (seen.has(data)) return;
      seen.add(data);
      if (found.length >= MAX_CANDIDATES) { overflow = true; return; }
      found.push({ id: `image:${found.length + 1}`, inline: data.length <= Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 100 ? data : null });
      return;
    }
    const raw = value.trim();
    let url;
    if (raw.length <= 8192) try { url = new URL(raw, base); } catch {}
    const address = url && ['http:', 'https:'].includes(url.protocol) ? url.href : null;
    const key = address || raw;
    if (seen.has(key)) return;
    seen.add(key);
    // 只有运行产物和产物代理允许读取的地址属于评分输入；正文引用的外部图片只计数，不参与输入完整性判定。
    const allowed = address && (artifact ? runArtifactAllowed(job, { ...artifact, url: address }) : artifactOriginAllowed(job, address));
    if (!artifact && !allowed) { external++; return; }
    if (found.length >= MAX_CANDIDATES) { overflow = true; return; }
    found.push({ id: `image:${found.length + 1}`, ...(address ? { url: address } : {}),
      ...(artifact ? { artifact } : {}), ...(!allowed ? { blocked: true } : {}) });
  }
  for (const file of Array.isArray(details.artifacts) ? details.artifacts : []) {
    if (!file || typeof file !== 'object') continue;
    const url = typeof file.url === 'string' ? file.url : '';
    let path = ''; try { path = new URL(url, base).pathname; } catch {}
    if (IMAGE_EXT.test(path) || IMAGE_EXT.test(String(file.name || '')) || /^image\//i.test(String(file.mime_type || file.contentType || ''))) add(url, { artifact: file });
  }
  const display = Array.isArray(details.displayEvents) ? details.displayEvents : [];
  const texts = [String(job.answer || ''), ...display.filter(event => ['display.team_output', 'display.final_answer'].includes(event.type)).map(event => {
    const value = event.phase === 'end' && typeof event.content === 'string' ? event.content : event.delta;
    return typeof value === 'string' ? value : '';
  })];
  for (const text of texts) {
    const view = scoreView(text);
    markdownImages(view.compact, add);
    for (const viewer of view.viewers) {
      if (!['HTML_IMAGE', 'IMAGE_VIEWER', 'MaterialsPNG'].includes(viewer.type)) continue;
      const value = viewer.data?.src || viewer.data?.url || viewer.data?.image_url;
      add(value);
    }
  }
  return { candidates: found, overflow, external };
}

async function readRunImages(job, discovery, { readArtifact = readRunArtifact, signal } = {}) {
  const candidates = discovery.candidates.filter(item => !item.blocked);
  // 临时替换产物索引，仍由现有代理核验运行来源、任务路径、重定向和文件类型。
  const run = { ...job, run: { ...job.run, details: { ...job.run?.details, artifacts: candidates.map(item => ({ ...item.artifact, url: item.url || '' })) } } };
  const loaded = await Promise.all(candidates.map(async (item, index) => {
    try {
      if (!item.url) {
        const match = /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(item.inline || '');
        if (!match) return null;
        const bytes = Buffer.from(match[1], 'base64');
        if (bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64').replace(/=+$/, '') !== match[1].replace(/=+$/, '')) return null;
        const mime = imageMime(bytes);
        return mime ? { id: item.id, bytes, mime } : null;
      }
      const file = await readArtifact(run, index, { maxBytes: MAX_IMAGE_BYTES, signal });
      const mime = imageMime(file.body);
      if (!mime || file.body.length > MAX_IMAGE_BYTES) return null;
      return { id: item.id, bytes: file.body, mime, ...(item.artifact?.name && { filename: file.filename }) };
    } catch { return null; }
  }));
  const images = []; let total = 0;
  for (const item of loaded) {
    if (!item || total + item.bytes.length > MAX_TOTAL_BYTES) continue;
    const prepared = await prepareScoringImage(item.bytes, { signal });
    const sentBytes = prepared?.bytes || item.bytes.length;
    if (total + sentBytes > MAX_TOTAL_BYTES) continue;
    total += sentBytes;
    images.push({ id: item.id, dataUrl: prepared?.dataUrl || `data:${item.mime};base64,${item.bytes.toString('base64')}`, ...(prepared ? { preview: prepared.preview } : {}), ...(item.filename && { filename: item.filename }) });
  }
  return images;
}

async function readRunImageUrls(job, discovery, { byUrl, readArtifact = readRunArtifact, resolveArtifactUrl = getRunArtifactUrl, signal } = {}) {
  const images = [];
  const hashes = new Set();
  let duplicates = 0;
  let total = 0;
  for (const item of discovery.candidates) {
    if (signal?.aborted) break;
    if (item.blocked || !item.url) continue;
    const artifact = { ...item.artifact, url: item.url };
    const run = { ...job, run: { ...job.run, details: { ...job.run?.details, artifacts: [artifact] } } };
    try {
      const url = byUrl?.has(item.url) ? byUrl.get(item.url) : sendableArtifactUrl(await resolveArtifactUrl(run, 0, { signal }));
      if (!url) continue;
      // 读取原图验证格式、像素尺寸并去重；超限图片只生成请求内的评分副本。
      run.run.details.artifacts[0] = { ...artifact, url };
      const { body, filename } = await readArtifact(run, 0, { maxBytes: MAX_ARTIFACT_BYTES, signal });
      if (!imageMime(body) || body.length > MAX_ARTIFACT_BYTES) continue;
      const sha256 = createHash('sha256').update(body).digest('hex');
      if (hashes.has(sha256)) { duplicates++; continue; }
      if (total + body.length > MAX_REMOTE_IMAGE_TOTAL_BYTES) continue;
      hashes.add(sha256);
      total += body.length;
      const prepared = await prepareScoringImage(body, { signal });
      images.push({ id: item.id, filename: filename || item.artifact?.name, sha256,
        ...(prepared ? { dataUrl: prepared.dataUrl, preview: prepared.preview } : { url }) });
    } catch (error) {
      if (error.code === 'IMAGE_PREPARATION_FAILED' || signal?.aborted) throw error;
      // 无法读取的图片保留为未发送，缩放失败则明确终止。
    }
  }
  return { images, duplicates };
}

module.exports = { discoverRunImages, readRunImages, readRunImageUrls, imageMime, MAX_IMAGE_BYTES, MAX_TOTAL_BYTES };
