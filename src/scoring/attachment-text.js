'use strict';

const { inflateRawSync } = require('node:zlib');
const { pdfText } = require('./attachments');

const MAX_RAW_BYTES = 4 * 1024 * 1024;
const MAX_DOCX_XML_BYTES = 8 * 1024 * 1024;
const DOCX_ENTRY = 'word/document.xml';
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

const failure = (status, code, message) => Object.assign(new Error(message), { status, code });

function normalizeText(value) {
  return value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
}

function decodeText(body) {
  if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) return new TextDecoder('utf-16le').decode(body.subarray(2));
  if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) return new TextDecoder('utf-16be').decode(body.subarray(2));
  for (const encoding of ['utf-8', 'gb18030']) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(body);
      if (!text.includes('\u0000')) return text;
    } catch { /* 尝试下一种编码。 */ }
  }
  return null;
}

function zipEntries(buffer) {
  const min = Math.max(0, buffer.length - 65557);
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= min; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw failure(400, 'ATTACHMENT_INVALID', '无法读取 Word 文件结构');
  const count = buffer.readUInt16LE(eocd + 10);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || directoryOffset === 0xffffffff) throw failure(400, 'ATTACHMENT_INVALID', '不支持 ZIP64 格式的 Word 文件');
  const entries = new Map();
  let offset = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw failure(400, 'ATTACHMENT_INVALID', 'Word 文件目录损坏');
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    entries.set(name, { method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readZipEntry(buffer, entry) {
  const offset = entry.localOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== 0x04034b50) throw failure(400, 'ATTACHMENT_INVALID', 'Word 文件条目损坏');
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const start = offset + 30 + nameLength + extraLength;
  if (entry.compressedSize === 0xffffffff || entry.uncompressedSize > MAX_DOCX_XML_BYTES) throw failure(400, 'ATTACHMENT_INVALID', 'Word 正文过大，请缩短后重试');
  const compressed = buffer.subarray(start, start + entry.compressedSize);
  if (compressed.length !== entry.compressedSize) throw failure(400, 'ATTACHMENT_INVALID', 'Word 文件结构损坏');
  if (entry.method === 0) return compressed;
  if (entry.method !== 8) throw failure(400, 'ATTACHMENT_INVALID', '不支持该 Word 文件的压缩方式');
  try {
    return inflateRawSync(compressed, { maxOutputLength: MAX_DOCX_XML_BYTES });
  } catch {
    throw failure(400, 'ATTACHMENT_INVALID', 'Word 文件解压失败，请重新导出后上传');
  }
}

function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function docxText(buffer) {
  const entry = zipEntries(buffer).get(DOCX_ENTRY);
  if (!entry) {
    return null;
  }
  const xml = readZipEntry(buffer, entry).toString('utf8');
  const text = decodeEntities(xml
    .replace(/<w:tab\b[^>]*\/?>/g, '\t')
    .replace(/<w:br\b[^>]*\/?>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

async function extractAttachment({ filename, body, signal, maxBytes = MAX_RAW_BYTES } = {}) {
  const name = typeof filename === 'string' ? filename.trim().slice(0, 200) : '';
  if (!Buffer.isBuffer(body) || !body.length) throw failure(400, 'ATTACHMENT_EMPTY', '文件为空，请重新上传');
  if (body.length > maxBytes) {
    const limit = maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MB` : `${maxBytes} 字节`;
    throw failure(413, 'ATTACHMENT_TOO_LARGE', `文件不能超过 ${limit}，请压缩或拆分后上传`);
  }
  const lower = name.toLowerCase();

  if (body.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
    let result;
    try {
      result = await pdfText(body, signal, { maxPages: Number.MAX_SAFE_INTEGER, maxChars: Number.MAX_SAFE_INTEGER });
    } catch {
      throw failure(400, 'ATTACHMENT_INVALID', 'PDF 解析失败，请确认文件未加密后重试');
    }
    const text = normalizeText(result.text || '');
    if (!text.trim()) throw failure(400, 'ATTACHMENT_NO_TEXT', 'PDF 未提取到文字，可能是扫描件，请提供文字版');
    return { filename: name || '附件.pdf', format: 'pdf', characters: text.length, truncated: false, text };
  }

  if (body.length >= 4 && body.readUInt32LE(0) === 0x04034b50) {
    const extracted = docxText(body);
    if (extracted === null) throw failure(400, 'ATTACHMENT_UNSUPPORTED', '暂不支持该压缩文件，请上传 PDF、Word（.docx）或文本/代码文件');
    if (!extracted.trim()) throw failure(400, 'ATTACHMENT_NO_TEXT', 'Word 文档未提取到文字');
    const text = normalizeText(extracted);
    return { filename: name || '附件.docx', format: 'docx', characters: text.length, truncated: false, text };
  }

  if (body.length >= 8 && body.subarray(0, 8).equals(OLE_MAGIC)) throw failure(400, 'ATTACHMENT_UNSUPPORTED', '旧版 .doc 暂不支持，请另存为 .docx 后上传');

  const decoded = decodeText(body);
  if (decoded === null) throw failure(400, 'ATTACHMENT_UNSUPPORTED', '无法识别文件内容，请上传 PDF、Word（.docx）或文本/代码文件');
  const text = normalizeText(decoded);
  if (!text.trim()) throw failure(400, 'ATTACHMENT_EMPTY', '文件中没有可读取的文字');
  return {
    filename: name || '附件.txt',
    format: lower.endsWith('.py') ? 'code' : 'text',
    characters: text.length,
    truncated: false,
    text,
  };
}

module.exports = { extractAttachment, MAX_RAW_BYTES };
