const { isOptimizationQuestion } = require('./optimization');
const { MOE_TEST_SET } = require('../moe/policy');
const { mapQuestionRow, mapFixedCaseOverrideRow } = require('./rows');
const { normalizeFixedCaseStorageError } = require('./storage');

function createQuestionReader(storage) {
  // 返回指定内置案例的最新覆盖记录。最新退休记录是停用 tombstone，不能回退代码默认值。
  async function getFixedCaseOverride(serviceKey, caseId, { client } = {}) {
    const db = client || storage;
    try {
      const result = await db.query(
        `SELECT o.*, q.question, q.fingerprint, q.criteria, q.criteria_version
         FROM eval_fixed_case_overrides o
         JOIN eval_questions q ON q.id = o.question_id AND q.dataset_version = o.dataset_version
         WHERE o.service_key = $1 AND o.case_id = $2
         ORDER BY o.created_at DESC, o.dataset_version DESC
         LIMIT 1`,
        [String(serviceKey), String(caseId)],
      );
      return mapFixedCaseOverrideRow(result.rows[0]);
    } catch (error) {
      throw normalizeFixedCaseStorageError(error);
    }
  }

  // 一次检查全部内置案例：存在有效覆盖记录或对应的静态基线即可。
  // 与 getFixedCaseOverride 使用相同的 JOIN 语义；退休覆盖仍是有效的停用标记。
  async function findMissingFixedCaseBaselines(cases) {
    if (!cases.length) return [];
    try {
      const result = await storage.query(
        `SELECT c.question_id
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])
           AS c(service_key, case_id, question_id, dataset_version)
         WHERE NOT EXISTS (
           SELECT 1 FROM eval_fixed_case_overrides o
           JOIN eval_questions q ON q.id = o.question_id AND q.dataset_version = o.dataset_version
           WHERE o.service_key = c.service_key AND o.case_id = c.case_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM eval_questions q
           WHERE q.id = c.question_id AND q.dataset_version = c.dataset_version
         )`,
        [cases.map((item) => item.serviceKey), cases.map((item) => item.caseId),
          cases.map((item) => item.questionId), cases.map((item) => item.datasetVersion)],
      );
      return result.rows.map((row) => row.question_id);
    } catch (error) {
      throw normalizeFixedCaseStorageError(error);
    }
  }

  async function getQuestion(id, datasetVersion) {
    try {
      const result = await storage.query(
        'SELECT * FROM eval_questions WHERE id = $1 AND dataset_version = $2 LIMIT 1',
        [String(id), String(datasetVersion)],
      );
      return mapQuestionRow(result.rows[0]);
    } catch (error) {
      throw normalizeFixedCaseStorageError(error);
    }
  }

  // 分页检索（管理端题库页）：筛选 + 题面搜索 + 总数。
  async function listQuestionsPaged({ includeOpenTests = false, excludeScenario = false, includeCategories = false, category = null, serviceKey, domainKey, testSet, runnableFor, comparisonWith, maxLength, layer, sourceType, status = 'active', search, limit = 20, offset = 0 } = {}) {
    const where = ['1 = 1'];
    const params = [];
    if (status) { params.push(status); where.push(`status = $${params.length}`); }
    if (serviceKey) { params.push(serviceKey); where.push(`service_key = $${params.length}`); }
    if (domainKey === 'unclassified') where.push('domain_key IS NULL');
    else if (domainKey) { params.push(domainKey); where.push(`domain_key = $${params.length}`); }
    if (testSet === '__unassigned__') {
      where.push("(test_set IS NULL OR btrim(test_set) = '')");
    } else if (testSet) { params.push(testSet); where.push(`test_set = $${params.length}`); }
    if (runnableFor) {
      params.push(runnableFor); const index = params.length;
      // 服务绑定题默认只给本服务；带 applicable_services 的测试集题可同时给多个服务使用。
      where.push(`(service_key = $${index} OR applicable_services @> ARRAY[$${index}]::text[] OR (service_key IS NULL AND (applicable_services IS NULL OR cardinality(applicable_services) = 0)))`);
      where.push("layer = 'base' AND source_type IN ('fixed', 'random') AND (criteria IS NULL OR criteria = 'null'::jsonb)");
    }
    if (comparisonWith) {
      params.push(comparisonWith); const index = params.length;
      where.push(`(service_key = $${index} OR applicable_services @> ARRAY[$${index}]::text[] OR (service_key IS NULL AND (applicable_services IS NULL OR cardinality(applicable_services) = 0)))`);
    }
    if (maxLength != null) { params.push(maxLength); where.push(`char_length(btrim(question)) <= $${params.length}`); }
    if (layer) { params.push(layer); where.push(`layer = $${params.length}`); }
    if (sourceType) { params.push(sourceType); where.push(`source_type = $${params.length}`); }
    if (excludeScenario) where.push("source_type <> 'scenario'");
    if (search) {
      params.push(`%${search}%`);
      const term = `$${params.length}`;
      where.push(`(question ILIKE ${term} OR moe_topic ILIKE ${term}${includeOpenTests ? ` OR test_set ILIKE ${term} OR open_scenario ILIKE ${term}` : ''})`);
    }
    // 管理端默认只看 active：同一题目 ID 可能因编辑存在多个 active 历史行，
    // 分页必须先按版本取有效的一行再 count/limit，否则会出现重复题和错误总数。
    const visibleSql = (source) => status === 'active'
      ? `WITH ranked AS (
           SELECT q.*,
             ROW_NUMBER() OVER (
               PARTITION BY q.id${includeOpenTests ? ', q.open_set_id' : ''}
               ORDER BY CASE
                 WHEN q.dataset_version ~ '^gen-edit-v[0-9]+$'
                   THEN substring(q.dataset_version FROM '^gen-edit-v([0-9]+)$')::integer
                 WHEN q.dataset_version ~ '^fixed-upload-v[0-9]+$'
                   THEN substring(q.dataset_version FROM '^fixed-upload-v([0-9]+)$')::integer
                 WHEN q.dataset_version ~ '^fixed-override-v[0-9]+$'
                   THEN substring(q.dataset_version FROM '^fixed-override-v([0-9]+)$')::integer
                 ELSE NULL
               END DESC NULLS LAST,
               q.created_at DESC NULLS LAST,
               q.dataset_version DESC
             ) AS effective_rank
           FROM (${source}) q
           WHERE ${where.join(' AND ')}
         )
         SELECT ranked.* FROM ranked
         WHERE effective_rank = 1`
      : `SELECT * FROM (${source}) q WHERE ${where.join(' AND ')}`;
    const order = `ORDER BY created_at DESC${status === 'active' ? ' NULLS LAST' : ''}, id DESC${includeOpenTests ? ', open_set_id NULLS LAST' : ''}`;
    const paging = `${order} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    const pageParams = [...params, Math.min(Number(limit) || 20, 100), Math.max(Number(offset) || 0, 0)];
    if (includeCategories) pageParams.push(category);
    const pageSql = source => {
      if (!includeCategories) return `SELECT q.*, count(*) OVER () AS total_count FROM (${visibleSql(source)}) q ${paging}`;
      // 从分页前的同一批可见题目提取选项；选中某个领域时仍可直接切换到其他领域。
      const selected = `$${pageParams.length}::text`;
      return `WITH visible AS (${visibleSql(source)}),
        filtered AS (SELECT * FROM visible WHERE ${selected} IS NULL OR
          (COALESCE(domain_key,'') || ':' || COALESCE(service_key,'')) = ${selected})
        SELECT (SELECT count(*) FROM filtered) AS total,
          (SELECT COALESCE(json_agg(p), '[]') FROM (SELECT * FROM filtered ${paging}) p) AS items,
          (SELECT COALESCE(json_agg(c), '[]') FROM
            (SELECT DISTINCT domain_key AS "domainKey", service_key AS "serviceKey" FROM visible) c) AS categories`;
    };
    const readPage = (withTopics) => {
      const source = withTopics
        ? `SELECT q.*, s.content->>'taskType' AS moe_topic FROM eval_questions q
           LEFT JOIN public.evaluation_question_standards s ON q.test_set=$${pageParams.length + 1}
             AND s.question_id=q.id AND s.dataset_version=q.dataset_version AND s.state='confirmed' AND s.question=trim(q.question)`
        : 'SELECT q.*, NULL::text AS moe_topic FROM eval_questions q';
      // Only the catalog combines both stores. Pickers and scoring keep their original question records.
      const catalog = includeOpenTests ? `
        SELECT id, service_key, domain_key, source_type, question, dataset_version, status, test_set,
          applicable_services, created_at, moe_topic, criteria, layer,
          COALESCE(to_jsonb(bank)->'scoring_standard', 'null'::jsonb) AS scoring_standard,
          NULL::uuid AS open_set_id, NULL::text AS open_scenario
        FROM (${source}) bank
        UNION ALL
        SELECT q.id::text, 'advanced_research', NULL, 'open-test', q.prompt, NULL, 'active', s.name,
          NULL, q.created_at, NULL, NULL, NULL, NULL::jsonb, q.set_id,
          concat_ws(' ', '开放式测试', q.ordinal, q.scenario)
        FROM public.evaluation_open_test_questions q JOIN public.evaluation_open_test_sets s ON s.id=q.set_id
        WHERE NOT EXISTS (
          SELECT 1 FROM public.eval_questions e
          WHERE e.id = q.id::text AND e.source_type = 'open-test'
        )
      ` : source;
      return storage.query(pageSql(catalog), withTopics ? [...pageParams, MOE_TEST_SET] : pageParams);
    };
    try {
      const withTopics = sourceType !== 'random' && (!testSet || testSet === MOE_TEST_SET);
      const result = await readPage(withTopics).catch(error => {
        // 兼容尚未迁移评分标准表或测试集列的基础题库。
        const missingStandards = error.code === '42P01' && error.message.includes('evaluation_question_standards');
        const missingTestSet = error.code === '42703' && error.message.includes('q.test_set');
        if (withTopics && (missingStandards || missingTestSet)) return readPage(false);
        throw error;
      });
      if (includeCategories) {
        const { items, total, categories } = result.rows[0];
        return { items: items.map(mapQuestionRow), total: Number(total), categories };
      }
      const total = result.rows.length > 0 ? Number(result.rows[0].total_count) : 0;
      return { items: result.rows.map(mapQuestionRow), total };
    } catch (error) {
      throw normalizeFixedCaseStorageError(error);
    }
  }

  // 题库页与选题器的测试集筛选项；只统计固定题。
  async function listTestSets() {
    try {
      const result = await storage.query(
        `SELECT test_set AS name, count(*)::int AS count
         FROM eval_questions
         WHERE status = 'active' AND source_type = 'fixed' AND test_set IS NOT NULL AND btrim(test_set) <> ''
         GROUP BY test_set
         ORDER BY test_set`,
      );
      return result.rows.map(row => ({ name: row.name, count: Number(row.count) }));
    } catch (error) {
      throw normalizeFixedCaseStorageError(error);
    }
  }

  // 测试集页：配置表 + 每个集合的当前题量；缺配置表时退回按题目上的 test_set 分组。
  async function testSetCatalog() {
    try {
      const { rows } = await storage.query(`
        SELECT ts.name, ts.description, ts.service_key, ts.concurrency, ts.mode, ts.enabled,
          count(q.id)::int AS count
        FROM public.evaluation_test_sets ts
        LEFT JOIN public.eval_questions q ON q.test_set = ts.name AND q.status = 'active'
        WHERE ts.enabled
        GROUP BY ts.name, ts.description, ts.service_key, ts.concurrency, ts.mode, ts.enabled
        ORDER BY ts.name`);
      const { rows: unassigned } = await storage.query(`
        SELECT count(*)::int AS count FROM public.eval_questions q
        WHERE q.status = 'active' AND (
          COALESCE(btrim(q.test_set), '') = '' OR NOT EXISTS (
            SELECT 1 FROM public.evaluation_test_sets ts WHERE ts.name = q.test_set
          )
        )`);
      return {
        items: rows.map(row => ({
          name: row.name, description: row.description || '', serviceKey: row.service_key || null,
          concurrency: Number(row.concurrency) || 1, mode: row.mode || 'batch', enabled: row.enabled !== false,
          count: Number(row.count) || 0,
        })),
        unassigned: Number(unassigned[0]?.count) || 0,
      };
    } catch (error) {
      if (error.code !== '42P01') throw normalizeFixedCaseStorageError(error);
      const { rows } = await storage.query(`
        SELECT test_set AS name, count(*)::int AS count
        FROM eval_questions
        WHERE status = 'active' AND test_set IS NOT NULL AND btrim(test_set) <> ''
        GROUP BY test_set ORDER BY test_set`);
      const { rows: unassigned } = await storage.query(`
        SELECT count(*)::int AS count FROM eval_questions
        WHERE status = 'active' AND (test_set IS NULL OR btrim(test_set) = '')`);
      return {
        items: rows.map(row => ({ name: row.name, description: '', serviceKey: null, concurrency: 1, mode: 'batch', enabled: true, count: Number(row.count) || 0 })),
        unassigned: Number(unassigned[0]?.count) || 0,
      };
    }
  }

  // 出题参考：从指定测试集随机取少量题面；对比时要求案例同时适用于两个服务。
  async function listTestSetExamples({ testSet, serviceKeys, limit = 3 } = {}) {
    const keys = Array.isArray(serviceKeys) ? [...new Set(serviceKeys.filter(key => typeof key === 'string' && key))] : [];
    if (!testSet || !keys.length) return [];
    const condition = keys.length > 1
      ? 'applicable_services @> $2::text[]'
      : '(service_key = ANY($2::text[]) OR applicable_services @> $2::text[])';
    try {
      const result = await storage.query(
        `SELECT question FROM eval_questions
         WHERE status = 'active' AND source_type = 'fixed' AND test_set = $1 AND ${condition}
         ORDER BY random()
         LIMIT 20`,
        [testSet, keys],
      );
      return result.rows.map(row => row.question)
        .filter(question => isOptimizationQuestion(question))
        .slice(0, Math.min(Math.max(Number(limit) || 3, 1), 5));
    } catch {
      return [];
    }
  }

  // 题目详情：不指定版本时取该 ID 的最新数据集版本。
  async function getQuestionLatest(id) {
    try {
      const result = await storage.query(
        `SELECT * FROM eval_questions
         WHERE id = $1
         ORDER BY CASE
           WHEN dataset_version ~ '^gen-edit-v[0-9]+$'
           THEN substring(dataset_version FROM '^gen-edit-v([0-9]+)$')::integer
           WHEN dataset_version ~ '^fixed-upload-v[0-9]+$'
           THEN substring(dataset_version FROM '^fixed-upload-v([0-9]+)$')::integer
           WHEN dataset_version ~ '^fixed-override-v[0-9]+$'
           THEN substring(dataset_version FROM '^fixed-override-v([0-9]+)$')::integer
           ELSE NULL
         END DESC NULLS LAST,
         created_at DESC NULLS LAST,
         dataset_version DESC
         LIMIT 1`,
        [String(id)],
      );
      return mapQuestionRow(result.rows[0]);
    } catch (error) {
      throw normalizeFixedCaseStorageError(error);
    }
  }

  return { getFixedCaseOverride, findMissingFixedCaseBaselines, getQuestion, listQuestionsPaged, listTestSets, testSetCatalog, listTestSetExamples, getQuestionLatest };
}

module.exports = { createQuestionReader };
