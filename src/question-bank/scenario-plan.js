/**
 * Contract for an AI-generated, multi-round question.
 *
 * This module deliberately contains no service routing. `teamKeys` describe
 * the capabilities that the scenario is intended to exercise. Mission may
 * route to any of them, while a direct service run can still use the same
 * question as a scenario-level test.
 */

const { isThermalSpecAttachment } = require('./scenario-materials');

const TEAM_DEFINITIONS = Object.freeze({
  code: { label: '代码工程师（编码运行调试）', capability: '写码、跑码、修错、出图' },
  'physics-inference': { label: 'AI4S 物理大模型（预训练物理大模型）', capability: '支持的内置物理算例直接推理' },
  'physics-training': { label: 'AI4S 物理大模型（泛化物理建模与 AI4S 训练）', capability: '泛化物理建模、PINN、Diffusion、FNO 训练' },
  dft: { label: '材料 DFT 计算', capability: '结构弛豫、SCF、能带和态密度计算' },
  'molecular-design': { label: '新材料分子结构（DCM）', capability: '新材料分子结构生成' },
  composition: { label: '材料配比设计优化与合成制备（DCM）', capability: '组分、配比和制备方案设计' },
  optimization: { label: '数学建模与优化求解', capability: '数学建模、优化求解和结构优化' },
  'mechanism-literature': { label: '科学机理文献检索', capability: '材料机理文献题录与证据检索' },
  'aerospace-literature': { label: '航空航天总体设计文献库', capability: '航空航天专业文献检索' },
  cad: { label: 'CAD 几何建模与生成', capability: '零件和装配体的 STEP、STL、GLB 建模' },
  'file-analysis': { label: '文件分析总结', capability: '长文档与数据文件归纳' },
  'general-qa': { label: '通用知识问答与常识推理', capability: '通用问答和常识推理兜底' },
  'robot-data': { label: '数据采集（Robot IMU 与压力数据）', capability: '机器人 IMU、压力等传感数据采集' },
});

const TEAM_KEYS = Object.freeze(Object.keys(TEAM_DEFINITIONS));
const INPUT_KINDS = Object.freeze(['inline', 'previous', 'attachment', 'runtime']);
// Keep a margin below the 256 KiB JSON proxy limit for the surrounding request.
const MAX_PLAN_BYTES = 220 * 1024;
const MAX_ROUNDS = 6;
const MIN_ROUNDS = 2;

class ScenarioPlanError extends Error {
  constructor(message, path = '') {
    super(path ? `${path}：${message}` : message);
    this.name = 'ScenarioPlanError';
    this.code = 'SCENARIO_PLAN_INVALID';
    this.path = path;
    this.status = 400;
  }
}

function stringValue(value, path, { min = 1, max = 2000 } = {}) {
  if (typeof value !== 'string') throw new ScenarioPlanError('必须是文本', path);
  // 场景题的标题、正文和附件内容都是业务输入。大小写、换行和首尾空白
  // 可能会影响后续轮次或评委复核，因此校验时只用 trim 判断是否为空，
  // 返回值保留原始字符。
  if (value.trim().length < min || value.length > max) throw new ScenarioPlanError(`长度需为 ${min}-${max} 字符`, path);
  return value;
}

function teamKeyList(value, path, { required = true } = {}) {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || (required && value.length < 1) || value.length > TEAM_KEYS.length) {
    throw new ScenarioPlanError(`请选择 1-${TEAM_KEYS.length} 个服务能力`, path);
  }
  const result = value.map((item, index) => stringValue(item, `${path}[${index}]`, { max: 80 }));
  if (new Set(result).size !== result.length) throw new ScenarioPlanError('不能重复', path);
  for (const key of result) if (!Object.hasOwn(TEAM_DEFINITIONS, key)) throw new ScenarioPlanError(`未知服务能力「${key}」`, path);
  return result;
}

function safeFilename(value, path) {
  const filename = stringValue(value, path, { max: 160 });
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..') || !/^[\w\-.\u4e00-\u9fff ]+$/.test(filename)) {
    throw new ScenarioPlanError('文件名只能包含字母、数字、中文、空格、点和短横线', path);
  }
  if (!/\.(?:csv|txt|pdf)$/i.test(filename)) throw new ScenarioPlanError('附件只支持 UTF-8 CSV、TXT 或平台生成的 PDF 规格书', path);
  return filename;
}

function normalizeInput(value, path, roundIndex) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ScenarioPlanError('必须是对象', path);
  const kind = stringValue(value.kind, `${path}.kind`, { max: 20 });
  if (!INPUT_KINDS.includes(kind)) throw new ScenarioPlanError(`类型必须是 ${INPUT_KINDS.join('、')}`, `${path}.kind`);
  const description = stringValue(value.description, `${path}.description`, { max: 500 });
  const result = { kind, description };
  if (kind === 'previous') {
    if (!Number.isInteger(value.fromRound) || value.fromRound < 1 || value.fromRound >= roundIndex) {
      throw new ScenarioPlanError(`必须引用前面的轮次（1-${roundIndex - 1}）`, `${path}.fromRound`);
    }
    result.fromRound = value.fromRound;
  }
  if (kind === 'attachment') {
    result.filename = safeFilename(value.filename, `${path}.filename`);
    result.content = stringValue(value.content, `${path}.content`, { max: 64 * 1024 });
    if (/\.pdf$/i.test(result.filename) && !isThermalSpecAttachment(result)) {
      throw new ScenarioPlanError('PDF 附件必须是平台生成的 ASCII 分页规格书', `${path}.content`);
    }
    // This is a generated fixture, never a remote URL supplied by the model.
    result.encoding = 'utf-8';
    result.mimeType = /\.csv$/i.test(result.filename) ? 'text/csv; charset=utf-8' : /\.pdf$/i.test(result.filename) ? 'application/pdf' : 'text/plain; charset=utf-8';
  }
  if (kind === 'inline' && value.content !== undefined) result.content = stringValue(value.content, `${path}.content`, { max: 32 * 1024 });
  return result;
}

function normalizeRound(value, index, planTeams) {
  const path = `rounds[${index}]`;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ScenarioPlanError('必须是对象', path);
  const roundTeams = teamKeyList(value.teamKeys, `${path}.teamKeys`);
  for (const key of roundTeams) if (!planTeams.includes(key)) throw new ScenarioPlanError(`未列在题目服务能力中「${key}」`, `${path}.teamKeys`);
  if (!Array.isArray(value.inputs) || value.inputs.length > 12) throw new ScenarioPlanError('每轮最多 12 个输入', `${path}.inputs`);
  const inputs = value.inputs.map((input, inputIndex) => normalizeInput(input, `${path}.inputs[${inputIndex}]`, index + 1));
  if (/(?:读取|根据|查看|分析|从).{0,12}(?:随题附件|所附文件|本轮附件|附件中|附件里)/i.test(value.question)
    && !inputs.some(input => input.kind === 'attachment')) {
    throw new ScenarioPlanError('题面要求读取附件或文件时，必须提供对应输入', `${path}.inputs`);
  }
  if (!inputs.length) throw new ScenarioPlanError('请注明题面条件或实际输入来源', `${path}.inputs`);
  if (index > 0 && !inputs.some(input => input.kind === 'previous')) {
    throw new ScenarioPlanError('从第二轮起至少要引用一个前轮产出，确保题目是连续流程', `${path}.inputs`);
  }
  if (!Array.isArray(value.acceptance) || value.acceptance.length < 1 || value.acceptance.length > 12) {
    throw new ScenarioPlanError('需要 1-12 条验收标准', `${path}.acceptance`);
  }
  return {
    round: index + 1,
    question: stringValue(value.question, `${path}.question`, { min: 8, max: 2000 }),
    teamKeys: roundTeams,
    inputs,
    deliverable: stringValue(value.deliverable, `${path}.deliverable`, { max: 800 }),
    acceptance: value.acceptance.map((item, itemIndex) => stringValue(item, `${path}.acceptance[${itemIndex}]`, { max: 500 })),
  };
}

function validateScenarioPlan(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ScenarioPlanError('必须是对象');
  if (value.version !== 1) throw new ScenarioPlanError('版本必须为 1', 'version');
  const planTeams = teamKeyList(value.teamKeys, 'teamKeys');
  if (!Array.isArray(value.rounds) || value.rounds.length < MIN_ROUNDS || value.rounds.length > MAX_ROUNDS) {
    throw new ScenarioPlanError(`轮次需为 ${MIN_ROUNDS}-${MAX_ROUNDS} 轮`, 'rounds');
  }
  const rounds = value.rounds.map((round, index) => normalizeRound(round, index, planTeams));
  const usedTeams = new Set(rounds.flatMap(round => round.teamKeys));
  const missingTeams = planTeams.filter(key => !usedTeams.has(key));
  if (missingTeams.length) throw new ScenarioPlanError(`以下能力没有落到任何轮次：${missingTeams.join('、')}`, 'rounds');
  const normalized = {
    version: 1,
    title: stringValue(value.title, 'title', { min: 2, max: 240 }),
    goal: stringValue(value.goal, 'goal', { min: 8, max: 1000 }),
    teamKeys: planTeams,
    rounds,
  };
  const bytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
  if (bytes > MAX_PLAN_BYTES) throw new ScenarioPlanError(`题目附件和正文合计不能超过 ${MAX_PLAN_BYTES} 字节`, 'plan');
  return normalized;
}

function teamPrompt(teamKeys) {
  return teamKeys.map(key => {
    const team = TEAM_DEFINITIONS[key];
    return `- ${key}：${team.label}；能力：${team.capability}`;
  }).join('\n');
}

function scenarioGenerationPrompt({ serviceKey, serviceLabel, topic, roundCount, teamKeys, scenarioDescription = '', generationPrompt = '', material = null }) {
  const serviceMode = serviceKey === 'mission-material' || serviceKey === 'advanced_research' ? '这是上游 Mission 目标服务。teamKeys 只是要覆盖的能力，不代表平台一定会直接调用这些团队。' : '这是直连服务的场景题，teamKeys 表示这道综合题希望覆盖的能力。';
  const materialRule = material
    ? `平台已准备随题材料「${material.filename}」。第一轮必须引用这个确切文件名，不能自行改名或再造一个同名附件。以下是附件的实际内容（PDF 源文本以换页符分隔页码）：${JSON.stringify(material.content)}。围绕这些数据出第一轮题并给出可独立复算的验收值。原件缺少的参数须在后续轮由用户明确补给，或将相应交付标作有条件。`
    : '如需数据或文档，将可用模拟数据写进题面，或在对应轮次生成内容完整的 TXT/CSV；设备、数据库和算例写成运行前置条件。';
  return `请为科研评测平台生成 1 道多轮场景大题。${serviceMode}
目标服务：${serviceLabel || serviceKey}（${serviceKey}）。
用户主题：${topic || '请从该服务适用的真实科研业务中选择一个具体、可验收的场景。'}
管理员选择的服务能力：
${teamPrompt(teamKeys)}
${scenarioDescription ? `管理员配置的场景说明：${scenarioDescription}\n` : ''}
${generationPrompt ? `目标服务的出题要求：${generationPrompt}\n` : ''}
${materialRule}
要求：
1. 题目必须是一个完整业务目标，分 ${roundCount} 轮连续完成。第一轮交代目标和可用输入，后续轮次必须使用前轮产出并提出新的决定或交付要求。
2. 每一轮写清 question、teamKeys、inputs、deliverable、acceptance。inputs 至少一项，自包含题面列为 inline。inputs 的 kind 只能是 inline、previous、attachment、runtime。第二轮起至少引用 previous，并把 fromRound 指向更早轮次。
3. inline 的 content 可直接放少量假设数据。attachment 必须给出真实可读的 UTF-8 CSV 或 TXT 内容、filename 和 description；PDF 只能使用平台提供的规格书，不得自编 PDF。不得给远程 URL、绝对路径、虚构的“已上传文件”或未提供的实验结果。runtime 只能用于设备、检索库或服务运行时才能获得的输入，并在 description 说清前置条件。
4. 题面不能要求一个服务完成它没有的能力。若场景需要多个能力，把它们拆到对应轮次，并把前一轮交付明确写成后一轮输入。不要把团队名称当作路由指令。
5. 验收标准要能由评委复核，优先写具体数值、格式、文件可读性、约束是否满足、引用能否追溯。把“等待实际运行”写成 runtime 前置条件，不要编造结果。
6. 只输出 JSON，不要 markdown，不要解释。严格格式：
{"items":[{"title":"题目标题","goal":"最终交付目标","version":1,"teamKeys":[...],"rounds":[{"question":"本轮用户原话","teamKeys":[...],"inputs":[{"kind":"inline|previous|attachment|runtime","description":"输入说明","fromRound":1,"filename":"fixture.csv","content":"UTF-8 内容"}],"deliverable":"本轮交付","acceptance":["可核对标准"]}]}]}
不要在 teamKeys 中添加未列出的能力，不要生成第二道题。`;
}

function extractScenarioPlan(data) {
  if (!data || typeof data !== 'object') return null;
  const candidate = data.scenarioPlan || data.plan || (Array.isArray(data.items) ? data.items[0]?.scenarioPlan || data.items[0] : null);
  return candidate && typeof candidate === 'object' ? candidate : null;
}

module.exports = {
  TEAM_DEFINITIONS,
  TEAM_KEYS,
  INPUT_KINDS,
  MAX_PLAN_BYTES,
  MIN_ROUNDS,
  MAX_ROUNDS,
  ScenarioPlanError,
  validateScenarioPlan,
  scenarioGenerationPrompt,
  extractScenarioPlan,
};
