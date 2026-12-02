'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkDelimited } = require('../src/scoring/csv-checks');

const csv = [
  'row_0based,col_0based,x_um,y_um,force_mN,state',
  '0,0,-500,-500,1.5,有效接触',
  '0,0,-500,-500,1.5,有效接触',
  '0,1,-450,-500,0,未接触',
  '1,1,-450,-450,2.5,有效接触',
].join('\n');

test('CSV 核验统计行数、重复行、坐标唯一性、覆盖、分类和载荷', () => {
  const check = checkDelimited({ filename: 'points.csv', text: csv, id: 'CHECK:1' });
  assert.equal(check.id, 'CHECK:1');
  assert.match(check.summary, /数据行 4/);
  assert.match(check.summary, /重复行 1/);
  assert.match(check.summary, /坐标对 \(row_0based,col_0based\) 唯一 3\/4/);
  assert.match(check.summary, /网格覆盖 3\/4（75%）/);
  assert.match(check.summary, /state：有效接触 3、未接触 1/);
  assert.match(check.summary, /force_mN 合计 5\.5，最大 2\.5/);
});

test('CSV 引号字段和 TSV 分隔符', () => {
  const quoted = 'x,y,note\n0,1,"a,b"\n1,2,c';
  const check = checkDelimited({ filename: 'points.csv', text: quoted, id: 'CHECK:1' });
  assert.match(check.summary, /数据行 2/);
  assert.match(check.summary, /列 3/);
  const tsv = 'x\ty\tstate\n0\t0\tok\n1\t1\tbad';
  assert.match(checkDelimited({ filename: 'points.tsv', text: tsv, id: 'CHECK:1' }).summary, /state：ok 1、bad 1/);
});

test('非 CSV/TSV 附件不做程序核验', () => {
  assert.equal(checkDelimited({ filename: 'answer.md', text: 'a,b\n1,2', id: 'CHECK:1' }), null);
  assert.equal(checkDelimited({ filename: 'empty.csv', text: 'x,y', id: 'CHECK:1' }), null);
});
