'use strict';

const MAX_COLUMNS = 30;
const MAX_TOP_VALUES = 8;
const MAX_SUMMARY_CHARS = 1400;

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { field += '"'; index++; } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === delimiter) { row.push(field); field = ''; continue; }
    if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    if (char !== '\r') field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter(item => item.some(value => value.trim()));
}

function numericValues(values) {
  const numbers = [];
  for (const value of values) {
    const text = value.trim();
    if (!text) continue;
    const number = Number(text);
    if (!Number.isFinite(number)) return null;
    numbers.push(number);
  }
  return numbers.length ? numbers : null;
}

function coordinatePair(columns, data) {
  const isAxis = name => /(?:^|_)(?:row|col|x|y|i|j)(?:_|$)/i.test(name);
  const pairs = [];
  for (let left = 0; left < columns.length; left++) {
    for (let right = left + 1; right < columns.length; right++) {
      if (!columns[left].numbers || !columns[right].numbers || !isAxis(columns[left].name) || !isAxis(columns[right].name)) continue;
      const unique = new Set(data.map(row => `${row[left] ?? ''}\u0001${row[right] ?? ''}`)).size;
      const cells = columns[left].distinct * columns[right].distinct;
      pairs.push({ left: columns[left], right: columns[right], unique, cells });
    }
  }
  if (!pairs.length) return null;
  const priority = pair => /row/i.test(pair.left.name) && /col/i.test(pair.right.name) ? 2 : /^x/i.test(pair.left.name) && /^y/i.test(pair.right.name) ? 1 : 0;
  pairs.sort((a, b) => priority(b) - priority(a) || b.unique - a.unique);
  return pairs[0];
}

function checkDelimited({ filename = '', text = '', id }) {
  const lower = filename.toLowerCase();
  const delimiter = lower.endsWith('.tsv') ? '\t' : lower.endsWith('.csv') ? ',' : null;
  if (!delimiter) return null;
  const rows = parseDelimited(text, delimiter);
  if (rows.length < 2) return null;
  const header = rows[0].map(value => value.trim());
  const data = rows.slice(1);
  const width = Math.min(header.length, MAX_COLUMNS);
  if (!width) return null;
  const columns = header.slice(0, width).map((name, index) => {
    const values = data.map(row => row[index] ?? '');
    const filled = values.filter(value => value.trim());
    const numbers = numericValues(values);
    return { name: name || `col_${index + 1}`, index, values, filled: filled.length, distinct: new Set(filled).size, numbers };
  });
  const uniqueRows = new Set(data.map(row => row.slice(0, width).map(value => value.trim()).join('\u0001'))).size;
  const parts = [`数据行 ${data.length}`, `列 ${header.length}`];
  const duplicates = data.length - uniqueRows;
  if (duplicates) parts.push(`重复行 ${duplicates}`);
  const pair = coordinatePair(columns, data);
  if (pair) {
    const coverage = pair.cells ? Math.round(pair.unique / pair.cells * 1000) / 10 : null;
    parts.push(`坐标对 (${pair.left.name},${pair.right.name}) 唯一 ${pair.unique}/${data.length}`);
    const range = column => {
      const { min, max } = column.numbers.reduce((acc, value) => ({ min: Math.min(acc.min, value), max: Math.max(acc.max, value) }), { min: Infinity, max: -Infinity });
      return `${column.name} ${column.distinct} 个值 ${round(min)}~${round(max)}`;
    };
    parts.push(range(pair.left), range(pair.right));
    if (coverage !== null) parts.push(`网格覆盖 ${pair.unique}/${pair.cells}（${coverage}%）`);
  }
  for (const column of columns) {
    if (column.numbers || column.distinct > MAX_TOP_VALUES) continue;
    const counts = new Map();
    for (const value of column.values) {
      const text = value.trim();
      if (!text) continue;
      counts.set(text, (counts.get(text) || 0) + 1);
    }
    if (!counts.size) continue;
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_TOP_VALUES);
    parts.push(`${column.name}：${top.map(([value, count]) => `${value} ${count}`).join('、')}${counts.size > MAX_TOP_VALUES ? ' 等' : ''}`);
  }
  for (const column of columns) {
    if (!column.numbers || !/(?:force|load|stress|pressure|mass|energy|temp|power|voltage|current|载荷|力|应力|温度|能量)/i.test(column.name)) continue;
    const stats = column.numbers.reduce((acc, value) => ({ sum: acc.sum + value, max: Math.max(acc.max, value) }), { sum: 0, max: -Infinity });
    parts.push(`${column.name} 合计 ${round(stats.sum)}，最大 ${round(stats.max)}`);
  }
  let summary = parts.join('；');
  if (summary.length > MAX_SUMMARY_CHARS) summary = `${summary.slice(0, MAX_SUMMARY_CHARS)}…`;
  return { id, filename, summary };
}

module.exports = { checkDelimited, parseDelimited };
