const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound, HttpError } = require('../lib/http-error');
const { lineAmountCents } = require('../../../utils/quote-line');
const { toOrderView, uncheckedAckView } = require('../domain/view');
const {
  uncheckedItemsOfQuote,
  uncheckedFollowUpView,
  uncheckedProgressOf
} = require('../domain/unchecked-follow-up');
const {
  settlementAmounts,
  workflowOf,
  teardownPending,
  confirmedMainQuote,
  confirmedSupplements
} = require('../domain/workflow');
const teardownDomain = require('../domain/teardown');
const { deriveStage } = require('../domain/order-stage');
const { lineDecision } = require('../domain/owner-decisions');
const {
  findAuthorization,
  authorizationView,
  diagnosisFeeBasis,
  matchesInspectionLine
} = require('../domain/diagnostic-authorization');
const { FINAL_CHECK_LABELS, completionDeclared, completionCheckDefinitions } = require('../domain/evidence');
const { sharedWorks, effectiveFinishPhoto } = require('../../../constants/work-evidence');
const {
  buildIntakeSnapshot,
  hashSnapshot,
  intakeReadiness,
  compareConfirmedIntake
} = require('../domain/intake-confirmation');
const { loadOrder: loadRawOrder } = require('./order-service');
const { committedPhotos } = require('../domain/photo-pending');

// 车主端所有入口（含确认单、快照与报告）只认正式照片，未保存照片绝不进入车主视图。
async function loadOwnerOrder(...args) {
  const order = await loadRawOrder(...args);
  return Object.assign({}, order, { photos: committedPhotos(order.photos) });
}
const quotes = require('./quote-service');
const { recordAudit } = require('./audit-service');
const ownerAccess = require('./owner-access-service');
const storage = require('./storage-service');
const precheckReports = require('./precheck-report-service');
const teardown = require('./teardown-service');

function requireScope(payload, scope) {
  if (payload.scope !== scope) throw new HttpError(403, '该链接不能打开此内容', 'OWNER_SCOPE_FORBIDDEN');
}

function ownerAuth(order) {
  return {
    storeId: order.storeId,
    employeeId: null,
    actorName: '车主',
    name: '车主'
  };
}

function intakeFacts(order) {
  const readiness = intakeReadiness(order);
  const confirmations = order.intakeConfirmations || [];
  const latest = confirmations.slice().sort((a, b) => b.revision - a.revision)[0] || null;
  const comparison = latest ? compareConfirmedIntake(order, latest.snapshot) : null;
  const locked = !!(order.startedAt || order.assignedToId || order.repairCompletedAt
    || order.qualityStatus === 'passed' || order.deliveredAt || order.report || order.cancelledAt);
  const status = latest
    ? (comparison.changed ? 'changed' : 'confirmed')
    : (locked ? 'historical_missing' : (readiness.ready ? 'pending' : 'incomplete'));
  const snapshot = latest && latest.snapshot;
  return {
    orderId: order.id,
    plate: order.plateNumber,
    vehicle: `${order.vehicle.brand || ''} ${order.vehicle.model || ''}`.trim(),
    storeName: order.store?.name || '',
    storePhone: order.store?.phone || '',
    workflowLabel: toOrderView(order).workflowLabel,
    status,
    statusLabel: {
      confirmed: '接车资料已核对确认',
      changed: '接车资料有更新，请重新核对',
      pending: '请核对接车资料',
      incomplete: '门店尚未补齐接车资料',
      historical_missing: '该历史工单未留存车主接车确认'
    }[status],
    canConfirm: !locked && !['delivered', 'ended'].includes(deriveStage(order))
      && readiness.ready && (!latest || comparison.changed),
    readOnly: locked,
    missingFields: readiness.missing,
    revision: latest ? latest.revision : 0,
    currentHash: hashSnapshot(buildIntakeSnapshot(order)),
    confirmedAt: latest ? latest.createdAt || null : null,
    confirmedByName: latest ? latest.confirmedByName || '' : '',
    confirmationHistory: confirmations.slice().sort((a, b) => b.revision - a.revision).map((item) => ({
      revision: item.revision,
      confirmedAt: item.createdAt || null,
      confirmedByName: item.confirmedByName || ''
    })),
    changed: comparison ? {
      coreChanged: comparison.coreChanged,
      authorizationChanged: comparison.authorizationChanged,
      changedPhotoIds: comparison.changedPhotoIds,
      addedPhotoCount: comparison.addedPhotoCount
    } : null,
    intake: {
      plate: order.plateNumber || '',
      vin: order.vehicle.vin || '',
      brand: order.vehicle.brand || '',
      model: order.vehicle.model || '',
      mileage: Number(order.intakeMileage) || 0,
      fuelLevel: order.fuelLevel || '',
      belongings: order.belongings || '',
      demand: order.ownerRequest || '',
      expectedDeliveryAt: order.expectedDeliveryAt || null,
      intakeAt: order.createdAt || null
    },
    photos: (order.photos || [])
      .filter((photo) => photo.stage === 'intake')
      .map((photo) => ({
        id: photo.id,
        url: storage.displayUrl(photo.url, order.storeId),
        caption: photo.caption && photo.caption !== '待配文' ? photo.caption : '',
        bodyPart: photo.bodyPart || '',
        evidenceKind: photo.evidenceKind || '',
        label: photo.evidenceKind === 'dashboard'
          ? '里程 / 油量'
          : (photo.evidenceKind === 'odometer'
            ? '里程表'
            : (photo.evidenceKind === 'fuel_level'
              ? '油量 / 电量'
              : (photo.evidenceKind === 'plate'
                ? '车牌'
                : (photo.evidenceKind === 'vin'
                  ? '车架号'
                  : (photo.evidenceKind === 'belongings' ? '随车物品' : (photo.bodyPart || '车况照片')))))),
        addedAfterConfirmation: !!(latest && !(latest.snapshot.photos || []).some((item) => item.id === photo.id))
      })),
    authorizations: (order.diagnosticAuthorizations || []).map((item) => ({
      ...authorizationView(item),
      kindLabel: item.kind === 'disassembly' ? '拆检费告知' : '深度诊断费告知',
      confirmedAt: item.confirmedAt || null
    })),
    latestSnapshot: snapshot ? {
      intake: snapshot.core,
      photoCount: (snapshot.photos || []).length,
      authorizationCount: (snapshot.authorizations || []).length,
      hash: latest.snapshotHash
    } : null,
    notice: '本次确认只针对当前车况基线、里程油量、随车物品和已登记的诊断/拆检费用约定；后续维修项目与增项仍会单独报价，经您确认后才施工。'
  };
}

async function getIntake(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'intake');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  return intakeFacts(order);
}

async function confirmIntake(token, body) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'intake');
  const confirmed = body.confirmed === true || body.confirmed === 'true';
  if (!confirmed) throw badRequest('请先阅读并确认接车资料');
  const expectedHash = String(body.expectedHash || '');
  if (!/^[a-f0-9]{64}$/i.test(expectedHash)) throw badRequest('接车资料已更新，请刷新后重试');
  await prisma.$transaction(async (tx) => {
    const order = await loadOwnerOrder(payload.orderId, payload.storeId, tx, true);
    ownerAccess.assertOwnerOrder(payload, order);
    const facts = intakeFacts(order);
    if (facts.readOnly || ['delivered', 'ended'].includes(deriveStage(order))) {
      throw conflict('工单已进入施工或已结束，不能补做接车确认');
    }
    if (!intakeReadiness(order).ready) throw conflict(`接车资料不完整，请门店补充${intakeReadiness(order).missing.join('、')}`);
    const snapshot = buildIntakeSnapshot(order);
    const snapshotHash = hashSnapshot(snapshot);
    if (expectedHash.toLowerCase() !== snapshotHash) throw conflict('接车资料在核对期间有更新，请重新查看后再确认');
    const latest = (order.intakeConfirmations || []).slice().sort((a, b) => b.revision - a.revision)[0];
    if (latest && !compareConfirmedIntake(order, latest.snapshot).changed) return;
    const revision = latest ? latest.revision + 1 : 1;
    const name = String(body.name || '').trim().slice(0, 40);
    await tx.ownerIntakeConfirmation.create({
      data: {
        id: `ic_${crypto.randomUUID()}`,
        orderId: order.id,
        revision,
        snapshot,
        snapshotHash,
        confirmedByName: name ? `${name}（车主专属链接）` : '车主本人（专属链接）',
        channel: 'owner_link'
      }
    });
    await recordAudit(tx, {
      auth: { storeId: order.storeId, actorName: '车主本人（专属链接）' },
      actorId: null,
      orderId: order.id,
      action: 'intake.owner_confirmed',
      text: `车主通过专属链接核对并确认接车资料（第 ${revision} 次）：${order.plateNumber}，进店里程 ${order.intakeMileage || 0}，照片 ${snapshot.photos.length} 张，诊断/拆检授权 ${snapshot.authorizations.length} 条`,
      channel: 'owner_link'
    });
  });
  return getIntake(token);
}

function diagnosisStatement(authorization) {
  const amount = ((Number(authorization && authorization.amountCents) || 0) / 100).toFixed(2);
  return `我已阅读并理解本次诊断/拆检范围、费用约定和可预见风险，明确同意按上述内容执行，并按上述费用约定承担 ${amount} 元费用。`;
}

function diagnosisFacts(order, authorizationId) {
  const authorization = findAuthorization(order, authorizationId);
  if (!authorization) throw notFound('诊断/拆检告知不存在');
  const view = authorizationView(authorization);
  return {
    orderId: order.id,
    plate: order.plateNumber,
    vehicle: `${order.vehicle.brand || ''} ${order.vehicle.model || ''}`.trim(),
    storeName: order.store?.name || '',
    storePhone: order.store?.phone || '',
    authorization: {
      id: view.id,
      kind: view.kind,
      kindLabel: view.kind === 'disassembly' ? '拆检费事前告知' : '深度诊断费事前告知',
      amount: view.amount,
      feeTerms: view.feeTerms,
      scopeReason: view.scopeReason,
      risks: view.risks,
      status: view.status,
      confirmedAt: view.confirmedAt || null,
      confirmedByName: view.confirmedByName,
      confirmChannel: view.confirmChannel,
      channelLabel: view.channelLabel
    },
    // 拆检授权必须让车主看到拆哪些部位、为什么必须拆、拆完看什么。
    items: teardown.authorizationItemViews(order, authorization.id),
    canConfirm: authorization.status === 'pending' && !order.deliveredAt && !order.cancelledAt,
    notice: '本次确认只针对上述诊断/拆检范围、费用及可预见风险；后续维修项目和费用仍会另行报价，经您确认后才施工。',
    confirmationStatement: diagnosisStatement(authorization)
  };
}

function diagnosisAuthorizationId(payload) {
  if (!payload.authorizationId) throw new HttpError(403, '该链接缺少诊断/拆检告知编号', 'OWNER_DIAGNOSIS_SCOPE_FORBIDDEN');
  return payload.authorizationId;
}

async function getDiagnosis(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'diagnosis');
  const authorizationId = diagnosisAuthorizationId(payload);
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  return diagnosisFacts(order, authorizationId);
}

function packageStatement(authorization) {
  const amount = ((Number(authorization && authorization.amountCents) || 0) / 100).toFixed(2);
  return `我已阅读本次车辆检查报告、拆检方案与拆检费用，明确同意按上述内容拆检，并按上述费用约定承担 ${amount} 元费用。`;
}

function findDisassemblyAuthorization(order, authorizationId) {
  const authorization = findAuthorization(order, authorizationId);
  if (!authorization || authorization.kind !== 'disassembly') throw notFound('拆检授权不存在');
  return authorization;
}

function teardownHistoryFacts(order, currentAuthorizationId) {
  const photos = committedPhotos(order.photos).map((photo) => Object.assign({}, photo, {
    displayUrl: storage.displayUrl(photo.url, order.storeId)
  }));
  const resultLabels = { normal: '未见异常', abnormal: '发现异常', unchecked: '未拆检' };
  return (order.teardownItems || [])
    .filter((item) => item && item.result && item.part && item.authorizationId !== currentAuthorizationId)
    .map((item) => ({
      id: item.id,
      part: item.part,
      result: item.result,
      resultLabel: resultLabels[item.result] || '已记录',
      finding: item.result === 'normal' ? '' : (item.finding || ''),
      photos: teardownDomain.itemPhotos(photos, item).map((photo) => ({
        id: photo.id,
        url: photo.displayUrl || '',
        caption: photo.caption && photo.caption !== '待配文' ? photo.caption : ''
      }))
    }));
}

// 合并包：本次拆检授权放在最前，预检报告与历史拆检结果作为可展开参考信息附在后面。
async function packageFacts(order, authorizationId, reportId = '') {
  const authorization = findDisassemblyAuthorization(order, authorizationId);
  const view = authorizationView(authorization);
  const reports = order.precheckReports || [];
  const targetReportId = reports.some((item) => item.id === reportId) ? reportId : '';
  return {
    orderId: order.id,
    plate: order.plateNumber,
    vehicle: `${order.vehicle.brand || ''} ${order.vehicle.model || ''}`.trim(),
    storeName: order.store?.name || '',
    storePhone: order.store?.phone || '',
    authorization: {
      id: view.id,
      kind: view.kind,
      kindLabel: '拆检授权',
      amount: view.amount,
      feeTerms: view.feeTerms,
      scopeReason: view.scopeReason,
      risks: view.risks,
      status: view.status,
      confirmedAt: view.confirmedAt || null,
      confirmedByName: view.confirmedByName,
      confirmChannel: view.confirmChannel,
      channelLabel: view.channelLabel
    },
    items: teardown.authorizationItemViews(order, authorization.id),
    precheckReport: targetReportId ? await precheckReports.getReportForOwner(order, targetReportId) : null,
    teardownHistory: teardownHistoryFacts(order, authorization.id),
    canConfirm: authorization.status === 'pending' && !order.deliveredAt && !order.cancelledAt,
    notice: '本次确认只针对上述检查报告、拆检范围、费用及可预见风险；后续维修项目和费用仍会另行报价，经您确认后才施工。',
    confirmationStatement: packageStatement(authorization)
  };
}

async function getPackage(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'package');
  const authorizationId = diagnosisAuthorizationId(payload);
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  return packageFacts(order, authorizationId, payload.reportId || '');
}

async function confirmDiagnosis(token, body) {
  return confirmOwnerAuthorization(token, 'diagnosis', body);
}

async function confirmPackage(token, body) {
  return confirmOwnerAuthorization(token, 'package', body);
}

// 车主本人确认：只能确认链接绑定的那一笔，且必须明确勾选，不接受批量或代确认。
async function confirmOwnerAuthorization(token, scope, body) {
  const isPackage = scope === 'package';
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, scope);
  const authorizationId = diagnosisAuthorizationId(payload);
  if (body.confirmed !== true && body.confirmed !== 'true') {
    throw badRequest(isPackage ? '请明确勾选并确认拆检方案与费用' : '请明确勾选并确认费用告知');
  }

  await prisma.$transaction(async (tx) => {
    const order = await loadOwnerOrder(payload.orderId, payload.storeId, tx, true);
    ownerAccess.assertOwnerOrder(payload, order);
    const authorization = isPackage
      ? findDisassemblyAuthorization(order, authorizationId)
      : findAuthorization(order, authorizationId);
    if (!authorization) throw notFound('诊断/拆检告知不存在');
    if (authorization.status !== 'pending') {
      throw conflict('该告知已确认或已失效，请勿重复提交；如费用或范围有变化，请让门店重新发起');
    }
    if (order.deliveredAt || order.cancelledAt) throw conflict('工单已结束，不能补做诊断/拆检确认');

    const now = new Date();
    const confirmedByName = '车主本人（专属链接）';
    const result = await tx.diagnosticAuthorization.updateMany({
      where: { id: authorization.id, orderId: order.id, status: 'pending' },
      data: {
        status: 'confirmed',
        confirmedAt: now,
        confirmedByName,
        confirmChannel: 'owner_link'
      }
    });
    if (result.count !== 1) throw conflict('该告知已被确认，请勿重复提交');
    await recordAudit(tx, {
      auth: { storeId: order.storeId, actorName: confirmedByName },
      actorId: null,
      orderId: order.id,
      action: isPackage ? 'teardown.package_owner_confirmed' : 'diagnostic.owner_confirmed',
      text: isPackage
        ? `车主通过专属链接一次确认检查报告、拆检方案与拆检费用：拆检费 ${(authorization.amountCents / 100).toFixed(2)} 元；范围/原因：${authorization.scopeReason || '未填写'}；条款：${authorization.feeTerms}；确认声明：${packageStatement(authorization)}；确认时间已记录`
        : `车主通过专属链接阅读并明确勾选确认${authorization.kind === 'disassembly' ? '拆检' : '深度诊断'}费 ${(authorization.amountCents / 100).toFixed(2)} 元；范围/原因：${authorization.scopeReason || '未填写'}；条款：${authorization.feeTerms}；确认声明：${diagnosisStatement(authorization)}；确认时间已记录`,
      channel: 'owner_link'
    });
  });
  return isPackage ? getPackage(token) : getDiagnosis(token);
}

function quoteForOwner(order, quoteId) {
  const candidates = (order.quotes || [])
    .filter((quote) => ['sent', 'confirmed', 'rejected'].includes(quote.status))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const quote = quoteId
    ? candidates.find((item) => item.id === quoteId)
    : candidates.find((item) => item.status === 'sent') || candidates[0];
  if (!quote) throw notFound('当前没有可查看的报价');
  if (quoteId && !candidates.some((item) => item.id === quoteId)) throw notFound('报价不存在或尚未发出');
  return quote;
}

// 历史报价 precheckReportId 为空时，回退取「发布时间不晚于报价发出时间」的最近一份已发布报告，
// 而不是全局最新——避免报价发出后新发布的报告静默替换车主当时看到的检查依据。
function fallbackReportIdForQuote(order, quote) {
  const issuedAt = quote.issuedAt ? new Date(quote.issuedAt).getTime() : null;
  const eligible = (order.precheckReports || [])
    .filter((r) => r.publishedAt)
    .filter((r) => issuedAt === null || new Date(r.publishedAt).getTime() <= issuedAt)
    .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
  return eligible[0] ? eligible[0].id : '';
}

function publicLine(line, quote, order) {
  return {
    id: line.id,
    kind: line.kind || 'repair',
    name: line.kind === 'inspection' ? '深度诊断/拆检费' : line.name,
    qty: line.qty,
    unit: line.unit || '',
    price: line.priceCents,
    amount: lineAmountCents(line.qty, line.priceCents),
    feeTerms: line.feeTerms || '',
    supplyType: line.supplyType || 'service',
    partSource: line.partSource || '',
    partBrand: line.partBrand || '',
    partModel: line.partModel || '',
    warranty: line.warranty || '',
    feeSplit: [line.partsFeeCents, line.laborFeeCents, line.otherFeeCents].some((value) => value !== null && value !== undefined)
      ? {
          partsFee: line.partsFeeCents || 0,
          laborFee: line.laborFeeCents || 0,
          otherFee: line.otherFeeCents || 0,
          note: line.feeSplitNote || ''
        }
      : null,
    feeSplitNote: line.feeSplitNote || '',
    evidenceNote: line.evidenceNote || '',
    decision: lineDecision(line, quote),
    preauthorized: line.kind === 'inspection' && (() => {
      const authorization = findAuthorization(order, quote.diagnosticAuthorizationId);
      return matchesInspectionLine(authorization, line);
    })(),
    decisionNote: line.decisionNote || '',
    decidedAt: line.decidedAt || null
  };
}

async function getQuote(token, quoteId) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'quote');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  const selectedQuoteId = quoteId || payload.quoteId || '';
  if (payload.quoteId && quoteId && quoteId !== payload.quoteId) {
    throw new HttpError(403, '该链接只能查看对应的报价单', 'OWNER_QUOTE_SCOPE_FORBIDDEN');
  }
  const quote = quoteForOwner(order, selectedQuoteId);
  const reportId = quote.precheckReportId || fallbackReportIdForQuote(order, quote);
  const uncheckedItems = uncheckedItemsOfQuote(quote, order);
  const quoteOpen = ['sent', 'confirmed'].includes(quote.status) && !order.deliveredAt && !order.cancelledAt;
  return {
    orderId: order.id,
    plate: order.plateNumber,
    vehicle: `${order.vehicle.brand || ''} ${order.vehicle.model || ''}`.trim(),
    storeName: order.store?.name || '',
    quote: {
      id: quote.id,
      kind: quote.kind,
      version: quote.version,
      status: quote.status,
      total: quote.totalCents,
      confirmedAt: quote.confirmedAt || null,
      rejectedAt: quote.rejectedAt || null,
      rejectionReason: quote.rejectionReason || '',
      lines: (quote.lines || []).map((line) => publicLine(line, quote, order))
    },
    canDecide: quote.status === 'sent' && !order.deliveredAt && !order.cancelledAt,
    // 未检查项目随报价一起给车主：报价不含这些项目，车上也不代表已经查过。
    uncheckedItems,
    // 车主可对这份清单回执「已知悉」或「要求补检」；已回执时展示时间与内容。
    canAckUnchecked: quoteOpen && uncheckedItems.length > 0,
    uncheckedAck: uncheckedAckView(quote.uncheckedAck),
    // 门店安排补检后：车主看到「已安排补检」、进度和每项已补检的结论；进度按预检真实补录自动更新。
    uncheckedFollowUp: uncheckedFollowUpView(order.uncheckedFollowUp),
    uncheckedProgress: uncheckedProgressOf(uncheckedItems, order.inspectionItems),
    precheckReport: reportId
      ? await precheckReports.getReportForOwner(order, reportId)
      : null,
    // 拆检类工单的报价确认页同时带上拆检报告：预检报告、拆检报告、报价一次看清、一次确认。
    teardownReport: teardown.getReportForOwner(order)
  };
}

async function getPrecheckReport(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'precheck');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  const report = await precheckReports.getReportForOwner(order);
  return {
    orderId: order.id,
    plate: order.plateNumber,
    storePhone: order.store?.phone || '',
    report,
    quote: order.quotes.some((quote) => ['sent', 'confirmed'].includes(quote.status))
      ? { available: true }
      : { available: false, text: '维修方案和费用以门店另行提供的报价单为准。' }
  };
}

async function getTeardownReport(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'teardown');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  const report = teardown.getReportForOwner(order);
  return {
    orderId: order.id,
    plate: order.plateNumber,
    storePhone: order.store?.phone || '',
    report,
    quote: order.quotes.some((quote) => ['sent', 'confirmed'].includes(quote.status))
      ? { available: true }
      : { available: false, text: '维修方案和费用以门店另行提供的报价单为准。' }
  };
}

async function decideQuote(token, quoteId, body) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'quote');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  const targetQuoteId = quoteId || payload.quoteId || '';
  if (payload.quoteId && targetQuoteId !== payload.quoteId) throw new HttpError(403, '该链接只能确认对应的报价单', 'OWNER_QUOTE_SCOPE_FORBIDDEN');
  if (order.deliveredAt || order.report || order.cancelledAt) throw conflict('工单已结束，不能再修改报价决定');
  const quote = order.quotes.find((item) => item.id === targetQuoteId);
  if (!quote) throw notFound('报价不存在');
  if (quote.status === 'rejected') throw conflict('该报价已结束确认，请联系门店');
  if (quote.status !== 'sent' && quote.status !== 'confirmed') throw conflict('当前报价不在确认状态');

  if (quote.status === 'sent') {
    if (body.action === 'reject') {
      const reason = String(body.reason || '').trim().slice(0, 500);
      if (!reason) throw badRequest('请填写不接受的原因');
      await quotes.rejectQuote(order.id, quote.id, reason, ownerAuth(order), { channel: 'owner_link' });
    } else if (body.action === 'confirm') {
      await quotes.confirmQuoteById(order.id, quote.id, ownerAuth(order), {
        channel: 'owner_link',
        decisions: body.decisions
      });
    } else {
      throw badRequest('请选择确认或不接受');
    }
  }
  return getQuote(token, quote.id);
}

const UNCHECKED_ACK_ACTIONS = {
  acknowledge: 'acknowledged',
  request_recheck: 'requested'
};

// 车主对「本次未检查项目」的回执：已知悉 / 要求补检。重复提交同一回执不重复留痕。
async function ackUnchecked(token, quoteId, body = {}) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'quote');
  const targetQuoteId = quoteId || payload.quoteId || '';
  if (payload.quoteId && targetQuoteId !== payload.quoteId) {
    throw new HttpError(403, '该链接只能查看对应的报价单', 'OWNER_QUOTE_SCOPE_FORBIDDEN');
  }
  const status = UNCHECKED_ACK_ACTIONS[body.action];
  if (!status) throw badRequest('请选择「已知悉」或「请门店补检」');
  const note = String(body.note || '').trim().slice(0, 200);
  await prisma.$transaction(async (tx) => {
    const order = await loadOwnerOrder(payload.orderId, payload.storeId, tx, true);
    ownerAccess.assertOwnerOrder(payload, order);
    if (order.deliveredAt || order.cancelledAt) throw conflict('工单已结束，不能再反馈');
    const quote = order.quotes.find((item) => item.id === targetQuoteId);
    if (!quote) throw notFound('报价不存在');
    if (!['sent', 'confirmed'].includes(quote.status)) throw conflict('当前报价不在可反馈状态');
    const items = uncheckedItemsOfQuote(quote, order);
    if (!items.length) throw conflict('本次没有未检查项目，无需回执');
    const existing = quote.uncheckedAck && typeof quote.uncheckedAck === 'object' ? quote.uncheckedAck : null;
    if (existing && existing.status === status && String(existing.note || '') === note) return;
    await tx.repairQuote.update({
      where: { id: quote.id },
      data: {
        uncheckedAck: {
          status,
          note,
          itemCount: items.length,
          at: new Date().toISOString()
        }
      }
    });
    await recordAudit(tx, {
      auth: { storeId: order.storeId, actorName: '车主本人（专属链接）' },
      actorId: null,
      orderId: order.id,
      action: 'quote.unchecked_ack',
      text: status === 'acknowledged'
        ? `车主通过专属链接确认已知悉本次未检查的 ${items.length} 项（未检查不等于正常）${note ? `；车主备注：${note}` : ''}`
        : `车主通过专属链接要求补检本次未检查的 ${items.length} 项${note ? `；车主说明：${note}` : ''}`,
      channel: 'owner_link'
    });
  });
  return getQuote(token, targetQuoteId);
}

const WORK_PHOTO_LABELS = {
  before: '施工前', old_part: '旧件记录', new_part: '新件记录',
  assembly: '装配记录', torque: '扭矩标记', finish: '完工照片',
  work_result: '完工 / 新件标识',
  quality: '检验照片', odometer: '里程表', fuel_level: '油量/电量', dashboard: '里程/油量'
};

function publicPhoto(photo, storeId) {
  return {
    id: photo.id,
    url: storage.displayUrl(photo.url, storeId),
    caption: photo.caption && photo.caption !== '待配文' ? photo.caption : '',
    kind: photo.evidenceKind || '',
    label: WORK_PHOTO_LABELS[photo.evidenceKind] || '现场记录',
    createdAt: photo.createdAt || null
  };
}

function progressFacts(order) {
  const orderView = toOrderView(order);
  const stage = deriveStage(order);
  const confirmedQuotes = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
  // 施工只列维修项目：拆检等检测项不是施工项，与商家端 confirmedRepairLines 同口径。
  const agreedLines = confirmedQuotes.flatMap((quote) => (quote.lines || [])
    .filter((line) => (line.kind || 'repair') === 'repair')
    .filter((line) => lineDecision(line, quote) === 'agree')
    .map((line) => ({ quote, line })));
  const workByLine = new Map((order.repairWorks || []).map((work) => [work.quoteLineId, work]));
  const photosByWork = new Map();
  (order.photos || []).filter((photo) => photo.workId).forEach((photo) => {
    if (!photosByWork.has(photo.workId)) photosByWork.set(photo.workId, []);
    photosByWork.get(photo.workId).push(photo);
  });
  let doneCount = 0;
  const items = agreedLines.map(({ quote, line }) => {
    const work = workByLine.get(line.id);
    const completed = !!(work && work.completedAt);
    const working = !!order.startedAt && !completed && !!work;
    if (completed) doneCount += 1;
    const status = completed ? 'done' : (working ? 'working' : 'waiting');
    const photos = (work ? photosByWork.get(work.id) || [] : [])
      .slice()
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    // 同工位共用的完工照同样展示给车主，并注明来自哪一项，不隐藏证据来源。
    const shared = work ? effectiveFinishPhoto(order.photos || [], sharedWorks(order.repairWorks), work) : null;
    const sharedSource = shared ? (order.repairWorks || []).find((item) => item.id === shared.workId) : null;
    const views = photos.map((photo) => publicPhoto(photo, order.storeId));
    if (shared && !photos.some((photo) => photo.id === shared.id)) {
      const view = publicPhoto(shared, order.storeId);
      view.shared = true;
      view.sharedFrom = sharedSource ? sharedSource.name : '';
      view.label = sharedSource ? `完工照片（与「${sharedSource.name}」共用）` : '完工照片（同工位共用）';
      views.push(view);
    }
    return {
      id: line.id,
      workId: work ? work.id : '',
      name: line.name,
      qty: line.qty,
      unit: line.unit || '',
      fromSupplement: quote.kind === 'supplement',
      status,
      statusLabel: completed ? '已完成' : (working ? '施工中' : '待开工'),
      note: work && work.note || line.evidenceNote || '',
      completedAt: work && work.completedAt || null,
      photos: views
    };
  });

  const supplements = (order.quotes || [])
    .filter((quote) => quote.kind === 'supplement' && quote.status !== 'draft' && quote.status !== 'void')
    .sort((a, b) => (a.version || 0) - (b.version || 0))
    .map((quote, index) => {
      const evidence = [];
      const evidenceIds = new Set();
      (quote.lines || []).forEach((line) => {
        if (line.evidencePhotoId && !evidenceIds.has(line.evidencePhotoId)) {
          const photo = (order.photos || []).find((item) => item.id === line.evidencePhotoId);
          if (photo) {
            evidence.push(publicPhoto(photo, order.storeId));
            evidenceIds.add(line.evidencePhotoId);
          }
        }
      });
      return {
        id: quote.id,
        changeNo: quote.version || index + 1,
        version: quote.version || index + 1,
        status: quote.status,
        statusLabel: { sent: '待车主确认', confirmed: '车主已同意', rejected: '本次不处理' }[quote.status] || quote.status,
        reason: quote.changeReason || '',
        reasonMissing: !quote.changeReason,
        rejectionReason: quote.rejectionReason || '',
        issuedAt: quote.issuedAt || quote.createdAt,
        confirmedAt: quote.confirmedAt || null,
        total: quote.totalCents,
        canDecide: quote.status === 'sent' && !order.deliveredAt && !order.report && !order.cancelledAt,
        lines: (quote.lines || []).map((line) => publicLine(line, quote, order)),
        evidence
      };
    });

  // 车主进度与商家总览同口径：每个节点带具体内容，报价明细不只留在报价页。
  const mainSource = confirmedMainQuote(order)
    || (order.quotes || []).filter((quote) => quote.kind !== 'supplement'
      && ['sent', 'confirmed', 'rejected'].includes(quote.status)).slice(-1)[0]
    || null;
  const mainQuote = mainSource ? {
    id: mainSource.id,
    kind: 'main',
    version: mainSource.version || 1,
    status: mainSource.status,
    statusLabel: { sent: '待车主确认', confirmed: '车主已同意', rejected: '车主未接受' }[mainSource.status] || mainSource.status,
    total: mainSource.totalCents,
    issuedAt: mainSource.issuedAt || mainSource.createdAt,
    confirmedAt: mainSource.confirmedAt || null,
    rejectionReason: mainSource.rejectionReason || '',
    lines: (mainSource.lines || []).map((line) => publicLine(line, mainSource, order))
  } : null;

  const qualityChecks = order.qualityChecks && typeof order.qualityChecks === 'object' ? order.qualityChecks : {};
  const qualityProjects = Array.isArray(qualityChecks.projectResults) ? qualityChecks.projectResults : [];
  const finalChecks = order.finalChecks && typeof order.finalChecks === 'object' ? order.finalChecks : null;
  const hasQuality = !!(order.qualityStatus || order.qualityCheckedAt || order.completionDeclaredAt || qualityProjects.length);
  const quality = hasQuality ? {
    status: order.qualityStatus || '',
    note: order.qualityNote || '',
    declaredAt: order.completionDeclaredAt || null,
    inspector: order.completionInspector || '',
    projectResults: qualityProjects.map((project) => ({
      name: project.name || '',
      result: project.result || '',
      resultLabel: project.result === 'passed' ? '检验正常' : (project.result === 'issue' ? '检验存在异常' : '未执行或无法判断'),
      note: project.note || ''
    })),
    checks: ['function', 'safety', 'leak'].map((key) => {
      const saved = qualityChecks[key];
      return {
        key,
        label: { function: '功能与路试验证', safety: '安全部位复紧', leak: '油液与渗漏检查' }[key],
        resultLabel: saved ? (saved.result === 'na' ? '不适用' : '检验正常') : '未记录',
        note: saved ? saved.note || '' : ''
      };
    }),
    finalChecks: finalChecks ? (() => {
      const projects = (Array.isArray(finalChecks.projects) ? finalChecks.projects : [])
        .map((project) => ({ name: project.name || '', checked: !!project.checked }));
      // 项目制工单的扭矩复紧已并入项目逐项检验，固定项只属于历史标准单，与完工详情页同口径。
      const itemKeys = finalChecks.mode === 'projects' ? ['roadTest'] : Object.keys(FINAL_CHECK_LABELS);
      return {
        projects,
        items: itemKeys.map((key) => ({ key, label: FINAL_CHECK_LABELS[key], checked: !!finalChecks[key] }))
      };
    })() : null,
    roadTestResult: order.roadTestResult || '',
    roadTestDistanceKm: order.roadTestDistanceKm === null || order.roadTestDistanceKm === undefined
      ? null : Number(order.roadTestDistanceKm)
  } : null;
  const delivery = order.report ? {
    finalMileage: Number(order.report.finalMileage) || 0,
    fuelLevel: order.report.fuelLevel || '',
    warrantyNote: order.report.warrantyNote || '',
    unprocessed: order.report.unprocessed || '',
    oldParts: order.report.oldParts || '',
    note: order.report.note || ''
  } : null;

  const teardownAuthorizations = order.diagnosticAuthorizations || [];
  const teardownAuthorized = teardownDomain.authorizedItems(order.teardownItems || [], teardownAuthorizations);
  const teardownMissing = teardownDomain.missingResultItems(order.teardownItems || [], teardownAuthorizations);
  const teardownReportLatest = (order.teardownReports || [])[0] || null;
  const teardownActive = teardownDomain.teardownScopeSummary(order).authorized > 0
    || teardownAuthorizations.some((item) => item.kind === 'disassembly' && item.status === 'confirmed');
  const teardownDone = !teardownMissing.length && teardownAuthorized.length > 0;

  const nodes = [
    { key: 'confirmed', label: '报价已确认', at: confirmedQuotes[0] && confirmedQuotes[0].confirmedAt || null, done: confirmedQuotes.some((quote) => !!quote.confirmedAt) },
    // 拆检优先于正式维修：报价确认后先拆检、出报告，二次报价确认后再回到施工。
    ...(teardownActive ? [{
      key: 'teardown',
      label: '拆检',
      at: teardownReportLatest && teardownReportLatest.publishedAt || null,
      done: teardownDone,
      active: !teardownDone && !order.startedAt,
      detail: teardownAuthorized.length
        ? `${teardownAuthorized.length - teardownMissing.length}/${teardownAuthorized.length} 部位已记录`
        : '待登记拆检部位'
    }] : []),
    { key: 'started', label: '开始施工', at: order.startedAt || null, done: !!order.startedAt },
    { key: 'repair', label: '逐项施工与留证', at: doneCount ? (order.repairWorks || []).filter((work) => work.completedAt).slice(-1)[0]?.completedAt : null, done: doneCount > 0, detail: `${doneCount}/${items.length} 项完成` },
    { key: 'completion', label: '竣工检验', at: order.qualityCheckedAt || order.completionDeclaredAt || null, done: order.qualityStatus === 'passed' && completionDeclared(order), active: order.qualityStatus === 'pending' || order.qualityStatus === 'rework' || (order.qualityStatus === 'passed' && !completionDeclared(order)), status: order.qualityStatus || '' },
    { key: 'settled', label: '费用结清', at: order.settlement && order.settlement.settledAt || null, done: !!(order.settlement && order.settlement.status === 'settled') },
    { key: 'delivered', label: '已交车', at: order.deliveredAt || null, done: !!order.deliveredAt }
  ];
  return {
    orderId: order.id,
    plate: order.plateNumber,
    vehicle: `${order.vehicle.brand || ''} ${order.vehicle.model || ''}`.trim(),
    storeName: order.store?.name || '',
    stage,
    workflowLabel: orderView.workflowLabel,
    assignedToName: order.assignedTo?.name || '',
    startedAt: order.startedAt || null,
    repairCompletedAt: order.repairCompletedAt || null,
    qualityStatus: order.qualityStatus || '',
    reworkReason: order.qualityStatus === 'rework' ? (order.reworkReason || '竣工检验未通过，门店正在返工处理') : '',
    expectedDeliveryAt: order.expectedDeliveryAt || null,
    totalItems: items.length,
    doneCount,
    workingCount: items.filter((item) => item.status === 'working').length,
    items,
    supplements,
    mainQuote,
    quality,
    delivery,
    pendingSupplement: supplements.filter((quote) => quote.canDecide).slice(-1)[0] || null,
    nodes,
    canDecideSupplement: supplements.some((quote) => quote.canDecide),
    // 增项确认与拆检报告同屏：车主一次看清拆检发现与二次报价再决定。
    teardownReport: teardown.getReportForOwner(order),
    teardownPending: teardownPending(order),
    // 结算明细随进度同步给车主，不再只等门店单独分享结算单。
    settlement: order.settlement ? settlementFacts(order) : null,
    latestReportAvailable: !!order.report
  };
}

async function getProgress(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'progress');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  return progressFacts(order);
}

async function decideProgressSupplement(token, quoteId, body) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'progress');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  if (order.deliveredAt || order.report || order.cancelledAt) throw conflict('工单已结束，不能再修改增项决定');
  const quote = order.quotes.find((item) => item.id === quoteId && item.kind === 'supplement');
  if (!quote) throw notFound('增项单不存在');
  if (body.action === 'reject') {
    const reason = String(body.reason || '').trim().slice(0, 500);
    await quotes.rejectQuote(order.id, quote.id, reason || '车主本次暂不处理该增项', ownerAuth(order), { channel: 'owner_link' });
  } else if (body.action === 'confirm') {
    await quotes.confirmQuoteById(order.id, quote.id, ownerAuth(order), {
      channel: 'owner_link',
      decisions: body.decisions
    });
  } else {
    throw badRequest('请选择同意增项或暂不处理');
  }
  return getProgress(token);
}

function completionFacts(order) {
  const view = toOrderView(order);
  const declared = completionDeclared(order);
  const definitions = completionCheckDefinitions(order);
  const savedProjects = order.finalChecks && Array.isArray(order.finalChecks.projects)
    ? order.finalChecks.projects : [];
  const qualityResults = order.qualityChecks && Array.isArray(order.qualityChecks.projectResults)
    ? order.qualityChecks.projectResults : [];
  const checks = definitions.mode === 'projects'
    ? definitions.projects.map((project) => {
      const saved = savedProjects.find((item) => item.quoteLineId === project.quoteLineId);
      const quality = qualityResults.find((item) => item.quoteLineId === project.quoteLineId);
      const passed = quality ? quality.result === 'passed' : declared && !!(saved && saved.checked);
      return {
        key: 'project_' + project.quoteLineId,
        quoteLineId: project.quoteLineId,
        label: project.name,
        methodLabel: project.methodLabel,
        hint: project.hint,
        passed,
        value: quality
          ? (quality.result === 'passed' ? '检验正常' : (quality.result === 'issue' ? '存在异常' : '未执行 / 无法判断'))
          : (passed ? '已逐项确认（历史记录）' : '未记录'),
        note: quality && quality.note || ''
      };
    }).concat([
      {
        key: 'roadTest',
        label: '实际路试',
        passed: declared && !!(order.finalChecks && order.finalChecks.roadTest),
        value: declared && order.finalChecks && order.finalChecks.roadTest ? '已路试' : '未路试 / 未记录'
      }
    ])
    : Object.entries(FINAL_CHECK_LABELS).map(([key, label]) => ({
      key,
      label,
      passed: declared && !!(order.finalChecks && order.finalChecks[key]),
      value: declared && order.finalChecks && order.finalChecks[key] ? '已确认' : '未记录'
    }));
  const qualityChecks = ['function', 'safety', 'leak'].map((key) => {
    const saved = order.qualityChecks && order.qualityChecks[key];
    return {
      key,
      label: { function: '功能与路试验证', safety: '安全部位复紧', leak: '油液与渗漏检查' }[key],
      result: saved ? (saved.result === 'na' ? 'na' : 'passed') : '',
      resultLabel: saved ? (saved.result === 'na' ? '不适用（已说明）' : '检验正常') : '未记录',
      note: saved && saved.note || ''
    };
  });
  const photos = (order.qualityStatus === 'passed' ? (order.photos || []) : [])
    .filter((photo) => photo.stage === 'quality' || (declared && photo.stage === 'completion'))
    .map((photo) => ({
      id: photo.id,
      url: storage.displayUrl(photo.url, order.storeId),
      label: photo.evidenceKind === 'certificate' ? '合格证留档' : (photo.evidenceKind === 'quality' ? '检验照片' : '竣工记录'),
      createdAt: photo.createdAt || null
    }));
  const completedWorks = (order.repairWorks || []).filter((work) => work.completedAt);
  return {
    orderId: order.id,
    plate: order.plateNumber,
    vehicle: `${order.vehicle.brand || ''} ${order.vehicle.model || ''}`.trim(),
    storeName: order.store?.name || '',
    workflowLabel: view.workflowLabel,
    stage: deriveStage(order),
    declared,
    status: declared
      ? 'declared'
      : (order.deliveredAt ? 'historical_missing' : (order.qualityStatus === 'passed' ? 'pending_declaration' : (order.qualityStatus === 'rework' ? 'rework' : 'pending_quality'))),
    statusLabel: declared
      ? '竣工检验已留档'
      : (order.deliveredAt
        ? '该历史交车工单未留存新版竣工声明'
        : (order.qualityStatus === 'passed' ? '竣工检验已通过，待门店完成竣工声明' : (order.qualityStatus === 'rework' ? '返工处理中' : '施工与竣工检验尚未完成'))),
    repairCompletedAt: order.repairCompletedAt || null,
    qualityStatus: order.qualityStatus || '',
    qualityCheckedAt: order.qualityStatus === 'passed' ? (order.qualityCheckedAt || null) : null,
    qualityNote: order.qualityNote || '',
    qualityChecks,
    reworkReason: order.qualityStatus === 'rework' ? (order.reworkReason || '') : '',
    checkMode: definitions.mode,
    checks,
    totalCount: checks.length,
    passCount: checks.filter((item) => item.passed).length,
    roadTest: {
      distanceKm: order.roadTestDistanceKm === undefined ? null : order.roadTestDistanceKm,
      result: order.roadTestResult || ''
    },
    inspector: order.completionInspector || '',
    declaredAt: order.completionDeclaredAt || null,
    certificate: {
      issued: order.certificateIssued === null || order.certificateIssued === undefined ? null : !!order.certificateIssued,
      no: order.certificateNo || '',
      note: order.certificateNote || '',
      issuedAt: order.certificateIssuedAt || null,
      photoUrl: view.finalInspection.certificatePhotoUrl
    },
    completedWorkCount: completedWorks.length,
    photos
  };
}

async function getCompletion(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'completion');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  return completionFacts(order);
}

const PAYMENT_METHOD_LABELS = {
  wechat: '微信支付', alipay: '支付宝', cash: '现金', card: '银行卡', other: '其他方式'
};
const PART_SOURCE_LABELS = { store: '门店提供', customer: '车主自带', other: '其他来源' };

function settlementFacts(order) {
  const amounts = settlementAmounts(order);
  const settlement = order.settlement || null;
  const quoteTotal = settlement && settlement.quoteTotalCents !== undefined && settlement.quoteTotalCents !== null
    ? Number(settlement.quoteTotalCents) || 0
    : amounts.quoteTotal;
  const workflow = workflowOf(order);
  const confirmedQuotes = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
  const billableQuotes = [confirmedMainQuote(order), ...confirmedSupplements(order)].filter(Boolean);
  // 仅诊断/拆检结束时，即使此前确认过维修方案，也不能把未施工维修项目带入应付。
  const agreedEntries = amounts.diagnosisOnly ? [] : billableQuotes.flatMap((quote) => (quote.lines || [])
    .filter((line) => lineDecision(line, quote) === 'agree')
    .map((line) => ({ quote, line })));
  const workByLine = new Map((order.repairWorks || []).map((work) => [work.quoteLineId, work]));
  const items = agreedEntries.map(({ quote, line }) => {
    const work = workByLine.get(line.id);
    return {
      id: line.id,
      name: line.kind === 'inspection' ? '深度诊断/拆检费' : line.name,
      kind: line.kind || 'repair',
      qty: line.qty,
      unit: line.unit || '',
      price: line.priceCents,
      amount: lineAmountCents(line.qty, line.priceCents),
      fromSupplement: quote.kind === 'supplement',
      partSource: line.supplyType === 'parts' ? (PART_SOURCE_LABELS[line.partSource] || line.partSource || '') : '',
      partBrand: line.partBrand || '',
      partModel: line.partModel || '',
      warranty: line.warranty || '',
      feeSplit: [line.partsFeeCents, line.laborFeeCents, line.otherFeeCents].some((value) => value !== null && value !== undefined)
        ? { partsFee: line.partsFeeCents || 0, laborFee: line.laborFeeCents || 0, otherFee: line.otherFeeCents || 0 }
        : null,
      completed: !!(work && work.completedAt),
      completedAt: work && work.completedAt || null
    };
  });
  if (amounts.diagnosisOnly && !items.some((item) => item.kind === 'inspection')) {
    const basis = diagnosisFeeBasis(
      order,
      settlement?.diagnosticAuthorizationId || '',
      settlement?.diagnosisQuoteId || '',
      settlement?.diagnosisQuoteLineId || ''
    );
    if (basis.source === 'quote') {
      const { quote, line } = basis;
      items.push({
        id: line.id,
        name: line.name || '深度诊断/拆检费',
        kind: 'inspection',
        qty: line.qty,
        price: line.priceCents,
        amount: basis.amountCents,
        fromSupplement: quote.kind === 'supplement',
        partSource: '', partBrand: '', partModel: '', warranty: '',
        completed: true, completedAt: quote.confirmedAt || null,
        feeTerms: line.feeTerms || '',
        confirmationSource: 'quote',
        quoteId: quote.id
      });
    } else if (basis.authorization) {
      const authorization = basis.authorization;
      items.push({
        id: authorization.id,
        name: authorization.kind === 'disassembly' ? '拆检费' : '深度诊断费',
        kind: 'inspection',
        qty: 1,
        price: authorization.amountCents,
        amount: authorization.amountCents,
        fromSupplement: false,
        partSource: '', partBrand: '', partModel: '', warranty: '',
        completed: true, completedAt: authorization.confirmedAt || null,
        feeTerms: authorization.feeTerms || '',
        confirmationSource: 'authorization'
      });
    }
  }
  const supplementTotal = amounts.diagnosisOnly ? 0 : amounts.supplementTotal;
  const mainItemsTotal = agreedEntries
    .filter(({ quote, line }) => quote.kind !== 'supplement' && line.kind !== 'inspection')
    .reduce((sum, { line }) => sum + lineAmountCents(line.qty, line.priceCents), 0);
  const inspectionFeeTotal = amounts.diagnosisOnly
    ? amounts.quoteTotal
    : agreedEntries
      .filter(({ line }) => line.kind === 'inspection')
      .reduce((sum, { line }) => sum + lineAmountCents(line.qty, line.priceCents), 0);
  const feeGroups = [
    {
      key: 'main',
      label: '维修项目综合费用',
      hint: '配件、工时等按报价行合并，未拆分',
      amount: mainItemsTotal
    },
    {
      key: 'supplement',
      label: '已同意增项',
      hint: '仅计入您已同意的增项',
      amount: supplementTotal
    },
    {
      key: 'inspection',
      label: '深度诊断/拆检费',
      hint: amounts.diagnosisOnly ? '按事前确认的授权费用结算' : '按事前授权并确认的金额',
      amount: inspectionFeeTotal
    }
  ].filter((group) => group.amount > 0);
  const itemBasedTotal = mainItemsTotal + supplementTotal + inspectionFeeTotal;
  const unitemizedTotal = quoteTotal - itemBasedTotal;
  if (unitemizedTotal > 0) {
    feeGroups.push({
      key: 'other_confirmed',
      label: '其他已确认费用',
      hint: '历史单据未保留逐项明细，以门店结算单为准',
      amount: unitemizedTotal
    });
  } else if (unitemizedTotal < 0) {
    feeGroups.push({
      key: 'reconciliation',
      label: '结算核对差额',
      hint: '逐项汇总与结算单存在差额，请与门店核对；应收以门店结算单为准',
      amount: unitemizedTotal
    });
  }
  feeGroups.push(
    {
      key: 'inspection_discount',
      label: '诊断费抵扣 / 免收',
      hint: '',
      amount: -amounts.inspectionDiscount
    },
    {
      key: 'other_discount',
      label: '其他减免',
      hint: '',
      amount: -amounts.otherDiscount
    }
  );
  const visibleFeeGroups = feeGroups.filter((group) => group.amount !== 0);

  const unprocessed = [];
  const addUnprocessed = (quote, line, statusLabel) => {
    const decision = lineDecision(line, quote);
    unprocessed.push({
      id: line.id,
      name: line.kind === 'inspection' ? '深度诊断/拆检费' : line.name,
      decision,
      statusLabel,
      reason: line.decisionNote || quote.rejectionReason || '',
      fromSupplement: quote.kind === 'supplement'
    });
  };
  if (!amounts.diagnosisOnly) confirmedQuotes.forEach((quote) => {
    (quote.lines || []).forEach((line) => {
      const decision = lineDecision(line, quote);
      if (decision === 'defer') addUnprocessed(quote, line, '本次暂缓，不计费');
      if (decision === 'reject') addUnprocessed(quote, line, '本次不做，不计费');
    });
  });
  const confirmedMain = !!confirmedMainQuote(order);
  (order.quotes || []).filter((quote) => quote.status === 'rejected').forEach((quote) => {
    if (amounts.diagnosisOnly) return;
    if (quote.kind !== 'supplement' && confirmedMain) return;
    (quote.lines || []).forEach((line) => addUnprocessed(
      quote,
      line,
      quote.kind === 'supplement' ? '增项未接受，不计费' : '报价未接受，不计费'
    ));
  });
  const pendingItems = amounts.diagnosisOnly ? [] : (order.quotes || [])
    .filter((quote) => quote.status === 'sent')
    .flatMap((quote) => (quote.lines || []).map((line) => ({
      id: line.id,
      name: line.name,
      qty: line.qty,
      unit: line.unit || '',
      amount: lineAmountCents(line.qty, line.priceCents),
      fromSupplement: quote.kind === 'supplement'
    })));
  const paymentMethod = settlement ? settlement.paymentMethod || '' : '';
  return {
    orderId: order.id,
    plate: order.plateNumber,
    vehicle: `${order.vehicle.brand || ''} ${order.vehicle.model || ''}`.trim(),
    storeName: order.store?.name || '',
    storeAddress: order.store?.address || '',
    storePhone: order.store?.phone || '',
    stage: deriveStage(order),
    workflowLabel: workflow.label,
    diagnosisOnly: !!amounts.diagnosisOnly,
    settlementStatus: amounts.settled ? 'settled' : (settlement ? 'pending' : 'not_created'),
    settlementStatusLabel: amounts.settled ? '门店已确认结清' : (settlement ? '待门店核对收款' : '结算单待生成'),
    amounts: {
      quoteTotal,
      mainItemsTotal,
      supplementTotal,
      inspectionFeeTotal,
      inspectionDiscount: amounts.inspectionDiscount,
      otherDiscount: amounts.otherDiscount,
      discountTotal: amounts.inspectionDiscount + amounts.otherDiscount,
      due: amounts.due,
      paid: amounts.paid,
      settled: amounts.settled
    },
    feeGroups: visibleFeeGroups,
    items,
    unprocessed,
    pendingItems,
    payment: settlement ? {
      method: paymentMethod,
      methodLabel: PAYMENT_METHOD_LABELS[paymentMethod] || paymentMethod || '',
      status: settlement.status,
      settledAt: settlement.settledAt || null,
      receivedByName: settlement.receivedByName || '',
      differenceReason: settlement.differenceReason || '',
      discountReason: settlement.discountReason || ''
    } : null,
    notifiedAt: settlement && settlement.ownerPaymentNotifiedAt || null,
    notifiedNote: settlement && settlement.ownerPaymentNote || '',
    canNotify: !!settlement && settlement.status !== 'settled' && !settlement.ownerPaymentNotifiedAt,
    directCollection: {
      title: '费用由门店直接收取',
      body: '平台不代收、不经手维修款。请在门店前台通过微信、支付宝、现金或银行卡付款，发票与退款由门店办理。'
    }
  };
}

async function getSettlement(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'settlement');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  return settlementFacts(order);
}

async function notifyOwnerPayment(token, body) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'settlement');
  const note = String(body.note || '').trim();
  if (note.length > 200) throw badRequest('付款备注不能超过 200 个字');
  await prisma.$transaction(async (tx) => {
    const order = await loadOwnerOrder(payload.orderId, payload.storeId, tx, true);
    ownerAccess.assertOwnerOrder(payload, order);
    const settlement = order.settlement;
    if (!settlement) throw conflict('结算单尚未生成，请联系门店核对');
    if (settlement.status === 'settled') throw conflict('门店已确认结清，无需重复告知');
    if (settlement.ownerPaymentNotifiedAt) return;
    await tx.settlement.update({
      where: { id: settlement.id },
      data: { ownerPaymentNotifiedAt: new Date(), ownerPaymentNote: note }
    });
    await recordAudit(tx, {
      auth: { storeId: order.storeId, actorName: '车主本人（专属链接）' },
      actorId: null,
      orderId: order.id,
      action: 'settlement.owner_paid_notice',
      text: `车主通过专属链接告知已在门店付款，请门店核对收款；未修改实收金额与结清状态${note ? `；车主备注：${note}` : ''}`,
      channel: 'owner_link'
    });
  });
  return getSettlement(token);
}

function reportFacts(order) {
  const report = order.report;
  if (!report) return null;
  const amounts = settlementAmounts(order);
  const feeDetail = settlementFacts(order);
  const confirmedQuotes = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
  const agreedLines = confirmedQuotes.flatMap((quote) => (quote.lines || [])
    .filter((line) => lineDecision(line, quote) === 'agree'));
  const agreedRepairIds = new Set(agreedLines
    .filter((line) => (line.kind || 'repair') === 'repair')
    .map((line) => line.id));
  const completed = (order.repairWorks || [])
    .filter((work) => work.completedAt && agreedRepairIds.has(work.quoteLineId))
    .map((work) => ({
      id: work.id,
      name: work.name,
      note: work.note || '',
      completedAt: work.completedAt
    }));
  const decisions = confirmedQuotes.flatMap((quote) => (quote.lines || [])
    .filter((line) => lineDecision(line, quote) !== 'agree')
    .map((line) => ({
      id: line.id,
      name: line.name,
      decision: lineDecision(line, quote),
      reason: line.decisionNote || '',
      source: '报价决定'
    })));
  const observations = (order.inspectionItems || [])
    .filter((item) => item.result === 'abnormal' && item.handling === 'observe')
    .map((item) => ({
      id: item.id,
      name: item.name,
      decision: 'observe',
      reason: item.note || '',
      source: '暂时不用管'
    }));
  const rejected = (order.quotes || [])
    .filter((quote) => quote.status === 'rejected')
    .flatMap((quote) => (quote.lines || []).map((line) => ({
      id: line.id,
      name: line.name,
      decision: 'reject',
      reason: quote.rejectionReason || line.decisionNote || '',
      source: quote.kind === 'supplement' ? '未接受的增项' : '未接受报价'
    })));
  const unseen = new Set();
  const unprocessed = [...decisions, ...observations, ...rejected].filter((item) => {
    const key = `${item.id}|${item.source}`;
    if (unseen.has(key)) return false;
    unseen.add(key);
    return true;
  });
  const deliveryPhotos = (order.photos || [])
    .filter((photo) => photo.stage === 'delivery' && photo.evidenceKind === 'delivery')
    .map((photo) => ({
      id: photo.id,
      url: storage.displayUrl(photo.url, order.storeId),
      caption: photo.caption || ''
    }));
  return {
    id: report.id,
    deliveredAt: report.deliveredAt || order.deliveredAt,
    recordedByName: report.recordedByName || '',
    oldParts: report.oldParts || '',
    cleaned: !!report.cleaned,
    cleaningDone: !!report.cleaningDone,
    finalMileage: report.finalMileage || order.intakeMileage || 0,
    intakeMileage: order.intakeMileage || 0,
    fuelLevel: report.fuelLevel || '',
    warrantyNote: report.warrantyNote || '',
    note: report.note || '',
    sections: [
      { key: 'completed', title: '已完成与验证', body: report.completedItems || '', missing: !report.completedItems },
      { key: 'quality', title: '竣工检验与质量记录', body: report.reworkQuality || '', missing: !report.reworkQuality },
      { key: 'unprocessed', title: '本次未处理与未检查项', body: report.unprocessed || '', missing: !report.unprocessed },
      { key: 'warranty', title: '质保与后续建议', body: report.warrantyNote || '', missing: !report.warrantyNote },
      { key: 'settlement', title: '费用与结算说明', body: report.settlementNote || '', missing: !report.settlementNote }
    ],
    completed,
    unprocessed,
    // 交车报告的费用明细与结算单同口径：逐项金额与分组汇总都同步给车主。
    feeItems: feeDetail.items,
    feeGroups: feeDetail.feeGroups,
    amounts: {
      quoteTotal: amounts.quoteTotal,
      inspectionDiscount: amounts.inspectionDiscount,
      otherDiscount: amounts.otherDiscount,
      due: amounts.due,
      paid: amounts.paid,
      settled: amounts.settled,
      diagnosisOnly: amounts.diagnosisOnly
    },
    settlement: order.settlement ? {
      kind: order.settlement.kind,
      paymentMethod: order.settlement.paymentMethod || '',
      settledAt: order.settlement.settledAt || null,
      discountReason: order.settlement.discountReason || ''
    } : null,
    ownerConfirmed: !!report.ownerConfirmed,
    // 签名字段只用于展示取消手写签名前的历史记录；新确认不再要求或生成签名图片。
    ownerSignatureUrl: report.ownerSignatureUrl
      ? storage.displayUrl(report.ownerSignatureUrl, order.storeId)
      : '',
    ownerSignedAt: report.ownerSignedAt || null,
    ownerSignName: report.ownerSignName || '',
    canConfirm: !report.ownerSignedAt && !!order.deliveredAt && amounts.settled,
    canSign: !report.ownerSignedAt && !!order.deliveredAt && amounts.settled,
    deliveryPhotos
  };
}

async function getReport(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'report');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  if (!order.report) {
    return {
      orderId: order.id,
      plate: order.plateNumber,
      vehicle: `${order.vehicle.brand || ''} ${order.vehicle.model || ''}`.trim(),
      storeName: order.store?.name || '',
      status: 'pending',
      workflowLabel: toOrderView(order).workflowLabel,
      report: null
    };
  }
  return {
    orderId: order.id,
    plate: order.plateNumber,
    vehicle: `${order.vehicle.brand || ''} ${order.vehicle.model || ''}`.trim(),
    storeName: order.store?.name || '',
    status: 'ready',
    workflowLabel: toOrderView(order).workflowLabel,
    report: reportFacts(order)
  };
}

async function confirmOwnerReport(token, body = {}) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'report');
  const order = await loadOwnerOrder(payload.orderId, payload.storeId, undefined, false);
  ownerAccess.assertOwnerOrder(payload, order);
  if (!order.report) throw conflict('交车报告尚未生成');
  if (order.report.ownerSignedAt) return getReport(token);
  if (!order.deliveredAt || !order.settlement || order.settlement.status !== 'settled') {
    throw conflict('车辆交付且费用结清后才能确认');
  }
  const confirmed = body.confirmed === true || body.confirmed === 'true';
  if (!confirmed) throw badRequest('请先阅读并确认交车内容');
  const name = String(body.name || '车主').trim().slice(0, 40) || '车主';

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM DeliveryReport WHERE orderId = ${order.id} FOR UPDATE`;
    const current = await tx.deliveryReport.findUnique({ where: { orderId: order.id } });
    if (!current) throw conflict('交车报告不存在');
    if (current.ownerSignedAt) return;
    await tx.deliveryReport.update({
      where: { id: current.id },
      data: {
        ownerConfirmed: true,
        ownerSignedAt: new Date(),
        ownerSignName: name
        // 不写 ownerSignatureUrl；既有历史签名图保持不变。
      }
    });
    await recordAudit(tx, {
      auth: { storeId: order.storeId, actorName: `${name}（车主专属链接）` },
      actorId: null,
      orderId: order.id,
      action: 'delivery.owner_confirmed',
      text: '车主通过专属链接逐项核对费用、施工、未处理项目和质保说明后，最终确认交车',
      channel: 'owner_link'
    });
  });
  return getReport(token);
}

// 兼容仍在使用 /report/sign 的已发布小程序；不再要求上传签名图片。
async function signReport(token, body) {
  return confirmOwnerReport(token, body);
}

module.exports = {
  getIntake,
  confirmIntake,
  intakeFacts,
  diagnosisFacts,
  getDiagnosis,
  confirmDiagnosis,
  packageFacts,
  getPackage,
  confirmPackage,
  getQuote,
  getPrecheckReport,
  getTeardownReport,
  fallbackReportIdForQuote,
  decideQuote,
  ackUnchecked,
  getProgress,
  decideProgressSupplement,
  progressFacts,
  getCompletion,
  completionFacts,
  getSettlement,
  notifyOwnerPayment,
  settlementFacts,
  getReport,
  confirmOwnerReport,
  signReport,
  reportFacts
};
