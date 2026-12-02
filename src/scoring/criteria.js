const MAX_CRITERIA = 20;

function pointsOf(item) {
  const explicit = Number(item?.points);
  if (Number.isFinite(explicit) && explicit >= 0) return explicit;
  const text = `${item?.name || ''} ${item?.description || ''}`;
  for (const pattern of [/满分\s*(\d+(?:\.\d+)?)/, /[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[）)]/, /共\s*(\d+(?:\.\d+)?)\s*分/]) {
    const match = text.match(pattern);
    if (match) return Number(match[1]);
  }
  return null;
}

function round2(value) { return Math.round(value * 100) / 100; }

// 名称里的“（满分 8）/（12 分）”由 points 字段承载，展示名去掉重复分值。
function displayName(name) {
  return String(name || '').replace(/[（(]\s*(?:满分\s*)?\d+(?:\.\d+)?\s*分?\s*[）)]\s*$/u, '').trim();
}

// 题目标准自带每条准则的分值；缺失分值按剩余分数平均，总和统一到 100 分。
function normalizeCriteria(criteria) {
  if (!Array.isArray(criteria) || !criteria.length || criteria.length > MAX_CRITERIA) return null;
  const rows = criteria.map((item, index) => ({
    id: typeof item?.id === 'string' && item.id ? item.id : `C${index + 1}`,
    name: displayName(item?.name).slice(0, 120) || String(item?.name || '').trim().slice(0, 120),
    category: ['required', 'recommended', 'needs_verification'].includes(item?.category) ? item.category : 'required',
    description: String(item?.description || '').trim().slice(0, 600),
    howToJudge: String(item?.howToJudge || '').trim().slice(0, 600),
    points: pointsOf(item),
  })).filter(item => item.name);
  if (!rows.length) return null;
  const known = rows.filter(item => Number.isFinite(item.points) && item.points >= 0);
  const missing = rows.filter(item => !Number.isFinite(item.points) || item.points < 0);
  const knownSum = known.reduce((sum, item) => sum + item.points, 0);
  if (missing.length) {
    const share = Math.max(0, 100 - knownSum) / missing.length;
    for (const item of missing) item.points = share;
  }
  let total = rows.reduce((sum, item) => sum + item.points, 0);
  if (!(total > 0)) {
    for (const item of rows) item.points = 100 / rows.length;
    total = 100;
  }
  if (Math.abs(total - 100) > 0.01) {
    const scale = 100 / total;
    for (const item of rows) item.points = item.points * scale;
  }
  for (const item of rows) item.points = round2(item.points);
  const delta = round2(100 - rows.reduce((sum, item) => sum + item.points, 0));
  if (delta) rows[rows.length - 1].points = round2(rows[rows.length - 1].points + delta);
  return rows;
}

module.exports = { normalizeCriteria };
