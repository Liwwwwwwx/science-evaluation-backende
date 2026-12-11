const OPEN_TEST_STATES = new Set(['dispatching', 'submitted', 'failed']);

function mapQuestion(row) {
  return row ? {
    id: row.id, setId: row.set_id, ordinal: row.ordinal, scenario: row.scenario, prompt: row.prompt,
    acceptance: row.acceptance, evidence: row.evidence, position: row.position,
    enabled: row.enabled !== false,
    updatedAt: row.updated_at,
  } : null;
}

function mapUnifiedQuestion(row, setId) {
  if (!row) return null;
  const standard = row.scoring_standard && typeof row.scoring_standard === 'object' ? row.scoring_standard : {};
  return {
    id: row.id, setId,
    ordinal: typeof standard.ordinal === 'string' ? standard.ordinal : String(standard.ordinal || ''),
    scenario: typeof standard.scenario === 'string' ? standard.scenario : String(standard.scenario || ''),
    prompt: row.question,
    acceptance: typeof standard.acceptance === 'string' ? standard.acceptance : String(standard.acceptance || ''),
    evidence: typeof standard.evidence === 'string' ? standard.evidence : String(standard.evidence || ''),
    position: Number.isInteger(row.position) ? row.position : 0,
    enabled: row.enabled !== false,
    updatedAt: row.created_at,
  };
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
        SELECT s.*, CASE
            WHEN (SELECT count(*) FROM public.eval_questions q
                  WHERE q.test_set = s.name AND q.source_type = 'open-test' AND q.status = 'active') > 0
              THEN (SELECT count(*) FROM public.eval_questions q
                    WHERE q.test_set = s.name AND q.source_type = 'open-test' AND q.status = 'active')
            ELSE counts.question_count
          END AS question_count,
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
      const { rows: sets } = await pgPool.query('SELECT name FROM public.evaluation_open_test_sets WHERE id = $1', [setId]);
      if (sets[0]) {
        try {
          const { rows } = await pgPool.query(`
            SELECT id::text AS id, question, scoring_standard, enabled, position, created_at
            FROM public.eval_questions
            WHERE test_set = $1 AND source_type = 'open-test' AND status = 'active'
            ORDER BY position, scoring_standard->>'ordinal'`, [sets[0].name]);
          if (rows.length) return rows.map(row => mapUnifiedQuestion(row, setId));
        } catch (error) {
          if (!['42703', '42P01'].includes(error.code)) throw error;
        }
      }
      const { rows } = await pgPool.query('SELECT * FROM public.evaluation_open_test_questions WHERE set_id = $1 ORDER BY position, ordinal', [setId]);
      return rows.map(mapQuestion);
    },
    async updateQuestion({ setId, questionId, prompt, acceptance, evidence, scenario, enabled }) {
      await requireStorage();
      const { rows: sets } = await pgPool.query('SELECT name FROM public.evaluation_open_test_sets WHERE id = $1', [setId]);
      if (sets[0]) {
        try {
          const { rows: current } = await pgPool.query(
            "SELECT scoring_standard FROM public.eval_questions WHERE id = $1 AND test_set = $2 AND source_type = 'open-test'",
            [questionId, sets[0].name]);
          if (current[0]) {
            const standard = current[0].scoring_standard && typeof current[0].scoring_standard === 'object' ? { ...current[0].scoring_standard } : {};
            if (acceptance !== undefined) standard.acceptance = acceptance;
            if (evidence !== undefined) standard.evidence = evidence;
            if (scenario !== undefined) standard.scenario = scenario;
            const { rows } = await pgPool.query(`
              UPDATE public.eval_questions
              SET question = COALESCE($3, question),
                  scoring_standard = $4::jsonb,
                  enabled = COALESCE($5, enabled)
              WHERE id = $1 AND test_set = $2 AND source_type = 'open-test'
              RETURNING id::text AS id, question, scoring_standard, enabled, position, created_at`,
              [questionId, sets[0].name, prompt ?? null, JSON.stringify(standard), typeof enabled === 'boolean' ? enabled : null]);
            return mapUnifiedQuestion(rows[0], setId);
          }
        } catch (error) {
          if (!['42703', '42P01'].includes(error.code)) throw error;
        }
      }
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
        // 统一题目表存在时同步写入，旧表继续保留供历史批次回看。
        const { rows: [set] } = await client.query('SELECT name FROM public.evaluation_open_test_sets WHERE id = $1', [setId]);
        if (set) {
          await client.query('SAVEPOINT unified_questions');
          try {
            for (const [index, item] of questions.entries()) {
              const standard = {
                acceptance: item.acceptance || '', evidence: item.evidence || '',
                scenario: item.scenario || '', ordinal: item.ordinal,
                setId, legacyOpenTestId: item.id, position: index,
              };
              await client.query(`
                INSERT INTO public.eval_questions
                  (id, layer, service_key, source_type, question, dataset_version, status, test_set, applicable_services, scoring_standard, enabled, position)
                VALUES($1,'base','advanced_research','open-test',$2,'open-v1','active',$3,ARRAY['advanced_research']::text[],$4::jsonb,$5,$6)
                ON CONFLICT (id, dataset_version) DO UPDATE SET
                  question = EXCLUDED.question,
                  scoring_standard = EXCLUDED.scoring_standard,
                  enabled = EXCLUDED.enabled,
                  position = EXCLUDED.position`,
                [item.id, item.prompt, set.name, JSON.stringify(standard), item.enabled !== false, index]);
            }
            await client.query('RELEASE SAVEPOINT unified_questions');
          } catch (error) {
            await client.query('ROLLBACK TO SAVEPOINT unified_questions');
            if (!['42703', '42P01'].includes(error.code)) throw error;
          }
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
