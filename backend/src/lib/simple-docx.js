'use strict';

const zlib = require('zlib');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function xmlEscape(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function paragraph(text, options = {}) {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  if (!lines.length) return '';
  return lines.map((line) => {
    const props = [];
    if (options.bold) props.push('<w:b/>');
    if (options.size) props.push(`<w:sz w:val="${options.size}"/><w:szCs w:val="${options.size}"/>`);
    const runProps = props.length ? `<w:rPr>${props.join('')}</w:rPr>` : '';
    const pProps = options.spaceBefore || options.spaceAfter
      ? `<w:pPr><w:spacing${options.spaceBefore ? ` w:before="${options.spaceBefore}"` : ''}${options.spaceAfter ? ` w:after="${options.spaceAfter}"` : ''}/></w:pPr>`
      : '';
    const content = line
      ? `<w:r>${runProps}<w:t xml:space="preserve">${xmlEscape(line)}</w:t></w:r>`
      : '';
    return `<w:p>${pProps}${content}</w:p>`;
  }).join('');
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  files.forEach((file) => {
    const name = Buffer.from(file.name, 'utf8');
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data), 'utf8');
    const compressed = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + compressed.length;
  });
  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

function buildDocx(article) {
  const parts = [];
  parts.push(paragraph(article.title || '维修案例', { bold: true, size: 36, spaceAfter: 160 }));
  const meta = [article.vehicle, article.serviceName].filter(Boolean).join(' · ');
  if (meta) parts.push(paragraph(meta, { size: 22, spaceAfter: 120 }));
  if (article.summary) parts.push(paragraph(article.summary, { size: 24, spaceAfter: 180 }));
  const sections = [
    ['故障现象', article.symptom],
    ['检测过程', article.inspection],
    ['施工过程', article.repair],
    ['费用说明', article.costNote],
    ['交车结果', article.result],
    ['质保说明', article.warranty]
  ];
  sections.forEach(([heading, body]) => {
    if (!String(body || '').trim()) return;
    parts.push(paragraph(heading, { bold: true, size: 28, spaceBefore: 200, spaceAfter: 80 }));
    parts.push(paragraph(body, { size: 24, spaceAfter: 120 }));
  });
  if (Array.isArray(article.faq) && article.faq.length) {
    parts.push(paragraph('常见问题', { bold: true, size: 28, spaceBefore: 200, spaceAfter: 80 }));
    article.faq.forEach((entry) => {
      if (!entry || !entry.question) return;
      parts.push(paragraph(`问：${entry.question}`, { bold: true, size: 24 }));
      parts.push(paragraph(`答：${entry.answer || ''}`, { size: 24, spaceAfter: 120 }));
    });
  }
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>${parts.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body>
</w:document>`;
  return buildZip([
    { name: '[Content_Types].xml', data: CONTENT_TYPES },
    { name: '_rels/.rels', data: ROOT_RELS },
    { name: 'word/document.xml', data: documentXml }
  ]);
}

module.exports = {
  buildDocx,
  buildZip,
  crc32
};
