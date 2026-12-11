const { redact } = require('./redact');

const LABELS = { defective: '文件有缺陷', unreadable: '文件读不了', unverified: '尚未验证', readable: '内容已读取' };
const clean = value => typeof value === 'string' ? redact(value).slice(0, 400) : '';
const positive = value => Number.isFinite(value) && value > 0;

// 只解释已经保存的检查证据，不读取文件、不重评、不改写历史分数。
function reviewFile(file) {
  const geometry = file.geometryInspection;
  const topology = geometry?.topology;
  const issues = [];
  const limitations = [];
  let status = 'unverified';
  let summary = '未保存内容检查结果';
  if (geometry) {
    if (positive(topology?.degenerateTriangles)) issues.push({ code: 'DEGENERATE_TRIANGLES', count: topology.degenerateTriangles, detail: `${topology.degenerateTriangles} 个退化三角面（面积为零或接近零）` });
    if (positive(topology?.nonFiniteValues)) issues.push({ code: 'NON_FINITE_COORDINATES', count: topology.nonFiniteValues, detail: `${topology.nonFiniteValues} 个三角面含无效坐标（NaN 或 Infinity）` });
    // 旧 closed=false 同时包含退化面、开放表面和多面共享边，不能据此断言有孔洞。
    if (topology?.closed === false) limitations.push('未通过封闭网格检查，需结合零件结构确认，不能仅据此判为有孔洞');
    if (topology?.closed === true && topology.orientationConsistent === false) issues.push({ code: 'INCONSISTENT_WINDING', detail: '封闭网格的三角面方向不一致' });
    const reason = clean(geometry.reason);
    const parserLimit = /不支持|未跟随|保护上限|超限|时间限制|线程异常|未返回可核验网格/.test(reason);
    const hasGeometry = positive(geometry.triangles) || positive(geometry.vertexCount) || Boolean(geometry.localBounds);
    if (issues.length) {
      status = 'defective'; summary = `已读取；发现${issues.map(issue => issue.detail).join('；')}`;
    } else if (geometry.status === 'partial' || (hasGeometry && !reason)) {
      summary = '已完成基础几何检查，工程可用性尚未验证';
    } else {
      status = parserLimit ? 'unverified' : 'unreadable';
      summary = reason || '未取得可靠几何解析结果，不能据此认定文件损坏';
    }
    if (reason && hasGeometry && geometry.status === 'geometry_unverified' && !issues.length) limitations.push('已有部分几何数据，但未完成可靠解析');
    limitations.push('尚未验证自交、切片打印、仿真及设计要求符合性');
    if (!geometry.units || /未验证|未独立/.test(String(geometry.units))) limitations.push('工程单位或缩放比例尚未独立确认');
  } else if (file.state === 'included') {
    status = 'readable'; summary = '文本已纳入评分，内容正确性以评委判断为准';
    if (file.type === 'pdf') limitations.push('未检查 PDF 图像和版式');
  } else if (['blocked', 'unreadable'].includes(file.state)) {
    status = 'unreadable';
    summary = clean(file.reason) || (file.state === 'blocked' ? '文件来源不在允许读取范围，未取得内容；不能据此认定文件损坏' : '读取或解析失败，历史记录未保存具体原因；不能据此认定文件损坏');
  } else {
    summary = clean(file.reason) || ({ unsupported: '当前检查器不支持此格式，尚未检查内容', limited: '达到本地读取限制，尚未完成内容检查', partial: '仅取得部分内容，剩余内容尚未检查' }[file.state] || summary);
  }
  return { id: clean(file.id), filename: clean(file.filename) || '未命名文件', ...(Number.isInteger(file.round) ? { round: file.round } : {}), status, statusLabel: LABELS[status], summary, issues, limitations };
}

function buildFileReview(coverage) {
  if (!Array.isArray(coverage?.files) || !coverage.files.length) return undefined;
  const files = coverage.files.filter(file => file && typeof file === 'object').map(reviewFile);
  if (!files.length) return undefined;
  const counts = { defective: 0, unreadable: 0, unverified: 0, readable: 0 };
  for (const file of files) counts[file.status]++;
  const summary = Object.entries(counts).filter(([, count]) => count).map(([status, count]) => `${LABELS[status]} ${count} 份`).join(' · ');
  return { version: 'file-review-v1', summary, counts, files };
}

function withScoreFileReview(scores) {
  if (!scores || typeof scores !== 'object') return scores;
  return Object.fromEntries(Object.entries(scores).map(([key, score]) => {
    if (!score?.quality) return [key, score];
    const fileReview = buildFileReview(score.quality.source?.attachmentCoverage);
    return [key, fileReview ? { ...score, quality: { ...score.quality, fileReview } } : score];
  }));
}

function withRunFileReview(value) {
  if (!value) return value;
  const conversation = value.run?.conversation;
  return { ...value, scores: withScoreFileReview(value.scores), ...(conversation ? { run: { ...value.run, conversation: { ...conversation, scores: withScoreFileReview(conversation.scores) } } } : {}) };
}

module.exports = { buildFileReview, withScoreFileReview, withRunFileReview };
