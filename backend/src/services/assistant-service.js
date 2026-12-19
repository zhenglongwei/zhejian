const crypto = require('node:crypto');
const config = require('../config');
const prisma = require('../lib/prisma');
const { badRequest, notFound } = require('../lib/http-error');
const { VIN_RE, isValidVin, normalizeVin } = require('../domain/vin');
const storage = require('./storage-service');
const vehicleOcr = require('./vehicle-ocr.service');
const vinDecode = require('./vin-decode-service');
const orderService = require('./order-service');
const vehicleArchive = require('./vehicle-archive-service');
const { recordAudit } = require('./audit-service');

const NODE_LABELS = {
  precheck: '预检',
  work: '施工',
  quality: '质检',
  completion: '竣工',
  delivery: '交车',
  case: '案例'
};

// 第一阶段只开放预检节点；其余节点的结构化草稿留到第二阶段。
const OPEN_NODES = new Set(['precheck']);
const MAX_ITEMS = 40;
const MAX_DETAILS = 12;
const MAX_LOAD = 60;
// 上下文只带同一节点最近几条对话的短摘要：既能听懂指代，又不把整段历史重复送进模型。
const HISTORY_TURNS = 6;
const HISTORY_TEXT = 80;
const CONFIDENCE_LEVELS = ['high', 'medium', 'low'];
const RESULT_LABELS = { normal: '正常', abnormal: '异常', unchecked: '未检查', na: '不适用' };
const NOTICE_UNAVAILABLE = 'AI 暂不可用，请手工填写';
const NOTICE_NOT_OPEN = '该节点的 AI 草稿将在下一阶段开放，请先手工填写';

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function confidenceOf(value) {
  const text = String(value || '').trim().toLowerCase();
  return CONFIDENCE_LEVELS.includes(text) ? text : 'medium';
}

// 来源编号：1..N 是照片序号，0 表示依据店员文字。
function sourceIndexOf(value, imageCount) {
  const index = Number(value);
  if (!Number.isInteger(index) || index < 0 || index > imageCount) return 0;
  return index;
}

function fieldDraft(raw, imageCount, normalize) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { value: raw };
  const value = normalize(source.value);
  if (!value) return null;
  return {
    value,
    confidence: confidenceOf(source.confidence),
    sourceIndex: sourceIndexOf(source.sourceIndex, imageCount)
  };
}

function normalizePlate(value) {
  return vehicleOcr.extractPlate({ plate: value });
}

function normalizeVinField(value) {
  const vin = vehicleOcr.normalizeVin(value);
  return VIN_RE.test(vin) ? vin : '';
}

function normalizeOwnerName(value) {
  return vehicleOcr.extractOwnerName({ owner: value });
}

function normalizeMileage(value) {
  const text = cleanText(value, 40).replace(/,/g, '');
  const match = text.match(/\d+(\.\d+)?/);
  if (!match) return '';
  if (/^\d+(\.\d+)?$/.test(text)) return `${match[0]} km`;
  if (/(km|公里|千米)/i.test(text)) return text;
  return `${match[0]} km`;
}

function normalizeFuelLevel(value) {
  return cleanText(value, 30);
}

function extractJson(content) {
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch (error) {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (parseError) {
      return null;
    }
  }
}

// 清单名称比对时去掉括号里的标注和空格：模型偶尔会把「（安全项）」一起抄回来。
function normalizeItemName(value) {
  return cleanText(value, 100).replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, '');
}

function firstSentence(text, max) {
  const value = cleanText(text, 300);
  const end = value.search(/[。！？；]/);
  const cut = end > 0 ? value.slice(0, end + 1) : value;
  return cut.length > max ? `${cut.slice(0, max)}…` : cut;
}

function splitSentences(text) {
  return String(text || '')
    .split(/[。！？；;!?\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function normalizeDetails(raw) {
  const details = [];
  (Array.isArray(raw) ? raw : []).slice(0, MAX_DETAILS).forEach((entry) => {
    if (!entry || typeof entry !== 'object') return;
    const text = cleanText(entry.text, 80);
    if (!text) return;
    details.push({ label: cleanText(entry.label, 20), text });
  });
  return details;
}

// 回复按部位或问题分段：模型给了 details 就直接用；没给就把长段落拆成短句，避免一大段文字。
function segmentReply(reply, rawDetails) {
  const text = cleanText(reply, 300);
  const details = normalizeDetails(rawDetails);
  if (details.length) return { reply: firstSentence(text, 60), details };
  const sentences = splitSentences(text);
  if (sentences.length <= 1) return { reply: text, details: [] };
  return {
    reply: firstSentence(text, 60),
    details: sentences.slice(1, MAX_DETAILS + 1).map((sentence) => ({ label: '', text: cleanText(sentence, 80) }))
  };
}

function buildHistory(rows) {
  return (rows || []).slice(-HISTORY_TURNS).map((row) => ({
    role: row.role === 'ai' ? 'assistant' : 'user',
    text: row.role === 'ai' ? firstSentence(row.text, HISTORY_TEXT) : (cleanText(row.text, HISTORY_TEXT) || '（只发了照片）')
  }));
}

function newMessageId() {
  return `m_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function emptyResult(node, notice) {
  return {
    node,
    nodeLabel: NODE_LABELS[node] || '',
    aiUsed: false,
    applicable: false,
    model: '',
    notice,
    reply: '',
    details: [],
    vehicle: {},
    decoded: null,
    checked: [],
    pending: []
  };
}

function resolveImages(payload, storeId) {
  const seen = new Set();
  return (payload.images || []).map((entry) => {
    const url = String(entry.url || '').trim();
    if (!storage.isManagedKey(url)) throw badRequest('请先上传照片，再让 AI 识别');
    const key = storage.keyFromUrl(url);
    // 签名同时校验图片属于本店，且证件图片不能进入识别通道。
    storage.signDownloadUrl(key, storeId);
    if (seen.has(key)) throw badRequest('同一张照片不能重复提交');
    seen.add(key);
    return { key, url };
  });
}

function normalizeContextItems(context) {
  const seen = new Set();
  const items = [];
  (((context || {}).items) || []).forEach((raw) => {
    const name = cleanText(raw && raw.name, 100);
    if (!name || seen.has(name)) return;
    seen.add(name);
    items.push({
      name,
      result: cleanText(raw && raw.result, 20),
      safety: !!(raw && raw.safety)
    });
  });
  return items;
}

function factsOf(order) {
  const vehicle = (order && order.vehicle) || {};
  const mileage = Number(order && order.intakeMileage);
  return {
    plate: cleanText(order && order.plateNumber, 20),
    vin: cleanText(vehicle.vin, 40),
    brand: cleanText(vehicle.brand, 40),
    model: cleanText(vehicle.model, 80),
    mileage: Number.isFinite(mileage) && mileage > 0 ? `${mileage} km` : '',
    fuelLevel: cleanText(order && order.fuelLevel, 30)
  };
}

function buildPrompt({ text, imageCount, facts, items, history, archive }) {
  const factText = [
    facts.plate ? `车牌 ${facts.plate}` : '',
    facts.vin ? `车架号 ${facts.vin}` : '',
    [facts.brand, facts.model].filter(Boolean).join(' ') ? `车型 ${[facts.brand, facts.model].filter(Boolean).join(' ')}` : '',
    facts.mileage ? `里程 ${facts.mileage}` : '',
    facts.fuelLevel ? `油量 ${facts.fuelLevel}` : ''
  ].filter(Boolean).join('；');
  // 已记录的项目不会再被覆盖，写进提示词只是白花钱，所以只列还没记录的项目。
  const openItems = items.filter((item) => !item.result);
  const itemText = openItems.map((item) => item.name).join('；');
  const safetyText = openItems.filter((item) => item.safety).map((item) => item.name).join('、');
  const historyText = (history || [])
    .map((turn) => `${turn.role === 'assistant' ? '助手' : '店员'}：${cleanText(turn.text, HISTORY_TEXT)}`)
    .join('\n');

  return [
    `你是汽车维修门店的接车与预检记录助手，正在和店员对话。店员这次发来 ${imageCount} 张现场照片（编号 1 到 ${imageCount}）${text ? '，并写了一段文字' : ''}。`,
    '请只依据照片中直接可见的内容和店员文字，输出结构化草稿，帮助店员减少手工录入。',
    '要求：',
    '1. 只写看得见的内容；看不清、拿不准的字段一律留空字符串，不要猜测，不要凭常识补全。',
    '2. plate 是车牌号码；vin 是 17 位车辆识别代号，逐字抄录，注意区分 0/O、1/I、5/S、8/B、2/Z；mileage 是仪表总里程；fuelLevel 是油量或电量（如「半箱油」「1/4」「60%」）；ownerName 是行驶证上的所有人。',
    '3. items 只写照片或店员文字能直接对应的检查项，name 必须与下方「待检查清单」中的名称完全一致；只是相邻部位、无法确定对应哪一项的不要写；清单之外的发现不要编造名称，直接不写。',
    '4. result 只能是 normal 或 abnormal；bodyPart 写照片中可见的具体位置；note 先写可见情况，再用分号写一条保守的处理建议（如建议进一步检查、清洁、紧固、更换或复查）；不判断故障原因，不下安全结论，不写价格。',
    '5. 每个字段和检查项都要给 confidence（high/medium/low）与 sourceIndex（依据的照片编号，从 1 开始；依据店员文字写 0）。',
    '6. 先判断这批照片和文字与本次修车流程（接车、预检、施工、质检、竣工、交车）是否有关：无关时 applicable 填 false，reply 直接告诉店员与修车流程无关、不会应用到页面，其余字段全部留空；有关时 applicable 填 true。',
    '7. reply 只写一句结论（不超过 40 字；需要点明历史时不超过 60 字），只说这次从照片里读到了什么，不要写成一大段；不要提醒缺什么——没拍到车牌、看不到车架号、还差哪些检查项都不用写，缺失项由页面在提交时校验。details 只列照片里确实看到并能确定的内容，按部位或问题逐条写，label 写部位或项目（如「车架号」「右前轮胎」），text 写这一条的情况（不超过 40 字），一条只说一件事；看不清或照片里没有的一律不写。',
    '只输出 JSON：{"applicable":true,"reply":"","details":[{"label":"","text":""}],"vehicle":{"plate":{"value":"","confidence":"","sourceIndex":0},"vin":{"value":"","confidence":"","sourceIndex":0},"ownerName":{"value":"","confidence":"","sourceIndex":0},"mileage":{"value":"","confidence":"","sourceIndex":0},"fuelLevel":{"value":"","confidence":"","sourceIndex":0}},"items":[{"name":"","result":"normal","bodyPart":"","note":"","confidence":"","sourceIndex":1}]}',
    '8. 档案是这台车以前的进店记录，只作参考：本次结论必须以本次照片和文字为准，不要把历史异常当成本次发现，也不要因为历史去改 vehicle 和 items。店员提到「上次／以前／之前」，或本次内容与历史明显相关时，reply 里必须用一句话点明档案里的相关记录（日期、里程、发现或更换的项目），档案里没有相关记录就直说没有；不相关就不要提历史。',
    `本单已有事实（仅供对照，不要复述）：${factText || '暂无'}`,
    `待检查清单（只列还没记录的项目）：${itemText || '暂无'}`,
    safetyText ? `其中安全项：${safetyText}` : '',
    historyText ? `之前的对话（同一节点，仅供理解指代，不要复述）：\n${historyText}` : '',
    archive ? `这台车的历史档案（门店记录，仅供参考）：\n${archive}` : '',
    `店员这次说的话：${text || '无'}`
  ].filter(Boolean).join('\n');
}

async function requestVision(images, prompt, options = {}) {
  const vision = options.config || config.assistant;
  const fetchImpl = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), vision.timeoutMs || 90000);
  try {
    const response = await fetchImpl(`${vision.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vision.apiKey}`
      },
      body: JSON.stringify({
        model: vision.model,
        temperature: 0,
        enable_thinking: false,
        max_tokens: 2000,
        response_format: { type: 'json_object' },
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            ...images.map((image) => ({
              type: 'image_url',
              image_url: { url: `data:${image.contentType || 'image/jpeg'};base64,${image.buffer.toString('base64')}` }
            }))
          ]
        }]
      }),
      signal: controller.signal
    });
    if (!response.ok) {
      console.warn('[assistant] vision provider HTTP', response.status);
      return null;
    }
    const body = await response.json();
    return (body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content) || '';
  } catch (error) {
    console.warn('[assistant] vision request failed', error.name === 'AbortError' ? 'TIMEOUT' : 'UNAVAILABLE');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function buildDraft(parsed, context) {
  const { auth, order, items, imageCount, options } = context;
  const { reply, details } = segmentReply(parsed && parsed.reply, parsed && parsed.details);
  // 模型明确判定与修车流程无关时，不产出任何草稿，只在对话里说明。
  if (parsed && parsed.applicable === false) {
    return {
      applicable: false,
      reply,
      details,
      vehicle: {},
      decoded: null,
      checked: [],
      pending: [],
      notice: ''
    };
  }
  const rawVehicle = (parsed && parsed.vehicle) || {};
  const vehicle = {};
  const plate = fieldDraft(rawVehicle.plate, imageCount, normalizePlate);
  const vin = fieldDraft(rawVehicle.vin, imageCount, normalizeVinField);
  const ownerName = fieldDraft(rawVehicle.ownerName, imageCount, normalizeOwnerName);
  const mileage = fieldDraft(rawVehicle.mileage, imageCount, normalizeMileage);
  const fuelLevel = fieldDraft(rawVehicle.fuelLevel, imageCount, normalizeFuelLevel);
  if (plate) vehicle.plate = plate;
  if (vin) vehicle.vin = vin;
  if (ownerName) vehicle.ownerName = ownerName;
  if (mileage) vehicle.mileage = mileage;
  if (fuelLevel) vehicle.fuelLevel = fuelLevel;

  let notice = '';
  let decoded = null;
  if (vin) {
    if (!isValidVin(vin.value)) {
      notice = '车架号年份位存疑，请核对后再解析车型';
    } else {
      const known = factsOf(order);
      const sameVin = normalizeVin(known.vin) === vin.value;
      // 本单已有同一车架号的车型时不重复调用付费接口。
      if (!(sameVin && known.brand && known.model)) {
        try {
          const decode = options.decodeVin || vinDecode.decodeVin;
          const result = await decode(auth.storeId, vin.value, options);
          decoded = {
            brand: cleanText(result.brand, 40),
            model: cleanText(result.model || result.series, 80),
            modelYear: cleanText(result.modelYear, 20),
            engineModel: cleanText(result.engineModel, 60),
            chassisCode: cleanText(result.chassisCode, 60),
            displacement: cleanText(result.displacement, 30),
            gearbox: cleanText(result.gearbox, 40),
            source: cleanText(result.source, 20)
          };
        } catch (error) {
          notice = '车型未能自动解析，请手工填写';
        }
      }
    }
  }

  const byName = new Map(items.map((item) => [normalizeItemName(item.name), item]));
  const checked = [];
  const seen = new Set();
  (Array.isArray(parsed && parsed.items) ? parsed.items : []).slice(0, MAX_ITEMS).forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const name = cleanText(raw.name, 100);
    const key = normalizeItemName(name);
    const entry = byName.get(key);
    if (!entry) {
      // 模型写了清单之外的名称：不编造项目，只留一条日志，便于发现提示词或模型漂移。
      console.warn('[assistant] item not in checklist', name);
      return;
    }
    if (seen.has(key)) return;
    const rawResult = String(raw.result || '').trim();
    const result = rawResult === 'abnormal' || rawResult === 'normal' ? rawResult : '';
    if (!result) return;
    seen.add(key);
    const confidence = confidenceOf(raw.confidence);
    checked.push({
      name: entry.name,
      result,
      bodyPart: cleanText(raw.bodyPart, 120),
      note: cleanText(raw.note, 500),
      confidence,
      sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount),
      safety: entry.safety,
      // 涉及安全或把握较低的判断不参与批量确认，必须逐项过目。
      requiresIndividualReview: entry.safety || confidence === 'low'
    });
  });

  const pending = items.filter((item) => !item.result && !seen.has(normalizeItemName(item.name))).map((item) => item.name);

  return {
    applicable: true,
    reply,
    details,
    vehicle,
    decoded,
    checked,
    pending,
    notice
  };
}

async function loadRecentMessages(db, orderId, node) {
  try {
    const rows = await db.assistantMessage.findMany({
      where: { orderId, node },
      orderBy: { createdAt: 'desc' },
      take: HISTORY_TURNS
    });
    return rows.reverse();
  } catch (error) {
    // 读不到历史只影响指代理解，不影响这一次识别。
    console.warn('[assistant] history unavailable', error.code || error.name);
    return [];
  }
}

async function saveMessage(db, record) {
  try {
    await db.assistantMessage.create({ data: record });
  } catch (error) {
    // 对话记录保存失败不影响本次识别；编号已存在视为重复提交，直接跳过。
    console.warn('[assistant] message not saved', error.code || error.name);
  }
}

function toMessage(row, storeId) {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  const applied = row.applied && typeof row.applied === 'object' ? row.applied : null;
  return {
    id: row.id,
    role: row.role === 'ai' ? 'ai' : 'user',
    status: 'done',
    text: row.text || '',
    // 预览地址每次读取时重新签名，过期后仍能显示。
    photos: (Array.isArray(row.photos) ? row.photos : []).map((photo) => ({
      url: photo.url,
      previewUrl: storage.displayUrl(photo.url, storeId)
    })),
    applicable: payload.applicable !== false,
    notice: payload.notice || '',
    details: Array.isArray(payload.details) ? payload.details : [],
    applied,
    createdAt: row.createdAt
  };
}

// 统一识别入口：只产出草稿，不写任何业务数据；对话过程按工单和节点保存在服务端。
async function recognize(auth, payload, options = {}) {
  const node = payload.node;
  const db = options.db || prisma;
  const order = options.order || await orderService.loadOrder(payload.orderId, auth.storeId, db);
  if (!OPEN_NODES.has(node)) return emptyResult(node, NOTICE_NOT_OPEN);

  const images = resolveImages(payload, auth.storeId);
  const text = cleanText(payload.text, 500);
  if (!images.length && !text) throw badRequest('请先选择照片或输入文字');

  const vision = options.config || config.assistant;
  if (!vision.enabled || !vision.apiKey) return emptyResult(node, NOTICE_UNAVAILABLE);

  const reader = options.readImageBuffer || storage.readImageBuffer;
  const loaded = [];
  for (const image of images) {
    try {
      const file = await reader(image.key, { process: storage.AI_INPUT_PROCESS });
      loaded.push({ buffer: file.buffer, contentType: file.contentType });
    } catch (error) {
      // 单张照片读取失败不阻塞其余照片。
      console.warn('[assistant] image read failed');
    }
  }
  if (images.length && !loaded.length) return emptyResult(node, NOTICE_UNAVAILABLE);

  // 不同节点各聊各的：上下文只取同一节点的最近几条，不把别的节点带进来。
  const previous = await loadRecentMessages(db, payload.orderId, node);
  await saveMessage(db, {
    id: payload.userMessageId || newMessageId(),
    orderId: payload.orderId,
    storeId: auth.storeId,
    node,
    role: 'user',
    text,
    photos: images.map((image) => ({ url: image.url })),
    payload: null,
    applied: null
  });

  const items = normalizeContextItems(payload.context);
  // 这台车以前的进店记录压成摘要交给模型，辅助判断；拿不到就当没有，不影响本次识别。
  let archiveText = '';
  if (order.vehicleId) {
    try {
      archiveText = await vehicleArchive.getDigestText(auth, order.vehicleId, {
        db,
        excludeOrderId: payload.orderId,
        plate: payload.context ? payload.context.plate : ''
      });
    } catch (error) {
      console.warn('[assistant] vehicle archive unavailable');
    }
  }

  const content = await requestVision(loaded, buildPrompt({
    text,
    imageCount: images.length,
    facts: factsOf(order),
    items,
    history: buildHistory(previous),
    archive: archiveText
  }), options);
  const parsed = extractJson(content);
  if (!parsed) return emptyResult(node, NOTICE_UNAVAILABLE);

  const draft = await buildDraft(parsed, { auth, order, items, imageCount: images.length, options });
  await saveMessage(db, {
    id: payload.replyMessageId || newMessageId(),
    orderId: payload.orderId,
    storeId: auth.storeId,
    node,
    role: 'ai',
    text: draft.reply,
    photos: null,
    payload: { applicable: draft.applicable, notice: draft.notice, details: draft.details },
    applied: null
  });
  return {
    node,
    nodeLabel: NODE_LABELS[node],
    aiUsed: true,
    applicable: draft.applicable,
    model: vision.model,
    notice: draft.notice,
    reply: draft.reply,
    details: draft.details,
    vehicle: draft.vehicle,
    decoded: draft.decoded,
    checked: draft.checked,
    pending: draft.pending
  };
}

// 下次打开对话时直接加载某个节点已保存的对话。
async function listMessages(auth, query, options = {}) {
  const db = options.db || prisma;
  const order = await db.repairOrder.findFirst({
    where: { id: query.orderId, storeId: auth.storeId },
    select: { id: true }
  });
  if (!order) throw notFound('维修单不存在');
  const rows = await db.assistantMessage.findMany({
    where: { orderId: query.orderId, node: query.node },
    orderBy: { createdAt: 'desc' },
    take: MAX_LOAD
  });
  return { messages: rows.reverse().map((row) => toMessage(row, auth.storeId)) };
}

// AI 直接把内容应用到页面，这里记录应用了什么，并把应用结果写回对应的 AI 回复。
async function trace(auth, payload, options = {}) {
  const db = options.db || prisma;
  const order = await db.repairOrder.findFirst({
    where: { id: payload.orderId, storeId: auth.storeId },
    select: { id: true }
  });
  if (!order) throw notFound('维修单不存在');

  const fields = (payload.fields || []).map((field) => cleanText(field, 40)).filter(Boolean);
  const items = (payload.items || []).map((name) => cleanText(name, 100)).filter(Boolean);
  if (payload.messageId && payload.summary) {
    const summary = payload.summary;
    await db.assistantMessage.updateMany({
      where: { id: payload.messageId, orderId: payload.orderId, storeId: auth.storeId },
      data: {
        applied: {
          fieldsText: cleanText(summary.fieldsText, 400),
          itemsText: cleanText(summary.itemsText, 400),
          reviewText: cleanText(summary.reviewText, 400),
          evidenceText: cleanText(summary.evidenceText, 400),
          skippedText: cleanText(summary.skippedText, 400)
        }
      }
    });
  }
  if (!fields.length && !items.length) return { recorded: false };

  await recordAudit(db, {
    auth,
    orderId: payload.orderId,
    action: 'ai.assistant_applied',
    text: `AI 助手自动填入：车辆信息 ${fields.length} 项`
      + (fields.length ? `（${fields.join('、')}）` : '')
      + (items.length ? `，检查项 ${items.length} 项（${items.join('、')}）` : '')
      + '；留证与安全项已在页面标记，待店员确认'
  });
  return { recorded: true };
}

module.exports = {
  recognize,
  listMessages,
  trace,
  buildPrompt,
  buildHistory,
  segmentReply,
  extractJson,
  normalizeMileage,
  normalizeContextItems,
  factsOf,
  NODE_LABELS,
  OPEN_NODES,
  NOTICE_UNAVAILABLE,
  NOTICE_NOT_OPEN
};
