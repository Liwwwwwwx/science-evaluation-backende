const { createQuestionReader } = require('./read.repository');
const { parseJson, mapQuestionRow } = require('./rows');
const { createQuestionStorage, questionBankError, normalizeFixedCaseStorageError } = require('./storage');

function assertUploadedFixedQuestionRow(row, sourceType = 'fixed') {
  if (!row) throw questionBankError(404, 'QUESTION_NOT_FOUND', '题目不存在');
  if (sourceType === 'random' && row.layer === 'base' && row.source_type === 'random') return;
  if (row.layer !== 'base' || row.source_type !== 'fixed' || sourceType !== 'fixed') {
    throw questionBankError(400, 'FIXED_CASE_NOT_EDITABLE', '只有 base/fixed 固定案例可以编辑或删除');
  }
  // 代码内置固定案例的 ID 是 serviceKey:caseId；只有用户导入的题目带有
  // fixed-upload 前缀，避免后台操作伪造/覆盖静态清单。
  if (!String(row.id || '').startsWith('fixed-upload:')) {
    throw questionBankError(400, 'FIXED_CASE_READ_ONLY', '系统内置固定案例不可编辑或删除，请使用用户导入的固定案例');
  }
}

function nextFixedUploadDatasetVersion(rows) {
  let maxVersion = 1;
  for (const row of rows || []) {
    const match = /^fixed-upload-v(\d+)$/.exec(String(row.dataset_version || ''));
    if (match) maxVersion = Math.max(maxVersion, Number(match[1]));
  }
  return `fixed-upload-v${maxVersion + 1}`;
}

function nextFixedOverrideDatasetVersion(rows) {
  let maxVersion = 0;
  for (const row of rows || []) {
    const match = /^fixed-override-v(\d+)$/.exec(String(row.dataset_version || row.datasetVersion || ''));
    if (match) maxVersion = Math.max(maxVersion, Number(match[1]));
  }
  return `fixed-override-v${maxVersion + 1}`;
}

// 所有固定题写路径必须共享同一组锁键：用户上传/编辑与内置覆盖编辑
// 不能因前缀不同而绕过同指纹互斥。
function fixedFingerprintLockKey(serviceKey, fingerprint) {
  return `${String(serviceKey)}:${String(fingerprint || '')}`;
}

function fixedCaseIdentityLockKey(serviceKey, caseId) {
  return `fixed-case:${String(serviceKey)}:${String(caseId)}`;
}

async function lockQuestionVersion(client, id, datasetVersion) {
  const result = await client.query(
    `SELECT * FROM eval_questions
     WHERE id = $1 AND dataset_version = $2
     LIMIT 1
     FOR UPDATE`,
    [String(id), String(datasetVersion)],
  );
  return result.rows[0];
}

function builtinCaseIdentity(caseDef) {
  if (!caseDef || !caseDef.id || !caseDef.serviceKey) {
    throw questionBankError(400, 'FIXED_CASE_DEFINITION_INVALID', '内置固定案例定义无效');
  }
  const serviceKey = String(caseDef.serviceKey);
  const caseId = String(caseDef.id);
  const questionId = `${serviceKey}:${caseId}`;
  return { serviceKey, caseId, questionId };
}

async function lockBuiltinQuestion(client, { serviceKey, caseId, questionId }, datasetVersion, action) {
  // 先锁案例身份，再读取覆盖记录/题目版本；停用路径使用相同顺序，避免
  // 编辑与停用并发时出现“覆盖行锁 -> advisory lock”的反向等待。
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [fixedCaseIdentityLockKey(serviceKey, caseId)]);

  const overrideResult = await client.query(
    `SELECT * FROM eval_fixed_case_overrides
     WHERE service_key = $1 AND case_id = $2
     ORDER BY created_at DESC, dataset_version DESC
     LIMIT 1
     FOR UPDATE`,
    [serviceKey, caseId],
  );
  const latestOverride = overrideResult.rows[0] || null;
  if (latestOverride && (latestOverride.dataset_version !== String(datasetVersion) || latestOverride.status !== 'active')) {
    throw questionBankError(409, 'FIXED_CASE_VERSION_CONFLICT', '当前内置固定案例版本已停用或已被其他操作更新');
  }

  const current = await lockQuestionVersion(client, questionId, datasetVersion);
  if (!current) throw questionBankError(404, 'QUESTION_NOT_FOUND', '题目不存在');
  if (current.layer !== 'base' || current.source_type !== 'fixed' || current.id !== questionId) {
    throw questionBankError(400, 'FIXED_CASE_NOT_EDITABLE', `只有 base/fixed 固定案例可以${action}`);
  }
  if (current.status !== 'active') {
    throw questionBankError(409, 'FIXED_CASE_VERSION_CONFLICT', '当前内置固定案例版本已停用或已被其他操作更新');
  }
  return { current, latestOverride };
}

function createEvalQuestionBankRepository({ pool } = {}) {
  const storage = createQuestionStorage(pool);

  // 批量写入用户固定案例：同一事务内全部成功或全部回滚。
  // 调用方已完成字段和题面校验；这里仍以唯一键作为并发下的最后一道保护。
  async function insertFixedQuestionsAtomic(inputs) {
    return storage.transaction(async client => {
      // 与编辑共用事务锁，避免导入和编辑并发时把同服务同题面写成两个 active 版本。
      const lockKeys = [...new Set((inputs || []).map((input) => fixedFingerprintLockKey(input.domainKey ? `domain:${input.domainKey}` : input.serviceKey, input.fingerprint)))].sort();
      for (const lockKey of lockKeys) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);
      }
      const rows = [];
      for (const input of inputs) {
        // 路由层的预检查不在事务锁内；这里必须再查一次，覆盖与编辑/另一批导入的并发窗口。
        const duplicateResult = await client.query(
          `SELECT 1 FROM eval_questions
           WHERE (($3::text IS NOT NULL AND domain_key = $3 AND service_key IS NULL) OR ($3::text IS NULL AND service_key = $1))
             AND fingerprint = $2
             AND layer = 'base'
             AND source_type = 'fixed'
             AND status = 'active'
           LIMIT 1`,
          [input.serviceKey || null, input.fingerprint || null, input.domainKey || null],
        );
        if (duplicateResult.rows[0]) {
          const duplicate = questionBankError(409, 'FIXED_CASE_DUPLICATE', '固定案例已存在，未覆盖历史记录');
          throw duplicate;
        }
        const result = await client.query(
          `INSERT INTO eval_questions (id, layer, service_key, source_type, question, fingerprint, criteria, criteria_version, dataset_version, status, domain_key, test_set, applicable_services)
           VALUES ($1, 'base', $2, 'fixed', $3, $4, $5::jsonb, $6, $7, 'active', $8, $9, $10::text[])
           ON CONFLICT (id, dataset_version) DO NOTHING
           RETURNING *`,
          [
            String(input.id),
            input.serviceKey || null,
            String(input.question),
            input.fingerprint || null,
            JSON.stringify(input.criteria == null ? null : input.criteria),
            input.criteriaVersion || null,
            String(input.datasetVersion),
            input.domainKey || null,
            input.testSet || null,
            Array.isArray(input.applicableServices) && input.applicableServices.length ? input.applicableServices : null,
          ],
        );
        if (!result.rows[0]) {
          const duplicate = new Error('固定案例已存在，未覆盖历史记录');
          duplicate.status = 409;
          duplicate.code = 'FIXED_CASE_DUPLICATE';
          throw duplicate;
        }
        rows.push(mapQuestionRow(result.rows[0]));
      }
      return rows;
    });
  }

  // 与旧随机题保持相同的服务、指纹和题目 ID；同批保存要么全部成功，要么全部回滚。
  async function insertRandomQuestionsAtomic(inputs) {
    return storage.transaction(async client => {
      const keys = [...new Set(inputs.map(item => `random:${item.domainKey ? `domain:${item.domainKey}` : item.serviceKey}:${item.fingerprint}`))].sort();
      for (const key of keys) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
      const items = []; let created = 0;
      for (const item of inputs) {
        const found = await client.query(`SELECT * FROM eval_questions WHERE (($3::text IS NOT NULL AND domain_key=$3 AND service_key IS NULL) OR ($3::text IS NULL AND service_key=$1)) AND fingerprint=$2
          AND source_type='random' AND layer='base' AND status='active' ORDER BY dataset_version DESC LIMIT 1`, [item.serviceKey, item.fingerprint, item.domainKey || null]);
        if (found.rows[0]) { items.push(mapQuestionRow(found.rows[0])); continue; }
        const inserted = await client.query(`INSERT INTO eval_questions
          (id,layer,service_key,source_type,question,fingerprint,dataset_version,status,domain_key)
          VALUES ($1,'base',$2,'random',$3,$4,$5,'active',$6) ON CONFLICT (id,dataset_version) DO NOTHING RETURNING *`,
        [item.id, item.serviceKey, item.question, item.fingerprint, item.datasetVersion, item.domainKey || null]);
        if (inserted.rows[0]) { created++; items.push(mapQuestionRow(inserted.rows[0])); continue; }
        // 旧夜检写入不使用这里的 advisory lock，以共同的 ID/版本唯一键解决并发。
        const concurrent = await client.query(`SELECT * FROM eval_questions WHERE id=$1 AND dataset_version=$2
          AND service_key IS NOT DISTINCT FROM $3 AND fingerprint=$4 AND domain_key IS NOT DISTINCT FROM $5 AND layer='base' AND source_type='random' AND status='active'`,
        [item.id, item.datasetVersion, item.serviceKey, item.fingerprint, item.domainKey || null]);
        if (!concurrent.rows[0]) throw questionBankError(409, 'RANDOM_QUESTION_VERSION_CONFLICT', '相同随机题版本已存在但不可用，请刷新后检查');
        items.push(mapQuestionRow(concurrent.rows[0]));
      }
      return { items, created, reused: items.length - created };
    });
  }

  // 场景题是题库中的一种独立题型。题面仍保存在 eval_questions，完整的
  // 多轮计划放在 JSONB 中，避免把现有单题/随机题的列语义混在一起。
  async function insertScenarioQuestion({ id, serviceKey, title, fingerprint, datasetVersion = 'scenario-v1', scenarioPlan } = {}) {
    try {
      const result = await storage.query(
        `INSERT INTO eval_questions
          (id, layer, service_key, source_type, question, fingerprint, dataset_version, status, scenario_plan)
         VALUES ($1, 'base', $2, 'scenario', $3, $4, $5, 'active', $6::jsonb)
         ON CONFLICT (id, dataset_version) DO NOTHING
         RETURNING *`,
        [String(id), String(serviceKey), String(title), String(fingerprint), String(datasetVersion), JSON.stringify(scenarioPlan)],
      );
      if (result.rows[0]) return mapQuestionRow(result.rows[0]);
      const existing = await storage.query(
        'SELECT * FROM eval_questions WHERE id = $1 AND dataset_version = $2 LIMIT 1',
        [String(id), String(datasetVersion)],
      );
      if (!existing.rows[0]) throw questionBankError(409, 'SCENARIO_QUESTION_VERSION_CONFLICT', '场景题版本已存在但无法读取，请刷新后重试');
      return mapQuestionRow(existing.rows[0]);
    } catch (error) {
      throw normalizeFixedCaseStorageError(error);
    }
  }

  // 用户题目编辑（固定/随机）：锁住当前版本后退休旧行，并以同一个题目 ID 新增版本。
  // 保留已退休的旧版本和已有运行记录，确保运行中的旧题仍能按原版本归档。
  async function updateFixedQuestionVersion({ id, datasetVersion, question, fingerprint, sourceType = 'fixed' } = {}) {
    return storage.transaction(async client => {

      const current = await lockQuestionVersion(client, id, datasetVersion);
      assertUploadedFixedQuestionRow(current, sourceType);
      if (current.status !== 'active') {
        throw questionBankError(409, 'FIXED_CASE_VERSION_CONFLICT', '当前题目版本已停用或已被其他操作更新');
      }

      if (current.fingerprint && current.fingerprint === fingerprint) {
        throw questionBankError(409, 'FIXED_CASE_DUPLICATE', '修改后的题面与当前题目相同');
      }

      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        [`${sourceType === 'random' ? 'random:' : ''}${fixedFingerprintLockKey(current.service_key || `domain:${current.domain_key}`, fingerprint)}`],
      );

      const duplicateResult = await client.query(
        `SELECT 1 FROM eval_questions
         WHERE (($5::text IS NOT NULL AND domain_key = $5 AND service_key IS NULL) OR ($5::text IS NULL AND service_key = $1))
           AND fingerprint = $2
           AND layer = 'base'
           AND source_type = $6
           AND status = 'active'
           AND NOT (id = $3 AND dataset_version = $4)
         LIMIT 1`,
        [current.service_key || null, fingerprint || null, String(id), String(datasetVersion), current.service_key ? null : current.domain_key || null, sourceType],
      );
      if (duplicateResult.rows[0]) {
        throw questionBankError(409, 'FIXED_CASE_DUPLICATE', '修改后的题面与同一分类范围内其他有效题目重复');
      }

      const versionsResult = await client.query(
        'SELECT dataset_version FROM eval_questions WHERE id = $1 FOR UPDATE',
        [String(id)],
      );
      const newDatasetVersion = sourceType === 'random' ? `gen-edit-v${1 + Math.max(0, ...versionsResult.rows.map(r => Number(/^gen-edit-v(\d+)$/.exec(r.dataset_version)?.[1] || 0)))}` : nextFixedUploadDatasetVersion(versionsResult.rows);
      const retiredResult = await client.query(
        `UPDATE eval_questions
         SET status = 'retired', retired_reason = $3
         WHERE id = $1 AND dataset_version = $2 AND status = 'active'
         RETURNING *`,
        [String(id), String(datasetVersion), 'edited: new dataset version'],
      );
      if (!retiredResult.rows[0]) {
        throw questionBankError(409, 'FIXED_CASE_VERSION_CONFLICT', '当前题目版本已停用或已被其他操作更新');
      }

      const insertedResult = await client.query(
        `INSERT INTO eval_questions (
           id, layer, service_key, source_type, question, fingerprint,
           criteria, criteria_version, dataset_version, status, domain_key, test_set, applicable_services
         ) VALUES ($1, 'base', $2, $9, $3, $4, $5::jsonb, $6, $7, 'active', $8, $10, $11::text[])
         RETURNING *`,
        [
          String(id),
          current.service_key || null,
          String(question),
          fingerprint || null,
          JSON.stringify(parseJson(current.criteria)),
          current.criteria_version || null,
          newDatasetVersion,
          current.domain_key || null,
          sourceType,
          current.test_set || null,
          Array.isArray(current.applicable_services) ? current.applicable_services : null,
        ],
      );
      if (!insertedResult.rows[0]) {
        throw questionBankError(500, 'FIXED_CASE_VERSION_WRITE_FAILED', '题目新版本写入失败');
      }

      return mapQuestionRow(insertedResult.rows[0]);
    });
  }

  // 编辑代码内置固定案例：代码定义作为当前基线，数据库覆盖作为新版本；
  // 同一事务内锁住案例身份、目标指纹和题目版本，避免编辑/导入并发产生两个 active 题。
  async function updateBuiltinFixedQuestionVersion({ caseDef, datasetVersion, question, fingerprint } = {}) {
    const identity = builtinCaseIdentity(caseDef);
    const { serviceKey, caseId, questionId } = identity;
    return storage.transaction(async client => {
      const { current, latestOverride } = await lockBuiltinQuestion(client, identity, datasetVersion, '编辑');
      if (current.fingerprint && current.fingerprint === fingerprint) {
        throw questionBankError(409, 'FIXED_CASE_DUPLICATE', '修改后的题面与当前固定案例相同');
      }

      const lockKeys = [
        fixedFingerprintLockKey(serviceKey, fingerprint),
      ].sort();
      for (const lockKey of lockKeys) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);
      }
      const duplicateResult = await client.query(
        `SELECT 1 FROM eval_questions
         WHERE service_key = $1
           AND fingerprint = $2
           AND layer = 'base'
           AND source_type = 'fixed'
           AND status = 'active'
           AND NOT (id = $3 AND dataset_version = $4)
         LIMIT 1
         FOR UPDATE`,
        [serviceKey, fingerprint || null, questionId, String(datasetVersion)],
      );
      if (duplicateResult.rows[0]) {
        throw questionBankError(409, 'FIXED_CASE_DUPLICATE', '修改后的题面与同服务其他 active 固定案例重复');
      }

      const versionsResult = await client.query(
        'SELECT dataset_version FROM eval_questions WHERE id = $1 FOR UPDATE',
        [questionId],
      );
      const newDatasetVersion = nextFixedOverrideDatasetVersion(versionsResult.rows);
      const retiredResult = await client.query(
        `UPDATE eval_questions
         SET status = 'retired', retired_reason = $3
         WHERE id = $1 AND dataset_version = $2 AND status = 'active'
         RETURNING *`,
        [questionId, String(datasetVersion), 'edited: new dataset version'],
      );
      if (!retiredResult.rows[0]) {
        throw questionBankError(409, 'FIXED_CASE_VERSION_CONFLICT', '当前内置固定案例版本已停用或已被其他操作更新');
      }
      if (latestOverride) {
        await client.query(
          `UPDATE eval_fixed_case_overrides
           SET status = 'retired', retired_reason = $4
           WHERE service_key = $1 AND case_id = $2 AND dataset_version = $3 AND status = 'active'`,
          [serviceKey, caseId, String(datasetVersion), 'edited: new dataset version'],
        );
      }
      const insertedResult = await client.query(
        `INSERT INTO eval_questions (
           id, layer, service_key, source_type, question, fingerprint,
           criteria, criteria_version, dataset_version, status, domain_key, test_set, applicable_services
         ) VALUES ($1, 'base', $2, 'fixed', $3, $4, $5::jsonb, $6, $7, 'active', $8, $9, $10::text[])
         RETURNING *`,
        [
          questionId,
          serviceKey,
          String(question),
          fingerprint || null,
          JSON.stringify(parseJson(current.criteria)),
          current.criteria_version || null,
          newDatasetVersion,
          current.domain_key || null,
          current.test_set || null,
          Array.isArray(current.applicable_services) ? current.applicable_services : null,
        ],
      );
      if (!insertedResult.rows[0]) {
        throw questionBankError(500, 'FIXED_CASE_VERSION_WRITE_FAILED', '内置固定案例新版本写入失败');
      }
      await client.query(
        `INSERT INTO eval_fixed_case_overrides (
           service_key, case_id, question_id, dataset_version, status
         ) VALUES ($1, $2, $3, $4, 'active')`,
        [serviceKey, caseId, questionId, newDatasetVersion],
      );
      return mapQuestionRow(insertedResult.rows[0]);
    });
  }

  // 停用即删除普通题；代码内置固定案例走 tombstone，避免启动时重新物化。
  async function retireFixedQuestion({ id, datasetVersion, reason, sourceType = 'fixed' } = {}) {
    return storage.transaction(async client => {
      const current = await lockQuestionVersion(client, id, datasetVersion);
      assertUploadedFixedQuestionRow(current, sourceType);
      if (current.status !== 'active') {
        throw questionBankError(409, 'FIXED_CASE_VERSION_CONFLICT', '当前题目版本已删除或已被其他操作更新');
      }
      const result = await client.query(
        `DELETE FROM eval_questions
         WHERE id = $1 AND dataset_version = $2 AND status = 'active'
         RETURNING *`,
        [String(id), String(datasetVersion)],
      );
      if (!result.rows[0]) {
        throw questionBankError(409, 'FIXED_CASE_VERSION_CONFLICT', '当前题目版本已删除或已被其他操作更新');
      }
      return mapQuestionRow(result.rows[0]);
    });
  }

  // 恢复用户导入的固定/随机题：只允许从 retired 回到 active，并校验不会与有效题重复。
  async function restoreFixedQuestion({ id, datasetVersion, sourceType = 'fixed' } = {}) {
    return storage.transaction(async client => {
      const current = await lockQuestionVersion(client, id, datasetVersion);
      assertUploadedFixedQuestionRow(current, sourceType);
      if (current.status === 'active') return mapQuestionRow(current);
      if (current.status !== 'retired') throw questionBankError(409, 'FIXED_CASE_VERSION_CONFLICT', '只有已停用的题目可以恢复');
      if (current.fingerprint) {
        const duplicate = await client.query(
          `SELECT 1 FROM eval_questions
           WHERE (($5::text IS NOT NULL AND domain_key = $5 AND service_key IS NULL) OR ($5::text IS NULL AND service_key = $1))
             AND fingerprint = $2 AND layer = 'base' AND source_type = $6 AND status = 'active'
             AND NOT (id = $3 AND dataset_version = $4)
           LIMIT 1`,
          [current.service_key || null, current.fingerprint, String(id), String(datasetVersion), current.service_key ? null : current.domain_key || null, sourceType],
        );
        if (duplicate.rows[0]) throw questionBankError(409, 'FIXED_CASE_DUPLICATE', '已存在相同内容的有效题目，不能恢复');
      }
      const result = await client.query(
        `UPDATE eval_questions SET status = 'active', retired_reason = NULL
         WHERE id = $1 AND dataset_version = $2 AND status = 'retired'
         RETURNING *`,
        [String(id), String(datasetVersion)],
      );
      if (!result.rows[0]) throw questionBankError(409, 'FIXED_CASE_VERSION_CONFLICT', '当前题目状态已变化，请刷新后重试');
      return mapQuestionRow(result.rows[0]);
    });
  }

  // 停用代码内置固定案例：退休当前题目版本并写入 retired 覆盖 tombstone。
  async function retireBuiltinFixedQuestion({ caseDef, datasetVersion, reason } = {}) {
    const identity = builtinCaseIdentity(caseDef);
    const { serviceKey, caseId, questionId } = identity;
    return storage.transaction(async client => {
      const { latestOverride } = await lockBuiltinQuestion(client, identity, datasetVersion, '删除');
      const retiredResult = await client.query(
        `UPDATE eval_questions
         SET status = 'retired', retired_reason = $3
         WHERE id = $1 AND dataset_version = $2 AND status = 'active'
         RETURNING *`,
        [questionId, String(datasetVersion), String(reason || 'manual delete').slice(0, 200) || null],
      );
      if (!retiredResult.rows[0]) {
        throw questionBankError(409, 'FIXED_CASE_VERSION_CONFLICT', '当前内置固定案例版本已停用或已被其他操作更新');
      }
      if (latestOverride) {
        await client.query(
          `UPDATE eval_fixed_case_overrides
           SET status = 'retired', retired_reason = $4
           WHERE service_key = $1 AND case_id = $2 AND dataset_version = $3 AND status = 'active'`,
          [serviceKey, caseId, String(datasetVersion), String(reason || 'manual delete').slice(0, 200) || null],
        );
      } else {
        await client.query(
          `INSERT INTO eval_fixed_case_overrides (
             service_key, case_id, question_id, dataset_version, status, retired_reason
           ) VALUES ($1, $2, $3, $4, 'retired', $5)`,
          [serviceKey, caseId, questionId, String(datasetVersion), String(reason || 'manual delete').slice(0, 200) || null],
        );
      }
      return mapQuestionRow(retiredResult.rows[0]);
    });
  }

  async function setQuestionDomain(id, datasetVersion, domainKey) {
    return storage.transaction(async client => {
      const current = (await client.query('SELECT * FROM eval_questions WHERE id=$1 AND dataset_version=$2 FOR UPDATE', [id, datasetVersion])).rows[0];
      if (!current || current.layer !== 'base' || !['fixed', 'random'].includes(current.source_type) || current.status !== 'active') {
        throw questionBankError(409, 'QUESTION_VERSION_CONFLICT', '题目已停用或版本已变化，请刷新题库');
      }
      if (!current.service_key) {
        const prefix = current.source_type === 'random' ? 'random:' : '';
        const keys = [...new Set([current.domain_key, domainKey].map(domain => `${prefix}domain:${domain}:${current.fingerprint}`))].sort();
        for (const key of keys) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
        const duplicate = await client.query(`SELECT 1 FROM eval_questions WHERE layer='base' AND service_key IS NULL
          AND domain_key=$1 AND fingerprint=$2 AND source_type=$3 AND status='active' AND id<>$4 LIMIT 1`, [domainKey, current.fingerprint, current.source_type, id]);
        if (duplicate.rows.length) throw questionBankError(409, 'QUESTION_DOMAIN_DUPLICATE', '目标领域已存在相同题目，请先处理重复题');
      }
      const result = await client.query(`UPDATE eval_questions SET domain_key=$3 WHERE id=$1 AND dataset_version=$2 RETURNING *`, [id, datasetVersion, domainKey]);
      return mapQuestionRow(result.rows[0]);
    });
  }

  return {
    ...createQuestionReader(storage),
    insertFixedQuestionsAtomic,
    insertRandomQuestionsAtomic,
    insertScenarioQuestion,
    updateFixedQuestionVersion,
    updateBuiltinFixedQuestionVersion,
    retireFixedQuestion,
    restoreFixedQuestion,
    retireBuiltinFixedQuestion,
    setQuestionDomain,
  };
}

module.exports = { createEvalQuestionBankRepository };
