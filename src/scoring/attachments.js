const { once } = require('node:events');
const { Worker } = require('node:worker_threads');
const { readRunArtifact, runArtifactAllowed, SOURCE_EXTENSIONS } = require('../runs/artifacts');
const { readCandidateCount } = require('./candidate-count');
const { VERIFIED_SOURCE } = require('../runs/lean-proof-evaluator');
const { OPENFOAM_KEY } = require('../runs/openfoam-evaluator');
const { zipEntries } = require('./zip-directory');
const { inspectGeometry } = require('./geometry-inspection');

const GEOMETRY_EXTENSIONS = new Set(['glb', 'gltf', 'stl', 'step', 'stp']);
const SUPPORTED = new Set(['pdf', 'csv', 'tsv', 'json', 'jsonl', 'md', 'markdown', 'txt', 'log', 'cif', ...SOURCE_EXTENSIONS, ...GEOMETRY_EXTENSIONS]);
const DOWNLOAD_ONLY = new Set(['zip', 'docx', 'xlsx', 'ipynb']);
const MAX_FILES = 6;
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const MAX_FILE_CHARS = 16000;
const MAX_TOTAL_CHARS = 48000;
// 单题不按字数/份数截取；以下只保护下载和解析内存，触发后停止评分。
const SINGLE_FILE_BYTES = 16 * 1024 * 1024;
const SINGLE_TOTAL_BYTES = 32 * 1024 * 1024;
const ATTACHMENT_RESOURCE_LIMIT = '附件超过本地读取保护上限，已停止评分，未截取部分内容评分';
const resourceLimit = () => Object.assign(new Error(ATTACHMENT_RESOURCE_LIMIT), { code: 'ATTACHMENT_RESOURCE_LIMIT' });
const MAX_PDF_PAGES = 20;
const decoder = new TextDecoder('utf-8', { fatal: true });
const OPENFOAM_ARCHIVE = 'openfoam-case.zip';
const OPENFOAM_EVIDENCE = ['run.log', 'summary.json', 'phase_flux_balance.json', 'phase_inventory.json', OPENFOAM_ARCHIVE, 'delivery_manifest.json', 'residuals.csv'];

function limitText(text, maxChars) {
  const end = /[\uD800-\uDBFF]/.test(text[maxChars - 1]) ? maxChars - 1 : maxChars;
  return text.length <= maxChars ? text : text.slice(0, end);
}

function endExcerpts(text, maxChars) {
  if (text.length <= maxChars) return text;
  const separator = '\n\n[中间内容省略]\n\n';
  if (maxChars <= separator.length + 2) return limitText(text, maxChars);
  const side = Math.floor((maxChars - separator.length) / 2);
  const end = text.length - side;
  return limitText(text, side) + separator + text.slice(end + Number(/[\uDC00-\uDFFF]/.test(text[end])));
}

function openFoamArchiveEvidence(body) {
  const files = [...zipEntries(body).keys()].filter(name => /^(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9_./-]{1,240}$/.test(name) && !name.startsWith('/'));
  const controlDict = files.filter(name => /(?:^|\/)system\/controlDict$/.test(name)).sort((a, b) => a.split('/').length - b.split('/').length)[0];
  const casePrefix = controlDict?.slice(0, -'system/controlDict'.length);
  const timeFields = files.flatMap(name => {
    if (casePrefix == null || !name.startsWith(casePrefix)) return [];
    const match = /^(\d+(?:\.\d+)?(?:e[+-]?\d+)?)\/(?:U|p_rgh|alpha\.water)(?:\.gz)?$/i.exec(name.slice(casePrefix.length));
    const time = Number(match?.[1]);
    return Number.isFinite(time) ? [{ name, time }] : [];
  });
  const finalTime = timeFields.reduce((latest, entry) => Math.max(latest, entry.time), 0);
  return { text: JSON.stringify({ inspection: '只读取 ZIP 文件目录，未解压或校验场内容',
    controlDict: controlDict || null,
    finalTimeFields: timeFields.filter(entry => entry.time === finalTime).map(entry => entry.name).slice(0, 30),
  }), partial: true };
}

async function pdfText(body, signal, { maxPages = MAX_PDF_PAGES, maxChars = MAX_FILE_CHARS, timeoutMs = 5000 } = {}) {
  if (!body.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw Error('PDF 文件头无效');
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  const worker = new Worker(require.resolve('./pdf-text-worker'), {
    workerData: { body, maxPages, maxChars: maxChars + 1 },
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 },
  });
  try {
    const [result] = await once(worker, 'message', { signal: stop });
    return result;
  } finally {
    await worker.terminate();
  }
}

async function readScoringAttachments(job, { maxChars, signal, readArtifact = readRunArtifact, redact, shouldRead, includeFixedReviewFiles = false } = {}) {
  const records = job.run?.details?.artifacts;
  const seen = new Set();
  const candidates = (Array.isArray(records) ? records : []).flatMap((file, index) => {
    if (file?.source === VERIFIED_SOURCE && runArtifactAllowed(job, file)) {
      return [{ index, id: `attachment:${index + 1}`, filename: redact(file.name), type: file.name.split('.').pop(), allowed: true, source: file.source }];
    }
    let url;
    try { url = new URL(file?.url); } catch { return []; }
    url.hash = '';
    let filename = url.pathname.split('/').pop();
    try { filename = decodeURIComponent(filename); } catch { /* 保留原文件名。 */ }
    const type = filename?.split('.').pop()?.toLowerCase();
    if ((!SUPPORTED.has(type) && !DOWNLOAD_ONLY.has(type)) || seen.has(url.href)) return [];
    seen.add(url.href);
    const displayName = shouldRead && typeof file?.name === 'string' && file.name.trim() ? file.name : filename;
    return [{ index, id: `attachment:${index + 1}`, filename: redact(displayName).slice(0, 200), type, url: url.href, allowed: runArtifactAllowed(job, file) }];
  }).filter(file => includeFixedReviewFiles || !shouldRead || shouldRead(file));
  if (!candidates.length) return { attachments: [], attachmentCoverage: null };

  const totalLimit = includeFixedReviewFiles ? SINGLE_TOTAL_BYTES : MAX_TOTAL_CHARS;
  let budget = Math.max(0, Math.min(maxChars ?? totalLimit, totalLimit));
  let downloadedBytes = 0;
  // OpenFoam 先看实际求解证据；其他服务维持源码优先。ID 按原产物位置生成。
  const openFoam = job.serviceKey === OPENFOAM_KEY;
  const supported = file => SUPPORTED.has(file.type) || (openFoam && file.type === 'zip' && file.filename === OPENFOAM_ARCHIVE);
  const rank = file => {
    const index = openFoam ? OPENFOAM_EVIDENCE.indexOf(file.filename) : -1;
    return index >= 0 ? index : OPENFOAM_EVIDENCE.length + Number(!SOURCE_EXTENSIONS.has(file.type));
  };
  // 固定审查也需要核对正文以外的交付；先保证题目明确要求的文件不被其他附件挤出读取名额。
  const requestedRank = file => includeFixedReviewFiles && shouldRead ? Number(!shouldRead(file)) : 0;
  const ordered = candidates.sort((a, b) => requestedRank(a) - requestedRank(b) || rank(a) - rank(b));
  // 来源不合规的记录不占下载名额，仍保留覆盖状态以便排查。
  const maxFiles = includeFixedReviewFiles ? candidates.length : openFoam ? OPENFOAM_EVIDENCE.length : MAX_FILES;
  const readable = new Set(includeFixedReviewFiles || budget ? ordered.filter(file => file.allowed && supported(file)).slice(0, maxFiles).map(file => file.id) : []);
  const readFile = async ({ index, id, filename, type, url, allowed }) => {
    const file = { id, filename, type };
    if (!allowed) return { ...file, state: 'blocked', reasonCode: 'SOURCE_BLOCKED', reason: '文件来源不在允许读取范围，未取得内容' };
    if (!supported(file)) return { ...file, state: 'unsupported' };
    if (!readable.has(id)) return { ...file, state: 'limited' };
    let stage = 'download';
    try {
      signal?.throwIfAborted();
      const perFileLimit = GEOMETRY_EXTENSIONS.has(type) ? 32 * 1024 * 1024 : SINGLE_FILE_BYTES;
      const maxBytes = includeFixedReviewFiles ? Math.min(perFileLimit, SINGLE_TOTAL_BYTES - downloadedBytes) : MAX_FILE_BYTES;
      if (includeFixedReviewFiles && maxBytes <= 0) throw resourceLimit();
      const { body } = await readArtifact(job, index, { signal, maxBytes });
      stage = 'parse';
      downloadedBytes += body.length;
      if (includeFixedReviewFiles && (body.length > maxBytes || downloadedBytes > SINGLE_TOTAL_BYTES)) throw resourceLimit();
      let result;
      if (type === 'zip') result = openFoamArchiveEvidence(body);
      else if (GEOMETRY_EXTENSIONS.has(type)) {
        const geometry = await inspectGeometry(body, type, { signal });
        result = { text: JSON.stringify(geometry), partial: geometry.status !== 'included', geometryInspection: geometry };
      } else if (type === 'pdf') {
        result = await pdfText(body, signal, includeFixedReviewFiles ? { maxPages: Infinity, maxChars: SINGLE_TOTAL_BYTES, timeoutMs: 30000 } : {});
        if (includeFixedReviewFiles && result.partial) throw resourceLimit();
      }
      else {
        const raw = decoder.decode(body);
        if (raw.includes('\0') || /^\s*(?:<!doctype html\b|<html\b)/i.test(raw)) return { ...file, state: 'unreadable', reasonCode: 'UNEXPECTED_CONTENT', reason: '下载内容包含二进制字符或网页，未取得预期文件正文' };
        // JSON 保留数据和层级，同时沿用结构化输出的字段脱敏。
        if (type === 'json') {
          const json = JSON.parse(raw);
          result = { text: JSON.stringify(redact(json)), partial: false, candidateCount: readCandidateCount(job, json, url) };
        } else result = { text: raw, partial: false };
      }
      if (!result.text.trim()) return { ...file, state: 'unreadable', reasonCode: 'EMPTY_TEXT', reason: '未提取到可读文本，不能据此认定文件为空' };
      return { ...file, ...result, text: redact(result.text) };
    } catch (error) {
      if (signal?.aborted) throw error;
      if (GEOMETRY_EXTENSIONS.has(type) && ['ARTIFACT_TOO_LARGE', 'ATTACHMENT_RESOURCE_LIMIT'].includes(error.code)) {
        return { ...file, state: 'limited', reason: '几何文件超过本地解析资源保护上限，未核验其内容；原文件保留' };
      }
      if (includeFixedReviewFiles && ['ARTIFACT_TOO_LARGE', 'ATTACHMENT_RESOURCE_LIMIT'].includes(error.code)) throw resourceLimit();
      const reasons = {
        ARTIFACT_TOO_LARGE: '文件超过本地读取大小上限', ARTIFACT_NOT_FOUND: '原文件无法从存储中找到',
        ARTIFACT_LINK_EXPIRED: '文件链接已失效，未取得有效的新链接', ARTIFACT_REFRESH_FAILED: '文件链接续签或续签后读取失败',
        ARTIFACT_UPSTREAM_FAILED: '文件下载失败，未取得内容', ARTIFACT_TYPE_UNSUPPORTED: '当前读取器不支持该文件类型',
        ARTIFACT_ORIGIN_INVALID: '文件来源不在允许读取范围',
      };
      const reasonCode = reasons[error.code] ? error.code : stage === 'parse' ? 'CONTENT_PARSE_FAILED' : 'DOWNLOAD_FAILED';
      return { ...file, state: error.code === 'ARTIFACT_TOO_LARGE' ? 'limited' : error.code === 'ARTIFACT_TYPE_UNSUPPORTED' ? 'unsupported' : 'unreadable', reasonCode,
        reason: reasons[error.code] || (stage === 'parse' ? '文件已下载，但内容解析失败，未取得可靠文本' : '文件下载失败，未取得内容') };
    }
  };
  // 单题不限制文件数量，因此逐份读取，避免大量附件同时下载/解析撑满内存。
  const results = [];
  if (includeFixedReviewFiles) {
    for (const file of ordered) results.push(await readFile(file));
  } else results.push(...await Promise.all(ordered.map(readFile)));

  const attachments = [];
  const counts = [];
  const quote = '"pareto_front":[';
  const files = results.map(({ text: raw, partial, candidateCount, ...file }) => {
    if (!raw) return file;
    if (includeFixedReviewFiles && raw.length > budget) throw resourceLimit();
    if (!budget) return { ...file, state: 'limited' };
    const timeSeries = openFoam && ['run.log', 'residuals.csv'].includes(file.filename);
    const text = includeFixedReviewFiles ? raw : timeSeries ? endExcerpts(raw, Math.min(budget, 8000)) : limitText(raw, Math.min(budget, MAX_FILE_CHARS));
    if (!text.trim()) return { ...file, state: 'limited' };
    budget -= text.length;
    attachments.push({ id: file.id, text });
    if (candidateCount && text.includes(quote)) counts.push({ ...candidateCount, source: file.id, quote });
    const geometryState = file.geometryInspection?.status;
    return { ...file, state: geometryState === 'geometry_unverified' ? 'geometry_unverified' : partial || text.length < raw.length ? 'partial' : 'included' };
  });
  return { attachments, attachmentCoverage: { files }, ...(counts.length === 1 ? { candidateCount: counts[0] } : {}) };
}

module.exports = { readScoringAttachments, pdfText, ATTACHMENT_RESOURCE_LIMIT };
