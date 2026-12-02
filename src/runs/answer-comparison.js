const fs = require('node:fs');
const path = require('node:path');
const { TeamServiceError } = require('../errors');
const { createScoringClients } = require('../scoring/clients');
const { createScoringService, redact } = require('../scoring/service');
const { scoreView } = require('../scoring/score-view');
const { builtinRule } = require('../scoring/rules');

const models = { deepSeekScore: 'DeepSeek', qwenScore: '千问' };
const fail = (status, message) => new TeamServiceError(status, 'ANSWER_COMPARISON_UNAVAILABLE', message);

function comparisonText(value) {
  return scoreView(redact(value)).compact.replace(/(https?:\/\/[^\s?<>()[\]]+)\?[^\s<>()[\]]+/gi, '$1')
    .replace(/!\[([^\]]*)\]\([^\n)]+\)/g, '［图片：$1］').trim();
}

function productAnswer(run) {
  const details = run.run?.details;
  const finals = (details?.displayEvents || []).filter(e => e.type === 'display.final_answer' && ['end', 'exit'].includes(e.phase))
    .map(e => e.content || e.delta).filter(text => typeof text === 'string' && text.trim());
  const body = finals.length ? [...new Set(finals)].join('\n\n') : [details?.result?.answer, details?.result?.content, run.answer].find(x => typeof x === 'string' && x.trim());
  if ((!finals.length && run.answerTruncated) || !body) throw fail(409, '本次运行没有可用于对比的完整文本回答');
  const text = comparisonText(body);
  if (!text || text.length > 60000) throw fail(409, '同题对比需要一份不超过 6 万字的完整文本回答');
  return text;
}

function judgeDetails(score) {
  return { status: score.status, model: score.model, score: score.quality?.total ?? null,
    comment: score.quality?.comment, strengths: score.quality?.highlights, gaps: score.quality?.gaps,
    suggestions: score.quality?.suggestions, medianRound: score.medianRound,
    dimensions: Object.entries(score.quality?.dimensions || {}).filter(([, d]) => d.applicable && Number.isFinite(d.score))
      .map(([id, d]) => ({ id, label: d.label, score: d.score, note: d.note })),
    requirements: score.quality?.taskCompletion?.requirements?.map(({ id, requirement, status, note, evidence }) => ({
      id, requirement, status, note, evidence,
    })),
    rounds: score.rounds?.map(r => r.quality?.total ?? null), needsReview: score.repairStatus === 'needs_review',
    error: score.error };
}

// 本地单实例：每次模型交付后原子保存，刷新页面只读结果。重启后的未完成工作由用户点击续跑。
function createAnswerComparison({ directory, clients = createScoringClients(), scoreService = createScoringService, maxActive = 2 }) {
  const active = new Set();
  const file = id => path.join(directory, id + '.json');
  function load(id) {
    try { return JSON.parse(fs.readFileSync(file(id), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function save(state) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = file(state.runId);
    fs.writeFileSync(target + '.tmp', JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(target + '.tmp', target);
  }
  function view(state) {
    if (!state) return { status: 'idle' };
    const { rule, rubric, ...data } = state;
    return { ...data, rubric: rubric?.requirements?.map(item => item.requirement), ruleName: rule.name };
  }
  function get(id) {
    const state = load(id);
    if (state && ['answering', 'scoring'].includes(state.status) && !active.has(id)) {
      state.status = 'failed'; state.error = '上次对比中断，可继续处理已保存的回答。';
    }
    return view(state);
  }
  async function execute(state) {
    const rows = state.rows;
    await Promise.all(rows.slice(1).map(async row => {
      if (row.answer) return;
      try {
        row.model = clients[row.key].model;
        const answer = comparisonText(await clients[row.key].answer(state.question));
        if (!answer || answer.length > 60000) throw Error('回答长度无效');
        row.answer = answer;
        delete row.error;
      } catch (error) {
        const reason = error instanceof Error && error.message ? `：${error.message}` : '';
        row.error = `回答生成失败${reason}`.slice(0, 200);
      }
      save(state);
    }));
    const missing = rows.filter(row => !row.answer);
    if (missing.length) throw Object.assign(Error('部分回答生成失败，重试会复用已有回答。'),
      { detail: missing.map(row => `${row.label || row.key}${row.error ? `（${row.error}）` : ''}`).join('；') });
    state.status = 'scoring'; save(state);
    // 第一份答卷建立或复用原题评分清单；只有清单就绪，才允许后两份进入同一套三评。
    async function score(row) {
      const pending = Object.keys(models).filter(key => row.judges?.[key]?.status !== 'ready');
      if (!pending.length) return;
      const judges = Object.fromEntries(pending.map(key => [key, clients[key]]));
      const scoring = scoreService({ clients: judges, remediationDir: null });
      const output = await scoring.score({ runId: state.runId, question: state.question, answer: row.answer,
        run: { status: 'done', ruleSnapshot: state.rule, scoring: { rubric: state.rubric } } });
      if (output.scoring.rubric) state.rubric = output.scoring.rubric;
      row.judges ||= {};
      for (const key of pending) row.judges[key] = judgeDetails(output.scores[key]);
      save(state);
    }
    await score(rows[0]);
    if (!state.rubric) throw Error('统一评分清单生成失败，可重试。');
    await Promise.all(rows.slice(1).map(score));
    if (rows.some(row => Object.keys(models).some(key => row.judges?.[key]?.status !== 'ready'))) throw Error('部分评分未完成，可重试失败的评委。');
    state.status = 'done'; save(state);
  }
  function start(run) {
    if (run.status !== 'done' || run.run?.outputClearedAt) throw fail(409, '请等待完整回答和原测评结束');
    const id = run.runId;
    let state = load(id);
    if (active.has(id) || state?.status === 'done') return view(state);
    if (active.size >= maxActive) throw fail(429, '正在处理其他同题对比，请稍后再试');
    if (Object.keys(models).some(key => !clients[key]?.isConfigured())) throw fail(503, '千问和 DeepSeek 均需配置后才能对比');
    if (!state) {
      state = { runId: id, question: redact(run.question), rule: run.run?.ruleSnapshot || run.run?.scoring?.ruleSnapshot || builtinRule(),
        rubric: run.run?.scoring?.rubric || null, rows: [{ key: 'product', answer: productAnswer(run) },
          ...Object.entries(models).map(([key, label]) => ({ key, label }))] };
    }
    state.status = 'answering'; delete state.error;
    save(state); active.add(id);
    void execute(state).catch(error => {
      state.status = 'failed';
      state.error = error.detail ? `部分回答生成失败：${error.detail}。重试会复用已有回答。`
        : ['部分回答生成失败，重试会复用已有回答。', '统一评分清单生成失败，可重试。', '部分评分未完成，可重试失败的评委。'].includes(error.message) ? error.message : '对比处理中断，请重试。';
      save(state);
    }).catch(() => console.error('本地对比结果保存失败')).finally(() => active.delete(id));
    return view(state);
  }
  return { get, start };
}
module.exports = { createAnswerComparison };
