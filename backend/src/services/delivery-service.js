const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { assertHandover } = require('../domain/rules');
const { toOrderView, caseGeneratedContent, CASE_SUMMARY_VERSION } = require('../domain/view');
const { parseFinalMileage, completionCleaningConfirmed } = require('../domain/evidence');
const { badRequest } = require('../lib/http-error');
const { loadOrder } = require('./order-service');
const { recordAudit } = require('./audit-service');
const { appendNodePhotos } = require('./evidence-service');
const { localDraft, assertSettlementTextConsistent } = require('./delivery-report-ai-service');

function diagnosisOnlyFor(order) {
  return !!(order.settlement && order.settlement.kind === 'diagnosis_only');
}

function createCaseData(order, caseId, payload) {
  const generated = caseGeneratedContent(order, payload);
  // 发布前提示只在店员读取案例时实时计算，不是 PublicCase 的持久化字段。
  const { sections, completenessTips, ...facts } = generated;
  return {
    ...facts,
    // 新草稿已使用当前生成规则，不能再被当成需要额外保存一次的历史草稿。
    summaryVersion: facts.summaryVersion === undefined ? CASE_SUMMARY_VERSION : facts.summaryVersion,
    id: caseId,
    orderId: order.id,
    storeId: order.storeId,
    status: 'draft',
    qualityScore: 70,
    privacyPassed: false,
    privacyBlockReasons: ['待完成真实图片脱敏与内容机审'],
    sections: {
      create: sections.map((section) => ({
        sectionKey: section.sectionKey,
        title: section.title,
        body: section.body,
        sortOrder: section.sortOrder,
        source: 'generated'
      }))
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
    const diagnosisOnly = diagnosisOnlyFor(order);
    // 竣工已确认车容、工具与随车物品时直接引用竣工结论，交车记录不再重复确认。
    const cleanedFromCompletion = !diagnosisOnly && completionCleaningConfirmed(order);
    const cleaned = !!payload.cleaned || cleanedFromCompletion;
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
        cleaned,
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
        : `店员${auth.actorName || auth.name}现场记录车主交车确认；里程、车况、旧件、未施工项和质保告知已归档${cleanedFromCompletion ? '，车容与随车物品引用竣工检验结论' : ''}，案例草稿已生成`,
      channel: 'merchant_proxy'
    });
  });

  return toOrderView(await loadOrder(orderId, auth.storeId));
}

module.exports = { handover, createCaseData };
