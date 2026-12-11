const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createScoringUsage } = require('./scoring/usage');
const { createScoringClients, createSingleRunDeepSeekClient } = require('./scoring/clients');
const { createDirectScoreService } = require('./scoring/direct-score');
const { createScoringService } = require('./scoring/service');
const { createRuleService } = require('./scoring/rules');
const { createRuleRepository } = require('./scoring/rule-repository');
const { createApp } = require('./app');
const { createInputFileStore } = require('./input-files/store');
const { Pool } = require('pg');
const { createAuthRepository } = require('./auth/repository');
const { createAuthService } = require('./auth/service');
const { createAccountService, createAccountRepository } = require('./auth/accounts');
const { createEvalQuestionBankRepository } = require('./question-bank/repository');
const { createUnifiedEvaluationService } = require('./runs/unified-evaluation.service');
const { createUnifiedEvaluationRepository } = require('./runs/unified-evaluation.repository');
const { createRunSharing } = require('./runs/sharing');
const { createBatchReadRepository } = require('./runs/batch-read.repository');
const { createBatchReadService } = require('./runs/batch-read.service');
const { createRunQuestionResolver } = require('./runs/question-resolver');
const { createLiteratureEvaluator } = require('./runs/literature-evaluator');
const { createAnswerComparison } = require('./runs/answer-comparison');
const { createProductAccounts } = require('./runs/product-accounts');
const { createProductEvaluators } = require('./runs/alpha-product-chat');
const { createMissionEvaluator } = require('./runs/mission-evaluator');
const { createAlphaRsiEvaluator } = require('./runs/alpha-rsi-evaluator');
const { createMaterialEvaluator } = require('./runs/material-evaluator');
const { createServiceSettings, validateAddress } = require('./runs/service-settings');
const { OPENFOAM_KEY, createOpenFoamEvaluator } = require('./runs/openfoam-evaluator');
const { LEAN_PROOF_KEY, createLeanProofEvaluator } = require('./runs/lean-proof-evaluator');
const { SELF_ITERATION_KEY, createSelfIterationEvaluator } = require('./runs/self-iteration-evaluator');
const { createLocalEvaluation } = require('./runs/local-evaluation');
const { createArtifactSigner } = require('./runs/artifact-signer');
const { readRunArtifact, getRunArtifactUrl } = require('./runs/artifacts');
const { createMissionDailyRepository } = require('./runs/mission-daily.repository');
const { createMissionDailyService } = require('./runs/mission-daily.service');
const { createFeishuTestNotifier } = require('./notifications/feishu-test');
const { createFeishuDailyNotifier } = require('./notifications/feishu-daily');
const { createEmailSettings } = require('./notifications/email-settings');
const { createMissionDailyReportRepository } = require('./notifications/mission-daily-report.repository');
const { createMissionDailyReportService } = require('./notifications/mission-daily-report.service');
const { createQuestionBankService } = require('./question-bank/service');
const { createDailyReportRepository } = require('./daily-reports/repository');
const { createDailyReportService } = require('./daily-reports/service');
const { createDailyReportSharing } = require('./daily-reports/sharing');
const { validDate } = require('./daily-reports/summary');
const { createQuestionBankGenerationService } = require('./question-bank/generation');
const { createTrialBatchRepository } = require('./runs/trial-batch.repository');
const { createTrialBatchService } = require('./runs/trial-batch.service');
const { createBatchSchemeRepository } = require('./runs/batch-scheme.repository');
const { createManualBatchRepository } = require('./runs/manual-batch.repository');
const { createManualBatchService } = require('./runs/manual-batch.service');
const { createTrialBatchScheduler } = require('./runs/trial-batch.scheduler');
const { createOpenTestRepository } = require('./open-tests/repository');
const { createOpenTestService } = require('./open-tests/service');
const { createOpenTestNightlyScheduler } = require('./open-tests/scheduler');
const { createServiceProfileService } = require('./runs/service-profile');
const { createStandardsRepository } = require('./standards/repository');
const { createStandardsService } = require('./standards/service');
const { automationEnabled, timeoutRecoveryEnabled, httpSettings, missionTimeoutMs } = require('./runtime-config');
const PHYSICS_MOE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const host = process.env.EVALUATION_HOST || '127.0.0.1';
const localMode = process.env.NODE_ENV !== 'production' && host === '127.0.0.1';
const unifiedSpecialties = process.env.EVALUATION_SPECIALTY_SERVICES_ENABLED === 'true';
const signArtifact = createArtifactSigner();
let productEvaluators = {};
let productAccounts;
const artifactAccess = (run, options) => ({ ...options, signArtifact,
  refreshProductArtifact: async (...args) => {
    if (!productEvaluators[run.serviceKey]) return;
    const session = run.run?.details?.productSession;
    const clients = await productAccounts.resolve(session?.credentialOwner, session);
    return clients[run.serviceKey].refreshArtifact(...args);
  } });
const readArtifact = (run, index, options) => readRunArtifact(run, index, artifactAccess(run, options));
const resolveArtifactUrl = (run, index, options) => getRunArtifactUrl(run, index, artifactAccess(run, options));
const port = Number(process.env.PORT || 7714);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
const databaseUrl = process.env.EVALUATION_DATABASE_URL;
let publicOrigin = process.env.EVALUATION_PUBLIC_ORIGIN;
let secureCookies = true;
let authService;
let accounts;
let questionBank;
let generator;
let evaluations;
let localEvaluation;
let runSharing;
let serviceSettings;
let batches;
let missionDaily;
let missionDailyReport;
let dailyReports;
let emailSettings;
let reportSharing;
let rules;
let trialScheduler;
let batchSchemes;
let nightlyEnabled = null;
let manualBatches;
let openTests;
let openTestScheduler;
let serviceProfile;
let standardsRepository;
let standardsService;
let scoringUsage;
let directScore;
let answerComparison;
let researchTurns;
let inputFiles;
const { MOE_MODEL, MOE_SERVICE } = require('./moe/policy');
const { createMoeRepository } = require('./moe/repository');
const { createMoeService } = require('./moe/service');
let moe;
if (databaseUrl) {
  ({ publicOrigin, secureCookies } = httpSettings());
  const pool = new Pool({ connectionString: databaseUrl });
  pool.on('error', () => console.error('数据库空闲连接断开，后续请求将重新连接'));
  rules = createRuleService(createRuleRepository(pool));
  authService = createAuthService(createAuthRepository(pool));
  accounts = createAccountService(createAccountRepository(pool));
  runSharing = createRunSharing(pool);
  const questionRepository = createEvalQuestionBankRepository({ pool });
  standardsRepository = createStandardsRepository({ pool, questions: questionRepository });
  standardsService = createStandardsService();
  // 配置读取延迟到请求时执行，让题库与测评服务页面始终看到同一份服务配置。
  productEvaluators = createProductEvaluators(process.env);
  if (Object.keys(productEvaluators).length) productAccounts = createProductAccounts(process.env, productEvaluators);
  questionBank = createQuestionBankService(questionRepository, { listServices: async () => ({
    items: [...(await serviceSettings.list()).items, ...Object.keys(productEvaluators).map(key => ({ key }))],
  }) });
  const factories = {
    advanced_research: url => createMissionEvaluator({ url, serviceKey: 'advanced_research' }),
    'mission-material': url => createMissionEvaluator({ url, timeoutMs: missionTimeoutMs() }),
    'alpha-rsi': url => createAlphaRsiEvaluator({ url }),
    'alpha-combined-rsi': url => createAlphaRsiEvaluator({ url, label: '配比+制备 RSI', taskPrefix: 'evaluation-alpha-combined-rsi' }),
    literature: url => createLiteratureEvaluator({ url }),
    'literature-aircraft': url => createLiteratureEvaluator({ serviceKey: 'literature-aircraft', url }),
    'new-material': url => createMaterialEvaluator({ serviceKey: 'new-material', url }),
    'new-material-rsi': url => createMaterialEvaluator({ serviceKey: 'new-material-rsi', url }),
  };
  const specialtyFactories = {
    [OPENFOAM_KEY]: createOpenFoamEvaluator,
    [LEAN_PROOF_KEY]: createLeanProofEvaluator,
    [SELF_ITERATION_KEY]: createSelfIterationEvaluator,
  };
  const specialtyUrls = {
    [OPENFOAM_KEY]: process.env.EVALUATION_OPENFOAM_WS_URL,
    [LEAN_PROOF_KEY]: process.env.EVALUATION_LEAN_PROOF_WS_URL,
    [SELF_ITERATION_KEY]: process.env.EVALUATION_SELF_ITERATION_WS_URL,
  };
  const specialtyEvaluators = localMode || unifiedSpecialties
    ? Object.fromEntries(Object.entries(specialtyUrls).filter(([, url]) => url).map(([key, url]) =>
      [key, specialtyFactories[key](validateAddress(url, key))]))
    : {};
  if (unifiedSpecialties) Object.assign(factories, specialtyFactories);
  const defaultUrls = {
    advanced_research: process.env.EVALUATION_ADVANCED_RESEARCH_WS_URL,
    'mission-material': process.env.EVALUATION_MISSION_MATERIAL_WS_URL,
    'alpha-rsi': process.env.EVALUATION_ALPHA_RSI_WS_URL,
    'alpha-combined-rsi': process.env.EVALUATION_ALPHA_COMBINED_RSI_WS_URL,
    literature: process.env.EVALUATION_LITERATURE_WS_URL,
    'literature-aircraft': process.env.EVALUATION_AIRCRAFT_LITERATURE_WS_URL,
  };
  const evaluators = Object.fromEntries(Object.entries(defaultUrls).filter(([, url]) => url).map(([key, url]) => [key, factories[key](url)]));
  if (unifiedSpecialties) Object.assign(evaluators, specialtyEvaluators);
  const localGenerationPath = join(__dirname, '../.local/service-generation.json');
  const localGeneration = localMode && !unifiedSpecialties && existsSync(localGenerationPath)
    ? JSON.parse(readFileSync(localGenerationPath, 'utf8')) : undefined;
  serviceSettings = createServiceSettings({ pool, defaults: evaluators, factories, localGeneration, productServiceKeys: Object.keys(productEvaluators) });
  const moeUrl = process.env.EVALUATION_PHYSICS_MOE_WS_URL;
  const physicsMoe = moeUrl ? createMissionEvaluator({ url: moeUrl, serviceKey: MOE_SERVICE, timeoutMs: PHYSICS_MOE_TIMEOUT_MS }) : null;
  const getRuntimeServices = async () => {
    const state = await serviceSettings.runtime();
    if (physicsMoe) state.evaluators[MOE_SERVICE] = physicsMoe;
    return state;
  };
  const getEvaluators = async (owner, serviceKey, session) => {
    const product = Object.hasOwn(productEvaluators, serviceKey) ? await productAccounts.resolve(owner, session) : productEvaluators;
    return { ...(await getRuntimeServices()).evaluators, ...product };
  };
  const inputFilesDir = process.env.EVALUATION_INPUT_FILES_DIR || (process.env.NODE_ENV !== 'production' ? '.local/input-files' : null);
  if (inputFilesDir) {
    const deliveryOrigin = process.env.EVALUATION_INPUT_FILES_ORIGIN || (publicOrigin.startsWith('https:') ? publicOrigin : null);
    inputFiles = createInputFileStore({ directory: inputFilesDir, deliveryOrigin, secret: process.env.EVALUATION_SERVICE_TOKEN });
  }
  const { createResearchTurns } = require('./runs/research-turns');
  const { createResearchTurnRepository } = require('./runs/research-turns.repository');
  researchTurns = createResearchTurns({ repository: createResearchTurnRepository(pool), inputFiles,
    getEvaluator: async (serviceKey, owner, session) => (await getEvaluators(owner, serviceKey, session))[serviceKey] });
  const getServiceState = async () => {
    const { evaluators: current, paused, version, labels } = await getRuntimeServices();
    return { addresses: Object.fromEntries(Object.entries(current).map(([key, evaluator]) => [key, evaluator.serviceAddress])), paused, version, labels };
  };
  const automation = automationEnabled();
  const trialDate = automation ? process.env.EVALUATION_TRIAL_DATE || '' : '';
  const dailyMultiService = automation && process.env.EVALUATION_DAILY_MULTI_SERVICE_ENABLED === 'true';
  nightlyEnabled = dailyMultiService;
  if (trialDate && !validDate(trialDate)) throw new Error('试运行日期无效');
  if ((trialDate || dailyMultiService) && process.env.EVALUATION_RUN_WRITE_ENABLED !== 'true') throw new Error('自动测评需要启用运行写入');
  scoringUsage = createScoringUsage(pool);
  const scoringClients = createScoringClients(process.env, scoringUsage);
  const moeClient = createScoringClients({ ...process.env, EVALUATION_QWEN_MODEL: MOE_MODEL }, scoringUsage).qwenScore;
  if (process.env.EVALUATION_ANSWER_COMPARISON_DIR) {
    answerComparison = createAnswerComparison({ directory: process.env.EVALUATION_ANSWER_COMPARISON_DIR });
  }
  directScore = createDirectScoreService({ clients: scoringClients });
  const scoring = createScoringService({ rules, clients: scoringClients, singleDeepSeekClient: createSingleRunDeepSeekClient(process.env, scoringUsage), moeClient, readArtifact, resolveArtifactUrl });
  evaluations = createUnifiedEvaluationService({ evaluators, getEvaluators, getServiceKeys: async () => [...await serviceSettings.keys(), ...Object.keys(productEvaluators)], scoring, reviewClient: scoringClients.deepSeekScore, inputFiles, repository: createUnifiedEvaluationRepository({ pgPool: pool }), resolveQuestion: createRunQuestionResolver(questionRepository), maxActive: trialDate || dailyMultiService ? 26 : 25, maxQueued: 350, serviceLimits: { 'literature-aircraft': 1 }, executionTimeoutMs: { 'mission-material': missionTimeoutMs(), 'physics-moe': PHYSICS_MOE_TIMEOUT_MS, default: 60 * 60 * 1000 } });
  if (localMode && Object.keys(specialtyEvaluators).length) {
    // 开启统一入口后，开发环境仍可查看以前隔离库中的运行。
    const localScoring = createScoringService({ clients: createScoringClients(process.env), singleDeepSeekClient: createSingleRunDeepSeekClient(), readArtifact, resolveArtifactUrl });
    localEvaluation = createLocalEvaluation({
      evaluators: specialtyEvaluators, resolveQuestion: createRunQuestionResolver(questionRepository),
      scoring: localScoring, legacyOnly: unifiedSpecialties,
    });
  }
  const allowRunWrites = process.env.EVALUATION_RUN_WRITE_ENABLED === 'true';
  moe = createMoeService({
    repository: createMoeRepository(pool), questionBank, evaluations, standards: standardsRepository, standardsService,
    getServiceState: async () => ({ addresses: { [MOE_SERVICE]: physicsMoe?.serviceAddress || null } }),
    scoringAvailable: moeClient.isConfigured,
    evolution: { url: process.env.EVALUATION_PHYSICS_MOE_EVOLUTION_URL, key: process.env.EVALUATION_MOE_EVOLVE_SIGNAL_KEY,
      adminKey: process.env.EVALUATION_MOE_EVOLUTION_ADMIN_KEY },
    automatic: automation && allowRunWrites, recover: allowRunWrites && process.env.EVALUATION_QUEUE_RECOVERY_ENABLED !== 'false',
    onError: () => console.error('MOE 专项调度暂不可用，将按原计划重试'),
  });
  batches = createBatchReadService({ scoringUsage, repository: createBatchReadRepository({ pgPool: pool }) });
  const plans = createMissionDailyRepository({ pgPool: pool });
  batchSchemes = createBatchSchemeRepository({ pgPool: pool });
  const trialRepository = createTrialBatchRepository({ pgPool: pool });
  generator = createQuestionBankGenerationService({
    getGenerationService: key => key === MOE_SERVICE && physicsMoe ? { key } : serviceSettings.getGenerationService(key),
    caseExamples: serviceKeys => questionRepository.listTestSetExamples({ testSet: '材料研发测试案例集', serviceKeys, limit: 3 }),
  });
  const trialService = createTrialBatchService({ repository: trialRepository, evaluations, scoring, getServiceState, generator, schemes: batchSchemes });
  manualBatches = createManualBatchService({ repository: createManualBatchRepository({ pgPool: pool, schemes: batchSchemes }), evaluations, scoring, getServiceState, generator, trialService, schemes: batchSchemes, onError: () => console.error('手动组合测评暂不可用，请检查批次状态') });
  openTests = createOpenTestService({ repository: createOpenTestRepository({ pgPool: pool }), evaluations, onError: () => console.error('开放式测试调度暂不可用，将自动重试') });
  if (dailyMultiService && process.env.EVALUATION_OPEN_TESTS_DAILY_ENABLED !== 'false') {
    openTestScheduler = createOpenTestNightlyScheduler({
      service: openTests,
      setId: process.env.EVALUATION_OPEN_TESTS_SET_ID || '',
      concurrency: Number(process.env.EVALUATION_OPEN_TESTS_DAILY_CONCURRENCY || 2),
      time: process.env.EVALUATION_OPEN_TESTS_DAILY_TIME || '04:00',
      onError: error => console.error('开放式测试夜间自动化尚未提交，将自动重试', error?.message || ''),
    });
  }
  serviceProfile = createServiceProfileService({ pgPool: pool, serviceSettings });
  missionDaily = createMissionDailyService({ repository: plans, evaluations, scoring,
    getServiceState: async () => { const { addresses, version } = await getServiceState(); return { address: addresses['mission-material'], version }; },
    enabled: automation && process.env.EVALUATION_MISSION_DAILY_ENABLED === 'true', ready: process.env.EVALUATION_RUN_WRITE_ENABLED === 'true', skipDate: day => dailyMultiService || day === trialDate,
    onError: () => console.error('Mission 每日测评调度暂不可用，将自动重试') });
  if (trialDate || dailyMultiService) {
    trialScheduler = createTrialBatchScheduler({ date: trialDate, daily: dailyMultiService, service: trialService, repository: trialRepository, missionRepository: plans,
      onError: () => console.error('自动测评尚未准备或派发完成，请检查服务地址、对比存储及未完成任务') });
  }
  const notifier = createFeishuTestNotifier();
  const dailyReportEnabled = automation && process.env.EVALUATION_DAILY_REPORT_ENABLED === 'true';
  reportSharing = createDailyReportSharing({ publicOrigin });
  emailSettings = createEmailSettings({ pool });
  dailyReports = createDailyReportService({ repository:createDailyReportRepository(pool, { trialEnabled: 'auto' }), preferred:process.env.EVALUATION_DAILY_REPORT_MODEL || 'deepseek',
    enabled:dailyReportEnabled && process.env.EVALUATION_RUN_WRITE_ENABLED === 'true',
    notifyEnabled:process.env.EVALUATION_DAILY_REPORT_NOTIFY_ENABLED === 'true',notifier:createFeishuDailyNotifier(),emailNotifier:emailSettings,sharing:reportSharing,publicOrigin,
    onError:result=>console.error('每日测评报告暂不可用，请查看报告状态', result?.deliveries || '') });
  const reportRepository = createMissionDailyReportRepository({ pgPool: pool });
  missionDailyReport = createMissionDailyReportService({ repository: reportRepository, notifier,
    enabled: automation && !dailyReportEnabled && process.env.EVALUATION_MISSION_DAILY_NOTIFY_ENABLED === 'true' && process.env.EVALUATION_MISSION_DAILY_ENABLED === 'true',
    ready: process.env.EVALUATION_RUN_WRITE_ENABLED === 'true' && !!evaluators['mission-material'],
    onError: () => console.error('Mission 每日测试通知暂不可用') });
  evaluations.missionDailyStatus = async () => {
    const info = await missionDaily.status();
    const notification = { enabled: missionDailyReport.enabled, configured: notifier.configured, last: null };
    if (notification.enabled && info.last?.id) {
      try { notification.last = await reportRepository.status(info.last.id); }
      catch { notification.last = { state: 'unavailable', reason: '通知存储暂不可用' }; }
    }
    return { ...info, notification };
  };
}
createApp({ token: process.env.EVALUATION_SERVICE_TOKEN, authService, accounts, productAccounts, scoringUsage, directScore, questionBank, generator, evaluations, localEvaluation, runSharing, answerComparison, researchTurns, inputFiles, serviceSettings, batches, batchSchemes, manualBatches, openTests, serviceProfile, moe, rules, dailyReports, emailSettings, reportSharing, standardsRepository, standards: standardsService, reportWriteEnabled:process.env.EVALUATION_DAILY_REPORT_WRITE_ENABLED === 'true', rulesWriteEnabled: process.env.EVALUATION_RULES_WRITE_ENABLED === 'true', runWriteEnabled: process.env.EVALUATION_RUN_WRITE_ENABLED === 'true', nightlyEnabled, readArtifact, questionBankWriteEnabled: process.env.EVALUATION_QUESTION_BANK_WRITE_ENABLED === 'true', publicOrigin, secureCookies }).listen(port, host, () => {
  console.log(`Evaluation backend listening on ${host}:${port}`);
  if (process.env.EVALUATION_RUN_WRITE_ENABLED === 'true' && process.env.EVALUATION_QUEUE_RECOVERY_ENABLED !== 'false') evaluations?.startQueueRecovery({ onError: () => console.error('测评队列恢复暂不可用，将自动重试') });
  if (timeoutRecoveryEnabled()) evaluations?.startTimeoutRecovery({ onError: () => console.error('超时运行检查暂不可用，将自动重试') });
  if (process.env.EVALUATION_RUN_WRITE_ENABLED === 'true' && process.env.EVALUATION_QUEUE_RECOVERY_ENABLED !== 'false') manualBatches?.start();
  if (process.env.EVALUATION_RUN_WRITE_ENABLED === 'true' && process.env.EVALUATION_QUEUE_RECOVERY_ENABLED !== 'false') openTests?.start();
  openTestScheduler?.start();
  if (process.env.EVALUATION_RUN_WRITE_ENABLED === 'true') moe?.start();
  missionDaily?.start();
  trialScheduler?.start();
  missionDailyReport?.start();
  dailyReports?.start();
});
