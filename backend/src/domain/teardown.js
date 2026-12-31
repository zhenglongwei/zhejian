// 拆检环节的纯规则：清单、授权、结果与报告快照。不访问数据库，便于测试与复用。
const { badRequest, conflict } = require('../lib/http-error');
const { isPendingPhoto } = require('./photo-pending');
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

// 已停用：不再把新部位自动并入报价产生的旧授权，防止超范围授权和自动卡施工。
function quoteBackedAuthorization() {
  return null;
}

// 被仍处待确认状态的报价范围快照引用的候选部位：锁定文字与删除，避免车主所见与授权绑定不一致。
function lockedBySentQuoteIds(order) {
  const ids = new Set();
  for (const quote of (order && order.quotes) || []) {
    if (!quote || quote.status !== 'sent') continue;
    for (const line of quote.lines || []) {
      const snapshotItems = line && line.proposedScopeSnapshot && Array.isArray(line.proposedScopeSnapshot.items)
        ? line.proposedScopeSnapshot.items : [];
      for (const item of snapshotItems) {
        if (item && item.itemId) ids.add(String(item.itemId));
      }
    }
  }
  return ids;
}

// 车主端可见的拆检部位：仅限已关联待确认/已确认授权、已实际记录拆检结果、或被当前有效报价拆检行明确列明的部位。
// 报价已去掉拆检且未发起授权后，残留的孤儿候选部位不再作为车主“待授权/未拆检”事项展示。
function ownerRelevantTeardownItems(order) {
  const items = (order && order.teardownItems) || [];
  if (!items.length) return [];
  const authorizations = (order && order.diagnosticAuthorizations) || [];
  const scopedItemIds = new Set();
  let hasSnapshotlessActiveInspection = false;
  for (const quote of (order && order.quotes) || []) {
    if (!quote || (quote.status !== 'sent' && quote.status !== 'confirmed')) continue;
    for (const line of quote.lines || []) {
      if (!line || line.kind !== 'inspection') continue;
      if (line.decision === 'reject') continue;
      const snapshot = line.proposedScopeSnapshot;
      if (snapshot && Array.isArray(snapshot.items)) {
        for (const snapItem of snapshot.items) {
          if (snapItem && snapItem.itemId) scopedItemIds.add(String(snapItem.itemId));
        }
      } else {
        hasSnapshotlessActiveInspection = true;
      }
    }
  }
  return items.filter((item) => {
    if (!item) return false;
    const authorization = authorizationById(authorizations, item.authorizationId);
    if (authorization && (authorization.status === 'confirmed' || authorization.status === 'pending')) return true;
    if (item.result === 'normal' || item.result === 'abnormal') return true;
    if (scopedItemIds.has(String(item.id))) return true;
    if (hasSnapshotlessActiveInspection && !item.authorizationId) return true;
    return false;
  });
}

function missingResultItems(items, authorizations) {
  return authorizedItems(items, authorizations).filter((item) => !item.result);
}

// 拆检已完成且未见异常：已确认授权范围内的部位全部记录了结果，且没有任何异常发现。
// 此时车主已确认报价里只有拆检项、门店需要重新报价，允许补充报价直接新增项目（不再强制关联增项依据照片）。
function teardownCleanCompleted(order) {
  const items = (order && order.teardownItems) || [];
  const authorizations = (order && order.diagnosticAuthorizations) || [];
  const authorized = authorizedItems(items, authorizations);
  if (!authorized.length) return false;
  if (missingResultItems(items, authorizations).length) return false;
  return !authorized.some((item) => item.result === 'abnormal');
}

// 最新一份车主已确认的主报价：按版本号与确认时间取最新，避免数组顺序导致取到旧单。
function latestConfirmedMainQuote(order) {
  return ((order && order.quotes) || [])
    .filter((quote) => quote && quote.kind !== 'supplement' && quote.status === 'confirmed')
    .slice()
    .sort((a, b) => {
      const versionDiff = Number(b.version || 0) - Number(a.version || 0);
      if (versionDiff) return versionDiff;
      return new Date(b.confirmedAt || b.createdAt || 0) - new Date(a.confirmedAt || a.createdAt || 0);
    })[0] || null;
}

// 当前仍有效报价（sent 待确认、confirmed 已确认且逐项同意）的拆检范围快照正在引用的部位 id。
function activeQuoteScopeItemIds(order) {
  const ids = new Set();
  for (const quote of (order && order.quotes) || []) {
    if (!quote || (quote.status !== 'sent' && quote.status !== 'confirmed')) continue;
    for (const line of quote.lines || []) {
      if (!line || line.kind !== 'inspection') continue;
      if (line.decision === 'reject') continue;
      if (quote.status === 'confirmed' && lineDecision(line, quote) !== 'agree') continue;
      const snap = line.proposedScopeSnapshot;
      const snapItems = snap && Array.isArray(snap.items) ? snap.items : [];
      for (const entry of snapItems) {
        if (entry && entry.itemId) ids.add(String(entry.itemId));
      }
    }
  }
  return ids;
}

// 最近一次实际发出给车主的报价时间（草稿无 issuedAt 不计）。
function latestQuoteIssuedAt(order) {
  let latest = 0;
  for (const quote of (order && order.quotes) || []) {
    if (!quote || !quote.issuedAt) continue;
    const ts = new Date(quote.issuedAt).getTime();
    if (Number.isFinite(ts) && ts > latest) latest = ts;
  }
  return latest;
}

// 报价历史残留候选：未绑授权、未记录结果、未关联照片、未被当前有效报价范围引用，
// 且最后修改时间不晚于最近一次报价发出时间（上一轮报价前登记但未被后续有效报价采用的旧部位）。
// 报价发出后新登记的候选（touchedAt > latestIssuedAt）属于新一轮候选，绝不在此列。
function staleUnboundTeardownItemIds(order) {
  const issuedAtMs = latestQuoteIssuedAt(order);
  if (!issuedAtMs) return [];
  const activeIds = activeQuoteScopeItemIds(order);
  const photoItemIds = new Set(((order && order.photos) || [])
    .map((photo) => photo && photo.teardownItemId).filter(Boolean).map(String));
  const result = [];
  for (const item of (order && order.teardownItems) || []) {
    if (!item || !item.id) continue;
    if (item.authorizationId || item.result || item.photoId) continue;
    if (photoItemIds.has(String(item.id))) continue;
    if (activeIds.has(String(item.id))) continue;
    const touchedMs = new Date(item.updatedAt || item.createdAt || 0).getTime() || 0;
    if (touchedMs <= issuedAtMs) result.push(String(item.id));
  }
  return result;
}

function confirmedDisassemblyAuthIds(order) {  return new Set(((order && order.diagnosticAuthorizations) || [])
    .filter((auth) => auth && auth.kind === 'disassembly' && auth.status === 'confirmed')
    .map((auth) => String(auth.id)));
}

// 车主明确同意的报价拆检范围：遍历全部已确认（confirmed）报价（主报价、增项报价等多份报价并集，不只看最新一张），
// 逐行取车主同意（lineDecision === 'agree'）的拆检行快照部位，及该行/该报价关联的已确认事前授权绑定部位。
// 已作废（void）、已拒绝（rejected）、待车主确认（sent）的报价，以及车主拒绝（reject）的拆检行一律不计。
function confirmedQuoteAgreedItemIds(order) {
  const ids = new Set();
  const items = (order && order.teardownItems) || [];
  const confirmedAuthIds = confirmedDisassemblyAuthIds(order);
  for (const quote of (order && order.quotes) || []) {
    if (!quote || quote.status !== 'confirmed') continue;
    for (const line of quote.lines || []) {
      if (!line || line.kind !== 'inspection' || lineDecision(line, quote) !== 'agree') continue;
      const snap = line.proposedScopeSnapshot;
      const snapItems = snap && Array.isArray(snap.items) ? snap.items : [];
      for (const entry of snapItems) {
        if (entry && entry.itemId) ids.add(String(entry.itemId));
      }
      const linkedAuthIds = [];
      if (line.authorizationSnapshot && line.authorizationSnapshot.id) linkedAuthIds.push(String(line.authorizationSnapshot.id));
      if (quote.diagnosticAuthorizationId) linkedAuthIds.push(String(quote.diagnosticAuthorizationId));
      for (const authId of linkedAuthIds) {
        if (!confirmedAuthIds.has(authId)) continue;
        for (const item of items) {
          if (item && String(item.authorizationId || '') === authId) ids.add(String(item.id));
        }
      }
    }
  }
  return ids;
}

// 车主明确同意的拆检项：已确认拆检授权绑定的部位 ∪ 多份已确认报价同意拆检范围 ∪ 已记录拆检结果的留证部位。
// 未绑授权且不在已确认同意范围内的候选草稿、以及仅挂待确认（pending）授权的部位均不在此列。
function ownerAgreedTeardownItems(order) {
  const items = (order && order.teardownItems) || [];
  if (!items.length) return [];
  const quoteItemIds = confirmedQuoteAgreedItemIds(order);
  const confirmedAuthIds = confirmedDisassemblyAuthIds(order);
  return items.filter((item) => {
    if (!item) return false;
    if (item.authorizationId && confirmedAuthIds.has(String(item.authorizationId))) return true;
    if (quoteItemIds.has(String(item.id))) return true;
    return !!item.result;
  });
}

// 商家端工单摘要的拆检口径：直接来源于车主已确认报价（可有多份）中已同意的拆检范围并集 + 有效授权状态 + 已记录结果。
// 未进入任何有效报价/授权的孤儿候选部位、已作废/被拒绝授权、被车主拒绝（reject）的拆检行一律不计入。
function teardownScopeSummary(order) {
  const items = (order && order.teardownItems) || [];
  const disassemblyAuths = ((order && order.diagnosticAuthorizations) || [])
    .filter((auth) => auth && auth.kind === 'disassembly');
  const confirmedAuthIds = new Set(disassemblyAuths.filter((a) => a.status === 'confirmed').map((a) => String(a.id)));
  const pendingAuthIds = new Set(disassemblyAuths.filter((a) => a.status === 'pending').map((a) => String(a.id)));
  const quoteAgreedItemIds = confirmedQuoteAgreedItemIds(order);

  let total = 0;
  let authorized = 0;
  let pending = 0;
  let recorded = 0;
  for (const item of items) {
    if (!item) continue;
    const authOk = !!item.authorizationId && confirmedAuthIds.has(item.authorizationId);
    const authPending = !!item.authorizationId && pendingAuthIds.has(item.authorizationId);
    const inQuote = quoteAgreedItemIds.has(String(item.id));
    const hasResult = !!item.result;
    if (!(authOk || authPending || inQuote || hasResult)) continue;
    total += 1;
    if (authOk || inQuote) authorized += 1;
    else if (authPending) pending += 1;
    if (hasResult) recorded += 1;
  }

  const reports = (order && order.teardownReports) || [];
  return {
    total,
    authorized,
    pending,
    recorded,
    reportVersion: reports.length ? Number(reports[0].version) || 0 : 0
  };
}

function itemPhotos(photos, item) {
  return (photos || []).filter((photo) => {
    return !isPendingPhoto(photo) && (photo.teardownItemId === item.id || (item.photoId && photo.id === item.photoId));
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
    authorizationFeeTerms: authorization ? authorization.feeTerms || '' : '',
    authorizationRisks: authorization ? authorization.risks || '' : '',
    authorizationConfirmChannel: authorization ? authorization.confirmChannel || '' : '',
    authorizationConfirmedAt: authorization && authorization.confirmedAt
      ? new Date(authorization.confirmedAt).toISOString()
      : '',
    editable: !item.authorizationId && !(options.lockedItemIds && options.lockedItemIds.has(item.id)),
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
  // 拆检无论是否收费都要授权：免费拆检允许 0 元，费用约定仍需写清“本次不收费”。
  if (!Number.isInteger(amount) || amount < 0) throw badRequest('请填写明确的拆检费用（免费拆检填 0）');
  const feeTerms = String(payload && payload.feeTerms || '').trim();
  if (!feeTerms) throw badRequest('请填写费用约定');
  if (hasOpenEndedFeeTerms(feeTerms)) {
    throw badRequest('拆检授权必须写明明确费用，不做上限授权，也不做按实结算', 'TEARDOWN_OPEN_ENDED_FEE');
  }
  if (!String(payload && payload.risks || '').trim()) throw badRequest('请写明拆检可预见风险');
}

// 报价「深度诊断/拆检费」的说明文字：Prisma 行里是 evidenceNote，提交体里是 evidence.note。
function quoteInspectionNote(line) {
  if (!line) return '';
  const fromEvidence = line.evidence && line.evidence.note ? line.evidence.note : '';
  return String(fromEvidence || line.evidenceNote || '').replace(/\s+/g, ' ').trim();
}

// 从报价说明里取一个简短部位名：如“发动机内有异响，必须拆开查看。”→“发动机”。
function scopePartFromNote(note, fallback) {
  const text = String(note || '').replace(/\s+/g, ' ').trim();
  // 优先取“需对发动机机舱、底盘等进行必要拆检”里的实际部位，避免把“都没有查到问题”截成部位。
  const target = text.match(/需(?:要)?(?:对|将|把)?\s*([^，。；;,.！？!?]{2,40}?)(?:等)?(?:进行|做|检查|拆检|排查)/);
  if (target && target[1] && target[1].trim().length >= 2) {
    return target[1].replace(/^(对|将|把)\s*/, '').trim().slice(0, 60);
  }
  const clause = (text.split(/[，。；;,.：:\n]/)[0] || '').trim();
  const stop = clause.match(/^(.{2,24}?)(?:内部|里面|内有|里有|里|内|出现|存在|发生|异响|抖动|漏油|漏水|不制冷|不工作|磨损|卡滞|卡死|故障|问题|松动|老化|损坏|异常)/);
  const base = stop && stop[1].trim().length >= 2 ? stop[1].trim() : clause;
  return (base || fallback || '深度诊断/拆检').slice(0, 60);
}

// 车主同意报价拆检费时，如果报价里没有勾选具体拆检部位，报价说明就是本次授权范围。
// 把这段说明落成一个可记录结果的拆检项，避免“授权已确认但拆检页没有任何可记录部位”。
function scopeItemDraftFromQuote(line, scopePartOverride) {
  const lineName = String((line && line.name) || '').replace(/\s+/g, ' ').trim() || '深度诊断/拆检';
  const note = quoteInspectionNote(line);
  const explicitPart = String(scopePartOverride
    || (line && line.scopePart)
    || (line && line.proposedScopeSnapshot && line.proposedScopeSnapshot.scopePart)
    || '').replace(/\s+/g, ' ').trim();
  const part = explicitPart ? explicitPart.slice(0, 60) : scopePartFromNote(note, lineName);
  return {
    part,
    reason: (note || `车主同意报价「${lineName}」，需要拆检确认`).slice(0, 300),
    inspectTarget: '拆开后确认内部实际状况，记录发现的问题'.slice(0, 300),
    source: 'quote',
    sourceItemName: lineName.slice(0, 100)
  };
}

// 历史数据兜底：授权已确认但没有任何绑定部位、也找不到关联报价行时，用授权范围说明生成拆检项。
function scopeItemDraftFromAuthorization(authorization) {
  const scopeReason = String((authorization && authorization.scopeReason) || '').replace(/\s+/g, ' ').trim();
  const usable = scopeReason && scopeReason !== '深度诊断/拆检费' ? scopeReason : '';
  return {
    part: scopePartFromNote(usable, '深度诊断/拆检'),
    reason: (usable || '车主已同意拆检授权，需要拆检确认').slice(0, 300),
    inspectTarget: '拆开后确认内部实际状况，记录发现的问题'.slice(0, 300),
    source: 'quote',
    sourceItemName: '深度诊断/拆检费'
  };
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
    .map((authorization) => {
      const authItems = scoped.filter((item) => item.authorizationId === authorization.id);
      return {
        id: authorization.id,
        amount: Number(authorization.amountCents) || 0,
        feeTerms: authorization.feeTerms || '',
        risks: authorization.risks || '',
        confirmedAt: isoDate(authorization.confirmedAt),
        confirmChannel: authorization.confirmChannel || '',
        parts: authItems.map((item) => item.part),
        // 拆检原因随授权快照带给车主端授权记录；parts 保留兼容旧消费方。
        items: authItems.map((item) => ({
          id: item.id,
          part: item.part || '',
          reason: item.reason || ''
        }))
      };
    });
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
  lockedBySentQuoteIds,
  ownerRelevantTeardownItems,
  latestConfirmedMainQuote,
  confirmedQuoteAgreedItemIds,
  ownerAgreedTeardownItems,
  activeQuoteScopeItemIds,
  latestQuoteIssuedAt,
  staleUnboundTeardownItemIds,
  teardownScopeSummary,
  missingResultItems,
  teardownCleanCompleted,
  itemPhotos,
  itemView,
  scopeReasonOf,
  quoteInspectionNote,
  scopeItemDraftFromQuote,
  scopeItemDraftFromAuthorization,
  assertAuthorizationTerms,
  assertItemComplete,
  assertRecordable,
  assertResult,
  buildReportSnapshot
};
