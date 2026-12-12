const { randomUUID, createHash } = require('node:crypto');
const { TeamServiceError } = require('../errors');
const { fingerprintOf, fixedDatasetVersionOf, fixedQuestionId, randomQuestionId } = require('./identity');
const cases = require('./builtin-cases.json');
const { DOMAINS } = require('./domains');
const { MOE_TEST_SET, MOE_SERVICE } = require('../moe/policy');
const { questionMaxLength } = require('./limits');
const { validateScenarioPlan } = require('./scenario-plan');

const builtInServices = new Set(['mission-material', 'advanced_research', 'alpha-rsi', 'alpha-combined-rsi', 'alloy', 'literature', 'literature-aircraft', 'synthesis', 'new-material', 'new-material-rsi']);
function fail(status, code, message) { throw new TeamServiceError(status, code, message); }
function validateQuestion(value, serviceKey, moe = false) {
  const max = questionMaxLength(serviceKey, moe);
  if (typeof value !== 'string' || value.trim().length < 8 || value.trim().length > max) fail(400, 'FIXED_CASE_QUESTION_INVALID', `题面需为 8-${max} 字符`);
  return value.trim();
}
function version(input) {
  if (!input || typeof input.datasetVersion !== 'string' || !input.datasetVersion.trim() || input.datasetVersion.length > 100) fail(400, 'FIXED_CASE_DATASET_VERSION_REQUIRED', '缺少有效的数据集版本');
  return input.datasetVersion.trim();
}
function createQuestionBankService(repo, { listServices } = {}) {
  async function serviceKeys(needed) {
    if (!needed || !listServices) return builtInServices;
    const { items } = await listServices();
    return new Set(items.map(service => service.key));
  }

  return {
    async get(id, datasetVersion) {
      if (typeof id !== 'string' || !id || id.length > 200) fail(400, 'INVALID_QUESTION_ID', '题目 ID 无效');
      if (typeof datasetVersion !== 'string' || !datasetVersion || datasetVersion.length > 100) fail(400, 'INVALID_DATASET_VERSION', '数据集版本无效');
      const question = await repo.getQuestion(id, datasetVersion);
      if (!question) fail(404, 'QUESTION_NOT_FOUND', '题目不存在');
      return question;
    },
    async list(query) {
      const serviceKey = query.get('service') || null;
      const sourceType = query.get('source') || null;
      const domainKey = query.get('domain') || null;
      const testSet = (query.get('testSet') || '').trim() || null;
      const runnableFor = query.get('runnableFor') || null;
      const comparisonWith = query.get('comparisonWith') || null;
      const maxLengthRaw = query.get('maxLength');
      const maxLength = maxLengthRaw === null ? null : Number(maxLengthRaw);
      const status = query.get('status') || 'active';
      const search = (query.get('search') || '').trim();
      const limit = Number(query.get('limit') || 20); const offset = Number(query.get('offset') || 0);
      const services = await serviceKeys(serviceKey || runnableFor || comparisonWith);
      if ((runnableFor && !services.has(runnableFor)) || (comparisonWith && (!services.has(comparisonWith) || !runnableFor || comparisonWith === runnableFor)) || (maxLength !== null && (!Number.isInteger(maxLength) || maxLength < 8 || maxLength > 500)) || (domainKey && domainKey !== 'unclassified' && !Object.hasOwn(DOMAINS, domainKey)) || (testSet && testSet.length > 100) || (serviceKey && !services.has(serviceKey)) || (sourceType && !['fixed', 'random', 'scenario'].includes(sourceType)) || !['active', 'retired'].includes(status) || search.length > 500 || !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 1000000) fail(400, 'INVALID_QUERY', '题库查询参数无效');
      if (!sourceType || sourceType === 'fixed') {
        const relevant = cases.filter(c => !serviceKey || c.serviceKey === serviceKey);
        const baselines = relevant.map(c => ({ serviceKey: c.serviceKey, caseId: c.id, questionId: fixedQuestionId(c.serviceKey, c.id), datasetVersion: fixedDatasetVersionOf(c.serviceKey, cases.filter(x => x.serviceKey === c.serviceKey)) }));
        if ((await repo.findMissingFixedCaseBaselines(baselines)).length) fail(503, 'FIXED_CASE_BASELINE_MISSING', '内置固定案例基线尚未登记');
      }
      const category = query.get('category') || null;
      if (category && !/^[a-zA-Z0-9_-]{0,120}:[a-zA-Z0-9_-]{0,120}$/.test(category)) fail(400, 'INVALID_QUERY', '题库领域筛选无效');
      const includeCategories = query.get('categories') === '1' || Boolean(category);
      const includeOpenTests = query.get('catalog') === 'all' && !sourceType && !runnableFor && !comparisonWith && status === 'active';
      // 普通选题器沿用单题题库，只看 fixed/random；统一目录显式用 catalog=all，
      // 或调用方显式 source=scenario 时，才开放场景大题。
      const excludeScenario = !sourceType && !includeOpenTests;
      const result = await repo.listQuestionsPaged({ ...(includeOpenTests ? { includeOpenTests } : {}), ...(includeCategories ? { includeCategories, category } : {}), ...(excludeScenario ? { excludeScenario } : {}), serviceKey, domainKey, testSet, runnableFor, comparisonWith, maxLength, sourceType, status, search: search || null, limit, offset });
      return comparisonWith ? { ...result, comparisonFiltered: true } : result;
    },
    async testSets() {
      return { items: await repo.listTestSets() };
    },
    async testSetCatalog() {
      return repo.testSetCatalog();
    },
    async import(input, { moe = false } = {}) {
      if (!input || !Array.isArray(input.items) || input.items.length < 1 || input.items.length > 100) fail(400, 'FIXED_CASE_ITEMS_INVALID', 'items 需为 1-100 条');
      const seen = new Set();
      const services = await serviceKeys(!moe && input.items.some(item => item?.serviceKey || item?.applicableServices));
      const canImportFor = key => moe ? key === MOE_SERVICE : services.has(key);
      const metadata = (item, i) => {
        const testSet = moe ? MOE_TEST_SET : item?.testSet == null ? null : item.testSet;
        if (testSet !== null && (typeof testSet !== 'string' || !testSet.trim() || testSet.trim().length > 100)) fail(400, 'FIXED_CASE_TEST_SET_INVALID', `第 ${i + 1} 条测试集名称无效`);
        const applicable = item?.applicableServices;
        if (applicable !== undefined && (!Array.isArray(applicable) || applicable.length < 1 || applicable.length > services.size
          || applicable.some(key => typeof key !== 'string' || !canImportFor(key.trim())) || new Set(applicable.map(key => key.trim())).size !== applicable.length)) {
          fail(400, 'FIXED_CASE_SERVICES_INVALID', `第 ${i + 1} 条适用服务无效`);
        }
        return { testSet: testSet === null ? null : testSet.trim(), applicableServices: applicable === undefined ? null : applicable.map(key => key.trim()) };
      };
      const items = input.items.map((item, i) => {
        if (item && item.domainKey && (!Object.hasOwn(DOMAINS, item.domainKey) || item.serviceKey)) fail(400, 'QUESTION_DOMAIN_INVALID', `第 ${i + 1} 条领域无效或同时指定了服务`);
        if (item && Object.hasOwn(DOMAINS, item.domainKey)) {
          const question = validateQuestion(item.question, null, moe); const fingerprint = fingerprintOf(question); const key = `${item.domainKey}:${fingerprint}`;
          if (seen.has(key)) fail(409, 'FIXED_CASE_DUPLICATE', `第 ${i + 1} 条固定案例重复`);
          seen.add(key);
          return { id: `fixed-upload:domain:${randomUUID()}`, domainKey: item.domainKey, serviceKey: null, question, fingerprint, datasetVersion: 'fixed-upload-v1', ...metadata(item, i) };
        }
        if (!item || typeof item.serviceKey !== 'string' || !canImportFor(item.serviceKey.trim())) fail(400, 'FIXED_CASE_SERVICE_INVALID', `第 ${i + 1} 条领域或服务无效`);
        const serviceKey = item.serviceKey.trim(); const question = validateQuestion(item.question, serviceKey, moe); const fingerprint = fingerprintOf(question); const key = `${serviceKey}:${fingerprint}`;
        if (seen.has(key) || cases.some(c => c.serviceKey === serviceKey && fingerprintOf(c.question) === fingerprint)) fail(409, 'FIXED_CASE_DUPLICATE', `第 ${i + 1} 条固定案例重复`);
        seen.add(key);
        return { id: `fixed-upload:${serviceKey}:${fingerprint}`, layer: 'base', sourceType: 'fixed', serviceKey, question, fingerprint, datasetVersion: 'fixed-upload-v1', ...metadata(item, i) };
      });
      return { items: await repo.insertFixedQuestionsAtomic(items) };
    },
    async saveRandom(input) {
      if (!input || !Array.isArray(input.items) || input.items.length < 1 || input.items.length > 10) fail(400, 'RANDOM_QUESTION_ITEMS_INVALID', '一次可保存 1-10 道随机题');
      const services = await serviceKeys(input.items.some(item => item?.serviceKey));
      const seen = new Set();
      const items = input.items.map((item, i) => {
        if (item && item.domainKey && (!Object.hasOwn(DOMAINS, item.domainKey) || item.serviceKey)) fail(400, 'QUESTION_DOMAIN_INVALID', `第 ${i + 1} 条领域无效或同时指定了服务`);
        if (item && Object.hasOwn(DOMAINS, item.domainKey)) {
          const question = validateQuestion(item.question); const fingerprint = fingerprintOf(question); const key = `${item.domainKey}:${fingerprint}`;
          if (!fingerprint || seen.has(key)) fail(409, 'RANDOM_QUESTION_DUPLICATE', `第 ${i + 1} 条随机题与本批题目重复`);
          seen.add(key);
          return { id: `rnd:domain:${randomUUID()}`, domainKey: item.domainKey, serviceKey: null, question, fingerprint, datasetVersion: 'gen-v1' };
        }
        if (!item || typeof item.serviceKey !== 'string' || !services.has(item.serviceKey.trim())) fail(400, 'RANDOM_QUESTION_SERVICE_INVALID', `第 ${i + 1} 条领域或服务无效`);
        const serviceKey = item.serviceKey.trim(); const question = validateQuestion(item.question, serviceKey); const fingerprint = fingerprintOf(question); const key = `${serviceKey}:${fingerprint}`;
        if (!fingerprint || seen.has(key)) fail(409, 'RANDOM_QUESTION_DUPLICATE', `第 ${i + 1} 条随机题与本批题目重复`);
        seen.add(key);
        return { id: randomQuestionId(serviceKey, fingerprint), serviceKey, question, fingerprint, datasetVersion: 'gen-v1' };
      });
      return repo.insertRandomQuestionsAtomic(items);
    },
    async saveScenario(input) {
      if (!input || typeof input !== 'object') fail(400, 'SCENARIO_INPUT_INVALID', '缺少场景题内容');
      const serviceKey = typeof input.serviceKey === 'string' ? input.serviceKey.trim() : '';
      if (!serviceKey || serviceKey.length > 120) fail(400, 'SCENARIO_SERVICE_INVALID', '缺少有效的目标服务');
      const services = await serviceKeys(true);
      if (!services.has(serviceKey)) fail(400, 'SCENARIO_SERVICE_INVALID', '目标服务不存在或当前不可用');
      const scenarioPlan = validateScenarioPlan(input.scenarioPlan);
      // 场景题是内容寻址的。这里不能复用普通题目的“忽略大小写和空白”
      // 指纹，因为标题、附件和换行都可能是验收输入的一部分。
      const fingerprint = createHash('sha256')
        .update(JSON.stringify({ serviceKey, scenarioPlan }), 'utf8')
        .digest('hex');
      const id = `scenario:${serviceKey}:${fingerprint}`;
      return { question: await repo.insertScenarioQuestion({
        id, serviceKey, title: scenarioPlan.title, fingerprint, scenarioPlan,
      }) };
    },
    async setDomain(id, input) {
      const datasetVersion = version(input);
      if (!input || !Object.hasOwn(DOMAINS, input.domainKey)) fail(400, 'QUESTION_DOMAIN_INVALID', '请选择有效领域');
      return { question: await repo.setQuestionDomain(id, datasetVersion, input.domainKey) };
    },
    async update(id, input) {
      const datasetVersion = version(input); const current = await repo.getQuestion(id, datasetVersion);
      if (!current) fail(404, 'QUESTION_NOT_FOUND', '题目不存在');
      if (current.layer !== 'base' || !['fixed', 'random'].includes(current.sourceType)) fail(400, 'FIXED_CASE_NOT_EDITABLE', '只有固定题和随机题可以编辑');
      if (current.status !== 'active') fail(409, 'FIXED_CASE_VERSION_CONFLICT', '题目版本已停用，请刷新后重试');
      const question = validateQuestion(input.question, current.serviceKey, current.testSet === MOE_TEST_SET); const fingerprint = fingerprintOf(question);
      const builtin = cases.find(c => `${c.serviceKey}:${c.id}` === id);
      const questionRow = builtin ? await repo.updateBuiltinFixedQuestionVersion({ caseDef: { ...builtin, fingerprint: fingerprintOf(builtin.question) }, datasetVersion, question, fingerprint }) : await repo.updateFixedQuestionVersion({ id, datasetVersion, question, fingerprint, sourceType: current.sourceType });
      return { question: questionRow };
    },
    async retire(id, input) {
      const datasetVersion = version(input); const current = await repo.getQuestion(id, datasetVersion);
      if (!current) fail(404, 'QUESTION_NOT_FOUND', '题目不存在');
      const builtin = cases.find(c => `${c.serviceKey}:${c.id}` === id);
      const question = builtin ? await repo.retireBuiltinFixedQuestion({ caseDef: { ...builtin, fingerprint: fingerprintOf(builtin.question) }, datasetVersion, reason: 'manual delete' }) : await repo.retireFixedQuestion({ id, datasetVersion, sourceType: current.sourceType, reason: 'manual delete' });
      return { question };
    },
    async restore(id, input) {
      const datasetVersion = version(input); const current = await repo.getQuestion(id, datasetVersion);
      if (!current) fail(404, 'QUESTION_NOT_FOUND', '题目不存在');
      if (current.status === 'active') return { question: current };
      if (current.status !== 'retired') fail(409, 'QUESTION_NOT_RESTORABLE', '只有已停用的题目可以恢复');
      const builtin = cases.find(c => `${c.serviceKey}:${c.id}` === id);
      if (builtin) fail(400, 'FIXED_CASE_NOT_RESTORABLE', '内置固定案例请通过重新导入或编辑恢复');
      return { question: await repo.restoreFixedQuestion({ id, datasetVersion, sourceType: current.sourceType }) };
    },
  };
}
module.exports = { createQuestionBankService };
