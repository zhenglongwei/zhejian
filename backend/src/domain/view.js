const { deriveStage } = require('./order-stage');
const { hasIssuedQuote } = require('./rules');
const { workflowOf, settlementAmounts, teardownPending } = require('./workflow');
const storage = require('../services/storage-service');
const { lineDecision, lineAmount, agreedQuoteTotal, quoteDecisionSummary } = require('./owner-decisions');
const { compareConfirmedIntake } = require('./intake-confirmation');
const { adviceHashOf } = require('./precheck-advice');
const { authorizationView } = require('./diagnostic-authorization');
const teardownDomain = require('./teardown');
const { classifyCaseInput, questionForSlug } = require('./case-taxonomy');
const { handlingLabel, scopeLabel, actionLabel } = require('../../../constants/precheck-report');
const { followUpQuoteOf, quoteUncheckedFollowUpView } = require('./unchecked-follow-up');
const { committedPhotos, pendingPhotos } = require('./photo-pending');

function toPhotoListItem(photo, storeId) {
  return {
    id: photo.id,
    // url 是稳定存储值（新上传为 storage://key）；previewUrl 是临时签名地址。
    url: photo.url,
    previewUrl: storage.displayUrl(photo.url, storeId),
    caption: photo.captionStatus === 'pending' && photo.caption !== '' ? '待配文' : (photo.caption || ''),
    captionStatus: photo.captionStatus,
    // 迁移前的老照片无法区分自动/手工来源，先按手工内容保护，避免后续检查项输入覆盖。
    captionSource: photo.captionSource || (photo.caption ? 'manual' : ''),
    stage: photo.stage,
    inspectionItemId: photo.inspectionItemId || '',
    bodyPart: photo.bodyPart || '',
    workId: photo.workId || '',
    evidenceKind: photo.evidenceKind || ''
  };
}

function millis(value) {
  if (!value) return null;
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function mileageText(value) {
  if (!value) return '';
  return `${Number(value).toLocaleString('en-US')} km`;
}

const UNCHECKED_ACK_LABELS = {
  acknowledged: '车主已知悉未检查项目',
  requested: '车主要求补检未检查项目'
};

// 车主对「本次未检查项目」的回执：门店报价页与车主报价页共用同一口径。
function uncheckedAckView(ack) {
  if (!ack || typeof ack !== 'object') return null;
  const status = ack.status === 'requested' ? 'requested' : (ack.status === 'acknowledged' ? 'acknowledged' : '');
  if (!status) return null;
  return {
    status,
    statusLabel: UNCHECKED_ACK_LABELS[status],
    note: String(ack.note || ''),
    itemCount: Number(ack.itemCount) || 0,
    at: ack.at || null
  };
}

function quoteView(quote) {
  if (!quote) return null;
  return {
    id: quote.id,
    type: 'formal',
    kind: quote.kind,
    status: quote.status,
    total: quote.totalCents,
    agreedTotal: agreedQuoteTotal(quote),
    decisionSummary: quoteDecisionSummary(quote),
    version: quote.version,
    changeReason: quote.changeReason || '',
    reason: quote.rejectionReason || '',
    issuedAt: millis(quote.issuedAt),
    confirmedAt: millis(quote.confirmedAt),
    rejectedAt: millis(quote.rejectedAt),
    diagnosticAuthorizationId: quote.diagnosticAuthorizationId || '',
    precheckReportId: quote.precheckReportId || '',
    // 车主对本次未检查项目的回执（已知悉 / 要求补检），门店在报价页可见。
    uncheckedAck: uncheckedAckView(quote.uncheckedAck),
    uncheckedCount: Array.isArray(quote.uncheckedSnapshot) ? quote.uncheckedSnapshot.length : null,
    lines: (quote.lines || []).map((line) => ({
      id: line.id,
      kind: line.kind,
      name: line.name,
      qty: line.qty,
      unit: line.unit || '',
      price: line.priceCents,
      feeTerms: line.feeTerms || '',
      authorizationSnapshot: line.authorizationSnapshot || null,
      proposedScopeSnapshot: line.proposedScopeSnapshot || null,
      includedInspectionParts: Array.isArray(line.includedInspectionParts) ? line.includedInspectionParts : [],
      decision: lineDecision(line, quote),
      rawDecision: line.decision || '',
      decisionNote: line.decisionNote || '',
      decidedAt: millis(line.decidedAt),
      supplyType: line.supplyType || 'service',
      partSource: line.partSource || '',
      partBrand: line.partBrand || '',
      partModel: line.partModel || '',
      partTier: line.partTier || '',
      partBasis: line.partBasis || '',
      warranty: line.warranty || '',
      partsFee: line.partsFeeCents === null || line.partsFeeCents === undefined ? null : line.partsFeeCents,
      laborFee: line.laborFeeCents === null || line.laborFeeCents === undefined ? null : line.laborFeeCents,
      otherFee: line.otherFeeCents === null || line.otherFeeCents === undefined ? null : line.otherFeeCents,
      feeSplitNote: line.feeSplitNote || '',
      feeSplit: [line.partsFeeCents, line.laborFeeCents, line.otherFeeCents].some((value) => value !== null && value !== undefined)
        ? {
            partsFee: line.partsFeeCents || 0,
            laborFee: line.laborFeeCents || 0,
            otherFee: line.otherFeeCents || 0,
            note: line.feeSplitNote || ''
          }
        : null,
      partInfo: {
        supplyType: line.supplyType || 'service',
        partSource: line.partSource || '',
        brand: line.partBrand || '',
        model: line.partModel || '',
        tier: line.partTier || '',
        basis: line.partBasis || '',
        warranty: line.warranty || ''
      },
      evidence: {
        photoId: line.evidencePhotoId || '',
        note: line.evidenceNote || ''
      }
    }))
  };
}

function toOrderView(order) {
  const cases = (order.cases || []).slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const workflow = workflowOf(order);
  const settlement = settlementAmounts(order);
  const quotes = order.quotes;
  const intakeConfirmations = (order.intakeConfirmations || []).slice().sort((a, b) => b.revision - a.revision);
  const latestIntakeConfirmation = intakeConfirmations[0] || null;
  const intakeComparison = latestIntakeConfirmation
    ? compareConfirmedIntake(order, latestIntakeConfirmation.snapshot)
    : null;
  // 未检查清单与补检进度：报价、交车、结算共用同一份口径，不各算一套。
  const uncheckedFollowUpInfo = quoteUncheckedFollowUpView(followUpQuoteOf(order), order);
  // 已获车主授权且记录为异常的拆检结论：与预检异常一起作为报价页可带出的检测发现。
  const teardownFindings = teardownDomain.authorizedItems(order.teardownItems || [], order.diagnosticAuthorizations || [])
    .filter((item) => item.result === 'abnormal')
    .map((item) => ({
      id: item.id,
      source: 'teardown',
      title: item.part || '',
      note: item.finding || '',
      photoId: item.photoId || ''
    }));
  const teardownSummary = teardownDomain.teardownScopeSummary(order);

  return {
    id: order.id,
    vehicleId: order.vehicleId,
    plate: order.plateNumber,
    vin: order.vehicle.vin || '',
    brand: order.vehicle.brand,
    model: order.vehicle.model,
    modelYear: order.vehicle.modelYear || '',
    engineModel: order.vehicle.engineModel || '',
    chassisCode: order.vehicle.chassisCode || '',
    displacement: order.vehicle.displacement || '',
    gearbox: order.vehicle.gearbox || '',
    fuelType: order.vehicle.fuelType || '',
    mileage: mileageText(order.intakeMileage),
    demand: order.ownerRequest,
    stage: deriveStage(order),
    workflowStatus: workflow.status,
    workflowLabel: workflow.label,
    inspectState: order.inspectState,
    precheckCompletedAt: millis(order.precheckCompletedAt),
    precheckCompleted: !!order.precheckCompletedAt,
    precheckMode: order.precheckMode || 'quick',
    precheckSchemaVersion: Number(order.precheckSchemaVersion) || 1,
    quotePath: order.quotePath || '',
    symptomCondition: order.symptomCondition || '',
    aiAssistEnabled: order.aiAssistEnabled !== false,
    liftDone: !!order.liftDone,
    fuelLevel: order.fuelLevel || '',
    belongings: order.belongings || '',
    assignedToId: order.assignedToId || '',
    assignedToName: order.assignedTo ? order.assignedTo.name : '',
    startedAt: millis(order.startedAt),
    repairCompletedAt: millis(order.repairCompletedAt),
    qualityStatus: order.qualityStatus || '',
    qualityNote: order.qualityNote || '',
    qualityChecks: order.qualityChecks || null,
    qualityCheckedAt: millis(order.qualityCheckedAt),
    finalInspection: {
      declared: !!(order.completionDeclaredAt),
      checks: order.finalChecks || null,
      roadTestDistanceKm: order.roadTestDistanceKm === undefined ? null : order.roadTestDistanceKm,
      roadTestResult: order.roadTestResult || '',
      inspector: order.completionInspector || '',
      declaredAt: millis(order.completionDeclaredAt),
      certificateIssued: order.certificateIssued === null || order.certificateIssued === undefined ? null : !!order.certificateIssued,
      certificateNo: order.certificateNo || '',
      certificateNote: order.certificateNote || '',
      certificateIssuedAt: millis(order.certificateIssuedAt),
      certificatePhotoUrl: (() => {
        const photo = (order.photos || []).find((item) => item.id === order.certificatePhotoId);
        return photo ? storage.displayUrl(photo.url, order.storeId) : '';
      })()
    },
    reworkReason: order.reworkReason || '',
    reworkCount: order.reworkCount || 0,
    cancelledAt: millis(order.cancelledAt),
    cancelReason: order.cancelReason || '',
    endType: order.endType || '',
    ownerName: order.ownerName,
    ownerPhone: order.ownerPhone,
    intakeAt: millis(order.createdAt),
    expectedDeliveryAt: millis(order.expectedDeliveryAt),
    deliveredAt: millis(order.deliveredAt),
    intakeLocked: order.intakeLocked,
    ownerIntakeConfirmation: latestIntakeConfirmation ? {
      revision: latestIntakeConfirmation.revision,
      confirmedAt: millis(latestIntakeConfirmation.createdAt),
      confirmedByName: latestIntakeConfirmation.confirmedByName || '',
      hash: latestIntakeConfirmation.snapshotHash,
      changed: !!intakeComparison.changed,
      coreChanged: !!intakeComparison.coreChanged,
      authorizationChanged: !!intakeComparison.authorizationChanged,
      changedPhotoIds: intakeComparison.changedPhotoIds,
      addedPhotoCount: intakeComparison.addedPhotoCount
    } : null,
    recordsLocked: hasIssuedQuote(order),
    deliveredLocked: !!(order.deliveredAt || order.report),
    photos: committedPhotos(order.photos).map((photo) => toPhotoListItem(photo, order.storeId)),
    pendingPhotos: pendingPhotos(order.photos).map((photo) => Object.assign(toPhotoListItem(photo, order.storeId), {
      pendingRef: photo.pendingRef || ''
    })),
    works: (order.repairWorks || []).map((work) => ({
      id: work.id,
      quoteLineId: work.quoteLineId,
      name: work.name,
      qty: work.qty,
      partInfo: work.partInfo || null,
      note: work.note || '',
      oldPartsStatus: work.oldPartsStatus || '',
      oldPartsNote: work.oldPartsNote || '',
      oldPartPhotoIds: Array.isArray(work.oldPartPhotoIds) ? work.oldPartPhotoIds : [],
      station: work.station || '',
      sharedFinishPhotoId: work.sharedFinishPhotoId || '',
      completedAt: millis(work.completedAt),
      completedById: work.completedById || ''
    })),
    inspectionItems: (order.inspectionItems || []).map((item) => ({
      id: item.id,
      name: item.name,
      groupName: item.groupName || '',
      checklistKey: item.checklistKey || '',
      planSource: item.planSource || '',
      planRequired: !!item.planRequired,
      planMethod: item.planMethod || '',
      planGuide: item.planGuide || '',
      planReason: item.planReason || '',
      result: item.result || '',
      handling: item.handling || '',
      handlingLabel: handlingLabel(item.handling),
      measure: item.measure || '',
      action: item.action || '',
      actionLabel: actionLabel(item.action),
      bodyPart: item.bodyPart || '',
      ownerAdvice: item.ownerAdvice || '',
      ownerAdviceStatus: item.ownerAdviceStatus || '',
      ownerAdviceSource: item.ownerAdviceSource || '',
      ownerAdviceNeedsReview: item.ownerAdviceStatus === 'confirmed'
        && item.ownerAdviceHash !== adviceHashOf(item),
      ownerAdviceConfirmedAt: millis(item.ownerAdviceConfirmedAt),
      state: item.state,
      disposition: item.disposition || '',
      photoId: item.photoId || '',
      note: item.note || ''
    })),
    findings: (order.inspectionItems || [])
      .filter((item) => item.state === 'fix' || item.state === 'watch')
      .map((item) => ({
        id: item.id,
        title: item.name,
        severity: item.state === 'fix' ? 'major' : 'minor',
        advice: item.state === 'fix' ? '需处理，已与车主说明' : '建议关注，车主可决定',
        photoId: item.photoId || '',
        note: item.note || ''
      })),
    teardownFindings,
    quotes: quotes.map(quoteView),
    mainQuote: quoteView(quotes.filter((item) => item.kind !== 'supplement').slice(-1)[0]),
    supplements: quotes.filter((item) => item.kind === 'supplement').map(quoteView),
    // 车主回执的未检查项、门店是否已安排补检、按预检补录实时计算的补检进度。
    uncheckedFollowUp: uncheckedFollowUpInfo.followUp,
    uncheckedAckStatus: uncheckedFollowUpInfo.ackStatus,
    uncheckedProgress: uncheckedFollowUpInfo.progress,
    precheckReports: (order.precheckReports || []).map((item) => ({
      id: item.id,
      version: item.version,
      scope: item.scope || 'precheck',
      scopeLabel: scopeLabel(item.scope || 'precheck'),
      publishedAt: millis(item.publishedAt),
      publishedByName: item.publishedByName || '',
      summary: item.summary || null
    })),
    diagnosticAuthorizations: (order.diagnosticAuthorizations || []).map((item) => ({
      ...authorizationView(item),
      confirmedAt: millis(item.confirmedAt),
      createdAt: millis(item.createdAt)
    })),
    teardown: {
      active: teardownSummary.authorized > 0 || teardownPending(order),
      pending: teardownPending(order),
      summary: teardownSummary,
      items: (order.teardownItems || []).map((item) => ({
        id: item.id,
        part: item.part,
        result: item.result || '',
        authorizationId: item.authorizationId || ''
      })),
      reports: (order.teardownReports || []).map((item) => ({
        id: item.id,
        version: item.version,
        publishedAt: millis(item.publishedAt)
      }))
    },
    settlement: order.settlement ? {
      id: order.settlement.id,
      kind: order.settlement.kind,
      diagnosticAuthorizationId: order.settlement.diagnosticAuthorizationId || '',
      diagnosisQuoteId: order.settlement.diagnosisQuoteId || '',
      diagnosisQuoteLineId: order.settlement.diagnosisQuoteLineId || '',
      quoteTotal: order.settlement.quoteTotalCents,
      inspectionDiscount: order.settlement.inspectionDiscountCents,
      otherDiscount: order.settlement.otherDiscountCents,
      discountReason: order.settlement.discountReason || '',
      due: order.settlement.dueCents,
      paid: order.settlement.paidCents,
      paymentMethod: order.settlement.paymentMethod,
      differenceReason: order.settlement.differenceReason || '',
      status: order.settlement.status,
      settledAt: millis(order.settlement.settledAt),
      receivedByName: order.settlement.receivedByName || '',
      ownerPaymentNotifiedAt: millis(order.settlement.ownerPaymentNotifiedAt),
      ownerPaymentNote: order.settlement.ownerPaymentNote || '',
      note: order.settlement.note || ''
    } : null,
    amounts: {
      quoteTotal: settlement.quoteTotal,
      supplementTotal: settlement.supplementTotal,
      inspectionDiscount: settlement.inspectionDiscount,
      otherDiscount: settlement.otherDiscount,
      due: settlement.due,
      paid: settlement.paid,
      settled: settlement.settled,
      diagnosisOnly: settlement.diagnosisOnly
    },
    report: order.report ? {
      id: order.report.id,
      oldParts: order.report.oldParts,
      cleaned: order.report.cleaned,
      cleaningDone: !!order.report.cleaningDone,
      settled: order.report.settled,
      note: order.report.note,
      finalMileage: order.report.finalMileage || 0,
      fuelLevel: order.report.fuelLevel || '',
      pendingConfirmed: !!order.report.pendingConfirmed,
      warrantyConfirmed: !!order.report.warrantyConfirmed,
      ownerConfirmed: !!order.report.ownerConfirmed,
      ownerSignatureUrl: order.report.ownerSignatureUrl
        ? storage.displayUrl(order.report.ownerSignatureUrl, order.storeId)
        : '',
      ownerSignedAt: millis(order.report.ownerSignedAt),
      ownerSignName: order.report.ownerSignName || '',
      warrantyNote: order.report.warrantyNote || '',
      completedItems: order.report.completedItems || '',
      reworkQuality: order.report.reworkQuality || '',
      unprocessed: order.report.unprocessed || '',
      settlementNote: order.report.settlementNote || '',
      aiSectionsUsed: Array.isArray(order.report.aiSectionsUsed) ? order.report.aiSectionsUsed : [],
      recordedByName: order.report.recordedByName || '',
      deliveredAt: millis(order.report.deliveredAt)
    } : null,
    caseDraftId: cases.length ? cases[0].id : null,
    timeline: (order.audits || [])
      .slice()
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
      .map((audit) => ({
        at: millis(audit.createdAt),
        text: audit.text,
        operator: audit.actorName,
        action: audit.action,
        channel: audit.channel
      }))
  };
}

// 列表页（车辆台账、工作台待办）只需要状态、金额与少量配对信息。
// 摘要视图与详情共用 workflowOf / settlementAmounts 同一套口径，但不展开照片、报价行与操作记录，
// 避免一次列表请求把整店工单的详情数据全部传下去。
function quoteSummaryView(quote) {
  if (!quote) return null;
  return {
    id: quote.id,
    kind: quote.kind,
    status: quote.status,
    version: quote.version,
    total: quote.totalCents,
    agreedTotal: agreedQuoteTotal(quote),
    precheckReportId: quote.precheckReportId || '',
    issuedAt: millis(quote.issuedAt),
    confirmedAt: millis(quote.confirmedAt),
    rejectedAt: millis(quote.rejectedAt)
  };
}

function toOrderSummaryView(order) {
  const workflow = workflowOf(order);
  const settlement = settlementAmounts(order);
  const quotes = order.quotes || [];
  const mainQuote = quotes.filter((quote) => quote.kind !== 'supplement').slice(-1)[0] || null;
  const supplements = quotes.filter((quote) => quote.kind === 'supplement');
  const report = order.report || null;
  return {
    id: order.id,
    vehicleId: order.vehicleId,
    plate: order.plateNumber,
    brand: order.vehicle ? order.vehicle.brand : '',
    model: order.vehicle ? order.vehicle.model : '',
    ownerName: order.ownerName,
    mileage: mileageText(order.intakeMileage),
    stage: deriveStage(order),
    workflowStatus: workflow.status,
    workflowLabel: workflow.label,
    precheckCompletedAt: millis(order.precheckCompletedAt),
    precheckCompleted: !!order.precheckCompletedAt,
    intakeAt: millis(order.createdAt),
    expectedDeliveryAt: millis(order.expectedDeliveryAt),
    deliveredAt: millis(order.deliveredAt),
    cancelledAt: millis(order.cancelledAt),
    cancelReason: order.cancelReason || '',
    endType: order.endType || '',
    assignedToId: order.assignedToId || '',
    assignedToName: order.assignedTo ? order.assignedTo.name : '',
    startedAt: millis(order.startedAt),
    repairCompletedAt: millis(order.repairCompletedAt),
    qualityStatus: order.qualityStatus || '',
    reworkReason: order.reworkReason || '',
    hasReport: !!report,
    amounts: settlement,
    // 与详情视图同名同形：已结清按实收、已结束无报价不伪装成待报价。
    settlement: order.settlement ? {
      status: order.settlement.status,
      kind: order.settlement.kind,
      paid: settlement.paid,
      due: settlement.due
    } : null,
    mainQuote: quoteSummaryView(mainQuote),
    supplements: supplements.map(quoteSummaryView),
    // 工作台「发车主确认」需要用报价与报告版本配对，只带配对字段，不展开报价行。
    quotes: quotes.map((quote) => ({
      id: quote.id,
      kind: quote.kind,
      status: quote.status,
      version: quote.version,
      precheckReportId: quote.precheckReportId || ''
    })),
    precheckReports: (order.precheckReports || []).map((item) => ({
      id: item.id,
      version: item.version,
      scope: item.scope || 'precheck',
      scopeLabel: scopeLabel(item.scope || 'precheck'),
      publishedAt: millis(item.publishedAt)
    })),
    photoCount: order.photoCount === undefined || order.photoCount === null
      ? (order.photos || []).length
      : order.photoCount,
    quoteCount: quotes.length
  };
}

// v7 去掉与「结论」重复的「问题概述」段，标题不再混入问题指南问句，费用区分报价合计与应收。
const CASE_SUMMARY_VERSION = 7;
// v3 已包含完整费用与异常汇总，可继续发布；v4 是引用结构增强，不强制历史草稿重写。
const CASE_REQUIRED_SUMMARY_VERSION = 3;
const CASE_QUALITY_THRESHOLD = 70;
const CASE_SECTION_KEYS = ['intake', 'finding', 'quote', 'repair', 'delivery', 'ownerqa', 'faq'];
const CASE_REVIEW_LABELS = Object.freeze({
  unreviewed: '待检测',
  pending: '检测中',
  failed: '检测未通过',
  passed: '检测通过',
  stale: '待重新检测'
});

function caseFindings(order) {
  return ((order && order.inspectionItems) || [])
    .filter((finding) => {
      const result = String(finding.result || '');
      if (result === 'normal' || result === 'na') return false;
      return result === 'abnormal' || finding.state === 'fix' || finding.state === 'watch';
    });
}

function agreedCaseLines(order) {
  const lines = [];
  ((order && order.quotes) || []).forEach((quote) => {
    if (quote.status !== 'confirmed') return;
    (quote.lines || []).forEach((line) => {
      if (lineDecision(line, quote) !== 'agree') return;
      lines.push({ quote, line, kind: quote.kind === 'supplement' ? 'supplement' : 'main' });
    });
  });
  return lines;
}

function caseAmountSummary(order) {
  const agreed = agreedCaseLines(order);
  const quoteTotals = [];
  let mainQuoteCents = 0;
  let supplementCents = 0;
  ((order && order.quotes) || []).forEach((quote) => {
    if (quote.status !== 'confirmed') return;
    const totalCents = agreedQuoteTotal(quote);
    const kind = quote.kind === 'supplement' ? 'supplement' : 'main';
    if (kind === 'supplement') supplementCents += totalCents;
    else mainQuoteCents += totalCents;
    quoteTotals.push({
      quoteId: quote.id || '',
      kind,
      version: quote.version || 1,
      totalCents
    });
  });
  const excluded = { pending: 0, defer: 0, reject: 0, otherQuoteStatus: 0, cents: 0 };
  ((order && order.quotes) || []).forEach((quote) => {
    (quote.lines || []).forEach((line) => {
      const decision = lineDecision(line, quote);
      if (quote.status === 'confirmed' && decision === 'agree') return;
      if (decision === 'defer') excluded.defer += 1;
      else if (decision === 'reject') excluded.reject += 1;
      else if (quote.status === 'confirmed' || decision === 'agree') excluded.pending += 1;
      else excluded.otherQuoteStatus += 1;
      excluded.cents += lineAmount(line);
    });
  });
  return {
    mainQuoteCents,
    supplementCents,
    totalCents: mainQuoteCents + supplementCents,
    agreedItemCount: agreed.length,
    repairItemCount: agreed.filter((entry) => (entry.line.kind || 'repair') === 'repair').length,
    currency: 'CNY',
    scope: 'confirmed_agreed_main_and_supplement',
    quotes: quoteTotals,
    projects: agreed.map(({ quote, line, kind }) => ({
      quoteId: quote.id || '',
      lineId: line.id || '',
      kind,
      name: line.name,
      quoteLineKind: line.kind || 'repair',
      qty: Number(line.qty) || 0,
      unit: line.unit || '',
      priceCents: Number(line.priceCents) || 0,
      amountCents: lineAmount(line),
      supplyType: line.supplyType || 'service',
      partSource: line.partSource || '',
      partBrand: line.partBrand || '',
      partModel: line.partModel || '',
      partTier: line.partTier || '',
      partBasis: line.partBasis || '',
      warranty: line.warranty || '',
      feeSplit: [line.partsFeeCents, line.laborFeeCents, line.otherFeeCents].some((value) => value !== null && value !== undefined)
        ? {
            partsFeeCents: line.partsFeeCents || 0,
            laborFeeCents: line.laborFeeCents || 0,
            otherFeeCents: line.otherFeeCents || 0,
            note: line.feeSplitNote || ''
          }
        : null
    })),
    priceNote: '报价合计，不含没同意的项目。',
    excluded
  };
}

function publicMileageKm(value) {
  const mileage = Number(value);
  if (!Number.isFinite(mileage) || mileage <= 0) return null;
  // 公开只保留约到千公里的车辆使用阶段，避免精确里程成为车辆识别信息。
  return Math.max(1000, Math.round(mileage / 1000) * 1000);
}

function cleanText(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

// 施工时长按开工到完工算；缺任一端就留空，不估算、不用交车时间顶替。
function caseDurationText(order) {
  const started = order && order.startedAt ? new Date(order.startedAt) : null;
  const finished = order && order.repairCompletedAt ? new Date(order.repairCompletedAt) : null;
  if (!started || !finished || Number.isNaN(started.getTime()) || Number.isNaN(finished.getTime())) return '';
  const hours = (finished.getTime() - started.getTime()) / 3600000;
  if (!(hours > 0) || hours > 24 * 30) return '';
  if (hours < 1) return '约 1 小时内';
  if (hours < 10) return `约 ${Math.max(1, Math.round(hours * 2) / 2)} 小时`;
  return `约 ${Math.round(hours)} 小时`;
}

// 施工时间只到月：优先开工，其次完工、交车。
function caseServiceMonthText(order) {
  const raw = order && (order.startedAt || order.repairCompletedAt || order.deliveredAt);
  const date = raw ? new Date(raw) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月`;
}

// 施工过程首行固定格式，公开事实表从这一行取值，保证表格与正文同源。
function caseWorkMetaLine(order) {
  const parts = [];
  const month = caseServiceMonthText(order);
  const duration = caseDurationText(order);
  if (month) parts.push(`施工时间：${month}`);
  if (duration) parts.push(`工期：${duration}`);
  return parts.join('；');
}

const CASE_WORK_META_PATTERN = /施工时间：(\d{4} 年 \d{1,2} 月)(?:；工期：([^；\n]+))?/;

function parseCaseWorkMeta(text) {
  const match = CASE_WORK_META_PATTERN.exec(cleanText(text));
  if (!match) return { serviceMonth: '', durationText: '' };
  return { serviceMonth: match[1], durationText: cleanText(match[2]) };
}

// 公开案例不再由车主 AI 问答自动汇总生成「车主关心的问题」；避免把误判问答带进公开案例。

function caseGeneratedContent(order, payload) {
  const amounts = caseAmountSummary(order);
  const repairLines = agreedCaseLines(order)
    .filter((entry) => (entry.line.kind || 'repair') === 'repair')
    .map((entry) => entry.line);
  const findings = caseFindings(order);
  const firstLine = repairLines[0];
  const vehicle = `${order.vehicle && order.vehicle.brand || ''} ${order.vehicle && order.vehicle.model || ''}`.trim();
  const projectNames = repairLines.map((line) => line.name).filter(Boolean);
  const serviceName = firstLine && firstLine.name || projectNames[0] || '';
  const classification = classifyCaseInput({
    title: projectNames.join('、'),
    symptom: findings.map((finding) => `${finding.name || ''} ${finding.note || ''}`).join(' '),
    solution: projectNames.join('、'),
    serviceName,
    vehicle,
    projects: amounts.projects,
    findings
  });
  const question = questionForSlug(classification.slug);
  const city = cleanText(order.store && order.store.city);
  const mileageKm = publicMileageKm(order.intakeMileage);
  const findingText = findings.map((finding) => {
    const detail = [finding.bodyPart, finding.name].filter(Boolean).join('');
    return `${detail || '异常项'}${finding.note ? `：${finding.note}` : ''}`;
  }).join('\n');
  // 标题按「车型 + 服务项目 + 城市」，不写问题指南的问句。
  const title = [vehicle, projectNames.slice(0, 2).join('、') || '维修记录', city]
    .filter(Boolean).join(' ').slice(0, 60);
  // 故障描述只做转述：现象 + 出现条件 + 里程，不引用车主原话。
  const symptomNames = [...new Set(findings
    .map((finding) => [finding.bodyPart, finding.name].filter(Boolean).join(''))
    .filter(Boolean))];
  const intakeLines = [];
  if (symptomNames.length) intakeLines.push(`现象：${symptomNames.join('、')}`);
  const condition = cleanText(order.symptomCondition);
  if (condition) intakeLines.push(`出现条件：${condition}`);
  if (mileageKm) intakeLines.push(`接车里程：约 ${(mileageKm / 10000).toFixed(1)} 万 km`);
  const intakeBody = intakeLines.join('\n') || '本单没有记录故障现象。';
  const summaryParts = [];
  if (findings[0]) {
    const head = [findings[0].bodyPart, findings[0].name].filter(Boolean).join('');
    summaryParts.push(`${head || '检查'}${findings[0].note ? `：${findings[0].note}` : '有异常'}`);
  }
  if (projectNames.length) summaryParts.push(`处理：${projectNames.slice(0, 4).join('、')}`);
  // 结论只留事实；「车主已确认」这类过程信息由工单流程体现，不写进文案自证。
  const summary = summaryParts.join('；').slice(0, 1800);
  const partTexts = repairLines
    .filter((line) => line.supplyType === 'parts' && (line.partBrand || line.partModel))
    .map((line) => `${line.name}：${[line.partBrand, line.partModel].filter(Boolean).join(' / ')}`);
  const workTexts = (order.repairWorks || [])
    .filter((work) => work.completedAt)
    .map((work) => {
      const note = String(work.note || '').trim();
      const automatic = note === `已按确认项目完成：${work.name}` ? '（自动汇总）' : '';
      return `${work.name}：${note || '已完成'}${automatic}`;
    });
  const oldPartsLabels = { take: '车主带走', keep: '门店留存', not_applicable: '无旧件 / 不适用' };
  const oldPartsTexts = (order.repairWorks || [])
    .filter((work) => work.completedAt && oldPartsLabels[work.oldPartsStatus])
    .map((work) => `${work.name}旧件去向：${oldPartsLabels[work.oldPartsStatus]}`);
  const qualityProjectResults = order.qualityChecks && Array.isArray(order.qualityChecks.projectResults)
    ? order.qualityChecks.projectResults : [];
  const verificationTexts = qualityProjectResults.map((project) => {
    const result = project.result === 'passed'
      ? '竣工检验通过'
      : (project.result === 'issue' ? '竣工检验发现异常' : '没有做竣工检验');
    return `${project.name}：${result}${project.note ? `；记录：${project.note}` : ''}`;
  });
  if (!verificationTexts.length && order.finalChecks && Array.isArray(order.finalChecks.projects)) {
    // 历史竣工单只保留当时的逐项勾选，不推断具体测量或故障件结论。
    order.finalChecks.projects.forEach((project) => {
      verificationTexts.push(`${project.name}：${project.checked ? '已完成竣工检验（历史记录）' : '未记录竣工检验'}`);
    });
  }
  const solution = projectNames.join('、') || '施工内容待补充';
  const yuan = (cents) => (Number(cents || 0) / 100).toFixed(2);
  // 费用只列清单：项目 + 金额，合计一行；有减免时再补减免和应收，不写解释性长句。
  const projectTexts = amounts.projects
    .map((project) => `${project.name}${project.kind === 'supplement' ? '（增项）' : ''} ${yuan(project.amountCents)} 元`);
  const settlement = settlementAmounts(order);
  const settlementTexts = [];
  if (order.settlement && (settlement.inspectionDiscount || settlement.otherDiscount)) {
    if (settlement.inspectionDiscount) settlementTexts.push(`检测减免 ${yuan(settlement.inspectionDiscount)} 元`);
    if (settlement.otherDiscount) settlementTexts.push(`其他减免 ${yuan(settlement.otherDiscount)} 元`);
  }
  if (order.settlement && settlement.due !== amounts.totalCents) {
    settlementTexts.push(`应收 ${yuan(settlement.due)} 元`);
  }
  const quoteBody = [
    ...projectTexts,
    `报价合计 ${yuan(amounts.totalCents)} 元`,
    ...settlementTexts
  ].concat(partTexts).join('\n');
  const warrantyLines = repairLines
    .filter((line) => String(line.warranty || '').trim())
    .map((line) => `${line.name}：${String(line.warranty).trim()}`);
  const deferredLines = [];
  ((order && order.quotes) || []).filter((quote) => quote.status === 'confirmed').forEach((quote) => {
    (quote.lines || []).forEach((line) => {
      if (lineDecision(line, quote) !== 'agree') deferredLines.push(line.name);
    });
  });
  const caseFacts = {
    projects: projectNames.join('、'),
    total: yuan(amounts.totalCents),
    deferred: deferredLines.join('、'),
    warranty: warrantyLines.join('；')
  };
  // FAQ：3–6 条；每条答案标出依据——本单事实只在该段落确实有对应内容时追加，否则标「通用说明」。
  const GENERIC_CASE_FAQS = [
    {
      question: '这类维修的费用通常由哪些部分构成？',
      answer: '通常需要先确认故障部位和施工范围，再分别核算配件、工时以及必要的检查或其他关联项目。不同车型、配件规格和车况会造成差异，应以检测后确认的项目清单为准。'
    },
    {
      question: '维修后还有哪些项目需要继续观察？',
      answer: '本次未处理或暂缓的项目、复检发现的观察项以及质保要求都应在交车时说明。是否需要后续处理，应结合实际车况、使用情况和门店复检建议决定。'
    },
    {
      question: '这类问题一定要马上处理吗？',
      answer: '是否需要立即处理，取决于是否影响安全、是否在扩大以及是否影响年检。涉及制动、转向、轮胎的项目建议尽快检查；不影响安全的观察项可以按门店给出的复检时间复查。'
    }
  ];
  const taxonomyFaqs = (question && question.faqs ? question.faqs : []).slice(0, 6);
  const faqSource = taxonomyFaqs.concat(taxonomyFaqs.length >= 3 ? [] : GENERIC_CASE_FAQS);
  const faqItems = [];
  const seenQuestions = new Set();
  for (const item of faqSource) {
    if (faqItems.length >= 6) break;
    const text = cleanText(item && item.question);
    if (!text || seenQuestions.has(text)) continue;
    seenQuestions.add(text);
    let answer = cleanText(item.answer);
    let basis = '通用说明';
    if (/费用|多少钱|价格/.test(text) && amounts.totalCents > 0) {
      answer += ` 本单${caseFacts.projects ? `${caseFacts.projects}` : ''}报价合计 ${caseFacts.total} 元。`;
      basis = '报价与确认';
    } else if (/质保|注意|磨合/.test(text) && caseFacts.warranty) {
      answer += ` 本单质保：${caseFacts.warranty}。`;
      basis = '交车结果';
    }
    faqItems.push({ question: text, answer, basis });
  }
  const faqBody = faqItems.map((item) => `问：${item.question}\n答：${item.answer}\n依据：${item.basis}`).join('\n\n');
  // 车主原始 AI 问答不再自动生成公开案例段落；如需问答段落由门店手动撰写并核对。

  const completenessTips = [];
  if (!qualityProjectResults.length && !order.finalChecks) {
    completenessTips.push('未读取到逐项目检验结果');
  } else if (qualityProjectResults.some((project) => !project.note)) {
    completenessTips.push('部分项目只有检验结果，没有具体观察或测量说明');
  }
  if (!warrantyLines.length) completenessTips.push('未登记项目质保范围或期限');
  const repairAmountProjects = amounts.projects.filter((project) => project.quoteLineKind !== 'inspection');
  if (repairAmountProjects.length && repairAmountProjects.every((project) => !project.feeSplit)) {
    completenessTips.push('维修项目均为打包价，未拆分配件、工时或其他费用；简单工单可保持现状');
  } else if (repairAmountProjects.some((project) => !project.feeSplit)) {
    completenessTips.push('部分维修项目为打包价，未拆分配件、工时或其他费用');
  }
  if (!order.roadTestResult && /制动|刹车|转向|悬挂|底盘|传动|发动机/.test(projectNames.join('|'))) {
    completenessTips.push('涉及行驶或安全的项目未记录路试结论');
  }

  // 检测发现要交代检查范围：查了哪些项、哪些没查，读者才能判断查得全不全。
  const allInspectionItems = (order && order.inspectionItems) || [];
  const findingIds = new Set(findings.map((finding) => finding.id));
  const resultOf = (item) => String(item.result || '');
  const checkedItems = allInspectionItems.filter((item) => resultOf(item) === 'normal'
    || resultOf(item) === 'abnormal' || findingIds.has(item.id));
  const notApplicableItems = allInspectionItems.filter((item) => resultOf(item) === 'na');
  const uncheckedItems = allInspectionItems.filter((item) => !['normal', 'abnormal', 'na'].includes(resultOf(item))
    && !findingIds.has(item.id));
  const namesOf = (list) => [...new Set(list.map((item) => String(item.name || '').trim()).filter(Boolean))];
  const nameList = (list, limit) => {
    const names = namesOf(list);
    return names.length > limit ? `${names.slice(0, limit).join('、')} 等` : names.join('、');
  };
  const scopeLines = [];
  if (checkedItems.length) scopeLines.push(`检查了 ${checkedItems.length} 项：${nameList(checkedItems, 30)}`);
  if (findings.length) scopeLines.push(`发现异常 ${findings.length} 项：\n${findingText}`);
  else scopeLines.push('没有发现异常');
  if (notApplicableItems.length) scopeLines.push(`不适用 ${notApplicableItems.length} 项：${nameList(notApplicableItems, 10)}`);
  if (uncheckedItems.length) scopeLines.push(`没检查 ${uncheckedItems.length} 项：${nameList(uncheckedItems, 10)}`);
  const findingBody = scopeLines.join('\n');

  const workMetaLine = caseWorkMetaLine(order);
  const caseSections = [
    { sectionKey: 'intake', title: '故障描述', body: intakeBody, sortOrder: 0 },
    {
      sectionKey: 'finding',
      title: `检测发现${findings.length ? `（${findings.length} 项）` : ''}`,
      body: findingBody,
      sortOrder: 1
    },
    { sectionKey: 'quote', title: '报价与确认', body: quoteBody, sortOrder: 2 },
    {
      sectionKey: 'repair',
      title: '施工过程',
      body: [
        workMetaLine,
        workTexts.join('\n') || solution,
        payload && payload.completedItems ? `交车说明：${payload.completedItems}` : ''
      ].filter(Boolean).join('\n'),
      sortOrder: 3
    },
    {
      sectionKey: 'delivery',
      title: '交车结果',
      body: [
        ...verificationTexts,
        order.qualityNote ? `整单检验：${order.qualityNote}` : '',
        order.roadTestResult ? `路试：${order.roadTestResult}` : '路试：没有记录',
        ...oldPartsTexts,
        payload && payload.reworkQuality ? `返工：${payload.reworkQuality}` : '',
        payload && payload.unprocessed ? `本次没处理：${payload.unprocessed}` : '',
        payload && payload.warrantyNote ? `后续注意：${payload.warrantyNote}` : '',
        warrantyLines.length ? `质保：${warrantyLines.join('；')}` : '质保：没有登记'
      ].filter(Boolean).join('\n'),
      sortOrder: 4
    }
  ];
  caseSections.push({
    sectionKey: 'faq',
    title: '常见问法',
    body: faqBody,
    sortOrder: 5
  });

  return {
    vehicle,
    summary,
    questionSlug: classification.slug,
    questionTitle: classification.title,
    serviceName,
    mileageKm: publicMileageKm(order.intakeMileage),
    title,
    // 公开稿不使用车主原话；内部接车诉求仍保留在原工单。
    symptom: findingText || '没有记录异常项。',
    solution,
    priceCents: amounts.totalCents,
    mainQuoteCents: amounts.mainQuoteCents,
    supplementCents: amounts.supplementCents,
    agreedItemCount: amounts.agreedItemCount,
    amountSummary: amounts,
    completenessTips,
    priceNote: amounts.priceNote,
    sections: caseSections
  };
}

function caseDisplayStatus(item) {
  if (item.status === 'published') return 'published';
  if (item.status === 'withdrawn' || item.status === 'offline') return 'withdrawn';
  if (item.reviewStatus === 'passed') return 'ready';
  if (item.reviewStatus === 'failed') return 'review_failed';
  if (item.reviewStatus === 'pending' || item.reviewStatus === 'running') return 'reviewing';
  if (item.reviewStatus === 'stale' || item.contentEdited) return 'needs_review';
  return 'draft';
}

// 新版案例只关心：生成中 / 待编辑 / 可发布 / 已发布 / 已撤回。
function caseDisplayStatusV2(item) {
  if (item.status === 'published') return 'published';
  if (item.status === 'withdrawn' || item.status === 'offline') return 'withdrawn';
  if (item.aiStatus === 'pending' || item.aiStatus === 'running') return 'generating';
  if (item.aiStatus === 'failed') return 'failed';
  // 打码只提醒不拦发布，所以有未打码图片也让案例进入可发布状态。
  return 'ready';
}

// 正文固定四段，图片按节点挂载；标题到节点 key 的映射与生成服务保持一致。
const BODY_TITLE_KEY = {
  '故障现象': 'symptom',
  '故障描述': 'symptom',
  '问题概述': 'symptom',
  '车主诉求': 'symptom',
  '检测过程': 'inspect',
  '检测发现': 'inspect',
  '施工过程': 'repair',
  '施工': 'repair',
  '费用': 'quote',
  '报价': 'quote',
  '交车结果': 'delivery',
  '质检与交车': 'delivery',
  '验证与交车': 'delivery'
};
const BODY_NODE_ORDER = ['symptom', 'inspect', 'quote', 'repair', 'delivery'];

// 正文按「节点」存储：每段首行是「小标题」，其余是正文。
function parseBodyNodes(text) {
  return String(text || '').split(/\n{2,}/).map((block, index) => {
    const lines = block.split('\n');
    const head = lines[0] && lines[0].trim().match(/^「(.+)」$/);
    if (head) {
      const title = head[1].trim();
      return {
        key: BODY_TITLE_KEY[title] || BODY_NODE_ORDER[index] || 'repair',
        title,
        text: lines.slice(1).join('\n').trim()
      };
    }
    return {
      key: BODY_NODE_ORDER[index] || 'repair',
      title: '',
      text: block.trim()
    };
  }).filter((node) => node.text);
}

function parseFaqText(body) {
  return String(body || '').split(/\n{2,}/).map((block) => {
    const match = block.trim().match(/^问[:：]\s*([\s\S]*?)\n答[:：]\s*([\s\S]*?)(?:\n依据[:：][\s\S]*)?$/);
    if (!match) return null;
    return {
      key: `faq_${match[1].trim()}`,
      question: match[1].trim(),
      answer: match[2].trim(),
      fixed: false
    };
  }).filter(Boolean);
}

function caseFaqView(item) {
  const raw = Array.isArray(item.faq) ? item.faq : [];
  return raw.map((entry, index) => ({
    key: `faq_${index}`,
    question: cleanText(entry && entry.question),
    answer: cleanText(entry && entry.answer),
    fixed: !!(entry && entry.fixed)
  })).filter((entry) => entry.question && entry.answer);
}

function suggestedFaqForCaseItem(item, amounts) {
  const projects = (amounts && amounts.projects || []).map((project) => project.name).filter(Boolean);
  const yuan = (cents) => (Number(cents || 0) / 100).toFixed(2);
  const body = [
    `问：这次维修具体做了哪些项目？\n答：${projects.join('、') || '见报价与确认'}。\n依据：报价与确认`,
    `问：这次费用包含哪些内容？\n答：主报价 ${yuan(amounts && amounts.mainQuoteCents)} 元，增项 ${yuan(amounts && amounts.supplementCents)} 元；减免和实收以结算记录为准。\n依据：报价与确认`,
    '问：维修后如何质保？\n答：质保范围和期限以门店开的凭证为准。\n依据：交车结果',
    '问：还有哪些项目本次没有处理？\n答：见交车结果里的「本次没处理」。\n依据：交车结果'
  ].join('\n\n');
  return { sectionKey: 'faq', title: '常见问法', body, sortOrder: 5 };
}

// 内容质量按「AI 愿意引用」的六条打分：只提示，不拦发布。
// 隐私与营销话术由图文检测一票否决，不在这里重复计分。
const INSPECTION_CONSISTENCY_TERMS = [
  '发动机', '正时', '链条', '张紧器', '机油', '冷车', '启动', '怠速', '异响', '哒哒',
  '抖动', '顿挫', '熄火', '漏油', '漏水', '漏气', '异味', '冒烟', '故障灯', '打滑',
  '跑偏', '刹车', '制动', '转向', '轮胎', '变速箱', '底盘', '悬挂', '空调'
];

function inspectionEntryState(entry) {
  const state = String((entry && (entry.result || entry.state)) || '').trim().toLowerCase();
  if (['abnormal', 'fail', '异常'].includes(state)) return 'abnormal';
  if (['normal', 'pass', '正常'].includes(state)) return 'normal';
  return '';
}

function inspectionTerms(text) {
  const value = String(text || '');
  const terms = new Set();
  for (const term of INSPECTION_CONSISTENCY_TERMS) {
    if (value.includes(term)) terms.add(term);
  }
  return terms;
}

// 非阻断提醒：异常项已把异响/漏油等现象归因到某部件，但听起来相关的检查项却标了正常。
// 只在名称和故障上下文至少重合两个具体词时提示，避免仅因都含「异响」跨系统误报。
function inspectionConsistencyWarnings(item, caseFacts, inspectionItems) {
  const list = Array.isArray(inspectionItems) ? inspectionItems : [];
  const abnormal = list.filter((entry) => inspectionEntryState(entry) === 'abnormal');
  if (!abnormal.length) return [];
  const context = [
    item && item.symptom,
    item && item.order && item.order.ownerRequest,
    caseFacts && caseFacts.inspection && Array.isArray(caseFacts.inspection.abnormal)
      ? caseFacts.inspection.abnormal.map((entry) => `${entry.name || ''} ${entry.note || ''}`).join(' ')
      : '',
    ...abnormal.map((entry) => `${entry.name || ''} ${entry.note || ''}`)
  ].join(' ');
  const contextTerms = inspectionTerms(context);
  if (contextTerms.size < 2) return [];
  // 正时/链条/张紧器/机油/冷车/启动/怠速都属于发动机系统，补上系统词后再看与通用听诊项的重合。
  if (['正时', '链条', '张紧器', '机油', '冷车', '启动', '怠速'].some((term) => contextTerms.has(term))) {
    contextTerms.add('发动机');
  }
  const warnings = [];
  const seen = new Set();
  list.forEach((entry, index) => {
    if (inspectionEntryState(entry) !== 'normal') return;
    const name = cleanText(entry.name);
    if (!name || seen.has(name)) return;
    const overlap = [...inspectionTerms(name)].filter((term) => contextTerms.has(term));
    if (overlap.length < 2) return;
    seen.add(name);
    warnings.push({
      key: `inspection_conflict_${index}`,
      label: '检测记录需核对',
      detail: `「${name}」标为正常，但本单故障描述或异常项也提到${overlap.slice(0, 2).join('、')}，请回工单核对是否漏标异常`
    });
  });
  return warnings.slice(0, 3);
}

function caseGeoQuality(item) {
  const order = item.order || {};
  const amounts = item.amountSummary || {};
  const sections = item.sections || [];
  const sectionBody = (key) => cleanText((sections.find((section) => section.sectionKey === key) || {}).body);
  const images = (item.images || []).filter((image) => !image.excluded && image.publicKey);
  const imageSections = new Set(images.map((image) => image.sectionKey || 'repair'));
  const caseFacts = item.caseFacts && typeof item.caseFacts === 'object' ? item.caseFacts : {};
  const factQuote = caseFacts.quote && typeof caseFacts.quote === 'object' ? caseFacts.quote : null;
  const quoteItems = factQuote && Array.isArray(factQuote.items) && factQuote.items.length
    ? factQuote.items : (amounts.projects || []);
  const factInspection = caseFacts.inspection && typeof caseFacts.inspection === 'object' ? caseFacts.inspection : {};
  const inspectionItems = Array.isArray(order.inspectionItems) && order.inspectionItems.length
    ? order.inspectionItems : (Array.isArray(factInspection.all) ? factInspection.all : []);
  const inspectionNotes = (Array.isArray(factInspection.abnormal) ? factInspection.abnormal : [])
    .map((entry) => cleanText(entry && entry.note)).filter(Boolean);
  const checked = inspectionItems.filter((entry) => ['normal', 'abnormal', 'pass', 'fail'].includes(String(entry && entry.result || ''))
    || cleanText(entry && entry.result) === '异常' || cleanText(entry && entry.result) === '正常');
  const hasInspection = Number(factInspection.total) > 0 || checked.length > 0;
  const hasInspectionNote = inspectionNotes.length > 0
    || inspectionItems.some((entry) => cleanText(entry && entry.note));
  const hasResult = !!(caseFacts.quality && caseFacts.quality.passed)
    || (order.qualityChecks && Array.isArray(order.qualityChecks.projectResults)
      && order.qualityChecks.projectResults.length) || (order.finalChecks && Array.isArray(order.finalChecks.projects)
      && order.finalChecks.projects.length);
  const parts = quoteItems.filter((project) => project.partBrand || project.partModel);
  const hasPartTier = quoteItems.some((project) => !!cleanText(project.partTier || project.partTierLabel));
  const hasPartBasis = quoteItems.some((project) => !!cleanText(project.partBasis || project.partBasisLabel));
  const feeSplit = quoteItems.some((project) => project.feeSplit);
  const repairBody = sectionBody('repair');
  const meta = parseCaseWorkMeta(repairBody);
  const faqEntries = Array.isArray(item.faq) ? item.faq.filter((entry) => entry && cleanText(entry.question) && cleanText(entry.answer)) : [];
  const faqBody = sectionBody('faq');
  const faqCount = faqEntries.length || (faqBody.match(/^问：/gm) || []).length;
  const faqWithBasis = faqEntries.length
    ? faqEntries.filter((entry) => /本单|本车|这辆车|本次|报价/.test(cleanText(entry.answer))).length
    : (faqBody.match(/^依据：(?!通用说明)/gm) || []).length;
  const findingBody = [sectionBody('finding'), sectionBody('inspect'), sectionBody('body')].filter(Boolean).join('\n');
  const hasScopeNote = /没检查|不适用/.test(findingBody)
    || (Array.isArray(factInspection.all) && factInspection.all.some((entry) => /没检查|未检查|不适用/.test(String(entry && (entry.result || entry.state) || ''))));
  const store = order.store || {};
  const items = [
    { key: 'amount', group: '具体数字', label: '有明确金额', points: 10, ok: Number((factQuote && factQuote.paidCents) || amounts.totalCents || item.priceCents || 0) > 0, fix: '补齐报价金额' },
    { key: 'mileage', group: '具体数字', label: '有接车里程', points: 4, ok: Number(item.mileageKm || 0) > 0, fix: '在工单补接车里程' },
    { key: 'duration', group: '具体数字', label: '有施工时长', points: 4, ok: !!cleanText(caseFacts.duration || meta.durationText || item.durationText), fix: '工单缺开工或完工时间，时长算不出来' },
    { key: 'parts', group: '具体数字', label: '有配件品牌型号', points: 4, ok: parts.length > 0, fix: '在报价行补配件品牌型号' },
    { key: 'partsTier', group: '信息增量', label: '标明配件类型', points: 6, ok: hasPartTier, fix: '在报价行选配件类型（原厂/同质品牌/车主自带等）' },
    { key: 'partsBasis', group: '信息增量', label: '标明配件选择依据', points: 4, ok: hasPartBasis, fix: '在报价行补配件选择依据' },
    { key: 'checked', group: '证据链', label: '检测项有记录和现象说明', points: 9, ok: hasInspection && hasInspectionNote, fix: '补预检记录和异常现象说明' },
    { key: 'images', group: '证据链', label: '检测、施工、检验各有照片', points: 9, ok: (imageSections.has('finding') || imageSections.has('inspect')) && imageSections.has('repair') && imageSections.has('delivery'), fix: '每个环节至少公开一张照片' },
    { key: 'quality', group: '证据链', label: '有竣工检验结果', points: 4, ok: !!hasResult, fix: '补竣工检验记录' },
    { key: 'store', group: '实体无歧义', label: '门店城市、地址、电话、营业时间齐全', points: 15, ok: ['city', 'address', 'phone', 'openingHours'].every((key) => cleanText(store[key])), fix: '在门店资料补齐城市、地址、电话、营业时间' },
    { key: 'faqCount', group: '可引用问答', label: '常见问法 3–6 条', points: 9, ok: faqCount >= 3 && faqCount <= 6, fix: '常见问法要 3–6 条' },
    { key: 'faqBasis', group: '可引用问答', label: '有答案能在本单找到依据', points: 5, ok: faqWithBasis > 0, fix: '至少一条问答要落到本单事实' },
    { key: 'scope', group: '承认局限', label: '写明没检查或不适用项', points: 4, ok: hasScopeNote, fix: '在检测发现里写明没检查和不适用项' },
    { key: 'warranty', group: '承认局限', label: '登记了质保', points: 4, ok: /质保：(?!\s*没有登记)/.test(sectionBody('delivery')) || !!(caseFacts.delivery && cleanText(caseFacts.delivery.warrantyNote)) || !!(caseFacts.decisionChain && caseFacts.decisionChain.verification && cleanText(caseFacts.decisionChain.verification.warrantyNote)), fix: '在报价行登记质保' },
    { key: 'increment', group: '信息增量', label: '费用构成有拆分', points: 9, ok: feeSplit || parts.length > 0, fix: '把打包价拆成配件、工时或其他费用' }
  ];
  const score = items.reduce((sum, entry) => sum + (entry.ok ? entry.points : 0), 0);
  const max = items.reduce((sum, entry) => sum + entry.points, 0);
  const warnings = inspectionConsistencyWarnings(item, caseFacts, inspectionItems);
  return {
    score,
    max,
    threshold: CASE_QUALITY_THRESHOLD,
    passed: score >= CASE_QUALITY_THRESHOLD,
    items: items.map((entry) => ({ ...entry, ok: entry.ok })),
    warnings
  };
}

function toCaseView(item) {
  const amounts = item.amountSummary || null;
  // 新版案例：标题 + 图片 + 正文 + 结构化 FAQ，不再需要历史段落兜底。
  const isV2 = (item.templateVersion || 1) >= 2;
  // 老的「问题概述」段和结论一字不差，不再返回；新的「故障描述」段照常返回。
  const storedSections = (item.sections || []).filter((section) => !(section.sectionKey === 'intake'
    && (section.source || 'generated') !== 'manual'
    && (cleanText(section.title) === '问题概述' || cleanText(section.body) === cleanText(item.summary))));
  const faqExists = storedSections.some((section) => section.sectionKey === 'faq' && String(section.body || '').trim());
  const sections = !isV2 && !faqExists && item.status !== 'published'
    ? storedSections.concat(suggestedFaqForCaseItem(item, amounts))
    : storedSections;
  const publicImages = (item.images || []).filter((image) => !image.excluded && image.publicKey);
  const imageViews = (item.images || []).map((image) => ({
    id: image.id,
    sourcePhotoId: image.sourcePhotoId,
    publicKey: image.publicKey || '',
    publicUrl: image.publicUrl || '',
    // 仅内部商家视图使用；Task 4 的公开投影必须重新做白名单与可见性控制。
    // public-cases/ 由 Task 3/4 提供公开读取地址，不能走私有原图签名。
    publicPreviewUrl: image.publicUrl || '',
    status: image.status,
    excluded: !!image.excluded,
    sortOrder: image.sortOrder || 0,
    caption: image.caption || '',
    // 图片所属正文节点（symptom/inspect/quote/repair/delivery）与具体项目绑定。
    sectionKey: image.sectionKey || '',
    refType: image.refType || '',
    refKey: image.refKey || '',
    maskRegions: image.maskRegions || [],
    // 只有会公开的图（已有公开副本）才要求打码；没副本的图不会出现在公开页，也不拦发布。
    needsMask: !!image.needsMask && !!image.publicKey,
    reviewStatus: image.reviewStatus || 'unreviewed',
    contentVersion: image.contentVersion || 1,
    hasPublicCopy: !!image.publicKey
  }));
  const photoGroups = item.order && Array.isArray(item.order.photos) ? [
    { key: 'finding', title: '检测依据', stages: ['inspect'] },
    { key: 'repair', title: '施工留证', stages: ['repair'] },
    { key: 'quality', title: '竣工检验', stages: ['quality'] },
    { key: 'delivery', title: '交车车况（内部）', stages: ['delivery'] }
  ].map((group) => ({
    key: group.key,
    title: group.title,
    photos: committedPhotos(item.order.photos).filter((photo) => group.stages.includes(photo.stage)).map((photo) => ({
      id: photo.id,
      evidenceKind: photo.evidenceKind || '',
      stage: photo.stage || group.key,
      caption: photo.caption || '',
      url: photo.url,
      previewUrl: storage.displayUrl(photo.url, item.storeId)
    }))
  })).filter((group) => group.photos.length) : [];
  const pendingMaskImages = imageViews.filter((image) => !image.excluded && image.needsMask);
  const missingCopyImages = imageViews.filter((image) => !image.excluded && !image.publicKey);
  const bodySection = sections.find((section) => section.sectionKey === 'body');
  const bodyText = cleanText(bodySection && bodySection.body);
  // 旧案例也给出可读正文，避免一进页面就是空白。
  const bodyNodes = isV2
    ? parseBodyNodes(bodyText)
    : sections.filter((section) => section.sectionKey !== 'faq').map((section, index) => ({
      key: section.sectionKey || BODY_NODE_ORDER[index] || 'repair',
      title: section.title,
      text: cleanText(section.body)
    })).filter((node) => node.text);
  const storedFaq = caseFaqView(item);
  const faq = storedFaq.length
    ? storedFaq
    : parseFaqText((sections.find((section) => section.sectionKey === 'faq') || {}).body);
  // 报价不写正文文字，只按 caseFacts.quote 渲染表格；这里补一个空文本节点占住工单顺序。
  const quoteFacts = item.caseFacts && item.caseFacts.quote;
  if (quoteFacts && Array.isArray(quoteFacts.items) && quoteFacts.items.length
    && !bodyNodes.some((node) => node.key === 'quote')) {
    const quoteNode = { key: 'quote', title: '报价', text: '' };
    const repairIndex = bodyNodes.findIndex((node) => node.key === 'repair');
    if (repairIndex >= 0) bodyNodes.splice(repairIndex, 0, quoteNode);
    else bodyNodes.push(quoteNode);
  }
  // 图片跟着所属正文节点走；找不到节点的图片进 gallery，避免丢图。
  const nodeKeySet = new Set(bodyNodes.map((node) => node.key));
  const selectedImages = imageViews.filter((image) => !image.excluded);
  const facts = item.caseFacts || {};
  const inspectionItemsForImages = (facts.inspection && facts.inspection.all) || [];
  const worksForImages = facts.works || [];
  bodyNodes.forEach((node) => {
    const nodeImages = selectedImages.filter((image) => image.sectionKey && image.sectionKey === node.key);
    // 图片跟着具体项目：检测项按下 inspection，施工项按下 work；剩下的才挂节点。
    const itemList = node.key === 'inspect'
      ? inspectionItemsForImages
      : (node.key === 'repair' ? worksForImages : []);
    const refType = node.key === 'inspect' ? 'inspection' : 'work';
    if (itemList.length) {
      node.items = itemList.map((entry) => ({
        key: entry.id || '',
        name: entry.name || '',
        result: entry.result || '',
        note: entry.note || '',
        images: nodeImages.filter((image) => image.refType === refType && image.refKey === entry.id)
      }));
      const assigned = new Set(node.items.flatMap((item) => item.images.map((image) => image.id)));
      node.images = nodeImages.filter((image) => !assigned.has(image.id));
    } else {
      node.images = nodeImages;
    }
  });
  const galleryImages = selectedImages.filter((image) => !image.sectionKey || !nodeKeySet.has(image.sectionKey));
  // 施工时间与耗时：系统按工单时间戳算（存在 caseFacts），门店可改，改过的覆盖值优先。
  const legacyWorkMeta = parseCaseWorkMeta((sections.find((section) => section.sectionKey === 'repair') || {}).body);
  const systemServiceMonth = cleanText(facts.serviceMonth) || legacyWorkMeta.serviceMonth;
  const systemDuration = cleanText(facts.duration) || legacyWorkMeta.durationText;
  const serviceMonth = cleanText(item.serviceMonthOverride) || systemServiceMonth;
  const durationText = cleanText(item.durationOverride) || systemDuration;
  const publishBlockers = [];
  if (item.status !== 'published') {
    if (item.aiStatus === 'pending' || item.aiStatus === 'running') publishBlockers.push('案例正文还在生成');
    else if (item.aiStatus === 'failed') publishBlockers.push('正文生成失败，请点重新生成');
    else if (isV2 && !bodyText) publishBlockers.push('正文还没生成');
    if (missingCopyImages.length) publishBlockers.push(`还有 ${missingCopyImages.length} 张图片没有生成公开副本`);
  }
  return {
    id: item.id,
    orderId: item.orderId,
    title: item.title,
    vehicle: item.vehicle,
    // 公开页标题下的一行：车型 + 年款 + 里程区间。
    modelYear: cleanText(item.order && item.order.vehicle && item.order.vehicle.modelYear),
    mileageText: item.mileageKm ? `约 ${Math.max(1, Math.round(Number(item.mileageKm) / 10000))} 万公里` : '',
    summary: item.summary || '',
    questionSlug: item.questionSlug || '',
    questionTitle: item.questionTitle || '',
    serviceName: item.serviceName || '',
    mileageKm: item.mileageKm == null ? null : item.mileageKm,
    symptom: item.symptom,
    solution: item.solution,
    price: item.priceCents,
    status: item.status,
    // displayStatus 是统一商家状态：新版 generating/needs_edit/ready/published/withdrawn/failed；
    // 旧版保留 draft/needs_review/reviewing/review_failed/ready/published/withdrawn。
    displayStatus: isV2 ? caseDisplayStatusV2(item) : caseDisplayStatus(item),
    templateVersion: item.templateVersion || 1,
    aiStatus: item.aiStatus || '',
    aiStep: item.aiStep || '',
    aiError: item.aiError || '',
    aiFallback: !!item.aiFallback,
    aiGeneratedAt: millis(item.aiGeneratedAt),
    bodyText,
    bodyNodes,
    galleryImages,
    faq,
    // 结构化检测清单与报价明细：正文只写结论，明细由页面折叠展示。
    caseFacts: item.caseFacts || null,
    needsMaskCount: pendingMaskImages.length,
    publishBlockers,
    reviewStatus: item.reviewStatus || 'unreviewed',
    reviewStatusText: CASE_REVIEW_LABELS[item.reviewStatus] || '待检测',
    latestReviewBatchId: item.latestReviewBatchId || '',
    reviewedAt: millis(item.reviewedAt),
    contentVersion: item.contentVersion || 1,
    summaryVersion: item.summaryVersion || 0,
    contentEdited: !!item.contentEdited,
    summarySaveRequired: !isV2 && !!item.status && ['draft', 'withdrawn', 'offline'].includes(item.status)
      && !item.contentEdited && (item.summaryVersion || 0) < CASE_REQUIRED_SUMMARY_VERSION,
    editable: item.status !== 'published',
    readOnly: item.status === 'published',
    qualityScore: item.qualityScore,
    qualityThreshold: CASE_QUALITY_THRESHOLD,
    qualityPassed: (item.qualityScore || 0) >= CASE_QUALITY_THRESHOLD,
    // 内容质量分按「AI 愿意引用」六条实时算，只给店员看，不拦发布。
    geoQuality: caseGeoQuality(item),
    ...legacyWorkMeta,
    serviceMonth,
    durationText,
    serviceMonthSystem: systemServiceMonth,
    durationSystem: systemDuration,
    serviceMonthOverridden: !!cleanText(item.serviceMonthOverride),
    durationOverridden: !!cleanText(item.durationOverride),
    // 首屏事实清单要用到的门店实体信息；缺项由前端标出来。
    storeProfile: {
      name: cleanText(item.order && item.order.store && item.order.store.name),
      city: cleanText(item.order && item.order.store && item.order.store.city),
      address: cleanText(item.order && item.order.store && item.order.store.address),
      phone: cleanText(item.order && item.order.store && item.order.store.phone),
      openingHours: cleanText(item.order && item.order.store && item.order.store.openingHours)
    },
    privacyPassed: item.privacyPassed,
    privacyBlockReasons: item.privacyBlockReasons || [],
    // 仅用于店员发布前自查；公开投影不返回该字段，也不阻断发布。
    completenessTips: item.status === 'published' || !Array.isArray(item.completenessTips)
      ? [] : item.completenessTips,
    amounts: amounts || {
      mainQuoteCents: item.mainQuoteCents || 0,
      supplementCents: item.supplementCents || 0,
      totalCents: item.priceCents || 0,
      agreedItemCount: item.agreedItemCount || 0,
      scope: 'legacy_stored_total'
    },
    mainQuoteCents: item.mainQuoteCents || 0,
    supplementCents: item.supplementCents || 0,
    agreedItemCount: item.agreedItemCount || 0,
    priceNote: item.priceNote || (amounts && amounts.priceNote) || '',
    lastEditedAt: millis(item.lastEditedAt),
    lastEditedByName: item.lastEditedByName || '',
    publishConfirmed: item.confirmedContentVersion === (item.contentVersion || 1)
      && !!item.publishConfirmedAt,
    publishConfirmedAt: millis(item.publishConfirmedAt),
    confirmedContentVersion: item.confirmedContentVersion || null,
    publishedContentVersion: item.publishedContentVersion || null,
    publishedAt: millis(item.publishedAt),
    publishedByName: item.publishedByName || '',
    offlineAt: millis(item.offlineAt),
    withdrawnAt: millis(item.offlineAt),
    withdrawnByName: item.withdrawnByName || '',
    cover: publicImages[0] && publicImages[0].publicUrl || '',
    publicImageCount: publicImages.length,
    images: imageViews,
    sections: sections.map((section) => ({
      id: section.id || '',
      key: section.sectionKey,
      title: section.title,
      body: section.body,
      sortOrder: section.sortOrder || 0,
      contentVersion: section.contentVersion || 1,
      source: section.source || 'generated',
      reviewedAt: millis(section.reviewedAt),
      reviewedByName: section.reviewedByName || '',
      editedByName: section.editedByName || ''
    })),
    evidenceGroups: photoGroups
  };
}

module.exports = {
  toOrderView,
  toOrderSummaryView,
  quoteSummaryView,
  toCaseView,
  millis,
  quoteView,
  uncheckedAckView,
  caseAmountSummary,
  caseGeneratedContent,
  publicMileageKm,
  caseDisplayStatus,
  CASE_SUMMARY_VERSION,
  CASE_QUALITY_THRESHOLD,
  CASE_SECTION_KEYS
};
