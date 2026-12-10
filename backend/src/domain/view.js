const { deriveStage } = require('./order-stage');
const { hasIssuedQuote } = require('./rules');
const { workflowOf, settlementAmounts } = require('./workflow');
const storage = require('../services/storage-service');
const { lineDecision, agreedQuoteTotal, quoteDecisionSummary } = require('./owner-decisions');
const { compareConfirmedIntake } = require('./intake-confirmation');
const { adviceHashOf } = require('./precheck-advice');
const { authorizationView } = require('./diagnostic-authorization');
const { handlingLabel, scopeLabel } = require('../../../constants/precheck-report');

function millis(value) {
  if (!value) return null;
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function mileageText(value) {
  if (!value) return '';
  return `${Number(value).toLocaleString('en-US')} km`;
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
    lines: (quote.lines || []).map((line) => ({
      id: line.id,
      kind: line.kind,
      name: line.name,
      qty: line.qty,
      price: line.priceCents,
      feeTerms: line.feeTerms || '',
      authorizationSnapshot: line.authorizationSnapshot || null,
      decision: lineDecision(line, quote),
      rawDecision: line.decision || '',
      decisionNote: line.decisionNote || '',
      decidedAt: millis(line.decidedAt),
      supplyType: line.supplyType || 'service',
      partSource: line.partSource || '',
      partBrand: line.partBrand || '',
      partModel: line.partModel || '',
      warranty: line.warranty || '',
      partInfo: {
        supplyType: line.supplyType || 'service',
        partSource: line.partSource || '',
        brand: line.partBrand || '',
        model: line.partModel || '',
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

  return {
    id: order.id,
    plate: order.plateNumber,
    vin: order.vehicle.vin || '',
    brand: order.vehicle.brand,
    model: order.vehicle.model,
    modelYear: order.vehicle.modelYear || '',
    engineModel: order.vehicle.engineModel || '',
    chassisCode: order.vehicle.chassisCode || '',
    displacement: order.vehicle.displacement || '',
    gearbox: order.vehicle.gearbox || '',
    mileage: mileageText(order.intakeMileage),
    demand: order.ownerRequest,
    stage: deriveStage(order),
    workflowStatus: workflow.status,
    workflowLabel: workflow.label,
    inspectState: order.inspectState,
    precheckCompletedAt: millis(order.precheckCompletedAt),
    precheckCompleted: !!order.precheckCompletedAt,
    precheckMode: order.precheckMode || 'quick',
    quotePath: order.quotePath || '',
    symptomCondition: order.symptomCondition || '',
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
      declared: !!(order.completionDeclaredAt && order.certificateIssued !== null && order.certificateIssued !== undefined),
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
    photos: (order.photos || []).map((photo) => ({
      id: photo.id,
      // url 是稳定存储值（新上传为 storage://key）；previewUrl 是临时签名地址。
      url: photo.url,
      previewUrl: storage.displayUrl(photo.url, order.storeId),
      caption: photo.captionStatus === 'pending' ? '待配文' : (photo.caption || ''),
      captionStatus: photo.captionStatus,
      // 迁移前的老照片无法区分自动/手工来源，先按手工内容保护，避免后续检查项输入覆盖。
      captionSource: photo.captionSource || (photo.caption ? 'manual' : ''),
      stage: photo.stage,
      inspectionItemId: photo.inspectionItemId || '',
      bodyPart: photo.bodyPart || '',
      workId: photo.workId || '',
      evidenceKind: photo.evidenceKind || ''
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
      completedAt: millis(work.completedAt),
      completedById: work.completedById || ''
    })),
    inspectionItems: (order.inspectionItems || []).map((item) => ({
      id: item.id,
      name: item.name,
      groupName: item.groupName || '',
      checklistKey: item.checklistKey || '',
      result: item.result || '',
      handling: item.handling || '',
      handlingLabel: handlingLabel(item.handling),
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
    quotes: quotes.map(quoteView),
    mainQuote: quoteView(quotes.filter((item) => item.kind !== 'supplement').slice(-1)[0]),
    supplements: quotes.filter((item) => item.kind === 'supplement').map(quoteView),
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

function toCaseView(item) {
  const photoGroups = item.order && Array.isArray(item.order.photos) ? [
    { key: 'repair', title: '施工留证', stages: ['repair'] },
    { key: 'quality', title: '质检验证', stages: ['quality'] },
    { key: 'delivery', title: '交车车况（内部）', stages: ['delivery'] }
  ].map((group) => ({
    key: group.key,
    title: group.title,
    photos: item.order.photos.filter((photo) => group.stages.includes(photo.stage)).map((photo) => ({
      id: photo.id,
      evidenceKind: photo.evidenceKind || '',
      caption: photo.caption || '',
      url: photo.url,
      previewUrl: storage.displayUrl(photo.url, item.storeId)
    }))
  })).filter((group) => group.photos.length) : [];
  return {
    id: item.id,
    orderId: item.orderId,
    title: item.title,
    vehicle: item.vehicle,
    symptom: item.symptom,
    solution: item.solution,
    price: item.priceCents,
    status: item.status,
    qualityScore: item.qualityScore,
    privacyPassed: item.privacyPassed,
    privacyBlockReasons: item.privacyBlockReasons || [],
    publishedAt: millis(item.publishedAt),
    cover: '',
    sections: (item.sections || []).map((section) => ({
      key: section.sectionKey,
      title: section.title,
      body: section.body
    })),
    evidenceGroups: photoGroups
  };
}

module.exports = { toOrderView, toCaseView, millis };
