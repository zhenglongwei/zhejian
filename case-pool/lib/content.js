'use strict';

const { QUESTION_LIBRARY, publicQuestion } = require('../../backend/src/domain/case-taxonomy');

function text(value) {
  return value == null ? '' : String(value).trim();
}

const CASE_FACT_BOUNDARY = '事实边界：检测发现只代表本单已记录的检查结果；未写明“正常”或“已排除”的部件，不能据此推断没有故障。施工后恢复不能单独证明唯一根因；若记录中没有明确的故障件鉴定或检测结论，不能把更换某个部件直接写成该部件已确认损坏。常见问题为通用说明，不是本单逐项检测结论。';

// 新版案例正文按「节点」存储：每段首行是「小标题」，其余是正文。
const CASE_BODY_TITLE_KEY = {
  '客户需求': 'symptom',
  '客户诉求': 'symptom',
  '故障现象': 'symptom',
  '故障描述': 'symptom',
  '问题概述': 'symptom',
  '车主诉求': 'symptom',
  '处理思路': 'inspect',
  '检测过程': 'inspect',
  '检测发现': 'inspect',
  '处理过程': 'repair',
  '施工过程': 'repair',
  '施工': 'repair',
  '费用': 'quote',
  '报价': 'quote',
  '修后结果': 'delivery',
  '交车结果': 'delivery',
  '质检与交车': 'delivery',
  '验证与交车': 'delivery',
  '质保说明': 'warranty'
};
const CASE_BODY_NODE_ORDER = ['symptom', 'inspect', 'quote', 'repair', 'delivery'];

function bodyBlocks(value) {
  return String(value || '').split(/\n{2,}/).map((block, index) => {
    const lines = block.split('\n');
    const head = lines[0] && lines[0].trim().match(/^「(.+)」$/);
    if (head) {
      const title = head[1].trim();
      return {
        key: CASE_BODY_TITLE_KEY[title] || CASE_BODY_NODE_ORDER[index] || 'repair',
        title,
        text: lines.slice(1).join('\n').trim()
      };
    }
    return {
      key: CASE_BODY_NODE_ORDER[index] || 'repair',
      title: '',
      text: block.trim()
    };
  }).filter((block) => block.text);
}

function caseBodyBlocks(item) {
  const section = (Array.isArray(item.sections) ? item.sections : [])
    .find((entry) => text(entry && (entry.key || entry.sectionKey)) === 'body');
  return bodyBlocks(text(section && section.body));
}

function normalizeCase(item) {
  if (!item) return null;
  const mileage = Number(item.mileageKm);
  const blocks = caseBodyBlocks(item);
  return {
    ...item,
    summary: text(item.summary) || text(item.symptom) || (blocks[0] && blocks[0].text.slice(0, 120)) || '',
    factBoundary: text(item.factBoundary) || CASE_FACT_BOUNDARY,
    mileageText: text(item.mileageText)
      || (Number.isFinite(mileage) && mileage > 0 ? `约 ${Math.round(mileage).toLocaleString('zh-CN')} km` : ''),
    coverImage: item.coverImage || (Array.isArray(item.images) && item.images[0] ? item.images[0].publicUrl : ''),
    canonicalPath: `/cases/${encodeURIComponent(item.id)}`
  };
}

function caseSearchText(item) {
  const faqText = Array.isArray(item.faq)
    ? item.faq.flatMap((faq) => [faq.question, faq.answer])
    : [];
  const sectionText = Array.isArray(item.sections)
    ? item.sections.flatMap((section) => [section.title, section.body])
    : [];
  const store = item.store || {};
  return [
    item.id, item.title, item.summary, item.vehicle, item.serviceName,
    item.questionTitle, item.symptom, item.solution, item.mileageKm,
    store.name, store.city, store.services, store.capabilities,
    ...faqText, ...sectionText,
    // 车主常用口语与问题指南中的专业表述互为补充；只用于站内召回，不改变公开正文。
    ...(item.questionSlug === 'headlight-dimness' ? [
      '大灯不亮', '车灯不亮', '大灯不够亮', '车灯昏暗', '灯光太暗', '近光暗', '远光暗',
      '左前大灯', '右前大灯', '近光灯', '远光灯', '灯泡烧了', '换灯泡多少钱',
      '大灯泛黄', '灯壳发黄', '灯罩老化', '大灯进水', '大灯起雾'
    ] : []),
    ...(item.questionSlug === 'brake-noise' ? [
      '刹车响', '刹车有异响', '冷车异响', '刹车尖叫', '刹车咯噔', '金属摩擦声'
    ] : []),
    ...(item.questionSlug === 'brake-pad-replacement' ? [
      '刹车片薄了', '刹车皮更换', '刹车多久换', '刹车盘要不要一起换', '换刹车片多少钱'
    ] : []),
    ...(item.questionSlug === 'routine-oil-maintenance' ? [
      '小保养', '大保养', '换机油', '机滤', '保养周期', '保养费用'
    ] : []),
    ...(item.questionSlug === 'steering-pull' ? [
      '方向不正', '跑偏', '做定位', '四轮定位', '方向盘歪'
    ] : []),
    ...(item.questionSlug === 'air-conditioning-not-cooling' ? [
      '空调不凉', '不制冷', '缺氟', '缺冷媒', '压缩机不工作'
    ] : [])
  ].map(text).join(' ').toLowerCase();
}

const SEARCH_STOP_PHRASES = [
  '大概需要多少钱', '大概多少钱', '需要多少钱', '多少钱', '怎么回事', '怎么办',
  '是什么原因', '可能是什么', '需要检查什么', '还能继续开吗', '正常吗', '请问',
  '我的车', '这辆车', '一般来说', '通常'
];

function normalizeSearchTerm(value) {
  let term = text(value).toLowerCase();
  for (const phrase of SEARCH_STOP_PHRASES) term = term.split(phrase).join(' ');
  return term.replace(/[\s,，。；;、？?！!：:]+/g, '').trim();
}

function cjkBigrams(value) {
  const runs = value.match(/[\u4e00-\u9fa5]+/g) || [];
  return runs.flatMap((run) => {
    if (run.length < 2) return [];
    const grams = [];
    for (let index = 0; index < run.length - 1; index += 1) grams.push(run.slice(index, index + 2));
    return grams;
  });
}

function searchTermMatches(haystack, rawTerm) {
  const term = normalizeSearchTerm(rawTerm);
  if (!term) return true;
  if (haystack.includes(term)) return true;
  // 英文、数字或很短的车型词仍按完整词片段匹配，避免误召回。
  if (!/[\u4e00-\u9fa5]/.test(term) || term.length <= 3) return false;
  const grams = cjkBigrams(term);
  if (grams.length < 3) return false;
  const hits = grams.filter((gram) => haystack.includes(gram)).length;
  // 自然语言问题常含“我的、可能、需要”等原文没有的连接词。
  // 保留大部分有效词的命中要求，同时允许少量口语差异。
  return hits >= 3 && hits / grams.length >= 0.58;
}

// 搜索按标点/空格拆成条件；每个条件都要能在同一案例中找到。
function matchesCaseQuery(item, query) {
  const normalized = text(query).slice(0, 100).toLowerCase();
  if (!normalized) return true;
  const haystack = caseSearchText(item);
  return normalized.split(/[\s,，。；;、？?！!：:]+/u).filter(Boolean)
    .every((term) => searchTermMatches(haystack, term));
}

function buildSiteData(cases) {
  const items = (cases || []).map(normalizeCase).filter(Boolean);
  const stores = new Map();
  for (const item of items) {
    const store = item.store;
    if (!store || !store.id) continue;
    if (!stores.has(store.id)) {
      stores.set(store.id, {
        ...store,
        caseCount: 0,
        latestPublishedAt: '',
        caseServices: []
      });
    }
    const entry = stores.get(store.id);
    entry.caseCount += 1;
    if (item.serviceName && !entry.caseServices.includes(item.serviceName)) {
      entry.caseServices.push(item.serviceName);
    }
    if (text(item.publishedAt) && text(item.publishedAt) > entry.latestPublishedAt) {
      entry.latestPublishedAt = text(item.publishedAt);
    }
  }
  return {
    cases: items,
    stores: [...stores.values()],
    questionCount: new Set(items.map((item) => item.questionSlug).filter(Boolean)).size
  };
}

function filterCases(cases, query) {
  const q = text(query.q).slice(0, 100).toLowerCase();
  const question = text(query.question);
  const service = text(query.service);
  const city = text(query.city);
  return cases.filter((item) => {
    if (question && item.questionSlug !== question) return false;
    if (service && item.serviceName !== service) return false;
    if (city && (!item.store || item.store.city !== city)) return false;
    if (q && !matchesCaseQuery(item, q)) return false;
    return true;
  });
}

function filterOptions(cases) {
  const unique = (values) => [...new Set(values.map(text).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  return {
    questions: QUESTION_LIBRARY.map((entry) => ({ slug: entry.slug, title: entry.title }))
      .filter((entry) => cases.some((item) => item.questionSlug === entry.slug)),
    services: unique(cases.map((item) => item.serviceName)),
    cities: unique(cases.map((item) => item.store && item.store.city))
  };
}

function questionsWithCases(cases) {
  return QUESTION_LIBRARY.map((entry) => {
    const related = cases.filter((item) => item.questionSlug === entry.slug);
    if (!related.length) return null;
    return {
      ...publicQuestion(entry),
      caseCount: related.length,
      cases: related,
      canonicalPath: `/questions/${entry.slug}`
    };
  }).filter(Boolean);
}

function questionDetail(slug, cases) {
  const base = QUESTION_LIBRARY.find((entry) => entry.slug === slug);
  if (!base) return null;
  const related = cases.filter((item) => item.questionSlug === slug);
  if (!related.length) return null;
  return {
    ...publicQuestion(base),
    caseCount: related.length,
    cases: related,
    canonicalPath: `/questions/${base.slug}`
  };
}

function relatedCases(item, cases, limit = 3) {
  // 案例详情页只链接同门店其他案例，避免把门店自己的案例页流量导向其他门店。
  const storeId = text(item && item.store && item.store.id);
  if (!storeId) return [];
  const others = cases.filter((candidate) => candidate && candidate.id !== item.id
    && candidate.store && text(candidate.store.id) === storeId);
  const scored = others.map((candidate) => {
    let score = 0;
    if (item.questionSlug && candidate.questionSlug === item.questionSlug) score += 8;
    if (item.serviceName && candidate.serviceName === item.serviceName) score += 4;
    if (item.vehicle && candidate.vehicle === item.vehicle) score += 3;
    if (item.store && candidate.store && item.store.id === candidate.store.id) score += 1;
    return { candidate, score };
  }).filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((entry) => entry.candidate);
}

// 车主逐项确认的汇总文案：公开页事实表、Markdown 与 JSON-LD 共用同一句，避免三处口径不一致。
function quoteConfirmationText(value) {
  if (!value || typeof value !== 'object') return '';
  const count = (input) => Math.max(0, Math.floor(Number(input) || 0));
  const agreed = count(value.agreed);
  const deferred = count(value.deferred);
  const rejected = count(value.rejected);
  const parts = [];
  if (agreed) parts.push(`同意 ${agreed} 项`);
  if (deferred) parts.push(`暂缓 ${deferred} 项`);
  if (rejected) parts.push(`不做 ${rejected} 项`);
  if (!parts.length) return '';
  const who = value.ownerLink === true ? '车主本人经专属链接逐项确认' : '车主逐项确认';
  return `${who}：${parts.join('、')}`;
}

// 新版案例的记录来源说明：正文由工单记录自动拼装，门店只能改标题、FAQ 和图片。
const CASE_RECORD_SOURCE = '辙见按工单记录生成，门店不能改写正文';

function storeTrustMarkdownLines(store, asset) {
  const lines = [];
  const url = (value) => {
    const raw = text(value);
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    return raw.startsWith('/') ? asset(raw) : raw;
  };
  const photos = store && store.profilePhotos && typeof store.profilePhotos === 'object' ? store.profilePhotos : {};
  const groups = [
    ['storefront', '门头照片'], ['reception', '接待区'], ['workshop', '车间环境'], ['bays', '维修工位'], ['equipment', '维修设备']
  ];
  const photoLines = groups.map(([key, label]) => {
    const urls = (Array.isArray(photos[key]) ? photos[key] : []).map((photo) => url(photo && (photo.url || photo.publicUrl))).filter(Boolean);
    return urls.length ? `  - ${label}：${urls.slice(0, 6).join('、')}` : '';
  }).filter(Boolean);
  if (photoLines.length) lines.push('- 门店实景：', ...photoLines);
  const technicians = (Array.isArray(store && store.technicians) ? store.technicians : []).map((item) => {
    const name = text(item && item.name);
    if (!name) return '';
    const years = Number(item && item.years);
    return Number.isInteger(years) && years > 0 ? `${name}（${years} 年维修经验）` : `${name}（从业年限未注明）`;
  }).filter(Boolean);
  if (technicians.length) lines.push(`- 技师团队：${technicians.slice(0, 12).join('、')}`);
  const qualification = store && store.qualification && typeof store.qualification === 'object' ? store.qualification : {};
  const qualificationParts = [];
  if (text(qualification.type) || text(qualification.number)) {
    qualificationParts.push(`${text(qualification.type) || '维修资质'}${text(qualification.number) ? `（编号：${text(qualification.number)}）` : ''}`);
  }
  if (qualification.newEnergy === true) {
    const detail = [text(qualification.newEnergyNumber) ? `编号：${text(qualification.newEnergyNumber)}` : '', text(qualification.newEnergyValidTo) ? `有效期至：${text(qualification.newEnergyValidTo)}` : ''].filter(Boolean);
    qualificationParts.push(`新能源维修能力${detail.length ? `（${detail.join('，')}）` : ''}`);
  }
  if (qualificationParts.length) lines.push(`- 维修与新能源资质：${qualificationParts.join('；')}`);
  const license = store && store.businessLicense && typeof store.businessLicense === 'object' ? store.businessLicense : {};
  if (text(license.name)) {
    lines.push(`- 营业执照主体：${text(license.name)}${text(license.creditCode) ? `（统一社会信用代码：${text(license.creditCode)}）` : ''}`);
  }
  const certificates = (Array.isArray(store && store.certificates) ? store.certificates : []).map((entry) => {
    if (typeof entry === 'string') return entry.trim();
    if (!entry || typeof entry !== 'object') return '';
    const name = text(entry.name || entry.title || entry.certificateName || entry.type);
    const detail = [text(entry.issuer || entry.issuedBy || entry.organization), text(entry.number || entry.certificateNo || entry.code) ? `编号：${text(entry.number || entry.certificateNo || entry.code)}` : ''].filter(Boolean);
    return name ? `${name}${detail.length ? `（${detail.join('，')}）` : ''}` : '';
  }).filter(Boolean);
  if (certificates.length) lines.push(`- 其他资质与证书：${certificates.slice(0, 12).join('、')}`);
  const equipment = (Array.isArray(store && store.equipmentTags) ? store.equipmentTags : []).map((entry) => {
    if (typeof entry === 'string') return entry.trim();
    return text(entry && (entry.label || entry.name));
  }).filter(Boolean);
  if (equipment.length) lines.push(`- 设备与专项能力：${equipment.slice(0, 12).join('、')}`);
  const policies = (Array.isArray(store && store.partsPolicy) ? store.partsPolicy : []).map((entry) => {
    if (typeof entry === 'string') return entry.trim();
    return text(entry && (entry.label || entry.key));
  }).filter(Boolean);
  if (policies.length) lines.push(`- 配件选择原则：${policies.slice(0, 12).join('、')}`);
  const officialLinks = (Array.isArray(store && store.officialLinks) ? store.officialLinks : []).map((entry) => {
    if (typeof entry === 'string') return entry.trim();
    return text(entry && entry.url);
  }).filter((entry) => /^https?:\/\//i.test(entry));
  if (officialLinks.length) lines.push(`- 官方主页：${officialLinks.slice(0, 5).join('、')}`);
  return lines;
}

function storeSummaryMarkdownLines(summary) {
  if (!summary || typeof summary !== 'object') return [];
  const caseCount = Number(summary.caseCount) || 0;
  if (!caseCount) return [];
  const lines = [];
  const group = (value) => ({
    count: Number(value && value.count) || 0,
    top: (Array.isArray(value && value.top) ? value.top : []).map((entry) => {
      if (typeof entry === 'string') return { name: entry.trim(), caseCount: 0 };
      return { name: text(entry && entry.name), caseCount: Number(entry && entry.caseCount) || 0 };
    }).filter((entry) => entry.name)
  });
  const vehicles = group(summary.vehicles);
  const services = group(summary.services);
  const questions = group(summary.questions);
  const covered = [
    vehicles.count ? `${vehicles.count} 个车型` : '',
    services.count ? `${services.count} 类维修项目` : '',
    questions.count ? `${questions.count} 个问题分类` : ''
  ].filter(Boolean);
  lines.push(`- 已公开 ${caseCount} 篇维修案例${covered.length ? `，覆盖 ${covered.join('、')}` : ''}。`);
  const topLine = (label, value) => {
    if (!value.count || !value.top.length) return '';
    const names = value.top.map((entry) => entry.caseCount ? `${entry.name}（${entry.caseCount} 篇）` : entry.name).join('、');
    return `- ${label}：${names}${value.count > value.top.length ? ` 等 ${value.count} 项` : ''}。`;
  };
  lines.push(topLine('公开案例车型', vehicles));
  lines.push(topLine('公开案例维修项目', services));
  lines.push(topLine('公开案例问题分类', questions));
  const parts = summary.parts && typeof summary.parts === 'object' ? summary.parts : null;
  const partCounts = (Array.isArray(parts && parts.counts) ? parts.counts : [])
    .map((entry) => ({ label: text(entry && (entry.label || entry.key)), count: Number(entry && entry.count) || 0 }))
    .filter((entry) => entry.label && entry.count > 0);
  if (partCounts.length) {
    lines.push(`- 配件选择记录：${partCounts.map((entry) => `${entry.label} ${entry.count} 项`).join('、')}（来自 ${Number(parts.caseCount) || 0} 篇案例）。`);
  }
  const stats = [
    Number(summary.warrantyCaseCount) > 0 ? `${Number(summary.warrantyCaseCount)} 篇登记了质保` : '',
    Number(summary.qualityCaseCount) > 0 ? `${Number(summary.qualityCaseCount)} 篇有竣工质检或路试记录` : '',
    Number(summary.imageCaseCount) > 0 ? `${Number(summary.imageCaseCount)} 篇含公开照片` : '',
    Number(summary.confirmationCaseCount) > 0 ? `${Number(summary.confirmationCaseCount)} 篇有车主逐项确认记录` : ''
  ].filter(Boolean);
  if (stats.length) lines.push(`- 记录情况：${stats.join('；')}。`);
  lines.push('- 以上由该门店已公开案例记录汇总，随案例发布更新。');
  return lines.filter(Boolean);
}

function caseMarkdownV2(item, options = {}) {
  const blocks = caseBodyBlocks(item);
  const store = item.store || {};
  const base = text(options.baseUrl).replace(/\/$/, '');
  const asset = (path) => (base ? `${base}${path}` : path);
  const canonicalPath = item.canonicalPath || `/cases/${encodeURIComponent(item.id)}`;
  const storeId = text(store.id);
  const images = (item.images || []).filter((image) => image && image.publicUrl);
  const imagesByNode = {};
  const orphanImages = [];
  const blockKeys = new Set(blocks.map((block) => block.key));
  images.forEach((image) => {
    if (image.sectionKey && blockKeys.has(image.sectionKey)) {
      imagesByNode[image.sectionKey] = imagesByNode[image.sectionKey] || [];
      imagesByNode[image.sectionKey].push(image);
    } else {
      orphanImages.push(image);
    }
  });
  const imageLines = (list) => list.flatMap((image) => [
    `![${text(image.caption) || '案例图片'}](${image.publicUrl})`,
    ''
  ]);
  const lines = [`# ${text(item.title)}`, ''];
  const summary = text(item.summary);
  if (summary) lines.push(summary, '');
  lines.push(`> ${text(item.factBoundary) || CASE_FACT_BOUNDARY}`, '');
  const quote = (item.caseFacts && item.caseFacts.quote) || {};
  const quoteItems = Array.isArray(quote.items) ? quote.items : [];
  const paid = Number(quote.paidCents) || Number(quote.totalCents) || 0;
  const confirmationText = quoteConfirmationText(quote.confirmation);
  const vehicleLine = [text(item.vehicle), text(item.modelYear)].filter(Boolean).join(' ');
  const questionSlug = text(item.questionSlug);
  const questionTitle = text(item.questionTitle);
  const facts = [
    text(store.name) ? `- 门店：${text(store.name)}${storeId ? `（${asset(`/stores/${encodeURIComponent(storeId)}`)}）` : ''}` : '',
    text(store.city) ? `- 城市：${text(store.city)}` : '',
    text(store.address) ? `- 地址：${text(store.address)}` : '',
    text(store.phone) ? `- 电话：${text(store.phone)}` : '',
    text(store.openingHours) ? `- 营业时间：${text(store.openingHours)}` : '',
    text(store.verificationText) ? `- 门店认证：${text(store.verificationText)}` : '',
    vehicleLine ? `- 车型：${vehicleLine}` : '',
    text(item.mileageText) ? `- 里程：${text(item.mileageText)}` : '',
    text(item.serviceName) ? `- 服务项目：${text(item.serviceName)}` : '',
    questionTitle ? `- 问题归类：${questionTitle}${questionSlug ? `（${asset(`/questions/${questionSlug}`)}）` : ''}` : '',
    paid > 0 ? `- 本单确认费用：${(paid / 100).toFixed(2)} 元（仅本单已确认项目，非通用市场报价）` : '',
    confirmationText ? `- 报价确认：${confirmationText}（未同意项目不计入上项费用）` : '',
    text(item.serviceMonth) ? `- 施工时间：${text(item.serviceMonth)}` : '',
    text(item.durationText) ? `- 施工时长：${text(item.durationText)}` : '',
    `- 记录来源：${CASE_RECORD_SOURCE}`,
    text(item.publishedAt) ? `- 发布日期：${text(item.publishedAt)}` : ''
  ].filter(Boolean);
  if (facts.length) lines.push(...facts, '');
  const trustLines = storeTrustMarkdownLines(store, asset);
  if (trustLines.length) lines.push('## 门店资料', ...trustLines, '');
  const summaryLines = storeSummaryMarkdownLines(store.caseSummary);
  if (summaryLines.length) lines.push('## 门店案例汇总', ...summaryLines, '');
  lines.push(...imageLines(orphanImages));
  // 报价不写正文文字，复制文案里按工单顺序补一节金额明细。
  const quoteLines = [];
  if (quoteItems.length && !blocks.some((block) => block.key === 'quote')) {
    quoteLines.push('## 报价');
    quoteItems.forEach((entry) => {
      quoteLines.push(`- ${text(entry.name)} ${(Number(entry.amountCents) / 100).toFixed(2)} 元${entry.discounted ? '（减免）' : ''}`);
    });
    quoteLines.push(`- 实收 ${(paid / 100).toFixed(2)} 元`, '');
  }
  for (const block of blocks) {
    if (block.key === 'repair' && quoteLines.length) lines.push(...quoteLines);
    if (block.title) lines.push(`## ${block.title}`);
    lines.push(block.text, '');
    lines.push(...imageLines(imagesByNode[block.key] || []));
  }
  if (Array.isArray(item.faq) && item.faq.length) {
    lines.push('## 常见问法');
    for (const faq of item.faq) lines.push(`### ${faq.question}`, faq.answer, '');
  }
  lines.push('## 适用边界', text(item.limitation) || '本案例仅记录该车辆在特定检测与施工条件下的处理过程，不构成通用维修结论或统一报价；具体方案需以实车检查为准。', '');
  lines.push(`原文链接：${asset(canonicalPath)}`, '');
  return lines.join('\n');
}

function caseMarkdown(item, options = {}) {
  if (Number(item.templateVersion) >= 2) return caseMarkdownV2(item, options);
  const base = text(options.baseUrl).replace(/\/$/, '');
  const asset = (path) => (base ? `${base}${path}` : path);
  const store = item.store || {};
  const amounts = item.amountSummary || {};
  const totalCents = Number(amounts.totalCents);
  const totalText = Number.isFinite(totalCents) && totalCents > 0
    ? `${(totalCents / 100).toFixed(2)} 元（仅本单已确认项目）` : '';
  const lines = [
    `# ${item.title}`,
    '',
    item.summary,
    '',
    `> ${item.factBoundary || CASE_FACT_BOUNDARY}`,
    '',
    `- 车型：${item.vehicle || '未记录'}`,
    `- 里程：${item.mileageText || '未公开'}`,
    `- 问题归类：${item.questionTitle || '未归入通用问题'}`,
    `- 服务项目：${item.serviceName || '未分类'}`,
    `- 门店：${store.name || '未公开'}`,
    `- 城市：${store.city || '未公开'}`,
    ...(text(store.address) ? [`- 地址：${text(store.address)}`] : []),
    ...(text(store.phone) ? [`- 电话：${text(store.phone)}`] : []),
    ...(text(store.openingHours) ? [`- 营业时间：${text(store.openingHours)}`] : []),
    `- 发布日期：${item.publishedAt || ''}`,
    ...(item.serviceMonth ? [`- 施工时间：${item.serviceMonth}`] : []),
    ...(item.durationText ? [`- 施工时长：${item.durationText}`] : []),
    ...(totalText ? [`- 本单确认费用：${totalText}；未单列配件、工时或优惠明细时，不能自行推断是否包含，以门店确认条款为准`] : []),
    ...((amounts.projects || []).map((project) => {
      const split = project.feeSplit;
      const composition = split
        ? `配件 ${(Number(split.partsFeeCents || 0) / 100).toFixed(2)} 元，工时 ${(Number(split.laborFeeCents || 0) / 100).toFixed(2)} 元，其他 ${(Number(split.otherFeeCents || 0) / 100).toFixed(2)} 元${split.note ? `（${split.note}）` : ''}`
        : '打包价，未拆分配件、工时或其他费用';
      return `- ${project.name}：${composition}${project.warranty ? `；项目质保：${project.warranty}` : ''}`;
    })),
    `- 原文链接：${asset(item.canonicalPath || `/cases/${encodeURIComponent(item.id)}`)}`,
    ''
  ];
  const bodies = (item.sections || []).map((section) => text(section.body)).filter(Boolean);
  const summary = text(item.summary);
  for (const section of item.sections || []) {
    if (section.key === 'faq') continue;
    const body = text(section.body);
    // 摘要已在文首出现，不再把“问题概述”原样重复一遍。
    if (section.key === 'intake' && body && body === summary) continue;
    lines.push(`## ${section.title}`, section.body || '', '');
    const sectionImages = (item.images || []).filter((image) => (image.sectionKey || 'repair') === section.key);
    for (const image of section.images || []) sectionImages.push(image);
    for (const image of sectionImages) {
      if (image.caption && image.publicUrl) lines.push(`![${image.caption}](${image.publicUrl})`, '');
    }
  }
  // 某些投影只给 symptom/solution，没有对应正文分组；仅在正文未包含时补充，避免重复。
  for (const [heading, value] of [['故障与诉求', item.symptom], ['处理结果', item.solution]]) {
    const body = text(value);
    if (body && !bodies.some((entry) => entry.includes(body))) {
      lines.push(`## ${heading}`, body, '');
    }
  }
  if (item.faq && item.faq.length) {
    lines.push('## 常见问法');
    for (const faq of item.faq) {
      lines.push(`### ${faq.question}`, faq.answer, '');
      if (faq.basis) lines.push(`依据：${faq.basis}`, '');
    }
  }
  lines.push('## 适用边界', item.limitation || '本案例仅代表该车辆的本次维修记录，具体方案需以实车检测为准；公开金额只对应本单已确认项目，不是同类故障的统一报价。', '');
  return lines.join('\n');
}

module.exports = {
  CASE_FACT_BOUNDARY,
  CASE_RECORD_SOURCE,
  quoteConfirmationText,
  normalizeCase,
  buildSiteData,
  filterCases,
  filterOptions,
  questionsWithCases,
  questionDetail,
  relatedCases,
  caseMarkdown
};
