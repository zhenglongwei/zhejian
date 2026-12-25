const storage = require('./storage');

const PLACEHOLDER = '待登记';

function inspectDraftKey(orderId) {
  return 'inspect_draft_' + orderId;
}

// 预检页登记到一半、还没点保存的接车信息只存在本地草稿里。
function draftPlateOf(orderId) {
  if (!orderId) return '';
  const draft = storage.get(inspectDraftKey(orderId), null);
  const plate = draft && draft.intake ? String(draft.intake.plate || '').trim() : '';
  return plate && plate.indexOf(PLACEHOLDER) === -1 ? plate : '';
}

// 列表取车牌：服务端已保存的优先，服务端还是占位车牌时用本地草稿补上。
function plateOf(order) {
  const saved = String((order && order.plate) || '').trim();
  if (saved && saved.indexOf(PLACEHOLDER) === -1) return saved;
  return draftPlateOf(order && order.id) || saved;
}

module.exports = { PLACEHOLDER, inspectDraftKey, draftPlateOf, plateOf };
