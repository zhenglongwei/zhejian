'use strict';

const prisma = require('../lib/prisma');
const config = require('../config');
const { HttpError } = require('../lib/http-error');
const storage = require('./storage-service');
const { analyzeLocalText } = require('./case-review-rules');
const { CASE_FACT_BOUNDARY } = require('../../../case-pool/lib/content');
const { publicProfileView, findPublicImage } = require('./store-profile-service');
const { PART_TIER_OPTIONS, partTierLabel, partBasisLabel } = require('../../../constants/part-types');

const PUBLIC_IMAGE_PREFIX = 'public-cases/';
const PUBLIC_IMAGE_PROCESS = 'image/resize,w_1600/quality,q_90';
const SAFE_PUBLIC_KEY = /^[a-zA-Z0-9][a-zA-Z0-9/._-]*$/;
// 新增正文分组时必须显式加入公开白名单，避免内部备注分组被意外带出。
// body 是新版案例的整篇正文（内含节点小标题）。
const PUBLIC_SECTION_KEYS = new Set(['body', 'intake', 'finding', 'quote', 'repair', 'delivery', 'ownerqa', 'faq']);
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

// 极简案例文案小程序发布的门店自述案例：不伪造认证，页面明确标注未认证。
const MVP_REVIEW_STATUS = 'mvp_published';
function isMvpPublished(item) {
  return !!item && item.reviewStatus === MVP_REVIEW_STATUS;
}

function isCurrentPublishedVersion(item) {
  return !!item
    && item.status === 'published'
    && item.publishedContentVersion !== null
    && item.publishedContentVersion !== undefined
    && Number(item.publishedContentVersion) === currentVersion(item);
}

function isPubliclyVisible(item) {
  if (!isCurrentPublishedVersion(item) || !isStoreActive(item) || item.store.publicProfile === false) return false;
  if (isMvpPublished(item)) return true;
  return isStoreCertified(item)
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
    OR: [
      {
        store: {
          is: {
            status: 'active',
            publicProfile: true,
            certification: {
              is: { status: 'approved' }
            }
          }
        }
      },
      {
        reviewStatus: MVP_REVIEW_STATUS,
        store: {
          is: {
            status: 'active',
            publicProfile: true
          }
        }
      }
    ]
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

function publicStore(store, fullProfile, options = {}) {
  store = store && typeof store === 'object' ? store : {};
  const certification = store.certification && typeof store.certification === 'object'
    ? store.certification : {};
  const base = {
    id: textOrEmpty(store.id).slice(0, 191),
    // 公开名称只取认证主体；自由编辑的门店昵称不能替代认证名称。
    // 极简案例功能允许未认证门店发布，此时明确标为门店自述并展示门店名称。
    name: textOrEmpty(certification.licenseName || store.licenseName
      || (options.unverifiedStore ? store.name : '')).slice(0, 120),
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
    ...publicProfileView(store, {
      imageUrlBuilder: (imageId) => storeImagePublicUrl(base.id, imageId, options)
    }),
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
      ...(partTierLabel(project.partTier) ? { partTier: project.partTier, partTierLabel: partTierLabel(project.partTier) } : {}),
      ...(partBasisLabel(project.partBasis) ? { partBasis: project.partBasis, partBasisLabel: partBasisLabel(project.partBasis) } : {}),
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

function storeImagePublicUrl(storeId, imageId, options = {}) {
  const base = publicApiBase(options.publicBaseUrl || config.publicBaseUrl);
  return `${base}/public/store-images/${encodeURIComponent(imageId)}?storeId=${encodeURIComponent(storeId)}`;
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
      caption: textOrEmpty(image.caption).slice(0, 2000),
      // 图片所属正文节点，公开页据此把图片插到对应段落下面。
      sectionKey: textOrEmpty(image.sectionKey).slice(0, 40),
      // 图片跟着具体项目：inspection=检查项，work=施工项。
      refType: textOrEmpty(image.refType).slice(0, 20),
      refKey: textOrEmpty(image.refKey).slice(0, 191),
      sortOrder: publicAmount(image.sortOrder)
    }));
}

function publicSections(item, options) {
  // 新版案例只有一篇正文；历史分组一律不再公开。
  const isV2 = Number(item.templateVersion) >= 2;
  return (Array.isArray(item.sections) ? item.sections : [])
    .slice()
    .sort((a, b) => publicAmount(a.sortOrder) - publicAmount(b.sortOrder))
    .map((section) => {
      const key = textOrEmpty(section.sectionKey || section.key).slice(0, 40);
      return {
        key,
        title: textOrEmpty(section.title).slice(0, 120),
        // 正文原样输出：FAQ 答案不再单边加「【通用说明】」，保证 HTML 与 JSON-LD 同源。
        body: textOrEmpty(section.body),
        ...(options.fullContent ? { sortOrder: publicAmount(section.sortOrder) } : {})
      };
    })
    .filter((section) => (isV2 ? section.key === 'body' : PUBLIC_SECTION_KEYS.has(section.key)));
}

function publicFaq(item) {
  // 新版案例的 FAQ 是结构化存储，问题由店员维护（含固定的开票问题）。
  if (Array.isArray(item.faq) && item.faq.length) {
    return item.faq.map((entry) => ({
      question: textOrEmpty(entry && entry.question).slice(0, 120),
      answer: textOrEmpty(entry && entry.answer).slice(0, 1200),
      basis: '',
      scope: 'general_guidance',
      caseSpecificFacts: '答案中的金额与质保信息属于本单事实，其余为通用说明'
    })).filter((entry) => entry.question && entry.answer);
  }
  const section = (Array.isArray(item.sections) ? item.sections : [])
    .find((entry) => (entry.sectionKey || entry.key) === 'faq');
  const body = textOrEmpty(section && section.body);
  return body.split(/\n{2,}/).map((block) => {
    const match = block.trim().match(/^问[:：]\s*([\s\S]*?)\n答[:：]\s*([\s\S]*?)(?:\n依据[:：]\s*([\s\S]*))?$/);
    if (!match) return null;
    return {
      question: match[1].trim(),
      answer: match[2].trim(),
      basis: textOrEmpty(match[3]),
      scope: 'general_guidance',
      caseSpecificFacts: '仅答案末尾明确标注为本单金额或本单质保的内容属于该个案事实'
    };
  }).filter(Boolean);
}

// 施工时间与工期只从正文「施工过程」首行取，和页面正文同源，不另外读工单。
const WORK_META_PATTERN = /施工时间：(\d{4} 年 \d{1,2} 月)(?:；工期：([^；\n]+))?/;

function publicWorkMeta(item) {
  const section = (Array.isArray(item.sections) ? item.sections : [])
    .find((entry) => (entry.sectionKey || entry.key) === 'repair');
  const match = WORK_META_PATTERN.exec(textOrEmpty(section && section.body));
  return {
    serviceMonth: match ? match[1] : '',
    durationText: match ? textOrEmpty(match[2]) : ''
  };
}

function publicMileage(value) {
  const mileage = Math.round(Number(value) / 1000) * 1000;
  return Number.isFinite(mileage) && mileage > 0 ? mileage : null;
}

function buildPublicCaseView(item, options = {}) {
  if (!item) return null;
  const sections = publicSections(item, options);
  const full = !!options.fullContent;
  const templateVersion = Number(item.templateVersion) >= 2 ? 2 : 1;
  const storeOptions = isMvpPublished(item) && !isStoreCertified(item)
    ? { ...options, unverifiedStore: true }
    : options;
  if (templateVersion === 2) {
    // 新版案例公开：标题、车型/年款/里程、门店资料、图片、正文、FAQ。
    // 列表视图只带门店名称与城市；详情/门店页需要完整门店资料（地址、电话、营业时间），
    // 否则案例页无法回答「哪家店、怎么联系」，门店页也会因缺少服务能力字段而报错。
    const fullProfile = full || !!options.merchantPreview;
    return {
      id: item.id,
      title: textOrEmpty(item.title),
      templateVersion: 2,
      vehicle: textOrEmpty(item.vehicle),
      mileageKm: publicMileage(item.mileageKm),
      // 里程公开为区间，不给精确数字。
      mileageText: publicMileage(item.mileageKm)
        ? `约 ${Math.max(1, Math.round(publicMileage(item.mileageKm) / 10000))} 万公里`
        : '',
      sections,
      faq: publicFaq(item),
      caseFacts: publicCaseFacts(item.caseFacts),
      // 施工时间与耗时：门店覆盖值优先，否则用系统按工单时间戳算好的值。
      serviceMonth: textOrEmpty(item.serviceMonthOverride).slice(0, 40)
        || textOrEmpty(item.caseFacts && item.caseFacts.serviceMonth).slice(0, 40),
      durationText: textOrEmpty(item.durationOverride).slice(0, 40)
        || textOrEmpty(item.caseFacts && item.caseFacts.duration).slice(0, 40),
      publishedAt: publicDate(item.publishedAt),
      store: publicStore(item.store, fullProfile, storeOptions),
      images: publicImages(item, options),
      ...(fullProfile ? {
        contentVersion: options.merchantPreview ? currentVersion(item) : undefined,
        canonicalPath: `/cases/${encodeURIComponent(item.id)}`,
        updatedAt: publicDate(item.publishedAt),
        summary: textOrEmpty(item.summary),
        questionSlug: /^[a-z0-9-]{0,80}$/.test(textOrEmpty(item.questionSlug)) ? item.questionSlug : '',
        questionTitle: textOrEmpty(item.questionTitle).slice(0, 160),
        serviceName: textOrEmpty(item.serviceName).slice(0, 120),
        factBoundary: CASE_FACT_BOUNDARY,
        limitation: '本案例仅记录该车辆在特定检测与施工条件下的处理过程，不构成通用维修结论或统一报价；具体方案需以实车检查为准。'
      } : {})
    };
  }
  return {
    id: item.id,
    title: textOrEmpty(item.title),
    templateVersion: 1,
    vehicle: textOrEmpty(item.vehicle),
    symptom: textOrEmpty(item.symptom),
    solution: textOrEmpty(item.solution),
    priceNote: textOrEmpty(item.priceNote
      || (item.amountSummary && item.amountSummary.priceNote)),
    amountSummary: publicAmountSummary(item),
    sections,
    faq: publicFaq(item),
    ...publicWorkMeta(item),
    publishedAt: publicDate(item.publishedAt),
    store: publicStore(item.store, full, storeOptions),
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

// 检测清单与报价明细只公开名称、结果和金额，不公开内部备注之外的任何标识信息。
// 车主逐项确认的汇总：只公开项数，不公开车主身份、确认时间与逐项备注。
function publicQuoteConfirmation(value) {
  if (!value || typeof value !== 'object') return null;
  const count = (input) => Math.max(0, Math.floor(Number(input) || 0));
  const agreed = count(value.agreed);
  const deferred = count(value.deferred);
  const rejected = count(value.rejected);
  if (!agreed && !deferred && !rejected) return null;
  return { agreed, deferred, rejected, ownerLink: value.ownerLink === true };
}

function publicCaseFacts(value) {
  const facts = value && typeof value === 'object' ? value : {};
  const inspection = facts.inspection && typeof facts.inspection === 'object' ? facts.inspection : {};
  const quote = facts.quote && typeof facts.quote === 'object' ? facts.quote : {};
  const entries = (input) => (Array.isArray(input) ? input : []).map((entry) => ({
    id: textOrEmpty(entry && entry.id).slice(0, 191),
    name: textOrEmpty(entry && entry.name),
    result: textOrEmpty(entry && entry.result),
    note: textOrEmpty(entry && entry.note)
  })).filter((entry) => entry.name);
  return {
    inspection: {
      total: Number(inspection.total) || 0,
      abnormalCount: Number(inspection.abnormalCount) || 0,
      abnormal: entries(inspection.abnormal),
      all: entries(inspection.all)
    },
    quote: {
      totalCents: Number(quote.totalCents) || 0,
      discountCents: Number(quote.discountCents) || 0,
      dueCents: Number(quote.dueCents) || 0,
      paidCents: Number(quote.paidCents) || 0,
      confirmation: publicQuoteConfirmation(quote.confirmation),
      items: (Array.isArray(quote.items) ? quote.items : []).map((entry) => {
        const hasParts = entry && entry.supplyType === 'parts';
        return {
          name: textOrEmpty(entry && entry.name),
          amountCents: Number(entry && entry.amountCents) || 0,
          // 拆检费减免时在金额后面标「（减免）」。
          discounted: entry && entry.discounted === true,
          qty: Number(entry && entry.qty) || 0,
          unit: textOrEmpty(entry && entry.unit).slice(0, 20),
          priceCents: Number(entry && entry.priceCents) || 0,
          supplyType: hasParts ? 'parts' : 'service',
          partSource: hasParts && ['store', 'customer', 'other'].includes(entry && entry.partSource) ? entry.partSource : '',
          partBrand: hasParts ? textOrEmpty(entry && entry.partBrand).slice(0, 80) : '',
          partModel: hasParts ? textOrEmpty(entry && entry.partModel).slice(0, 120) : '',
          partTier: hasParts && partTierLabel(entry && entry.partTier) ? entry.partTier : '',
          partTierLabel: hasParts ? partTierLabel(entry && entry.partTier) : '',
          partBasis: hasParts && partBasisLabel(entry && entry.partBasis) ? entry.partBasis : '',
          partBasisLabel: hasParts ? partBasisLabel(entry && entry.partBasis) : '',
          warranty: hasParts ? textOrEmpty(entry && entry.warranty).slice(0, 120) : '',
          feeSplit: entry && entry.feeSplit && typeof entry.feeSplit === 'object'
            ? {
                partsFeeCents: publicAmount(entry.feeSplit.partsFeeCents),
                laborFeeCents: publicAmount(entry.feeSplit.laborFeeCents),
                otherFeeCents: publicAmount(entry.feeSplit.otherFeeCents)
              }
            : null
        };
      }).filter((entry) => entry.name)
    },
    // 施工项：公开页按项排列，图片按 work id 挂到对应项下。
    works: (Array.isArray(facts.works) ? facts.works : []).map((work) => ({
      id: textOrEmpty(work && work.id).slice(0, 191),
      name: textOrEmpty(work && work.name),
      note: textOrEmpty(work && work.note)
    })).filter((work) => work.name),
    decisionChain: publicDecisionChain(facts.decisionChain)
  };
}

// 诊断与处理依据只透出工单已有事实的摘录，避免旧案例或脏数据带入多余字段。
function publicDecisionChain(value) {
  const chain = value && typeof value === 'object' ? value : {};
  const verification = chain.verification && typeof chain.verification === 'object' ? chain.verification : {};
  return {
    findings: (Array.isArray(chain.findings) ? chain.findings : []).map((entry) => ({
      name: textOrEmpty(entry && entry.name),
      note: textOrEmpty(entry && entry.note)
    })).filter((entry) => entry.name),
    checkedNormal: (Array.isArray(chain.checkedNormal) ? chain.checkedNormal : [])
      .map((name) => textOrEmpty(name)).filter(Boolean),
    repairs: (Array.isArray(chain.repairs) ? chain.repairs : []).map((name) => textOrEmpty(name)).filter(Boolean),
    partChoices: (Array.isArray(chain.partChoices) ? chain.partChoices : []).map((entry) => ({
      itemName: textOrEmpty(entry && entry.itemName),
      partBrand: textOrEmpty(entry && entry.partBrand).slice(0, 80),
      partModel: textOrEmpty(entry && entry.partModel).slice(0, 120),
      partTierLabel: textOrEmpty(entry && entry.partTierLabel),
      partBasisLabel: textOrEmpty(entry && entry.partBasisLabel),
      warranty: textOrEmpty(entry && entry.warranty).slice(0, 120)
    })).filter((entry) => entry.itemName),
    verification: {
      qualityPassed: verification.qualityPassed === true,
      qualityNote: textOrEmpty(verification.qualityNote),
      roadTest: textOrEmpty(verification.roadTest),
      warrantyNote: textOrEmpty(verification.warrantyNote)
    },
    unprocessed: textOrEmpty(chain.unprocessed)
  };
}

function caseFactsFields(facts) {
  if (!facts) return [];
  const fields = [];
  (Array.isArray(facts.inspection && facts.inspection.all) ? facts.inspection.all : []).forEach((entry) => {
    fields.push({ field: '检测项目', body: `${textOrEmpty(entry.name)} ${textOrEmpty(entry.note)}` });
  });
  (Array.isArray(facts.inspection && facts.inspection.abnormal) ? facts.inspection.abnormal : []).forEach((entry) => {
    fields.push({ field: '异常项', body: `${textOrEmpty(entry.name)} ${textOrEmpty(entry.note)}` });
  });
  (Array.isArray(facts.quote && facts.quote.items) ? facts.quote.items : []).forEach((entry) => {
    fields.push({ field: '报价项目', body: textOrEmpty(entry.name) });
  });
  (Array.isArray(facts.works) ? facts.works : []).forEach((work) => {
    fields.push({ field: '施工项目', body: `${textOrEmpty(work.name)} ${textOrEmpty(work.note)}` });
  });
  return fields;
}

// 字段白名单不能洗白历史稿件中已写入正文的车牌、电话、VIN 或完整日期。
// 这里只复用本地规则的布尔结论，不向匿名响应返回检测项、原因或批次信息。
function hasPublicPrivacyRisk(view) {
  if (!view) return true;
  // 门店名称是主动公开的经营信息；系统摘要把门店名写进摘要时不能因店名里的数字被误判为日期/证件。
  const storeName = textOrEmpty(view.store && view.store.name);
  const stripStoreName = (value) => {
    const text = textOrEmpty(value);
    return storeName ? text.split(storeName).join('') : text;
  };
  const sections = (Array.isArray(view.sections) ? view.sections : []).map((section) => ({
    ...section,
    title: stripStoreName(section && section.title),
    body: stripStoreName(section && section.body)
  }));
  const review = analyzeLocalText({
    title: stripStoreName(view.title),
    vehicle: view.vehicle,
    symptom: stripStoreName(view.symptom),
    solution: stripStoreName(view.solution),
    priceNote: stripStoreName(view.priceNote),
    summary: stripStoreName(view.summary),
    questionTitle: stripStoreName(view.questionTitle),
    serviceName: stripStoreName(view.serviceName),
    // 门店名称、地址、电话是主动公开的经营信息，不按车主个人信息扫描；
    // 所有案例正文和栏目标题仍需扫描；固定栏目名由姓名规则的泛称白名单处理。
    sections,
    fields: ((view.amountSummary && view.amountSummary.projects) || []).map((project) => ({
      fieldKey: 'projectName',
      body: stripStoreName(project.name)
    })).concat((view.images || []).map((image, index) => ({
      fieldKey: `imageCaption_${index}`,
      body: stripStoreName(image.caption)
    }))).concat((view.faq || []).map((entry, index) => ({
      fieldKey: `faq_${index}`,
      field: '常见问题',
      body: `${stripStoreName(entry.question)} ${stripStoreName(entry.answer)}`
    }))).concat(caseFactsFields(view.caseFacts).map((entry, index) => ({
      fieldKey: `caseFacts_${index}`,
      field: entry.field,
      body: stripStoreName(entry.body)
    })))
  });
  return (review.riskCodes || []).some((code) => PUBLIC_PRIVACY_RISK_CODES.has(code));
}

function summarizePartUsage(cases) {
  const counts = new Map(PART_TIER_OPTIONS.map((option) => [option.value, 0]));
  const examples = [];
  let caseCount = 0;
  for (const item of cases || []) {
    const items = (((item && item.caseFacts && item.caseFacts.quote && item.caseFacts.quote.items) || []) || [])
      .filter((entry) => entry && entry.supplyType === 'parts' && counts.has(entry.partTier));
    if (!items.length) continue;
    caseCount += 1;
    items.forEach((entry) => counts.set(entry.partTier, counts.get(entry.partTier) + 1));
    if (examples.length < 3) {
      examples.push({
        caseId: item.id,
        title: item.title,
        items: items.slice(0, 3).map((entry) => ({
          name: entry.name,
          tier: entry.partTier,
          tierLabel: entry.partTierLabel || partTierLabel(entry.partTier),
          brand: entry.partBrand || '',
          model: entry.partModel || ''
        }))
      });
    }
  }
  if (!caseCount) return null;
  return {
    caseCount,
    unit: '项',
    basis: '仅统计明确记录配件类型的公开案例',
    counts: PART_TIER_OPTIONS.map((option) => ({
      key: option.value,
      label: option.label,
      count: counts.get(option.value) || 0
    })).filter((entry) => entry.count > 0),
    examples
  };
}

function summarizeStoreCases(cases) {
  const list = (Array.isArray(cases) ? cases : []).filter(Boolean);
  const topValues = (pick, limit = 6) => {
    const counts = new Map();
    for (const item of list) {
      const value = textOrEmpty(pick(item)).trim();
      if (!value) continue;
      counts.set(value, (counts.get(value) || 0) + 1);
    }
    return {
      count: counts.size,
      top: [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([name, caseCount]) => ({ name, caseCount }))
    };
  };
  let warrantyCaseCount = 0;
  let qualityCaseCount = 0;
  let imageCaseCount = 0;
  let confirmationCaseCount = 0;
  for (const item of list) {
    const facts = item.caseFacts && typeof item.caseFacts === 'object' ? item.caseFacts : {};
    const quote = facts.quote && typeof facts.quote === 'object' ? facts.quote : {};
    const items = Array.isArray(quote.items) ? quote.items : [];
    const verification = facts.decisionChain && facts.decisionChain.verification && typeof facts.decisionChain.verification === 'object'
      ? facts.decisionChain.verification : {};
    if (items.some((entry) => entry && textOrEmpty(entry.warranty).trim()) || textOrEmpty(verification.warrantyNote).trim()) {
      warrantyCaseCount += 1;
    }
    if (verification.qualityPassed === true || textOrEmpty(verification.qualityNote).trim() || textOrEmpty(verification.roadTest).trim()) {
      qualityCaseCount += 1;
    }
    if (Array.isArray(item.images) && item.images.length > 0) imageCaseCount += 1;
    const confirmation = quote.confirmation && typeof quote.confirmation === 'object' ? quote.confirmation : {};
    if (Number(confirmation.agreed) > 0) confirmationCaseCount += 1;
  }
  const parts = summarizePartUsage(list);
  return {
    caseCount: list.length,
    vehicles: topValues((item) => item.vehicle),
    services: topValues((item) => item.serviceName),
    questions: topValues((item) => item.questionTitle),
    ...(parts ? { parts: { caseCount: parts.caseCount, unit: parts.unit, counts: parts.counts } } : {}),
    warrantyCaseCount,
    qualityCaseCount,
    imageCaseCount,
    confirmationCaseCount,
    note: '仅统计该门店已公开维修案例'
  };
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
      profilePhotos: true,
      businessHours: true,
      equipmentTags: true,
      technicians: true,
      qualification: true,
      latitude: true,
      longitude: true,
      showLicense: true,
      showQualification: true,
      publicProfile: true,
      status: true,
      partsPolicy: true,
      officialLinks: true,
      certification: { select: { status: true, licenseName: true, creditCode: true } }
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
    // 案例页的门店证据块需要「已公开案例数」与门店级案例汇总；从同店可见案例统计，失败时不展示，避免影响正文。
    if (view.store && item.storeId) {
      try {
        const siblings = await findVisiblePublicCases({ storeId: item.storeId });
        const siblingViews = siblings
          .map((row) => (row.id === item.id
            ? view
            : buildSafePublicCaseView(row, { ...options, ...projectionOptions, fullContent: true })))
          .filter(Boolean);
        view.store = {
          ...view.store,
          caseCount: siblingViews.length,
          caseSummary: summarizeStoreCases(siblingViews)
        };
      } catch (error) {
        view.store = { ...view.store };
      }
    }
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
    const partUsage = summarizePartUsage(cases);
    const caseSummary = summarizeStoreCases(cases);
    return {
      ...store,
      caseCount: cases.length,
      caseSummary,
      ...(partUsage ? { partUsage } : {}),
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

  async function getPublicStoreImage(imageId, storeId) {
    const id = validCaseId(imageId);
    const ownerStoreId = storeFilter(storeId);
    if (!id || !ownerStoreId) throw publicNotFound();
    const visibleCases = await findVisiblePublicCases({ storeId: ownerStoreId });
    const hasSafePublicCase = visibleCases.some((item) => buildSafePublicCaseView(item, { ...options, fullContent: true }));
    if (!hasSafePublicCase || !db.store || typeof db.store.findUnique !== 'function') throw publicNotFound();
    const store = await db.store.findUnique({
      where: { id: ownerStoreId },
      select: {
        id: true,
        status: true,
        publicProfile: true,
        profilePhotos: true,
        technicians: true,
        qualification: true,
        showQualification: true
      }
    });
    if (!store || store.status !== 'active' || store.publicProfile === false) throw publicNotFound();
    const key = findPublicImage(store, id);
    if (!key) throw publicNotFound();
    try {
      storage.signDownloadUrl(storage.keyFromUrl(key), ownerStoreId);
    } catch (error) {
      throw publicNotFound();
    }
    const reader = options.storeImageReader || storage.readImageBuffer;
    return reader(key, {
      storeId: ownerStoreId,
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
            faq: true,
            templateVersion: true,
            status: true,
            reviewStatus: true,
            contentVersion: true,
            publishedContentVersion: true,
            sections: { select: { sectionKey: true, title: true, body: true, sortOrder: true } },
            store: {
              select: {
                name: true,
                address: true,
                status: true,
                publicProfile: true,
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

  // 公开案例详情页每打开一次记录一次浏览；失败不影响页面渲染。
  async function recordCaseView(id) {
    const caseId = validCaseId(id);
    if (!caseId || !db.publicCase || typeof db.publicCase.updateMany !== 'function') return false;
    try {
      const result = await db.publicCase.updateMany({
        where: { id: caseId, status: 'published' },
        data: { viewCount: { increment: 1 } }
      });
      return !!(result && result.count);
    } catch (error) {
      return false;
    }
  }

  return {
    findVisiblePublicCases,
    findVisiblePublicCase,
    recordCaseView,
    listCases,
    getCase,
    getMerchantPreview,
    getMerchantPreviewImage,
    getShelf,
    getStoreProfile,
    getPublicStoreImage,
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
  summarizePartUsage,
  summarizeStoreCases,
  visibilityWhere,
  normalizePublicImageKey,
  publicDate,
  publicCity,
  publicCaseInclude,
  merchantPreviewImageUrl,
  PUBLIC_IMAGE_PREFIX
};
