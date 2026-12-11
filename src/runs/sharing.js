const { randomUUID } = require('node:crypto');
const { TeamServiceError } = require('../errors');
const { redact, VERSION } = require('../scoring/service');
const { scoreView } = require('../scoring/score-view');
const { getParser } = require('../scoring/markdown');
const { DIMENSIONS } = require('../scoring/rules');
const { withAnswerArtifacts } = require('./answer-artifacts');
const { artifactFileInfo, runArtifactAllowed } = require('./artifacts');

const TERMINAL = "('done','error','cancelled')";
const SCORE_STATUS = new Set(['ready', 'pending', 'failed', 'absent', 'unavailable', 'skipped']);
const TASK_STATUS = new Set(['completed', 'partial', 'failed', 'unclear']);
const QUALIFICATION = new Set(['qualified', 'not_qualified', 'unclear']);
const DIMENSION_KEYS = Object.keys(DIMENSIONS);

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return Object.fromEntries(keys.flatMap(key => {
    const item = value[key];
    if (typeof item === 'string') return [[key, sharedText(item)]];
    if (typeof item === 'boolean' || Number.isFinite(item) || item === null) return [[key, item]];
    return [];
  }));
}

function sharedText(value) {
  if (typeof value !== 'string') return '';
  return redact(scoreView(value, { hideHtml: false }).compact);
}

function items(value, project) {
  return Array.isArray(value) ? value.map(item => project(item)).filter(Boolean) : undefined;
}

function sharedJudgeRound(score, status) {
  const quality = score?.quality;
  if (status !== 'ready' || quality?.version !== VERSION) return { status };
  const dimensions = Object.fromEntries(DIMENSION_KEYS.flatMap(dimension => {
    const selected = fields(quality.dimensions?.[dimension], ['label', 'score', 'weight', 'applicable', 'note']);
    return selected ? [[dimension, selected]] : [];
  }));
  const source = quality.source;
  return { status, quality: {
    ...fields(quality, ['total', 'comment', 'markdownStatus']), version: VERSION, dimensions,
    gaps: items(quality.gaps, sharedText), suggestions: items(quality.suggestions, sharedText),
    taskCompletion: quality.taskCompletion && {
      ...fields(quality.taskCompletion, ['status']),
      requirements: items(quality.taskCompletion.requirements, item => fields(item, ['id', 'requirement', 'critical', 'status', 'note'])),
    },
    qualification: fields(quality.qualification, ['status', 'passScore', 'markdownGate']),
    deliveryReview: fields(quality.deliveryReview, ['status', 'note', 'evidenceIssue']),
    evaluationIssues: items(quality.evaluationIssues, item => fields(item, ['path', 'code'])),
    source: source && {
      ...fields(source, ['truncated', 'outputTruncated']),
      imageCoverage: fields(source.imageCoverage, ['found', 'sent', 'external', 'blocked', 'overflow']),
      attachmentCoverage: source.attachmentCoverage && { files: items(source.attachmentCoverage.files, item => fields(item, ['state'])) },
    },
  } };
}

function sharedScoreDetails(row, summaries) {
  if (row.scoring_version !== VERSION && !Object.keys(summaries).some(key => row.scores[key]?.quality?.version === VERSION)) return {};
  const scores = Object.fromEntries(Object.entries(summaries).map(([key, { status }]) => {
    const score = row.scores[key];
    const result = sharedJudgeRound(score, status);
    if (Array.isArray(score?.rounds)) {
      result.rounds = items(score.rounds, round => sharedJudgeRound(round, SCORE_STATUS.has(round?.status) ? round.status : 'absent'));
      result.medianRound = [1, 2, 3].includes(score.medianRound) ? score.medianRound : null;
      result.reviewReasons = items(score.reviewReasons, reason => ({
        ...fields(reason, ['path', 'code']), rounds: items(reason?.rounds, n => [1, 2, 3].includes(n) ? n : null),
      }));
    }
    return [key, result];
  }));
  const rubric = row.scoring_rubric;
  const rule = row.scoring_rule;
  return { scoreDetails: {
    scores,
    scoring: { version: VERSION,
      rubric: rubric && {
        ...fields(rubric, ['visualAidsApplicable', 'visualAidsReason']),
        ...(rubric.scenario ? { scenario: {
          ...fields(rubric.scenario, ['version', 'totalRounds', 'resultScope']),
          ...Object.fromEntries(['assessedRounds', 'unassessedRounds', 'completedRounds'].map(key => [key, items(rubric.scenario[key], n => Number.isInteger(n) && n >= 1 && n <= 6 ? n : null)])),
        } } : {}),
        requirements: items(rubric.requirements, item => fields(item, ['id', 'requirement', 'critical'])),
      },
      ruleSnapshot: rule && {
        ...fields(rule, ['name', 'version']),
        ...(rule.id === 'builtin-v1' ? { id: 'builtin-v1' } : {}),
        config: rule.config && {
          ...fields(rule.config, ['passScore', 'contentInstructions', 'completionInstructions']),
          weights: fields(rule.config.weights, DIMENSION_KEYS),
        },
      },
    },
  } };
}

function shareInfo(row) {
  return row ? { id: row.share_id, path: `/shared/runs/${row.share_id}`, expiresAt: new Date(row.expires_at).toISOString() } : null;
}

function sharedScores(scores) {
  return Object.fromEntries(['deepSeekScore', 'qwenScore'].flatMap(key => {
    const item = scores?.[key];
    if (!item) return [];
    const quality = item.quality;
    const status = SCORE_STATUS.has(item.status) ? item.status : 'absent';
    const raw = quality?.total;
    const old = quality?.clarity?.score;
    const total = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 100 ? raw
      : typeof old === 'number' && Number.isFinite(old) && old >= 1 && old <= 5 ? Math.round(old * 200) / 10 : null;
    const taskStatus = quality?.taskCompletion?.status;
    const qualification = quality?.qualification?.status;
    return [[key, { status, total, taskStatus: TASK_STATUS.has(taskStatus) ? taskStatus : null,
      qualification: QUALIFICATION.has(qualification) ? qualification : null, provisional: quality?.source?.truncated === true }]];
  }));
}

function fileReference(url) {
  if (url.origin === 'https://www.science42.tech' && url.pathname.startsWith('/minio/')) {
    return JSON.stringify([url.origin, url.pathname, url.searchParams.get('versionId') || '']);
  }
  return url.href;
}

function eligibleFile(snapshot, file) {
  return runArtifactAllowed(snapshot, file) ? artifactFileInfo(snapshot, file) : null;
}

function shareArtifacts(snapshot, prefix, parser) {
  const references = new Map();
  const artifacts = [];
  const files = snapshot?.run?.details?.artifacts;
  for (const [index, file] of (Array.isArray(files) ? files : []).entries()) {
    const info = eligibleFile(snapshot, file);
    if (!info) continue;
    const path = `${prefix}/artifacts/${index}`;
    artifacts.push({ index, name: redact(info.filename), extension: info.extension,
      ...(Number.isFinite(file.size) && file.size > 0 ? { size: file.size } : {}) });
    if (file.url) {
      try {
        const key = fileReference(new URL(file.url));
        if (!references.has(key)) references.set(key, path);
      } catch { /* 内联文件可下载，无须替换正文地址。 */ }
    }
  }
  return { artifacts, rewrite: text => rewriteArtifactLinks(text, references, parser) };
}

function rewriteArtifactLinks(text, references, parser) {
  if (!references.size || !parser) return text;
  const lookup = address => {
    try { return references.get(fileReference(new URL(address.replace(/&amp;/gi, '&')))); }
    catch { return undefined; }
  };
  const changes = new Map();
  let tree;
  try { tree = parser.parse(text); } catch { return text; }
  const stack = [tree];
  while (stack.length) {
    const node = stack.pop();
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (Number.isInteger(start) && Number.isInteger(end)) {
      const raw = text.slice(start, end);
      if (node.type === 'html') {
        for (const element of raw.matchAll(/<(?:img|a)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
          for (const attribute of element[0].matchAll(/\s([a-z][-a-z\d_:]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gi)) {
            if (!['src', 'href'].includes(attribute[1].toLowerCase())) continue;
            const address = attribute[2] ?? attribute[3] ?? attribute[4];
            const path = lookup(address);
            if (!path) continue;
            const offset = start + element.index + attribute.index + attribute[0].lastIndexOf(address);
            changes.set(offset, { end: offset + address.length, value: path });
          }
        }
      } else if (['link', 'image', 'definition'].includes(node.type) && typeof node.url === 'string') {
        const path = lookup(node.url);
        if (path && (raw === node.url || raw === `<${node.url}>`)) {
          changes.set(start, { end, value: `[查看文件](${path})` });
        } else if (path) {
          const bound = node.children?.at(-1)?.position?.end.offset ?? start;
          const escaped = node.url.replace(/[()[\]\\]/g, '\\$&');
          // 使用解析树返回的完整链接目标，保留原来的标签、引号和括号。
          const spellings = [node.url, escaped].flatMap(value => [value.replace(/&/g, '&amp;'), value]);
          for (const marker of text.slice(bound, end).matchAll(/(?:\]\(\s*<?|\]:\s*<?)/g)) {
            const offset = bound + marker.index + marker[0].length;
            const address = spellings.find(value => offset + value.length <= end && text.startsWith(value, offset));
            if (address) { changes.set(offset, { end: offset + address.length, value: path }); break; }
          }
        }
      }
    }
    if (node.children) stack.push(...node.children);
  }
  let rewritten = '';
  let offset = 0;
  for (const [start, change] of [...changes].sort(([a], [b]) => a - b)) {
    rewritten += text.slice(offset, start) + change.value;
    offset = change.end;
  }
  return rewritten + text.slice(offset);
}

function sharedRun(row, primary, turns) {
  const truncated = row.answer_truncated === true || row.details_truncated === true;
  function visible(value, files) {
    if (typeof value !== 'string' || !value) return '';
    return redact(scoreView(files.rewrite(value), { hideHtml: false }).compact);
  }
  function sharedDetails(details, files) {
    const small = value => typeof value === 'string' ? redact(scoreView(files.rewrite(value), { hideHtml: false }).compact) : '';
    const displayEvents = (Array.isArray(details?.displayEvents) ? details.displayEvents : []).map(event => {
      if (!event || typeof event !== 'object') return null;
      const out = {};
      for (const key of ['type', 'phase', 'status', 'elapsed_s', 'call_seq', 'text_offset', 'received_order', 'event_id', 'step_id', 'seq', 'run_id', 'fence_risk']) {
        if (event[key] !== undefined) out[key] = event[key];
      }
      for (const key of ['title', 'detail', 'preview', 'question']) {
        if (typeof event[key] === 'string') out[key] = small(event[key]);
      }
      if (event.team && typeof event.team === 'object') out.team = { name: small(event.team.name) };
      if (typeof event.answer === 'string') out.answer = visible(event.answer, files);
      if (typeof event.content === 'string') out.content = visible(event.content, files);
      if (typeof event.delta === 'string') out.delta = visible(event.delta, files);
      if (Array.isArray(event.items)) out.items = event.items.map(item => {
        const row = item && typeof item === 'object' ? item : {};
        return { id: row.id, text: small(row.text), prompt: small(row.prompt), question: small(row.question) };
      }).filter(item => item.text || item.prompt || item.question);
      if (Array.isArray(event.questions)) out.questions = event.questions.map(item => {
        const row = item && typeof item === 'object' ? item : {};
        return { id: row.id, question: small(row.question) };
      }).filter(item => item.question);
      if (Array.isArray(event.metrics)) out.metrics = event.metrics.map(item => {
        const row = item && typeof item === 'object' ? item : {};
        return {
          label: small(row.label),
          ...(row.value !== undefined ? { value: typeof row.value === 'string' ? small(row.value) : row.value } : {}),
          unit: small(row.unit),
        };
      }).filter(item => item.label || item.value !== undefined || item.unit);
      return out;
    }).filter(Boolean);
    const productMessages = Array.isArray(details?.productMessages) ? details.productMessages.map(message => ({
      textStart: Number(message?.textStart) || 0, eventStart: Number(message?.eventStart) || 0,
    })) : null;
    return { displayEvents, ...(productMessages ? { productMessages } : {}) };
  }
  const answer = visible(row.answer, primary);
  const sections = (Array.isArray(row.display_events) ? row.display_events : []).flatMap(event => {
    if (!['display.team_output', 'display.final_answer'].includes(event?.type)) return [];
    const content = visible(event.phase === 'end' && typeof event.content === 'string' ? event.content : event.delta, primary);
    if (!content.trim()) return [];
    const team = typeof event.team?.name === 'string' ? redact(event.team.name) : '';
    return [{ title: event.type === 'display.final_answer' ? '最终总结' : team || '团队输出', content }];
  });
  const details = sharedDetails({ displayEvents: row.display_events, productMessages: row.run?.details?.productMessages }, primary);
  const conversation = row.run?.conversation && typeof row.run.conversation === 'object' && !Array.isArray(row.run.conversation) ? row.run.conversation : null;
  const conversationSummary = conversation ? sharedScores(conversation.scores) : null;
  const conversationDetails = conversation ? sharedScoreDetails({
    ...row, scores: conversation.scores,
    scoring_version: conversation.scoring?.version,
    scoring_rubric: conversation.scoring?.rubric,
    scoring_rule: conversation.scoring?.ruleSnapshot,
  }, conversationSummary) : {};
  const scenario = row.question_source_type === 'scenario' || Boolean(row.run?.scenario);
  const scores = sharedScores(row.scores);
  return { question: redact(row.question || ''), answer, sections, serviceKey: row.service_key,
    ...(scenario ? { questionSourceType: 'scenario', scenario: { totalRounds: row.run?.scenario?.plan?.rounds?.length || null } } : {}),
    artifacts: primary.artifacts,
    ...(details.displayEvents.length ? { details } : {}),
    ...(conversation ? { conversation: {
      scores: conversationDetails.scoreDetails?.scores || conversationSummary,
      ...(conversationDetails.scoreDetails?.scoring ? { scoring: { ...conversationDetails.scoreDetails.scoring,
        ...(conversation.scoring?.conversation ? { conversation: { rounds: items(conversation.scoring.conversation.rounds, round => fields(round, ['round', 'question', 'status'])) } } : {}),
      } } : {}),
    } } : {}),
    turns: turns.map(({ turn, files }) => {
      const narration = visible(turn.answer, files);
      const answer = [narration, ...(turn.productOutput?.displayEvents || [])
        .filter(event => event.type === 'display.final_answer')
        .map(event => event.phase === 'end' ? event.content : event.delta)]
        .map(value => visible(value, files)).filter(Boolean).join('\n\n');
      const turnDetails = sharedDetails(turn.productOutput, files);
      return { id: turn.id, question: redact(String(turn.question || '')), answer, narration,
        ...(turnDetails.displayEvents.length ? { details: turnDetails } : {}), status: turn.status, artifacts: files.artifacts };
    }),
    status: row.status, truncated, finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
    expiresAt: new Date(row.expires_at).toISOString(), scores, ...sharedScoreDetails(row, scores) };
}

function createRunSharing(pool) {
  let database;
  async function rows(sql, params) {
    if (!database) database = pool.query('SELECT current_database() AS name').then(({ rows }) => {
      if (!['science_admin', 'science_evaluation'].includes(rows[0]?.name)) throw Error('测评分享数据库不受支持');
    }).catch(error => { database = null; throw error; });
    await database;
    try { return (await pool.query(sql, params)).rows; }
    catch (error) {
      if (error.code === '42P01') throw new TeamServiceError(503, 'RUN_SHARE_STORAGE_UNAVAILABLE', '分享存储尚未开通');
      throw error;
    }
  }
  async function readRow(shareId) {
    const [row] = await rows(`SELECT s.run_id, s.expires_at, r.native_run_id, r.run, r.question_source_type, r.question, r.answer, r.answer_truncated, r.started_at, r.finished_at, r.service_key, r.status, r.scores,
      r.run#>'{details,displayEvents}' AS display_events, r.run#>'{details,truncated}' AS details_truncated,
      r.run#>>'{scoring,version}' AS scoring_version, r.run#>'{scoring,rubric}' AS scoring_rubric, r.run#>'{scoring,ruleSnapshot}' AS scoring_rule
      FROM public.evaluation_run_shares s JOIN public.unified_evaluation_runs r ON r.id=s.run_id
      WHERE s.share_id=$1 AND s.expires_at>now() AND NOT (coalesce(r.run,'{}'::jsonb) ? 'outputClearedAt')
      AND (r.status IN ${TERMINAL} OR (r.status='scoring' AND r.run->>'status' IN ${TERMINAL}))`, [shareId]);
    if (!row) throw new TeamServiceError(404, 'RUN_SHARE_INVALID', '分享链接无效或已过期');
    return row;
  }
  async function savedTurns(runId) {
    const [storage] = await rows("SELECT to_regclass('public.evaluation_research_turns') IS NOT NULL AS ready");
    if (!storage?.ready) return [];
    const [row] = await rows('SELECT turns FROM public.evaluation_research_turns WHERE run_id=$1', [runId]);
    return (Array.isArray(row?.turns) ? row.turns : []).filter(turn =>
      /^[\x21-\x7e]{1,128}$/.test(turn?.id) && ['done', 'failed', 'error', 'stopped', 'cancelled'].includes(turn.status));
  }
  function primarySnapshot(row) {
    return withAnswerArtifacts({ serviceKey: row.service_key, status: row.status, answer: row.answer, nativeRunId: row.native_run_id, run: row.run });
  }
  function turnSnapshot(row, turn) {
    return { serviceKey: row.service_key, nativeRunId: turn.taskId, run: {
      adapterKey: row.run?.adapterKey, serviceAddress: row.run?.serviceAddress, serviceAddressSource: row.run?.serviceAddressSource, details: turn.artifactDetails,
    } };
  }
  const sharePath = shareId => `/api/evaluation/unified/shared-runs/${shareId}`;
  return {
    async get(runId) {
      const [row] = await rows('SELECT share_id, expires_at FROM public.evaluation_run_shares WHERE run_id=$1 AND expires_at>now()', [runId]);
      return shareInfo(row);
    },
    async create(runId, userId) {
      const [row] = await rows(`INSERT INTO public.evaluation_run_shares AS share (run_id, share_id, expires_at)
        SELECT id, $3, now() + interval '30 days' FROM public.unified_evaluation_runs
        WHERE id=$1 AND (origin='automation' OR owner_user_id=$2)
          AND status IN ${TERMINAL} AND NOT (coalesce(run,'{}'::jsonb) ? 'outputClearedAt')
        ON CONFLICT (run_id) DO UPDATE SET
          share_id=CASE WHEN share.expires_at>now() THEN share.share_id ELSE excluded.share_id END,
          expires_at=CASE WHEN share.expires_at>now() THEN share.expires_at ELSE excluded.expires_at END
        RETURNING share_id, expires_at`, [runId, userId, randomUUID()]);
      if (!row) throw new TeamServiceError(409, 'RUN_SHARE_INELIGIBLE', '只有保留输出的已结束运行可以分享');
      return shareInfo(row);
    },
    async revoke(runId, userId, shareId) {
      await rows(`UPDATE public.evaluation_run_shares s SET expires_at=now()
        FROM public.unified_evaluation_runs r WHERE s.run_id=r.id AND r.id=$1
        AND (r.origin='automation' OR r.owner_user_id=$2) AND s.share_id=$3 AND s.expires_at>now()`, [runId, userId, shareId]);
    },
    async read(shareId) {
      const row = await readRow(shareId);
      const prefix = sharePath(shareId);
      const [snapshot, turns, parser] = await Promise.all([primarySnapshot(row), savedTurns(row.run_id), getParser().catch(() => null)]);
      return sharedRun(row, shareArtifacts(snapshot, prefix, parser), turns.map(turn => ({
        turn, files: shareArtifacts(turnSnapshot(row, turn), `${prefix}/turns/${encodeURIComponent(turn.id)}`, parser),
      })));
    },
    async artifactSnapshot(shareId, turnId, index) {
      const row = await readRow(shareId);
      let snapshot;
      if (turnId) {
        const turn = (await savedTurns(row.run_id)).find(item => item.id === turnId);
        if (turn) snapshot = turnSnapshot(row, turn);
      } else snapshot = await primarySnapshot(row);
      const file = snapshot?.run?.details?.artifacts?.[index];
      if (!file || !eligibleFile(snapshot, file)) {
        throw new TeamServiceError(404, 'ARTIFACT_NOT_FOUND', '分享文件不存在');
      }
      return snapshot;
    },
  };
}

module.exports = { createRunSharing };
