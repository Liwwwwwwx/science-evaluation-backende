function finalAnswer(events) {
  return (Array.isArray(events) ? events : [])
    .filter(event => event?.type === 'display.final_answer')
    .map(event => event.phase === 'end' && typeof event.content === 'string' ? event.content : event.delta)
    .filter(value => typeof value === 'string' && value.trim())
    .join('\n\n');
}

function turnAnswer(turn) {
  return finalAnswer(turn?.productOutput?.displayEvents) || (typeof turn?.answer === 'string' ? turn.answer : '');
}

function buildConversationTranscript(run, turns) {
  const first = finalAnswer(run?.run?.details?.displayEvents) || (typeof run?.answer === 'string' ? run.answer : '');
  const parts = [];
  const question = typeof run?.question === 'string' ? run.question.trim() : '';
  if (question || first.trim()) parts.push(`用户（第 1 轮）：${question}`, `助手（第 1 轮）：${first.trim()}`);
  (Array.isArray(turns) ? turns : []).forEach((turn, index) => {
    const nextQuestion = typeof turn?.question === 'string' ? turn.question.trim() : '';
    const nextAnswer = turnAnswer(turn).trim();
    if (!nextQuestion || !nextAnswer) return;
    parts.push(`用户（第 ${index + 2} 轮）：${nextQuestion}`, `助手（第 ${index + 2} 轮）：${nextAnswer}`);
  });
  return { transcript: parts.join('\n\n'), rounds: Math.max(1, parts.length / 2) };
}

module.exports = { buildConversationTranscript };
