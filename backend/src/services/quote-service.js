const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { assertQuoteLines, assertOrderNotDelivered } = require('../domain/rules');
const { toOrderView } = require('../domain/view');
const { confirmedMainQuote, isPrecheckCompleted } = require('../domain/workflow');
const { loadOrder } = require('./order-service');
const { recordAudit } = require('./audit-service');

function quotesOfKind(order, kind) {
  return order.quotes
    .filter((quote) => (quote.kind || 'main') === kind)
    .sort((a, b) => b.version - a.version);
}

function currentOfKind(order, kind) {
  return quotesOfKind(order, kind).find((quote) => quote.status !== 'void') || null;
}

function nextVersion(order, kind) {
  return quotesOfKind(order, kind).reduce((max, quote) => Math.max(max, quote.version || 0), 0) + 1;
}

async function saveAndIssue(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    assertOrderNotDelivered(order);
    if (order.cancelledAt) throw conflict('工单已结束，不能继续报价');
    const kind = payload.kind === 'supplement' ? 'supplement' : 'main';
    const previous = currentOfKind(order, kind);

    if (previous && previous.status === 'confirmed' && kind === 'main') {
      throw conflict('车主已确认的主报价不能修改；新增项目请走补充报价');
    }
    if (kind === 'supplement' && !confirmedMainQuote(order)) {
      throw conflict('主报价确认后才能发起增项报价');
    }
    if (kind === 'supplement' && order.qualityStatus === 'passed') {
      throw conflict('质检已通过；如确需新增项目，请由主管记录返工并重新开工后再发起增项');
    }
    if (!isPrecheckCompleted(order)) {
      throw conflict('请先完成预检，再进入报价');
    }
    assertQuoteLines(payload.lines, order.photos);

    const hasInspectionFee = payload.lines.some((line) => line.kind === 'inspection');
    if (kind === 'supplement' && hasInspectionFee) {
      throw badRequest('增项报价不能新增深度诊断/拆检费；该费用须在施工前单独授权');
    }
    let authorization = null;
    if (hasInspectionFee) {
      if (!payload.diagnosticAuthorizationId) {
        throw badRequest('请先完成深度诊断/拆检费的事前告知与车主确认');
      }
      authorization = await tx.diagnosticAuthorization.findFirst({
        where: { id: payload.diagnosticAuthorizationId, orderId: order.id, status: 'confirmed' }
      });
      if (!authorization) throw badRequest('深度诊断/拆检授权不存在或尚未确认');
      const inspectionLine = payload.lines.find((line) => line.kind === 'inspection');
      if (authorization.amountCents !== inspectionLine.price) {
        throw badRequest('报价中的深度诊断/拆检费必须与事前授权金额一致');
      }
      if (authorization.feeTerms !== inspectionLine.feeTerms.trim()) {
        throw badRequest('诊断/拆检费条款必须与车主事前确认的内容一致；变更条款请重新授权');
      }
    }

    if (previous && previous.status === 'sent') {
      await tx.repairQuote.update({ where: { id: previous.id }, data: { status: 'void' } });
      await recordAudit(tx, {
        auth,
        orderId,
        action: 'quote.voided',
        text: `${kind === 'supplement' ? '补充报价' : '主报价'} v${previous.version} 已作废，重新编辑`
      });
    }

    const totalCents = payload.lines.reduce((sum, line) => sum + line.qty * line.price, 0);
    const version = nextVersion(order, kind);
    const quoteId = `q_${crypto.randomUUID()}`;
    await tx.repairQuote.create({
      data: {
        id: quoteId,
        orderId,
        kind,
        status: 'sent',
        totalCents,
        version,
        diagnosticAuthorizationId: authorization ? authorization.id : null,
        issuedAt: new Date(),
        lines: {
          create: payload.lines.map((line, index) => ({
            id: `l_${crypto.randomUUID()}`,
            kind: line.kind || 'repair',
            name: line.name.trim(),
            qty: line.qty,
            priceCents: line.price,
            feeTerms: line.kind === 'inspection' ? line.feeTerms.trim() : null,
            supplyType: line.kind === 'repair' ? line.supplyType : 'service',
            partSource: line.kind === 'repair' ? line.partSource : '',
            partBrand: line.kind === 'repair' ? line.partBrand : '',
            partModel: line.kind === 'repair' ? line.partModel : '',
            warranty: line.kind === 'repair' ? line.warranty : '',
            evidencePhotoId: line.evidence && line.evidence.photoId ? line.evidence.photoId : null,
            evidenceNote: line.evidence && line.evidence.note ? line.evidence.note.trim() : null,
            sortOrder: index
          }))
        }
      }
    });

    await tx.repairOrder.update({ where: { id: orderId }, data: { intakeLocked: true } });
    await recordAudit(tx, {
      auth,
      orderId,
      action: kind === 'supplement' ? 'quote.supplement_issued' : 'quote.issued',
      text: `${kind === 'supplement' ? '增项报价' : '报价'} v${version} 已发出，等待车主确认`
    });
  });

  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function confirmQuoteById(orderId, quoteId, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    assertOrderNotDelivered(order);
    if (order.cancelledAt) throw conflict('工单已结束');
    const quote = order.quotes.find((item) => item.id === quoteId);
    if (!quote) throw notFound('报价不存在');
    if (quote.status === 'confirmed') return;
    if (quote.status !== 'sent') throw conflict('当前报价不在待确认状态');

    await tx.repairQuote.update({
      where: { id: quote.id },
      data: {
        status: 'confirmed',
        confirmedAt: new Date(),
        confirmedByName: '车主本人',
        confirmChannel: 'face'
      }
    });

    await recordAudit(tx, {
      auth,
      orderId,
      action: quote.kind === 'supplement' ? 'quote.supplement_confirmed' : 'quote.confirmed',
      text: quote.kind === 'supplement'
        ? `店员${auth.actorName || auth.name}当面记录车主同意追加项目及补充报价`
        : `店员${auth.actorName || auth.name}当面记录车主确认报价`,
      channel: 'merchant_proxy'
    });
  });

  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function confirm(orderId, auth) {
  const order = await loadOrder(orderId, auth.storeId);
  const quote = currentOfKind(order, 'main');
  if (!quote) throw conflict('还没有可确认的报价');
  return confirmQuoteById(orderId, quote.id, auth);
}

async function rejectQuote(orderId, quoteId, reason, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    const quote = order.quotes.find((item) => item.id === quoteId && item.status === 'sent');
    if (!quote) throw conflict('只能拒绝待确认的报价');
    await tx.repairQuote.update({
      where: { id: quote.id },
      data: { status: 'rejected', rejectedAt: new Date(), rejectionReason: reason }
    });
    await recordAudit(tx, {
      auth,
      orderId,
      action: quote.kind === 'supplement' ? 'quote.supplement_rejected' : 'quote.rejected',
      text: `店员${auth.actorName || auth.name}记录：${quote.kind === 'supplement' ? '车主本次不处理增项' : '车主未接受报价'}；原因：${reason}`,
      channel: 'merchant_proxy'
    });
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

module.exports = { saveAndIssue, confirm, confirmQuoteById, rejectQuote, currentOfKind };
