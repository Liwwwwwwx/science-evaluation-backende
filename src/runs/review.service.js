const { TeamServiceError } = require('../errors');
const { buildAiReviewPrompt, normalizeAiDraft } = require('./ai-review');
const { isReviewDecision, reviewTarget } = require('./review-policy');

function createReviewService({ repository, reviewClient, runs }) {
  const aiReviewInFlight = new Map();

  async function aiReview(runId, { scope, context, scopeLabel } = {}) {
    if (!repository?.reviewAi) throw new TeamServiceError(503, 'REVIEW_UNAVAILABLE', '复核记录存储尚未配置');
    if (!scope) throw new TeamServiceError(403, 'FORBIDDEN', '只能由有写权限的成员触发 AI 复核');
    if (!reviewClient || (typeof reviewClient.isConfigured === 'function' && !reviewClient.isConfigured())) {
      throw new TeamServiceError(503, 'AI_REVIEW_UNAVAILABLE', 'AI 复核尚未配置');
    }
    if (!context || typeof context !== 'object' || Array.isArray(context)) throw new TeamServiceError(400, 'REVIEW_INVALID', '缺少复核上下文');
    const { current, attemptId } = reviewTarget(await repository.get(runId));
    const label = typeof scopeLabel === 'string' ? scopeLabel.trim().slice(0, 40) : '';
    const stored = current.run?.reviewAi;
    if (stored && typeof stored === 'object' && !Array.isArray(stored) && stored.attemptId === attemptId && stored.scopeLabel === label) {
      return { draft: stored };
    }
    const key = `${runId}:${attemptId}:${label}`;
    const pending = aiReviewInFlight.get(key);
    if (pending) return pending;
    const task = (async () => {
      const prompt = buildAiReviewPrompt({ question: current.question, answer: current.answer, context, scopeLabel: label, answerTruncated: current.answerTruncated === true });
      let raw;
      try {
        // 用量表目前只允许 initial/rescore/direct + rubric/judge，AI 复核先不写用量。
        raw = await reviewClient.callJson(prompt);
      } catch (error) {
        console.error('AI 预复核调用失败', runId, error?.message || error);
        throw new TeamServiceError(502, 'AI_REVIEW_FAILED', 'AI 预复核暂不可用，请按人工复核继续');
      }
      let normalized;
      try {
        normalized = normalizeAiDraft(raw, { model: reviewClient.model });
      } catch (error) {
        throw new TeamServiceError(502, 'AI_REVIEW_INVALID', error?.message || 'AI 预复核输出无法解析');
      }
      const draft = { ...normalized, attemptId, scopeLabel: label, at: new Date().toISOString() };
      const updated = await repository.reviewAi(runId, draft);
      if (!updated) throw new TeamServiceError(409, 'REVIEW_CONFLICT', '运行记录已变化，请刷新后重试');
      const job = runs.get(runId);
      if (job) job.run = { ...job.run, reviewAi: draft };
      return { draft };
    })();
    aiReviewInFlight.set(key, task);
    try { return await task; } finally { aiReviewInFlight.delete(key); }
  }

  async function reviewRun(runId, { scope, decision, note, reviewer } = {}) {
    if (!repository?.review) throw new TeamServiceError(503, 'REVIEW_UNAVAILABLE', '复核记录存储尚未配置');
    if (!scope) throw new TeamServiceError(403, 'FORBIDDEN', '只能由有写权限的成员复核');
    if (!isReviewDecision(decision)) throw new TeamServiceError(400, 'REVIEW_INVALID', '复核结论无效');
    const { current, attemptId } = reviewTarget(await repository.get(runId));
    const cleanNote = typeof note === 'string' ? note.trim().slice(0, 2000) : '';
    const storedAi = current.run?.reviewAi && typeof current.run.reviewAi === 'object' && !Array.isArray(current.run.reviewAi) ? current.run.reviewAi : null;
    const ai = storedAi && storedAi.attemptId === attemptId
      ? { ...storedAi, adopted: storedAi.decision === decision && (typeof storedAi.note === 'string' ? storedAi.note : '') === cleanNote }
      : null;
    const review = {
      decision,
      note: cleanNote,
      reviewer: typeof reviewer === 'string' && reviewer.trim() ? reviewer.trim().slice(0, 120) : (scope.startsWith('evaluation-user:') ? scope.slice('evaluation-user:'.length) : 'automation'),
      at: new Date().toISOString(),
      ...(ai ? { ai } : {}),
    };
    const updated = await repository.review(runId, review);
    if (!updated) throw new TeamServiceError(409, 'REVIEW_CONFLICT', '运行记录已变化，请刷新后重试');
    const job = runs.get(runId);
    if (job) job.run = { ...job.run, review };
    return { review };
  }

  return { aiReview, reviewRun };
}

module.exports = { createReviewService };
