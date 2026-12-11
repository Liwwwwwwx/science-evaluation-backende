const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenTestNightlyScheduler } = require('../src/open-tests/scheduler');

function beijing(day, hour, minute) {
  return new Date(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`);
}

test('开放式测试到点提交，按北京日期去重并遵守提交窗口', async () => {
  let now = beijing('2026-12-10', 3, 59);
  const calls = [];
  const scheduler = createOpenTestNightlyScheduler({
    service: { createNightly: async input => { calls.push(input); return { batchId: `batch-${calls.length}` }; } },
    setId: 'set-1',
    now: () => now,
  });

  await scheduler.tick();
  assert.equal(calls.length, 0);

  now = beijing('2026-12-10', 4, 0);
  await scheduler.tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { setId: 'set-1', concurrency: 2, date: '2026-12-10' });

  await scheduler.tick();
  assert.equal(calls.length, 1);

  now = beijing('2026-12-11', 5, 59);
  await scheduler.tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].date, '2026-12-11');

  now = beijing('2026-12-12', 6, 0);
  await scheduler.tick();
  assert.equal(calls.length, 2);
});
