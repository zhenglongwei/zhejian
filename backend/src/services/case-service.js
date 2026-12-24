const prisma = require('../lib/prisma');
const { badRequest, notFound, conflict, HttpError } = require('../lib/http-error');
const {
  toCaseView,
  caseGeneratedContent,
  CASE_SUMMARY_VERSION,
  CASE_QUALITY_THRESHOLD,
  CASE_SECTION_KEYS
} = require('../domain/view');
const { recordAudit } = require('./audit-service');
const { assertBatchUsable } = require('./case-review');

const caseOrderInclude = {
  vehicle: true,
  inspectionItems: { orderBy: { sortOrder: 'asc' } },
  quotes: {
    orderBy: { createdAt: 'asc' },
    include: { lines: { orderBy: { sortOrder: 'asc' } } }
  },
  repairWorks: { orderBy: { createdAt: 'asc' } },
  settlement: true,
  report: true,
  ownerQuestions: { orderBy: { askedAt: 'asc' }, take: 100 }
};

const caseInclude = {
  sections: { orderBy: { sortOrder: 'asc' } },
  images: { orderBy: { sortOrder: 'asc' } },
  order: { include: caseOrderInclude }
};

const caseDetailInclude = {
  ...caseInclude,
  order: {
    include: {
      ...caseOrderInclude,
      photos: { orderBy: { sortOrder: 'asc' } }
    }
  }
};

function serviceError(status, code, message, data) {
  return new HttpError(status, message, code, data || null);
}

function versionOf(payload) {
  const raw = payload && (payload.expectedVersion ?? payload.contentVersion ?? payload.version);
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw badRequest('案例内容版本不正确', 'CASE_VERSION_INVALID');
  return value;
}

function assertVersion(item, expectedVersion) {
  if (expectedVersion !== null && expectedVersion !== (item.contentVersion || 1)) {
    throw serviceError(409, 'CASE_VERSION_CONFLICT', '案例内容已更新，请刷新预览后重试', {
      expectedVersion,
      currentVersion: item.contentVersion || 1
    });
  }
}

function actorName(auth) {
  return auth.actorName || auth.name || '';
}

// 只有事实汇总段在旧草稿刷新时覆盖；施工、交车和 FAQ 的人工修改必须保留，缺失段才补建。
const SUMMARY_SECTION_KEYS = new Set(['intake', 'finding', 'quote']);

function generatedSections(item, generated) {
  const existing = item.sections || [];
  const merged = generated.sections.map((section) => {
    const old = existing.find((entry) => entry.sectionKey === section.sectionKey);
    if (old && !SUMMARY_SECTION_KEYS.has(section.sectionKey)) return old;
    return old ? {
      ...old,
      title: section.title,
      body: section.body,
      sortOrder: section.sortOrder
    } : section;
  });
  generated.sections.forEach((section) => {
    if (!merged.some((entry) => entry.sectionKey === section.sectionKey)) merged.push(section);
  });
  existing.filter((section) => !CASE_SECTION_KEYS.includes(section.sectionKey)).forEach((section) => {
    merged.push(section);
  });
  return merged;
}

function isEditableCaseStatus(status) {
  return status === 'draft' || status === 'withdrawn' || status === 'offline';
}

function needsLegacySummary(item) {
  return !!item && isEditableCaseStatus(item.status) && !!item.order
    && item.summaryVersion < 3;
}

function withLegacySummary(item) {
  if (!item || !isEditableCaseStatus(item.status) || !item.order
    || (item.summaryVersion || 0) >= 3) return item;
  const generated = caseGeneratedContent(item.order);
  // 未经过新编辑保存的草稿，数据库仍是旧的首条项目/异常文案；读取时使用统一汇总，
  // 但确认/发布会要求先保存，确保 Task 2 审核和公开读取的是同一内容版本。
  return {
    ...item,
    ...generated,
    reviewStatus: 'unreviewed',
    latestReviewBatchId: null,
    reviewedAt: null,
    privacyPassed: false,
    publishConfirmedAt: null,
    confirmedContentVersion: null,
    sections: generatedSections(item, generated)
  };
}

function withLiveCompleteness(item) {
  if (!item || !item.order || item.status === 'published') return item;
  // 提示只在店员读取草稿时实时计算，不写入案例正文，也不触发内容版本变化。
  return { ...item, completenessTips: caseGeneratedContent(item.order).completenessTips };
}

function assertSummaryPersisted(item) {
  if (needsLegacySummary(item)) {
    throw serviceError(409, 'CASE_SUMMARY_REFRESH_REQUIRED', '请先保存案例汇总，再完成检测与公开确认', {
      reasons: ['自动草稿需先保存一次，固化全部已同意项目、异常与费用汇总'],
      currentVersion: item.contentVersion || 1,
      summarySaveRequired: true
    });
  }
}

function normalizeFilter(filter) {
  const value = String(filter || 'all');
  if (value === 'all') return {};
  if (value === 'published') return { status: 'published' };
  if (value === 'draft') return { status: 'draft' };
  if (['withdrawn', 'offline'].includes(value)) return { status: { in: ['withdrawn', 'offline'] } };
  const reviewStatuses = {
    needs_review: ['unreviewed', 'stale'],
    unreviewed: ['unreviewed'],
    reviewing: ['pending', 'running'],
    review_failed: ['failed'],
    ready: ['passed']
  };
  if (reviewStatuses[value]) {
    return {
      status: { not: 'published' },
      reviewStatus: { in: reviewStatuses[value] }
    };
  }
  return { status: value };
}

function createCaseService(db) {
  async function lockCase(tx, id, storeId) {
    await tx.$queryRaw`SELECT id FROM PublicCase WHERE id = ${id} AND storeId = ${storeId} FOR UPDATE`;
    const item = await tx.publicCase.findFirst({
      where: { id, storeId },
      include: caseDetailInclude
    });
    if (!item) throw notFound('案例不存在');
    return item;
  }

  async function listCases(storeId, filter) {
    const cases = await db.publicCase.findMany({
      where: { storeId, ...normalizeFilter(filter) },
      include: caseInclude,
      orderBy: { createdAt: 'desc' }
    });
    return cases.map((item) => toCaseView(withLegacySummary(item)));
  }

  async function getCase(id, storeId) {
    const item = await db.publicCase.findFirst({ where: { id, storeId }, include: caseDetailInclude });
    if (!item) throw notFound('案例不存在');
    return toCaseView(withLiveCompleteness(withLegacySummary(item)));
  }

  function normalizeSections(item, input) {
    if (input === undefined) return null;
    const list = Array.isArray(input)
      ? input
      : Object.entries(input || {}).map(([key, value]) => {
        if (value && typeof value === 'object') return { key, ...value };
        return { key, body: value };
      });
    if (!Array.isArray(list) || list.length > 30) throw badRequest('案例正文分组不正确');
    const allowed = new Set([
      ...CASE_SECTION_KEYS,
      ...(item.sections || []).map((section) => section.sectionKey)
    ]);
    const seen = new Set();
    return list.map((entry) => {
      const key = String(entry && (entry.key || entry.sectionKey) || '').trim();
      if (!key || !allowed.has(key) || !/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key)) {
        throw badRequest('案例正文分组不存在');
      }
      if (seen.has(key)) throw badRequest('案例正文分组重复');
      seen.add(key);
      const body = entry.body === undefined ? undefined : String(entry.body).trim();
      if (body !== undefined && body.length > 20000) throw badRequest('单个正文分组不能超过 20000 字');
      const title = entry.title === undefined ? undefined : String(entry.title).trim();
      if (title !== undefined && (!title || title.length > 80)) throw badRequest('分组标题应为 1-80 字');
      const old = (item.sections || []).find((section) => section.sectionKey === key);
      return {
        key,
        title: title === undefined ? (old ? old.title : key) : title,
        body: body === undefined ? (old ? old.body : '') : body,
        changed: !old || (title !== undefined && title !== old.title || body !== undefined && body !== old.body)
      };
    });
  }

  function normalizeImages(item, input) {
    if (input === undefined) return null;
    if (!Array.isArray(input) || input.length > 100) throw badRequest('公开图片列表不正确');
    const photos = item.order && item.order.photos || [];
    const existing = item.images || [];
    const seen = new Set();
    const forbiddenStages = new Set(['intake', 'delivery', 'completion']);
    return input.map((rawEntry) => {
      const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
      const existingImage = existing.find((image) => image.id === entry.id);
      const sourcePhotoId = String(
        entry.sourcePhotoId || entry.photoId || (existingImage && existingImage.sourcePhotoId) || ''
      );
      if (!sourcePhotoId) throw badRequest('请选择本单真实照片');
      if (seen.has(sourcePhotoId)) throw badRequest('公开图片重复提交');
      seen.add(sourcePhotoId);
      const photo = photos.find((candidate) => candidate.id === sourcePhotoId);
      if (!photo) throw serviceError(400, 'CASE_IMAGE_ORDER_MISMATCH', '只能选择本工单的真实照片');
      const evidenceKind = String(photo.evidenceKind || '');
      if (!['inspect', 'repair', 'quality'].includes(photo.stage) || forbiddenStages.has(photo.stage)
        || /certificate|invoice|document|id_card|license|bill|dashboard|belongings/i.test(evidenceKind)) {
        throw serviceError(400, 'CASE_IMAGE_STAGE_FORBIDDEN', '接车、交车、证件或单据照片不能进入公开稿');
      }
      const old = existing.find((image) => image.sourcePhotoId === sourcePhotoId);
      const excluded = entry.excluded === undefined && entry.selected !== undefined
        ? !entry.selected
        : entry.excluded === undefined ? !!(old && old.excluded) : !!entry.excluded;
      const sortOrder = entry.sortOrder === undefined
        ? (old ? old.sortOrder : 0)
        : Number(entry.sortOrder);
      if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 999) {
        throw badRequest('公开图片排序不正确');
      }
      const allowedSection = ['finding', 'repair', 'delivery'].includes(entry.sectionKey)
        ? entry.sectionKey : (photo.stage === 'inspect' ? 'finding' : photo.stage === 'quality' ? 'delivery' : 'repair');
      const caption = entry.caption === undefined
        ? String(old && old.caption || photo.caption || '').trim()
        : String(entry.caption || '').trim();
      if (caption.length > 2000) throw badRequest('图片说明不能超过 2000 字');
      const sectionKey = allowedSection;
      const changed = !old || old.excluded !== excluded || old.sortOrder !== sortOrder
        || old.caption !== caption || old.sectionKey !== sectionKey;
      return { sourcePhotoId, excluded, sortOrder, caption, sectionKey, changed };
    });
  }

  async function edit(id, auth, payload) {
    const expectedVersion = versionOf(payload);
    let edited = false;
    let currentVersion = 1;
    await db.$transaction(async (tx) => {
      const locked = await lockCase(tx, id, auth.storeId);
      assertVersion(locked, expectedVersion);
      if (locked.status === 'published') {
        throw serviceError(409, 'CASE_PUBLISHED_READ_ONLY', '已发布案例为只读；请先撤回再修改');
      }
      const legacy = needsLegacySummary(locked);
      const item = legacy ? withLegacySummary(locked) : locked;
      const title = payload.title === undefined ? undefined : String(payload.title).trim();
      if (title !== undefined && (!title || title.length > 160)) throw badRequest('案例标题应为 1-160 字');
      const summary = payload.summary === undefined ? undefined : String(payload.summary).trim();
      if (summary !== undefined && summary.length > 2000) throw badRequest('结论摘要不能超过 2000 字');
      const questionSlug = payload.questionSlug === undefined ? undefined : String(payload.questionSlug).trim();
      if (questionSlug !== undefined && !/^[a-z0-9-]{0,80}$/.test(questionSlug)) throw badRequest('问题归类不正确');
      const questionTitle = payload.questionTitle === undefined ? undefined : String(payload.questionTitle).trim();
      if (questionTitle !== undefined && questionTitle.length > 160) throw badRequest('问题标题不能超过 160 字');
      const serviceName = payload.serviceName === undefined ? undefined : String(payload.serviceName).trim();
      if (serviceName !== undefined && serviceName.length > 120) throw badRequest('服务项目不能超过 120 字');
      const symptom = payload.symptom === undefined ? undefined : String(payload.symptom).trim();
      const solution = payload.solution === undefined ? undefined : String(payload.solution).trim();
      if (symptom !== undefined && symptom.length > 10000) throw badRequest('故障描述过长');
      if (solution !== undefined && solution.length > 10000) throw badRequest('处理方案过长');
      const sections = normalizeSections(item, payload.sections);
      const images = normalizeImages(item, payload.images);
      const hasEditPayload = ['title', 'summary', 'questionSlug', 'questionTitle', 'serviceName',
        'symptom', 'solution', 'sections', 'images'].some((key) => payload[key] !== undefined);
      const directChanged = [
        ['title', title],
        ['summary', summary],
        ['questionSlug', questionSlug],
        ['questionTitle', questionTitle],
        ['serviceName', serviceName],
        ['symptom', symptom],
        ['solution', solution]
      ].some(([key, value]) => value !== undefined && value !== (item[key] || ''));
      const sectionsChanged = !!(sections && sections.some((section) => section.changed));
      const imagesChanged = !!(images && images.some((image) => image.changed));
      const suggestedFaqKeys = legacy
        ? (item.sections || []).filter((section) => section.sectionKey === 'faq'
          && !(locked.sections || []).some((old) => old.sectionKey === 'faq')).map(() => 'faq')
        : [];
      const hasSuggestedFaq = suggestedFaqKeys.length > 0;
      if (!hasEditPayload || (!legacy && !directChanged && !sectionsChanged && !imagesChanged && !hasSuggestedFaq)) return;

      edited = true;
      currentVersion = (item.contentVersion || 1) + 1;
      const now = new Date();
      const data = {
        contentVersion: currentVersion,
        contentEdited: true,
        status: ['withdrawn', 'offline'].includes(item.status) ? 'draft' : item.status,
        reviewStatus: item.reviewStatus === 'unreviewed' ? 'unreviewed' : 'stale',
        latestReviewBatchId: null,
        reviewedAt: null,
        privacyPassed: false,
        privacyBlockReasons: ['案例内容已修改，需对最新版本重新完成全部检测'],
        publishConfirmedAt: null,
        publishConfirmedById: null,
        publishConfirmedByName: null,
        confirmedContentVersion: null,
        lastEditedAt: now,
        lastEditedById: auth.employeeId || null,
        lastEditedByName: actorName(auth)
      };
      if (title !== undefined) data.title = title;
      if (summary !== undefined) data.summary = summary;
      if (questionSlug !== undefined) data.questionSlug = questionSlug;
      if (questionTitle !== undefined) data.questionTitle = questionTitle;
      if (serviceName !== undefined) data.serviceName = serviceName;
      if (symptom !== undefined) data.symptom = symptom;
      if (solution !== undefined) data.solution = solution;
      if (legacy) {
        data.vehicle = item.vehicle;
        if (data.summary === undefined) data.summary = item.summary;
        if (data.questionSlug === undefined) data.questionSlug = item.questionSlug;
        if (data.questionTitle === undefined) data.questionTitle = item.questionTitle;
        if (data.serviceName === undefined) data.serviceName = item.serviceName;
        data.mileageKm = item.mileageKm;
        if (data.title === undefined) data.title = item.title;
        if (data.symptom === undefined) data.symptom = item.symptom;
        if (data.solution === undefined) data.solution = item.solution;
        data.priceCents = item.priceCents;
        data.mainQuoteCents = item.mainQuoteCents;
        data.supplementCents = item.supplementCents;
        data.agreedItemCount = item.agreedItemCount;
        data.amountSummary = item.amountSummary;
        data.priceNote = item.priceNote;
        data.summaryVersion = CASE_SUMMARY_VERSION;
      }
      await tx.publicCase.update({ where: { id }, data });
      await tx.caseSection.updateMany({ where: { caseId: id }, data: { contentVersion: currentVersion } });
      if (legacy) {
        // 版本升级只刷新事实汇总，并补齐缺失段落；已有施工、交车、FAQ 人工内容不覆盖。
        const persistedKeys = new Set((locked.sections || []).map((section) => section.sectionKey));
        const sectionsToPersist = (item.sections || []).filter((section) => {
          return SUMMARY_SECTION_KEYS.has(section.sectionKey) || !persistedKeys.has(section.sectionKey);
        });
        for (const section of sectionsToPersist) {
          if (!CASE_SECTION_KEYS.includes(section.sectionKey)) continue;
          await tx.caseSection.upsert({
            where: { caseId_sectionKey: { caseId: id, sectionKey: section.sectionKey } },
            update: {
              title: section.title,
              body: section.body,
              sortOrder: section.sortOrder,
              contentVersion: currentVersion
            },
            create: {
              caseId: id,
              sectionKey: section.sectionKey,
              title: section.title,
              body: section.body,
              sortOrder: section.sortOrder,
              contentVersion: currentVersion,
              source: 'generated'
            }
          });
        }
      }
      if (sections) {
        for (const section of sections) {
          const old = (item.sections || []).find((entry) => entry.sectionKey === section.key);
          // 未改动的段落保持原有来源与核对记录：自动生成的段落不会因为保存一次就变成人工改写。
          if (old && !section.changed) continue;
          await tx.caseSection.upsert({
            where: { caseId_sectionKey: { caseId: id, sectionKey: section.key } },
            update: {
              title: section.title,
              body: section.body,
              contentVersion: currentVersion,
              source: 'manual',
              reviewedAt: null,
              reviewedByName: null,
              editedById: auth.employeeId || null,
              editedByName: actorName(auth)
            },
            create: {
              caseId: id,
              sectionKey: section.key,
              title: section.title,
              body: section.body,
              sortOrder: (item.sections || []).length,
              contentVersion: currentVersion,
              source: 'manual',
              editedById: auth.employeeId || null,
              editedByName: actorName(auth)
            }
          });
        }
      }
      await tx.caseImage.updateMany({
        where: { caseId: id },
        data: { reviewStatus: 'stale' }
      });
      if (images) {
        for (const image of images) {
          await tx.caseImage.upsert({
            where: { caseId_sourcePhotoId: { caseId: id, sourcePhotoId: image.sourcePhotoId } },
            update: {
              excluded: image.excluded,
              sortOrder: image.sortOrder,
              caption: image.caption,
              sectionKey: image.sectionKey,
              ...(image.changed ? { contentVersion: currentVersion } : {})
            },
            create: {
              caseId: id,
              sourcePhotoId: image.sourcePhotoId,
              excluded: image.excluded,
              sortOrder: image.sortOrder,
              caption: image.caption,
              sectionKey: image.sectionKey,
              contentVersion: currentVersion,
              reviewStatus: 'unreviewed'
            }
          });
        }
      }
      await recordAudit(tx, {
        auth,
        orderId: item.orderId,
        action: 'case.updated',
        text: `案例内容已保存为 v${currentVersion}；旧检测结果与公开确认已失效`
      });
    });
    if (!edited) return getCase(id, auth.storeId);
    return getCase(id, auth.storeId);
  }

  // 自动生成的段落由店员标记「已核对」：不改内容、不推进内容版本、不影响已完成的检测结果。
  async function markSectionReviewed(id, sectionKey, auth) {
    const key = String(sectionKey || '').trim();
    if (!key || !/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key)) throw badRequest('案例正文分组不存在');
    await db.$transaction(async (tx) => {
      const item = await lockCase(tx, id, auth.storeId);
      if (item.status === 'published') {
        throw serviceError(409, 'CASE_PUBLISHED_READ_ONLY', '已发布案例为只读；请先撤回再修改');
      }
      const section = (item.sections || []).find((entry) => entry.sectionKey === key);
      if (!section) throw badRequest('案例正文分组不存在');
      if (section.source !== 'generated') throw badRequest('只有自动生成的段落需要标记核对');
      await tx.caseSection.update({
        where: { caseId_sectionKey: { caseId: id, sectionKey: key } },
        data: { reviewedAt: new Date(), reviewedByName: actorName(auth) }
      });
      await recordAudit(tx, {
        auth,
        orderId: item.orderId,
        action: 'case.section_reviewed',
        text: `案例自动生成段落「${section.title}」已核对`
      });
    });
    return getCase(id, auth.storeId);
  }

  async function confirmPublication(id, auth, payload) {
    const expectedVersion = versionOf(payload);
    if (expectedVersion === null) {
      throw badRequest('请提供预览内容版本 expectedVersion', 'CASE_VERSION_REQUIRED');
    }
    await db.$transaction(async (tx) => {
      const item = await lockCase(tx, id, auth.storeId);
      assertVersion(item, expectedVersion);
      assertSummaryPersisted(item);
      if (item.status === 'published') return;
      if (item.publishConfirmedAt && item.confirmedContentVersion === expectedVersion) return;
      await assertPublishGates(tx, item, auth, {}, expectedVersion, {
        requireCertification: false,
        checkConfirmation: false
      });
      await tx.publicCase.update({
        where: { id },
        data: {
          publishConfirmedAt: new Date(),
          publishConfirmedById: auth.employeeId || null,
          publishConfirmedByName: actorName(auth),
          confirmedContentVersion: expectedVersion
        }
      });
      await recordAudit(tx, {
        auth,
        orderId: item.orderId,
        action: 'case.publish_confirmed',
        text: `已确认公开案例 v${expectedVersion}：公开后任何人可见，撤回不能保证已转载内容消失`
      });
    });
    return getCase(id, auth.storeId);
  }

  function reviewReasons(batch) {
    const results = batch && batch.results;
    const entries = Array.isArray(results)
      ? results
      : results && (results.items || results.checks || results.failures || results.results);
    const reasons = [];
    if (Array.isArray(entries)) {
      entries.forEach((entry) => {
        if (!entry || typeof entry !== 'object') return;
        const status = String(entry.status || entry.result || '');
        if (['passed', 'pass', 'safe', 'ok'].includes(status)) return;
        const reason = entry.message || entry.reason || entry.suggestion || entry.errorMessage;
        if (reason) reasons.push(String(reason));
      });
    }
    if (!reasons.length) {
      reasons.push(batch && batch.errorMessage
        ? String(batch.errorMessage)
        : '最新内容版本的文字或图片检测未全部通过，或检测结果不完整');
    }
    return [...new Set(reasons)].slice(0, 10);
  }

  async function assertPublishGates(tx, item, auth, payload, expectedVersion, options = {}) {
    if (options.requireCertification !== false) {
      const store = await tx.store.findUnique({
        where: { id: auth.storeId },
        select: { certification: { select: { status: true } } }
      });
      if (!store || !store.certification || store.certification.status !== 'approved') {
        throw conflict('门店资质认证通过后才能公开案例', {
          certificationRequired: true,
          certificationStatus: store && store.certification ? store.certification.status : 'none'
        });
      }
    }
    if ((item.qualityScore || 0) < CASE_QUALITY_THRESHOLD) {
      throw serviceError(409, 'CASE_QUALITY_NOT_PASSED', '案例质量分未达到公开门槛', {
        qualityScore: item.qualityScore || 0,
        qualityThreshold: CASE_QUALITY_THRESHOLD
      });
    }
    assertSummaryPersisted(item);

    // 不读取 privacyPassed 作为放行依据：历史 true 草稿没有当前版本批次，仍然不可发布。
    const latestBatch = await tx.caseReviewBatch.findFirst({
      where: { caseId: item.id },
      orderBy: { createdAt: 'desc' }
    });
    const reviewUsability = assertBatchUsable(latestBatch, {
      contentVersion: item.contentVersion || 1,
      latestReviewBatchId: item.latestReviewBatchId,
      images: item.images || []
    });
    if (!reviewUsability.usable) {
      throw serviceError(409, 'CASE_REVIEW_REQUIRED', reviewUsability.reason || '尚未完成当前内容版本的全部检测，不能公开', {
        reasons: reviewReasons(latestBatch),
        currentVersion: item.contentVersion || 1,
        latestBatchId: latestBatch && latestBatch.id || '',
        latestBatchStatus: latestBatch && latestBatch.status || 'missing',
        latestBatchVersion: latestBatch && latestBatch.contentVersion || null
      });
    }

    const orderPhotos = item.order && item.order.photos || [];
    const selectedImages = (item.images || []).filter((image) => !image.excluded);
    const invalidImage = selectedImages.find((image) => {
      const photo = orderPhotos.find((candidate) => candidate.id === image.sourcePhotoId);
      const evidenceKind = String(photo && photo.evidenceKind || '');
      const sourceAllowed = photo && ['inspect', 'repair', 'quality'].includes(photo.stage)
        && !/certificate|invoice|document|id_card|license|bill|dashboard|belongings/i.test(evidenceKind);
      const key = String(image.publicKey || '').replace(/^storage:\/\//, '');
      return !sourceAllowed || !key.startsWith('public-cases/') || key.includes('..');
    });
    if (invalidImage) {
      throw serviceError(409, 'CASE_PUBLIC_IMAGE_NOT_READY', '存在尚未生成安全公开副本的图片，请先完成打码与处理', {
        imageId: invalidImage.id,
        sourcePhotoId: invalidImage.sourcePhotoId
      });
    }

    if (options.checkConfirmation === false) {
      return { explicitConfirm: false, confirmedForCurrent: false };
    }
    const explicitConfirm = payload && (payload.confirmed === true || payload.confirm === true);
    const confirmedForCurrent = item.publishConfirmedAt
      && item.confirmedContentVersion === (item.contentVersion || 1);
    if (!confirmedForCurrent && !explicitConfirm) {
      throw serviceError(409, 'CASE_PUBLISH_CONFIRMATION_REQUIRED', '请先预览并确认当前内容版本的公开说明', {
        currentVersion: item.contentVersion || 1,
        expectedVersion
      });
    }
    if (!confirmedForCurrent && explicitConfirm && expectedVersion === null) {
      throw badRequest('直接确认并公开时必须提供 expectedVersion', 'CASE_VERSION_REQUIRED');
    }
    return { explicitConfirm, confirmedForCurrent };
  }

  async function publish(id, auth, payload) {
    payload = payload || {};
    const expectedVersion = versionOf(payload);
    await db.$transaction(async (tx) => {
      let item = await lockCase(tx, id, auth.storeId);
      assertVersion(item, expectedVersion);
      // 重复发布同一版本是幂等成功，不重复写审计。
      if (item.status === 'published') return;
      const confirmation = await assertPublishGates(tx, item, auth, payload, expectedVersion);
      const now = new Date();
      const currentVersion = item.contentVersion || 1;
      if (!confirmation.confirmedForCurrent && confirmation.explicitConfirm) {
        await tx.publicCase.update({
          where: { id },
          data: {
            publishConfirmedAt: now,
            publishConfirmedById: auth.employeeId || null,
            publishConfirmedByName: actorName(auth),
            confirmedContentVersion: currentVersion
          }
        });
        await recordAudit(tx, {
          auth,
          orderId: item.orderId,
          action: 'case.publish_confirmed',
          text: `已确认公开案例 v${currentVersion}：公开后任何人可见，撤回不能保证已转载内容消失`
        });
      }
      await tx.publicCase.update({
        where: { id },
        data: {
          status: 'published',
          publishedAt: now,
          publishedContentVersion: currentVersion,
          publishedById: auth.employeeId || null,
          publishedByName: actorName(auth),
          privacyPassed: true,
          privacyBlockReasons: [],
          reviewStatus: 'passed'
        }
      });
      await recordAudit(tx, {
        auth,
        orderId: item.orderId,
        action: 'case.published',
        text: `案例 v${currentVersion} 已通过当前版本全部检测并确认公开`
      });
    });
    return getCase(id, auth.storeId);
  }

  async function withdraw(id, auth, payload) {
    const expectedVersion = versionOf(payload || {});
    await db.$transaction(async (tx) => {
      const item = await lockCase(tx, id, auth.storeId);
      assertVersion(item, expectedVersion);
      if (item.status === 'withdrawn' || item.status === 'offline') return;
      if (item.status !== 'published') {
        throw serviceError(409, 'CASE_INVALID_STATE', '只有已发布案例可以撤回', { status: item.status });
      }
      const now = new Date();
      await tx.publicCase.update({
        where: { id },
        data: {
          status: 'withdrawn',
          offlineAt: now,
          withdrawnById: auth.employeeId || null,
          withdrawnByName: actorName(auth),
          withdrawnContentVersion: item.contentVersion || 1,
          publishConfirmedAt: null,
          publishConfirmedById: null,
          publishConfirmedByName: null,
          confirmedContentVersion: null
        }
      });
      await recordAudit(tx, {
        auth,
        orderId: item.orderId,
        action: 'case.withdrawn',
        text: `案例 v${item.contentVersion || 1} 已下架；公开读取立即不可见，内部记录保留`
      });
    });
    return getCase(id, auth.storeId);
  }

  return { listCases, getCase, edit, markSectionReviewed, confirmPublication, publish, withdraw };
}

const defaultService = createCaseService(prisma);

module.exports = {
  ...defaultService,
  createCaseService,
  caseInclude,
  caseDetailInclude
};
