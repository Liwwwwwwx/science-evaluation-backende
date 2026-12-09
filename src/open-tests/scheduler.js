const { localTime } = require('../runs/mission-daily.service');

function parseTime(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
  if (!match) throw new Error('开放式测试夜间时间需为 HH:MM');
  return Number(match[1]) * 60 + Number(match[2]);
}

function createOpenTestNightlyScheduler({
  service,
  setId = '',
  concurrency = 2,
  time = '04:00',
  windowMinutes = 120,
  ready = async () => true,
  intervalMs = 30000,
  now = () => new Date(),
  onError = () => {},
} = {}) {
  if (!service?.createNightly) throw new Error('开放式测试夜间调度依赖不完整');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) throw new Error('开放式测试夜间并发需为 1–5 的整数');
  const startMinute = parseTime(time);
  if (!Number.isFinite(windowMinutes) || windowMinutes < 1) throw new Error('开放式测试夜间补跑窗口无效');
  let timer = null;
  let ticking = false;
  let doneDate = '';
  let reportedDate = '';

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const current = localTime(now());
      if (current.minute < startMinute || current.minute >= startMinute + windowMinutes || doneDate === current.date) return;
      if (!await ready()) return;
      try {
        const result = await service.createNightly({ setId, concurrency, date: current.date });
        doneDate = current.date;
        console.log(`开放式测试夜间批次已提交：${current.date} · ${result.batchId}`);
      } catch (error) {
        if (reportedDate !== current.date) {
          reportedDate = current.date;
          onError(error);
        }
      }
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer) return;
    const run = () => void tick().catch(onError);
    run(); timer = setInterval(run, intervalMs); timer.unref?.();
  }

  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { tick, start, stop };
}

module.exports = { createOpenTestNightlyScheduler };
