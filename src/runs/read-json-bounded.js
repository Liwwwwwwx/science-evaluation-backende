async function readJsonBounded(response) {
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const reader = response.body.getReader(); const chunks = []; let bytes = 0;
  try {
    while (true) {
      const item = await reader.read(); if (item.done) break;
      bytes += item.value.length; if (bytes > 2 * 1024 * 1024) throw Error('服务返回的 JSON 超过 2 MiB');
      chunks.push(Buffer.from(item.value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

module.exports = { readJsonBounded };
