const { scoreView } = require('./score-view');

// 保留逐字原文和时间顺序。证据之间的拼接空行不会被作为可引用的原文。
function contextExcerpts(source, budget) {
  const blocks = [];
  const seen = new Set();
  function add(text, kind) {
    text = text.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    blocks.push({ text, kind, order: blocks.length });
  }
  function prose(text) {
    for (const paragraph of text.split(/\r?\n[ \t]*\r?\n/)) add(paragraph, 'prose');
  }
  const view = scoreView(source);
  for (const [start, end] of view.ranges) {
    const visible = source.slice(start, end);
    let from = 0, open = null;
    for (const match of visible.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/gm)) {
      if (!open) {
        prose(visible.slice(from, match.index));
        open = match;
      } else if (match[1][0] === open[1][0] && match[1].length >= open[1].length && !match[2].trim()) {
        from = match.index + match[0].length;
        const kind = /^(?:result|output|stdout|stderr|error|log)$/i.test(open[2].trim()) ? 'output' : 'code';
        add(visible.slice(open.index, from), kind);
        open = null;
      }
    }
    if (open) add(visible.slice(open.index), 'code');
    else prose(visible.slice(from));
  }

  const kept = [];
  let remaining = Math.min(120000, budget);
  function sample(group, limit) {
    const size = group.reduce((sum, block) => sum + block.text.length + 2, 0);
    const share = Math.min(1, limit / (size || 1));
    for (const block of group) {
      const allowed = Math.floor((block.text.length + 2) * share) - 2;
      if (allowed < 1) continue;
      if (block.text.length <= allowed) {
        kept.push({ order: block.order, text: block.text });
        remaining -= block.text.length + 2;
        continue;
      }
      // 对超长块同时保留开头与收尾，例如运行条件和最终异常。
      const half = Math.floor((allowed - 2) / 2);
      if (half < 1) continue;
      let left = half, right = block.text.length - half;
      if (/[\uD800-\uDBFF]/.test(block.text[left - 1])) left--;
      if (/[\uDC00-\uDFFF]/.test(block.text[right])) right++;
      for (const text of [block.text.slice(0, left), block.text.slice(right)]) {
        if (text) { kept.push({ order: block.order, text }); remaining -= text.length + 2; }
      }
    }
  }
  const outputs = blocks.filter(b => b.kind === 'output');
  const proseBlocks = blocks.filter(b => b.kind === 'prose');
  const proseSize = proseBlocks.reduce((n, b) => n + b.text.length + 2, 0);
  // 正文与执行结果均保留预算；两者用完后才纳入代码样本。
  sample(outputs, remaining - Math.min(proseSize, Math.ceil(remaining / 2)));
  sample(proseBlocks, remaining);
  sample(blocks.filter(b => b.kind === 'code'), Math.min(32000, remaining));
  kept.sort((a, b) => a.order - b.order);
  const ranges = [];
  let text = '';
  for (const block of kept) {
    const start = text.length;
    text += block.text;
    ranges.push([start, text.length]);
    text += '\n\n';
  }
  return { text, ranges, viewers: view.viewers };
}
module.exports = { contextExcerpts };
