const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { reviewCase, assertBatchUsable } = require('./case-review');
const { lineDecision, lineAmount } = require('../domain/owner-decisions');
const { caseDetailInclude } = require('./case-service');
const storage = require('./storage-service');
const { recordAudit } = require('./audit-service');

function versionOf(payload, fallback) {
  const raw = payload && (payload.expectedVersion ?? payload.contentVersion);
  const value = raw === undefined || raw === null || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < 1) throw badRequest('案例内容版本不正确');
  return value;
}

function reviewTextView(item) {
  const amounts = item.amountSummary || {};
  return {
    title: item.title,
    vehicle: item.vehicle || '',
    summary: item.summary || '',
    questionTitle: item.questionTitle || '',
    serviceName: item.serviceName || '',
    symptom: item.symptom,
    solution: item.solution,
    priceNote: item.priceNote || amounts.priceNote || '',
    fields: (amounts.projects || []).map((project, index) => ({
      fieldKey: `amounts.projects.${index}.name`,
      field: `公开项目 ${index + 1} 名称`,
      body: project.name || ''
    })).concat((item.images || []).map((image, index) => ({
      fieldKey: `images.${image.id || index}.caption`,
      field: `公开图片 ${index + 1} 说明`,
      body: image.caption || ''
    }))),
    sections: (item.sections || []).map((section) => ({
      sectionKey: section.sectionKey,
      key: section.sectionKey,
      title: section.title,
      body: section.body
    }))
  };
}

function decisionFactsOf(order) {
  const result = { deferred: [], rejected: [], unconfirmed: [] };
  (order.quotes || []).forEach((quote) => {
    (quote.lines || []).forEach((line) => {
      const decision = lineDecision(line, quote);
      if (decision === 'agree') return;
      const entry = {
        name: line.name,
        amountCents: lineAmount(line),
        note: line.decisionNote || ''
      };
      if (decision === 'defer') result.deferred.push(entry);
      else if (decision === 'reject') result.rejected.push(entry);
      else result.unconfirmed.push(entry);
    });
  });
  return result;
}

function factsOf(item) {
  const order = item.order || {};
  const amounts = item.amountSummary || {};
  const settlement = order.settlement || null;
  const report = order.report || null;
  return {
    vehicle: item.vehicle,
    title: item.title,
    originalOwnerRequest: order.ownerRequest || item.symptom || '',
    agreedItemCount: item.agreedItemCount || amounts.agreedItemCount || 0,
    amounts: {
      currency: 'CNY',
      mainQuoteCents: item.mainQuoteCents || amounts.mainQuoteCents || 0,
      supplementCents: item.supplementCents || amounts.supplementCents || 0,
      totalCents: item.priceCents || amounts.totalCents || 0,
      scope: amounts.scope || 'confirmed_agreed_main_and_supplement',
      note: item.priceNote || amounts.priceNote || ''
    },
    projects: (amounts.projects || []).map((project) => ({
      name: project.name,
      kind: project.kind === 'supplement' ? '已确认增项' : '已确认主报价',
      quoteLineKind: project.quoteLineKind || 'repair',
      amountCents: project.amountCents || 0
    })),
    findings: (order.inspectionItems || []).filter((entry) => entry.state === 'fix' || entry.state === 'watch')
      .map((entry) => ({ name: entry.name, note: entry.note || '', bodyPart: entry.bodyPart || '' })),
    works: (order.repairWorks || []).map((work) => ({
      name: work.name,
      note: work.note || '',
      completed: !!work.completedAt,
      completedAt: work.completedAt || null
    })),
    decisions: decisionFactsOf(order),
    repairCompleted: !!order.repairCompletedAt,
    qualityPassed: order.qualityStatus === 'passed',
    qualityChecks: order.qualityChecks || null,
    qualityNote: order.qualityNote || '',
    delivered: !!order.deliveredAt,
    settlement: settlement ? {
      status: settlement.status,
      dueCents: settlement.dueCents,
      paidCents: settlement.paidCents,
      paymentMethod: settlement.paymentMethod || '',
      inspectionDiscountCents: settlement.inspectionDiscountCents || 0,
      otherDiscountCents: settlement.otherDiscountCents || 0,
      discountReason: settlement.discountReason || '',
      differenceReason: settlement.differenceReason || ''
    } : null,
    delivery: report ? {
      completedItems: report.completedItems || '',
      reworkQuality: report.reworkQuality || '',
      unprocessed: report.unprocessed || '',
      settlementNote: report.settlementNote || '',
      warrantyNote: report.warrantyNote || ''
    } : null,
    note: '以上为本单已确认项目、实际金额、暂缓/拒绝/未确认决定、施工质检、结算和交车事实。车主原始诉求中若有暂缓项目，可如实说明其未施工；公开正文中的金额是本单实际构成，不是通用报价。'
  };
}

function publicImagesOf(item) {
  return (item.images || []).filter((image) => !image.excluded && image.publicKey);
}

async function loadCase(id, storeId) {
  const item = await prisma.publicCase.findFirst({ where: { id, storeId }, include: caseDetailInclude });
  if (!item) throw notFound('案例不存在');
  return item;
}

function assertReviewable(item, expectedVersion) {
  if (item.status === 'published') throw conflict('已发布案例请先撤回再重新检测');
  if (expectedVersion !== item.contentVersion) {
    throw conflict('案例内容已更新，请刷新后重新检测', {
      currentVersion: item.contentVersion,
      expectedVersion
    });
  }
  if (item.summaryVersion < 3 || !item.contentEdited) {
    throw conflict('请先保存案例汇总，再进行检测', {
      summarySaveRequired: true,
      currentVersion: item.contentVersion
    });
  }
}

async function latestBatch(id, storeId) {
  const item = await prisma.publicCase.findFirst({ where: { id, storeId }, select: { id: true } });
  if (!item) throw notFound('案例不存在');
  const batch = await prisma.caseReviewBatch.findFirst({
    where: { caseId: id }, orderBy: { createdAt: 'desc' }
  });
  return batch;
}

async function startReview(id, auth, payload = {}, options = {}) {
  const expectedVersion = versionOf(payload, null);
  const item = await loadCase(id, auth.storeId);
  assertReviewable(item, expectedVersion);
  const selectedImages = publicImagesOf(item);
  const batch = await prisma.caseReviewBatch.create({
    data: {
      id: `crb_${crypto.randomUUID()}`,
      caseId: id,
      contentVersion: item.contentVersion,
      scope: 'all',
      status: 'pending',
      trigger: payload.trigger || 'manual_review',
      createdById: auth.employeeId || null,
      createdByName: auth.actorName || auth.name || ''
    }
  });
  await prisma.publicCase.update({
    where: { id },
    data: { reviewStatus: 'pending', latestReviewBatchId: batch.id, reviewedAt: null }
  });

  // 测试或单进程小流量可 await；生产可由队列接管同一 processBatch。
  if (options.wait !== false || payload.wait === true) {
    return processBatch(batch.id, auth, options);
  }
  setImmediate(() => {
    processBatch(batch.id, auth, options).catch((error) => {
      console.error('[case-review] background failed', error && error.code || 'UNKNOWN');
    });
  });
  return batch;
}

async function processBatch(batchId, auth, options = {}) {
  const existing = await prisma.caseReviewBatch.findUnique({ where: { id: batchId } });
  if (!existing) throw notFound('检测批次不存在');
  if (existing.completedAt) return existing;
  // 原子领取：跨进程只有一个执行者能把 pending 改为 running，避免重复调用模型和重复审计。
  const claimed = await prisma.caseReviewBatch.updateMany({
    where: { id: batchId, completedAt: null, status: 'pending' },
    data: { status: 'running', startedAt: existing.startedAt || new Date() }
  });
  if (claimed.count !== 1) {
    const current = await prisma.caseReviewBatch.findUnique({ where: { id: batchId } });
    if (current && current.completedAt) return current;
    throw Object.assign(
      conflict('该检测正在由其他进程处理，请稍后读取结果'),
      { code: 'CASE_REVIEW_IN_PROGRESS' }
    );
  }
  const item = await loadCase(existing.caseId, auth.storeId);
  if (item.contentVersion !== existing.contentVersion) {
    return prisma.caseReviewBatch.update({
      where: { id: batchId },
      data: {
        status: 'failed',
        errorCode: 'CASE_VERSION_CHANGED',
        errorMessage: '检测期间案例内容已修改，本批次已失效',
        completedAt: new Date()
      }
    });
  }
  const images = [];
  for (const image of publicImagesOf(item)) {
    try {
      const stored = await storage.readImageBuffer(image.publicKey.replace(/^storage:\/\//, ''));
      images.push({
        imageId: image.id,
        sourcePhotoId: image.sourcePhotoId,
        publicKey: image.publicKey,
        buffer: stored.buffer,
        maskRegions: image.maskRegions || [],
        contentVersion: image.contentVersion
      });
    } catch (error) {
      images.push({
        imageId: image.id,
        sourcePhotoId: image.sourcePhotoId,
        publicKey: image.publicKey,
        readError: error.code || 'IMAGE_READ_FAILED'
      });
    }
  }

  let result;
  try {
    result = await reviewCase({
      caseId: item.id,
      contentVersion: item.contentVersion,
      text: reviewTextView(item),
      facts: factsOf(item),
      images,
      expectedImageCount: images.length,
      semanticProvider: options.semanticProvider,
      visionProvider: options.visionProvider,
      fetchImpl: options.fetchImpl,
      contentFingerprint: options.contentFingerprint,
      createdById: auth.employeeId || null,
      createdByName: auth.actorName || auth.name || ''
    });
  } catch (error) {
    result = {
      status: 'review_incomplete',
      outcome: 'review_incomplete',
      ruleVersion: 'case-text-rules-v1',
      modelVersion: '',
      provider: 'case-review',
      results: { items: [{ status: 'review_incomplete', reason: error.message || '检测未能完成' }], blockingReasons: [error.message || '检测未能完成'] },
      caseUpdate: {
        reviewStatus: 'failed', privacyPassed: false,
        privacyBlockReasons: ['检测未能完成，请重试；不能视为通过']
      },
      imageUpdates: [],
      errorCode: error.code || 'REVIEW_FAILED',
      errorMessage: error.message || '检测未能完成'
    };
  }

  const completedAt = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const current = await tx.publicCase.findUnique({ where: { id: item.id } });
    if (!current || current.contentVersion !== item.contentVersion
      || current.latestReviewBatchId !== batchId) {
      await tx.caseReviewBatch.update({
        where: { id: batchId },
        data: {
          status: 'failed', errorCode: 'CASE_REVIEW_STALE',
          errorMessage: '检测结果返回时案例已修改或已有更新批次，本批次不能用于发布',
          completedAt
        }
      });
      return tx.caseReviewBatch.findUnique({ where: { id: batchId } });
    }
    const batch = await tx.caseReviewBatch.update({
      where: { id: batchId },
      data: {
        status: result.status === 'passed' ? 'passed' : 'failed',
        ruleVersion: String(result.ruleVersion || '').slice(0, 80),
        modelVersion: String(result.modelVersion || '').slice(0, 120),
        provider: String(result.provider || '').slice(0, 80),
        results: result.results || {},
        errorCode: result.errorCode || null,
        errorMessage: result.errorMessage || null,
        completedAt
      }
    });
    await tx.publicCase.update({
      where: { id: item.id },
      data: {
        ...result.caseUpdate,
        latestReviewBatchId: batchId,
        reviewedAt: completedAt
      }
    });
    for (const imageUpdate of result.imageUpdates || []) {
      if (!imageUpdate.imageId) continue;
      await tx.caseImage.updateMany({
        where: { id: imageUpdate.imageId, caseId: item.id },
        data: {
          reviewStatus: imageUpdate.reviewStatus || (imageUpdate.passed ? 'passed' : 'failed'),
          latestReviewBatchId: batchId
        }
      });
    }
    await recordAudit(tx, {
      auth,
      orderId: item.orderId,
      action: result.status === 'passed' ? 'case.review_passed' : 'case.review_blocked',
      text: result.status === 'passed'
        ? `案例 v${item.contentVersion} 全部文字与公开图片检测通过`
        : `案例 v${item.contentVersion} 检测未全部通过：${String(result.errorMessage || '存在风险或结果不完整').slice(0, 500)}`
    });
    return batch;
  });
  return updated;
}

async function assertCurrentBatchUsable(tx, item) {
  const batch = await tx.caseReviewBatch.findFirst({
    where: { caseId: item.id }, orderBy: { createdAt: 'desc' }
  });
  const result = assertBatchUsable(batch, {
    contentVersion: item.contentVersion,
    latestReviewBatchId: item.latestReviewBatchId,
    images: (item.images || []).filter((image) => !image.excluded)
  });
  if (!result.usable) {
    throw Object.assign(
      conflict(result.reason || '当前案例检测不可用', {
        latestBatchStatus: result.status,
        latestBatchId: batch && batch.id || ''
      }),
      { code: 'CASE_REVIEW_REQUIRED' }
    );
  }
  return batch;
}

module.exports = {
  startReview,
  processBatch,
  latestBatch,
  assertCurrentBatchUsable,
  reviewTextView,
  factsOf,
  decisionFactsOf
};
