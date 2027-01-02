'use strict';

// 极简案例小程序 · 微信聊天识别：粘贴聊天文字 + 聊天截图 + 小程序内录音，一次性交给模型提取工单/案例字段。
const config = require('../config');
const storage = require('./storage-service');
const customerService = require('./mvp-customer-service');
const reminderService = require('./reminder-service');
const { HttpError, badRequest } = require('../lib/http-error');

const MAX_CHAT_TEXT = 12000;
const MAX_CHAT_IMAGES = 9;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const IMAGE_PROCESS = 'image/resize,w_1200/format,jpg/quality,q_78';
const FIELD_LIMITS = {
  plate: 20, vin: 17, brand: 40, model: 80, modelYear: 20, vehicle: 200,
  ownerName: 40, ownerPhone: 30,
  symptom: 1200, inspection: 1200, repair: 1200, notDone: 1000, result: 1200, costNote: 1000, warranty: 800,
  maintenanceDueAt: 20, insuranceDueAt: 20, inspectionDueAt: 20, summary: 200
};

function configuredVision(options = {}) {
  const cfg = options.config || config;
  const vision = cfg.chatImport || cfg.photoCaption || {};
  const model = (cfg.chatImport && cfg.chatImport.model)
    || (cfg.photoCaption && cfg.photoCaption.model)
    || 'qwen3.6-plus';
  return {
    enabled: Boolean(vision.apiKey && vision.baseUrl),
    baseUrl: String(vision.baseUrl || '').replace(/\/+$/, ''),
    apiKey: vision.apiKey || '',
    model,
    timeoutMs: Number(vision.timeoutMs) || 90000
  };
}

function asrConfig(options = {}) {
  const cfg = options.config || config;
  const vision = cfg.chatAsr || cfg.photoCaption || {};
  return {
    enabled: Boolean(vision.apiKey && vision.baseUrl),
    baseUrl: String(vision.baseUrl || '').replace(/\/+$/, ''),
    apiKey: vision.apiKey || '',
    model: (cfg.chatAsr && cfg.chatAsr.model) || (cfg.asrModel) || 'qwen3-asr-flash',
    timeoutMs: Number(vision.timeoutMs) || 60000
  };
}

function parseJsonContent(content) {
  if (!content) throw new HttpError(502, 'AI 没有返回识别结果，请重试', 'MVP_CHAT_AI_EMPTY');
  const text = String(content).replace(/```json/gi, '').replace(/```/g, '').trim();
  try {
    return JSON.parse(text);
  } catch (error) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(text.slice(start, end + 1)); } catch (inner) { /* fall through */ }
    }
    throw new HttpError(502, 'AI 返回格式异常，请重试', 'MVP_CHAT_AI_PARSE_FAILED');
  }
}

function cleanField(value, max) {
  return String(value == null ? '' : value).replace(/\r\n/g, '\n').trim().slice(0, max);
}

function normalizeDate(value) {
  const text = cleanField(value, 20);
  if (!text) return '';
  const match = text.match(/(\d{4})[-/.年](\d{1,2})(?:[-/.月](\d{1,2}))?/);
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3] || 1);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return '';
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseChatMileage(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return customerService.parseMileage(Math.round(value));
  const text = cleanField(value, 40);
  if (!text) return 0;
  const wan = text.match(/(\d+(?:\.\d+)?)\s*万/);
  if (wan) return Math.round(Number(wan[1]) * 10000);
  const plain = text.replace(/[,，]/g, '').match(/\d+/);
  return plain ? customerService.parseMileage(plain[0]) : 0;
}

function normalizeFields(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  Object.keys(FIELD_LIMITS).forEach((key) => {
    out[key] = cleanField(input[key], FIELD_LIMITS[key]);
  });
  out.vin = cleanField(input.vin, 60).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 17);
  out.mileage = parseChatMileage(input.mileage);
  out.maintenanceDueAt = normalizeDate(input.maintenanceDueAt);
  out.insuranceDueAt = normalizeDate(input.insuranceDueAt);
  out.inspectionDueAt = normalizeDate(input.inspectionDueAt);
  if (!out.vehicle) {
    out.vehicle = [out.brand, out.model, out.modelYear ? `${out.modelYear}款` : ''].filter(Boolean).join(' ');
  }
  return out;
}

function buildPrompt(text) {
  return [
    '你是汽修门店的客户聊天整理助手。下面是从微信聊天里复制的文字，可能夹杂门店与车主的多轮对话、时间、金额、图片说明或语音转文字。',
    '请只提取聊天中明确出现的事实，生成一张门店内部维修工单和写案例文案所需的资料；不要编造没有出现的车型、故障、检查、维修、费用、质保、车牌、电话或日期。',
    '双方对话里的称呼（如“老板”“师傅”“亲”）、问候、转账、定位、表情、广告不要当故障；如果门店或车主只是询问价格、未实际维修，不要编造施工或结果。',
    '字段要求：',
    'plate：车牌号（没有就空字符串）；vin：17 位车架号（没有就空）；brand/model/modelYear：品牌、车型、年款（能确定才写）；vehicle：车型描述（如“大众朗逸 2019款 1.4T”）；mileage：里程数字（公里，只填数字，没有就 0）。',
    'ownerName：车主称呼/姓名（聊天中明确出现才填，不要从“老板”猜）；ownerPhone：车主手机号（出现才填）；',
    'symptom：车主报修现象或送修需求；inspection：检查过程与发现；repair：做了什么（实际维修/施工/更换方案）；notDone：没做什么（车主暂缓、建议下次再做、本次明确不做的项目及原因，只写聊天里明确说到的）；result：维修结果/交车情况；costNote：费用、报价、配件说明；warranty：质保说明。只写聊天里说到的，没提到就空字符串。',
    'maintenanceDueAt/insuranceDueAt/inspectionDueAt：聊天里明确提到的下次保养、保险到期、年检到期日期，统一转为 YYYY-MM-DD；只提到“下个月/明年”等无法确定具体日期的留空。',
    'summary：一句话概括这次车主需求（最多 40 字）。',
    '如果附带聊天截图，请同时读取截图中的文字、车辆信息、报价/项目/日期等可见事实，与粘贴的文字合并；截图里看不清或不确定的内容不要猜。',
    '只输出一个 JSON 对象，不要 Markdown、不要解释。格式：',
    '{"plate":"","vin":"","brand":"","model":"","modelYear":"","vehicle":"","mileage":0,"ownerName":"","ownerPhone":"","symptom":"","inspection":"","repair":"","notDone":"","result":"","costNote":"","warranty":"","maintenanceDueAt":"","insuranceDueAt":"","inspectionDueAt":"","summary":""}',
    '聊天文字：',
    String(text || '').trim() || '（未粘贴文字，仅识别截图）'
  ].join('\n');
}

async function loadImage(item, storeId, storageImpl) {
  const key = typeof item === 'string' ? item : item && item.key;
  if (!key) throw badRequest('图片信息不完整，请重新上传', 'MVP_CHAT_IMAGE_KEY_REQUIRED');
  try {
    storageImpl.signDownloadUrl(key, storeId);
    const image = await storageImpl.readImageBuffer(key, { process: IMAGE_PROCESS });
    const buffer = Buffer.isBuffer(image) ? image : image && image.buffer;
    if (!buffer || !buffer.length) throw new Error('empty image');
    return { buffer, mime: (image && !Buffer.isBuffer(image) && image.contentType) || 'image/jpeg' };
  } catch (error) {
    if (error && error.status) throw error;
    throw badRequest('聊天截图读取失败，请重新上传', 'MVP_CHAT_IMAGE_READ_FAILED');
  }
}

async function analyzeChat(auth, payload = {}, options = {}) {
  const text = String((payload && payload.text) || '').trim().slice(0, MAX_CHAT_TEXT);
  const imagesInput = Array.isArray(payload && payload.images) ? payload.images : [];
  if (!text && !imagesInput.length) throw badRequest('请先粘贴微信聊天文字或添加聊天截图');
  if (imagesInput.length > MAX_CHAT_IMAGES) throw badRequest(`聊天截图最多 ${MAX_CHAT_IMAGES} 张`);
  const vision = configuredVision(options);
  if (!vision.enabled) throw new HttpError(503, 'AI 识别尚未配置，请联系管理员', 'MVP_CHAT_AI_NOT_CONFIGURED');
  const storageImpl = options.storage || storage;
  const loaded = [];
  for (const item of imagesInput) loaded.push(await loadImage(item, auth.storeId, storageImpl));
  const userContent = [{ type: 'text', text: '请识别以下聊天文字与截图，提取工单和案例资料 JSON。' }];
  loaded.forEach((image) => {
    userContent.push({
      type: 'image_url',
      image_url: { url: `data:${image.mime || 'image/jpeg'};base64,${image.buffer.toString('base64')}` }
    });
  });
  const fetchImpl = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), vision.timeoutMs);
  let response;
  let body;
  try {
    response = await fetchImpl(`${vision.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vision.apiKey}` },
      signal: controller.signal,
      body: JSON.stringify({
        model: vision.model,
        messages: [
          { role: 'system', content: buildPrompt(text) },
          { role: 'user', content: userContent }
        ],
        temperature: 0.1,
        max_tokens: 2200,
        enable_thinking: false,
        response_format: { type: 'json_object' }
      })
    });
    body = await response.json();
  } catch (error) {
    if (error && error.name === 'AbortError') throw new HttpError(504, '聊天识别超时，请稍后重试', 'MVP_CHAT_AI_TIMEOUT');
    throw new HttpError(502, '聊天识别服务暂时不可用，请稍后重试', 'MVP_CHAT_AI_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) throw new HttpError(502, '聊天识别服务暂时不可用，请稍后重试', 'MVP_CHAT_AI_FAILED');
  const content = body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
  const fields = normalizeFields(parseJsonContent(content));
  return { fields, imageCount: loaded.length, hasText: Boolean(text) };
}

function audioMimeFrom(file) {
  const mime = String((file && file.mimetype) || '').toLowerCase();
  if (mime.startsWith('audio/')) return mime === 'audio/mp3' ? 'audio/mpeg' : mime;
  const name = String((file && file.originalname) || '').toLowerCase();
  if (name.endsWith('.wav')) return 'audio/wav';
  if (name.endsWith('.m4a')) return 'audio/mp4';
  if (name.endsWith('.aac')) return 'audio/aac';
  if (name.endsWith('.ogg')) return 'audio/ogg';
  if (name.endsWith('.webm')) return 'audio/webm';
  if (mime === 'application/octet-stream' || !mime) return 'audio/mpeg';
  return '';
}

async function transcribeAudio(file, options = {}) {
  const buffer = file && file.buffer;
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw badRequest('没有收到录音，请重新录');
  if (buffer.length > MAX_AUDIO_BYTES) throw new HttpError(413, '录音不能超过 10MB，请缩短后重试', 'MVP_CHAT_AUDIO_TOO_LARGE');
  const mime = audioMimeFrom(file);
  if (!mime) throw badRequest('录音格式不支持，请重新录制');
  const asr = asrConfig(options);
  if (!asr.enabled) throw new HttpError(503, '语音转文字尚未配置，请先粘贴聊天文字', 'MVP_CHAT_ASR_NOT_CONFIGURED');
  const fetchImpl = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), asr.timeoutMs);
  let response;
  let body;
  try {
    response = await fetchImpl(`${asr.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${asr.apiKey}` },
      signal: controller.signal,
      body: JSON.stringify({
        model: asr.model,
        messages: [{
          role: 'user',
          content: [{ type: 'input_audio', input_audio: { data: `data:${mime};base64,${buffer.toString('base64')}` } }]
        }],
        stream: false
      })
    });
    body = await response.json();
  } catch (error) {
    if (error && error.name === 'AbortError') throw new HttpError(504, '语音识别超时，请重试或直接粘贴文字', 'MVP_CHAT_ASR_TIMEOUT');
    throw new HttpError(502, '语音识别服务暂时不可用，请直接粘贴文字', 'MVP_CHAT_ASR_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) throw new HttpError(502, '语音识别暂时不可用，请直接粘贴文字', 'MVP_CHAT_ASR_FAILED');
  const content = body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
  const text = cleanField(content, 6000);
  if (!text) throw new HttpError(422, '没有听清录音，请靠近手机重录或直接粘贴文字', 'MVP_CHAT_ASR_EMPTY');
  return { text };
}

async function applyChat(auth, payload = {}, options = {}) {
  const rawFields = payload && payload.fields ? payload.fields : payload;
  const fields = customerService.cleanChatFields(normalizeFields(rawFields));
  const result = await customerService.createChatWorkOrder(auth, fields, options);
  const db = options.db || require('../lib/prisma');
  const reminderTypes = [
    ['maintenance', fields.maintenanceDueAt],
    ['insurance', fields.insuranceDueAt],
    ['inspection', fields.inspectionDueAt]
  ].filter(([, due]) => due);
  const createdReminders = [];
  for (const [type, dueAt] of reminderTypes) {
    try {
      let existing = null;
      if (db && db.reminder && typeof db.reminder.findFirst === 'function') {
        existing = await db.reminder.findFirst({
          where: { storeId: auth.storeId, vehicleId: result.vehicleId, type, status: { in: ['pending', 'notified'] } },
          orderBy: { dueAt: 'asc' }
        });
      }
      const reminder = existing
        ? await reminderService.updateReminder(auth, existing.id, { dueAt }, { db, now: options.now })
        : await reminderService.createReminder(auth, {
          type,
          vehicleId: result.vehicleId,
          dueAt,
          title: '',
          note: '微信聊天识别提取'
        }, { db, now: options.now });
      createdReminders.push({ id: reminder.id, type, dueDate: reminder.dueDate });
    } catch (error) {
      // 日期或重复提醒失败不影响工单与案例带入。
      console.warn('[mvp-chat] create reminder skipped', type, error && error.code);
    }
  }
  return Object.assign({}, result, { reminders: createdReminders });
}

module.exports = {
  MAX_CHAT_TEXT,
  MAX_CHAT_IMAGES,
  analyzeChat,
  transcribeAudio,
  applyChat,
  buildPrompt,
  normalizeFields,
  parseChatMileage,
  normalizeDate,
  audioMimeFrom,
  parseJsonContent
};
