'use strict';

const { randomUUID } = require('node:crypto');
const { TeamServiceError } = require('../errors');
const { MOE_TEST_SET, MOE_SERVICE, DEFAULT_SETTINGS, policyKey, resultOf } = require('./policy');

const BATCH_LOCK = 'science-evaluation-moe-batch';
const PAGE_SIZE = 25;
const singleRuns = `r.service_key='${MOE_SERVICE}' AND r.origin='manual' AND r.batch_id IS NULL AND r.run#>>'{moe,kind}'='single'`;
// 运行详情会结束已过期的评分租约，专项选题也应释放该题。
const expiredSingleScoring = `r.status='scoring' AND r.run#>>'{scoring,finishedAt}' IS NULL
  AND NULLIF(r.run#>>'{scoring,expiresAt}', '')::timestamptz <= now()`;
const singleStatus = `CASE WHEN ${expiredSingleScoring} THEN 'done' ELSE r.status END`;
const runningSingle = `(${singleStatus}) IN ('queued','running','scoring')`;
const singleRunSummary = `jsonb_build_object('runId',r.id,'status',${singleStatus},'executionStatus',r.run->>'status',
  'attemptId',r.run#>>'{scoring,attemptId}','outputCleared',r.run ? 'outputClearedAt',
  'timing',jsonb_build_object('startedAt',r.started_at,'finishedAt',r.finished_at),'review',r.run->'review',
  'scores',jsonb_build_object('qwenScore',(r.scores->'qwenScore') - 'rounds','deepSeekScore',(r.scores->'deepSeekScore') - 'rounds'),'error',r.error,
  'scoreError',CASE WHEN ${expiredSingleScoring} THEN '本次评分已超时，可重新评分' ELSE r.score_error END)`;

function recordedRunId(outcome) {
  const id = `(${outcome}->>'runId')`;
  return `CASE WHEN ${id} ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN ${id}::uuid END`;
}

// 与整轮选题共用短事务锁，在作答派发前完成去重。
async function reserveSingleRun(pool, job, scope, key, hash, insert) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [BATCH_LOCK]);
    const { rows: [existing] } = await client.query('SELECT id,idempotency_hash FROM public.unified_evaluation_runs WHERE idempotency_scope=$1 AND idempotency_key=$2', [scope, key]);
    if (existing) {
      await client.query('COMMIT');
      return { created: false, runId: existing.id, matches: existing.idempotency_hash === hash };
    }
    const busy = await client.query(`SELECT 1 FROM public.unified_evaluation_runs r
      WHERE ${singleRuns} AND ${runningSingle} AND r.question_id=$1 AND r.dataset_version=$2
      UNION ALL SELECT 1 FROM public.evaluation_moe_batch_items i JOIN public.evaluation_moe_batches b ON b.id=i.batch_id
      WHERE b.state='active' AND i.outcome IS NULL AND i.question_id=$1 AND i.dataset_version=$2 LIMIT 1`, [job.questionId, job.datasetVersion]);
    if (busy.rowCount) throw new TeamServiceError(409, 'MOE_QUESTION_ACTIVE', '这道题正在测评，请查看已有进度');
    const result = await insert(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

function mapBatch(row) {
  return row && {
    id: row.id,
    date: row.date,
    trigger: row.trigger_source,
    actorUserId: row.actor_user_id,
    settings: row.settings_snapshot,
    policyKey: row.policy_key,
    serviceAddress: row.service_address,
    state: row.state,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    count: row.count,
  };
}
function mapItem(row) {
  return {
    position: row.position,
    questionId: row.question_id,
    datasetVersion: row.dataset_version,
    question: row.question,
    standardId: row.standard_id,
    standard: row.standard,
    reason: row.reason,
    previousOutcome: row.previous_outcome,
    outcome: row.outcome,
    run: row.run_id ? {
      runId: row.run_id,
      status: row.status,
      executionStatus: row.execution_status,
      scoringExpiresAt: row.scoring_expires_at,
      updatedAt: row.updated_at,
      timing: { startedAt: row.started_at, finishedAt: row.finished_at },
      review: row.review || null,
      scores: row.scores,
      error: row.error,
      scoreError: row.score_error,
    } : null,
  };
}

function selectionFor(standardId, outcome) {
  if (['queued', 'running', 'scoring'].includes(outcome?.status)) return 'in_progress';
  if (!standardId) return 'needs_standard';
  if (!outcome) return 'new';
  if (outcome.reviewDecision === 'passed') return 'passed';
  if (outcome.reviewDecision && outcome.reviewDecision !== 'accepted') return 'retry';
  if (outcome.status === 'scored' || outcome.status === 'passed') return outcome.status;
  return 'retry';
}

function judgeSummary(scores) {
  const one = key => {
    const value = scores?.[key];
    const rawTotal = value?.quality?.total;
    const total = typeof rawTotal === 'string' && rawTotal.trim() ? Number(rawTotal) : rawTotal;
    const metrics = Array.isArray(value?.quality?.performance?.metrics) ? value.quality.performance.metrics : [];
    return { status: typeof value?.status === 'string' ? value.status : null, total: Number.isFinite(total) ? total : null,
      reviewCount: Array.isArray(value?.reviewReasons) ? value.reviewReasons.length : 0,
      mode: value?.quality?.answerMode?.kind || null,
      contentQuality: Number.isFinite(Number(value?.quality?.contentQuality?.score)) ? Number(value.quality.contentQuality.score) : null,
      performance: metrics.map(item => ({ name: item.name, value: item.value, unit: item.unit, verified: item.verified === true })),
    };
  };
  return { deepSeekScore: one('deepSeekScore'), qwenScore: one('qwenScore') };
}

function createMoeRepository(pool) {
  async function ready() {
    const result = await pool.query(`SELECT to_regclass('public.evaluation_moe_settings') IS NOT NULL
      AND to_regclass('public.evaluation_moe_batches') IS NOT NULL
      AND to_regclass('public.evaluation_moe_batch_items') IS NOT NULL
      AND to_regclass('public.unified_evaluation_runs') IS NOT NULL
      AND to_regclass('public.evaluation_question_standards') IS NOT NULL AS ready`);
    return result.rows[0]?.ready === true;
  }

  async function settings(db = pool) {
    const { rows } = await db.query('SELECT config, version FROM public.evaluation_moe_settings WHERE singleton');
    return rows[0] || { config: { ...DEFAULT_SETTINGS }, version: 0 };
  }

  async function evolutionReady() {
    const { rows } = await pool.query("SELECT to_regclass('public.evaluation_moe_evolution_proposals') IS NOT NULL AS ready");
    return rows[0]?.ready === true;
  }

  async function evolutionCasesReady() {
    const { rows } = await pool.query("SELECT to_regclass('public.evaluation_moe_evolution_cases') IS NOT NULL AS ready");
    return rows[0]?.ready === true;
  }

  async function evolutionCasesMapping(questionIds) {
    if (!Array.isArray(questionIds) || !questionIds.length) return [];
    const { rows } = await pool.query(`SELECT question_id,dataset_version,case_id,expert_ref,kind,acceptance,rationale,updated_by,updated_at
      FROM public.evaluation_moe_evolution_cases WHERE question_id = ANY($1::text[])`, [questionIds]);
    return rows;
  }

  async function saveEvolutionCase({ questionId, datasetVersion, caseId, expertRef, kind, acceptance, rationale, updatedBy }) {
    const { rows } = await pool.query(`INSERT INTO public.evaluation_moe_evolution_cases
      (question_id,dataset_version,case_id,expert_ref,kind,acceptance,rationale,updated_by)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)
      ON CONFLICT (question_id) DO UPDATE SET dataset_version=EXCLUDED.dataset_version,case_id=EXCLUDED.case_id,
        expert_ref=EXCLUDED.expert_ref,kind=EXCLUDED.kind,acceptance=EXCLUDED.acceptance,rationale=EXCLUDED.rationale,
        updated_by=EXCLUDED.updated_by,updated_at=now()
      RETURNING question_id,dataset_version,case_id,expert_ref,kind,acceptance,rationale,updated_by,updated_at`,
      [questionId, datasetVersion, caseId || null, expertRef || null, kind || null, JSON.stringify(acceptance || {}), rationale || null, updatedBy || null]);
    return rows[0];
  }

  async function deleteEvolutionCase(questionId) {
    const result = await pool.query('DELETE FROM public.evaluation_moe_evolution_cases WHERE question_id=$1', [questionId]);
    return result.rowCount > 0;
  }

  async function evolutionProposals(eventIds) {
    if (!Array.isArray(eventIds) || !eventIds.length) return [];
    const { rows } = await pool.query(`SELECT event_id,question_id,dataset_version,proposal_id,status,submitted_by,created_at
      FROM public.evaluation_moe_evolution_proposals WHERE event_id = ANY($1::text[])`, [eventIds]);
    return rows;
  }

  async function evolutionProposalEvents(questionId) {
    const { rows } = await pool.query('SELECT event_id FROM public.evaluation_moe_evolution_proposals WHERE question_id=$1', [questionId]);
    return rows.map(row => row.event_id);
  }

  async function evolutionProposalList(page = 1, size = 20) {
    const offset = (page - 1) * size;
    const { rows } = await pool.query(`SELECT p.event_id,p.question_id,p.dataset_version,p.batch_id,p.kind,p.proposal_id,p.status,p.submitted_by,p.created_at,
        q.question FROM public.evaluation_moe_evolution_proposals p
        LEFT JOIN public.eval_questions q ON q.id=p.question_id AND q.dataset_version=p.dataset_version
        ORDER BY p.created_at DESC, p.event_id DESC LIMIT $1 OFFSET $2`, [size + 1, offset]);
    return { items: rows.slice(0, size), hasNext: rows.length > size };
  }

  async function evolutionProposalsToSync(limit = 8) {
    const { rows } = await pool.query(`SELECT event_id,proposal_id,status FROM public.evaluation_moe_evolution_proposals
      WHERE status NOT IN ('published','rejected','rolled_back')
      ORDER BY created_at DESC LIMIT $1`, [limit]);
    return rows;
  }

  async function updateEvolutionProposalStatus(eventId, status) {
    await pool.query('UPDATE public.evaluation_moe_evolution_proposals SET status=$2 WHERE event_id=$1', [eventId, status]);
  }

  async function saveEvolutionProposal({ eventId, questionId, datasetVersion, batchId, kind, proposalId, status, submittedBy }) {
    const { rows } = await pool.query(`INSERT INTO public.evaluation_moe_evolution_proposals
      (event_id,question_id,dataset_version,batch_id,kind,proposal_id,status,submitted_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (event_id) DO UPDATE SET proposal_id=EXCLUDED.proposal_id,status=EXCLUDED.status
      RETURNING event_id,question_id,dataset_version,proposal_id,status,created_at`,
      [eventId, questionId, datasetVersion, batchId || null, kind, proposalId, status || 'submitted', submittedBy || null]);
    return rows[0];
  }

  async function saveSettings(config, version, userId) {
    const result = version === 0
      ? await pool.query(`INSERT INTO public.evaluation_moe_settings(config, version, updated_by)
          VALUES ($1, 1, $2) ON CONFLICT (singleton) DO NOTHING RETURNING config, version`, [config, userId])
      : await pool.query(`UPDATE public.evaluation_moe_settings SET config=$1, version=version+1, updated_by=$2, updated_at=now()
          WHERE singleton AND version=$3 RETURNING config, version`, [config, userId, version]);
    if (!result.rowCount) throw new TeamServiceError(409, 'MOE_SETTINGS_CHANGED', '专项配置已修改，请刷新');
    return result.rows[0];
  }

  async function candidates(config, db = pool, target = null) {
    const params = [MOE_TEST_SET, policyKey(config)];
    const settingKey = params[1];
    if (target) params.push(target.questionId, target.datasetVersion);
    const { rows } = await db.query(`WITH latest_runs AS MATERIALIZED (
      SELECT DISTINCT ON (r.question_id,r.dataset_version)
        r.question_id,r.dataset_version,r.run#>>'{moe,standardId}' AS standard_id,r.started_at,r.owner_user_id,
        ${runningSingle} AS in_progress,${singleRunSummary} AS summary
      FROM public.unified_evaluation_runs r LEFT JOIN public.evaluation_moe_batches b ON b.id::text=r.batch_id
        LEFT JOIN public.evaluation_question_standards rs ON rs.question_id=r.question_id
        AND rs.dataset_version=r.dataset_version AND rs.state='confirmed' AND rs.id::text=r.run#>>'{moe,standardId}'
      WHERE r.service_key='${MOE_SERVICE}' AND r.run ? 'moe'
        AND ((rs.id IS NOT NULL AND ((r.batch_id IS NULL AND r.run#>>'{moe,policyKey}'=$2) OR (r.batch_id IS NOT NULL AND b.policy_key=$2))) OR ${runningSingle})
        ${target ? 'AND r.question_id=$3 AND r.dataset_version=$4' : ''}
      ORDER BY r.question_id,r.dataset_version,in_progress DESC,r.started_at DESC,r.id DESC
    ), scored_runs AS MATERIALIZED (
      SELECT DISTINCT ON (r.question_id,r.dataset_version)
        r.question_id,r.dataset_version,r.run#>>'{moe,standardId}' AS standard_id,r.started_at,r.owner_user_id,
        ${singleRunSummary} AS summary
      FROM public.unified_evaluation_runs r LEFT JOIN public.evaluation_moe_batches b ON b.id::text=r.batch_id
        LEFT JOIN public.evaluation_question_standards rs ON rs.question_id=r.question_id
        AND rs.dataset_version=r.dataset_version AND rs.state='confirmed' AND rs.id::text=r.run#>>'{moe,standardId}'
      WHERE r.service_key='${MOE_SERVICE}' AND r.run ? 'moe' AND rs.id IS NOT NULL
        AND ((r.batch_id IS NULL AND r.run#>>'{moe,policyKey}'=$2) OR (r.batch_id IS NOT NULL AND b.policy_key=$2))
        AND (r.status='done' OR (r.status='scoring' AND r.run#>>'{scoring,judge}'='qwenScore')) AND r.run->>'status'='done'
        AND (r.scores->'qwenScore'->>'status'='ready' OR r.scores->'deepSeekScore'->>'status'='ready')
        ${target ? 'AND r.question_id=$3 AND r.dataset_version=$4' : ''}
      ORDER BY r.question_id,r.dataset_version,r.started_at DESC,r.id DESC
    )
      SELECT q.id, q.dataset_version, q.question, q.domain_key, s.id AS standard_id, s.content AS standard,
      previous.outcome, previous.actor_user_id, latest.summary, latest.owner_user_id,
      scored.summary AS scored_summary, scored.owner_user_id AS scored_owner_user_id,
      previous_run.started_at, previous_run.finished_at,
      EXISTS (SELECT 1 FROM public.evaluation_moe_batches b JOIN public.evaluation_moe_batch_items i ON i.batch_id=b.id
        WHERE b.state='active' AND i.outcome IS NULL AND i.question_id=q.id AND i.dataset_version=q.dataset_version) AS in_batch
      FROM public.eval_questions q
      LEFT JOIN public.evaluation_question_standards s ON s.question_id=q.id AND s.dataset_version=q.dataset_version
        AND s.state='confirmed' AND s.question=trim(q.question)
      LEFT JOIN LATERAL (
        SELECT item.outcome, b.actor_user_id, b.created_at, b.id AS batch_id FROM public.evaluation_moe_batch_items item
        JOIN public.evaluation_moe_batches b ON b.id=item.batch_id
        WHERE item.question_id=q.id AND item.dataset_version=q.dataset_version AND item.standard_id=s.id
          AND b.policy_key=$2 AND item.outcome IS NOT NULL
        ORDER BY b.created_at DESC,b.id DESC LIMIT 1
      ) previous ON TRUE
      LEFT JOIN public.unified_evaluation_runs previous_run ON previous_run.id=${recordedRunId('previous.outcome')}
        AND previous_run.batch_id=previous.batch_id::text AND previous_run.question_id=q.id AND previous_run.dataset_version=q.dataset_version
      LEFT JOIN latest_runs latest ON latest.question_id=q.id AND latest.dataset_version=q.dataset_version
        AND (latest.in_progress OR latest.standard_id=s.id::text)
      LEFT JOIN scored_runs scored ON scored.question_id=q.id AND scored.dataset_version=q.dataset_version AND scored.standard_id=s.id::text
      WHERE q.test_set=$1 AND q.layer='base' AND q.source_type='fixed' AND q.status='active'
        ${target ? 'AND q.id=$3 AND q.dataset_version=$4' : ''}
      ORDER BY q.created_at ASC NULLS FIRST, q.id`, params);
    const historyByQuestion = new Map();
    if (rows.length) {
      const pairs = rows.map(row => ({ question_id: row.id, dataset_version: row.dataset_version }));
      const history = await db.query(`WITH recent AS (
        SELECT r.id,r.question_id,r.dataset_version,r.status,r.run->>'status' AS execution_status,r.started_at,r.finished_at,r.run->'review' AS review,
          jsonb_build_object(
            'deepSeekScore', jsonb_build_object(
              'status', r.scores#>>'{deepSeekScore,status}',
              'total', (r.scores#>>'{deepSeekScore,quality,total}')::float,
              'reviewCount', CASE WHEN jsonb_typeof(r.scores->'deepSeekScore'->'reviewReasons')='array' THEN jsonb_array_length(r.scores->'deepSeekScore'->'reviewReasons') ELSE 0 END),
            'qwenScore', jsonb_build_object(
              'status', r.scores#>>'{qwenScore,status}',
              'total', (r.scores#>>'{qwenScore,quality,total}')::float,
              'reviewCount', CASE WHEN jsonb_typeof(r.scores->'qwenScore'->'reviewReasons')='array' THEN jsonb_array_length(r.scores->'qwenScore'->'reviewReasons') ELSE 0 END)
          ) AS judges,
          ROW_NUMBER() OVER (PARTITION BY r.question_id,r.dataset_version ORDER BY r.started_at DESC,r.id DESC) AS rn
        FROM public.unified_evaluation_runs r
        LEFT JOIN public.evaluation_moe_batches b ON b.id::text=r.batch_id
        LEFT JOIN public.evaluation_question_standards rs ON rs.question_id=r.question_id
          AND rs.dataset_version=r.dataset_version AND rs.state='confirmed' AND rs.id::text=r.run#>>'{moe,standardId}'
        WHERE r.service_key=$1 AND r.run ? 'moe'
          AND (rs.id IS NOT NULL AND ((r.batch_id IS NULL AND r.run#>>'{moe,policyKey}'=$2) OR (r.batch_id IS NOT NULL AND b.policy_key=$2)))
          AND (r.question_id,r.dataset_version) IN (
            SELECT question_id,dataset_version FROM jsonb_to_recordset($3::jsonb) AS q(question_id text,dataset_version text)
          )
      ) SELECT * FROM recent WHERE rn <= 5 ORDER BY question_id,dataset_version,started_at DESC,id DESC`,
      [MOE_SERVICE, settingKey, JSON.stringify(pairs)]);
      for (const item of history.rows) {
        const key = `${item.question_id}/${item.dataset_version}`;
        if (!historyByQuestion.has(key)) historyByQuestion.set(key, []);
        historyByQuestion.get(key).push({ runId: item.id, status: item.status, executionStatus: item.execution_status,
          startedAt: item.started_at, finishedAt: item.finished_at, judges: item.judges, review: item.review || null });
      }
    }
    return rows.map(row => {
      const outcome = row.summary ? { ...resultOf(row.summary, config), runId: row.summary.runId } : row.outcome;
      const key = `${row.id}/${row.dataset_version}`;
      const latest = row.summary ? { runId: row.summary.runId, status: row.summary.status, executionStatus: row.summary.executionStatus,
        startedAt: row.summary.timing?.startedAt || null, finishedAt: row.summary.timing?.finishedAt || null,
        attemptId: row.summary.attemptId, outputCleared: row.summary.outputCleared, judges: judgeSummary(row.summary.scores) } : null;
      const scored = row.scored_summary ? { runId: row.scored_summary.runId, status: row.scored_summary.status, executionStatus: row.scored_summary.executionStatus,
        startedAt: row.scored_summary.timing?.startedAt || null, finishedAt: row.scored_summary.timing?.finishedAt || null,
        attemptId: row.scored_summary.attemptId, outputCleared: row.scored_summary.outputCleared, judges: judgeSummary(row.scored_summary.scores), outcome: { ...resultOf(row.scored_summary, config), runId: row.scored_summary.runId } } : null;
      return { questionId: row.id, datasetVersion: row.dataset_version, question: row.question, domainKey: row.domain_key,
        standardId: row.standard_id, standard: row.standard, outcome, latest, scored, history: historyByQuestion.get(key) || [],
        actorUserId: row.summary ? row.owner_user_id : row.actor_user_id,
        timing: row.summary ? row.summary.timing : { startedAt: row.started_at, finishedAt: row.finished_at },
        inBatch: row.in_batch, selection: selectionFor(row.standard_id, outcome) };
    });
  }

  async function candidate(config, target) {
    const rows = await candidates(config, pool, target);
    return rows[0] || null;
  }

  async function createBatch({ date, trigger, actorUserId, key, serviceAddress, expectedVersion }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [BATCH_LOCK]);
      const existing = trigger === 'nightly'
        ? await client.query("SELECT *,plan_date::text AS date FROM public.evaluation_moe_batches WHERE plan_date=$1 AND trigger_source='nightly'", [date])
        : await client.query("SELECT *,plan_date::text AS date FROM public.evaluation_moe_batches WHERE actor_user_id=$1 AND request_key=$2 AND trigger_source='manual'", [actorUserId, key]);
      if (existing.rowCount) {
        await client.query('COMMIT');
        return { batch: mapBatch(existing.rows[0]), reused: true };
      }
      const active = await client.query("SELECT 1 FROM public.evaluation_moe_batches WHERE state='active'");
      if (active.rowCount) throw new TeamServiceError(409, 'MOE_BATCH_ACTIVE', '有一轮专项测评还在运行');
      const current = await settings(client);
      if (trigger === 'nightly' && (!current.config.nightly || current.version !== expectedVersion)) {
        throw new TeamServiceError(409, 'MOE_SETTINGS_CHANGED', '本轮专项配置已修改');
      }
      if (current.config.passScore === null) throw new TeamServiceError(409, 'MOE_STANDARD_REQUIRED', '请先设置专项合格线');
      const selected = (await candidates(current.config, client)).filter(item => item.selection === 'new' || item.selection === 'retry');
      if (selected.length && !serviceAddress) throw new TeamServiceError(503, 'MOE_SERVICE_UNAVAILABLE', 'Physics MoE 尚未配置');
      const id = randomUUID();
      const state = selected.length ? 'active' : 'completed';
      const { rows } = await client.query(`INSERT INTO public.evaluation_moe_batches
        (id,plan_date,trigger_source,actor_user_id,request_key,settings_snapshot,policy_key,service_address,state,finished_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $9='completed' THEN now() END)
        RETURNING *,plan_date::text AS date`,
      [id, date, trigger, actorUserId || null, key || null, current, policyKey(current.config), serviceAddress || null, state]);
      if (selected.length) {
        const items = selected.map((item, position) => ({
          position, question_id: item.questionId, dataset_version: item.datasetVersion, question: item.question,
          standard_id: item.standardId, standard: item.standard, reason: item.selection,
          previous_outcome: item.outcome,
        }));
        await client.query(`INSERT INTO public.evaluation_moe_batch_items
          (batch_id,position,question_id,dataset_version,question,standard_id,standard,reason,previous_outcome)
          SELECT $1,position,question_id,dataset_version,question,standard_id,standard,reason,previous_outcome
          FROM jsonb_to_recordset($2::jsonb) AS i(position integer,question_id text,dataset_version text,question text,
            standard_id uuid,standard jsonb,reason text,previous_outcome jsonb)`, [id, JSON.stringify(items)]);
      }
      await client.query('COMMIT');
      return { batch: mapBatch(rows[0]), reused: false };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async function getBatch(id) {
    const { rows } = await pool.query('SELECT *,plan_date::text AS date FROM public.evaluation_moe_batches WHERE id=$1', [id]);
    return mapBatch(rows[0]);
  }

  async function getActive() {
    const { rows } = await pool.query("SELECT *,plan_date::text AS date FROM public.evaluation_moe_batches WHERE state='active'");
    return mapBatch(rows[0]);
  }

  async function listBatches(page, userId, includeSingles = false) {
    const result = await pool.query(`SELECT b.id,b.plan_date::text AS date,b.trigger_source,b.actor_user_id,b.settings_snapshot,b.policy_key,b.service_address,
      b.state,b.created_at,b.finished_at,(SELECT count(*)::int FROM public.evaluation_moe_batch_items i WHERE i.batch_id=b.id) AS count,
      NULL::text AS question,NULL::text AS task_type,NULL::jsonb AS single_run
      FROM public.evaluation_moe_batches b WHERE b.actor_user_id IS NULL OR b.actor_user_id=$3
      ${includeSingles ? `UNION ALL SELECT r.id,(r.started_at AT TIME ZONE 'Asia/Shanghai')::date::text,'single',r.owner_user_id,
        jsonb_build_object('passScore',r.run#>'{ruleSnapshot,config,passScore}','requireCritical',r.run#>'{moe,requireCritical}'),NULL::text,NULL::text,
        r.status,r.started_at,r.finished_at,1,r.question,r.run#>>'{moe,standard,taskType}',${singleRunSummary}
        FROM public.unified_evaluation_runs r WHERE ${singleRuns} AND r.owner_user_id=$3` : ''}
      ORDER BY created_at DESC,id DESC LIMIT $1 OFFSET $2`, [PAGE_SIZE + 1, (page - 1) * PAGE_SIZE, userId]);
    return { items: result.rows.slice(0, PAGE_SIZE).map(row => row.single_run ? {
      id: row.id, trigger: 'single', date: row.date, createdAt: row.created_at, question: row.question,
      taskType: row.task_type, outcome: { ...resultOf(row.single_run, row.settings_snapshot), runId: row.id, timing: row.single_run.timing },
    } : mapBatch(row)), hasNext: result.rows.length > PAGE_SIZE };
  }

  async function items(batchId) {
    const { rows } = await pool.query(`SELECT i.*,r.id AS run_id,r.status,r.run->>'status' AS execution_status,
      r.run#>>'{scoring,expiresAt}' AS scoring_expires_at,
      r.run->'review' AS review,r.updated_at,r.started_at,r.finished_at,r.scores,r.error,r.score_error
      FROM public.evaluation_moe_batch_items i LEFT JOIN LATERAL (
        SELECT id,status,run,scores,error,score_error,updated_at,started_at,finished_at FROM public.unified_evaluation_runs r
        WHERE r.batch_id=i.batch_id::text AND r.question_id=i.question_id AND r.dataset_version=i.dataset_version AND r.run ? 'moe'
          AND (i.outcome IS NULL OR r.id=${recordedRunId('i.outcome')})
        ORDER BY r.started_at DESC,r.id DESC LIMIT 1
      ) r ON TRUE
      WHERE i.batch_id=$1::uuid ORDER BY i.position`, [batchId]);
    return rows.map(mapItem);
  }

  async function settleItem(batchId, position, outcome) {
    await pool.query('UPDATE public.evaluation_moe_batch_items SET outcome=$3 WHERE batch_id=$1 AND position=$2 AND outcome IS NULL', [batchId, position, outcome]);
  }

  async function complete(batchId) {
    const result = await pool.query(`UPDATE public.evaluation_moe_batches b SET state='completed',finished_at=now()
      WHERE b.id=$1 AND b.state='active' AND NOT EXISTS (
        SELECT 1 FROM public.evaluation_moe_batch_items i WHERE i.batch_id=b.id AND i.outcome IS NULL
      )`, [batchId]);
    return result.rowCount === 1;
  }

  return { ready, settings, saveSettings, candidates, candidate, createBatch, getBatch, getActive, listBatches, items, settleItem, complete,
    evolutionReady, evolutionProposals, evolutionProposalEvents, evolutionProposalList, evolutionProposalsToSync, updateEvolutionProposalStatus, saveEvolutionProposal,
    evolutionCasesReady, evolutionCasesMapping, saveEvolutionCase, deleteEvolutionCase };
}

module.exports = { createMoeRepository, reserveSingleRun, PAGE_SIZE, judgeSummary };
