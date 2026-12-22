// 案例能力层：读取案例草稿、编辑正文/图片、触发当前版本全部检测、确认公开并发布。
// 公开门槛全部复用案例服务与检测服务，工具只负责把模型参数映射到同一套服务。
const caseService = require('../case-service');
const caseReviewService = require('../case-review-service');
const {
  cleanText,
  keepText,
  serviceOf,
  orderServiceOf,
  loadOrderFor
} = require('./stage-helpers');
const { badRequest } = require('../../lib/http-error');

function resolveServices(services) {
  const source = services || {};
  return {
    cases: serviceOf(source, 'caseService', caseService),
    caseReviews: serviceOf(source, 'caseReviewService', caseReviewService),
    orderService: orderServiceOf(source)
  };
}

function caseSummary(item) {
  const source = item || {};
  return {
    id: source.id,
    orderId: source.orderId || '',
    status: source.status,
    displayStatus: source.displayStatus || '',
    editable: source.editable !== false,
    readOnly: !!source.readOnly,
    contentVersion: source.contentVersion || 1,
    summaryVersion: source.summaryVersion || 0,
    summarySaveRequired: !!source.summarySaveRequired,
    reviewStatus: source.reviewStatus || 'unreviewed',
    reviewStatusText: source.reviewStatusText || '',
    qualityScore: source.qualityScore,
    qualityThreshold: source.qualityThreshold,
    qualityPassed: !!source.qualityPassed,
    privacyPassed: !!source.privacyPassed,
    privacyBlockReasons: source.privacyBlockReasons || [],
    completenessTips: source.completenessTips || [],
    publishConfirmed: !!source.publishConfirmed,
    title: source.title || '',
    summary: source.summary || '',
    questionSlug: source.questionSlug || '',
    questionTitle: source.questionTitle || '',
    serviceName: source.serviceName || '',
    symptom: source.symptom || '',
    solution: source.solution || '',
    sections: (source.sections || []).map((section) => ({
      key: section.key || section.sectionKey,
      title: section.title,
      body: section.body,
      source: section.source || '',
      reviewed: !!section.reviewedAt
    })),
    images: (source.images || []).map((image) => ({
      id: image.id,
      sourcePhotoId: image.sourcePhotoId,
      caption: image.caption || '',
      excluded: !!image.excluded,
      sectionKey: image.sectionKey || '',
      hasPublicCopy: !!image.hasPublicCopy,
      status: image.status || ''
    })),
    evidenceGroups: (source.evidenceGroups || []).map((group) => ({
      key: group.key,
      title: group.title,
      photos: (group.photos || []).map((photo) => ({
        id: photo.id,
        stage: photo.stage,
        caption: photo.caption || ''
      }))
    })),
    latestReviewBatchId: source.latestReviewBatchId || ''
  };
}

async function resolveCase(orderId, args, auth, services, resolved) {
  const order = await loadOrderFor(orderId, auth, services);
  const input = args || {};
  const explicit = cleanText(input.caseId, 191);
  const caseId = explicit || ((order.cases || [])[0] && (order.cases || [])[0].id) || '';
  if (!caseId) throw badRequest('本单还没有案例草稿；维修单交车后会自动生成案例草稿');
  const item = await resolved.cases.getCase(caseId, auth.storeId);
  if (!item) throw badRequest('案例不存在');
  if (item.orderId && item.orderId !== order.id) throw badRequest('案例不属于当前维修单');
  return { order, item };
}

function requireVersion(args) {
  const value = Number(args && args.expectedVersion);
  if (!Number.isInteger(value) || value < 1) {
    throw badRequest('请先读取案例状态，并带上当前 contentVersion 作为 expectedVersion');
  }
  return value;
}

async function readCaseState(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const { item } = await resolveCase(orderId, args, auth, services, resolved);
  return caseSummary(item);
}

async function editCase(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const input = args || {};
  const expectedVersion = requireVersion(input);
  const { item } = await resolveCase(orderId, input, auth, services, resolved);
  const payload = { expectedVersion };
  if (input.title !== undefined) payload.title = keepText(input.title, 160);
  if (input.summary !== undefined) payload.summary = keepText(input.summary, 2000);
  if (input.questionSlug !== undefined) payload.questionSlug = cleanText(input.questionSlug, 80);
  if (input.questionTitle !== undefined) payload.questionTitle = cleanText(input.questionTitle, 160);
  if (input.serviceName !== undefined) payload.serviceName = cleanText(input.serviceName, 120);
  if (input.symptom !== undefined) payload.symptom = keepText(input.symptom, 10000);
  if (input.solution !== undefined) payload.solution = keepText(input.solution, 10000);
  if (Array.isArray(input.sections)) {
    payload.sections = input.sections.map((section) => ({
      key: cleanText(section && (section.key || section.sectionKey), 40),
      title: section && section.title !== undefined ? cleanText(section.title, 80) : undefined,
      body: section && section.body !== undefined ? keepText(section.body, 20000) : undefined
    }));
  }
  if (Array.isArray(input.images)) {
    payload.images = input.images.map((image) => ({
      id: image && image.id ? cleanText(image.id, 80) : undefined,
      sourcePhotoId: image && (image.sourcePhotoId || image.photoId) ? cleanText(image.sourcePhotoId || image.photoId, 80) : undefined,
      caption: image && image.caption !== undefined ? keepText(image.caption, 2000) : undefined,
      excluded: image && image.excluded !== undefined ? !!image.excluded : undefined,
      sectionKey: image && image.sectionKey !== undefined ? cleanText(image.sectionKey, 40) : undefined,
      sortOrder: image && image.sortOrder !== undefined ? Number(image.sortOrder) : undefined
    }));
  }
  const hasField = ['title', 'summary', 'questionSlug', 'questionTitle', 'serviceName', 'symptom', 'solution']
    .some((key) => payload[key] !== undefined) || payload.sections || payload.images;
  if (!hasField) throw badRequest('请说明要修改案例的哪些内容');
  const updated = await resolved.cases.edit(item.id, auth, payload);
  const changed = (updated.contentVersion || 1) !== (item.contentVersion || 1);
  return {
    ok: true,
    receipt: changed ? `案例内容已保存为 v${updated.contentVersion}，公开前需要重新完成检测确认` : '案例内容没有变化',
    data: caseSummary(updated),
    cues: [{ type: 'fill', stage: 'case', caseId: item.id }, { type: 'refresh', stage: 'case' }]
  };
}

function reviewSummary(batch) {
  const source = batch || {};
  return {
    id: source.id || '',
    status: source.status || '',
    contentVersion: source.contentVersion || 0,
    errorCode: source.errorCode || '',
    errorMessage: source.errorMessage || '',
    completedAt: source.completedAt || null
  };
}

async function runCaseReview(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const input = args || {};
  const expectedVersion = requireVersion(input);
  const { item } = await resolveCase(orderId, input, auth, services, resolved);
  const batch = await resolved.caseReviews.startReview(item.id, auth, { expectedVersion });
  let latest = null;
  try {
    latest = await resolved.cases.getCase(item.id, auth.storeId);
  } catch (error) {
    latest = item;
  }
  const status = batch && batch.status ? batch.status : (latest && latest.reviewStatus) || '';
  const passed = status === 'passed' && latest && latest.reviewStatus === 'passed';
  const receipt = passed
    ? '案例当前版本全部检测通过，可以确认公开'
    : (batch && (batch.errorMessage || batch.errorCode)
      ? `案例检测未通过：${batch.errorMessage || batch.errorCode}`
      : '案例检测已提交，结果尚未通过，请查看未通过原因并修改');
  return {
    ok: passed,
    error: passed ? '' : receipt,
    receipt: passed ? receipt : '',
    data: Object.assign(reviewSummary(batch), { case: caseSummary(latest) }),
    cues: [{ type: 'reviewed', stage: 'case', status }, { type: 'refresh', stage: 'case' }]
  };
}

async function confirmCasePublication(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const input = args || {};
  const expectedVersion = requireVersion(input);
  const { item } = await resolveCase(orderId, input, auth, services, resolved);
  const updated = await resolved.cases.confirmPublication(item.id, auth, { expectedVersion });
  return {
    ok: true,
    receipt: `已确认公开案例 v${expectedVersion}，车主导航与公开页将展示这一版内容`,
    data: caseSummary(updated),
    cues: [{ type: 'confirmed', stage: 'case' }, { type: 'refresh', stage: 'case' }]
  };
}

async function publishCase(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const input = args || {};
  const expectedVersion = requireVersion(input);
  const { item } = await resolveCase(orderId, input, auth, services, resolved);
  const updated = await resolved.cases.publish(item.id, auth, { expectedVersion });
  return {
    ok: true,
    receipt: `案例已公开发布（v${updated.contentVersion || expectedVersion}），公开页可被查看和分享`,
    data: caseSummary(updated),
    cues: [{ type: 'published', stage: 'case' }, { type: 'refresh', stage: 'case' }]
  };
}

module.exports = {
  readCaseState,
  editCase,
  runCaseReview,
  confirmCasePublication,
  publishCase
};
