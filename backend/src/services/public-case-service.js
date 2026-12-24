'use strict';

const prisma = require('../lib/prisma');
const config = require('../config');
const { HttpError } = require('../lib/http-error');
const storage = require('./storage-service');
const { analyzeLocalText } = require('./case-review-rules');
const { CASE_FACT_BOUNDARY } = require('../../../case-pool/lib/content');

const PUBLIC_IMAGE_PREFIX = 'public-cases/';
const PUBLIC_IMAGE_PROCESS = 'image/resize,w_1600/quality,q_90';
const SAFE_PUBLIC_KEY = /^[a-zA-Z0-9][a-zA-Z0-9/._-]*$/;
// 新增正文分组时必须显式加入公开白名单，避免内部备注分组被意外带出。
const PUBLIC_SECTION_KEYS = new Set(['intake', 'finding', 'quote', 'repair', 'delivery', 'ownerqa', 'faq']);
const PUBLIC_PRIVACY_RISK_CODES = new Set([
  'TEXT_PLATE',
  'TEXT_PHONE',
  'TEXT_VIN',
  'TEXT_ID_CARD',
  'TEXT_OWNER_NAME',
  'TEXT_WECHAT',
  'TEXT_ADDRESS',
  'TEXT_EXACT_DATE',
  'TEXT_EXACT_DATETIME'
]);

function publicNotFound() {
  return new HttpError(404, '公开案例不存在或已下架', 'PUBLIC_CASE_NOT_FOUND');
}

function textOrEmpty(value) {
  return value == null ? '' : String(value);
}

function publicAmount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : 0;
}

function currentVersion(item) {
  const version = Number(item && item.contentVersion);
  return Number.isInteger(version) && version > 0 ? version : 1;
}

function certificationStatus(item) {
  if (!item) return '';
  if (item.store && item.store.certification) {
    return String(item.store.certification.status || '');
  }
  // 兼容只查询门店认证列的注入实现；真实 Prisma 查询始终使用 store.certification。
  if (item.storeCertification) return String(item.storeCertification.status || '');
  if (item.store && item.store.certificationStatus !== undefined) {
    return String(item.store.certificationStatus || '');
  }
  return '';
}

function isStoreActive(item) {
  // 缺少状态时 fail closed，避免异常查询、历史投影或测试注入意外放行。
  return !!item && !!item.store && item.store.status === 'active';
}

function isStoreCertified(item) {
  return certificationStatus(item) === 'approved';
}

function isCurrentPublishedVersion(item) {
  return !!item
    && item.status === 'published'
    && item.publishedContentVersion !== null
    && item.publishedContentVersion !== undefined
    && Number(item.publishedContentVersion) === currentVersion(item);
}

function isPubliclyVisible(item) {
  return isCurrentPublishedVersion(item) && isStoreActive(item) && isStoreCertified(item)
    && item.store.publicProfile !== false
    && !!textOrEmpty(item.store.certification && item.store.certification.licenseName).trim();
}

function validCaseId(value) {
  const id = String(value || '');
  return /^[a-zA-Z0-9_-]{1,191}$/.test(id) ? id : null;
}

function storeFilter(value) {
  if (value === undefined || value === null || value === '') return null;
  const storeId = String(value);
  if (!/^[a-zA-Z0-9_-]{1,191}$/.test(storeId)) {
    throw new HttpError(400, '门店标识不正确', 'INVALID_STORE_ID');
  }
  return storeId;
}

function visibilityWhere(extra = {}) {
  return {
    ...extra,
    status: 'published',
    publishedContentVersion: { not: null },
    store: {
      is: {
        status: 'active',
        publicProfile: true,
        certification: {
          is: { status: 'approved' }
        }
      }
    }
  };
}

function publicDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  // 仅返回公开发布日期（中国标准时间日历日），不返回维修、交车或编辑时间。
  return new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function publicCity(address, explicitCity) {
  const explicit = textOrEmpty(explicitCity).trim();
  if (explicit) return explicit.slice(0, 40);
  const value = textOrEmpty(address).trim();
  if (!value) return '';

  const municipality = value.match(/^(北京|上海|天津|重庆)(?:市)?/);
  if (municipality) return `${municipality[1]}市`;

  // 详细地址只用于提取城市级信息，省份、门牌、区县和街道均不进入公开响应。
  const withoutProvince = value.replace(/^.*?(?:省|自治区)/, '');
  const city = withoutProvince.match(/([\u4e00-\u9fa5]{2,12}?(?:市|自治州|地区|盟))/);
  return city ? city[1].slice(0, 40) : '';
}

function safePublicCity(value) {
  const city = textOrEmpty(value).trim().slice(0, 40);
  return /^[\u4e00-\u9fa5]{2,12}(?:市|自治州|地区|盟)$/.test(city) ? city : '';
}

function publicStore(store, fullProfile) {
  store = store && typeof store === 'object' ? store : {};
  const certification = store.certification && typeof store.certification === 'object'
    ? store.certification : {};
  const base = {
    id: textOrEmpty(store.id).slice(0, 191),
    // 公开名称只取认证主体；自由编辑的门店昵称不能替代认证名称。
    name: textOrEmpty(certification.licenseName || store.licenseName).slice(0, 120),
    city: safePublicCity(store.city)
  };
  if (!fullProfile) return base;
  const list = (value) => Array.isArray(value)
    ? value.map((entry) => textOrEmpty(entry).trim().slice(0, 80)).filter(Boolean).slice(0, 30)
    : [];
  return {
    ...base,
    address: textOrEmpty(store.address).slice(0, 200),
    phone: textOrEmpty(store.phone).slice(0, 30),
    openingHours: textOrEmpty(store.openingHours).slice(0, 120),
    intro: textOrEmpty(store.intro).slice(0, 2000),
    services: list(store.services),
    capabilities: list(store.capabilities),
    certificates: list(store.certificates),
    verificationText: certification.status === 'approved'
      ? (/测试|验收/.test(`${store.name || ''}${certification.licenseName || ''}`)
        ? '预发测试门店，仅用于功能验收，不承接真实业务'
        : '营业执照与主体信息已通过平台认证核验')
      : ''
  };
}

function publicAmountSummary(item) {
  const raw = item.amountSummary && typeof item.amountSummary === 'object'
    && !Array.isArray(item.amountSummary) ? item.amountSummary : {};
  const projects = Array.isArray(raw.projects) ? raw.projects : [];
  const summary = {
    mainQuoteCents: publicAmount(raw.mainQuoteCents !== undefined
      ? raw.mainQuoteCents : item.mainQuoteCents),
    supplementCents: publicAmount(raw.supplementCents !== undefined
      ? raw.supplementCents : item.supplementCents),
    totalCents: publicAmount(raw.totalCents !== undefined
      ? raw.totalCents : (item.priceCents !== undefined ? item.priceCents : raw.totalCents)),
    agreedItemCount: publicAmount(raw.agreedItemCount !== undefined
      ? raw.agreedItemCount : item.agreedItemCount),
    currency: 'CNY',
    scope: 'confirmed_agreed_main_and_supplement',
    priceNote: textOrEmpty(item.priceNote || raw.priceNote),
    projects: projects.map((project) => ({
      name: textOrEmpty(project.name).slice(0, 160),
      kind: project.kind === 'supplement' ? 'supplement' : 'main',
      quoteLineKind: project.quoteLineKind === 'parts' ? 'parts' : 'repair',
      qty: publicAmount(project.qty),
      amountCents: publicAmount(project.amountCents !== undefined
        ? project.amountCents : project.priceCents),
      supplyType: project.supplyType === 'parts' ? 'parts' : 'service',
      partSource: ['store', 'customer', 'other'].includes(project.partSource) ? project.partSource : '',
      partBrand: textOrEmpty(project.partBrand).slice(0, 80),
      partModel: textOrEmpty(project.partModel).slice(0, 120),
      warranty: textOrEmpty(project.warranty).slice(0, 120),
      feeSplit: project.feeSplit && typeof project.feeSplit === 'object' ? {
        partsFeeCents: publicAmount(project.feeSplit.partsFeeCents),
        laborFeeCents: publicAmount(project.feeSplit.laborFeeCents),
        otherFeeCents: publicAmount(project.feeSplit.otherFeeCents),
        note: textOrEmpty(project.feeSplit.note).slice(0, 120)
      } : null
    }))
  };
  if (raw.repairItemCount !== undefined) {
    summary.repairItemCount = publicAmount(raw.repairItemCount);
  }
  return summary;
}

function normalizePublicImageKey(value) {
  let key = textOrEmpty(value).trim();
  if (key.startsWith(storage.STORAGE_SCHEME)) key = key.slice(storage.STORAGE_SCHEME.length);
  key = key.replace(/^\/+/, '');
  if (!key.startsWith(PUBLIC_IMAGE_PREFIX)
    || key.includes('..')
    || key.includes('//')
    || !SAFE_PUBLIC_KEY.test(key)) {
    return null;
  }
  return key;
}

function publicApiBase(baseUrl) {
  const base = textOrEmpty(baseUrl).trim().replace(/\/+$/, '');
  if (!base) return '/api/v1';
  return /\/api\/v1$/.test(base) ? base : `${base}/api/v1`;
}

function imagePublicUrl(image, options = {}) {
  if (typeof options.imageUrlBuilder === 'function') {
    return options.imageUrlBuilder(image);
  }
  const base = publicApiBase(options.publicBaseUrl || config.publicBaseUrl);
  return `${base}/public/case-images/${encodeURIComponent(image.id)}`;
}

function merchantPreviewImageUrl(item, image, options = {}) {
  const ttl = Math.max(300, Number(config.storage.signedUrlTtlSeconds) || 7200);
  const expires = Math.floor(Date.now() / 1000) + ttl;
  const contentVersion = currentVersion(item);
  const signature = storage.signCasePreviewToken({
    caseId: item.id, imageId: image.id, storeId: item.storeId, contentVersion, expires
  });
  const base = publicApiBase(options.publicBaseUrl || config.publicBaseUrl);
  const query = new URLSearchParams({
    caseId: item.id,
    storeId: item.storeId,
    version: String(contentVersion),
    expires: String(expires),
    signature
  });
  return `${base}/merchant/case-preview-images/${encodeURIComponent(image.id)}?${query}`;
}

function publicImages(item, options) {
  return (Array.isArray(item.images) ? item.images : [])
    .filter((image) => image
      && image.id
      && !image.excluded
      && normalizePublicImageKey(image.publicKey))
    .slice()
    .sort((a, b) => publicAmount(a.sortOrder) - publicAmount(b.sortOrder))
    .map((image) => ({
      id: image.id,
      publicUrl: options.merchantPreview
        ? merchantPreviewImageUrl(item, image, options)
        : imagePublicUrl(image, options),
      ...(options.fullContent || options.merchantPreview ? {
        caption: textOrEmpty(image.caption).slice(0, 2000),
        sectionKey: textOrEmpty(image.sectionKey || 'repair').slice(0, 40),
        sortOrder: publicAmount(image.sortOrder)
      } : {})
    }));
}

function publicSections(item, options) {
  return (Array.isArray(item.sections) ? item.sections : [])
    .slice()
    .sort((a, b) => publicAmount(a.sortOrder) - publicAmount(b.sortOrder))
    .map((section) => {
      const key = textOrEmpty(section.sectionKey || section.key).slice(0, 40);
      const rawBody = textOrEmpty(section.body);
      const body = key === 'faq'
        ? rawBody.replace(/(^|\n)(答[:：])\s*(?!【通用说明】)/g, '$1$2【通用说明】')
        : rawBody;
      return {
        key,
        title: textOrEmpty(section.title).slice(0, 120),
        body,
        ...(options.fullContent ? { sortOrder: publicAmount(section.sortOrder) } : {})
      };
    })
    .filter((section) => PUBLIC_SECTION_KEYS.has(section.key));
}

function publicFaq(item) {
  const section = (Array.isArray(item.sections) ? item.sections : [])
    .find((entry) => (entry.sectionKey || entry.key) === 'faq');
  const body = textOrEmpty(section && section.body);
  return body.split(/\n{2,}/).map((block) => {
    const match = block.trim().match(/^问[:：]\s*([\s\S]*?)\n答[:：]\s*([\s\S]*)$/);
    if (!match) return null;
    const answer = match[2].trim();
    return {
      question: match[1].trim(),
      // 单独抽取 FAQ 时也保留通用属性，防止被当成该单逐项检测结论。
      answer: answer.startsWith('【通用说明】') ? answer : `【通用说明】${answer}`,
      scope: 'general_guidance',
      caseSpecificFacts: '仅答案末尾明确标注为本单金额或本单质保的内容属于该个案事实'
    };
  }).filter(Boolean);
}

function publicMileage(value) {
  const mileage = Math.round(Number(value) / 1000) * 1000;
  return Number.isFinite(mileage) && mileage > 0 ? mileage : null;
}

function buildPublicCaseView(item, options = {}) {
  if (!item) return null;
  const sections = publicSections(item, options);
  const full = !!options.fullContent;
  return {
    id: item.id,
    title: textOrEmpty(item.title),
    vehicle: textOrEmpty(item.vehicle),
    symptom: textOrEmpty(item.symptom),
    solution: textOrEmpty(item.solution),
    priceNote: textOrEmpty(item.priceNote
      || (item.amountSummary && item.amountSummary.priceNote)),
    amountSummary: publicAmountSummary(item),
    sections,
    faq: publicFaq(item),
    publishedAt: publicDate(item.publishedAt),
    store: publicStore(item.store, full),
    images: publicImages(item, options),
    ...(full || options.merchantPreview ? {
      contentVersion: options.merchantPreview ? currentVersion(item) : undefined,
      summary: textOrEmpty(item.summary),
      questionSlug: /^[a-z0-9-]{0,80}$/.test(textOrEmpty(item.questionSlug)) ? item.questionSlug : '',
      questionTitle: textOrEmpty(item.questionTitle).slice(0, 160),
      serviceName: textOrEmpty(item.serviceName).slice(0, 120),
      mileageKm: publicMileage(item.mileageKm),
      updatedAt: publicDate(item.publishedAt),
      canonicalPath: `/cases/${encodeURIComponent(item.id)}`,
      factBoundary: CASE_FACT_BOUNDARY,
      limitation: '本案例仅记录该车辆在特定检测与施工条件下的处理过程，不构成通用维修结论或统一报价；具体方案需以实车检查为准。'
    } : {})
  };
}

const toPublicCaseView = buildPublicCaseView;

// 字段白名单不能洗白历史稿件中已写入正文的车牌、电话、VIN 或完整日期。
// 这里只复用本地规则的布尔结论，不向匿名响应返回检测项、原因或批次信息。
function hasPublicPrivacyRisk(view) {
  if (!view) return true;
  const review = analyzeLocalText({
    title: view.title,
    vehicle: view.vehicle,
    symptom: view.symptom,
    solution: view.solution,
    priceNote: view.priceNote,
    summary: view.summary,
    questionTitle: view.questionTitle,
    serviceName: view.serviceName,
    // 门店名称、地址、电话是主动公开的经营信息，不按车主个人信息扫描；
    // 所有案例正文和栏目标题仍需扫描；固定栏目名由姓名规则的泛称白名单处理。
    sections: view.sections,
    fields: view.amountSummary.projects.map((project) => ({
      fieldKey: 'projectName',
      body: project.name
    })).concat(view.images.map((image, index) => ({
      fieldKey: `imageCaption_${index}`,
      body: image.caption || ''
    })))
  });
  return (review.riskCodes || []).some((code) => PUBLIC_PRIVACY_RISK_CODES.has(code));
}

function buildSafePublicCaseView(item, options = {}) {
  const view = buildPublicCaseView(item, options);
  return hasPublicPrivacyRisk(view) ? null : view;
}

const publicCaseInclude = Object.freeze({
  sections: { orderBy: { sortOrder: 'asc' } },
  images: { orderBy: { sortOrder: 'asc' } },
  store: {
    select: {
      id: true,
      name: true,
      address: true,
      phone: true,
      city: true,
      openingHours: true,
      intro: true,
      services: true,
      capabilities: true,
      certificates: true,
      publicProfile: true,
      status: true,
      certification: { select: { status: true, licenseName: true } }
    }
  }
});

async function readPublicImageBuffer(key, readOptions) {
  // Task3 可在 storage-service 增加 readPublicImage；未接入前沿用普通缓冲读取。
  if (typeof storage.readPublicImage === 'function') {
    return storage.readPublicImage(key, readOptions);
  }
  return storage.readImageBuffer(key, readOptions);
}

function createPublicCaseService(db, options = {}) {
  if (!db || !db.publicCase) throw new Error('createPublicCaseService 需要注入 db.publicCase');

  // 仅执行公开可见性查询与状态复核，不做响应投影；供列表、详情和图片共用。
  async function findVisiblePublicCases(query = {}) {
    const where = visibilityWhere();
    const storeId = storeFilter(query.storeId);
    if (storeId) where.storeId = storeId;
    const rows = await db.publicCase.findMany({
      where,
      include: publicCaseInclude,
      orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }]
    });
    return rows.filter(isPubliclyVisible);
  }

  async function findVisiblePublicCase(id, query = {}) {
    const caseId = validCaseId(id);
    if (!caseId) return null;
    const where = visibilityWhere({ id: caseId });
    const storeId = storeFilter(query.storeId);
    if (storeId) where.storeId = storeId;
    const item = await db.publicCase.findFirst({ where, include: publicCaseInclude });
    return isPubliclyVisible(item) ? item : null;
  }

  async function listCases(query = {}, projectionOptions = {}) {
    const rows = await findVisiblePublicCases(query);
    const mergedOptions = { ...options, ...projectionOptions };
    return rows
      .map((item) => buildSafePublicCaseView(item, mergedOptions))
      .filter(Boolean);
  }

  async function getCase(id, query = {}, projectionOptions = {}) {
    const item = await findVisiblePublicCase(id, query);
    if (!item) throw publicNotFound();
    const view = buildSafePublicCaseView(item, { ...options, ...projectionOptions });
    if (!view) throw publicNotFound();
    return view;
  }

  // 仅供已鉴权的商家路由调用：必须传入 req.auth.storeId，不能信任匿名 query.storeId。
  // 读取当前 contentVersion（包括草稿/已下架），但仍严格按门店归属隔离并复用公开投影。
  async function getMerchantPreview(caseId, storeId, projectionOptions = {}) {
    const id = validCaseId(caseId);
    const ownerStoreId = storeFilter(storeId);
    if (!id || !ownerStoreId) throw publicNotFound();
    const item = await db.publicCase.findFirst({
      where: { id, storeId: ownerStoreId },
      include: publicCaseInclude
    });
    if (!item) throw publicNotFound();
    return {
      ...buildPublicCaseView(item, { ...options, ...projectionOptions, merchantPreview: true }),
      // 仅商家预览需要绑定 expectedVersion；匿名投影不返回内容版本或审核元数据。
      contentVersion: currentVersion(item)
    };
  }

  async function getShelf() {
    const items = await listCases();
    return { hasPublicCases: items.length > 0, total: items.length };
  }

  async function getStoreProfile(storeId) {
    const id = storeFilter(storeId);
    if (!id) throw publicNotFound();
    const rows = await findVisiblePublicCases({ storeId: id });
    if (!rows.length) throw publicNotFound();
    const first = buildPublicCaseView(rows[0], { ...options, fullContent: true });
    if (!first || !first.store || !first.store.name) throw publicNotFound();
    const cases = rows
      .map((item) => buildSafePublicCaseView(item, { ...options, fullContent: true }))
      .filter(Boolean);
    if (!cases.length) throw publicNotFound();
    const store = first.store;
    return {
      ...store,
      caseCount: cases.length,
      cases,
      services: store.services.length ? store.services
        : [...new Set(cases.map((item) => item.serviceName).filter(Boolean))],
      capabilities: store.capabilities.length ? store.capabilities
        : [...new Set(cases.map((item) => item.questionTitle || item.serviceName).filter(Boolean))].slice(0, 12)
    };
  }

  async function getMerchantPreviewImage(imageId, query = {}) {
    const id = validCaseId(imageId);
    const caseId = validCaseId(query.caseId);
    const storeId = storeFilter(query.storeId);
    const version = Number(query.version || query.contentVersion);
    if (!id || !caseId || !storeId || !Number.isInteger(version) || version < 1) throw publicNotFound();
    if (!storage.verifyCasePreviewToken({
      caseId,
      imageId: id,
      storeId,
      contentVersion: version,
      expires: query.expires,
      signature: query.signature
    })) {
      throw new HttpError(403, '案例预览图片地址已失效', 'CASE_PREVIEW_IMAGE_FORBIDDEN');
    }
    const image = await db.caseImage.findUnique({
      where: { id },
      select: {
        id: true,
        publicKey: true,
        excluded: true,
        case: {
          select: {
            id: true,
            storeId: true,
            status: true,
            contentVersion: true,
            publishedContentVersion: true,
            store: { select: { status: true } }
          }
        }
      }
    });
    const publicKey = image && !image.excluded ? normalizePublicImageKey(image.publicKey) : null;
    if (!publicKey || !image.case || image.case.id !== caseId || image.case.storeId !== storeId
      || currentVersion(image.case) !== version || !isStoreActive(image.case)) {
      throw publicNotFound();
    }
    const reader = options.imageReader || readPublicImageBuffer;
    return reader(publicKey, {
      storeId,
      caseId,
      process: PUBLIC_IMAGE_PROCESS,
      redirect: false
    });
  }

  async function getPublicImage(imageId) {
    const id = validCaseId(imageId);
    if (!id || !db.caseImage || typeof db.caseImage.findUnique !== 'function') {
      throw publicNotFound();
    }
    const image = await db.caseImage.findUnique({
      where: { id },
      select: {
        id: true,
        publicKey: true,
        excluded: true,
        case: {
          select: {
            id: true,
            storeId: true,
            title: true,
            vehicle: true,
            symptom: true,
            solution: true,
            priceNote: true,
            amountSummary: true,
            status: true,
            contentVersion: true,
            publishedContentVersion: true,
            sections: { select: { sectionKey: true, title: true, body: true, sortOrder: true } },
            store: {
              select: {
                name: true,
                address: true,
                status: true,
                certification: { select: { status: true, licenseName: true } }
              }
            }
          }
        }
      }
    });
    const publicKey = image && !image.excluded ? normalizePublicImageKey(image.publicKey) : null;
    if (!publicKey || !isPubliclyVisible(image.case)
      || hasPublicPrivacyRisk(buildPublicCaseView(image.case, options))) {
      throw publicNotFound();
    }
    const reader = options.imageReader || readPublicImageBuffer;
    return reader(publicKey, {
      storeId: image.case.storeId,
      caseId: image.case.id,
      process: PUBLIC_IMAGE_PROCESS,
      redirect: false
    });
  }

  return {
    findVisiblePublicCases,
    findVisiblePublicCase,
    listCases,
    getCase,
    getMerchantPreview,
    getMerchantPreviewImage,
    getShelf,
    getStoreProfile,
    getPublicImage
  };
}

const defaultService = createPublicCaseService(prisma);

module.exports = {
  ...defaultService,
  createPublicCaseService,
  // 纯投影：不查库、不判断发布状态，供商家发布前预览和公开读取共同复用。
  buildPublicCaseView,
  projectPublicCase: buildPublicCaseView,
  toPublicCaseView: buildPublicCaseView,
  buildSafePublicCaseView,
  hasPublicPrivacyRisk,
  isPubliclyVisible,
  isCurrentPublishedVersion,
  isStoreCertified,
  visibilityWhere,
  normalizePublicImageKey,
  publicDate,
  publicCity,
  publicCaseInclude,
  PUBLIC_IMAGE_PREFIX
};
