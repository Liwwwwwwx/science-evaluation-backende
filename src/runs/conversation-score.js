const { visibleAnswer } = require('../scoring/single-run-input');

// 只读快照：保留空回答和中断轮次，不把一次重试变成一项新业务要求。
function buildConversationTranscript(run, turns) {
  const entries = [{ round: 1, question: String(run.question || ''), status: run.run?.status || run.status, job: run }];
  for (const [index, turn] of (Array.isArray(turns) ? turns : []).entries()) {
    const details = { ...(turn.artifactDetails || {}), ...(turn.productOutput || {}) };
    if (!details.productSession && turn.productSession) details.productSession = turn.productSession;
    const job = { serviceKey: run.serviceKey, nativeRunId: turn.taskId, answer: turn.answer || '',
      run: { status: turn.status === 'done' ? 'done' : 'error', serviceAddress: run.run?.serviceAddress,
        serviceAddressSource: run.run?.serviceAddressSource, details } };
    entries.push({ round: index + 2, question: String(turn.question || ''), status: turn.status || 'unknown',
      ...(turn.error ? { error: String(turn.error) } : {}), job });
  }
  for (const entry of entries) entry.answer = visibleAnswer(entry.job, value => value);
  return { entries, rounds: entries.length,
    transcript: entries.map(entry => `用户（第 ${entry.round} 轮）：${entry.question}\n\n助手（第 ${entry.round} 轮，${entry.status}）：${entry.answer || '【本轮无已保存回答】'}`).join('\n\n') };
}

module.exports = { buildConversationTranscript };
