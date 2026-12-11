const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const fs = require('node:fs');
const path = require('node:path');
const { createQuestionBankService } = require('../src/question-bank/service');
const { createEvalQuestionBankRepository } = require('../src/question-bank/repository');
const { validateScenarioPlan } = require('../src/question-bank/scenario-plan');

const socket = process.env.EVALUATION_TEST_PG_SOCKET || '';

test('场景题保存为独立题型并可从题库详情与列表读回', { skip: !socket }, async () => {
  if (!/^\/tmp\/evaluation-auth-pg\.[A-Za-z0-9]+$/.test(socket)) throw new Error('测试只允许专用临时数据库 socket');
  const pool = new Pool({ host: socket, port: 55481, database: 'science_admin' });
  try {
    await pool.query(`CREATE TABLE eval_questions (
      id text NOT NULL, layer text NOT NULL, service_key text, source_type text NOT NULL,
      question text NOT NULL, fingerprint text, criteria jsonb, criteria_version text,
      dataset_version text NOT NULL, status text NOT NULL DEFAULT 'active', retired_reason text,
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id,dataset_version)
    )`);
    await pool.query(fs.readFileSync(path.join(__dirname, '../migrations/035_scenario_questions.sql'), 'utf8'));
    const repo = createEvalQuestionBankRepository({ pool });
    const service = createQuestionBankService(repo, {
      listServices: async () => ({ items: [{ key: 'mission-material' }] }),
    });
    const plan = {
      version: 1,
      title: '电子盒散热方案综合评测',
      goal: '从规格约束出发，完成散热方案选择并交付可验收的设计结果。',
      teamKeys: ['file-analysis', 'optimization'],
      rounds: [
        {
          question: '请整理附件中的发热功率和空间约束，并指出缺失的安装参数。',
          teamKeys: ['file-analysis'],
          inputs: [{ kind: 'attachment', description: '两页模拟规格书', filename: 'spec.txt', content: '发热功率：18 W\n空间：80 x 60 x 20 mm' }],
          deliverable: '约束清单和缺失参数列表',
          acceptance: ['数值和单位可从附件逐项核对', '明确指出安装孔距未提供'],
        },
        {
          question: '使用上一轮约束，比较两种方案并选择总质量较小的可行方案。',
          teamKeys: ['optimization'],
          inputs: [{ kind: 'previous', description: '上一轮的约束清单', fromRound: 1 }],
          deliverable: '方案比较和选择理由',
          acceptance: ['不得遗漏上一轮的硬约束'],
        },
      ],
    };
    const saved = await service.saveScenario({ serviceKey: 'mission-material', scenarioPlan: plan });
    assert.equal(saved.question.sourceType, 'scenario');
    assert.equal(saved.question.serviceKey, 'mission-material');
    assert.equal(saved.question.question, plan.title);
    assert.deepEqual(saved.question.scenarioPlan, validateScenarioPlan(plan));
    assert.equal((await service.get(saved.question.id, saved.question.datasetVersion)).scenarioPlan.rounds.length, 2);
    const listed = await service.list(new URLSearchParams({ source: 'scenario', search: '散热方案' }));
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].id, saved.question.id);
    const duplicates = await Promise.all([
      service.saveScenario({ serviceKey: 'mission-material', scenarioPlan: plan }),
      service.saveScenario({ serviceKey: 'mission-material', scenarioPlan: plan }),
    ]);
    assert.equal(duplicates[0].question.id, saved.question.id);
    assert.equal(duplicates[1].question.id, saved.question.id);
    const changedWhitespace = await service.saveScenario({
      serviceKey: 'mission-material',
      scenarioPlan: { ...plan, title: `${plan.title} ` },
    });
    assert.notEqual(changedWhitespace.question.id, saved.question.id);
    assert.equal(changedWhitespace.question.question, `${plan.title} `);
    const direct = await repo.listQuestionsPaged({ excludeScenario: true });
    assert.equal(direct.total, 0, '普通单题选题器不能看到场景题');
    const scenarios = await service.list(new URLSearchParams({ source: 'scenario', service: 'mission-material' }));
    assert.equal(scenarios.total, 2);
    await assert.rejects(() => service.saveScenario({ serviceKey: 'unknown', scenarioPlan: plan }), error => error.code === 'SCENARIO_SERVICE_INVALID');
  } finally { await pool.end(); }
});
