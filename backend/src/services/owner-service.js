const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound, HttpError } = require('../lib/http-error');
const { toOrderView } = require('../domain/view');
const { settlementAmounts } = require('../domain/workflow');
const { lineDecision } = require('../domain/owner-decisions');
const { loadOrder } = require('./order-service');
const quotes = require('./quote-service');
const { recordAudit } = require('./audit-service');
const ownerAccess = require('./owner-access-service');
const storage = require('./storage-service');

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

function publicLine(line, quote) {
  return {
    id: line.id,
    kind: line.kind || 'repair',
    name: line.kind === 'inspection' ? '深度诊断/拆检费' : line.name,
    qty: line.qty,
    price: line.priceCents,
    amount: line.qty * line.priceCents,
    feeTerms: line.feeTerms || '',
    supplyType: line.supplyType || 'service',
    partSource: line.partSource || '',
    partBrand: line.partBrand || '',
    partModel: line.partModel || '',
    warranty: line.warranty || '',
    evidenceNote: line.evidenceNote || '',
    decision: lineDecision(line, quote),
    decisionNote: line.decisionNote || '',
    decidedAt: line.decidedAt || null
  };
}

async function getQuote(token, quoteId) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'quote');
  const order = await loadOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  const selectedQuoteId = quoteId || payload.quoteId || '';
  if (payload.quoteId && quoteId && quoteId !== payload.quoteId) {
    throw new HttpError(403, '该链接只能查看对应的报价单', 'OWNER_QUOTE_SCOPE_FORBIDDEN');
  }
  const quote = quoteForOwner(order, selectedQuoteId);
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
      lines: (quote.lines || []).map((line) => publicLine(line, quote))
    },
    canDecide: quote.status === 'sent' && !order.deliveredAt && !order.cancelledAt
  };
}

async function decideQuote(token, quoteId, body) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'quote');
  const order = await loadOrder(payload.orderId, payload.storeId);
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

function reportFacts(order) {
  const report = order.report;
  if (!report) return null;
  const amounts = settlementAmounts(order);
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
      source: '遗留观察'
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
    finalMileage: report.finalMileage || order.intakeMileage || 0,
    intakeMileage: order.intakeMileage || 0,
    fuelLevel: report.fuelLevel || '',
    warrantyNote: report.warrantyNote || '',
    note: report.note || '',
    sections: [
      { key: 'completed', title: '已完成与验证', body: report.completedItems || '', missing: !report.completedItems },
      { key: 'quality', title: '返工与质量记录', body: report.reworkQuality || '', missing: !report.reworkQuality },
      { key: 'unprocessed', title: '本次未处理建议', body: report.unprocessed || '', missing: !report.unprocessed },
      { key: 'warranty', title: '质保与后续建议', body: report.warrantyNote || '', missing: !report.warrantyNote },
      { key: 'settlement', title: '费用与结算说明', body: report.settlementNote || '', missing: !report.settlementNote }
    ],
    completed,
    unprocessed,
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
    ownerSignatureUrl: report.ownerSignatureUrl
      ? storage.displayUrl(report.ownerSignatureUrl, order.storeId)
      : '',
    ownerSignedAt: report.ownerSignedAt || null,
    ownerSignName: report.ownerSignName || '',
    canSign: !report.ownerSignedAt && !!order.deliveredAt && amounts.settled,
    deliveryPhotos
  };
}

async function getReport(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'report');
  const order = await loadOrder(payload.orderId, payload.storeId);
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

async function signReport(token, body, signatureFile) {
  const payload = ownerAccess.verifyOwnerToken(token);
  requireScope(payload, 'report');
  const order = await loadOrder(payload.orderId, payload.storeId, undefined, false);
  ownerAccess.assertOwnerOrder(payload, order);
  if (!order.report) throw conflict('交车报告尚未生成');
  if (order.report.ownerSignedAt) return getReport(token);
  if (!order.deliveredAt || !order.settlement || order.settlement.status !== 'settled') {
    throw conflict('车辆交付且费用结清后才能签字');
  }
  const confirmed = body.confirmed === true || body.confirmed === 'true';
  if (!confirmed) throw badRequest('请先阅读并确认交车内容');
  if (!signatureFile || !signatureFile.buffer || !signatureFile.buffer.length) {
    throw badRequest('请完成手写签名');
  }
  const name = String(body.name || '车主').trim().slice(0, 40) || '车主';
  const saved = await storage.saveImage(
    order.storeId,
    signatureFile.buffer,
    ownerAccess.randomSignatureName(),
    'delivery'
  );

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM DeliveryReport WHERE orderId = ${order.id} FOR UPDATE`;
    const current = await tx.deliveryReport.findUnique({ where: { orderId: order.id } });
    if (!current) throw conflict('交车报告不存在');
    if (current.ownerSignedAt) return;
    await tx.deliveryReport.update({
      where: { id: current.id },
      data: {
        ownerConfirmed: true,
        ownerSignatureUrl: saved.url,
        ownerSignedAt: new Date(),
        ownerSignName: name
      }
    });
    await recordAudit(tx, {
      auth: { storeId: order.storeId, actorName: `${name}（车主专属链接）` },
      actorId: null,
      orderId: order.id,
      action: 'delivery.owner_signed',
      text: '车主通过专属链接核对交车报告并手写签名；签名图片已归档',
      channel: 'owner_link'
    });
  });
  return getReport(token);
}

module.exports = { getQuote, decideQuote, getReport, signReport, reportFacts };
