const test = require('node:test');
const assert = require('node:assert/strict');
const ownerService = require('../src/services/owner-service');
const { settlementFacts } = ownerService;
const { createOwnerToken, verifyOwnerToken } = require('../src/services/owner-access-service');

function line(id, quoteId, extra = {}) {
  return {
    id, quoteId, kind: 'repair', name: id, qty: 1, priceCents: 10000,
    decision: 'agree', ...extra
  };
}

function baseOrder(extra = {}) {
  return {
    id: 'o1', storeId: 's1', plateNumber: '浙A12345', ownerPhone: '13800000000',
    vehicle: { brand: '大众', model: '朗逸' },
    store: { name: '测试门店', address: '测试路 1 号', phone: '0571-88888888' },
    quotes: [], repairWorks: [], diagnosticAuthorizations: [],
    settlement: null, report: null, deliveredAt: null, cancelledAt: null,
    startedAt: new Date('2026-12-09T02:30:00Z'), repairCompletedAt: new Date('2026-12-09T05:00:00Z'),
    qualityStatus: 'passed', precheckCompletedAt: new Date('2026-12-09T01:00:00Z'),
    ...extra
  };
}

function repairOrder() {
  const main = {
    id: 'q_main', kind: 'main', status: 'confirmed', version: 1, totalCents: 45000,
    lines: [
      line('l_repair', 'q_main', { name: '更换刹车片', qty: 2, priceCents: 10000 }),
      line('l_inspection', 'q_main', { kind: 'inspection', name: '深度诊断/拆检费', priceCents: 10000 }),
      line('l_defer', 'q_main', { name: '暂缓项目', decision: 'defer', priceCents: 5000 }),
      line('l_reject', 'q_main', { name: '不做项目', decision: 'reject', decisionNote: '暂不处理', priceCents: 5000 })
    ]
  };
  const supplement = {
    id: 'q_s1', kind: 'supplement', status: 'confirmed', version: 1, totalCents: 28000,
    lines: [
      line('l_addon', 'q_s1', { name: '更换空调滤芯', priceCents: 18000 }),
      line('l_addon_reject', 'q_s1', { name: '未接受增项', decision: 'reject', priceCents: 10000 })
    ]
  };
  const rejectedSupplement = {
    id: 'q_s2', kind: 'supplement', status: 'rejected', version: 2, rejectionReason: '本次不做',
    lines: [line('l_s2', 'q_s2', { name: '拒绝的增项', decision: 'reject', priceCents: 12000 })]
  };
  const pendingQuote = {
    id: 'q_s3', kind: 'supplement', status: 'sent', version: 3,
    lines: [line('l_s3', 'q_s3', { name: '仍待确认增项', priceCents: 9000 })]
  };
  const settlement = {
    id: 'st1', kind: 'repair', status: 'pending', quoteTotalCents: 48000,
    inspectionDiscountCents: 10000, otherDiscountCents: 0, discountReason: '维修后抵扣诊断费',
    dueCents: 38000, paidCents: 0, paymentMethod: 'wechat', settledAt: null,
    receivedByName: '', ownerPaymentNotifiedAt: null, ownerPaymentNote: '',
    differenceReason: ''
  };
  return baseOrder({
    quotes: [main, supplement, rejectedSupplement, pendingQuote],
    repairWorks: [
      { id: 'w1', quoteLineId: 'l_repair', completedAt: new Date('2026-12-09T04:00:00Z') },
      { id: 'w2', quoteLineId: 'l_addon', completedAt: new Date('2026-12-09T04:30:00Z') }
    ],
    settlement
  });
}

test('O4 只统计当前已确认主报价与已同意增项，减免和应收口径一致', () => {
  const result = settlementFacts(repairOrder());
  assert.equal(result.amounts.mainItemsTotal, 20000);
  assert.equal(result.amounts.supplementTotal, 18000);
  assert.equal(result.amounts.inspectionFeeTotal, 10000);
  assert.equal(result.amounts.inspectionDiscount, 10000);
  assert.equal(result.amounts.quoteTotal, 48000);
  assert.equal(result.amounts.due, 38000);
  assert.equal(result.feeGroups.find((group) => group.key === 'main').amount, 20000);
  assert.equal(result.feeGroups.find((group) => group.key === 'supplement').amount, 18000);
  assert.equal(result.feeGroups.find((group) => group.key === 'inspection').amount, 10000);
  assert.equal(result.feeGroups.find((group) => group.key === 'inspection_discount').amount, -10000);
  assert.equal(result.items.length, 3);
  assert.deepEqual(result.items.map((item) => item.id), ['l_repair', 'l_inspection', 'l_addon']);
  assert.equal(result.canNotify, true);
  assert.equal(result.settlementStatus, 'pending');
});

test('O4 不虚构材料/工时/加工四分项，未同意和待确认项目均不计费', () => {
  const result = settlementFacts(repairOrder());
  assert.equal(result.materialFeeCents, undefined);
  assert.equal(result.laborFeeCents, undefined);
  assert.equal(result.processingFeeCents, undefined);
  assert.equal(result.feeGroups.some((group) => ['material', 'labor', 'processing'].includes(group.key)), false);
  assert.equal(result.unprocessed.length, 4, '主报价暂缓/不做、增项不做及整张拒绝增项分别列出');
  assert.equal(result.unprocessed.every((item) => item.statusLabel.includes('不计费')), true);
  assert.equal(result.pendingItems.length, 1);
  assert.equal(result.pendingItems[0].id, 'l_s3');
  assert.equal(JSON.stringify(result).includes('13800000000'), false);
  assert.equal(result.storeAddress, '测试路 1 号');
  assert.equal(result.storePhone, '0571-88888888');
});

test('历史结算与逐项金额有差额时单列其他已确认费用，不挤压或虚构项目', () => {
  const order = repairOrder();
  order.settlement.quoteTotalCents = 50000;
  const result = settlementFacts(order);
  const other = result.feeGroups.find((group) => group.key === 'other_confirmed');
  assert.ok(other);
  assert.equal(other.amount, 2000);
  assert.equal(result.amounts.quoteTotal, 50000);
});

test('已结清或尚未生成结算单时，车主不能重复发起付款告知', () => {
  const settledOrder = repairOrder();
  settledOrder.settlement.status = 'settled';
  settledOrder.settlement.settledAt = new Date('2026-12-09T06:00:00Z');
  settledOrder.settlement.paidCents = 38000;
  settledOrder.settlement.receivedByName = '陈师傅';
  const settled = settlementFacts(settledOrder);
  assert.equal(settled.amounts.settled, true);
  assert.equal(settled.canNotify, false);
  assert.equal(settled.payment.methodLabel, '微信支付');
  assert.equal(settled.payment.receivedByName, '陈师傅');

  const noSettlement = settlementFacts(baseOrder({ quotes: repairOrder().quotes }));
  assert.equal(noSettlement.settlementStatus, 'not_created');
  assert.equal(noSettlement.canNotify, false);
});

test('仅诊断/拆检结算展示事前授权费用，不混入维修项目', () => {
  const order = baseOrder({
    diagnosticAuthorizations: [{
      id: 'da1', kind: 'deep_diagnosis', amountCents: 10000,
      feeTerms: '拆解前确认，不修可抵检测费', status: 'confirmed',
      confirmedAt: new Date('2026-12-09T01:30:00Z')
    }],
    settlement: {
      id: 'st2', kind: 'diagnosis_only', status: 'pending', diagnosticAuthorizationId: 'da1',
      quoteTotalCents: 10000, inspectionDiscountCents: 0, otherDiscountCents: 0,
      dueCents: 10000, paidCents: 0, paymentMethod: 'cash', ownerPaymentNotifiedAt: null
    }
  });
  const result = settlementFacts(order);
  assert.equal(result.diagnosisOnly, true);
  assert.equal(result.amounts.quoteTotal, 10000);
  assert.equal(result.amounts.due, 10000);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'da1');
  assert.equal(result.items[0].amount, 10000);
  assert.equal(result.amounts.mainItemsTotal, 0);
  assert.equal(result.unprocessed.length, 0);
  assert.equal(result.pendingItems.length, 0);

  const previouslyConfirmed = repairOrder();
  previouslyConfirmed.settlement = {
    ...previouslyConfirmed.settlement,
    kind: 'diagnosis_only', diagnosticAuthorizationId: 'da1', quoteTotalCents: 10000,
    inspectionDiscountCents: 0, dueCents: 10000
  };
  previouslyConfirmed.diagnosticAuthorizations = order.diagnosticAuthorizations;
  const diagnosisAfterQuote = settlementFacts(previouslyConfirmed);
  assert.equal(diagnosisAfterQuote.items.length, 1);
  assert.equal(diagnosisAfterQuote.items[0].id, 'da1');
  assert.equal(diagnosisAfterQuote.amounts.quoteTotal, 10000);
  assert.equal(diagnosisAfterQuote.amounts.due, 10000);
  assert.equal(diagnosisAfterQuote.unprocessed.length, 0, '改走诊断结束时不再展示原维修报价的未做决定');
});

test('仅诊断报价结算按 settlement 保存的报价和行生成凭证，多版本时不串单', () => {
  const q1 = {
    id: 'q1', kind: 'main', status: 'confirmed', version: 1,
    lines: [line('l1', 'q1', { kind: 'inspection', priceCents: 10000 })]
  };
  const q2 = {
    id: 'q2', kind: 'main', status: 'confirmed', version: 2,
    lines: [line('l2', 'q2', { kind: 'inspection', priceCents: 20000, feeTerms: '查不出原因不付' })]
  };
  const order = baseOrder({
    quotes: [q1, q2],
    settlement: {
      id: 'st_q', kind: 'diagnosis_only', status: 'pending',
      diagnosticAuthorizationId: null, diagnosisQuoteId: 'q1', diagnosisQuoteLineId: 'l1',
      quoteTotalCents: 10000, inspectionDiscountCents: 0, otherDiscountCents: 0,
      dueCents: 10000, paidCents: 0, paymentMethod: 'wechat', ownerPaymentNotifiedAt: null
    }
  });
  const result = settlementFacts(order);
  assert.equal(result.diagnosisOnly, true);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'l1');
  assert.equal(result.items[0].amount, 10000);
  assert.equal(result.items[0].quoteId, 'q1');
  assert.equal(result.items[0].confirmationSource, 'quote');
  assert.equal(result.amounts.quoteTotal, 10000);
});

test('settlement 凭证独立映射到车主结算页，不能替代其他 scope', () => {
  const order = { id: 'o1', storeId: 's1' };
  const link = createOwnerToken(order, 'settlement');
  const payload = verifyOwnerToken(link.token);
  assert.equal(payload.scope, 'settlement');
  assert.match(link.path, /^\/pages\/owner\/settlement\/index\?token=/);
  const progress = createOwnerToken(order, 'progress');
  assert.equal(verifyOwnerToken(progress.token).scope, 'progress');
  assert.equal(typeof ownerService.getSettlement, 'function');
  assert.equal(typeof ownerService.notifyOwnerPayment, 'function');
});
