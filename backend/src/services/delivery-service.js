const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { assertHandover } = require('../domain/rules');
const { toOrderView, caseGeneratedContent, CASE_SUMMARY_VERSION } = require('../domain/view');
const { parseFinalMileage } = require('../domain/evidence');
const { badRequest } = require('../lib/http-error');
const { loadOrder } = require('./order-service');
const { recordAudit } = require('./audit-service');
const { appendNodePhotos } = require('./evidence-service');
const { localDraft, assertSettlementTextConsistent } = require('./delivery-report-ai-service');
const reminders = require('./reminder-service');

function diagnosisOnlyFor(order) {
  return !!(order.settlement && order.settlement.kind === 'diagnosis_only');
}

function createCaseData(order, caseId, payload) {
  const generated = caseGeneratedContent(order, payload);
  // 发布前提示只在店员读取案例时实时计算，不是 PublicCase 的持久化字段。
  const { sections, completenessTips, ...facts } = generated;
  // 先落一版「工单事实保底稿」，进入案例页立刻能看到正文和 FAQ；AI 生成完成后覆盖。
  const fallback = require('./case-generation-service').fallbackContent({ order, payload });
  return {
    ...facts,
    // 新草稿已使用当前生成规则，不能再被当成需要额外保存一次的历史草稿。
    summaryVersion: facts.summaryVersion === undefined ? CASE_SUMMARY_VERSION : facts.summaryVersion,
    id: caseId,
    orderId: order.id,
    storeId: order.storeId,
    status: 'draft',
    // 新模板：标题 + 图片 + 正文 + FAQ；正文由 AI 按工单事实生成。
    templateVersion: 2,
    aiStatus: 'pending',
    aiStep: '',
    qualityScore: 0,
    privacyPassed: false,
    privacyBlockReasons: [],
    faq: fallback.faq,
    caseFacts: fallback.caseFacts,
    sections: {
      create: [{
        sectionKey: 'body',
        title: '维修记录',
        body: fallback.bodyText,
        sortOrder: 0,
        source: 'generated'
      }]
    }
  };
}

async function handover(orderId, payload, auth) {
  let createdCaseId = null;
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    assertHandover(order, payload);

    const now = new Date();
    const finalMileage = parseFinalMileage(payload.finalMileage, order.intakeMileage);
    const diagnosisOnly = diagnosisOnlyFor(order);
    // 已完成项目、竣工检验与路试、未处理项、费用说明均按本单事实自动拼装，不接受重复改写，避免与施工/结算记录打架。
    const completedItems = diagnosisOnly ? '' : localDraft(order, 'completed');
    const reworkQuality = diagnosisOnly ? '' : localDraft(order, 'quality');
    const unprocessed = diagnosisOnly ? '' : localDraft(order, 'unprocessed');
    const settlementNote = localDraft(order, 'settlement');
    assertSettlementTextConsistent(order, settlementNote);
    const warrantyNote = !diagnosisOnly ? String(payload.warrantyNote || '').trim() : '';
    // 工具/物品归位核对与车内外清洁都是交车交接动作，由交车勾选直接写入。
    const cleaned = !!payload.cleaned;
    const cleaningDone = !!payload.cleaningDone;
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
        cleaningDone,
        settled: true,
        note: payload.note || '',
        finalMileage,
        fuelLevel: payload.fuelLevel || '',
        pendingConfirmed: !diagnosisOnly ? payload.pendingConfirmed : true,
        warrantyConfirmed: !diagnosisOnly ? payload.warrantyConfirmed : true,
        ownerConfirmed: payload.ownerConfirmed,
        warrantyNote,
        completedItems,
        reworkQuality,
        unprocessed,
        settlementNote,
        aiSectionsUsed: [],
        recordedByName: auth.actorName || auth.name || '',
        deliveredAt: now
      }
    });

    await tx.repairOrder.update({
      where: { id: orderId },
      data: { deliveredAt: now }
    });

    // 交车即进入售后：同一事务里生成「回访 + 保养」两条提醒；按 orderId + type 幂等，诊断单只做回访。
    await reminders.createDeliveryReminders(tx, order, { deliveredAt: now, finalMileage, diagnosisOnly });

    if (!diagnosisOnly) {
      const existingCase = await tx.publicCase.findFirst({
        where: { orderId, storeId: auth.storeId }
      });
      if (!existingCase) {
        const casePayload = { ...payload, completedItems, reworkQuality, unprocessed, settlementNote, warrantyNote };
        const caseId = `c_${crypto.randomUUID()}`;
        await tx.publicCase.create({ data: createCaseData(order, caseId, casePayload) });
        createdCaseId = caseId;
      }
    }

    await recordAudit(tx, {
      auth,
      orderId,
      action: 'delivery.completed',
      text: diagnosisOnly
        ? `店员${auth.actorName || auth.name}现场记录车主提车确认；复原、物品交接及车况影像已归档，未生成维修案例`
        : `店员${auth.actorName || auth.name}现场记录车主交车确认；里程、物品核对、车况、旧件、未施工项和质保告知已归档，案例草稿已生成`,
      channel: 'merchant_proxy'
    });
  });

  // 交车后自动生成案例正文：不阻塞交车响应，生成失败时回退为工单事实保底。
  if (createdCaseId) {
    require('./case-generation-service').startGeneration(createdCaseId, auth).catch((error) => {
      console.error('[delivery] case generation failed', error && (error.code || error.message));
    });
  }

  return toOrderView(await loadOrder(orderId, auth.storeId));
}

module.exports = { handover, createCaseData };
