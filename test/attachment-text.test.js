'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { deflateRawSync } = require('node:zlib');
const { extractAttachment } = require('../src/scoring/attachment-text');

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuffer = Buffer.from(name);
    const compressed = deflateRawSync(data);
    const local = Buffer.alloc(30 + nameBuffer.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    nameBuffer.copy(local, 30);
    locals.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuffer.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuffer.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

function pdf(text) {
  const stream = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const value of offsets) body += `${String(value).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

test('文本和代码文件按原编码读取，不再截断正文', async () => {
  const code = await extractAttachment({ filename: 'solver.py', body: Buffer.from('import numpy as np\nprint("你好")\n') });
  assert.equal(code.format, 'code');
  assert.match(code.text, /numpy/);
  assert.equal(code.truncated, false);

  const utf16 = await extractAttachment({ filename: 'answer.txt', body: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文回答', 'utf16le')]) });
  assert.equal(utf16.text, '中文回答');

  const long = await extractAttachment({ filename: 'long.md', body: Buffer.from('字'.repeat(60010)) });
  assert.equal(long.characters, 60010);
  assert.equal(long.truncated, false);
});

test('docx 解压 word/document.xml 并还原段落与实体', async () => {
  const xml = '<?xml version="1.0"?><w:document xmlns:w="x"><w:body>'
    + '<w:p><w:r><w:t>第一段</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t xml:space="preserve">MoE &amp; 附件</w:t></w:r></w:p>'
    + '</w:body></w:document>';
  const body = zip([{ name: 'word/document.xml', data: Buffer.from(xml) }, { name: '[Content_Types].xml', data: Buffer.from('<Types/>') }]);
  const result = await extractAttachment({ filename: 'answer.docx', body });
  assert.equal(result.format, 'docx');
  assert.match(result.text, /第一段/);
  assert.match(result.text, /MoE & 附件/);
});

test('Word 正文保留特殊字符、制表符和换行，并拒绝损坏的 XML', async () => {
  const extract = xml => extractAttachment({ filename: 'sample.docx',
    body: zip([{ name: 'word/document.xml', data: Buffer.from(xml) }]) });
  const result = await extract('<w:p><w:t>甲 &lt; 乙</w:t><w:tab/><w:t>丙</w:t><w:br/><w:t>丁</w:t></w:p>');
  assert.equal(result.text, '甲 < 乙\t丙\n丁');
  for (const xml of ['<w:p><w:t>未结束', '<w:p><w:t></w:p>', '<!DOCTYPE doc><doc/>']) {
    await assert.rejects(extract(xml), { code: 'ATTACHMENT_INVALID', status: 400 });
  }
});

test('旧版 doc、其他压缩包和二进制文件给出明确错误', async () => {
  await assert.rejects(extractAttachment({ filename: 'old.doc', body: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0]) }), error => error.code === 'ATTACHMENT_UNSUPPORTED');
  await assert.rejects(extractAttachment({ filename: 'sheet.xlsx', body: zip([{ name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') }]) }), error => error.code === 'ATTACHMENT_UNSUPPORTED');
  await assert.rejects(extractAttachment({ filename: 'image.png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]) }), error => error.code === 'ATTACHMENT_UNSUPPORTED');
  await assert.rejects(extractAttachment({ filename: 'big.txt', body: Buffer.alloc(4 * 1024 * 1024 + 1, 0x61) }), error => error.status === 413);
  await assert.rejects(extractAttachment({ filename: 'empty.txt', body: Buffer.alloc(0) }), error => error.code === 'ATTACHMENT_EMPTY');
});

test('PDF 提取文字', async () => {
  const result = await extractAttachment({ filename: 'answer.pdf', body: pdf('MoE attachment text') });
  assert.equal(result.format, 'pdf');
  assert.match(result.text, /MoE attachment text/);
});
