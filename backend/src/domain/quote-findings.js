// 报价参考用的本单检测发现：预检异常项 + 已授权拆检中确认异常的部位（纯本地事实读取，不调用大模型）。
const teardownDomain = require('./teardown');
const { isSymptomOnlyItem } = require('./precheck');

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
      photoId: item.photoId || '',
      // 路试等症状型项只是复现车主症状，不是需要单独报价的维修项目。
      symptomOnly: isSymptomOnlyItem(item),
      basisOnly: false
    }));
  const disassemblyAuthorizations = (source.diagnosticAuthorizations || [])
    .filter((item) => item && item.kind === 'disassembly');
  const authorized = teardownDomain.authorizedItems(source.teardownItems || [], disassemblyAuthorizations);
  const teardown = authorized
    .filter((item) => item && (
      item.result === 'abnormal'
      // 未明确标异常但留下了现场记录（如未拆检原因写了实际发现）的条目只作报价依据参考，不当作已确认异常催漏项。
      || (item.result === 'unchecked' && cleanText(item.finding, 300))
    ))
    .map((item) => ({
      id: item.id,
      source: 'teardown',
      name: cleanText(item.part, 120),
      bodyPart: '',
      note: cleanText(item.finding, 300),
      photoId: item.photoId || '',
      symptomOnly: false,
      basisOnly: item.result !== 'abnormal'
    }));
  return precheck.concat(teardown);
}

module.exports = { findingsOf };
