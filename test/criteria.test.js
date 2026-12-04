const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeCriteria } = require('../src/scoring/criteria');

test('题目准则分值支持满分和（N 分）写法，总和统一到 100', () => {
  const criteria = normalizeCriteria([
    { id: 'C1', name: '建模（满分 30）', howToJudge: '核对模型' },
    { id: 'C2', name: '计算（20 分）', howToJudge: '核对结果' },
    { id: 'C3', name: '交付（50 分）', howToJudge: '核对文件' },
  ]);
  assert.deepEqual(criteria.map(item => item.points), [30, 20, 50]);
  assert.equal(criteria.reduce((sum, item) => sum + item.points, 0), 100);
});

test('题目准则不设条数上限', () => {
  const criteria = normalizeCriteria(Array.from({ length: 25 }, (_, index) => ({ id: `C${index + 1}`, name: `准则 ${index + 1}`, howToJudge: '核对结果' })));
  assert.equal(criteria.length, 25);
  assert.equal(criteria.reduce((sum, item) => sum + item.points, 0), 100);
});
test('题目准则缺分值按剩余分数平均，无法解析时平均分配', () => {
  const partial = normalizeCriteria([
    { id: 'C1', name: '建模', description: '满分 60', howToJudge: '核对模型' },
    { id: 'C2', name: '计算', howToJudge: '核对结果' },
    { id: 'C3', name: '交付', howToJudge: '核对文件' },
  ]);
  assert.equal(partial[0].points, 60);
  assert.equal(partial[1].points, 20);
  assert.equal(partial[2].points, 20);
  const none = normalizeCriteria([
    { id: 'C1', name: '建模', howToJudge: '核对模型' },
    { id: 'C2', name: '计算', howToJudge: '核对结果' },
  ]);
  assert.deepEqual(none.map(item => item.points), [50, 50]);
});
