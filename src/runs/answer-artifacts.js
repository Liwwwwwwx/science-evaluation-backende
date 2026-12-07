const { getParser } = require('../scoring/markdown');
const { scoreView } = require('../scoring/score-view');
const { ANSWER_ARTIFACT_SOURCE, artifactContentType, artifactOriginAllowed } = require('./artifacts');

const MAX_LINKED_FILES = 40;
const MAX_FILE_INDEX = 999;
const FILE_PATH = /\/(?:assets\/|minio\/(?:jupyterfile-|materials-literature-results\/))/;

function fileKey(url) {
  // 同一个对象可能有多条签名链接，显式对象版本仍保留为不同文件。
  const version = url.searchParams.get('versionId') || '';
  return JSON.stringify([url.origin, url.pathname, version]);
}

function visibleLinks(parser, text) {
  const { compact, viewers } = scoreView(text);
  const stack = [parser.parse(compact)];
  const references = new Map();
  const links = [];
  while (stack.length) {
    const node = stack.pop();
    if (node.type === 'link' || node.type === 'image') links.push({ url: node.url });
    if (node.type === 'linkReference' || node.type === 'imageReference') links.push({ reference: node.identifier });
    if (node.type === 'definition' && !references.has(node.identifier)) references.set(node.identifier, node.url);
    for (let i = (node.children?.length || 0) - 1; i >= 0; i--) stack.push(node.children[i]);
  }
  const addresses = links.map(link => link.url || references.get(link.reference)).filter(Boolean);
  for (const item of viewers) {
    if (item.type === 'HTML_LINK') addresses.push(item.data.href.replace(/&amp;/gi, '&'));
    if (item.type === 'HTML_IMAGE') addresses.push(item.data.src.replace(/&amp;/gi, '&'));
  }
  return addresses;
}

async function withAnswerArtifacts(snapshot) {
  const run = snapshot?.run;
  if (!run || run.outputClearedAt || (!['done', 'error', 'cancelled'].includes(run.status) && !['done', 'error', 'cancelled'].includes(snapshot.status))) return snapshot;
  const details = run.details || {};
  const records = Array.isArray(details.artifacts) ? details.artifacts : [];
  if (records.length > MAX_FILE_INDEX) return snapshot;
  const eventText = event => typeof event?.content === 'string' ? event.content : event?.delta;
  const displayEvents = Array.isArray(details.displayEvents) ? details.displayEvents : [];
  const sources = new Set([
    ...displayEvents.filter(event => event?.type === 'display.final_answer').map(eventText),
    snapshot.answer, details.result?.answer, details.result?.content,
    ...displayEvents.filter(event => event?.type === 'display.team_output').map(eventText),
  ].filter(text => typeof text === 'string' && FILE_PATH.test(text)));
  if (!sources.size) return snapshot;

  let base;
  try { base = new URL(run.serviceAddress.replace(/^ws/i, 'http')).origin; } catch { /* 仍可读取绝对地址。 */ }
  const seen = new Set();
  for (const file of records) {
    try { seen.add(fileKey(new URL(file.url))); } catch { /* 保留已有产物索引。 */ }
  }
  const parser = await getParser().catch(() => null);
  if (!parser) return snapshot;
  const additions = [];
  for (const text of sources) {
    let addresses;
    try { addresses = visibleLinks(parser, text); } catch { continue; }
    for (const address of addresses) {
      if (address.length > 8192 || !FILE_PATH.test(address)) continue;
      let url; let filename;
      try {
        url = new URL(address.replace(/[，。；、！？）】》]+$/u, ''), base);
        url.hash = '';
        filename = decodeURIComponent(url.pathname.split('/').pop());
      } catch { continue; }
      const identity = fileKey(url);
      const extension = filename.split('.').pop().toLowerCase();
      if (seen.has(identity) || !artifactContentType(extension) || !artifactOriginAllowed(snapshot, url.href, { fromAnswer: true })) continue;
      additions.push({ name: filename, url: url.href, source: ANSWER_ARTIFACT_SOURCE });
      seen.add(identity);
      if (additions.length >= MAX_LINKED_FILES || records.length + additions.length > MAX_FILE_INDEX) break;
    }
    if (additions.length >= MAX_LINKED_FILES || records.length + additions.length > MAX_FILE_INDEX) break;
  }
  if (!additions.length) return snapshot;
  return { ...snapshot, run: { ...run, details: { ...details, artifacts: [...records, ...additions] } } };
}

module.exports = { withAnswerArtifacts };
