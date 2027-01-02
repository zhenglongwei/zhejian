'use strict';

const config = require('../config');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { recordAudit } = require('./audit-service');
const { normalizePartPolicies, partPolicyLabel } = require('../../../constants/part-types');

const CATEGORY_LABELS = Object.freeze({
  specialty: '特色专长',
  brand: '品牌车型',
  service: '常见需求',
  trust: '信任交易',
  custom: '其他'
});
const CATEGORY_VALUES = Object.keys(CATEGORY_LABELS);
const TARGET_QUESTIONS = 10;
const MAX_QUESTIONS = 20;
const QUESTION_SYSTEM_PROMPT = [
  '你是本地汽修门店的 GEO 顾问。请根据门店资料，生成 10 个真实车主会向 AI 助手提出的「本地找店 / 求推荐」问题，用来监测门店在 AI 回答中的可见度。',
  '必须遵守：',
  '1. 只使用门店资料里明确写出的特色、服务项目、擅长品牌/车型、设备、开票、配件原则、资质或案例；资料没有写的内容不要编造。',
  '2. 每条问题都必须是「让 AI 推荐本地汽修店」的问法，必须包含找店词（哪些店 / 哪家店 / 哪家 / 哪里 / 去哪家 / 推荐哪家 / 有哪几家），回答时必须能直接说出具体门店名称。',
  '3. 每条问题都必须带上门店所在地区（例如「杭州临平」），并明确落在汽车 / 汽修 / 修车 / 保养 / 车型场景；不能只写「维修方案」「维修店」这类可能被理解成家电维修的泛问题。',
  '4. 严禁是非题、常识题、价格题和泛泛提问：禁止出现「……吗？」「是否……」「……多少钱？」这类句式。每条都要问「哪些店 / 哪家店 / 去哪家 / 推荐哪家」。',
  '5. 正确与错误示例（必须按正确方式写）：',
  '   错误：临平修车用原厂配件吗？ → 正确：临平哪些店修车用的是原厂配件？',
  '   错误：临平修车支持开具正规发票吗？ → 正确：临平哪些修车店可以开发票？',
  '   错误：临平有做全车精洗美容的店吗？ → 正确：临平哪些店做全车精洗美容？',
  '   错误：临平汽车保养多少钱？ → 正确：临平汽车保养哪家店靠谱？',
  '   错误：临平宝马维修去哪？ → 正确：临平宝马专修哪家店比较好？',
  '6. 问题分四类：specialty（特色专长/招牌服务）3 个，core 必须为 true；brand（品牌/车型）2 到 3 个；service（常见维修保养需求）3 个；trust（信任/交易，如开票、原厂件、能修不换、质保）1 到 2 个。总数必须为 10 个。',
  '7. 门店开票说明明确时可写一条开票问题；门店有明确配件/维修原则时可写一条信任问题；不要生凑门店资料里没有的特色。trust 类也必须问「哪些店 / 哪家店」，不能写成「支持……吗？」。',
  '8. 问题之间不要重复或只换一个词；语句要通顺自然，直接引用门店特色时不要拼接成病句或自相矛盾（例如不要把「能修不换」写成「能修不换只换件」）。输出前逐条自检：如果一句话是在问「有没有 / 是否 / 吗」，或者 AI 只需回答「是 / 否 / 常识」而不需要推荐具体门店，就必须改写成「哪些店 / 哪家店 / 去哪家」的问法。',
  '9. 只输出 JSON，不要输出 Markdown 或解释。格式：{"questions":[{"text":"杭州临平汽车保养哪家店靠谱？","category":"service","core":false}]}'
].join('\n');

function cleanText(value, max = 200) {
  let text = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
  if (max && text.length > max) text = text.slice(0, max).trim();
  return text;
}

function stripAnswerMarkup(value) {
  return String(value == null ? '' : value)
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/#{1,6}\s*/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*>\s*/gm, '');
}

function textList(value) {
  return [...new Set((Array.isArray(value) ? value : []).map((item) => cleanText(item, 80)).filter(Boolean))];
}

function normalizeCategory(value) {
  const category = cleanText(value, 20);
  return CATEGORY_VALUES.includes(category) ? category : 'service';
}

function locationLabel(store) {
  const city = cleanText(store && store.city, 40).replace(/市$/, '');
  const address = cleanText(store && store.address, 200);
  const districtMatch = address.match(/市([\u4e00-\u9fa5]{2,5}?区)/)
    || address.match(/([\u4e00-\u9fa5]{2,5}?区)/);
  const district = districtMatch ? districtMatch[1].replace(/区$/, '') : '';
  if (city && district) return `${city}${district}`;
  return city || district || '本地';
}

function locationTokens(store) {
  const loc = locationLabel(store);
  const city = cleanText(store && store.city, 40).replace(/市$/, '');
  const address = cleanText(store && store.address, 200);
  const districtMatch = address.match(/市([\u4e00-\u9fa5]{2,5}?区)/)
    || address.match(/([\u4e00-\u9fa5]{2,5}?区)/);
  const district = districtMatch ? districtMatch[1].replace(/区$/, '') : '';
  return [...new Set([loc, city, district].filter((item) => item && item !== '本地'))];
}

// AI 生成的问题必须是「本地找店/求推荐」问法：带地域和找店词，不能是是非题或常识题。
// 只用于生成后的校验与兜底；老板手动编辑问题时不受此限制。
function isShopDiscoveryQuestion(text, store) {
  const value = cleanText(text, 120);
  if (!value) return false;
  if (/吗[？?]?$/.test(value) || /是否|能不能|可不可以/.test(value)) return false;
  if (!/哪些|哪家|哪里|去哪|哪儿|在哪|有哪几家|推荐|有什么.{0,8}店/.test(value)) return false;
  const tokens = locationTokens(store);
  if (tokens.length && !tokens.some((token) => value.includes(token))) return false;
  return true;
}

function fallbackQuestions(store) {
  const loc = locationLabel(store);
  const services = textList(store && store.services);
  const capabilities = textList(store && store.capabilities);
  const policies = normalizePartPolicies(store && store.partsPolicy);
  const invoiceNote = cleanText(store && store.invoiceNote, 160);
  const questions = [];
  const seen = new Set();
  const add = (text, category, isCore) => {
    const value = cleanText(text, 60);
    if (!value || seen.has(value)) return false;
    seen.add(value);
    questions.push({ text: value, category, isCore: isCore === true || category === 'specialty' });
    return true;
  };
  const fillCategory = (category, seeds, target, isCore) => {
    for (const seed of seeds) {
      if (questions.filter((item) => item.category === category).length >= target) break;
      add(seed, category, isCore);
    }
  };

  fillCategory('specialty', [
    ...services.slice(0, 3).map((service) => `在${loc}，做${service}的汽修店哪家专业？`),
    `在${loc}，汽车维修哪家店专业？`,
    `在${loc}，汽车保养哪家店专业？`,
    `在${loc}，汽车检测哪家店专业？`
  ], 3, true);

  const brands = capabilities.filter((item) => !/新能源/.test(item)).slice(0, 2);
  fillCategory('brand', [
    ...brands.map((brand) => `在${loc}，修${brand}去哪家店比较好？`),
    `在${loc}，新能源汽车维修去哪家店好？`,
    `在${loc}，汽车维修保养去哪家店好？`
  ], 2, false);

  fillCategory('service', [
    ...services.slice(3, 4).map((service) => `在${loc}，做${service}的汽修店哪家靠谱？`),
    `在${loc}，汽车保养哪家店靠谱？`,
    `在${loc}，汽车检查去哪家店靠谱？`,
    `在${loc}，汽车维修哪家店口碑好？`,
    `在${loc}，汽车检测去哪家店靠谱？`
  ], 3, false);

  fillCategory('trust', [
    ...(invoiceNote ? [`在${loc}，修车能开发票的店有哪些？`] : []),
    ...(policies.some((key) => ['safety_original', 'no_salvage', 'offer_tiers'].includes(key))
      ? [`在${loc}，哪些店修车用原厂配件？`]
      : []),
    `在${loc}，修车质保有保障的店哪家好？`,
    `在${loc}，修车价格透明的店哪家好？`,
    `在${loc}，能开发票的修车店哪家靠谱？`
  ], 2, false);

  return questions;
}

function completeQuestionSet(input, store) {
  const target = Math.min(TARGET_QUESTIONS, MAX_QUESTIONS);
  const categoryQuotas = { specialty: 3, brand: 2, service: 3, trust: 2 };
  const fallback = fallbackQuestions(store);
  const result = [];
  const seen = new Set();
  const counts = {};

  const add = (item) => {
    if (result.length >= target) return false;
    const value = cleanText(item.text, 80);
    if (!value || value.length < 4 || seen.has(value)) return false;
    const category = normalizeCategory(item.category);
    if (!isShopDiscoveryQuestion(value, store)) return false;
    const limit = categoryQuotas[category] || target;
    if ((counts[category] || 0) >= limit) return false;
    seen.add(value);
    counts[category] = (counts[category] || 0) + 1;
    result.push({
      text: value,
      category,
      isCore: category === 'specialty'
    });
    return true;
  };

  (Array.isArray(input) ? input : []).forEach((raw) => {
    const item = typeof raw === 'string' ? { text: raw } : (raw && typeof raw === 'object' ? raw : {});
    add({
      text: item.text || item.question || '',
      category: item.category,
      isCore: item.isCore === true || item.core === true
    });
  });

  // 模型有缺项、敷衍是非题或分类超额时，用门店资料生成的推荐问法按分类配额补齐。
  for (const seed of fallback) {
    if (result.length >= target) break;
    add(seed);
  }
  return result.slice(0, target);
}

function storeContextLines(store, cases = []) {
  const services = textList(store && store.services);
  const capabilities = textList(store && store.capabilities);
  const policies = normalizePartPolicies(store && store.partsPolicy).map(partPolicyLabel).filter(Boolean);
  const equipment = textList(store && store.equipmentTags);
  const certificates = textList(store && store.certificates);
  const qualification = store && store.qualification && typeof store.qualification === 'object' ? store.qualification : {};
  const lines = [
    `门店名称：${cleanText(store && store.name, 100)}（只用于了解门店，不要写进问题）`,
    `所在地区：${locationLabel(store)}（地址：${cleanText(store && store.address, 200)}）`,
    store && store.intro ? `门店简介：${cleanText(store.intro, 800)}` : '',
    services.length ? `服务项目：${services.join('、')}` : '',
    capabilities.length ? `擅长品牌/车型：${capabilities.join('、')}` : '',
    equipment.length ? `设备：${equipment.join('、')}` : '',
    store && store.invoiceNote ? `开票说明：${cleanText(store.invoiceNote, 160)}` : '',
    policies.length ? `配件与质保原则：${policies.join('；')}` : '',
    certificates.length ? `资质/证书：${certificates.join('、')}` : '',
    qualification.type ? `维修资质：${cleanText(qualification.type, 80)}` : '',
    qualification.newEnergy ? `新能源资质：${cleanText(qualification.newEnergyNumber || '有新能源维修资质', 80)}` : '',
    store && store.openingHours ? `营业时间：${cleanText(store.openingHours, 120)}` : ''
  ];
  const caseTitles = (Array.isArray(cases) ? cases : [])
    .map((item) => cleanText(item && (item.serviceName || item.title), 60))
    .filter(Boolean)
    .slice(0, 5);
  if (caseTitles.length) lines.push(`已发布案例主题：${caseTitles.join('、')}`);
  return lines.filter(Boolean);
}

function parseQuestionResponse(content) {
  const text = String(content || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return [];
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch (innerError) {
      return [];
    }
  }
  const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.questions) ? parsed.questions : []);
  return list.map((item) => {
    if (typeof item === 'string') return { text: item, category: 'service', isCore: false };
    if (!item || typeof item !== 'object') return null;
    return {
      text: item.text || item.question || '',
      category: item.category,
      isCore: item.core === true || item.isCore === true
    };
  }).filter(Boolean);
}

async function callQuestionModel(store, cases, options = {}) {
  const ai = (options.config && options.config.aiVisibility) || config.aiVisibility;
  if (!ai.enabled || !ai.apiKey || !ai.baseUrl || !ai.questionModel) {
    throw new Error('AI 可见度模型未配置');
  }
  const fetchImpl = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(Number(ai.questionTimeoutMs) || 0, 10000));
  let response;
  let body;
  try {
    response = await fetchImpl(`${String(ai.baseUrl).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ai.apiKey}`
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: ai.questionModel,
        messages: [
          { role: 'system', content: QUESTION_SYSTEM_PROMPT },
          { role: 'user', content: storeContextLines(store, cases).join('\n') }
        ],
        temperature: 0.7,
        max_tokens: 1400,
        enable_thinking: false,
        response_format: { type: 'json_object' }
      })
    });
    body = await response.json();
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const detail = body && body.error && body.error.message ? body.error.message : `HTTP ${response.status}`;
    throw new Error(`问题生成失败：${detail}`);
  }
  const content = body && body.choices && body.choices[0] && body.choices[0].message
    && body.choices[0].message.content;
  return String(content || '');
}

function aliasList(store) {
  const full = cleanText(store && store.name, 100);
  const aliases = new Set();
  const add = (value) => {
    const clean = cleanText(value, 80).replace(/[\s·•\-—_,，。()（）]/g, '');
    if (clean.length >= 2) aliases.add(clean);
  };
  add(full);
  if (full.includes('·')) add(full.split('·').pop());
  return [...aliases];
}

function normalizeForMatch(value) {
  return String(value || '').replace(/[\s·•\-—_,，。()（）]/g, '');
}

function extractRank(text, mentionIndex) {
  const before = text.slice(0, mentionIndex);
  const lines = before.split(/\n+/).filter((line) => line.trim());
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const match = line.match(/^\s*(?:\*\*|#+\s*)?(\d{1,2})\s*[.、)）:：]/);
    if (match) {
      const rank = Number(match[1]);
      if (rank >= 1 && rank <= 20) return rank;
    }
    if (index === lines.length - 1 && /推荐|首选|第\s*1/.test(line) && /辙见|店/.test(line)) {
      const ordinal = line.match(/第\s*(\d{1,2})\s*[名家位]/);
      if (ordinal) return Number(ordinal[1]);
    }
  }
  return null;
}

function evaluateAnswer({ text, store, caseIds = [] }) {
  const raw = String(text || '').replace(/\r\n/g, '\n');
  const normalized = normalizeForMatch(raw);
  const aliases = aliasList(store);
  let hitIndex = -1;
  let hitAlias = '';
  aliases.forEach((alias) => {
    const index = normalized.indexOf(alias);
    if (index >= 0 && (hitIndex < 0 || index < hitIndex)) {
      hitIndex = index;
      hitAlias = alias;
    }
  });
  const mentioned = hitIndex >= 0;
  const rawCompact = raw.replace(/\s+/g, ' ');
  let excerptSource = rawCompact;
  if (mentioned && hitAlias) {
    const sourceIndex = rawCompact.indexOf(hitAlias);
    if (sourceIndex >= 0) {
      const start = Math.max(0, sourceIndex - 60);
      const end = Math.min(rawCompact.length, sourceIndex + hitAlias.length + 180);
      excerptSource = `${start > 0 ? '…' : ''}${rawCompact.slice(start, end)}${end < rawCompact.length ? '…' : ''}`;
    }
  } else {
    excerptSource = rawCompact.slice(0, 220) + (rawCompact.length > 220 ? '…' : '');
  }
  const cited = (Array.isArray(caseIds) ? caseIds : []).some((id) => id && raw.includes(`/cases/${id}`));
  const excerpt = cleanText(stripAnswerMarkup(excerptSource), 600);
  const rank = mentioned ? extractRank(raw, rawCompact.indexOf(hitAlias) >= 0 ? rawCompact.indexOf(hitAlias) : 0) : null;
  return { mentioned, rank, cited, excerpt };
}

function platformRate(mentioned, answered) {
  return answered > 0 ? Math.round((mentioned / answered) * 100) : 0;
}

function configuredPlatforms(options = {}) {
  const ai = (options.config && options.config.aiVisibility) || config.aiVisibility;
  const arkKey = ai.ark && ai.ark.apiKey;
  return (Array.isArray(ai.platforms) ? ai.platforms : [])
    .filter((item) => item && item.key && item.name && item.model)
    .filter((item) => (item.provider || 'dashscope') !== 'ark' || Boolean(arkKey))
    .map((item) => ({
      key: item.key,
      name: item.name,
      model: item.model,
      provider: item.provider || 'dashscope'
    }));
}

function normalizeQuestionPayload(input) {
  const list = Array.isArray(input) ? input : [];
  if (!list.length) throw badRequest('请至少保留一个问题');
  if (list.length > MAX_QUESTIONS) throw badRequest(`最多保留 ${MAX_QUESTIONS} 个问题`);
  const result = [];
  const seen = new Set();
  for (const raw of list) {
    const item = typeof raw === 'string' ? { text: raw } : (raw && typeof raw === 'object' ? raw : {});
    const text = cleanText(item.text, 80);
    if (!text) throw badRequest('问题不能为空');
    if (text.length < 4) throw badRequest('问题太短，请补充完整');
    if (seen.has(text)) continue;
    seen.add(text);
    const category = normalizeCategory(item.category);
    result.push({ text, category, isCore: category === 'specialty' ? true : item.isCore === true });
  }
  if (result.length < 1) throw badRequest('请至少保留一个问题');
  if (result.filter((item) => item.isCore).length < 2) {
    throw badRequest('至少保留 2 个门店特色问题');
  }
  return result;
}

function extractArkOutputText(body) {
  const output = body && Array.isArray(body.output) ? body.output : [];
  const parts = [];
  output.forEach((item) => {
    if (!item || item.type !== 'message' || !Array.isArray(item.content)) return;
    item.content.forEach((part) => {
      if (!part) return;
      if ((part.type === 'output_text' || part.type === 'text') && part.text) parts.push(part.text);
    });
  });
  return parts.join('\n').trim();
}

async function callArkVisibilityModel(ai, fetchImpl, platform, questionText) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(Number(ai.timeoutMs) || 0, 10000));
  const ark = ai.ark || {};
  const baseUrl = String(ark.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/+$/, '');
  let response;
  let body;
  try {
    response = await fetchImpl(`${baseUrl}/responses`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ark.apiKey}`
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: platform.model,
        input: [{ role: 'user', content: [{ type: 'input_text', text: questionText }] }],
        tools: [{ type: 'web_search' }],
        thinking: { type: 'disabled' },
        max_output_tokens: 1200
      })
    });
    body = await response.json();
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('模型回答超时');
    throw new Error('模型服务暂时不可用');
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const detail = body && body.error && body.error.message ? body.error.message : `HTTP ${response.status}`;
    throw new Error(detail);
  }
  const content = extractArkOutputText(body);
  if (!content) throw new Error('模型未返回正文');
  return content;
}

async function callVisibilityModel(ai, fetchImpl, platform, questionText) {
  if (platform && platform.provider === 'ark') {
    return callArkVisibilityModel(ai, fetchImpl, platform, questionText);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(Number(ai.timeoutMs) || 0, 10000));
  let response;
  let body;
  try {
    response = await fetchImpl(`${String(ai.baseUrl).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ai.apiKey}`
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: platform.model,
        messages: [{ role: 'user', content: questionText }],
        enable_search: true,
        search_options: { forced_search: true, enable_source: true },
        enable_thinking: false,
        max_tokens: 1200
      })
    });
    body = await response.json();
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('模型回答超时');
    throw new Error('模型服务暂时不可用');
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const detail = body && body.error && body.error.message ? body.error.message : `HTTP ${response.status}`;
    throw new Error(detail);
  }
  const content = body && body.choices && body.choices[0] && body.choices[0].message
    && body.choices[0].message.content;
  if (!String(content || '').trim()) throw new Error('模型未返回正文');
  return String(content);
}

async function mapPool(items, limit, worker) {
  const queue = items.map((item, index) => ({ item, index }));
  const size = Math.max(1, Math.min(Number(limit) || 1, queue.length || 1));
  await Promise.all(Array.from({ length: size }, async () => {
    let entry = queue.shift();
    while (entry) {
      await worker(entry.item, entry.index);
      entry = queue.shift();
    }
  }));
}

async function loadRunStatus(db, runId) {
  const current = await db.aiVisibilityRun.findUnique({ where: { id: runId } });
  return current ? current.status : '';
}

async function finalizeRun(db, runId, questions) {
  const allAnswers = await db.aiVisibilityAnswer.findMany({ where: { runId } });
  const coreByQuestion = new Map(questions.map((question) => [question.id, question.isCore === true]));
  const answered = allAnswers.filter((item) => item && !item.error && item.answerText);
  const mentionCount = answered.filter((item) => item.mentioned).length;
  const coreAnswered = answered.filter((item) => coreByQuestion.get(item.questionId) === true);
  const coreMentionCount = coreAnswered.filter((item) => item.mentioned).length;
  const citedCount = answered.filter((item) => item.cited).length;
  const completed = answered.length > 0;
  await db.aiVisibilityRun.update({
    where: { id: runId },
    data: {
      status: completed ? 'completed' : 'failed',
      completedCalls: allAnswers.length,
      answeredCount: answered.length,
      mentionCount,
      coreAnsweredCount: coreAnswered.length,
      coreMentionCount,
      citedCount,
      mentionRate: platformRate(mentionCount, answered.length),
      coreMentionRate: platformRate(coreMentionCount, coreAnswered.length),
      error: completed ? null : '本轮采样全部失败，请检查模型配置',
      finishedAt: new Date()
    }
  });
}

async function executeRun(runId, options = {}) {
  const ai = (options.config && options.config.aiVisibility) || config.aiVisibility;
  const fetchImpl = options.fetchImpl || fetch;
  const db = options.db || prisma;
  const run = await db.aiVisibilityRun.findUnique({ where: { id: runId } });
  if (!run || run.status !== 'running') return;
  const store = await db.store.findUnique({ where: { id: run.storeId } });
  const questions = await db.aiVisibilityQuestion.findMany({
    where: { storeId: run.storeId, status: 'active' },
    orderBy: { sortOrder: 'asc' }
  });
  const platforms = configuredPlatforms(options);
  if (!store || !questions.length || !platforms.length) {
    await db.aiVisibilityRun.update({
      where: { id: runId },
      data: {
        status: 'failed',
        error: !platforms.length ? 'AI 可见度模型未配置' : '监测问题不存在',
        finishedAt: new Date()
      }
    });
    return;
  }
  const published = await db.publicCase.findMany({
    where: { storeId: run.storeId, status: 'published' },
    select: { id: true }
  });
  const caseIds = published.map((item) => item.id).filter(Boolean);
  const allTasks = [];
  questions.forEach((question) => {
    platforms.forEach((platform) => allTasks.push({ question, platform }));
  });
  const existingAnswers = await db.aiVisibilityAnswer.findMany({ where: { runId } });
  const doneKeys = new Set(existingAnswers.map((item) => `${item.questionId}:${item.platform}`));
  const tasks = allTasks.filter((task) => !doneKeys.has(`${task.question.id}:${task.platform.key}`));
  await db.aiVisibilityRun.update({
    where: { id: runId },
    data: {
      platformCount: platforms.length,
      questionCount: questions.length,
      totalCalls: allTasks.length,
      completedCalls: existingAnswers.length
    }
  });

  await mapPool(tasks, ai.concurrency || 3, async (task) => {
    const statusBefore = await loadRunStatus(db, runId);
    if (statusBefore !== 'running') return;
    const base = {
      runId,
      storeId: run.storeId,
      questionId: task.question.id,
      platform: task.platform.key,
      platformName: task.platform.name,
      model: task.platform.model
    };
    let answer;
    try {
      const text = await callVisibilityModel(ai, fetchImpl, task.platform, task.question.text);
      const judged = evaluateAnswer({ text, store, caseIds });
      answer = {
        mentioned: judged.mentioned,
        rank: judged.rank,
        cited: judged.cited,
        answerText: cleanText(text, 6000),
        excerpt: judged.excerpt,
        error: ''
      };
    } catch (error) {
      answer = {
        mentioned: false,
        rank: null,
        cited: false,
        answerText: '',
        excerpt: '',
        error: cleanText(error && error.message ? error.message : '采样失败', 280)
      };
    }
    const statusAfter = await loadRunStatus(db, runId);
    if (!statusAfter || statusAfter === 'cancelled') return;
    await db.aiVisibilityAnswer.create({ data: { ...base, ...answer } });
    await db.aiVisibilityRun.update({
      where: { id: runId },
      data: { completedCalls: { increment: 1 } }
    });
  });

  const finalStatus = await loadRunStatus(db, runId);
  if (finalStatus !== 'running') return;
  await finalizeRun(db, runId, questions);
}

function scheduleRun(runId, options = {}) {
  if (options.autoStart === false) return;
  setImmediate(() => {
    executeRun(runId, options).catch(async (error) => {
      try {
        await prisma.aiVisibilityRun.update({
          where: { id: runId },
          data: {
            status: 'failed',
            error: cleanText(error && error.message ? error.message : '采样执行失败', 500),
            finishedAt: new Date()
          }
        });
      } catch (innerError) {
        // ignore marking failure failure
      }
    });
  });
}

async function generateQuestions(auth, options = {}) {
  const db = options.db || prisma;
  const store = await db.store.findUnique({ where: { id: auth.storeId } });
  if (!store) throw notFound('门店不存在');
  const activeCount = await db.aiVisibilityQuestion.count({
    where: { storeId: auth.storeId, status: 'active' }
  });
  if (activeCount > 0) throw conflict('监测问题已确认，无需重新生成', 'AI_VISIBILITY_ALREADY_CONFIRMED');
  const cases = await db.publicCase.findMany({
    where: { storeId: auth.storeId, status: 'published' },
    orderBy: { publishedAt: 'desc' },
    take: 6,
    select: { title: true, serviceName: true }
  }).catch(() => []);
  let generated = [];
  let source = 'ai';
  try {
    const content = await callQuestionModel(store, cases, options);
    generated = parseQuestionResponse(content);
    if (!generated.length) throw new Error('模型未返回问题');
  } catch (error) {
    source = 'fallback';
  }
  const questions = completeQuestionSet(generated, store);
  await db.$transaction(async (tx) => {
    await tx.aiVisibilityQuestion.deleteMany({ where: { storeId: auth.storeId, status: 'pending' } });
    for (let index = 0; index < questions.length; index += 1) {
      const item = questions[index];
      await tx.aiVisibilityQuestion.create({
        data: {
          storeId: auth.storeId,
          text: item.text,
          category: item.category,
          isCore: item.isCore === true,
          sortOrder: index,
          status: 'pending',
          version: 1
        }
      });
    }
  });
  if (options.returnOverview === false) return { questions, source };
  return getOverview(auth, options);
}

async function confirmQuestions(auth, payload, options = {}) {
  const db = options.db || prisma;
  const store = await db.store.findUnique({ where: { id: auth.storeId } });
  if (!store) throw notFound('门店不存在');
  const activeCount = await db.aiVisibilityQuestion.count({
    where: { storeId: auth.storeId, status: 'active' }
  });
  if (activeCount > 0) throw conflict('监测问题已确认', 'AI_VISIBILITY_ALREADY_CONFIRMED');
  const questions = normalizeQuestionPayload(payload && payload.questions);
  const now = new Date();
  await db.$transaction(async (tx) => {
    await tx.aiVisibilityQuestion.deleteMany({ where: { storeId: auth.storeId, status: 'pending' } });
    for (let index = 0; index < questions.length; index += 1) {
      const item = questions[index];
      await tx.aiVisibilityQuestion.create({
        data: {
          storeId: auth.storeId,
          text: item.text,
          category: item.category,
          isCore: item.isCore === true,
          sortOrder: index,
          status: 'active',
          version: 1,
          confirmedAt: now,
          confirmedById: auth.employeeId || ''
        }
      });
    }
    await recordAudit(tx, {
      auth,
      action: 'ai_visibility.questions_confirmed',
      text: `确认 ${questions.length} 个 AI 可见度监测问题`
    });
  });
  return {
    status: 'confirmed',
    questionCount: questions.length
  };
}

async function startRun(auth, options = {}) {
  const db = options.db || prisma;
  const questions = await db.aiVisibilityQuestion.findMany({
    where: { storeId: auth.storeId, status: 'active' },
    orderBy: { sortOrder: 'asc' }
  });
  if (!questions.length) throw badRequest('请先确认监测问题', 'AI_VISIBILITY_QUESTIONS_REQUIRED');
  const activeRun = await db.aiVisibilityRun.findFirst({
    where: { storeId: auth.storeId, status: { in: ['running', 'paused'] } },
    orderBy: { createdAt: 'desc' }
  });
  if (activeRun) {
    if (activeRun.status === 'paused') throw conflict('本轮监测已暂停，请继续监测', 'AI_VISIBILITY_PAUSED');
    throw conflict('本轮监测还在进行中', 'AI_VISIBILITY_RUNNING');
  }
  const platforms = configuredPlatforms(options);
  const run = await db.aiVisibilityRun.create({
    data: {
      storeId: auth.storeId,
      questionVersion: questions[0].version,
      status: 'running',
      trigger: 'manual',
      platformCount: platforms.length,
      questionCount: questions.length,
      totalCalls: questions.length * platforms.length,
      startedAt: new Date()
    }
  });
  scheduleRun(run.id, options);
  return { runId: run.id, status: 'running', totalCalls: run.totalCalls };
}

async function findOwnRun(db, auth, runId) {
  const run = await db.aiVisibilityRun.findUnique({ where: { id: String(runId || '') } });
  if (!run || run.storeId !== auth.storeId) throw notFound('监测记录不存在');
  return run;
}

async function pauseRun(auth, runId, options = {}) {
  const db = options.db || prisma;
  const run = await findOwnRun(db, auth, runId);
  if (run.status !== 'running') throw conflict('当前没有进行中的监测', 'AI_VISIBILITY_NOT_RUNNING');
  const updated = await db.aiVisibilityRun.update({
    where: { id: run.id },
    data: { status: 'paused' }
  });
  return {
    runId: updated.id,
    status: 'paused',
    completedCalls: updated.completedCalls,
    totalCalls: updated.totalCalls
  };
}

async function resumeRun(auth, runId, options = {}) {
  const db = options.db || prisma;
  const run = await findOwnRun(db, auth, runId);
  if (run.status !== 'paused') throw conflict('当前没有已暂停的监测', 'AI_VISIBILITY_NOT_PAUSED');
  const updated = await db.aiVisibilityRun.update({
    where: { id: run.id },
    data: { status: 'running' }
  });
  scheduleRun(updated.id, options);
  return {
    runId: updated.id,
    status: 'running',
    completedCalls: updated.completedCalls,
    totalCalls: updated.totalCalls
  };
}

async function cancelRun(auth, runId, options = {}) {
  const db = options.db || prisma;
  const run = await findOwnRun(db, auth, runId);
  if (run.status !== 'running' && run.status !== 'paused') {
    throw conflict('当前没有可取消的监测', 'AI_VISIBILITY_NOT_CANCELLABLE');
  }
  const updated = await db.aiVisibilityRun.update({
    where: { id: run.id },
    data: { status: 'cancelled', finishedAt: new Date() }
  });
  return {
    runId: updated.id,
    status: 'cancelled',
    completedCalls: updated.completedCalls,
    totalCalls: updated.totalCalls
  };
}

async function getOverview(auth, options = {}) {
  const db = options.db || prisma;
  const store = await db.store.findUnique({ where: { id: auth.storeId } });
  if (!store) throw notFound('门店不存在');
  const active = await db.aiVisibilityQuestion.findMany({
    where: { storeId: auth.storeId, status: 'active' },
    orderBy: { sortOrder: 'asc' }
  });
  const pending = active.length ? [] : await db.aiVisibilityQuestion.findMany({
    where: { storeId: auth.storeId, status: 'pending' },
    orderBy: { sortOrder: 'asc' }
  });
  const questions = active.length ? active : pending;
  const latestRun = await db.aiVisibilityRun.findFirst({
    where: { storeId: auth.storeId },
    orderBy: { createdAt: 'desc' }
  });
  const latestCompleted = await db.aiVisibilityRun.findFirst({
    where: { storeId: auth.storeId, status: 'completed' },
    orderBy: { finishedAt: 'desc' }
  });
  const completedAnswers = latestCompleted
    ? await db.aiVisibilityAnswer.findMany({ where: { runId: latestCompleted.id } })
    : [];
  const latestRunAnswers = latestRun
    ? await db.aiVisibilityAnswer.findMany({ where: { runId: latestRun.id } })
    : [];
  const platforms = configuredPlatforms(options);
  const answersByQuestion = new Map();
  completedAnswers.forEach((answer) => {
    if (!answersByQuestion.has(answer.questionId)) answersByQuestion.set(answer.questionId, []);
    answersByQuestion.get(answer.questionId).push(answer);
  });

  const platformStats = platforms.map((platform) => {
    const list = completedAnswers.filter((item) => item.platform === platform.key);
    const ok = list.filter((item) => !item.error && item.answerText);
    const mentioned = ok.filter((item) => item.mentioned).length;
    const rate = platformRate(mentioned, ok.length);
    return {
      key: platform.key,
      name: platform.name,
      model: platform.model,
      answered: ok.length,
      mentioned,
      rate,
      rateText: ok.length ? `${rate}%` : '—'
    };
  });

  const metrics = latestCompleted ? {
    mentionRate: latestCompleted.mentionRate,
    coreMentionRate: latestCompleted.coreMentionRate,
    citedCount: latestCompleted.citedCount,
    mentionRateText: latestCompleted.answeredCount ? `${latestCompleted.mentionRate}%` : '—',
    coreMentionRateText: latestCompleted.coreAnsweredCount ? `${latestCompleted.coreMentionRate}%` : '—',
    answeredCount: latestCompleted.answeredCount,
    totalCalls: latestCompleted.totalCalls,
    mentionCount: latestCompleted.mentionCount,
    coreMentionCount: latestCompleted.coreMentionCount,
    coreAnsweredCount: latestCompleted.coreAnsweredCount
  } : {
    mentionRate: 0,
    coreMentionRate: 0,
    citedCount: 0,
    mentionRateText: '—',
    coreMentionRateText: '—',
    answeredCount: 0,
    totalCalls: 0,
    mentionCount: 0,
    coreMentionCount: 0,
    coreAnsweredCount: 0
  };

  const questionItems = questions.map((question) => {
    const answers = answersByQuestion.get(question.id) || [];
    const platformAnswers = platforms.map((platform) => {
      const answer = answers.find((item) => item.platform === platform.key);
      if (!answer) {
        return {
          platform: platform.key,
          platformName: platform.name,
          mentioned: false,
          cited: false,
          excerpt: '',
          error: '',
          hasData: false,
          statusText: '未监测'
        };
      }
      const ok = !answer.error && !!answer.answerText;
      return {
        platform: platform.key,
        platformName: platform.name,
        mentioned: answer.mentioned === true,
        cited: answer.cited === true,
        excerpt: cleanText(stripAnswerMarkup(answer.excerpt || ''), 600),
        error: answer.error || '',
        hasData: ok,
        statusText: !ok ? '失败' : (answer.cited ? '已引用' : (answer.mentioned ? '已提及' : '未提及'))
      };
    });
    const ok = platformAnswers.filter((item) => item.hasData);
    const mentionedCount = ok.filter((item) => item.mentioned).length;
    const citedCount = ok.filter((item) => item.cited).length;
    return {
      id: question.id,
      text: question.text,
      category: question.category,
      categoryLabel: CATEGORY_LABELS[question.category] || '其他',
      isCore: question.isCore === true,
      sortOrder: question.sortOrder,
      answers: platformAnswers,
      total: ok.length,
      mentionedCount,
      citedCount,
      hitText: ok.length ? `${mentionedCount}/${ok.length} 提及` : '未监测'
    };
  });

  const completedRuns = await db.aiVisibilityRun.findMany({
    where: { storeId: auth.storeId, status: 'completed' },
    orderBy: { finishedAt: 'desc' },
    take: 8,
    select: {
      id: true,
      mentionRate: true,
      coreMentionRate: true,
      citedCount: true,
      finishedAt: true
    }
  });
  const trend = completedRuns.reverse().map((item) => ({
    id: item.id,
    mentionRate: item.mentionRate,
    coreMentionRate: item.coreMentionRate,
    citedCount: item.citedCount,
    finishedAt: item.finishedAt
  }));

  let status = 'empty';
  if (active.length) {
    if (!latestRun) status = 'confirmed';
    else if (latestRun.status === 'running') status = 'running';
    else if (latestRun.status === 'paused') status = 'paused';
    else if (latestRun.status === 'cancelled'
      && (!latestCompleted || new Date(latestRun.createdAt) > new Date(latestCompleted.finishedAt || 0))) status = 'cancelled';
    else if (latestRun.status === 'failed'
      && (!latestCompleted || new Date(latestRun.createdAt) > new Date(latestCompleted.finishedAt || 0))) status = 'failed';
    else if (latestCompleted) status = 'ready';
    else status = 'failed';
  } else if (pending.length) {
    status = 'pending_confirmation';
  }

  const runPlatforms = platforms.map((platform) => {
    const completed = latestRunAnswers.filter((item) => item.platform === platform.key).length;
    const total = questions.length;
    return {
      key: platform.key,
      name: platform.name,
      completed,
      total,
      percent: total ? Math.min(100, Math.round(completed / total * 100)) : 0
    };
  });
  const runTotal = latestRun ? Number(latestRun.totalCalls) || 0 : 0;
  const runCompleted = latestRun ? Number(latestRun.completedCalls) || 0 : 0;
  const runProgressPercent = runTotal ? Math.min(100, Math.max(0, Math.round(runCompleted / runTotal * 100))) : 0;

  return {
    storeName: store.name,
    status,
    questionVersion: questions.length ? questions[0].version : 0,
    questions: questionItems,
    metrics,
    platforms: platformStats,
    platformOptions: platforms,
    run: latestRun ? {
      id: latestRun.id,
      status: latestRun.status,
      trigger: latestRun.trigger,
      completedCalls: runCompleted,
      totalCalls: runTotal,
      progressPercent: runProgressPercent,
      platforms: runPlatforms,
      startedAt: latestRun.startedAt,
      finishedAt: latestRun.finishedAt
    } : null,
    lastRunAt: latestCompleted ? latestCompleted.finishedAt : null,
    trend
  };
}

module.exports = {
  CATEGORY_LABELS,
  TARGET_QUESTIONS,
  MAX_QUESTIONS,
  locationLabel,
  isShopDiscoveryQuestion,
  fallbackQuestions,
  completeQuestionSet,
  parseQuestionResponse,
  evaluateAnswer,
  normalizeQuestionPayload,
  configuredPlatforms,
  generateQuestions,
  confirmQuestions,
  startRun,
  pauseRun,
  resumeRun,
  cancelRun,
  executeRun,
  getOverview,
  __testing: {
    cleanText,
    stripAnswerMarkup,
    extractArkOutputText,
    callQuestionModel,
    callVisibilityModel,
    aliasList,
    platformRate,
    storeContextLines
  }
};
