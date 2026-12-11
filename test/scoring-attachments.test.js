const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScoringService, redact } = require('../src/scoring/service');
const { readScoringAttachments } = require('../src/scoring/attachments');
const { readRunArtifact } = require('../src/runs/artifacts');
const { CHECKS } = require('../src/scoring/delivery-review');
const { builtinRule } = require('../src/scoring/rules');
const { VERIFIED_SOURCE } = require('../src/runs/lean-proof-evaluator');
const { requestedAttachment } = require('../src/scoring/single-run-input');

test('固定审查读取题面未指定的附件，保留未知格式和读取失败，旧筛选逻辑不变', async () => {
  const value = job(['/files/calculation.json', '/files/mass.csv', '/files/solver.py', '/files/report.md', '/files/expired.txt', '/files/report.docx'].map(path => base + path));
  value.question = '做一份通勤头盔需求分析';
  const options = { redact, shouldRead: requestedAttachment(value, { requirements: [] }),
    readArtifact: async (run, index) => {
      if (index === 4) throw Error('读取失败');
      return { body: Buffer.from(index === 0 ? '{"mass":332,"password":"fixture-secret"}' : 'actual artifact content') };
    } };
  const prior = await readScoringAttachments(value, options);
  assert.deepEqual(prior.attachments, []);
  assert.equal(prior.attachmentCoverage, null);
  const next = await readScoringAttachments(value, { ...options, includeFixedReviewFiles: true });
  const states = Object.fromEntries(next.attachmentCoverage.files.map(file => [file.filename, file.state]));
  assert.deepEqual(states, { 'solver.py': 'included', 'calculation.json': 'included', 'mass.csv': 'included', 'report.md': 'included', 'expired.txt': 'unreadable', 'report.docx': 'unsupported' });
  assert.equal(next.attachments.length, 4);
  assert.doesNotMatch(JSON.stringify(next), /fixture-secret/);
});

test('单题完整读取超过六份、单份超过一万六千字及总计超过九万六千字的附件', async () => {
  const names = ['a.py', 'b.py', 'c.py', 'd.py', 'e.py', 'f.py', 'required.csv', 'report.md'];
  const value = job(names.map(name => base + '/files/' + name));
  value.question = '核对 required.csv';
  const requested = [];
  const result = await readScoringAttachments(value, { redact, includeFixedReviewFiles: true,
    shouldRead: requestedAttachment(value, { requirements: [] }),
    readArtifact: async (run, index) => { requested.push(names[index]); return { body: Buffer.from('a'.repeat(20000)) }; },
  });
  assert.equal(requested[0], 'required.csv');
  assert.equal(requested.length, 8);
  assert.equal(result.attachmentCoverage.files[0].filename, 'required.csv');
  assert.ok(result.attachmentCoverage.files.every(file => file.state === 'included'));
  assert.equal(result.attachments.reduce((sum, file) => sum + file.text.length, 0), 160000);
  assert.equal(result.attachments.length, 8);
  assert.equal(result.attachmentCoverage.files.length, names.length);
  await assert.rejects(readScoringAttachments(value, { redact, includeFixedReviewFiles: true, maxChars: 100,
    readArtifact: async () => ({ body: Buffer.from('a'.repeat(20000)) }),
  }), { code: 'ATTACHMENT_RESOURCE_LIMIT' });
});

test('单题下载保护不静默漏文件，超过单份或合计保护量均停止；旧流程保留 limited', async () => {
  const value = job(['a.txt', 'b.txt', 'c.txt'].map(name => base + '/files/' + name));
  const tooLarge = async () => { throw Object.assign(Error('large'), { code: 'ARTIFACT_TOO_LARGE' }); };
  await assert.rejects(readScoringAttachments(value, { redact, includeFixedReviewFiles: true, readArtifact: tooLarge }), { code: 'ATTACHMENT_RESOURCE_LIMIT' });
  const old = await readScoringAttachments(value, { redact, readArtifact: tooLarge });
  assert.ok(old.attachmentCoverage.files.every(file => file.state === 'limited'));
  let downloads = 0;
  await assert.rejects(readScoringAttachments(value, { redact, includeFixedReviewFiles: true,
    readArtifact: async (_, index, { maxBytes }) => {
      downloads++;
      assert.equal(maxBytes, 16 * 1024 * 1024);
      return { body: Buffer.alloc(maxBytes, 97) };
    },
  }), { code: 'ATTACHMENT_RESOURCE_LIMIT' });
  assert.equal(downloads, 2);
});

test('单题 PDF 保留第二十一页及超过旧字数限制的正文', async () => {
  const body = pdfWithText('page-evidence '.repeat(100), 21, 0.1);
  const value = job([base + '/files/full.pdf']);
  const result = await readScoringAttachments(value, { redact, includeFixedReviewFiles: true, readArtifact: async () => ({ body }) });
  assert.equal(result.attachmentCoverage.files[0].state, 'included');
  assert.equal(result.attachments[0].text.match(/page-evidence/g).length, 2100);
  assert.ok(result.attachments[0].text.length > 16000);
});

function pdfWithText(text, pages = 1, fontSize = 12) {
  const stream = `BT /F1 ${fontSize} Tf 20 90 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages} /Kids [${'3 0 R '.repeat(pages)}] >>`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 120] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  return Buffer.from(file + `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`);
}

const base = 'http://rsi.test';
const job = files => ({
  serviceKey: 'alpha-rsi', nativeRunId: 'task-1', question: '给出最多20组候选组成。',
  answer: '候选组成见已交付的数据表。',
  run: { status: 'done', serviceAddress: 'ws://rsi.test/alloy/start', ruleSnapshot: builtinRule(), details: { artifacts: files.map(url => ({ url })) } },
});

test('评分读取本任务经验证的 Lean 源码，不读取其他任务的内联内容', async () => {
  const taskId = 'evaluation-lean-proof-test';
  const content = 'theorem verified_demo : True := True.intro';
  const file = { source: VERIFIED_SOURCE, taskId, name: 'verified_demo_proof.lean', content };
  const result = { type: 'nexus_result', status: 'SOLVED', target: { name: 'verified_demo' },
    verification: { compilePassed: true, hasSorry: false, axiomsAllowed: true, safeVerifyPassed: true } };
  const snapshot = { serviceKey: 'lean-proof', nativeRunId: taskId, run: { details: { result, artifacts: [file, { ...file, taskId: 'other' }] } } };
  const value = await readScoringAttachments(snapshot, { redact });
  assert.deepEqual(value.attachments, [{ id: 'attachment:1', text: content }]);
  assert.deepEqual(value.attachmentCoverage.files.map(f => [f.filename, f.state]), [['verified_demo_proof.lean', 'included']]);
});

test('OpenFoam 评分优先读取求解证据，长日志保留最终步，ZIP 只核对主算例目录', async () => {
  const taskId = 'evaluation-openfoam-00000000-0000-4000-8000-000000000001';
  const root = `https://www.science42.tech/minio/jupyterfile-science-evaluation/agent_outputs/${taskId}/`;
  const file = name => ({ name, url: root + name, source: 'openfoam_result' });
  const artifacts = ['other.md', 'residuals.csv', 'summary.json', 'report.md', 'phase_inventory.json', 'delivery_manifest.json',
    'phase_flux_balance.json', 'openfoam-case.zip', 'run.log'].map(file);
  const snapshot = { serviceKey: 'openfoam', nativeRunId: taskId, run: { details: { result: { type: 'openfoam_result' }, artifacts } } };
  const members = ['system/controlDict', '0.2/alpha.water', '0.2/p_rgh', 'results/reference_inputs/9/U'];
  const directory = Buffer.concat(members.map(name => {
    const bytes = Buffer.from(name);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(bytes.length, 28);
    return Buffer.concat([header, bytes]);
  }));
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 10);
  const readArtifact = async (_value, index) => ({ body: artifacts[index].name === 'openfoam-case.zip' ? Buffer.concat([directory, end])
    : Buffer.from(artifacts[index].name === 'run.log' ? `Create mesh\n${'time step\n'.repeat(3000)}Time = 0.2s\nEnd` : '{}') });
  const { attachments, attachmentCoverage } = await readScoringAttachments(snapshot, { readArtifact, redact });
  const evidence = Object.fromEntries(attachmentCoverage.files.map(f => [f.filename, attachments.find(a => a.id === f.id)?.text]));
  assert.match(evidence['run.log'], /Create mesh[\s\S]*Time = 0\.2s/);
  assert.equal(evidence['phase_flux_balance.json'], '{}');
  assert.equal(evidence['summary.json'], '{}');
  assert.equal(evidence['other.md'], undefined);
  const archive = JSON.parse(evidence['openfoam-case.zip']);
  assert.equal(archive.controlDict, 'system/controlDict');
  assert.deepEqual(archive.finalTimeFields, ['0.2/alpha.water', '0.2/p_rgh']);
});

test('产物读取提取 PDF、CSV 和 JSON，保留覆盖差异及来源限制', async () => {
  const value = job([
    base + '/alloy/tasks/task-1/assets/candidates.csv', base + '/files/report.pdf', base + '/files/data.json',
    base + '/files/long.md', base + '/files/expired.txt', 'http://external.test/report.txt',
    base + '/alloy/tasks/other/assets/private.json', base + '/files/candidates.xlsx',
  ]);
  const requested = [];
  const readArtifact = (run, index, options) => readRunArtifact(run, index, { ...options, fetchImpl: async (url, config) => {
    assert.equal(config.redirect, 'error');
    requested.push(url.pathname);
    if (url.pathname.endsWith('candidates.csv')) return new Response('material,value\nC01,227.87');
    if (url.pathname.endsWith('report.pdf')) return new Response(pdfWithText('Measured yield 227.87 MPa'));
    if (url.pathname.endsWith('data.json')) return new Response(JSON.stringify({ value: 10, password: 'dummy-sensitive-value' }));
    if (url.pathname.endsWith('long.md')) return new Response('材料表格\n'.repeat(4000));
    return new Response('expired', { status: 404 });
  } });
  const { attachments, attachmentCoverage } = await readScoringAttachments(value, { readArtifact, redact });
  assert.deepEqual(attachmentCoverage.files.map(file => file.state), ['included', 'included', 'included', 'partial', 'unreadable', 'blocked', 'blocked', 'unsupported']);
  assert.deepEqual(requested, ['/alloy/tasks/task-1/assets/candidates.csv', '/files/report.pdf', '/files/data.json', '/files/long.md', '/files/expired.txt']);
  assert.match(attachments[0].text, /C01,227\.87/);
  assert.match(attachments[1].text, /Measured yield 227\.87 MPa/);
  assert.match(attachments[2].text, /已隐藏/);
  assert.doesNotMatch(JSON.stringify(attachments), /dummy-sensitive-value/);
  assert.equal(attachments[3].text.length, 16000);
});

test('评委可引用实际附件片段，可选图片被拒时保留正文和附件判定', async () => {
  const value = job([base + '/files/candidates.csv', 'http://external.test/chart.png']);
  const client = {
    model: 'mock', supportsImages: false, isConfigured: () => true,
    async callJson(prompt) {
      if (prompt.startsWith('仅根据题目')) {
        return { requirements: [{ requirement: '给出最多20组候选组成', critical: true }], visualAidsApplicable: false, visualAidsReason: '数据表足够', requiresImages: false };
      }
      assert.match(prompt, /最多N组.*上限/);
      assert.match(prompt, /"id":"attachment:1:0","source":"attachment:1","text":"material,Cr,Nb,Cu/);
      assert.match(prompt, /"blocked":1/);
      return {
        dimensions: { readability: { score: 80, note: '清楚' }, professionalism: { score: 80, note: '清楚' } },
        requirements: [{ id: 'R1', status: 'met', evidence: ['attachment:1:0'], note: '收到实际数据' }],
        comment: '检查了附件', suggestions: ['补充实验条件'],
        deliveryReview: { status: 'delivered', note: '已有数据', evidence: ['attachment:1:0'] },
        experienceChecks: Object.keys(CHECKS).map(id => ({ id, status: 'passed', note: '已核对' })),
      };
    },
  };
  const score = createScoringService({
    clients: { deepSeekScore: client },
    attachmentReader: (run, options) => readScoringAttachments(run, { ...options, readArtifact: async () => ({ body: Buffer.from('material,Cr,Nb,Cu\nC01,6.5,5.8,87.7') }) }),
  });
  const quality = (await score.score(value)).scores.deepSeekScore.quality;
  assert.equal(quality.source.truncated, false);
  assert.deepEqual(quality.source.imageCoverage, { found: 1, sent: 0, overflow: false, blocked: 1 });
  assert.equal(quality.source.attachmentCoverage.files[0].state, 'included');
  assert.equal(quality.taskCompletion.requirements[0].evidenceRefs[0].source, 'attachment:1');
  assert.match(quality.taskCompletion.requirements[0].evidenceRefs[0].quote, /C01,6\.5,5\.8,87\.7/);
  assert.equal(quality.qualification.status, 'qualified');
  value.answerTruncated = true;
  const incomplete = (await score.score(value)).scores.deepSeekScore.quality;
  assert.equal(incomplete.source.outputTruncated, true);
  assert.equal(incomplete.qualification.status, 'unclear');
});

test('评分读取正文链接源码，隐藏下载签名并保留无法核对的数据状态', async () => {
  const value = job([]);
  const root = base + '/alloy/tasks/task-1/assets/';
  value.question = '提交求解源码和数据表。';
  value.answer = '[源码](' + root + 'solver.py?X-Amz-Signature=fixture-sensitive-query) [数据](' + root + 'data.csv) [压缩包](' + root + 'sources.zip)';
  const requested = [];
  const client = {
    model: 'mock', isConfigured: () => true,
    async callJson(prompt) {
      if (prompt.startsWith('仅根据题目')) return { requirements: [
        { requirement: '提供求解源码', critical: true }, { requirement: '提供可核对的数据表', critical: true },
      ], visualAidsApplicable: false, visualAidsReason: '无需图片', requiresImages: false };
      assert.match(prompt, /attachment:1:0/);
      assert.match(prompt, /return max\(0, value\)/);
      assert.match(prompt, /"filename":"data.csv","type":"csv","state":"unreadable"/);
      assert.match(prompt, /"filename":"sources.zip","type":"zip","state":"unsupported"/);
      assert.doesNotMatch(prompt, /fixture-sensitive-query|fixture-secret-value/);
      return {
        dimensions: { readability: { score: 82, note: '清楚' }, professionalism: { score: 80, note: '源码足够' } },
        requirements: [
          { id: 'R1', status: 'met', evidence: ['attachment:1:0'], note: '核对了函数正文' },
          { id: 'R2', status: 'unclear', evidence: [], note: '数据链接已失效，本轮无法核对' },
        ],
        comment: '阅读了源码', suggestions: ['重新交付数据表'],
        deliveryReview: { status: 'partial', note: '读到源码，数据待核验', evidence: ['attachment:1:0'] },
        experienceChecks: Object.keys(CHECKS).map(id => ({ id, status: 'passed', note: '已核对' })),
      };
    },
  };
  const scoring = createScoringService({ clients: { qwenScore: client },
    attachmentReader: (scoringJob, options) => readScoringAttachments(scoringJob, { ...options,
      readArtifact: (target, index, limits) => readRunArtifact(target, index, { ...limits, fetchImpl: async url => {
        requested.push(url.pathname.split('/').pop());
        return url.pathname.endsWith('solver.py')
          ? new Response("API_KEY = 'fixture-secret-value'\ndef solve(value):\n    return max(0, value)\n")
          : new Response('', { status: 404 });
      } }),
    }),
  });
  const { quality } = (await scoring.score(value)).scores.qwenScore;
  assert.equal(quality.taskCompletion.requirements[0].evidenceRefs[0].source, 'attachment:1');
  assert.equal(quality.taskCompletion.requirements[1].status, 'unclear');
  assert.deepEqual(requested, ['solver.py', 'data.csv']);
});
