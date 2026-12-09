const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenTestNightlyScheduler } = require('../src/open-tests/scheduler');

function beijing(day, hour, minute) {
  return new Date(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`);
}

test('开放式测试夜间调度每天只提交一次，并跳过未就绪时段', async () => {
  let now = beijing('2026-12-10', 4, 1);
  let ready = true;
  const calls = [];
  const scheduler = createOpenTestNightlyScheduler({
    service: { createNightly: async input => { calls.push(input); return { batchId: `batch-${calls.length}` }; } },
    setId: 'set-1',
    concurrency: 2,
    time: '04:00',
    windowMinutes: 120,
    ready: async () => ready,
    now: () => now,
  });

  await scheduler.tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { setId: 'set-1', concurrency: 2, date: '2026-12-10' });

  await scheduler.tick();
  assert.equal(calls.length, 1);

  now = beijing('2026-12-10', 6, 1);
  await scheduler.tick();
  assert.equal(calls.length, 1);

  ready = false;
  now = beijing('2026-12-11', 4, 1);
  await scheduler.tick();
  assert.equal(calls.length, 1);

  ready = true;
  await scheduler.tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].date, '2026-12-11');
});
