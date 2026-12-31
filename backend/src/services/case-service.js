const prisma = require('../lib/prisma');
const { badRequest, notFound, conflict, HttpError } = require('../lib/http-error');
const {
  toCaseView,
  caseGeneratedContent,
  CASE_SUMMARY_VERSION,
  CASE_SECTION_KEYS
} = require('../domain/view');
const { recordAudit } = require('./audit-service');

const caseOrderInclude = {
  vehicle: true,
  store: { select: { name: true, city: true, address: true, phone: true, openingHours: true, certification: { select: { status: true, licenseName: true } } } },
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
// 固定问题：每条案例都必须能回答能不能开票。
const INVOICE_FAQ = '能不能开票？';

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
  const tips = [...caseGeneratedContent(item.order).completenessTips];
  let sections = item.sections || [];
  if (item.status === 'draft') {
    // 未发布草稿：隐藏历史自动生成的 ownerqa（AI 问答自动汇总段），保留 source==='manual' 的段落并提示人工复核。
    const hasManualOwnerQa = sections.some((section) => section.sectionKey === 'ownerqa'
      && (section.source || 'generated') === 'manual');
    sections = sections.filter((section) => !(section.sectionKey === 'ownerqa'
      && (section.source || 'generated') !== 'manual'));
    if (hasManualOwnerQa) tips.push('案例含人工保留的「车主关心的问题」段落，公开前请复核其中不含 AI 误判表述');
  }
  return { ...item, sections, completenessTips: tips };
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
    const viewItem = withLiveCompleteness(withLegacySummary(item));
    // 已撤回/已下线等曾发布状态也不自动删库，但读取草稿视图时同样屏蔽非人工 ownerqa，防止再次发布带出旧 AI 问答。
    return toCaseView(item.status === 'published' ? viewItem : {
      ...viewItem,
      sections: (viewItem.sections || []).filter((section) => !(section.sectionKey === 'ownerqa'
        && (section.source || 'generated') !== 'manual'))
    });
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
    const photos = (item.order && item.order.photos || []).filter((photo) => !photo.pendingRef);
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
        || /certificate|invoice|document|id_card|license|bill|dashboard|belongings|plate|vin/i.test(evidenceKind)) {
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
      // 新版图片归属正文节点（symptom/inspect/quote/repair/delivery）；旧案例的 intake/finding/quote 原样保留。
      const nodeKeys = ['symptom', 'inspect', 'repair', 'delivery', 'intake', 'finding', 'quote'];
      const allowedSection = nodeKeys.includes(entry.sectionKey)
        ? entry.sectionKey
        : (photo.stage === 'inspect' ? 'inspect' : photo.stage === 'quality' ? 'delivery' : 'repair');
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

  function normalizeFaqInput(item, input) {
    if (input === undefined) return null;
    if (!Array.isArray(input) || input.length > 20) throw badRequest('案例常见问题不正确');
    const existing = Array.isArray(item.faq) ? item.faq : [];
    const seen = new Set();
    const list = input.map((entry) => {
      const question = String(entry && entry.question || '').trim();
      const answer = String(entry && entry.answer || '').trim();
      if (!question) throw badRequest('常见问题不能为空');
      if (question.length > 120) throw badRequest('常见问题不能超过 120 字');
      if (!answer) throw badRequest('常见问题的回答不能为空');
      if (answer.length > 1200) throw badRequest('常见问题的回答不能超过 1200 字');
      if (seen.has(question)) throw badRequest('常见问题重复');
      seen.add(question);
      const old = existing.find((candidate) => candidate && candidate.question === question);
      return { question, answer, fixed: !!(old && old.fixed) };
    });
    // 固定问题（开票）不可删除：被删掉时按原答案补回；没有就按通用口径补一条。
    existing.filter((entry) => entry && entry.fixed).forEach((entry) => {
      if (!seen.has(entry.question)) {
        list.push({ question: entry.question, answer: entry.answer, fixed: true });
        seen.add(entry.question);
      }
    });
    if (!seen.has(INVOICE_FAQ)) {
      list.push({
        question: INVOICE_FAQ,
        answer: '可以开票。支持开具发票；能开普票还是专票、税率和需要提供什么开票信息，请提前跟门店确认。',
        fixed: true
      });
    }
    return list.slice(0, 12);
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
      const isV2 = (locked.templateVersion || 1) >= 2;
      // 新版案例正文由系统生成，店员只能改标题、FAQ 和图片。
      if (isV2 && payload.sections !== undefined) {
        throw serviceError(400, 'CASE_BODY_READ_ONLY', '案例正文由系统生成，不能直接修改；如需更新请重新生成');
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
      const faq = normalizeFaqInput(item, payload.faq);
      // 施工时间（只到月）与耗时：门店不填就按工单时间戳算，填了以门店为准；传空串恢复系统值。
      const serviceMonth = payload.serviceMonth === undefined ? undefined : String(payload.serviceMonth).trim();
      if (serviceMonth) {
        const monthMatch = /^(\d{4}) 年 (1[0-2]|[1-9]) 月$/.exec(serviceMonth);
        if (!monthMatch) throw badRequest('施工时间应为「YYYY 年 M 月」');
        const now = new Date();
        const monthIndex = Number(monthMatch[1]) * 12 + Number(monthMatch[2]);
        if (Number(monthMatch[1]) < 2000 || monthIndex > now.getFullYear() * 12 + now.getMonth() + 1) {
          throw badRequest('施工时间不能晚于当前月份');
        }
      }
      const durationText = payload.durationText === undefined ? undefined : String(payload.durationText).trim();
      if (durationText !== undefined && durationText.length > 20) throw badRequest('耗时不能超过 20 字');
      const hasEditPayload = ['title', 'summary', 'questionSlug', 'questionTitle', 'serviceName',
        'symptom', 'solution', 'sections', 'images', 'faq', 'serviceMonth', 'durationText'].some((key) => payload[key] !== undefined);
      const directChanged = [
        ['title', title],
        ['summary', summary],
        ['questionSlug', questionSlug],
        ['questionTitle', questionTitle],
        ['serviceName', serviceName],
        ['symptom', symptom],
        ['solution', solution],
        ['serviceMonthOverride', serviceMonth],
        ['durationOverride', durationText]
      ].some(([key, value]) => value !== undefined && (value || '') !== (item[key] || ''));
      const faqChanged = !!faq && JSON.stringify(faq) !== JSON.stringify(
        (Array.isArray(item.faq) ? item.faq : []).map((entry) => ({
          question: entry && entry.question,
          answer: entry && entry.answer,
          fixed: !!(entry && entry.fixed)
        }))
      );
      const sectionsChanged = !!(sections && sections.some((section) => section.changed));
      const imagesChanged = !!(images && images.some((image) => image.changed));
      const suggestedFaqKeys = legacy
        ? (item.sections || []).filter((section) => section.sectionKey === 'faq'
          && !(locked.sections || []).some((old) => old.sectionKey === 'faq')).map(() => 'faq')
        : [];
      const hasSuggestedFaq = suggestedFaqKeys.length > 0;
      if (!hasEditPayload || (!legacy && !directChanged && !sectionsChanged && !imagesChanged
        && !faqChanged && !hasSuggestedFaq)) return;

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
      if (faqChanged) data.faq = faq;
      if (serviceMonth !== undefined) data.serviceMonthOverride = serviceMonth || null;
      if (durationText !== undefined) data.durationOverride = durationText || null;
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
      if (locked.status === 'draft' && tx.caseSection.deleteMany) {
        await tx.caseSection.deleteMany({
          where: { caseId: id, sectionKey: 'ownerqa', source: { not: 'manual' } }
        });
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

  // 重新生成汇总：按当前工单事实重写自动文案。
  // 段落只覆盖 source !== 'manual' 的（人工改过的段落一律不动）；
  // 顶部字段（标题、结论、服务项目、检测发现、处理方式、问题归类）无法判断是否手改过，只有 fields=true 时才覆盖。
  async function regenerateSummary(id, auth, payload) {
    const expectedVersion = versionOf(payload);
    const withFields = !!(payload && payload.fields === true);
    await db.$transaction(async (tx) => {
      const locked = await lockCase(tx, id, auth.storeId);
      assertVersion(locked, expectedVersion);
      if (locked.status === 'published') {
        throw serviceError(409, 'CASE_PUBLISHED_READ_ONLY', '已发布案例为只读；请先撤回再修改');
      }
      if (!locked.order) throw badRequest('案例缺少工单，无法重新生成');
      const generated = caseGeneratedContent(locked.order);
      const currentVersion = (locked.contentVersion || 1) + 1;
      const data = {
        contentVersion: currentVersion,
        contentEdited: true,
        status: ['withdrawn', 'offline'].includes(locked.status) ? 'draft' : locked.status,
        reviewStatus: 'stale',
        latestReviewBatchId: null,
        reviewedAt: null,
        privacyPassed: false,
        privacyBlockReasons: ['案例内容已重新生成，需对最新版本重新完成全部检测'],
        publishConfirmedAt: null,
        publishConfirmedById: null,
        publishConfirmedByName: null,
        confirmedContentVersion: null,
        lastEditedAt: new Date(),
        lastEditedById: auth.employeeId || null,
        lastEditedByName: actorName(auth),
        summaryVersion: CASE_SUMMARY_VERSION,
        // 金额与车辆信息是工单事实，不是文案：每次都按工单刷新。
        vehicle: generated.vehicle,
        mileageKm: generated.mileageKm,
        priceCents: generated.priceCents,
        mainQuoteCents: generated.mainQuoteCents,
        supplementCents: generated.supplementCents,
        agreedItemCount: generated.agreedItemCount,
        amountSummary: generated.amountSummary,
        priceNote: generated.priceNote
      };
      if (withFields) {
        data.title = generated.title;
        data.summary = generated.summary;
        data.serviceName = generated.serviceName;
        data.symptom = generated.symptom;
        data.solution = generated.solution;
        data.questionSlug = generated.questionSlug;
        data.questionTitle = generated.questionTitle;
      }
      await tx.publicCase.update({ where: { id }, data });
      await tx.caseSection.updateMany({ where: { caseId: id }, data: { contentVersion: currentVersion } });
      const replaced = [];
      for (const section of generated.sections) {
        const old = (locked.sections || []).find((entry) => entry.sectionKey === section.sectionKey);
        if (old && (old.source || 'generated') === 'manual') continue;
        await tx.caseSection.upsert({
          where: { caseId_sectionKey: { caseId: id, sectionKey: section.sectionKey } },
          update: {
            title: section.title,
            body: section.body,
            sortOrder: section.sortOrder,
            contentVersion: currentVersion,
            source: 'generated',
            reviewedAt: null,
            reviewedByName: null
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
        replaced.push(section.title);
      }
      await tx.caseImage.updateMany({ where: { caseId: id }, data: { reviewStatus: 'stale' } });
      await recordAudit(tx, {
        auth,
        orderId: locked.orderId,
        action: 'case.regenerated',
        text: `案例汇总已重新生成为 v${currentVersion}；自动段落已替换（${replaced.join('、') || '无'}）${withFields ? '，标题与结论等字段一并重写' : ''}，人工改过的段落保留；旧检测结果与公开确认已失效`
      });
    });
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
    assertSummaryPersisted(item);

    // 新版案例：正文由系统生成，生成中或没有正文时不能发布。
    if ((item.templateVersion || 1) >= 2) {
      if (item.aiStatus === 'pending' || item.aiStatus === 'running') {
        throw serviceError(409, 'CASE_AI_IN_PROGRESS', '案例正文还在生成，稍后再发布', {
          aiStatus: item.aiStatus,
          aiStep: item.aiStep || ''
        });
      }
      const bodySection = (item.sections || []).find((section) => section.sectionKey === 'body');
      if (!String(bodySection && bodySection.body || '').trim()) {
        throw serviceError(409, 'CASE_BODY_NOT_READY', '案例正文还没生成，请重新生成后再发布');
      }
    }

    // 发布只拦「真会出问题」的事：公开副本没生成、正文没就绪、内容版本没确认。
    // 打码只做提醒不做硬拦：车牌能自动打，人脸/单据这类没法自动框，由店员确认风险后自行决定。
    const selectedImages = (item.images || []).filter((image) => !image.excluded);

    const orderPhotos = (item.order && item.order.photos || []).filter((photo) => !photo.pendingRef);
    const invalidImage = selectedImages.find((image) => {
      const photo = orderPhotos.find((candidate) => candidate.id === image.sourcePhotoId);
      const evidenceKind = String(photo && photo.evidenceKind || '');
      const sourceAllowed = photo && ['inspect', 'repair', 'quality'].includes(photo.stage)
        && !/certificate|invoice|document|id_card|license|bill|dashboard|belongings|plate|vin/i.test(evidenceKind);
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
        text: `案例 v${currentVersion} 已确认公开`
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

  // 「复制文案和图片」：未发布的案例公开图不可见，用商家预览签名地址取图。
  async function copyPack(id, auth) {
    const item = await db.publicCase.findFirst({
      where: { id, storeId: auth.storeId },
      include: caseDetailInclude
    });
    if (!item) throw notFound('案例不存在');
    const view = toCaseView(item);
    const publicCases = require('./public-case-service');
    const images = (item.images || [])
      .filter((image) => !image.excluded && image.publicKey)
      .slice()
      .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0))
      .map((image) => ({
        imageId: image.id,
        caption: image.caption || '',
        url: publicCases.merchantPreviewImageUrl(item, image)
      }));
    const meta = [
      [view.vehicle, view.modelYear].filter(Boolean).join(' '),
      view.mileageText,
      view.serviceMonth ? `${view.serviceMonth}施工` : '',
      view.durationText ? `耗时${view.durationText}` : ''
    ].filter(Boolean).join(' · ');
    const store = [view.storeProfile.name, view.storeProfile.city].filter(Boolean).join(' · ');
    const lines = [view.title, meta, store, ''];
    (view.bodyNodes || []).forEach((node) => {
      if (node.key === 'quote') {
        // 报价在页面上只有表格，复制文案时换成等价的文字明细。
        const quote = (view.caseFacts && view.caseFacts.quote) || {};
        const y = (cents) => `${((Number(cents) || 0) / 100).toFixed(2)} 元`;
        lines.push('【报价】');
        (quote.items || []).forEach((entry) => {
          lines.push(`${entry.name} ${y(entry.amountCents)}${entry.discounted ? '（减免）' : ''}`);
        });
        lines.push(`实收 ${y(Number(quote.paidCents) || Number(quote.totalCents))}`);
        lines.push('');
        return;
      }
      lines.push(node.title ? `【${node.title}】` : '', node.text, '');
    });
    if ((view.faq || []).length) {
      lines.push('常见问题');
      view.faq.forEach((entry) => {
        lines.push(`问：${entry.question}`, `答：${entry.answer}`, '');
      });
    }
    return {
      caseId: view.id,
      title: view.title,
      text: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
      faq: view.faq,
      images,
      contentVersion: view.contentVersion
    };
  }

  return { listCases, getCase, edit, regenerateSummary, markSectionReviewed, confirmPublication, publish, withdraw, copyPack };
}

const defaultService = createCaseService(prisma);

module.exports = {
  ...defaultService,
  createCaseService,
  caseInclude,
  caseDetailInclude
};
