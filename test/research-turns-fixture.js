const { randomUUID } = require('node:crypto');

// 协议单测替身；SQL 事务、跨实例和租约另由 research-turns-postgres.test.js 验证。
function memoryResearchRepository({ now = Date.now } = {}) {
  const rows = new Map(); let pausedUntil = 0, tail = Promise.resolve();
  const fail = (status, message) => { throw Object.assign(Error(message), { status }); };
  const serial = fn => { const result = tail.then(fn); tail = result.catch(() => {}); return result; };
  return {
    seed: (id, turns) => rows.set(id, { turns: structuredClone(turns) }),
    storageReady: async () => true,
    read: id => serial(() => structuredClone(rows.get(id)?.turns || [])),
    claim: (id, build, maxActive) => serial(() => {
      const row = rows.get(id) || { turns: [] }, turns = structuredClone(row.turns);
      const choice = build(turns);
      if (choice.reused) return { turns: structuredClone(row.turns), started: false };
      if (pausedUntil > now()) fail(503, '发布中');
      if (row.token) fail(409, '生成中');
      if ([...rows.values()].filter(row => row.token).length >= maxActive) fail(429, '并发已满');
      const token = randomUUID();
      rows.set(id, { turns: structuredClone(turns), token, turnId: choice.turnId, stopRequested: false });
      return { turns, token, turnId: choice.turnId, started: true };
    }),
    update: (id, token, turn, finished) => serial(() => {
      const row = rows.get(id);
      if (!row || row.token !== token) return { accepted: false };
      const stopRequested = row.stopRequested;
      row.turns[row.turns.findIndex(item => item.id === turn.id)] = structuredClone(finished && stopRequested
        ? { ...turn, status: 'failed', error: '已停止生成，可以重新生成。' } : turn);
      if (finished) { row.token = null; row.stopRequested = false; }
      return { accepted: true, stopRequested };
    }),
    requestStop: (id, turnId) => serial(() => {
      const row = rows.get(id);
      if (!row?.turns.some(turn => turn.id === turnId)) fail(404, '没有追问');
      if (row.token && row.turnId === turnId) row.stopRequested = true;
    }),
    remove: (id, turnId) => serial(() => {
      const row = rows.get(id);
      if (row?.token) fail(409, '生成中');
      const index = row?.turns.findIndex(turn => turn.id === turnId) ?? -1;
      if (index < 0) fail(404, '没有追问');
      row.turns.splice(index, 1); return structuredClone(row.turns);
    }),
    prepareDeployment: () => serial(() => {
      if ([...rows.values()].some(row => row.token)) fail(409, '生成中');
      pausedUntil = now() + 300000;
    }),
    resumeAfterDeployment: () => serial(() => { pausedUntil = 0; }),
  };
}
module.exports = { memoryResearchRepository };
