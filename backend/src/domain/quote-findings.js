// 报价参考用的本单检测发现：预检异常项 + 已授权拆检中确认异常的部位（纯本地事实读取，不调用大模型）。
const teardownDomain = require('./teardown');

function cleanText(value, maxLength) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function findingsOf(order) {
  const source = order || {};
  const precheck = (source.inspectionItems || [])
    .filter((item) => item && item.result === 'abnormal')
    .map((item) => ({
      id: item.id,
      source: 'precheck',
      name: cleanText(item.name, 120),
      bodyPart: cleanText(item.bodyPart, 120),
      note: cleanText(item.note, 300),
      photoId: item.photoId || ''
    }));
  const disassemblyAuthorizations = (source.diagnosticAuthorizations || [])
    .filter((item) => item && item.kind === 'disassembly');
  const authorized = teardownDomain.authorizedItems(source.teardownItems || [], disassemblyAuthorizations);
  const teardown = authorized
    .filter((item) => item && item.result === 'abnormal')
    .map((item) => ({
      id: item.id,
      source: 'teardown',
      name: cleanText(item.part, 120),
      bodyPart: '',
      note: cleanText(item.finding, 300),
      photoId: item.photoId || ''
    }));
  return precheck.concat(teardown);
}

module.exports = { findingsOf };
