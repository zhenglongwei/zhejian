const config = require('../config');
const { HttpError } = require('../lib/http-error');

const PLATE_RE = /[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-Z][A-Z0-9]{4,6}/;
const VIN_TEXT_RE = /(?:^|[^A-Z0-9])([A-HJ-NPR-Z0-9]{17})(?![A-Z0-9])/;
const VIN_CHARS_RE = /^[A-HJ-NPR-Z0-9]{17}$/;

function normalizePlate(value) {
  return String(value || '').trim().replace(/[\s·.]/g, '').toUpperCase();
}

function compactOcrText(value) {
  return String(value || '').trim().toUpperCase().replace(/[\s-]/g, '');
}

function normalizeVin(value) {
  const compact = compactOcrText(value);
  const match = compact.match(VIN_TEXT_RE);
  if (match) return match[1];

  // 兜底：模型可能把 0/1 写成 O/I/Q，或在 VIN 中混入点号等分隔符，按连续字母数字段纠正后再校验一次。
  const runs = compact.replace(/[.·]/g, '').split(/[^A-Z0-9]+/).filter(Boolean);
  for (const run of runs) {
    const corrected = run.replace(/O/g, '0').replace(/Q/g, '0').replace(/I/g, '1');
    if (VIN_CHARS_RE.test(corrected)) return corrected;
  }
  return '';
}

function parseJsonLike(value, depth = 0) {
  if (depth > 3 || value == null) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !/^[[{]/.test(trimmed)) return value;
    try {
      return parseJsonLike(JSON.parse(trimmed), depth + 1);
    } catch {
      return value;
    }
  }
  return value;
}

function collectTexts(data) {
  const texts = [];
  const seen = new Set();
  const visited = new Set();

  function walk(value, depth) {
    if (value == null || depth > 8) return;
    const parsed = parseJsonLike(value);
    if (typeof parsed === 'string') {
      if (parsed && parsed.length <= 500 && !seen.has(parsed)) {
        seen.add(parsed);
        texts.push(parsed);
      }
      return;
    }
    if (typeof parsed !== 'object') return;
    if (visited.has(parsed)) return;
    visited.add(parsed);
    if (Array.isArray(parsed)) {
      parsed.forEach((item) => walk(item, depth + 1));
      return;
    }
    Object.values(parsed).forEach((item) => walk(item, depth + 1));
  }

  walk(data, 0);
  return texts;
}

function extractPlate(data) {
  for (const text of collectTexts(data)) {
    const plate = normalizePlate(text);
    const match = plate.match(PLATE_RE);
    if (match) return match[0];
  }
  return '';
}

function extractVin(data) {
  const texts = collectTexts(data);
  for (const text of texts) {
    const vin = normalizeVin(text);
    if (vin) return vin;
  }
  return normalizeVin(texts.join(' '));
}

function cleanOwnerName(value) {
  let name = String(value == null ? '' : value).replace(/\s+/g, '').trim();
  name = name.replace(/^(所有人|车主姓名|车主|姓名)[:：]?/, '');
  if (!name || name.length < 2 || name.length > 40) return '';
  if (/^[A-Z0-9]{6,}$/i.test(name)) return '';
  return name;
}

// 行驶证上的“所有人”，可能是个人姓名也可能是单位名称；识别不到就返回空串。
function extractOwnerName(data) {
  const parsed = parseJsonLike(data);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  for (const [key, value] of Object.entries(parsed)) {
    if (!/^(owner|ownerName|owner_name|所有人|车主|车主姓名)$/i.test(key)) continue;
    const name = cleanOwnerName(value);
    if (name) return name;
  }
  return '';
}

function hasSupportedImageSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const png = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const webp = buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  return jpeg || png || webp;
}

function extractVisionJson(content) {
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

// 用一次视觉模型调用同时识别车牌、车架号和车主姓名，识别到什么就返回什么；识别不到返回空串，不猜测。
async function recognizeWithVision(buffer, options = {}) {
  const vision = options.config || config.vehicleVision;
  const fetchImpl = options.fetchImpl || fetch;
  const empty = { plate: '', vin: '', ownerName: '' };
  if (!vision.enabled || !vision.apiKey) return empty;
  const instruction = [
    '识别图片中的车辆信息。图片可能是机动车行驶证、车牌特写或车辆铭牌。',
    '请一次性同时提取以下字段：',
    '1）中国机动车号牌，即行驶证上的“号牌号码”，如“浙A12345”；',
    '2）17 位车辆识别代号 VIN，即行驶证上的“车辆识别代号”，忽略 I、O、Q；',
    '3）车主姓名，即行驶证上的“所有人”，个人姓名或单位名称都照抄，不要带“所有人”等标签。',
    '行驶证的车辆识别代号通常是小字印刷，请放大仔细逐字抄录这 17 位字符，注意区分 0/O、1/I、5/S、8/B、2/Z。',
    '返回 JSON：{"plate":"号牌","vin":"17位VIN","owner":"车主姓名"}；确实看不清的字段返回空字符串，不要猜测。'
  ].join('');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), vision.timeoutMs);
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
        response_format: { type: 'json_object' },
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: instruction },
            {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${buffer.toString('base64')}` }
            }
          ]
        }]
      }),
      signal: controller.signal
    });
    if (!response.ok) {
      console.warn('[vehicle-ocr] vision provider HTTP', response.status);
      return empty;
    }
    const body = await response.json();
    const content = body.choices && body.choices[0] && body.choices[0].message
      && body.choices[0].message.content;
    const parsed = extractVisionJson(content);
    if (!parsed) return empty;
    const plate = extractPlate(parsed);
    const vin = extractVin(parsed);
    const ownerName = extractOwnerName(parsed);
    if (!plate || !vin) {
      // 识别不全时留下原始返回，便于排查是模型没给出还是字符校验未通过。
      console.warn('[vehicle-ocr] vision result incomplete', JSON.stringify(parsed).slice(0, 500));
    }
    return { plate, vin, ownerName };
  } catch (error) {
    console.warn('[vehicle-ocr] vision failed', error.name === 'AbortError' ? 'TIMEOUT' : 'UNAVAILABLE');
    return empty;
  } finally {
    clearTimeout(timer);
  }
}

async function recognizeVehicleImage(type, buffer, options = {}) {
  if (!['plate', 'vin'].includes(type)) {
    throw new HttpError(400, '识别类型不正确', 'INVALID_OCR_TYPE');
  }
  if (!hasSupportedImageSignature(buffer)) {
    throw new HttpError(400, '图片内容不是有效的 JPG、PNG 或 WebP 文件', 'INVALID_IMAGE_CONTENT');
  }
  const visionConfig = options.visionConfig || config.vehicleVision;
  if (!visionConfig.enabled || !visionConfig.apiKey) {
    throw new HttpError(503, 'OCR 服务尚未配置，请手工填写', 'OCR_NOT_CONFIGURED');
  }

  const { plate, vin, ownerName } = await recognizeWithVision(buffer, {
    config: visionConfig,
    fetchImpl: options.visionFetch
  });
  if (!plate && !vin) {
    throw new HttpError(422, '未识别到有效信息，请换清晰照片或手工填写', 'OCR_NOT_RECOGNIZED');
  }
  const result = { type, provider: 'dashscope-vision' };
  if (plate) result.plate = plate;
  if (vin) result.vin = vin;
  if (ownerName) result.ownerName = ownerName;
  return result;
}

module.exports = {
  recognizeVehicleImage,
  hasSupportedImageSignature,
  normalizePlate,
  normalizeVin,
  extractPlate,
  extractVin,
  extractOwnerName,
  collectTexts
};
