const { randomUUID } = require('node:crypto');
const { TeamServiceError } = require('../errors');

const INTERRUPTED = '上一次追问已中断，可以重新生成。';
const STOPPED = '已停止生成，可以重新生成。';
const fail = (status, message) => new TeamServiceError(status, 'RESEARCH_FOLLOWUP_UNAVAILABLE', message);
const missing = () => new TeamServiceError(503, 'RESEARCH_TURNS_MIGRATION_REQUIRED', '追问数据库尚未迁移');
const FIRST_RETRY_LEASE_MS = 2 * 60 * 60 * 1000;

function createResearchTurnRepository(pool, { leaseMs = 60000 } = {}) {
  let checked;
  async function db() {
    if (!checked) checked = pool.query('SELECT current_database() AS name').then(({ rows }) => {
      if (!['science_admin', 'science_evaluation'].includes(rows[0]?.name)) throw Error('追问仅允许使用测评数据库');
      return pool;
    }).catch(error => { checked = null; throw error; });
    return checked;
  }
  async function transaction(work) {
    const client = await (await db()).connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query("SET LOCAL statement_timeout = '10s'");
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error.code === '42P01') throw missing();
      throw error;
    } finally { client.release(); }
  }
  async function storageReady() {
    const { rows } = await (await db()).query("SELECT to_regclass('public.evaluation_research_turns') IS NOT NULL AND to_regclass('public.evaluation_research_turn_control') IS NOT NULL AS ready");
    return rows[0].ready;
  }
  async function control(client) {
    const { rows } = await client.query('SELECT deployment_until > clock_timestamp() AS paused FROM public.evaluation_research_turn_control WHERE id=1 FOR UPDATE');
    if (!rows.length) throw missing();
    return rows[0];
  }
  async function assertFirstRetryIdle(client, id) {
    const { rows: tables } = await client.query("SELECT to_regclass('public.unified_evaluation_runs') IS NOT NULL AS ready");
    if (!tables[0]?.ready) return;
    const { rows } = await client.query('SELECT run FROM public.unified_evaluation_runs WHERE id=$1 FOR UPDATE', [id]);
    const retry = rows[0]?.run?.firstRetry;
    if (retry?.status !== 'running') return;
    const startedAt = Date.parse(retry.startedAt || '');
    const active = !Number.isFinite(startedAt) || Date.now() - startedAt < FIRST_RETRY_LEASE_MS;
    if (active) throw fail(409, '首轮正在重新生成，请等待结束后再发起追问');
  }
  async function locked(client, id) {
    const { rows } = await client.query('SELECT *, clock_timestamp() AS checked_at FROM public.evaluation_research_turns WHERE run_id=$1 FOR UPDATE', [id]);
    const row = rows[0];
    if (row?.active_token && new Date(row.lease_until) <= new Date(row.checked_at)) {
      // 租约到期即视为中断，用租约终点补结束时间，避免前端一直按开始时间走秒。
      const finishedAt = new Date(row.lease_until || row.checked_at).toISOString();
      row.turns = row.turns.map(turn => {
        if (turn.status !== 'running') return turn;
        if (turn.retryPrevious) return { ...turn.retryPrevious, retryKey: turn.retryKey, retryError: INTERRUPTED, finishedAt };
        return { ...turn, status: 'failed', error: INTERRUPTED, finishedAt };
      });
      await client.query('UPDATE public.evaluation_research_turns SET turns=$2::jsonb,active_turn_id=NULL,active_token=NULL,lease_until=NULL,stop_requested=false,updated_at=now() WHERE run_id=$1', [id, JSON.stringify(row.turns)]);
      row.active_token = null; row.active_turn_id = null; row.stop_requested = false;
    }
    return row;
  }
  async function read(id) { return transaction(async client => (await locked(client, id))?.turns || []); }
  async function claim(id, build, maxActive = 2) {
    return transaction(async client => {
      const gate = await control(client);
      // 首轮重试和追问都可能改写 ALPHA 原会话，先锁主记录并互相排斥。
      await assertFirstRetryIdle(client, id);
      await client.query('INSERT INTO public.evaluation_research_turns(run_id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
      const row = await locked(client, id);
      const turns = structuredClone(row.turns);
      const choice = build(turns);
      if (choice.reused) return { turns: row.turns, started: false };
      if (gate.paused) throw fail(503, '服务正在发布，请稍后再发起追问');
      if (row.active_token) throw fail(409, '上一条追问仍在处理中，请稍后再试');
      const { rows } = await client.query('SELECT count(*)::int AS count FROM public.evaluation_research_turns WHERE active_token IS NOT NULL AND lease_until > clock_timestamp()');
      if (rows[0].count >= maxActive) throw fail(429, '正在处理其他追问，请稍后再试');
      const token = randomUUID();
      await client.query(`UPDATE public.evaluation_research_turns SET turns=$2::jsonb,active_turn_id=$3,active_token=$4,
        lease_until=clock_timestamp()+$5::double precision*interval '1 millisecond',stop_requested=false,updated_at=now() WHERE run_id=$1`,
      [id, JSON.stringify(turns), choice.turnId, token, leaseMs]);
      return { turns, token, turnId: choice.turnId, started: true };
    });
  }
  async function update(id, token, turn, finished = false) {
    return transaction(async client => {
      const row = await locked(client, id);
      if (!row || row.active_token !== token || row.active_turn_id !== turn.id) return { accepted: false };
      const index = row.turns.findIndex(item => item.id === turn.id);
      if (index < 0) return { accepted: false };
      row.turns[index] = finished && row.stop_requested ? { ...turn, status: 'failed', error: STOPPED } : turn;
      await client.query(`UPDATE public.evaluation_research_turns SET turns=$2::jsonb,
        active_turn_id=CASE WHEN $3 THEN NULL ELSE active_turn_id END,
        active_token=CASE WHEN $3 THEN NULL ELSE active_token END,
        lease_until=CASE WHEN $3 THEN NULL ELSE clock_timestamp()+$4::double precision*interval '1 millisecond' END,
        stop_requested=CASE WHEN $3 THEN false ELSE stop_requested END,updated_at=now() WHERE run_id=$1`,
      [id, JSON.stringify(row.turns), finished, leaseMs]);
      return { accepted: true, stopRequested: row.stop_requested };
    });
  }
  async function requestStop(id, turnId) {
    return transaction(async client => {
      const row = await locked(client, id);
      if (!row?.turns.some(turn => turn.id === turnId)) throw fail(404, '没有这条追问记录');
      if (row.active_turn_id === turnId && row.active_token) await client.query('UPDATE public.evaluation_research_turns SET stop_requested=true WHERE run_id=$1', [id]);
    });
  }
  async function remove(id, turnId) {
    return transaction(async client => {
      const row = await locked(client, id);
      if (row?.active_token) throw fail(409, '还有追问正在生成，请等待结束或停止后再删除');
      const index = row?.turns.findIndex(turn => turn.id === turnId) ?? -1;
      if (index < 0) throw fail(404, '没有这条追问记录');
      row.turns.splice(index, 1);
      await client.query('UPDATE public.evaluation_research_turns SET turns=$2::jsonb,updated_at=now() WHERE run_id=$1', [id, JSON.stringify(row.turns)]);
      return row.turns;
    });
  }
  async function prepareDeployment() {
    // 未迁移时没有数据库追问可以派发；普通测评的发布保护仍由原脚本执行。
    if (!await storageReady()) return;
    return transaction(async client => {
      await control(client);
      const { rows } = await client.query('SELECT count(*)::int AS count FROM public.evaluation_research_turns WHERE active_token IS NOT NULL AND lease_until > clock_timestamp()');
      if (rows[0].count) throw fail(409, '还有追问正在生成，请等待结束后再发布');
      await client.query("UPDATE public.evaluation_research_turn_control SET deployment_until=clock_timestamp()+interval '5 minutes' WHERE id=1");
    });
  }
  async function resumeAfterDeployment() {
    if (await storageReady()) await (await db()).query('UPDATE public.evaluation_research_turn_control SET deployment_until=NULL WHERE id=1');
  }
  return { storageReady, read, claim, update, requestStop, remove, prepareDeployment, resumeAfterDeployment };
}
module.exports = { createResearchTurnRepository };
