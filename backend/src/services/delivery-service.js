const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { assertHandover } = require('../domain/rules');
const { toOrderView } = require('../domain/view');
const { parseFinalMileage } = require('../domain/evidence');
const { badRequest } = require('../lib/http-error');
const { loadOrder } = require('./order-service');
const { recordAudit } = require('./audit-service');
const { appendNodePhotos } = require('./evidence-service');
const { localDraft, assertSettlementTextConsistent } = require('./delivery-report-ai-service');
const { lineDecision, agreedQuoteTotal } = require('../domain/owner-decisions');

function diagnosisOnlyFor(order) {
  return !!(order.settlement && order.settlement.kind === 'diagnosis_only');
}

function createCaseData(order, caseId, payload) {
  const confirmedQuotes = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
  const lines = confirmedQuotes.flatMap((quote) => (quote.lines || [])
    .filter((line) => lineDecision(line, quote) === 'agree'));
  const repairLines = lines.filter((line) => (line.kind || 'repair') === 'repair');
  const firstLine = repairLines[0];
  const quoteTotal = confirmedQuotes.reduce((sum, quote) => sum + agreedQuoteTotal(quote), 0);
  const firstFinding = order.inspectionItems.find((item) => item.state === 'fix' || item.state === 'watch');
  const vehicle = `${order.vehicle.brand} ${order.vehicle.model}`.trim();
  const title = `${vehicle || order.plateNumber}：${firstLine ? firstLine.name : '维修记录'}`;
  const partTexts = repairLines
    .filter((line) => line.supplyType === 'parts' && (line.partBrand || line.partModel))
    .map((line) => `${line.name}：${[line.partBrand, line.partModel].filter(Boolean).join(' / ')}`);
  const workTexts = (order.repairWorks || [])
    .filter((work) => work.completedAt)
    .map((work) => `${work.name}${work.note ? `：${work.note}` : '：已完成并留存施工影像'}`);
  const solution = repairLines.map((line) => line.name).slice(0, 4).join('、') || '施工内容待补充';

  return {
    id: caseId,
    orderId: order.id,
    storeId: order.storeId,
    title,
    vehicle,
    symptom: order.ownerRequest || (firstFinding ? firstFinding.name : '车主诉求待补充'),
    solution,
    priceCents: quoteTotal,
    status: 'draft',
    qualityScore: 70,
    privacyPassed: false,
    privacyBlockReasons: ['待完成真实图片脱敏与内容机审'],
    sections: {
      create: [
        { sectionKey: 'intake', title: '车主诉求', body: order.ownerRequest || '未补充', sortOrder: 0 },
        { sectionKey: 'finding', title: '检查发现', body: firstFinding ? `${firstFinding.name}${firstFinding.note ? `：${firstFinding.note}` : ''}` : '本单未记录异常检测发现。', sortOrder: 1 },
        { sectionKey: 'quote', title: '配件与报价', body: [`已确认项目 ${repairLines.length} 项，报价合计 ${(quoteTotal / 100).toFixed(2)} 元。`].concat(partTexts).join('\n'), sortOrder: 2 },
        { sectionKey: 'repair', title: '施工', body: [
          workTexts.join('\n') || solution,
          payload && payload.completedItems ? `交车完成说明：${payload.completedItems}` : ''
        ].filter(Boolean).join('\n'), sortOrder: 3 },
        { sectionKey: 'delivery', title: '质检与交车', body: [
          `质检：${order.qualityNote || '已完成核验并合格'}`,
          payload && payload.reworkQuality ? `返工与质量：${payload.reworkQuality}` : '',
          payload && payload.unprocessed ? `本次未处理：${payload.unprocessed}` : '',
          payload && payload.warrantyNote ? `质保与后续注意：${payload.warrantyNote}` : '',
          payload && payload.settlementNote ? `费用说明：${payload.settlementNote}` : ''
        ].filter(Boolean).join('\n'), sortOrder: 4 }
      ]
    }
  };
}

async function handover(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    assertHandover(order, payload);
    assertSettlementTextConsistent(order, payload.settlementNote);

    const now = new Date();
    const finalMileage = parseFinalMileage(payload.finalMileage, order.intakeMileage);
    const deliveryPhotos = payload.photos.map((photo) => {
      const evidenceKind = photo.evidenceKind || 'delivery';
      if (!['delivery', 'dashboard', 'belongings'].includes(evidenceKind)) {
        throw badRequest('交车照片用途不正确');
      }
      return { ...photo, evidenceKind };
    });
    await appendNodePhotos(tx, order, deliveryPhotos, { stage: 'delivery', evidenceKind: 'delivery' });
    await tx.deliveryReport.create({
      data: {
        id: `r_${crypto.randomUUID()}`,
        orderId,
        oldParts: payload.oldParts,
        cleaned: payload.cleaned,
        settled: payload.settled,
        note: payload.note,
        finalMileage,
        fuelLevel: payload.fuelLevel || '',
        pendingConfirmed: !diagnosisOnlyFor(order) ? payload.pendingConfirmed : true,
        warrantyConfirmed: !diagnosisOnlyFor(order) ? payload.warrantyConfirmed : true,
        ownerConfirmed: payload.ownerConfirmed,
        warrantyNote: !diagnosisOnlyFor(order) ? payload.warrantyNote : '',
        completedItems: diagnosisOnlyFor(order) ? '' : (payload.completedItems || localDraft(order, 'completed')),
        reworkQuality: diagnosisOnlyFor(order) ? '' : (payload.reworkQuality || localDraft(order, 'quality')),
        unprocessed: diagnosisOnlyFor(order) ? '' : (payload.unprocessed || localDraft(order, 'unprocessed')),
        settlementNote: payload.settlementNote || localDraft(order, 'settlement'),
        aiSectionsUsed: payload.aiSectionsUsed || [],
        recordedByName: auth.actorName || auth.name || '',
        deliveredAt: now
      }
    });

    await tx.repairOrder.update({
      where: { id: orderId },
      data: { deliveredAt: now }
    });

    const diagnosisOnly = diagnosisOnlyFor(order);
    if (!diagnosisOnly) {
      const existingCase = await tx.publicCase.findFirst({
        where: { orderId, storeId: auth.storeId }
      });
      if (!existingCase) {
        await tx.publicCase.create({ data: createCaseData(order, `c_${crypto.randomUUID()}`, payload) });
      }
    }

    await recordAudit(tx, {
      auth,
      orderId,
      action: 'delivery.completed',
      text: diagnosisOnly
        ? `店员${auth.actorName || auth.name}现场记录车主提车确认；复原、物品交接及车况影像已归档，未生成维修案例`
        : `店员${auth.actorName || auth.name}现场记录车主交车确认；里程、车况、旧件、未施工项和质保告知已归档，案例草稿已生成`,
      channel: 'merchant_proxy'
    });
  });

  return toOrderView(await loadOrder(orderId, auth.storeId));
}

module.exports = { handover, createCaseData };
