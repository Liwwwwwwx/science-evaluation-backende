const { TeamServiceError } = require('../errors');

const periodicTable = `
H氢 He氦 Li锂 Be铍 B硼 C碳 N氮 O氧 F氟 Ne氖 Na钠 Mg镁 Al铝 Si硅 P磷 S硫 Cl氯 Ar氩
K钾 Ca钙 Sc钪 Ti钛 V钒 Cr铬 Mn锰 Fe铁 Co钴 Ni镍 Cu铜 Zn锌 Ga镓 Ge锗 As砷 Se硒 Br溴 Kr氪
Rb铷 Sr锶 Y钇 Zr锆 Nb铌 Mo钼 Tc锝 Ru钌 Rh铑 Pd钯 Ag银 Cd镉 In铟 Sn锡 Sb锑 Te碲 I碘 Xe氙
Cs铯 Ba钡 La镧 Ce铈 Pr镨 Nd钕 Pm钷 Sm钐 Eu铕 Gd钆 Tb铽 Dy镝 Ho钬 Er铒 Tm铥 Yb镱 Lu镥
Hf铪 Ta钽 W钨 Re铼 Os锇 Ir铱 Pt铂 Au金 Hg汞 Tl铊 Pb铅 Bi铋 Po钋 At砹 Rn氡 Fr钫 Ra镭
Ac锕 Th钍 Pa镤 U铀 Np镎 Pu钚 Am镅 Cm锔 Bk锫 Cf锎 Es锿 Fm镄 Md钔 No锘 Lr铹
Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og`;
const elements = new Set();
const elementNames = new Map();
for (const [, symbol, name] of periodicTable.matchAll(/([A-Z][a-z]?)(\p{Script=Han})?/gu)) {
  elements.add(symbol);
  if (name) elementNames.set(name, symbol);
}
const invalid = message => new TeamServiceError(400, 'INVALID_MATERIAL_FOLLOWUP', message);

function composition(formula) {
  if (typeof formula !== 'string' || formula.length > 120 || !/^(?:[A-Z][a-z]?(?:[1-9]\d{0,3})?)+$/.test(formula)) return null;
  const atoms = new Map();
  for (const [, symbol, count] of formula.matchAll(/([A-Z][a-z]?)(\d*)/g)) {
    if (!elements.has(symbol)) return null;
    atoms.set(symbol, (atoms.get(symbol) || 0) + Number(count || 1));
  }
  return atoms;
}

function fixedMaterial(details) {
  const snapshot = details?.snapshot?.data;
  const constraints = snapshot?.generation?.metadata?.final_constraints || snapshot?.constraints;
  if (snapshot?.status !== 'ok' || snapshot.generation?.status !== 'ok' || constraints?.generation_mode !== 'csp' ||
      !composition(constraints.target_formula) || !validCount(constraints.requested_candidate_count)) return null;
  return { target_formula: constraints.target_formula, max_candidates: constraints.requested_candidate_count };
}

function validCount(value) { return Number.isInteger(value) && value >= 1 && value <= 10; }

function describeChange(change) {
  if (!change || typeof change !== 'object' || Array.isArray(change) || Object.keys(change).some(k => !['from', 'to', 'count'].includes(k))) throw invalid('请填写元素替换或候选数。');
  if (change.from !== undefined || change.to !== undefined) {
    if (!elements.has(change.from) || !elements.has(change.to) || change.from === change.to) throw invalid('请填写两个不同的有效元素符号，例如 Zr 和 Hf。');
  } else if (change.count === undefined) throw invalid('请至少修改一种元素或填写候选数。');
  if (change.count !== undefined && !validCount(change.count)) throw invalid('候选数须为 1 到 10 的整数。');
  const formula = change.from ? `把上轮化学式中的 ${change.from} 全部替换为 ${change.to}，保持其余组成` : '沿用上轮化学式';
  return formula + (change.count ? `，生成 ${change.count} 个候选结构。` : '，沿用上轮候选数。');
}

// 只接受可完整转换的指令，遇到否定、备选方案或额外约束时保留原文供用户修改。
const atom = String.raw`([A-Z][a-z]?|\p{Script=Han})(?:元素)?`;
const replaceAtom = new RegExp(String.raw`^(?:把|将)?(?:上(?:一)?轮(?:化学式中)?的)?\s*${atom}\s*(?:全部)?(?:替换|更换|改|换)(?:成|为)\s*${atom}$`, 'u');
const replaceWith = new RegExp(String.raw`^用\s*${atom}\s*(?:替换|取代)\s*${atom}$`, 'u');
const quantity = String.raw`([0-9]+|[一二两三四五六七八九十])\s*(?:个|种)?`;
const changeCount = new RegExp(String.raw`^(?:只要|(?:只|仅)?(?:生成|保留|要)|改(?:成|为))\s*${quantity}(?:\s*(?:候选(?:结构)?|结构候选))?$`);
const namedCount = new RegExp(String.raw`^(?:只)?(?:把|将)?(?:候选(?:结构)?(?:数量|数|个数)|数量)\s*(?:改为|改成|改到|调整为|调到|设为|为)\s*${quantity}$`);
const numerals = '零一二三四五六七八九十';

function parseMaterialQuestion(question) {
  const change = {};
  const unsupported = () => invalid('请写明一种元素替换或 1–10 个候选，例如“把锆换成铪，只要两个候选”。');
  let keepFormula = false;
  const normalized = question.normalize('NFKC').trim().replace(/[。.!！]+$/, '');
  for (const part of normalized.split(/[,、;。]|并且?|同时|然后/u).map(text => text.trim()).filter(Boolean)) {
    const clause = part.replace(/^(?:这次|本轮|这轮)?\s*请?\s*/, '');
    const forward = clause.match(replaceAtom);
    const reverse = clause.match(replaceWith);
    if (forward || reverse) {
      if (keepFormula || change.from) throw unsupported();
      const [from, to] = forward ? [forward[1], forward[2]] : [reverse[2], reverse[1]];
      change.from = elementNames.get(from) || from;
      change.to = elementNames.get(to) || to;
      continue;
    }
    const count = clause.match(changeCount) || clause.match(namedCount);
    if (count) {
      if (change.count !== undefined) throw unsupported();
      const token = count[1].replace('两', '二');
      change.count = /^\d+$/.test(token) ? Number(token) : numerals.indexOf(token);
      continue;
    }
    if (/^(?:沿用(?:上轮|上一轮|原来)?的?(?:化学式|组成)|保持(?:化学式|元素|组成)不变|不改化学式)$/.test(clause) && !change.from) {
      keepFormula = true;
      continue;
    }
    throw unsupported();
  }
  describeChange(change);
  return change;
}

function applyChange(previous, change) {
  let formula = previous.target_formula;
  if (change.from) {
    const atoms = composition(formula);
    if (!atoms.has(change.from)) throw invalid(`上轮化学式 ${formula} 中没有 ${change.from}。`);
    if (atoms.has(change.to)) throw invalid(`上轮化学式已含 ${change.to}，当前仅支持换成新的元素。`);
    formula = formula.replace(/[A-Z][a-z]?/g, symbol => symbol === change.from ? change.to : symbol);
  }
  return { target_formula: formula, max_candidates: change.count ?? previous.max_candidates };
}

function verifyMaterial(details, taskId, expected) {
  const snapshot = details?.snapshot?.data;
  const applied = fixedMaterial(details);
  if (snapshot?.taskid !== taskId || !applied) throw Error('未取得本轮成功生成的结构快照，无法核实新条件。');
  const wanted = composition(expected.target_formula);
  const [reference, n] = wanted.entries().next().value;
  const matches = formula => {
    const actual = composition(formula);
    return actual?.size === wanted.size && [...wanted].every(([symbol, count]) => actual.get(symbol) * n === count * actual.get(reference));
  };
  const candidates = snapshot.generation.candidates;
  if (!matches(applied.target_formula) || applied.max_candidates !== expected.max_candidates ||
      !Array.isArray(candidates) || candidates.length !== expected.max_candidates || !candidates.every(c => matches(c?.formula_pretty))) {
    throw Error(`生成快照与本轮要求不符（要求 ${expected.target_formula}、${expected.max_candidates} 个；服务目标 ${applied.target_formula}、实际 ${Array.isArray(candidates) ? candidates.length : '未知'} 个）。`);
  }
}

module.exports = { fixedMaterial, describeChange, parseMaterialQuestion, applyChange, verifyMaterial };
