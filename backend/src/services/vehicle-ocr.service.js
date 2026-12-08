const { Readable } = require('stream');
const { RuntimeOptions } = require('@darabonba/typescript');
const Ocr = require('@alicloud/ocr-api20210707');
const ViapiOcr = require('@alicloud/ocr20191230');
const config = require('../config');
const { HttpError } = require('../lib/http-error');
const {
  getOcrClient,
  getViapiOcrClient,
  hasOcrCredentialConfiguration
} = require('../lib/aliyun-clients');

const PLATE_RE = /[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-Z][A-Z0-9]{4,6}/;
const VIN_TEXT_RE = /(?:^|[^A-Z0-9])([A-HJ-NPR-Z0-9]{17})(?![A-Z0-9])/;

function normalizePlate(value) {
  return String(value || '').trim().replace(/[\s·.]/g, '').toUpperCase();
}

function compactOcrText(value) {
  return String(value || '').trim().toUpperCase().replace(/[\s-]/g, '');
}

function normalizeVin(value) {
  const compact = compactOcrText(value);
  const match = compact.match(VIN_TEXT_RE);
  return match ? match[1] : '';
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

function runtimeOptions() {
  const timeout = Number(config.aliyun.ocrTimeoutMs || 15000);
  return new RuntimeOptions({ connectTimeout: timeout, readTimeout: timeout });
}

function responseData(response) {
  const body = response && response.body;
  if (body && body.code != null && String(body.code) !== '200') {
    const error = new Error(body.message || 'OCR provider returned an error');
    error.code = String(body.code);
    throw error;
  }
  return body && body.data != null ? body.data : (body && body.Data != null ? body.Data : body);
}

async function recognizeWithOcrApi(RequestClass, method, buffer) {
  const client = getOcrClient();
  const operation = `${method}WithOptions`;
  if (typeof client[operation] !== 'function') {
    const error = new Error(`OCR method unavailable: ${method}`);
    error.code = 'OCR_METHOD_MISSING';
    throw error;
  }
  const request = new RequestClass();
  request.body = Readable.from(buffer);
  const response = await client[operation](request, runtimeOptions());
  return responseData(response);
}

async function recognizePlateWithViapi(buffer) {
  const RequestClass = ViapiOcr.RecognizeLicensePlateAdvanceRequest;
  if (!RequestClass || typeof getViapiOcrClient().recognizeLicensePlateAdvance !== 'function') {
    throw Object.assign(new Error('VIAPI plate method unavailable'), { code: 'OCR_METHOD_MISSING' });
  }
  const request = new RequestClass();
  request.imageURLObject = Readable.from(buffer);
  const response = await getViapiOcrClient().recognizeLicensePlateAdvance(request, runtimeOptions());
  return responseData(response);
}

async function recognizeVinWithViapi(buffer) {
  const RequestClass = ViapiOcr.RecognizeVINCodeAdvanceRequest;
  if (!RequestClass || typeof getViapiOcrClient().recognizeVINCodeAdvance !== 'function') {
    throw Object.assign(new Error('VIAPI VIN method unavailable'), { code: 'OCR_METHOD_MISSING' });
  }
  const request = new RequestClass();
  request.imageURLObject = Readable.from(buffer);
  const response = await getViapiOcrClient().recognizeVINCodeAdvance(request, runtimeOptions());
  return responseData(response);
}

function isCredentialError(error) {
  const text = `${error && error.code || ''} ${error && error.message || ''}`;
  return /InvalidCredentials|InvalidAccessKey|SignatureDoesNotMatch|NoPermission|Unauthorized|Forbidden| RAM |授权|权限/i.test(text);
}

function isNoContentError(error) {
  const text = `${error && error.code || ''} ${error && error.message || ''}`;
  return /InvalidImage\.Content|NoContent|NoRecognized|未识别|未检测到|没有识别|无车牌/i.test(text);
}

function hasSupportedImageSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const png = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const webp = buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  return jpeg || png || webp;
}

function providerFailure(errors, type) {
  errors.forEach((error) => {
    console.warn(`[vehicle-ocr] ${type} provider failed`, error && error.code ? error.code : 'UNKNOWN');
  });
  if (errors.some(isCredentialError)) {
    return new HttpError(503, 'OCR 服务授权失败或尚未配置，请联系管理员或手工填写', 'OCR_NOT_CONFIGURED');
  }
  return new HttpError(502, '识别服务暂时不可用，请稍后重试或手工填写', 'OCR_UNAVAILABLE');
}

async function recognizePlate(buffer) {
  const attempts = [
    () => recognizeWithOcrApi(Ocr.RecognizeCarNumberRequest, 'recognizeCarNumber', buffer),
    () => recognizePlateWithViapi(buffer),
    () => recognizeWithOcrApi(Ocr.RecognizeGeneralRequest, 'recognizeGeneral', buffer)
  ];
  const errors = [];
  let successful = 0;

  for (const attempt of attempts) {
    try {
      const data = await attempt();
      successful += 1;
      const plate = extractPlate(data);
      if (plate) return plate;
    } catch (error) {
      errors.push(error);
      if (isNoContentError(error)) successful += 1;
    }
  }

  if (successful > 0) {
    throw new HttpError(422, '未识别到车牌，请换一张更清晰的车牌照片或手工填写', 'PLATE_NOT_RECOGNIZED');
  }
  throw providerFailure(errors, 'plate');
}

async function recognizeVin(buffer) {
  const attempts = [
    () => recognizeWithOcrApi(Ocr.RecognizeCarVinCodeRequest, 'recognizeCarVinCode', buffer),
    () => recognizeVinWithViapi(buffer),
    () => recognizeWithOcrApi(Ocr.RecognizeGeneralRequest, 'recognizeGeneral', buffer)
  ];
  const errors = [];
  let successful = 0;

  for (const attempt of attempts) {
    try {
      const data = await attempt();
      successful += 1;
      const vin = extractVin(data);
      if (vin) return vin;
    } catch (error) {
      errors.push(error);
      if (isNoContentError(error)) successful += 1;
    }
  }

  if (successful > 0) {
    throw new HttpError(422, '未识别到车架号，请换一张更清晰的铭牌照片或手工填写', 'VIN_NOT_RECOGNIZED');
  }
  throw providerFailure(errors, 'vin');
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

async function recognizeWithVision(type, buffer, options = {}) {
  const vision = options.config || config.vehicleVision;
  const fetchImpl = options.fetchImpl || fetch;
  if (!vision.enabled || !vision.apiKey) return '';
  const field = type === 'plate' ? 'plate' : 'vin';
  const instruction = type === 'plate'
    ? '只识别图片中清晰可见的中国机动车号牌。返回 JSON：{"plate":"号牌"}；无法确认则返回 {"plate":""}。不要猜测。'
    : '只识别图片中清晰完整的17位车辆识别代号VIN。忽略I、O、Q。返回 JSON：{"vin":"17位VIN"}；无法确认则返回 {"vin":""}。不要猜测。';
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
      return '';
    }
    const body = await response.json();
    const content = body.choices && body.choices[0] && body.choices[0].message
      && body.choices[0].message.content;
    const parsed = extractVisionJson(content);
    if (!parsed) return '';
    return type === 'plate' ? normalizePlate(parsed[field]) : normalizeVin(parsed[field]);
  } catch (error) {
    console.warn('[vehicle-ocr] vision fallback failed', error.name === 'AbortError' ? 'TIMEOUT' : 'UNAVAILABLE');
    return '';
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
  const hasAliyunOcr = hasOcrCredentialConfiguration(options.credentialOptions);
  const visionConfig = options.visionConfig || config.vehicleVision;
  const hasVision = !!(visionConfig.enabled && visionConfig.apiKey);
  if (!hasAliyunOcr && !hasVision) {
    throw new HttpError(503, 'OCR 服务尚未配置，请手工填写', 'OCR_NOT_CONFIGURED');
  }

  let providerError = null;
  if (hasAliyunOcr) {
    try {
      const recognizePlateProvider = options.recognizePlate || recognizePlate;
      const recognizeVinProvider = options.recognizeVin || recognizeVin;
      if (type === 'plate') return { type, plate: await recognizePlateProvider(buffer), provider: 'aliyun-ocr' };
      return { type, vin: await recognizeVinProvider(buffer), provider: 'aliyun-ocr' };
    } catch (error) {
      providerError = error;
      // 专用 OCR 无结果、授权或网络失败时，视觉通道仍可尝试；最终失败返回原错误。
    }
  }

  const visionValue = await recognizeWithVision(type, buffer, {
    config: visionConfig,
    fetchImpl: options.visionFetch
  });
  if (visionValue) {
    return type === 'plate'
      ? { type, plate: visionValue, provider: 'dashscope-vision' }
      : { type, vin: visionValue, provider: 'dashscope-vision' };
  }
  if (providerError) throw providerError;
  throw new HttpError(422, '未识别到有效信息，请换清晰照片或手工填写', 'OCR_NOT_RECOGNIZED');
}

module.exports = {
  recognizeVehicleImage,
  hasSupportedImageSignature,
  normalizePlate,
  normalizeVin,
  extractPlate,
  extractVin,
  collectTexts
};
