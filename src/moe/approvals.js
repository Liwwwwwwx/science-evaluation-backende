'use strict';

const { TeamServiceError } = require('../errors');

const proposalId = /^evo-[a-zA-Z0-9_-]{1,100}$/;
const requiredStage = new Map([
  ['approve', 'submitted'], ['reject', 'submitted'],
  ['fusion-approve', 'report_review'], ['fusion-reject', 'report_review'],
]);
const pageSize = 20;
const str = value => typeof value === 'string' ? value : '';
const badResponse = () => new TeamServiceError(502, 'MOE_APPROVAL_RESPONSE', 'MoE 返回了无法识别的提案数据');

function summary(row) {
  if (!proposalId.test(str(row?.proposal_id)) || !str(row.status)) throw badResponse();
  return {
    id: row.proposal_id, status: row.status, source: str(row.source),
    action: str(row.plan?.action), expert: str(row.plan?.expert_ref), caseId: str(row.plan?.case_id),
    description: str(row.description), updatedAt: str(row.updated_at), createdAt: str(row.created_at),
  };
}

function detail(row, id) {
  const fields = summary(row);
  if (fields.id !== id) throw badResponse();
  const report = row.training_report;
  const acceptance = row.acceptance_spec;
  const probes = Array.isArray(acceptance?.probes) ? acceptance.probes : [];
  const files = Array.isArray(report?.generated_files) ? report.generated_files : [];
  return { ...fields, rationale: str(row.plan?.rationale), recipe: str(row.plan?.recipe),
    downstream: str(row.downstream), automationError: str(row.automation_error),
    metrics: Object.entries(row.trigger_evidence?.metrics || {}).flatMap(([name, metric]) =>
      Number.isFinite(metric?.observed) && Number.isFinite(metric?.maximum)
        ? [{ name, observed: metric.observed, maximum: metric.maximum }] : []),
    probes: probes.map(probe => ({
      caseId: str(probe?.input?.case), expert: str(probe?.expected_expert), figures: probe?.require_figures === true,
      limits: Object.entries(probe?.max_metrics || {}).flatMap(([name, limit]) => Number.isFinite(limit) ? [{ name, limit }] : []),
    })),
    report: report ? {
      status: str(report.status), summary: str(report.answer) || str(report.summary), error: str(report.error),
      files: files.map(file => str(file?.name) || str(file?.original_filename)).filter(Boolean),
    } : null,
    audit: Array.isArray(row.audit) ? row.audit.map(entry => ({
      event: str(entry?.event), at: str(entry?.ts), actor: str(entry?.actor), reason: str(entry?.reason),
    })) : [],
  };
}

function createApprovals({ url, key, fetch }) {
  async function upstream(path, body) {
    if (!url || !key) throw new TeamServiceError(503, 'MOE_APPROVAL_CONFIG', 'MoE 管理接口尚未配置');
    let response;
    try {
      response = await fetch(url + '/evolution/proposals' + path, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { Accept: 'application/json', 'X-MoE-Evolution-Key': key, ...(body && { 'Content-Type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch {
      throw new TeamServiceError(502, 'MOE_APPROVAL_CONNECTION', body ? '审批结果尚未确认，请刷新提案状态' : '无法读取 MoE 提案，请稍后刷新');
    }
    if (!response.ok) {
      if (response.status === 404) throw new TeamServiceError(404, 'MOE_APPROVAL_MISSING', 'MoE 提案不存在');
      if ([400, 409].includes(response.status)) throw new TeamServiceError(409, 'MOE_APPROVAL_CONFLICT', 'MoE 未接受该操作，请刷新提案状态');
      throw new TeamServiceError(502, 'MOE_APPROVAL_UPSTREAM', [401, 403].includes(response.status)
        ? 'MoE 管理凭据未获授权' : 'MoE 服务暂不可用，请刷新提案状态');
    }
    try { return await response.json(); } catch { throw badResponse(); }
  }

  async function loadPage(status, page, size) {
    const data = await upstream(`?status=${status}&page=${page}&page_size=${size}`);
    if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.total) || data.total < 0) throw badResponse();
    return data;
  }

  async function* pendingRows() {
    const size = 100;
    for (let page = 1; ; page++) {
      const data = await loadPage('open', page, size);
      for (const row of data.items) {
        if (row?.status === 'submitted' || row?.status === 'report_review') yield row;
      }
      if (data.items.length < size || page * size >= data.total) return;
    }
  }

  async function pendingCount() {
    let count = 0;
    for await (const row of pendingRows()) {
      if (!proposalId.test(str(row.proposal_id))) throw badResponse();
      count++;
    }
    return { count };
  }

  async function list(filter, page) {
    if (!['pending', 'open', 'all'].includes(filter)) throw new TeamServiceError(400, 'MOE_APPROVAL_FILTER', '提案筛选无效');
    if (filter !== 'pending') {
      const data = await loadPage(filter, page, pageSize);
      return { items: data.items.map(summary), hasNext: page * pageSize < data.total };
    }
    const start = (page - 1) * pageSize;
    const items = [];
    let matched = 0;
    for await (const row of pendingRows()) {
      if (matched++ < start) continue;
      if (items.length === pageSize) return { items, hasNext: true };
      items.push(summary(row));
    }
    return { items, hasNext: false };
  }

  const get = async id => detail(await upstream('/' + id), id);
  const deciding = new Set();
  async function decide(id, action, input, username) {
    if (!requiredStage.has(action) || typeof input?.reason !== 'string' || input.reason.length > 500)
      throw new TeamServiceError(400, 'MOE_APPROVAL_INVALID', '审批意见最多 500 字');
    if (deciding.has(id)) throw new TeamServiceError(409, 'MOE_APPROVAL_BUSY', '该提案正在审批，请刷新状态');
    deciding.add(id);
    try {
      const current = await get(id);
      if (current.status !== requiredStage.get(action)) throw new TeamServiceError(409, 'MOE_APPROVAL_CONFLICT', '提案阶段已变化，请刷新后查看');
      const reason = [`评测平台审批人 ${username}`, input.reason.trim()].filter(Boolean).join(' · ');
      return detail(await upstream(`/${id}/${action}`, { reason }), id);
    } finally { deciding.delete(id); }
  }
  return { list, pendingCount, get, decide };
}

module.exports = { createApprovals, proposalId, requiredStage };
