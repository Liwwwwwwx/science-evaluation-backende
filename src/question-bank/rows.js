function parseJson(value) {
  if (value == null) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function mapQuestionRow(row) {
  if (!row) return null;
  const standard = parseJson(row.scoring_standard) || {};
  const openSetId = row.open_set_id || (row.source_type === 'open-test' && typeof standard.setId === 'string' ? standard.setId : null);
  const scenarioPlan = parseJson(row.scenario_plan);
  return {
    id: row.id,
    layer: row.layer,
    serviceKey: row.service_key || null,
    domainKey: row.domain_key || null,
    sourceType: row.source_type,
    question: row.question,
    fingerprint: row.fingerprint || null,
    criteria: parseJson(row.criteria),
    criteriaVersion: row.criteria_version || null,
    datasetVersion: row.dataset_version,
    status: row.status,
    testSet: row.test_set || null,
    ...(openSetId ? { openSetId } : {}),
    ...(row.moe_topic ? { taskType: row.moe_topic } : {}),
    applicableServices: Array.isArray(row.applicable_services) ? row.applicable_services : null,
    retiredReason: row.retired_reason || null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    ...(scenarioPlan && typeof scenarioPlan === 'object' ? { scenarioPlan } : {}),
  };
}

function mapFixedCaseOverrideRow(row) {
  if (!row) return null;
  return {
    serviceKey: row.service_key,
    caseId: row.case_id,
    questionId: row.question_id,
    datasetVersion: row.dataset_version,
    status: row.status,
    retiredReason: row.retired_reason || null,
    question: row.question || null,
    fingerprint: row.fingerprint || null,
    criteria: parseJson(row.criteria),
    criteriaVersion: row.criteria_version || null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

module.exports = { parseJson, mapQuestionRow, mapFixedCaseOverrideRow };
