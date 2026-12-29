const { badRequest, conflict } = require('../lib/http-error');
const { currentQuote } = require('./order-stage');
const { parseFinalMileage, derivedOldParts } = require('./evidence');
const { isInspectionQuoteName, inspectionQuoteLineError } = require('../../../constants/quote-draft');
const { isValidQty: isValidQuoteQty, isValidPartModel } = require('../../../utils/quote-line');
const { committedPhotos, isPendingPhoto } = require('./photo-pending');

const INSPECTION_STATES = new Set(['', 'fix', 'watch', 'ok']);
const INSPECT_STATES = new Set(['none', 'doing', 'done', 'normal', 'skipped']);

function assertOrderNotDelivered(order) {
  if (order.deliveredAt || order.report) {
    throw conflict('本单已交车，维修单记录不能再修改');
  }
}

function hasIssuedQuote(order) {
  return (order.quotes || []).some((quote) => {
    return quote.issuedAt || ['sent', 'confirmed', 'void'].includes(quote.status);
  });
}

// 报价发出后，随报价出示过的原始记录只允许保留或追加，不允许改写、删除。
function assertInspectionStateTransition(order, nextState) {
  if (!nextState || !hasIssuedQuote(order) || nextState === order.inspectState) return;
  if (order.inspectState !== 'normal' && ['doing', 'done'].includes(nextState)) return;
  throw conflict('报价发出后，原检测结论不能覆盖或回退；新发现请追加照片和检测项');
}

function assertLockedSnapshot(options) {
  const { label, existing, incoming, idOf, signature, allowChange, removable } = options;
  if (!Array.isArray(incoming)) return;

  const existingById = new Map((existing || []).map((record) => [idOf(record), record]));
  const representedIds = new Set();

  for (const candidate of incoming) {
    const id = idOf(candidate);
    const current = id ? existingById.get(id) : null;
    if (!current) continue;

    const changed = signature(current) !== signature(candidate);
    const allowed = allowChange && allowChange(current, candidate);
    if (changed && !allowed) {
      throw conflict(`报价发出后，原${label}不可修改；请保留原记录，仅追加新内容`);
    }
    representedIds.add(id);
  }

  const removed = (existing || []).find((record) => {
    if (representedIds.has(idOf(record))) return false;
    return !(removable && removable(record));
  });
  if (removed) {
    throw conflict(`报价发出后，原${label}不可删除`);
  }
}

// 报价发出后检测项能否改写：原记录与异常结论锁定；空白项可补判，只记为「未检查」的项可补检补录，
// 也可恢复为待检查。报价里固化的清单不变，补检结论只更新当前记录。
function inspectionItemChangeAllowed(current, candidate) {
  if (!current || !candidate) return false;
  if (String(current.name || '') !== String(candidate.name || '')) return false;
  if (current.result === 'unchecked') return true;
  return !current.state && !current.result
    && (candidate.state !== '' || candidate.result !== '');
}

function assertInspectionPayload(payload) {
  if (payload.inspectState && !INSPECT_STATES.has(payload.inspectState)) {
    throw badRequest('未知检测状态');
  }

  const itemNames = new Set();
  for (const item of payload.items || []) {
    if (!item.name || !item.name.trim()) throw badRequest('检测项名称不能为空');
    const name = item.name.trim();
    if (itemNames.has(name)) throw badRequest(`检测项「${name}」重复，请合并为一项`);
    itemNames.add(name);
    if (!INSPECTION_STATES.has(item.state || '')) throw badRequest('未知检查项状态');
  }

  // 拍照后允许先以“待配文”暂存；只有写好说明的照片才能被报价引用。
  for (const photo of payload.photos || []) {
    if (photo.caption && photo.caption.trim() === '待配文') {
      photo.caption = '';
    }
  }
}


function assertQuoteLines(lines, photos, options = {}) {
  if (!Array.isArray(lines) || !lines.length) {
    throw badRequest('至少填写一条有效报价');
  }

  const photoMap = new Map(committedPhotos(photos).map((photo) => [photo.id, photo]));
  let inspectionFeeCount = 0;

  for (const [index, line] of lines.entries()) {
    const kind = line.kind || 'repair';
    if (!['repair', 'inspection'].includes(kind)) throw badRequest('报价项目类型不正确');
    if (!line.name || !line.name.trim()) throw badRequest('报价项目名称不能为空');
    if (kind === 'repair' && isInspectionQuoteName(line.name)) {
      throw badRequest(inspectionQuoteLineError(line.name, { supplement: options.kind === 'supplement' }));
    }
    if (!isValidQuoteQty(line.qty)) throw badRequest('报价数量必须大于 0，最多两位小数');
    if (!Number.isInteger(line.price) || line.price < 0) throw badRequest('报价金额不能小于 0');
    if (String(line.unit || '').trim().length > 10) throw badRequest('报价单位不能超过 10 个字');
    // 0 元只放开普通维修/服务行（免费/赠送项）；深度诊断/拆检费仍须与约定金额一致、大于 0。
    if (kind === 'inspection' && line.price <= 0) throw badRequest('检测费金额必须大于 0');
    if (kind === 'inspection' && (Number(line.qty) !== 1 || String(line.unit || '').trim())) {
      throw badRequest('检测费数量固定为 1，不带单位');
    }

    if (kind === 'repair' && !['service', 'parts'].includes(line.supplyType)) {
      throw badRequest(`「${line.name.trim()}」请选择纯服务/工时或含配件/材料`);
    }

    if (kind === 'repair' && line.supplyType === 'parts') {
      if (!String(line.partSource || '').trim()) throw badRequest(`「${line.name.trim()}」请选择配件来源`);
      if (!isValidPartModel(line.partModel)) {
        throw badRequest(`「${line.name.trim()}」的配件型号看不出具体型号，请填写有效型号（如 0W-20、EF-25）或留空`);
      }
    }

    if (kind === 'inspection') {
      inspectionFeeCount += 1;
      if (inspectionFeeCount > 1) throw badRequest('检测费只能有一行');
      if (index !== 0) throw badRequest('检测费必须位于报价单首行');
      if (line.qty !== 1) throw badRequest('检测费数量固定为 1');
      if (line.name.trim() !== '深度诊断/拆检费') {
        throw badRequest('该费用名称固定为「深度诊断/拆检费」');
      }
      const feeTerms = String(line.feeTerms || '').trim();
      if (!feeTerms) {
        throw badRequest('请选择检测费的收取约定');
      }
      if (feeTerms.length > 80) throw badRequest('检测费约定不能超过 80 个字');
    }

    const photoId = line.evidence && line.evidence.photoId;
    if (!photoId) continue;

    const photo = photoMap.get(photoId);
    if (!photo) throw badRequest('报价依据照片不存在或不属于本维修单');
    if (photo.captionStatus !== 'confirmed' || !photo.caption || photo.caption === '待配文') {
      throw badRequest('报价依据照片必须先确认说明');
    }
  }
}

const { assertCompletionReady } = require('./evidence');

function pendingDeliveryPhotos(photos) {
  return (Array.isArray(photos) ? photos : []).filter((photo) => isPendingPhoto(photo) && photo.stage === 'delivery');
}

function assertHandover(order, payload) {
  if (order.deliveredAt || order.report) throw conflict('本单已经交车');
  if (order.cancelledAt) throw conflict('工单已结束，不能重复交车');
  const settlement = order.settlement;
  const diagnosisOnly = settlement && settlement.kind === 'diagnosis_only';
  if (!diagnosisOnly) {
    if (!currentConfirmedQuote(order)) throw conflict('车主确认主报价后才能交车');
    if (order.qualityStatus !== 'passed') throw conflict('竣工检验合格后才能交车');
    assertCompletionReady(order);
  }
  if (!settlement || settlement.status !== 'settled') throw conflict('收款结清后才能交车');
  // 工具/随车物品归位核对属于交车交接动作，由交车勾选把关；车内外清洁为选填。
  if (!payload.cleaned) {
    throw badRequest(diagnosisOnly ? '请先确认车辆已复原、物品已核对' : '请先确认工具无遗留、随车物品已核对');
  }
  parseFinalMileage(payload.finalMileage, order.intakeMileage);
  if (!payload.ownerConfirmed) {
    throw badRequest(diagnosisOnly ? '请记录车主已现场核对复原与物品交接并确认提车' : '请记录车主已现场核对车况、旧件、未修项目并确认接车');
  }
  const pendingIds = new Set(pendingDeliveryPhotos(order.photos).map((photo) => photo.id));
  if (!(payload.photos || []).some((photo) => photo.url && photo.evidenceKind === 'delivery' && (!photo.id || pendingIds.has(photo.id)))) {
    throw badRequest('请至少上传一张本次最终车况或交接照片');
  }
  if (diagnosisOnly) {
    if (payload.oldParts !== 'none') throw badRequest('未施工工单没有旧件，请选择“无旧件/不涉及”');
    if (payload.sectionsConfirmed === false) throw badRequest('请核对并采用费用与交接说明');
    return;
  }
  if (settlement.kind !== 'repair') throw conflict('维修工单必须使用维修结算');
  if (!['take', 'keep', 'mixed', 'not_applicable'].includes(payload.oldParts)) throw badRequest('请确认旧件去向');
  const expectedOldParts = derivedOldParts(order);
  if (expectedOldParts && payload.oldParts !== expectedOldParts) {
    throw badRequest('旧件去向与各施工项目的登记不一致，请返回施工留证核对');
  }
  if (!payload.pendingConfirmed) throw badRequest('请核对并确认本次未施工、暂缓及拒绝项目');
  if (!payload.warrantyConfirmed) throw badRequest('请确认已告知质保范围、期限及后续注意事项');
  if (!String(payload.warrantyNote || '').trim()) throw badRequest('请填写实际告知的质保与后续注意事项');
  // 新端逐段确认；旧客户端不传 sectionsConfirmed，继续沿用原有交车门槛。
  if (payload.sectionsConfirmed === false) {
    throw badRequest('请逐段核对并采用交车报告内容');
  }
}

function currentConfirmedQuote(order) {
  const quote = currentQuote(order);
  return quote && quote.status === 'confirmed' ? quote : null;
}

module.exports = {
  INSPECT_STATES,
  assertOrderNotDelivered,
  hasIssuedQuote,
  assertInspectionStateTransition,
  assertLockedSnapshot,
  inspectionItemChangeAllowed,
  assertInspectionPayload,
  assertQuoteLines,
  assertHandover,
  currentConfirmedQuote
};
