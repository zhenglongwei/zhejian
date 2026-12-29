// 结算能力层：读取应收明细与诊断费依据，提交收款（元转分），复用流程服务全部校验。
const workflowService = require('../workflow-service');
const {
  cleanText,
  serviceOf,
  orderServiceOf,
  loadOrderFor,
  ownerLinkOf,
  yuanText,
  centsFromYuan
} = require('./stage-helpers');
const { badRequest } = require('../../lib/http-error');
const { settlementAmounts, workflowOf } = require('../../domain/workflow');
const { completionDeclared } = require('../../domain/evidence');
const { diagnosisFeeBasis, confirmedQuoteInspection, confirmedAuthorizations } = require('../../domain/diagnostic-authorization');
const { lineAmountCents } = require('../../../../utils/quote-line');

const PAYMENT_METHODS = ['wechat', 'alipay', 'cash', 'card', 'other'];

function resolveServices(services) {
  const source = services || {};
  return {
    workflow: serviceOf(source, 'workflowService', workflowService),
    orderService: orderServiceOf(source)
  };
}

function candidateList(order) {
  const list = [];
  const quoteFee = confirmedQuoteInspection(order);
  if (quoteFee) {
    list.push({
      source: 'quote',
      quoteId: quoteFee.quote.id,
      quoteLineId: quoteFee.line.id,
      amountYuan: Number(yuanText(lineAmountCents(quoteFee.line.qty, quoteFee.line.priceCents))),
      label: quoteFee.line.name || quoteFee.line.feeTerms || '已确认报价里的诊断/拆检费',
      feeTerms: quoteFee.line.feeTerms || ''
    });
  }
  confirmedAuthorizations(order).forEach((authorization) => {
    list.push({
      source: 'authorization',
      authorizationId: authorization.id,
      amountYuan: Number(yuanText(authorization.amountCents)),
      label: `${authorization.kind === 'disassembly' ? '拆检' : '深度诊断'}事前授权`,
      feeTerms: authorization.feeTerms || ''
    });
  });
  return list;
}

async function readSettlementState(orderId, auth, services) {
  const order = await loadOrderFor(orderId, auth, services);
  const amounts = settlementAmounts(order);
  const settlement = order.settlement || null;
  const latestMain = (order.quotes || []).filter((quote) => (quote.kind || 'main') !== 'supplement').slice(-1)[0] || null;
  return {
    workflowLabel: workflowOf(order).label,
    qualityStatus: order.qualityStatus || '',
    completionDeclared: completionDeclared(order),
    started: !!order.startedAt,
    repairCompleted: !!order.repairCompletedAt,
    settled: amounts.settled,
    settlement: settlement ? {
      kind: settlement.kind,
      status: settlement.status,
      quoteTotalYuan: Number(yuanText(settlement.quoteTotalCents)),
      inspectionDiscountYuan: Number(yuanText(settlement.inspectionDiscountCents)),
      otherDiscountYuan: Number(yuanText(settlement.otherDiscountCents)),
      discountReason: settlement.discountReason || '',
      dueYuan: Number(yuanText(settlement.dueCents)),
      paidYuan: Number(yuanText(settlement.paidCents)),
      paymentMethod: settlement.paymentMethod || '',
      differenceReason: settlement.differenceReason || '',
      note: settlement.note || '',
      settledAt: settlement.settledAt || null
    } : null,
    quoteTotalYuan: Number(yuanText(amounts.quoteTotal)),
    supplementTotalYuan: Number(yuanText(amounts.supplementTotal)),
    inspectionDiscountYuan: Number(yuanText(amounts.inspectionDiscount)),
    otherDiscountYuan: Number(yuanText(amounts.otherDiscount)),
    dueYuan: Number(yuanText(amounts.due)),
    paidYuan: Number(yuanText(amounts.paid)),
    diagnosisOnly: !!amounts.diagnosisOnly,
    mainQuoteStatus: latestMain ? latestMain.status : '',
    mainQuoteId: latestMain ? latestMain.id : '',
    diagnosisCandidates: candidateList(order),
    paymentMethods: PAYMENT_METHODS
  };
}

async function settleOrder(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const input = args || {};
  const order = await loadOrderFor(orderId, auth, services);
  const kind = input.kind === 'diagnosis_only' ? 'diagnosis_only' : 'repair';
  const confirmSettled = input.confirmSettled !== false;
  const paymentMethod = cleanText(input.paymentMethod, 20) || 'wechat';
  if (!PAYMENT_METHODS.includes(paymentMethod)) {
    throw badRequest(`收款方式只能是 ${PAYMENT_METHODS.join('/')}`);
  }
  const inspectionDiscount = centsFromYuan(input.inspectionDiscountYuan === undefined ? 0 : input.inspectionDiscountYuan, '诊断费抵扣/免收');
  const otherDiscount = centsFromYuan(input.otherDiscountYuan === undefined ? 0 : input.otherDiscountYuan, '其他减免');
  const discountReason = cleanText(input.discountReason, 500);
  const differenceReason = cleanText(input.differenceReason, 500);
  const note = cleanText(input.note, 1000);
  const authorizationId = cleanText(input.diagnosticAuthorizationId, 80);
  const diagnosisQuoteId = cleanText(input.diagnosisQuoteId, 191);
  const diagnosisQuoteLineId = cleanText(input.diagnosisQuoteLineId, 191);

  let quoteTotal;
  if (kind === 'diagnosis_only') {
    const basis = diagnosisFeeBasis(order, authorizationId, diagnosisQuoteId, diagnosisQuoteLineId);
    if (basis.error) throw badRequest(basis.error);
    quoteTotal = basis.amountCents;
  } else {
    quoteTotal = settlementAmounts(order).quoteTotal;
  }
  const due = Math.max(0, quoteTotal - inspectionDiscount - otherDiscount);
  let paid;
  if (input.paidYuan === undefined || input.paidYuan === null || input.paidYuan === '') {
    if (!confirmSettled) throw badRequest('待收款记录需要填写实收金额（可为 0）');
    paid = due;
  } else {
    paid = centsFromYuan(input.paidYuan, '实收');
  }
  const payload = {
    kind,
    diagnosticAuthorizationId: kind === 'diagnosis_only' ? authorizationId : '',
    diagnosisQuoteId: kind === 'diagnosis_only' ? diagnosisQuoteId : '',
    diagnosisQuoteLineId: kind === 'diagnosis_only' ? diagnosisQuoteLineId : '',
    inspectionDiscount,
    otherDiscount,
    discountReason,
    paid,
    paymentMethod,
    differenceReason,
    note,
    confirmSettled
  };
  await resolved.workflow.settle(orderId, payload, auth);
  const refreshed = await loadOrderFor(orderId, auth, services);
  const link = confirmSettled ? ownerLinkOf(refreshed, 'settlement') : null;
  const title = kind === 'diagnosis_only' ? '诊断/拆检费' : '维修费';
  const receipt = confirmSettled
    ? `${title}已收款结清：应收 ${yuanText(due)} 元，实收 ${yuanText(paid)} 元（${paymentMethod}）`
    : `${title}已记录待收款：应收 ${yuanText(due)} 元，已收 ${yuanText(paid)} 元`;
  return {
    ok: true,
    receipt,
    data: {
      kind,
      dueYuan: Number(yuanText(due)),
      paidYuan: Number(yuanText(paid)),
      settled: confirmSettled,
      paymentMethod,
      ownerLink: link ? { scope: link.scope, path: link.path, expiresIn: link.expiresIn } : null
    },
    cues: [
      { type: confirmSettled ? 'settled' : 'pendingSettlement', stage: 'settlement' },
      { type: 'refresh', stage: 'settlement' }
    ]
  };
}

module.exports = {
  readSettlementState,
  settleOrder,
  PAYMENT_METHODS
};
