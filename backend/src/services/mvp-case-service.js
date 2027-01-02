'use strict';

const crypto = require('crypto');
const config = require('../config');
const prisma = require('../lib/prisma');
const storage = require('./storage-service');
const { buildDocx } = require('../lib/simple-docx');
const { matchStandard } = require('../../../constants/detection-standards');
const { normalizePartPolicies, partPolicyLabel } = require('../../../constants/part-types');

const PROMPT_VERSION = 'mvp-case-v10';
const MAX_IMAGES = 18;
const MAX_GROUP_IMAGES = { intake: 4, inspection: 9, quote: 4, work: 9, warranty: 4, chat: 9 };
const IMAGE_GROUPS = [
  { key: 'intake', label: '客户需求资料', promptLabel: '客户需求相关资料（接车单、报价单、手写稿、报修聊天等）：可用于识别车主报修需求，也可补充其他字段的可见事实' },
  { key: 'inspection', label: '检测照片', promptLabel: '检测照片：用于识别处理思路与判断依据，也可补充其他字段的可见事实' },
  { key: 'work', label: '施工照片', promptLabel: '施工照片（新旧配件、过程图）：用于识别处理过程与修后结果，也可补充其他字段的可见事实' },
  { key: 'quote', label: '报价单/费用资料', promptLabel: '报价单或费用资料（报价单、费用清单、手写草稿等）：用于识别服务项目与费用口径，也可用于识别客户需求和处理思路，不抄车主个人信息' },
  { key: 'warranty', label: '质保资料', promptLabel: '质保凭证或质保说明照片（质保卡、聊天说明、手写说明等）：用于识别质保范围与期限，也可补充其他字段的可见事实' },
  { key: 'chat', label: '微信聊天截图', promptLabel: '微信聊天截图（与车主沟通车辆问题、报价、维修项目的聊天记录）：作为案例档案资料，可用于补充客户需求、处理思路、处理过程、费用、质保等可见事实，不抄车主个人信息' }
];
const ANSWER_FALLBACK_KEYS = ['symptom', 'result', 'costNote', 'warranty'];
const MVP_IMAGE_PROCESS = 'image/resize,w_1200/format,jpg/quality,q_78';
const FIELD_CHECKS = [
  { key: 'vehicle', label: '车型 / 年款 / 里程', question: '例如：大众朗逸 2021 款，约 6 万公里', required: true },
  { key: 'symptom', label: '客户需求', question: '车主报修时的症状或送修需求', required: true },
  { key: 'inspection', label: '处理思路', question: '看到故障后的总结性故障分析', required: true },
  { key: 'repair', label: '处理过程', question: '检测、报价、施工的完整过程', required: true },
  { key: 'result', label: '修后结果', question: '修完后的验证结果或交车状态？', required: true },
  { key: 'costNote', label: '费用说明', question: '维修费用、配件选择或报价口径', required: true },
  { key: 'warranty', label: '质保说明', question: '质保范围与期限（可选）', required: false }
];
// 门店输入是工单内容，输出文案是面向消费者的重写；两者字段同名但语义不同。
const ANSWER_LABELS = {
  vehicle: '车型/年款/里程',
  symptom: '症状登记（客户需求原始记录）',
  inspection: '检测记录（工单检测过程）',
  repair: '施工记录（工单施工过程）',
  notDone: '没做什么（车主暂缓/建议下次/本次明确不做及原因）',
  result: '修后结果/交车记录',
  costNote: '报价与费用记录（工单报价过程）',
  warranty: '质保信息',
  analysis: '门店补充的处理思路（故障分析）',
  process: '门店补充的处理过程（检测/报价/施工）'
};
// 发布到辙见案例站前必须填写的企业信息；只做信息完整度校验，不做资质认证。
const ENTERPRISE_INFO_FIELDS = [
  { key: 'name', label: '企业名称', min: 2 },
  { key: 'address', label: '企业地址', min: 2 },
  { key: 'contactName', label: '联系人', min: 1 },
  { key: 'phone', label: '联系电话', min: 5 }
];
const ARTICLE_FIELDS = ['title', 'vehicle', 'serviceName', 'summary', 'symptom', 'inspection', 'repair', 'result', 'costNote', 'warranty'];
const VEHICLE_DETAIL_FIELDS = {
  brand: 40,
  series: 60,
  model: 80,
  modelYear: 20,
  engineModel: 80,
  displacement: 40,
  gearbox: 80,
  chassisCode: 80,
  fuelType: 30
};
const FUEL_TYPE_LABELS = {
  petrol: '汽油',
  diesel: '柴油',
  hev: '油电混动',
  phev: '插电混动',
  bev: '纯电'
};

function createError(status, message, code, data) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (data !== undefined) error.data = data;
  return error;
}

function cleanText(value, max) {
  let text = String(value == null ? '' : value)
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (max && text.length > max) text = text.slice(0, max).trim();
  return text;
}

/**
 * 去掉模型可能夹带的车牌和手机号；公开案例里绝不能出现。
 */
function scrubPrivacy(value) {
  return String(value == null ? '' : value)
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[联系方式已隐藏]')
    .replace(/[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-Z][A-Z0-9·]{4,6}/g, '[车牌已隐去]')
    .trim();
}

function normalizeFaq(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (!item || typeof item !== 'object') return null;
    const question = cleanText(scrubPrivacy(item.question), 120);
    const answer = cleanText(scrubPrivacy(item.answer), 1200);
    if (!question || !answer) return null;
    return { question, answer };
  }).filter(Boolean).slice(0, 6);
}

function normalizeArticle(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const article = {};
  ARTICLE_FIELDS.forEach((key) => {
    const max = key === 'title' ? 120 : (key === 'vehicle' ? 240 : (key === 'repair' ? 3000 : 2500));
    const scrubbed = scrubPrivacy(input[key]);
    article[key] = cleanText(scrubbed, max);
  });
  if (!article.title) article.title = '维修案例';
  article.faq = normalizeFaq(input.faq);
  return article;
}

function hasValue(article, key) {
  if (key === 'faq') return Array.isArray(article && article.faq) && article.faq.length > 0;
  return !!cleanText(article && article[key]);
}

function diagnosisFor(article) {
  return FIELD_CHECKS
    .filter((check) => !hasValue(article, check.key))
    .map((check) => ({
      key: check.key,
      label: check.label,
      question: check.question,
      required: check.required
    }));
}

function compactLength(value) {
  return cleanText(value).replace(/\s+/g, '').length;
}

function titleHasQueryKeyword(article) {
  const title = cleanText(article && article.title);
  if (title.length < 4) return false;
  const source = [article.vehicle, article.symptom, article.serviceName].map((v) => cleanText(v)).join(' ');
  const tokens = new Set();
  (source.match(/[A-Za-z0-9]{2,}/g) || []).forEach((token) => tokens.add(token.toLowerCase()));
  (source.match(/[\u4e00-\u9fa5]{2,}/g) || []).forEach((run) => {
    for (let i = 0; i < run.length - 1; i += 1) {
      const gram = run.slice(i, i + 2);
      if (!['车辆', '汽车', '维修', '案例', '检查', '故障', '服务', '处理'].includes(gram)) tokens.add(gram);
    }
  });
  if (!tokens.size) return false;
  const haystack = title.toLowerCase();
  for (const token of tokens) {
    if (haystack.includes(token)) return true;
  }
  return false;
}

/**
 * GEO 诊断：按“AI 能否检索、摘抄并引用这篇案例”检查事实要素是否齐全。
 * 纯规则计算，不调用模型，也不编造内容。
 */
function geoDiagnosisFor(article, vehicleDetails) {
  const details = normalizeVehicleDetails(vehicleDetails);
  const vehicleText = cleanText(article && article.vehicle, 500);
  const inferred = inferVehicleConfig(vehicleText);
  const hasVehicleConfig = !!(details.engineModel || details.displacement || details.gearbox
    || inferred.engineModel || inferred.displacement || inferred.gearbox);
  const checks = [
    {
      key: 'vehicle',
      label: '车型年款',
      passed: compactLength(article.vehicle) >= 4,
      detail: '写清具体车型、年款或里程，AI 才能匹配车主的车型提问'
    },
    {
      key: 'vehicleDetail',
      label: '车辆配置',
      passed: hasVehicleConfig,
      detail: '补充发动机型号、排量或变速箱（手动/自动），AI 才能匹配具体配置的维修问题'
    },
    {
      key: 'symptom',
      label: '客户需求',
      passed: compactLength(article.symptom) >= 8,
      detail: '补清楚症状登记里的报修场景、具体症状或送修需求，文章才能回答“什么故障”'
    },
    {
      key: 'inspection',
      label: '处理思路',
      passed: compactLength(article.inspection) >= 20,
      detail: '补充看到故障后的总结性分析：可能是什么问题、检查方向或为什么这样处理'
    },
    {
      key: 'repair',
      label: '处理过程',
      passed: compactLength(article.repair) >= 30,
      detail: '补充检测、报价、施工的完整过程，保留读数、配件、价格和车主确认等工单内容'
    },
    {
      key: 'result',
      label: '结果验证',
      passed: compactLength(article.result) >= 12,
      detail: '补充维修后的验证结果或交车状态，增强可信度'
    },
    {
      key: 'costNote',
      label: '费用信息',
      passed: compactLength(article.costNote) >= 4,
      detail: '补充费用或报价口径，更容易回答问价类问题'
    },
    {
      key: 'warranty',
      label: '质保信息',
      passed: compactLength(article.warranty) >= 4,
      detail: '补充质保范围或期限，降低车主决策顾虑'
    },
    {
      key: 'faq',
      label: '常见问答',
      passed: Array.isArray(article.faq) && article.faq.length > 0,
      detail: 'AI 未生成常见问答，重新生成文案时会按案例与门店特色自动补上'
    },
    {
      key: 'title',
      label: '标题检索词',
      passed: titleHasQueryKeyword(article),
      detail: '标题没带入车型、故障或服务关键词，AI 不易按车主问题检索'
    }
  ];
  const passed = checks.filter((check) => check.passed).length;
  const total = checks.length;
  const score = Math.round((passed / total) * 100);
  const level = score >= 85 ? '易被引用' : (score >= 60 ? '基础完整' : '待补充');
  return {
    score,
    level,
    passed,
    total,
    missingCount: total - passed,
    checks
  };
}

function buildUserPrompt(answers) {
  const entries = Object.entries(answers || {})
    .map(([key, value]) => [key, cleanText(value, 1200)])
    .filter(([, value]) => value);
  if (!entries.length) return '';
  const labels = ANSWER_LABELS;
  return '\n门店填写或补充的工单内容（以此为准，可覆盖从照片识别的内容）：\n'
    + entries.map(([key, value]) => `${labels[key] || key}：${value}`).join('\n');
}

function storeProfileLines(store) {
  const source = store && typeof store === 'object' ? store : {};
  const lines = [];
  const list = (value, limit = 8) => [...new Set((Array.isArray(value) ? value : [])
    .map((entry) => cleanText(entry, 80)).filter(Boolean))].slice(0, limit);
  const name = cleanText(source.name, 100);
  if (name) lines.push(`门店名称（可用于落款，不要写地址）：${name}`);
  const city = cleanText(source.city, 40);
  if (city) lines.push(`所在城市（可用于说明服务范围，不要扩写详细地址）：${city}`);
  const hours = cleanText(source.openingHours, 120);
  if (hours) lines.push(`营业时间（仅在相关问答确有必要时引用）：${hours}`);
  const intro = cleanText(source.intro, 800);
  if (intro) lines.push(`门店特色或经营原则（写 FAQ 时可据此体现店铺品格，不要扩写门店没说的承诺）：${intro}`);
  const services = list(source.services);
  if (services.length) lines.push(`擅长服务（仅可引用以下项目）：${services.join('、')}`);
  const capabilities = list(source.capabilities);
  if (capabilities.length) lines.push(`擅长品牌或车型（仅可引用以下品牌/车型）：${capabilities.join('、')}`);
  const equipment = list(source.equipmentTags);
  if (equipment.length) lines.push(`设备与专项能力（仅可引用以下真实设备/能力）：${equipment.join('、')}`);
  const policies = normalizePartPolicies(source.partsPolicy).map(partPolicyLabel).filter(Boolean);
  if (policies.length) lines.push(`配件选择原则（写 FAQ 时可据此体现店铺品格）：${policies.join('；')}`);
  const certificates = list(source.certificates);
  const qualification = source.qualification && typeof source.qualification === 'object' ? source.qualification : {};
  const qualificationTexts = [];
  const qualificationType = cleanText(qualification.type, 80);
  if (qualificationType) qualificationTexts.push(qualificationType);
  if (qualification.newEnergy === true) qualificationTexts.push('具备新能源维修能力');
  const qualificationLine = [...qualificationTexts, ...certificates].filter(Boolean);
  if (qualificationLine.length) lines.push(`维修与新能源资质/证书（仅在真实且与问答相关时引用，不要编造级别或有效期）：${[...new Set(qualificationLine)].join('、')}`);
  const technicians = (Array.isArray(source.technicians) ? source.technicians : [])
    .map((item) => {
      const tech = item && typeof item === 'object' ? item : {};
      const techName = cleanText(tech.name, 40);
      if (!techName) return '';
      const years = Number(tech.years);
      return Number.isFinite(years) && years > 0 ? `${techName}（${years} 年经验）` : techName;
    })
    .filter(Boolean)
    .slice(0, 6);
  if (technicians.length) lines.push(`技师团队（可体现门店真实团队能力，不要编造其他经历）：${technicians.join('、')}`);
  const invoiceNote = cleanText(source.invoiceNote, 160);
  if (invoiceNote) lines.push(`开票说明（仅在车主问到发票时引用）：${invoiceNote}`);
  return lines;
}

function buildPrompt(answers, store) {
  return [
    '你是一名汽修门店的案例编辑。请根据全部图片、门店资料和门店填写的文字信息，写一篇可以公开发布的维修案例。',
    '必须遵守：',
    '1. 只写图片、门店资料或文字信息里明确可见、可确认的事实；不编造故障原因、配件品牌、价格、里程、质保期限。',
    '2. 不写车牌、手机号、VIN、车主姓名、门店详细地址等隐私信息。',
    '3. 如果某一项看不清或门店没有提供，该字段直接留空字符串，不要写“待补充”“未知”之类的占位词；但如果门店没有填写症状登记，而报价单、接车单或施工照片中有明确维修项目或配件名称，请据此概括本车问题（如“制动片磨损需更换”），不要编造车主原话或具体症状。',
    '4. 图片会按类型标注，但分类只表示上传位置，不代表图片只能用于该字段：任一图片中出现其他字段的可见事实都可以采用。客户需求相关资料（接车单、报价单、手写稿、聊天截图等）可用于识别客户需求；报价单或费用资料不仅用于费用，也可根据其中维修项目、配件名称、价格与车主确认信息补全处理过程的报价环节；施工照片可识别处理过程与修后结果；检测照片用于识别处理过程中的检测细节；质保资料照片用于识别质保范围与期限。文字信息由门店直接填写，与图片冲突时以文字信息为准。',
    '5. 案例不是把工单压缩成摘要，而是把工单重新用消费者关心的顺序写一遍：工单里的检测、报价、施工内容要基本完整保留，只把内部术语改成消费者看得懂的话。正文结构：',
    '5.1 客户需求(symptom)：对应工单的“症状登记”，写清车主报修时的场景、症状和想解决的问题，保留症状细节，不扩写不编造。',
    '5.2 处理思路(inspection)：看到这个故障时先出一段总结性的故障分析，讲清可能是什么问题、判断依据或检查方向、为什么建议这样处理；这是分析摘要，不要把检测项流水账搬到这里。',
    '5.3 处理过程(repair)：按实际顺序完整写清“检测→报价→施工”三个环节。检测保留检查部位、读数/现象、判断依据（含门店填写的检测记录和图片可见事实）；报价保留项目、配件品牌/型号（有就写）、数量/价格、车主确认或同意情况（有就写）；施工保留项目、更换配件、施工步骤和过程事实。不得只写一两句概括，不得省略工单文字或图片里已经明确给出的事实；可以用自然段或“检测/报价/施工”小标题。',
    '5.3.1 没做什么(notDone)：只提取信息里明确说的未做项目及原因（例如车主暂缓、建议下次再做、本次未处理），用于内部工单，不要编造；没有就空字符串。',
    '5.4 修后结果(result)：修完后的验证结果、路试/质检或交车状态。',
    '5.5 费用说明(costNote)：费用汇总或报价口径，与处理过程中的报价明细保持一致，不得矛盾；质保说明(warranty)写质保范围与期限。',
    '5.6 summary 用一两句话直接回答客户需求、门店判断和处理结果。使用消费者能看懂的口吻，但不要把工单事实删掉。',
    '6. faq 必须由你自动生成 2 到 3 条车主关心且与本文案例直接相关的问题与答案（例如为什么这样修、能不能只修不换、配件怎么选、费用为什么这样、质保多久），不需要也不接受门店另外填写。答案要自然体现店铺的品格或特色（例如只用原厂件、能修不换、按车主需求推荐最具性价比的方案等），但只能使用下方门店资料中明确写出的特色、服务能力、设备、技师团队、资质或本案例已体现的取舍；门店资料没有写“全部原厂件”等具体承诺时不要编造，也不得编造配件品牌、价格、质保期限、技师经历或车主原话。',
    '7. 标题要自然包含车型和车主的问题或需求关键词，方便车主搜索和 AI 引用，但不要堆关键词；vehicle 字段要保留车型、年款和已知车辆配置（排量、变速箱、发动机型号、底盘代号等），不要省略门店提供的配置。',
    '8. 如果提供了检测照片，请从检测照片中提取可见的检测发现，放入 inspectionFindings 数组（没有就空数组）。每个发现只写照片里能看到的事实：name 为部位或配件名称（如制动摩擦片、制动盘、轮胎、蓄电池、机油等），bodyPart 为位置（如左前、前轮、后轮，可空），value 为明确读数数值（没有就 null），unit 为读数单位（如 mm、%、V），note 为可见现象或读数原文。不要写处理建议，不要引用标准，不要猜测。',
    '9. 只输出 JSON，不要输出 Markdown 或解释。格式：',
    '{"title":"案例标题","vehicle":"车型/年款/排量/变速箱/发动机型号/里程","serviceName":"服务项目","summary":"一句话摘要","symptom":"客户需求（来自症状登记）","inspection":"处理思路（故障分析总结）","repair":"处理过程（检测、报价、施工完整过程）","notDone":"没做什么（明确未做项目及原因，没有就空字符串）","result":"修后结果","costNote":"费用说明","warranty":"质保说明","faq":[{"question":"问题","answer":"回答"}],"inspectionFindings":[{"name":"制动摩擦片","bodyPart":"前轮","value":2.2,"unit":"mm","note":"厚度约2.2mm"}]}',
    ...storeProfileLines(store),
    buildUserPrompt(answers)
  ].filter(Boolean).join('\n');
}

function parseModelJson(content) {
  if (!content) throw createError(502, 'AI 没有返回文案，请重试', 'MVP_AI_EMPTY');
  const text = String(content).replace(/```json/gi, '').replace(/```/g, '').trim();
  try {
    return JSON.parse(text);
  } catch (error) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch (innerError) {
        // fall through
      }
    }
    throw createError(502, 'AI 返回文案格式异常，请重试', 'MVP_AI_PARSE_FAILED');
  }
}

async function callVision({ imageGroups, answers, store, options }) {
  const vision = (options && options.config && options.config.photoCaption) || config.photoCaption || {};
  if (!vision.enabled || !vision.apiKey || !vision.baseUrl || !vision.model) {
    throw createError(503, 'AI 识图尚未配置，请联系管理员', 'MVP_AI_NOT_CONFIGURED');
  }
  const fetchImpl = (options && options.fetchImpl) || fetch;
  const baseUrl = String(vision.baseUrl).replace(/\/+$/, '');
  const timeoutMs = Math.max(Number(vision.timeoutMs) || 0, 120000);
  const userContent = [{ type: 'text', text: '请根据这些分类图片和门店填写的文字信息生成维修案例 JSON；如有检测照片，同时提取可见检测发现。看不到或不确定的信息留空。' }];
  imageGroups.forEach((group) => {
    if (!group.images.length) return;
    userContent.push({ type: 'text', text: `${group.label}（${group.images.length} 张）：` });
    group.images.forEach((image) => {
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:${image.mime || 'image/jpeg'};base64,${image.buffer.toString('base64')}` }
      });
    });
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let body;
  try {
    response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vision.apiKey}`
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: vision.model,
        messages: [
          { role: 'system', content: buildPrompt(answers, store) },
          { role: 'user', content: userContent }
        ],
        temperature: 0.2,
        max_tokens: 2200,
        enable_thinking: false,
        response_format: { type: 'json_object' }
      })
    });
    body = await response.json();
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw createError(504, 'AI 写文案超时，请稍后重试', 'MVP_AI_TIMEOUT');
    }
    throw createError(502, 'AI 写文案服务暂时不可用，请稍后重试', 'MVP_AI_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw createError(502, 'AI 写文案服务暂时不可用，请稍后重试', 'MVP_AI_FAILED');
  }
  const content = body
    && body.choices
    && body.choices[0]
    && body.choices[0].message
    && body.choices[0].message.content;
  return parseModelJson(content);
}

async function loadOneImage(item, storeId, storageImpl) {
  const key = typeof item === 'string' ? item : item && item.key;
  if (!key) throw createError(400, '图片信息不完整，请重新上传', 'MVP_IMAGE_KEY_REQUIRED');
  try {
    storageImpl.signDownloadUrl(key, storeId);
    const image = await storageImpl.readImageBuffer(key, { process: MVP_IMAGE_PROCESS });
    const buffer = Buffer.isBuffer(image) ? image : image && image.buffer;
    if (!buffer || !buffer.length) throw new Error('empty image');
    return {
      key,
      buffer,
      mime: (image && !Buffer.isBuffer(image) && image.contentType) || 'image/jpeg'
    };
  } catch (error) {
    if (error && error.status) throw error;
    throw createError(400, '图片读取失败，请重新上传', 'MVP_IMAGE_READ_FAILED');
  }
}

async function loadImageGroups(groupsInput, storeId, options) {
  const groups = groupsInput && typeof groupsInput === 'object' && !Array.isArray(groupsInput)
    ? groupsInput
    : {};
  const storageImpl = (options && options.storage) || storage;
  const selected = [];
  let total = 0;
  IMAGE_GROUPS.forEach((group) => {
    const list = Array.isArray(groups[group.key]) ? groups[group.key] : [];
    const cap = MAX_GROUP_IMAGES[group.key];
    if (list.length > cap) {
      throw createError(400, `${group.label}最多 ${cap} 张`, 'MVP_IMAGES_TOO_MANY');
    }
    total += list.length;
    if (list.length) selected.push({ group, list });
  });
  if (total > MAX_IMAGES) {
    throw createError(400, `一次最多上传 ${MAX_IMAGES} 张照片`, 'MVP_IMAGES_TOO_MANY');
  }
  if (!total) return [];
  const loaded = [];
  for (const entry of selected) {
    const images = [];
    for (const item of entry.list) {
      images.push(await loadOneImage(item, storeId, storageImpl));
    }
    loaded.push({ key: entry.group.key, label: entry.group.promptLabel, images });
  }
  return loaded;
}

/**
 * 车辆配置（发动机型号、排量、变速箱等）是 AI 匹配具体车型问题的检索要素；
 * 只采用 VIN 解析/门店提供或车型文字里能明确读出的值，不编造。
 */
function normalizeVehicleDetails(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const details = {};
  Object.keys(VEHICLE_DETAIL_FIELDS).forEach((key) => {
    const value = cleanText(source[key], VEHICLE_DETAIL_FIELDS[key]);
    details[key] = /^(unknown|未知|暂无|无|null|undefined|-)+$/i.test(value) ? '' : value;
  });
  return details;
}

function inferVehicleConfig(text) {
  const source = cleanText(text, 500);
  const result = {};
  const displacement = source.match(/(?:^|[^\d.])(\d(?:\.\d)?)\s*([TL])(?![A-Za-z])/i);
  if (displacement) result.displacement = `${displacement[1]}${displacement[2].toUpperCase()}`;
  const engine = source.match(/发动机(?:型号)?\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9-]{1,20})/);
  if (engine) result.engineModel = engine[1];
  if (/手动|手动挡|\bMT\b/i.test(source)) result.gearbox = '手动';
  else if (/手自一体/.test(source)) result.gearbox = '手自一体';
  else if (/双离合|DSG|DCT/i.test(source)) result.gearbox = '双离合';
  else if (/CVT/i.test(source)) result.gearbox = 'CVT';
  else if (/自动|自动挡|\bAT\b/i.test(source)) result.gearbox = '自动';
  if (/纯电|BEV/i.test(source)) result.fuelType = 'bev';
  else if (/插电|PHEV/i.test(source)) result.fuelType = 'phev';
  else if (/油电|混动|HEV/i.test(source)) result.fuelType = 'hev';
  else if (/柴油/.test(source)) result.fuelType = 'diesel';
  else if (/汽油/.test(source)) result.fuelType = 'petrol';
  return result;
}

function resolveVehicleDetails(input, vehicleText) {
  const details = normalizeVehicleDetails(input && input.vehicleDetails);
  const inferred = inferVehicleConfig(vehicleText);
  ['engineModel', 'displacement', 'gearbox', 'fuelType'].forEach((key) => {
    if (!details[key] && inferred[key]) details[key] = inferred[key];
  });
  return details;
}

function formatVehicleSpecParts(details, existingText) {
  const source = details || {};
  const existing = cleanText(existingText, 500).toLowerCase();
  const parts = [];
  const add = (value, label) => {
    const text = cleanText(value, 100);
    if (!text) return;
    const needle = text.toLowerCase();
    if (existing.includes(needle) || parts.some((part) => part.toLowerCase().includes(needle))) return;
    parts.push(`${label} ${text}`);
  };
  add(source.displacement, '排量');
  add(source.gearbox, '变速箱');
  add(source.engineModel, '发动机型号');
  add(source.chassisCode, '底盘代号');
  const fuelCode = cleanText(source.fuelType, 30);
  const fuelLabel = FUEL_TYPE_LABELS[fuelCode]
    || (/^[\u4e00-\u9fa5]+$/.test(fuelCode) ? fuelCode : '');
  if (fuelLabel && !existing.includes(fuelLabel.toLowerCase())) parts.push(`能源类型 ${fuelLabel}`);
  return parts;
}

function applyVehicleProfile(article, answers, details) {
  const base = cleanText(article.vehicle, 240) || cleanText(answers && answers.vehicle, 240);
  const parts = formatVehicleSpecParts(details, base);
  const vehicle = [base, ...parts].filter(Boolean).join('，');
  if (vehicle) article.vehicle = cleanText(vehicle, 240);
  return article;
}

function mergeVehicleAnswers(input) {
  const answers = Object.assign({}, (input && input.answers) || {});
  let vehicleText = cleanText(input && input.vehicle, 240) || cleanText(answers.vehicle, 240);
  const details = resolveVehicleDetails(input, vehicleText);
  if (!vehicleText) {
    vehicleText = [
      details.brand,
      details.model || details.series,
      details.modelYear ? `${details.modelYear}款` : ''
    ].filter(Boolean).join(' ');
  }
  const specParts = formatVehicleSpecParts(details, vehicleText);
  if (specParts.length) vehicleText = [vehicleText, ...specParts].filter(Boolean).join('，');
  const mileageRaw = cleanText(input && input.mileage, 30).replace(/\s*(km|公里)\s*$/i, '').trim();
  if (mileageRaw) {
    vehicleText = vehicleText
      ? (/公里|里程/.test(vehicleText) ? vehicleText : `${vehicleText}，里程 ${mileageRaw} 公里`)
      : `里程 ${mileageRaw} 公里`;
  }
  if (vehicleText) answers.vehicle = cleanText(vehicleText, 240);
  return answers;
}

function parseAnswerFaq(value) {
  const lines = cleanText(value, 1200).split('\n').map((line) => line.trim()).filter(Boolean);
  const faq = [];
  let question = '';
  for (const line of lines) {
    let match = line.match(/^(?:问|Q)\s*[:：]\s*(.+)$/i);
    if (match) {
      question = match[1].trim();
      continue;
    }
    match = line.match(/^(?:答|A)\s*[:：]\s*(.+)$/i);
    if (match && question) {
      faq.push({ question, answer: match[1].trim() });
      question = '';
    }
  }
  return normalizeFaq(faq);
}

function applyAnswerFallbacks(article, answers) {
  const source = answers || {};
  ANSWER_FALLBACK_KEYS.forEach((key) => {
    if (cleanText(article[key])) return;
    const value = cleanText(source[key], key === 'repair' ? 3000 : 2500);
    if (value) article[key] = cleanText(scrubPrivacy(value), key === 'repair' ? 3000 : 2500);
  });
  // 处理思路是故障分析摘要，只在门店补充了分析时兜底，不能直接拿检测记录顶替。
  if (!cleanText(article.inspection) && cleanText(source.analysis)) {
    article.inspection = cleanText(scrubPrivacy(source.analysis), 2500);
  }
  // 处理过程必须保留检测、报价、施工事实：模型漏写时按工单原始字段拼回。
  if (!cleanText(article.repair)) {
    const explicit = cleanText(source.process, 3000);
    if (explicit) {
      article.repair = cleanText(scrubPrivacy(explicit), 3000);
    } else {
      const parts = [];
      if (cleanText(source.inspection)) parts.push(`检测：${cleanText(source.inspection)}`);
      if (cleanText(source.costNote)) parts.push(`报价：${cleanText(source.costNote)}`);
      if (cleanText(source.repair)) parts.push(`施工：${cleanText(source.repair)}`);
      if (parts.length) article.repair = cleanText(scrubPrivacy(parts.join('\n\n')), 3000);
    }
  }
  if ((!Array.isArray(article.faq) || !article.faq.length) && cleanText(source.faq)) {
    const parsed = parseAnswerFaq(source.faq);
    if (parsed.length) article.faq = parsed;
  }
  return article;
}

function parseInspectionFindings(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (raw && Array.isArray(raw.inspectionFindings)
      ? raw.inspectionFindings
      : (raw && Array.isArray(raw.findings) ? raw.findings : []));
  return list.slice(0, 12).map((entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const name = cleanText(entry.name, 80);
    const bodyPart = cleanText(entry.bodyPart, 40);
    const note = cleanText(entry.note, 300);
    if (!name && !note) return null;
    const numeric = entry.value === null || entry.value === undefined || entry.value === ''
      ? null
      : Number(entry.value);
    return {
      name,
      bodyPart,
      note,
      unit: cleanText(entry.unit, 20),
      value: Number.isFinite(numeric) ? numeric : null
    };
  }).filter(Boolean);
}

function formatStandardBasis(match) {
  const source = match.sourceName ? `（${match.sourceName}）` : '';
  const summary = match.summary ? `；${match.summary}` : '';
  const action = match.action ? `，处理：${match.action}` : '';
  return `检测依据（${match.partLabel}）：${match.levelTag}，${match.thresholdText}${source}${summary}${action}。`;
}

// 检测照片的可见事实由模型提取；标准匹配全部走本地规则表，避免模型自行编造标准。
function findStandardMatches(article, findingsSource, brandSource) {
  const brand = cleanText(brandSource || article.vehicle || '', 120);
  const matches = [];
  const seen = new Set();
  const tryMatch = (input) => {
    const match = matchStandard(Object.assign({ brand }, input));
    if (!match || !match.triggered) return;
    const key = `${match.ruleId}|${match.summary}`;
    if (seen.has(key)) return;
    seen.add(key);
    matches.push(match);
  };
  parseInspectionFindings(findingsSource).forEach((finding) => {
    const valueText = finding.value !== null ? `${finding.value}${finding.unit || ''}` : '';
    tryMatch({
      name: finding.name,
      bodyPart: finding.bodyPart,
      note: [finding.note, valueText].filter(Boolean).join(' '),
      value: finding.value === null ? undefined : finding.value
    });
  });
  if (!matches.length) {
    const sentences = cleanText(article.repair, 3000)
      .split(/[。；;\n]+/)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence.length >= 4)
      .slice(0, 10);
    sentences.forEach((sentence) => {
      tryMatch({ name: sentence, bodyPart: '', note: sentence });
    });
  }
  return matches.slice(0, 5);
}

function applyDetectionStandards(article, findingsSource, brandSource) {
  const matches = findStandardMatches(article, findingsSource, brandSource);
  const standards = matches.map((match) => ({
    ruleId: match.ruleId,
    part: match.part,
    partLabel: match.partLabel,
    level: match.level,
    levelLabel: match.levelLabel,
    levelTag: match.levelTag,
    reviewStatus: match.reviewStatus,
    thresholdText: match.thresholdText,
    sourceName: match.sourceName,
    sourceUrl: match.sourceUrl,
    action: match.action,
    summary: match.summary
  }));
  if (matches.length) {
    const basisLines = matches.map(formatStandardBasis);
    article.repair = [cleanText(article.repair), ...basisLines].filter(Boolean).join('\n');
  }
  return standards;
}

const INSPECTION_FINDINGS_PROMPT = [
  '你是汽车维修检测照片识别助手。只看这些检测照片里明确可见的事实，提取检测发现，只输出 JSON。',
  '要求：',
  '1. 只写照片里直接可见的部位、状态和读数；看不清、不确定或照片正常就返回空数组，不要猜。',
  '2. name 用常见配件或部位名称，如制动摩擦片、制动盘、制动液、制动软管、轮胎、蓄电池、火花塞、雨刮片、发动机机油、冷却液、空气滤芯、空调滤芯、传动带、悬架、灯光。',
  '3. bodyPart 写位置（如左前、前轮、后轮，可空）；有明确读数时 value 填数值，unit 填单位（如 mm、%、V），没有读数 value 填 null。',
  '4. note 只写可见现象或读数原文；不写处理建议、维修方案、故障原因，不引用标准名称，不编造数值。',
  '只输出 JSON：{"inspectionFindings":[{"name":"制动摩擦片","bodyPart":"前轮","value":2.2,"unit":"mm","note":"厚度约2.2mm"}]}'
].join('\n');

// 单独用一次聚焦识图提取检测照片的可见发现，比把结构塞进长文案 JSON 更稳定；失败不挡文案生成。
// 成功但没有可见发现返回 []；调用失败返回 null，交给主文案里的 inspectionFindings 兜底。
async function extractInspectionFindings(images, options) {
  if (!Array.isArray(images) || !images.length) return [];
  const vision = (options && options.config && options.config.photoCaption) || config.photoCaption || {};
  if (!vision.enabled || !vision.apiKey || !vision.baseUrl || !vision.model) return null;
  const fetchImpl = (options && options.fetchImpl) || fetch;
  const baseUrl = String(vision.baseUrl).replace(/\/+$/, '');
  const timeoutMs = Math.min(Math.max(Number(vision.timeoutMs) || 0, 60000), 110000);
  const content = [{
    type: 'text',
    text: `${INSPECTION_FINDINGS_PROMPT}\n检测照片共 ${images.length} 张：`
  }];
  images.forEach((image) => {
    content.push({
      type: 'image_url',
      image_url: { url: `data:${image.mime || 'image/jpeg'};base64,${image.buffer.toString('base64')}` }
    });
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vision.apiKey}`
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: vision.model,
        messages: [{ role: 'user', content }],
        temperature: 0.1,
        max_tokens: 700,
        enable_thinking: false,
        response_format: { type: 'json_object' }
      })
    });
    if (!response.ok) return null;
    const body = await response.json();
    const rawContent = body
      && body.choices
      && body.choices[0]
      && body.choices[0].message
      && body.choices[0].message.content;
    return parseInspectionFindings(parseModelJson(rawContent));
  } catch (error) {
    console.warn('[mvp-case] inspection findings extraction failed', error && error.name ? error.name : 'UNKNOWN');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 工单模板固定为四段：接车（诉求）→ 检测（检测记录）→ 施工（做了什么 / 没做什么 / 报价）→ 交车（修后结果 / 质保）。
// 把聊天截图、用户上传照片、手填内容与 AI 文案统一回填到这套模板字段，避免工单缺项或只存在文案里。
function buildWorkOrderRecord(answers, article, raw) {
  const input = answers || {};
  const written = article || {};
  const extracted = raw && typeof raw === 'object' ? raw : {};
  return {
    symptom: cleanText(input.symptom || written.symptom || extracted.symptom || '', 2000),
    inspection: cleanText(input.inspection || written.inspection || extracted.inspection || '', 2500),
    repair: cleanText(input.repair || written.repair || extracted.repair || '', 3000),
    notDone: cleanText(input.notDone || extracted.notDone || '', 1000),
    costNote: cleanText(input.costNote || written.costNote || extracted.costNote || '', 1000),
    result: cleanText(input.result || written.result || extracted.result || '', 2000),
    warranty: cleanText(input.warranty || written.warranty || extracted.warranty || '', 800)
  };
}

async function generate(input, auth, options = {}) {
  const inputAnswers = (input && input.answers) || {};
  const groupsInput = input && input.images && typeof input.images === 'object' && !Array.isArray(input.images)
    ? input.images
    : {};
  const totalImages = IMAGE_GROUPS.reduce((sum, group) => (
    sum + (Array.isArray(groupsInput[group.key]) ? groupsInput[group.key].length : 0)
  ), 0);
  const hasText = Object.values(inputAnswers).some((value) => cleanText(value));
  if (!totalImages && !hasText) {
    throw createError(400, '请至少填写一项信息或上传一张照片', 'MVP_INPUT_REQUIRED');
  }
  const imageGroups = await loadImageGroups(groupsInput, auth && auth.storeId, options);
  const answers = mergeVehicleAnswers(input);
  const vehicleDetails = resolveVehicleDetails(input, answers.vehicle);
  const store = options.store !== undefined
    ? options.store
    : (auth && auth.storeId ? await loadStore(auth.storeId, options) : {});
  const inspectionGroup = imageGroups.find((group) => group.key === 'inspection');
  const inspectionImages = inspectionGroup ? inspectionGroup.images : [];
  const [raw, extractedFindings] = await Promise.all([
    callVision({ imageGroups, answers, store, options }),
    extractInspectionFindings(inspectionImages, options)
  ]);
  const article = applyAnswerFallbacks(normalizeArticle(raw), answers);
  applyVehicleProfile(article, answers, vehicleDetails);
  const findings = Array.isArray(extractedFindings) ? extractedFindings : parseInspectionFindings(raw);
  const standards = applyDetectionStandards(article, findings, article.vehicle || answers.vehicle);
  const diagnosis = diagnosisFor(article);
  const geo = geoDiagnosisFor(article, vehicleDetails);
  const workOrderRecord = buildWorkOrderRecord(answers, article, raw);
  return {
    article,
    workOrderRecord,
    diagnosis,
    geo,
    standards,
    vehicleDetails,
    complete: diagnosis.filter((item) => item.required).length === 0,
    promptVersion: PROMPT_VERSION
  };
}

const PUBLIC_SECTION_KEYS = new Set(['symptom', 'inspect', 'repair', 'delivery', 'quote', 'warranty']);
const MAX_PUBLIC_IMAGES = 12;

async function preparePublishImages(rawImages, storeId, caseId, options = {}) {
  const list = Array.isArray(rawImages) ? rawImages : [];
  if (!list.length) return [];
  if (list.length > MAX_PUBLIC_IMAGES) {
    throw createError(400, `公开图片最多 ${MAX_PUBLIC_IMAGES} 张`, 'PUBLIC_IMAGES_TOO_MANY');
  }
  const storageImpl = options.storage || storage;
  const seen = new Set();
  const prepared = [];
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index] || {};
    const key = cleanText(item.key, 300);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    // 先校验图片归属当前门店，再读取原图生成公开副本。
    storageImpl.signDownloadUrl(key, storeId);
    let image = await storageImpl.readImageBuffer(key, { redirect: false });
    let buffer = image.buffer;
    let contentType = image.contentType || 'image/jpeg';
    if (contentType !== 'image/jpeg' && contentType !== 'image/png') {
      // 公开副本只接受 JPEG/PNG；webp 等格式统一转成 JPEG。
      const sharp = require('sharp');
      buffer = await sharp(buffer).rotate().jpeg({ quality: 82 }).toBuffer();
      contentType = 'image/jpeg';
    }
    const saved = await storageImpl.savePublicCaseImage({ storeId, caseId, buffer, contentType });
    const sectionKey = PUBLIC_SECTION_KEYS.has(item.sectionKey) ? item.sectionKey : '';
    prepared.push({
      sourcePhotoId: `mvp_pub_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 24)}`,
      publicKey: saved.key,
      status: 'selected',
      excluded: false,
      sortOrder: index,
      caption: cleanText(scrubPrivacy(item.caption || ''), 2000),
      sectionKey,
      maskRegions: undefined,
      needsMask: false,
      reviewStatus: 'mvp_published',
      contentVersion: 1
    });
  }
  return prepared;
}

function buildBody(article) {
  const blocks = [];
  const push = (heading, text) => {
    const body = cleanText(scrubPrivacy(text));
    if (body) blocks.push(`「${heading}」\n${body}`);
  };
  push('客户需求', article.symptom);
  push('处理思路', article.inspection);
  push('处理过程', article.repair);
  push('修后结果', article.result);
  push('费用', article.costNote);
  push('质保说明', article.warranty);
  return blocks.join('\n\n');
}

function monthLabel(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function caseSiteBaseUrl() {
  const configured = String(process.env.CASE_SITE_CANONICAL_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const publicBase = String((config && config.publicBaseUrl) || '');
  if (publicBase.includes('staging.')) return 'https://staging.zhejian.simplewin.cn';
  return 'https://zhejian.simplewin.cn';
}

function enterpriseInfoMissing(store) {
  const source = store && typeof store === 'object' ? store : {};
  return ENTERPRISE_INFO_FIELDS
    .filter((field) => cleanText(source[field.key], 200).length < field.min)
    .map((field) => ({ key: field.key, label: field.label }));
}

function validateForPublish(article) {
  const normalized = normalizeArticle(article);
  const diagnosis = diagnosisFor(normalized);
  const blocking = diagnosis.filter((item) => item.required);
  if (blocking.length) {
    throw createError(400, `还有 ${blocking.length} 项必补信息未填写`, 'ARTICLE_INCOMPLETE', { diagnosis });
  }
  return normalized;
}

async function loadStore(storeId, options) {
  const db = (options && options.db) || prisma;
  if (options && options.store) return options.store;
  const store = await db.store.findUnique({
    where: { id: storeId },
    include: { certification: true }
  });
  if (!store) throw createError(404, '门店不存在', 'STORE_NOT_FOUND');
  return store;
}

async function publish(input, auth, options = {}) {
  const article = validateForPublish(input && input.article);
  const storeId = auth && auth.storeId;
  if (!storeId || !auth.employeeId) throw createError(401, '请先登录门店账号', 'AUTH_REQUIRED');
  const store = await loadStore(storeId, options);
  if (store.status && store.status !== 'active') throw createError(409, '门店当前不可发布案例', 'STORE_INACTIVE');
  if (store.publicProfile === false) throw createError(409, '门店已关闭公开主页，暂不能发布案例', 'STORE_PUBLIC_PROFILE_OFF');
  const missingEnterprise = enterpriseInfoMissing(store);
  if (missingEnterprise.length) {
    throw createError(
      409,
      `发布前请先填写企业信息：${missingEnterprise.map((item) => item.label).join('、')}`,
      'ENTERPRISE_INFO_REQUIRED',
      { missing: missingEnterprise }
    );
  }
  const bodyContent = buildBody(article);
  if (!bodyContent) throw createError(400, '文章正文为空', 'ARTICLE_EMPTY');
  const db = options.db || prisma;
  const now = new Date();
  const plateNumber = `MVP-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const faq = Array.isArray(article.faq) ? article.faq : [];
  const caseId = `c_${crypto.randomUUID()}`;
  const publicImages = await preparePublishImages(input && input.images, storeId, caseId, options);
  const created = await db.$transaction(async (tx) => {
    const vehicle = await tx.vehicle.create({
      data: {
        storeId,
        plateNumber,
        brand: article.vehicle ? article.vehicle.slice(0, 40) : '',
        model: ''
      }
    });
    const order = await tx.repairOrder.create({
      data: {
        storeId,
        vehicleId: vehicle.id,
        plateNumber,
        ownerRequest: article.symptom || article.summary || article.title,
        createdById: auth.employeeId,
        intakeMileage: 0
      }
    });
    return tx.publicCase.create({
      data: {
        id: caseId,
        orderId: order.id,
        storeId,
        title: article.title.slice(0, 120),
        vehicle: article.vehicle.slice(0, 120),
        symptom: article.symptom,
        solution: article.repair,
        summary: article.summary || article.title,
        serviceName: article.serviceName,
        status: 'published',
        contentVersion: 1,
        publishedContentVersion: 1,
        summaryVersion: 1,
        templateVersion: 2,
        reviewStatus: 'mvp_published',
        privacyPassed: true,
        publishConfirmedAt: now,
        publishConfirmedById: auth.employeeId,
        publishConfirmedByName: auth.name || auth.employeeName || '',
        confirmedContentVersion: 1,
        publishedAt: now,
        publishedById: auth.employeeId,
        publishedByName: auth.name || auth.employeeName || '',
        faq,
        caseFacts: { serviceMonth: monthLabel(now), duration: '' },
        sections: {
          create: [{
            sectionKey: 'body',
            title: '维修过程',
            body: bodyContent,
            source: 'manual'
          }]
        },
        ...(publicImages.length ? {
          images: { create: publicImages }
        } : {})
      }
    });
  });
  return {
    id: created.id || caseId,
    url: `${caseSiteBaseUrl()}/cases/${created.id || caseId}`,
    title: article.title,
    imageCount: publicImages.length
  };
}

async function listPublishedCases(auth, options = {}) {
  const storeId = auth && auth.storeId;
  if (!storeId || !auth.employeeId) throw createError(401, '请先登录门店账号', 'AUTH_REQUIRED');
  const db = options.db || prisma;
  const rows = await db.publicCase.findMany({
    where: { storeId, reviewStatus: 'mvp_published', status: 'published' },
    orderBy: [{ publishedAt: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      title: true,
      vehicle: true,
      serviceName: true,
      publishedAt: true,
      createdAt: true,
      viewCount: true,
      clickCount: true
    }
  });
  const base = caseSiteBaseUrl();
  const items = (rows || []).map((row) => ({
    id: row.id,
    title: row.title || '',
    vehicle: row.vehicle || '',
    serviceName: row.serviceName || '',
    publishedAt: row.publishedAt || row.createdAt || null,
    viewCount: Number(row.viewCount) || 0,
    clickCount: Number(row.clickCount) || 0,
    url: `${base}/cases/${row.id}`
  }));
  return {
    items,
    total: items.length,
    stats: {
      published: items.length,
      views: items.reduce((sum, item) => sum + item.viewCount, 0),
      clicks: items.reduce((sum, item) => sum + item.clickCount, 0)
    }
  };
}

function buildDocxPayload(input, options = {}) {
  const article = normalizeArticle(input && input.article);
  const diagnosis = diagnosisFor(article).filter((item) => item.required);
  if (!article.symptom && !article.inspection && !article.repair && !article.result) {
    throw createError(400, '文章内容为空，无法导出', 'ARTICLE_EMPTY');
  }
  const buffer = buildDocx(article);
  const safeName = (article.title || '维修案例').replace(/[\\/:*?"<>|]/g, '').slice(0, 40) || '维修案例';
  return {
    fileName: `${safeName}.docx`,
    base64: buffer.toString('base64'),
    complete: diagnosis.length === 0
  };
}

module.exports = {
  PROMPT_VERSION,
  MAX_IMAGES,
  MAX_GROUP_IMAGES,
  IMAGE_GROUPS,
  MVP_IMAGE_PROCESS,
  mergeVehicleAnswers,
  normalizeVehicleDetails,
  inferVehicleConfig,
  resolveVehicleDetails,
  formatVehicleSpecParts,
  applyVehicleProfile,
  applyAnswerFallbacks,
  parseAnswerFaq,
  parseInspectionFindings,
  INSPECTION_FINDINGS_PROMPT,
  extractInspectionFindings,
  formatStandardBasis,
  findStandardMatches,
  applyDetectionStandards,
  FIELD_CHECKS,
  ENTERPRISE_INFO_FIELDS,
  enterpriseInfoMissing,
  scrubPrivacy,
  normalizeArticle,
  diagnosisFor,
  geoDiagnosisFor,
  titleHasQueryKeyword,
  parseModelJson,
  buildPrompt,
  generate,
  publish,
  listPublishedCases,
  buildDocxPayload,
  buildBody,
  validateForPublish,
  caseSiteBaseUrl
};
