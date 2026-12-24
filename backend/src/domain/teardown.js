// 拆检环节的纯规则：清单、授权、结果与报告快照。不访问数据库，便于测试与复用。
const { badRequest, conflict } = require('../lib/http-error');
const { lineDecision } = require('./owner-decisions');
const {
  teardownSourceLabel,
  teardownResultLabel,
  isTeardownResult,
  hasOpenEndedFeeTerms
} = require('../../../constants/teardown');

function isConfirmed(authorization) {
  return !!authorization && authorization.status === 'confirmed';
}

function authorizationById(authorizations, authorizationId) {
  if (!authorizationId) return null;
  return (authorizations || []).find((item) => item.id === authorizationId) || null;
}

function itemsOfAuthorization(items, authorizationId) {
  return (items || []).filter((item) => item.authorizationId === authorizationId);
}

function unboundItems(items) {
  return (items || []).filter((item) => !item.authorizationId);
}

// 只有挂在已确认授权下的部位才允许记录拆检结果；扩大范围必须走一次新的授权。
function authorizedItems(items, authorizations) {
  return (items || []).filter((item) => isConfirmed(authorizationById(authorizations, item.authorizationId)));
}

function pendingItems(items, authorizations) {
  return (items || []).filter((item) => {
    if (!item.authorizationId) return false;
    return !isConfirmed(authorizationById(authorizations, item.authorizationId));
  });
}

// 报价单里车主已同意的深度诊断/拆检费视同拆检授权：确认报价时生成等额已确认授权，
// 这里按报价关联或金额+约定匹配找回它，供登记部位时直接绑定，不再二次授权。
function quoteBackedAuthorization(order) {
  const authorizations = (order.diagnosticAuthorizations || [])
    .filter((item) => item.status === 'confirmed' && item.kind === 'disassembly');
  if (!authorizations.length) return null;
  const quotes = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
  for (const quote of quotes) {
    const line = (quote.lines || [])
      .find((item) => item.kind === 'inspection' && lineDecision(item, quote) === 'agree');
    if (!line) continue;
    if (quote.diagnosticAuthorizationId) {
      const linked = authorizations.find((item) => item.id === quote.diagnosticAuthorizationId);
      if (linked) return linked;
    }
    const matched = authorizations.find((item) => item.amountCents === line.priceCents
      && item.feeTerms === (line.feeTerms || ''));
    if (matched) return matched;
  }
  return null;
}

function missingResultItems(items, authorizations) {
  return authorizedItems(items, authorizations).filter((item) => !item.result);
}

function itemPhotos(photos, item) {
  return (photos || []).filter((photo) => {
    return photo.teardownItemId === item.id || (item.photoId && photo.id === item.photoId);
  }).filter((photo) => !!photo.url);
}

function photoView(photo, signed) {
  return {
    id: photo.id,
    url: signed ? photo.displayUrl || '' : '',
    ...(signed ? {} : { stableKey: photo.url }),
    caption: photo.caption && photo.caption !== '待配文' ? photo.caption : ''
  };
}

function itemView(item, authorizations, options = {}) {
  const authorization = authorizationById(authorizations, item.authorizationId);
  const photos = itemPhotos(options.photos, item);
  return {
    id: item.id,
    part: item.part || '',
    reason: item.reason || '',
    inspectTarget: item.inspectTarget || '',
    source: item.source || 'manual',
    sourceLabel: teardownSourceLabel(item.source || 'manual'),
    sourceItemName: item.sourceItemName || '',
    result: item.result || '',
    resultLabel: teardownResultLabel(item.result || ''),
    finding: item.finding || '',
    photoId: item.photoId || '',
    photos: photos.map((photo) => photoView(photo, options.signedPhotos !== false)),
    authorizationId: item.authorizationId || '',
    authorizationStatus: item.authorizationId ? (authorization ? authorization.status : 'unknown') : '',
    authorizationAmount: authorization ? Number(authorization.amountCents) || 0 : 0,
    authorizationConfirmedAt: authorization && authorization.confirmedAt
      ? new Date(authorization.confirmedAt).toISOString()
      : '',
    editable: !item.authorizationId,
    recordable: isConfirmed(authorization)
  };
}

// 授权里的范围说明由清单生成，店员不需要再手写一遍。
function scopeReasonOf(items) {
  const parts = (items || []).map((item) => String(item.part || '').trim()).filter(Boolean);
  return `拆检部位：${parts.join('、')}`.slice(0, 500);
}

function assertAuthorizationTerms(payload) {
  const amount = Number(payload && payload.amount);
  if (!Number.isInteger(amount) || amount <= 0) throw badRequest('请填写明确的拆检费用');
  const feeTerms = String(payload && payload.feeTerms || '').trim();
  if (!feeTerms) throw badRequest('请填写费用约定');
  if (hasOpenEndedFeeTerms(feeTerms)) {
    throw badRequest('拆检授权必须写明明确费用，不做上限授权，也不做按实结算', 'TEARDOWN_OPEN_ENDED_FEE');
  }
  if (!String(payload && payload.risks || '').trim()) throw badRequest('请写明拆检可预见风险');
}

function assertItemComplete(item) {
  if (!String(item.part || '').trim()) throw badRequest('请填写拆检部位');
  if (!String(item.reason || '').trim()) throw badRequest(`「${item.part}」请写明为什么必须拆`);
  if (!String(item.inspectTarget || '').trim()) throw badRequest(`「${item.part}」请写明拆完看什么`);
}

function assertRecordable(item, authorizations) {
  if (!item.authorizationId) {
    throw conflict(`「${item.part}」还没有发起拆检授权，车主同意之后才能拆；扩大范围请重新发起授权`, 'TEARDOWN_NOT_AUTHORIZED');
  }
  if (!isConfirmed(authorizationById(authorizations, item.authorizationId))) {
    throw conflict(`「${item.part}」的拆检授权尚未经车主确认，不能记录拆检结果`, 'TEARDOWN_NOT_AUTHORIZED');
  }
}

function assertResult(result, finding, photoCount) {
  if (!isTeardownResult(result)) throw badRequest('请选择拆检结果');
  if (result === 'abnormal') {
    if (!String(finding || '').trim()) throw badRequest('拆检发现异常时请写明现象');
    if (!photoCount) throw badRequest('拆检发现异常时请至少拍一张现场照片');
  }
  if (result === 'unchecked' && !String(finding || '').trim()) {
    throw badRequest('本次未拆检请写明原因');
  }
}

function isoDate(value) {
  if (!value) return '';
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

// 拆检报告只覆盖已确认授权下的部位；未授权、待确认的部位不在报告里。
function buildReportSnapshot(order, items, authorizations, meta = {}, options = {}) {
  const scoped = authorizedItems(items, authorizations);
  const views = scoped.map((item) => itemView(item, authorizations, options));
  const findings = views.filter((item) => item.result === 'normal' || item.result === 'abnormal');
  const unchecked = views.filter((item) => item.result === 'unchecked').map((item) => ({
    id: item.id,
    part: item.part,
    name: item.part,
    // 未拆检原因记在 finding；与预检未检查项同一口径，没有记原因也如实标注本次未拆检。
    reason: String(item.finding || '').trim() || '本次未拆检',
    inspectTarget: item.inspectTarget
  }));
  const usedAuthorizations = (authorizations || [])
    .filter((authorization) => isConfirmed(authorization) && scoped.some((item) => item.authorizationId === authorization.id))
    .map((authorization) => ({
      id: authorization.id,
      amount: Number(authorization.amountCents) || 0,
      feeTerms: authorization.feeTerms || '',
      risks: authorization.risks || '',
      confirmedAt: isoDate(authorization.confirmedAt),
      confirmChannel: authorization.confirmChannel || '',
      parts: scoped.filter((item) => item.authorizationId === authorization.id).map((item) => item.part)
    }));
  return {
    schemaVersion: 1,
    reportId: meta.id || '',
    version: meta.version || 0,
    publishedAt: isoDate(meta.publishedAt),
    store: {
      name: order.store?.name || '',
      phone: order.store?.phone || ''
    },
    vehicle: {
      plate: order.plateNumber || '',
      brand: order.vehicle?.brand || '',
      model: order.vehicle?.model || '',
      mileage: Number(order.intakeMileage) || 0
    },
    demand: order.ownerRequest || '',
    authorizations: usedAuthorizations,
    findings,
    unchecked,
    summary: {
      total: views.length,
      abnormal: findings.filter((item) => item.result === 'abnormal').length,
      normal: findings.filter((item) => item.result === 'normal').length,
      unchecked: unchecked.length
    },
    notice: '本报告只记录本次已授权拆检范围内实际看到的情况，不代表车辆以后不会发生故障，也不替代其他部位的检查。是否维修及具体费用，以门店另行出具并由您确认的报价单为准。'
  };
}

module.exports = {
  isConfirmed,
  authorizationById,
  itemsOfAuthorization,
  unboundItems,
  authorizedItems,
  pendingItems,
  quoteBackedAuthorization,
  missingResultItems,
  itemPhotos,
  itemView,
  scopeReasonOf,
  assertAuthorizationTerms,
  assertItemComplete,
  assertRecordable,
  assertResult,
  buildReportSnapshot
};
