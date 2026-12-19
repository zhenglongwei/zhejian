const config = require('../config');
const prisma = require('../lib/prisma');
const { badRequest, notFound } = require('../lib/http-error');
const { VIN_RE, isValidVin, normalizeVin } = require('../domain/vin');
const storage = require('./storage-service');
const vehicleOcr = require('./vehicle-ocr.service');
const vinDecode = require('./vin-decode-service');
const orderService = require('./order-service');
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

function emptyResult(node, notice) {
  return {
    node,
    nodeLabel: NODE_LABELS[node] || '',
    aiUsed: false,
    model: '',
    notice,
    reply: '',
    vehicle: {},
    decoded: null,
    checked: [],
    pending: [],
    unclear: []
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

function buildPrompt({ text, imageCount, facts, items }) {
  const factText = [
    facts.plate ? `车牌 ${facts.plate}` : '',
    facts.vin ? `车架号 ${facts.vin}` : '',
    [facts.brand, facts.model].filter(Boolean).join(' ') ? `车型 ${[facts.brand, facts.model].filter(Boolean).join(' ')}` : '',
    facts.mileage ? `里程 ${facts.mileage}` : '',
    facts.fuelLevel ? `油量 ${facts.fuelLevel}` : ''
  ].filter(Boolean).join('；');
  const itemText = items
    .map((item) => `${item.name}${item.result ? `（已记录：${RESULT_LABELS[item.result] || item.result}）` : '（未检查）'}${item.safety ? '（安全项）' : ''}`)
    .join('；');

  return [
    `你是汽车维修门店的接车与预检记录助手。店员按顺序上传了 ${imageCount} 张现场照片（编号 1 到 ${imageCount}）${text ? '，并附了一段文字' : ''}。`,
    '请只依据照片中直接可见的内容和店员文字，输出结构化草稿，帮助店员减少手工录入。',
    '要求：',
    '1. 只写看得见的内容；看不清、拿不准的字段一律留空字符串，不要猜测，不要凭常识补全。',
    '2. plate 是车牌号码；vin 是 17 位车辆识别代号，逐字抄录，注意区分 0/O、1/I、5/S、8/B、2/Z；mileage 是仪表总里程；fuelLevel 是油量或电量（如「半箱油」「1/4」「60%」）；ownerName 是行驶证上的所有人。',
    '3. items 只写照片或店员文字能直接对应的检查项，name 必须与下方「预检清单」中的名称完全一致；只是相邻部位、无法确定对应哪一项的不要写；清单之外的发现不要编造名称，直接不写。',
    '4. result 只能是 normal 或 abnormal；bodyPart 写照片中可见的具体位置；note 先写可见情况，再用分号写一条保守的处理建议（如建议进一步检查、清洁、紧固、更换或复查）；不判断故障原因，不下安全结论，不写价格。',
    '5. 每个字段和检查项都要给 confidence（high/medium/low）与 sourceIndex（依据的照片编号，从 1 开始；依据店员文字写 0）。',
    '6. reply 用一句话说明这批照片和文字里看到了什么；某张照片看不清时写进 unclear。',
    '只输出 JSON：{"reply":"","vehicle":{"plate":{"value":"","confidence":"","sourceIndex":0},"vin":{"value":"","confidence":"","sourceIndex":0},"ownerName":{"value":"","confidence":"","sourceIndex":0},"mileage":{"value":"","confidence":"","sourceIndex":0},"fuelLevel":{"value":"","confidence":"","sourceIndex":0}},"items":[{"name":"","result":"normal","bodyPart":"","note":"","confidence":"","sourceIndex":1}],"unclear":[{"index":1,"reason":""}]}',
    `本单已有事实（仅供对照，不要复述）：${factText || '暂无'}`,
    `预检清单（名称｜状态）：${itemText || '暂无'}`,
    `店员文字：${text || '无'}`
  ].join('\n');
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

  const byName = new Map(items.map((item) => [item.name, item]));
  const checked = [];
  const seen = new Set();
  (Array.isArray(parsed && parsed.items) ? parsed.items : []).slice(0, MAX_ITEMS).forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const name = cleanText(raw.name, 100);
    const entry = byName.get(name);
    if (!entry || seen.has(name)) return;
    const rawResult = String(raw.result || '').trim();
    const result = rawResult === 'abnormal' || rawResult === 'normal' ? rawResult : '';
    if (!result) return;
    seen.add(name);
    const confidence = confidenceOf(raw.confidence);
    checked.push({
      name,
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

  const pending = items.filter((item) => !item.result && !seen.has(item.name)).map((item) => item.name);
  const unclear = (Array.isArray(parsed && parsed.unclear) ? parsed.unclear : [])
    .map((raw) => ({
      index: sourceIndexOf(raw && raw.index, imageCount),
      reason: cleanText(raw && raw.reason, 120)
    }))
    .filter((entry) => entry.index > 0 && entry.reason);

  return {
    reply: cleanText(parsed && parsed.reply, 200),
    vehicle,
    decoded,
    checked,
    pending,
    unclear,
    notice
  };
}

// 统一识别入口：只产出草稿，不写任何业务数据；店员采纳后由页面既有保存动作落库。
async function recognize(auth, payload, options = {}) {
  const node = payload.node;
  const order = options.order || await orderService.loadOrder(payload.orderId, auth.storeId, options.db);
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

  const items = normalizeContextItems(payload.context);
  const content = await requestVision(loaded, buildPrompt({
    text,
    imageCount: images.length,
    facts: factsOf(order),
    items
  }), options);
  const parsed = extractJson(content);
  if (!parsed) return emptyResult(node, NOTICE_UNAVAILABLE);

  const draft = await buildDraft(parsed, { auth, order, items, imageCount: images.length, options });
  return {
    node,
    nodeLabel: NODE_LABELS[node],
    aiUsed: true,
    model: vision.model,
    notice: draft.notice,
    reply: draft.reply,
    vehicle: draft.vehicle,
    decoded: draft.decoded,
    checked: draft.checked,
    pending: draft.pending,
    unclear: draft.unclear
  };
}

async function trace(auth, payload, options = {}) {
  const db = options.db || prisma;
  const order = await db.repairOrder.findFirst({
    where: { id: payload.orderId, storeId: auth.storeId },
    select: { id: true }
  });
  if (!order) throw notFound('维修单不存在');

  const actorName = auth.actorName || auth.name || '门店员工';
  const applied = payload.action === 'applied';
  const fields = (payload.fields || []).map((field) => cleanText(field, 40)).filter(Boolean);
  const items = (payload.items || []).map((name) => cleanText(name, 100)).filter(Boolean);
  await recordAudit(db, {
    auth,
    orderId: payload.orderId,
    action: applied ? 'ai.assistant_applied' : 'ai.assistant_discarded',
    text: applied
      ? `店员${actorName}采用 AI 助手草稿：回填 ${fields.length} 个车辆字段`
        + (items.length ? `、${items.length} 个检查项（${items.join('、')}）` : '')
        + '，待店员核对后保存'
      : `店员${actorName}放弃了 AI 助手草稿`
  });
  return { recorded: true };
}

module.exports = {
  recognize,
  trace,
  buildPrompt,
  extractJson,
  normalizeMileage,
  normalizeContextItems,
  factsOf,
  NODE_LABELS,
  OPEN_NODES,
  NOTICE_UNAVAILABLE,
  NOTICE_NOT_OPEN
};
