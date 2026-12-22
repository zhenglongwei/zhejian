// 交车能力层：读取交车门槛与默认信息，提交交车记录并带回案例草稿编号。
const deliveryService = require('../delivery-service');
const {
  cleanText,
  serviceOf,
  orderServiceOf,
  loadOrderFor,
  normalizeEvidencePhotos
} = require('./stage-helpers');
const { badRequest } = require('../../lib/http-error');
const {
  confirmedRepairLines,
  derivedOldParts,
  completionCleaningConfirmed,
  completionDeclared
} = require('../../domain/evidence');
const { currentConfirmedQuote } = require('../../domain/rules');
const { settlementAmounts } = require('../../domain/workflow');

function resolveServices(services) {
  const source = services || {};
  return {
    delivery: serviceOf(source, 'deliveryService', deliveryService),
    orderService: orderServiceOf(source)
  };
}

function contextOf(order) {
  const settlement = order.settlement || null;
  const diagnosisOnly = !!(settlement && settlement.kind === 'diagnosis_only');
  const amounts = settlementAmounts(order);
  const cleaningConfirmed = !diagnosisOnly && completionCleaningConfirmed(order);
  return {
    diagnosisOnly,
    settlementSettled: !!(settlement && settlement.status === 'settled'),
    amounts,
    cleaningConfirmed,
    derivedOldParts: diagnosisOnly ? 'none' : derivedOldParts(order)
  };
}

function blockersOf(order, ctx) {
  const list = [];
  if (order.deliveredAt || order.report) {
    list.push('本单已经交车');
    return list;
  }
  if (order.cancelledAt) {
    list.push('工单已结束，不能交车');
    return list;
  }
  if (!ctx.diagnosisOnly) {
    if (!currentConfirmedQuote(order)) list.push('车主确认主报价后才能交车');
    if (order.qualityStatus !== 'passed') list.push('质检合格后才能交车');
    if (!completionDeclared(order)) list.push('请先完成竣工自检与合格证声明');
  }
  if (!ctx.settlementSettled) list.push('收款结清后才能交车');
  return list;
}

async function readDeliveryState(orderId, auth, services) {
  const order = await loadOrderFor(orderId, auth, services);
  const ctx = contextOf(order);
  return {
    delivered: !!order.deliveredAt,
    cancelled: !!order.cancelledAt,
    diagnosisOnly: ctx.diagnosisOnly,
    settlementSettled: ctx.settlementSettled,
    cleaningConfirmed: ctx.cleaningConfirmed,
    derivedOldParts: ctx.derivedOldParts,
    blockers: blockersOf(order, ctx),
    canHandover: blockersOf(order, ctx).length === 0,
    intakeMileage: order.intakeMileage || 0,
    fuelLevel: order.fuelLevel || '',
    plate: order.plateNumber || '',
    ownerRequest: order.ownerRequest || '',
    confirmedItems: confirmedRepairLines(order).map(({ line }) => line.name),
    finalInspection: {
      declared: !!order.completionDeclaredAt,
      certificateIssued: order.certificateIssued,
      certificateNo: order.certificateNo || '',
      roadTestDistanceKm: order.roadTestDistanceKm,
      roadTestResult: order.roadTestResult || ''
    },
    settlement: ctx.amounts,
    caseDraftId: order.caseDraftId || ((order.cases || [])[0] && (order.cases || [])[0].id) || '',
    oldPartsChoices: ['take', 'keep', 'mixed', 'not_applicable', 'none'],
    photoKinds: ['delivery', 'dashboard', 'belongings']
  };
}

async function handover(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const input = args || {};
  const order = await loadOrderFor(orderId, auth, services);
  const ctx = contextOf(order);
  const photos = normalizeEvidencePhotos(input.photos, auth.storeId, {
    allowedKinds: ['delivery', 'dashboard', 'belongings'],
    defaultKind: 'delivery',
    captionMax: 200,
    max: 30
  });
  if (!photos.length) throw badRequest('交车至少需要一张本次最终车况或交接照片，请先上传');
  const oldParts = cleanText(input.oldParts, 30) || ctx.derivedOldParts || '';
  const finalMileage = input.finalMileage === undefined || input.finalMileage === null || input.finalMileage === ''
    ? ''
    : input.finalMileage;
  const payload = {
    oldParts,
    // 仅诊断单的“cleaned”语义是车辆已复原，交车动作本身已由确认环节把关，不再额外要求勾清洁。
    cleaned: input.cleaned === true || ctx.cleaningConfirmed || ctx.diagnosisOnly,
    settled: input.settled === undefined ? ctx.settlementSettled : input.settled === true,
    note: cleanText(input.note, 2000),
    finalMileage,
    fuelLevel: cleanText(input.fuelLevel, 30) || order.fuelLevel || '',
    pendingConfirmed: input.pendingConfirmed === true,
    warrantyConfirmed: input.warrantyConfirmed === true,
    ownerConfirmed: input.ownerConfirmed === true,
    warrantyNote: cleanText(input.warrantyNote, 500),
    completedItems: cleanText(input.completedItems, 2000),
    reworkQuality: cleanText(input.reworkQuality, 2000),
    unprocessed: cleanText(input.unprocessed, 2000),
    settlementNote: cleanText(input.settlementNote, 2000),
    aiSectionsUsed: Array.isArray(input.aiSectionsUsed) ? input.aiSectionsUsed : [],
    sectionsConfirmed: input.sectionsConfirmed === undefined ? true : input.sectionsConfirmed === true,
    photos
  };
  const updated = await resolved.delivery.handover(orderId, payload, auth);
  const caseDraftId = (updated && (updated.caseDraftId || ((updated.cases || [])[0] && updated.cases[0].id)))
    || order.caseDraftId || '';
  const receipt = ctx.diagnosisOnly
    ? `已记录车主现场提车确认，工单交车归档（${photos.length} 张交接照片）`
    : `交车完成（${photos.length} 张交接照片）${caseDraftId ? '，案例草稿已生成' : ''}`;
  return {
    ok: true,
    receipt,
    data: {
      delivered: true,
      diagnosisOnly: ctx.diagnosisOnly,
      caseDraftId,
      oldParts,
      finalMileage: payload.finalMileage,
      photos: photos.map((photo) => photo.url)
    },
    cues: [
      { type: 'delivered', stage: 'delivery' },
      { type: 'refresh', stage: 'delivery' }
    ]
  };
}

module.exports = {
  readDeliveryState,
  handover
};
