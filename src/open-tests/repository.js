const OPEN_TEST_STATES = new Set(['dispatching', 'submitted', 'failed']);

function mapQuestion(row) {
  return row ? {
    id: row.id, setId: row.set_id, ordinal: row.ordinal, scenario: row.scenario, prompt: row.prompt,
    acceptance: row.acceptance, evidence: row.evidence, position: row.position,
    enabled: row.enabled !== false,
    updatedAt: row.updated_at,
  } : null;
}

function mapSet(row) {
  return row ? {
    id: row.id, name: row.name, description: row.description, createdBy: row.created_by || null,
    createdAt: row.created_at, updatedAt: row.updated_at,
    questionCount: Number.isFinite(Number(row.question_count)) ? Number(row.question_count) : undefined,
    lastBatchAt: row.last_batch_at || null,
  } : null;
}

function mapBatch(row) {
  return row ? {
    id: row.id, setId: row.set_id, serviceKey: row.service_key, concurrency: row.concurrency, mode: row.mode || 'batch', state: row.state,
    items: Array.isArray(row.items) ? row.items : [], error: row.error || null,
    createdBy: row.created_by || null, requestHash: row.request_hash || null, createdAt: row.created_at, updatedAt: row.updated_at,
  } : null;
}

function createOpenTestRepository({ pgPool } = {}) {
  async function requireStorage() {
    const { rows: [row] } = await pgPool.query("SELECT to_regclass('public.evaluation_open_test_sets') IS NOT NULL AS ready");
    if (!row?.ready) {
      const error = new Error('开放式测试存储尚未迁移');
      error.code = 'OPEN_TESTS_NOT_MIGRATED';
      throw error;
    }
  }
  async function ready() { try { await requireStorage(); return true; } catch { return false; } }

  return {
    ready,
    async listSets() {
      await requireStorage();
      const { rows } = await pgPool.query(`
        SELECT s.*, counts.question_count,
          (SELECT max(b.created_at) FROM public.evaluation_open_test_batches b WHERE b.set_id = s.id) AS last_batch_at
        FROM public.evaluation_open_test_sets s
        LEFT JOIN (SELECT set_id, count(*)::int AS question_count FROM public.evaluation_open_test_questions GROUP BY set_id) counts ON counts.set_id = s.id
        ORDER BY s.created_at`);
      return rows.map(mapSet);
    },
    async getSet(id) {
      await requireStorage();
      const { rows } = await pgPool.query('SELECT * FROM public.evaluation_open_test_sets WHERE id = $1', [id]);
      return mapSet(rows[0]);
    },
    async getQuestions(setId) {
      await requireStorage();
      const { rows } = await pgPool.query('SELECT * FROM public.evaluation_open_test_questions WHERE set_id = $1 ORDER BY position, ordinal', [setId]);
      return rows.map(mapQuestion);
    },
    async updateQuestion({ setId, questionId, prompt, acceptance, evidence, scenario, enabled }) {
      await requireStorage();
      const { rows } = await pgPool.query(`
        UPDATE public.evaluation_open_test_questions
        SET prompt = COALESCE($3, prompt),
            acceptance = COALESCE($4, acceptance),
            evidence = COALESCE($5, evidence),
            scenario = COALESCE($6, scenario),
            enabled = COALESCE($7, enabled),
            updated_at = now()
        WHERE id = $2 AND set_id = $1
        RETURNING *`, [setId, questionId, prompt ?? null, acceptance ?? null, evidence ?? null, scenario ?? null, typeof enabled === 'boolean' ? enabled : null]);
      return mapQuestion(rows[0]);
    },
    async findBatch(userId, requestKey) {
      await requireStorage();
      const { rows } = await pgPool.query('SELECT * FROM public.evaluation_open_test_batches WHERE created_by = $1 AND request_key = $2', [userId, requestKey]);
      return mapBatch(rows[0]);
    },
    async createBatch({ id, setId, serviceKey, concurrency, mode, items, userId, requestKey, requestHash }) {
      await requireStorage();
      const { rows } = await pgPool.query(`
        INSERT INTO public.evaluation_open_test_batches(id, set_id, service_key, concurrency, mode, state, items, created_by, request_key, request_hash)
        VALUES($1, $2, $3, $4, $5, 'dispatching', $6::jsonb, $7, $8, $9)
        RETURNING *`, [id, setId, serviceKey, concurrency, mode, JSON.stringify(items), userId, requestKey, requestHash]);
      return mapBatch(rows[0]);
    },
    async getBatch(id) {
      await requireStorage();
      const { rows } = await pgPool.query('SELECT * FROM public.evaluation_open_test_batches WHERE id = $1', [id]);
      return mapBatch(rows[0]);
    },
    async listBatches(setId, limit = 20) {
      await requireStorage();
      const { rows } = await pgPool.query('SELECT * FROM public.evaluation_open_test_batches WHERE set_id = $1 ORDER BY created_at DESC LIMIT $2', [setId, limit]);
      return rows.map(mapBatch);
    },
    async updateItems(id, items) {
      await requireStorage();
      const { rows } = await pgPool.query('UPDATE public.evaluation_open_test_batches SET items = $2::jsonb, updated_at = now() WHERE id = $1 RETURNING *', [id, JSON.stringify(items)]);
      return mapBatch(rows[0]);
    },
    async setState(id, state, error = null) {
      if (!OPEN_TEST_STATES.has(state)) throw new Error('批次状态无效');
      await requireStorage();
      const { rows } = await pgPool.query('UPDATE public.evaluation_open_test_batches SET state = $2, error = $3, updated_at = now() WHERE id = $1 RETURNING *', [id, state, error]);
      return mapBatch(rows[0]);
    },
    async pending() {
      await requireStorage();
      const { rows } = await pgPool.query("SELECT * FROM public.evaluation_open_test_batches WHERE state = 'dispatching' ORDER BY created_at LIMIT 1");
      return mapBatch(rows[0]);
    },
    async runSummaries(runIds) {
      const ids = runIds.filter(id => typeof id === 'string' && /^[a-f0-9-]{8,40}$/i.test(id));
      if (!ids.length) return {};
      const { rows } = await pgPool.query(`
        SELECT id, status, error, started_at, finished_at,
          run->>'status' AS execution_status,
          scores->'deepSeekScore' AS deepseek,
          scores->'qwenScore' AS qwen
        FROM public.unified_evaluation_runs
        WHERE id = ANY($1::uuid[])`, [ids]);
      const judge = value => value ? {
        status: value.status || null,
        total: value.quality?.total ?? null,
        qualification: value.quality?.qualification?.status || null,
        error: value.error || null,
      } : null;
      return Object.fromEntries(rows.map(row => [row.id, {
        status: row.status,
        executionStatus: row.execution_status,
        error: row.error,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        deepSeekScore: judge(row.deepseek),
        qwenScore: judge(row.qwen),
      }]));
    },
    async detachRun(runId, batchId) {
      await requireStorage();
      await pgPool.query('UPDATE public.unified_evaluation_runs SET batch_id = NULL WHERE id = $1 AND batch_id = $2', [runId, batchId]);
    },
    async findSetByName(name) {
      await requireStorage();
      const { rows } = await pgPool.query('SELECT * FROM public.evaluation_open_test_sets WHERE name = $1 LIMIT 1', [name]);
      return mapSet(rows[0]);
    },
    async createSet({ id, name, description, createdBy }) {
      await requireStorage();
      const { rows } = await pgPool.query(`INSERT INTO public.evaluation_open_test_sets(id, name, description, created_by) VALUES($1,$2,$3,$4) RETURNING *`, [id, name, description || '', createdBy || null]);
      return mapSet(rows[0]);
    },
    async upsertQuestions(setId, questions) {
      await requireStorage();
      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');
        for (const [index, item] of questions.entries()) {
          await client.query(`
            INSERT INTO public.evaluation_open_test_questions(id, set_id, ordinal, scenario, prompt, acceptance, evidence, position)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8)
            ON CONFLICT (set_id, ordinal) DO UPDATE SET scenario = EXCLUDED.scenario, prompt = EXCLUDED.prompt, position = EXCLUDED.position, updated_at = now()`,
            [item.id, setId, item.ordinal, item.scenario || '', item.prompt, item.acceptance || '', item.evidence || '', index]);
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally { client.release(); }
    },
  };
}

module.exports = { createOpenTestRepository };
