const { evidence } = require('./evidence');
const { buildFileReview } = require('./file-review');

const VERSION = 'service-fixed-v0.1';
const CHECKS = {
  B02: ['表达清楚', '结论、参数和单位是否便于理解，不以篇幅长短判定'],
  B03: ['前后一致', '核对正文、表格及实际读到的附件；合理且明确的修订不算矛盾'],
  B04: ['依据可追溯', '关键结论是否提供来源、方法、假设或计算依据；存在依据不等于科学正确'],
  B05: ['执行与交付真实', '代码不等于已运行，文件名不等于已交付；区分证据缺失与明确未执行'],
  B06: ['文件可用', '分别说明文件读取失败、已确认缺陷和未完成检查；缺陷须写具体类型及数量，未读或未检查不能等同文件损坏，也不能据此断言未交付'],
  B07: ['边界说明', '区分完成、估算、假设、待验证及未完成内容'],
};
const MODES = ['analysis', 'pretrained_inference', 'code_execution', 'simulation', 'training', 'mixed', 'unclear'];
const short = value => typeof value === 'string' ? value.slice(0, 180) : '';

function fixedReviewContext(job) {
  const mission = ['mission-material', 'advanced_research', 'alpha-web-material', 'alpha-web-ic', 'alpha-web-research'].includes(job.serviceKey);
  const seen = new Set();
  const events = job.run?.details?.displayEvents;
  const teams = (Array.isArray(events) ? events : []).filter(event => {
    if (event?.type !== 'display.team_output' || !event.event_id) return false;
    const key = `${event.run_id || ''}:${event.event_id}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  }).map(event => ({ id: `${event.run_id || ''}:${event.event_id}`, name: short(event.team?.name) || '未命名团队', phase: short(event.phase) }));
  return { version: VERSION, target: mission ? 'mission' : 'service', teams };
}

function fixedReviewSchema(context) {
  return { checks: Object.keys(CHECKS).map(id => ({ id, status: 'unclear', note: '简短结论', evidence: [] })),
    execution: { kind: 'unclear', note: '执行方式及证据边界', evidence: [] },
    ...(context.target === 'mission' ? { teams: context.teams.map(team => ({ id: team.id, adoption: 'unclear', note: '本次输出采用情况', evidence: [] })),
      recovery: { status: 'unclear', note: '谁补跑、解决了什么、哪些仍未知', evidence: [] } } : {}) };
}

function fixedReviewPrompt(context) {
  return `固定标准 ${VERSION} 独立记录，不生成固定标准总分，也不因调用次数或执行路径直接加减分。B01由程序做语法检查，不能据此宣称页面渲染已通过。fixedReview.checks 每项恰好一次：${JSON.stringify(CHECKS)}。status用met/partial/unmet/not_applicable/unclear；除unclear外须引用当前材料中的有效片段；无法读取的必要文件或图像内容用unclear。note最多80字，写具体结论，不重复规则。execution.kind用${MODES.join('/')}，按执行记录判断；普通语言模型分析不是预训练物理模型推理，不能把评委thinking配置当成被测服务的思考模式。Mission每次团队输出分别记录adoption（full/partial/rejected/unclear），需要上游采用或拒绝的明确证据；只看到团队自己的输出不能证明上游采用。recovery.status用observed/unclear，note区分团队内部重试、上游声称重算与有独立日志的补跑。没有记录不能证明没有调用或没有补救，采用不等于结果正确。过程记录不包含隐藏思考内容。上下文：${JSON.stringify(context)}`;
}

function normalizeFixedReview(raw, input, markdown) {
  const context = input.fixedReviewContext;
  if (!context) return undefined;
  function assessed(item, key, allowed) {
    if (!item || !allowed.includes(item[key]) || !short(item.note)) return { [key]: 'unclear', note: '未取得有效评估结果', evidenceRefs: [] };
    const quote = evidence(item.evidence, input, 'all');
    if (item[key] !== 'unclear' && !quote.valid) return { [key]: 'unclear', note: '结论缺少可定位的证据', evidenceRefs: [], evidenceDiagnostic: quote.diagnostic };
    return { [key]: item[key], note: short(item.note), evidenceRefs: quote.refs };
  }
  const checks = Object.entries(CHECKS).map(([id, [label]]) => {
    const found = Array.isArray(raw?.checks) ? raw.checks.filter(item => item?.id === id) : [];
    const result = assessed(found.length === 1 ? found[0] : null, 'status', ['met', 'partial', 'unmet', 'not_applicable', 'unclear']);
    if (input.truncated && result.status === 'met') { result.status = 'unclear'; result.note = '输入不完整，无法确认整项符合'; }
    if (id === 'B06' && result.status === 'met' && input.attachmentCoverage?.files?.some(file => file.state !== 'included')) {
      result.status = 'unclear'; result.note = `${buildFileReview(input.attachmentCoverage).summary}；具体检查见文件检查明细`;
    }
    return { id, label, ...result };
  });
  return { version: VERSION, target: context.target, status: raw ? 'evaluated' : 'not_evaluated', checks,
    markdown: { status: markdown.status, coverage: markdown.coverage, issueCount: markdown.issues?.length || 0, rendering: 'not_checked' },
    execution: assessed(raw?.execution, 'kind', MODES),
    ...(context.target === 'mission' ? {
      teams: context.teams.map(team => {
        const found = Array.isArray(raw?.teams) ? raw.teams.filter(item => item?.id === team.id) : [];
        return { ...team, ...assessed(found.length === 1 ? found[0] : null, 'adoption', ['full', 'partial', 'rejected', 'unclear']) };
      }),
      recovery: assessed(raw?.recovery, 'status', ['observed', 'unclear']),
    } : {}),
  };
}

module.exports = { fixedReviewContext, fixedReviewSchema, fixedReviewPrompt, normalizeFixedReview };
