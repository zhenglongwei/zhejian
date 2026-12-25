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
const { completionCleaningConfirmed } = require('./evidence');
const { handlingLabel, scopeLabel } = require('../../../constants/precheck-report');
const { followUpQuoteOf, quoteUncheckedFollowUpView } = require('./unchecked-follow-up');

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
      // 竣工已确认车容、工具与随车物品时，交车页直接引用，不再重复勾选。
      cleaningConfirmed: completionCleaningConfirmed(order),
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
      actionBasis: work.actionBasis || '',
      actionBasisNote: work.actionBasisNote || '',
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
      active: (order.diagnosticAuthorizations || []).some((item) => item.kind === 'disassembly' && item.status === 'confirmed')
        || (order.teardownItems || []).length > 0,
      pending: teardownPending(order),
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

// v6 将施工处理依据、项目复验和路试事实纳入验证段；只影响早期自动草稿刷新。
const CASE_SUMMARY_VERSION = 6;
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
      priceCents: Number(line.priceCents) || 0,
      amountCents: lineAmount(line),
      supplyType: line.supplyType || 'service',
      partSource: line.partSource || '',
      partBrand: line.partBrand || '',
      partModel: line.partModel || '',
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
    priceNote: '仅汇总本单车主已同意的主报价与增项，不含未确认、暂缓或拒绝项目；实际构成不代表通用市场报价。',
    excluded
  };
}

function publicMileageKm(value) {
  const mileage = Number(value);
  if (!Number.isFinite(mileage) || mileage <= 0) return null;
  // 公开只保留约到千公里的车辆使用阶段，避免精确里程成为车辆识别信息。
  return Math.max(1000, Math.round(mileage / 1000) * 1000);
}

const OWNER_QA_PUBLIC_LIMIT = 6;
const OWNER_QA_PUBLIC_STATUSES = new Set(['answered', 'answered_by_staff']);

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactOwnerQaText(value, order, max) {
  let text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const ownerName = String(order && order.ownerName || '').trim();
  if (ownerName.length >= 2) text = text.split(ownerName).join('车主');
  [
    [order && order.plateNumber, '[车牌已隐藏]'],
    [order && order.ownerPhone, '[联系方式已隐藏]'],
    [order && order.vehicle && order.vehicle.vin, '[VIN已隐藏]']
  ].forEach(([raw, replacement]) => {
    const exact = String(raw || '').trim();
    if (exact.length < 4) return;
    text = text.replace(new RegExp(escapeRegex(exact), 'gi'), replacement);
  });
  text = text
    .replace(/1[3-9]\d[\d*]{8}/g, '[联系方式已隐藏]')
    .replace(/(?<!\d)0\d{2,3}-?\d{7,8}(?!\d)/g, '[联系方式已隐藏]')
    .replace(/[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-Z][A-Z0-9*×X某•●■□_]{4,6}/gi, '[车牌已隐藏]')
    .replace(/(?<![A-Z0-9*])[A-HJ-NPR-Z0-9*]{17}(?![A-Z0-9*])/g, '[VIN已隐藏]')
    .replace(/(?<!\d)(?:19|20)\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?\s*[T ]?\s*\d{1,2}:\d{2}(?::\d{2})?/g, '[具体时间已隐藏]')
    .replace(/(?<!\d)(?:19|20)\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?(?!\d)/g, '[具体日期已隐藏]')
    .replace(/(?:微信号|微信|WeChat|wechat)\s*[:：=]?\s*[A-Za-z][A-Za-z0-9_-]{5,19}/g, '[联系方式已隐藏]')
    .replace(/(?:QQ|qq)\s*[:：=]?\s*[1-9]\d{4,11}/g, '[联系方式已隐藏]')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)|(?<!\d)\d{15}(?!\d)/g, '[证件号已隐藏]')
    .replace(/[\u4e00-\u9fa5]{1,4}(?:先生|女士|小姐)/g, '车主');
  return text.slice(0, max).trim();
}

// 公开案例的「车主关心的问题」：只汇总已答复问答（AI 或历史门店答复），过滤历史未答复占位，并做隐私脱敏与去重。
function ownerQaItemsForCase(order) {
  const rows = Array.isArray(order && order.ownerQuestions) ? order.ownerQuestions : [];
  const ordered = rows
    .filter((row) => row && OWNER_QA_PUBLIC_STATUSES.has(String(row.status || '')))
    .slice()
    .sort((a, b) => (millis(a.askedAt) || 0) - (millis(b.askedAt) || 0));
  const byQuestion = new Map();
  ordered.forEach((row) => {
    const question = redactOwnerQaText(row.question, order, 200);
    const answer = redactOwnerQaText(row.answer, order, 600);
    if (!question || !answer) return;
    const key = question.replace(/[\s，。？！、,.?!:：；;]/g, '').toLowerCase();
    if (!key) return;
    if (byQuestion.has(key)) byQuestion.delete(key);
    byQuestion.set(key, { question, answer });
  });
  return Array.from(byQuestion.values()).slice(-OWNER_QA_PUBLIC_LIMIT);
}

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
  const findingText = findings.map((finding) => {
    const detail = [finding.bodyPart, finding.name].filter(Boolean).join(' · ');
    return `${detail || '异常项'}${finding.note ? `：${finding.note}` : ''}`;
  }).join('\n');
  const title = `${vehicle ? `${vehicle}：` : ''}${classification.title || projectNames.slice(0, 2).join('、') || '维修记录'}${projectNames.length && classification.title ? `｜${projectNames.slice(0, 2).join('、')}` : ''}`.slice(0, 160);
  const summaryParts = [];
  if (findings[0]) {
    summaryParts.push([findings[0].bodyPart, findings[0].name].filter(Boolean).join('') + (findings[0].note ? `，检查记录为“${findings[0].note}”` : ''));
  }
  if (projectNames.length) summaryParts.push(`本单经车主确认的处理项目为${projectNames.slice(0, 4).join('、')}`);
  if (payload && (payload.completedItems || order.qualityNote)) {
    summaryParts.push(`交付验证记录：${payload.completedItems || order.qualityNote}`);
  }
  const summary = summaryParts.join('；').slice(0, 1800) || '本单记录了相关检查与维修过程，具体故障判断、处理项目和验证结果以正文及真实图片为准。';
  const partTexts = repairLines
    .filter((line) => line.supplyType === 'parts' && (line.partBrand || line.partModel))
    .map((line) => `${line.name}：${[line.partBrand, line.partModel].filter(Boolean).join(' / ')}`);
  const workTexts = (order.repairWorks || [])
    .filter((work) => work.completedAt)
    .map((work) => {
      const note = String(work.note || '').trim();
      const automatic = note === `已按确认项目完成：${work.name}` ? '（按已确认项目自动汇总）' : '';
      return `${work.name}：${note || '已完成并留存施工影像'}${automatic}`;
    });
  const actionBasisLabels = {
    confirmed_fault: '检测确认故障',
    replaced_recovered: '处理后恢复，未单独鉴定故障件',
    owner_request: '车主要求更换或升级',
    other: '其他处理依据'
  };
  const actionBasisTexts = (order.repairWorks || [])
    .filter((work) => work.completedAt && work.actionBasis)
    .map((work) => {
      const label = actionBasisLabels[work.actionBasis] || '处理依据已记录';
      return `${work.name}：${label}${work.actionBasis === 'other' && work.actionBasisNote ? `（${work.actionBasisNote}）` : ''}`;
    });
  const oldPartsLabels = { take: '车主带走', keep: '门店留存', not_applicable: '无旧件 / 不适用' };
  const oldPartsTexts = (order.repairWorks || [])
    .filter((work) => work.completedAt && oldPartsLabels[work.oldPartsStatus])
    .map((work) => `${work.name}旧件去向：${oldPartsLabels[work.oldPartsStatus]}`);
  const qualityProjectResults = order.qualityChecks && Array.isArray(order.qualityChecks.projectResults)
    ? order.qualityChecks.projectResults : [];
  const verificationTexts = qualityProjectResults.map((project) => {
    const result = project.result === 'passed'
      ? '检验正常'
      : (project.result === 'issue' ? '检验存在异常' : '未执行或无法判断');
    return `${project.name}：${result}${project.note ? `；${project.note}` : ''}`;
  });
  if (!verificationTexts.length && order.finalChecks && Array.isArray(order.finalChecks.projects)) {
    // 历史竣工单只保留当时的逐项勾选，不推断具体测量或故障件结论。
    order.finalChecks.projects.forEach((project) => {
      verificationTexts.push(`${project.name}：${project.checked ? '已完成竣工检验（历史记录）' : '未记录竣工检验'}`);
    });
  }
  const solution = projectNames.join('、') || '施工内容待补充';
  const yuan = (cents) => (Number(cents || 0) / 100).toFixed(2);
  const projectTexts = amounts.projects
    .map((project) => `${project.kind === 'supplement' ? '增项' : '主报价'}：${project.name}${project.amountCents ? ` ${yuan(project.amountCents)} 元` : ''}`);
  const quoteBody = [
    `以下为本单车主已同意的项目及报价，合计 ${yuan(amounts.totalCents)} 元；主报价 ${yuan(amounts.mainQuoteCents)} 元，已确认增项 ${yuan(amounts.supplementCents)} 元。`,
    ...projectTexts,
    '金额仅包含车主已同意的主报价与增项，不含未确认、暂缓或拒绝项目；这是该个案的报价构成，不是同类故障的通用价格，也不等同于优惠后的实收金额。'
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
  // FAQ 只放通用问题；本单事实作为通用答案的最后一层依据，不新增“本单修了什么”式伪问答。
  const faqItems = (question ? question.faqs : [
    {
      question: '这类维修的费用通常由哪些部分构成？',
      answer: '通常需要先确认故障部位和施工范围，再分别核算配件、工时以及必要的检查或其他关联项目。不同车型、配件规格和车况会造成差异，应以检测后确认的项目清单为准。'
    },
    {
      question: '维修后还有哪些项目需要继续观察？',
      answer: '本次未处理或暂缓的项目、复检发现的观察项以及质保要求都应在交车时说明。是否需要后续处理，应结合实际车况、使用情况和门店复检建议决定。'
    }
  ]).map((item) => {
    let answer = item.answer;
    if (/费用|多少钱|价格/.test(item.question)) {
      answer += ` 本案例公开的是已确认的${caseFacts.projects || '维修项目'}报价构成，合计 ${caseFacts.total} 元；它只说明该个案，不是同类故障的统一收费标准。`;
    } else if (/质保|注意|磨合/.test(item.question) && caseFacts.warranty) {
      answer += ` 本单登记的项目质保为：${caseFacts.warranty}。`;
    }
    return { question: item.question, answer };
  }).slice(0, 6);
  const faqBody = faqItems.map((item) => `问：${item.question}\n答：${item.answer}`).join('\n\n');
  const ownerQaBody = ownerQaItemsForCase(order)
    .map((item) => `问：${item.question}\n答：${item.answer}`)
    .join('\n\n');

  const completenessTips = [];
  const completedWorks = (order.repairWorks || []).filter((work) => work.completedAt);
  if (completedWorks.some((work) => !work.actionBasis && /更换|替换/.test(work.name))) {
    completenessTips.push('更换项目未登记故障件鉴定或处理依据，公开稿会保留这一信息缺口');
  }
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

  const caseSections = [
    { sectionKey: 'intake', title: '问题概述', body: summary, sortOrder: 0 },
    {
      sectionKey: 'finding',
      title: `检测发现${findings.length ? `（${findings.length} 项）` : ''}`,
      body: findingText || '本单未记录异常检测发现。',
      sortOrder: 1
    },
    { sectionKey: 'quote', title: '已确认项目与费用', body: quoteBody, sortOrder: 2 },
    {
      sectionKey: 'repair',
      title: '施工过程',
      body: [
        workTexts.join('\n') || solution,
        payload && payload.completedItems ? `交车完成说明：${payload.completedItems}` : ''
      ].filter(Boolean).join('\n'),
      sortOrder: 3
    },
    {
      sectionKey: 'delivery',
      title: '验证、未处理项与质保',
      body: [
        ...actionBasisTexts,
        ...verificationTexts,
        `整单检验：${order.qualityNote || '已完成核验并合格；未填写总备注'}`,
        order.roadTestResult ? `路试记录：${order.roadTestResult}` : '路试记录：本单未单独记录路试结论',
        ...oldPartsTexts,
        payload && payload.reworkQuality ? `返工与质量：${payload.reworkQuality}` : '',
        payload && payload.unprocessed ? `本次未处理：${payload.unprocessed}` : '',
        payload && payload.warrantyNote ? `质保与后续注意：${payload.warrantyNote}` : '',
        warrantyLines.length ? `项目质保：${warrantyLines.join('；')}` : '本单未登记统一质保期限，具体范围和期限以门店与车主的实际确认凭证为准。',
        !actionBasisTexts.length && repairLines.some((line) => /更换|替换/.test(line.name))
          ? '处理依据：本单未单独记录故障件鉴定或更换原因，不能仅凭施工后恢复推定唯一故障件。'
          : ''
      ].filter(Boolean).join('\n'),
      sortOrder: 4
    }
  ];
  if (ownerQaBody) {
    caseSections.push({ sectionKey: 'ownerqa', title: '车主关心的问题', body: ownerQaBody, sortOrder: 5 });
  }
  caseSections.push({
    sectionKey: 'faq',
    title: '常见问题',
    body: faqBody,
    sortOrder: ownerQaBody ? 6 : 5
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
    symptom: findingText || '本单未记录异常检测发现，具体维修背景以已确认的检查项目为准。',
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

function suggestedFaqForCaseItem(item, amounts) {
  const projects = (amounts && amounts.projects || []).map((project) => project.name).filter(Boolean);
  const yuan = (cents) => (Number(cents || 0) / 100).toFixed(2);
  const body = [
    `问：这次维修具体做了哪些项目？\n答：${projects.join('、') || '以本单已确认的项目和施工记录为准'}。`,
    `问：这次费用包含哪些内容？\n答：本单已确认主报价 ${yuan(amounts && amounts.mainQuoteCents)} 元、已确认增项 ${yuan(amounts && amounts.supplementCents)} 元；优惠、实收和差额以门店结算记录为准。这里只说明本单，不代表同类故障的通用价格。`,
    '问：维修后如何质保？\n答：本单质保范围、期限和后续注意事项以门店与车主的实际确认及纸质凭证为准。',
    '问：还有哪些项目本次没有处理？\n答：暂缓、拒绝和观察项目以本单检查、报价决定和交车说明为准；是否需要后续处理，应结合复检和车主决定。'
  ].join('\n\n');
  return { sectionKey: 'faq', title: '常见问题（FAQ）', body, sortOrder: 5 };
}

function toCaseView(item) {
  const amounts = item.amountSummary || null;
  const storedSections = item.sections || [];
  const faqExists = storedSections.some((section) => section.sectionKey === 'faq' && String(section.body || '').trim());
  const sections = !faqExists && item.status !== 'published'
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
    sectionKey: image.sectionKey || 'repair',
    maskRegions: image.maskRegions || [],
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
    photos: item.order.photos.filter((photo) => group.stages.includes(photo.stage)).map((photo) => ({
      id: photo.id,
      evidenceKind: photo.evidenceKind || '',
      stage: photo.stage || group.key,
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
    summary: item.summary || '',
    questionSlug: item.questionSlug || '',
    questionTitle: item.questionTitle || '',
    serviceName: item.serviceName || '',
    mileageKm: item.mileageKm == null ? null : item.mileageKm,
    symptom: item.symptom,
    solution: item.solution,
    price: item.priceCents,
    status: item.status,
    // displayStatus 是统一商家状态：draft/needs_review/reviewing/review_failed/ready/published/withdrawn。
    displayStatus: caseDisplayStatus(item),
    reviewStatus: item.reviewStatus || 'unreviewed',
    reviewStatusText: CASE_REVIEW_LABELS[item.reviewStatus] || '待检测',
    latestReviewBatchId: item.latestReviewBatchId || '',
    reviewedAt: millis(item.reviewedAt),
    contentVersion: item.contentVersion || 1,
    summaryVersion: item.summaryVersion || 0,
    contentEdited: !!item.contentEdited,
    summarySaveRequired: !!item.status && ['draft', 'withdrawn', 'offline'].includes(item.status)
      && !item.contentEdited && (item.summaryVersion || 0) < CASE_REQUIRED_SUMMARY_VERSION,
    editable: item.status !== 'published',
    readOnly: item.status === 'published',
    qualityScore: item.qualityScore,
    qualityThreshold: CASE_QUALITY_THRESHOLD,
    qualityPassed: (item.qualityScore || 0) >= CASE_QUALITY_THRESHOLD,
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
