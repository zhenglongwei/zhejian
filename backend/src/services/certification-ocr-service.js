const { Readable } = require('node:stream');
const { RuntimeOptions } = require('@darabonba/typescript');
const ViapiOcr = require('@alicloud/ocr20191230');
const config = require('../config');
const { HttpError } = require('../lib/http-error');
const { getViapiOcrClient } = require('../lib/aliyun-clients');

const UNREADABLE_CODE = 'CERTIFICATION_OCR_UNREADABLE';
const UNREADABLE_MESSAGE = '未能识别证件信息，请重新上传清晰照片';
const IMAGE_INVALID_CODE = 'INVALID_CERTIFICATION_IMAGE';

const PERSON_LABELS = [
  '公民身份姓名', '持证人姓名', '姓名', '法定代表人', '法人代表', '法人姓名', '法人',
  '经营者', '投资人', '负责人'
];

const STOP_LABELS = [
  '统一社会信用代码', '公民身份号码', '身份证号码', '身份号码', '证件号码',
  '法定代表人', '出生日期', '签发机关', '有效期限', '营业期限', '成立日期',
  '企业名称', '公司名称', '主体名称', '名称', '姓名', '性别', '民族', '出生',
  '住址', '住所', '注册地址', '经营场所', '注册资本', '经营范围', '注册号', '类型'
];

const LICENSE_NAME_ALIASES = [
  'licenseName', 'companyName', 'enterpriseName', 'entityName', 'subjectName',
  'businessName', 'name', '企业名称', '公司名称', '主体名称', '名称'
];
const LEGAL_PERSON_ALIASES = [
  'legalPerson', 'legalPersonName', 'legalRepresentative', 'legalRep',
  'representative', 'operator', 'principal', 'owner', '法定代表人', '法人姓名',
  '法人代表', '经营者', '负责人', '投资人', '法人'
];
const CREDIT_CODE_ALIASES = [
  'creditCode', 'unifiedSocialCreditCode', 'socialCreditCode', 'uscc',
  'creditCodeNo', 'licenseNumber', 'registrationNumber', 'registrationNo',
  'regNo', '统一社会信用代码', '统一信用代码', '信用代码', '注册号'
];
const ID_NAME_ALIASES = [
  'idName', 'personName', 'realName', 'fullName', 'name',
  '姓名', '公民姓名', '持证人姓名'
];

function normalizeKey(value) {
  return String(value == null ? '' : value)
    .replace(/[\s_\-./\\:：()（）[\]【】]/g, '')
    .toLowerCase();
}

function compactText(value) {
  return String(value == null ? '' : value).replace(/[\s\u200B-\u200D\uFEFF]/g, '');
}

function normalizeCreditCode(value) {
  if (value == null || typeof value === 'object') return '';
  const code = compactText(value).toUpperCase();
  return /^[0-9A-Z]{18}$/.test(code) ? code : '';
}

function earliestStopIndex(text) {
  let end = -1;
  for (const label of STOP_LABELS) {
    const index = text.indexOf(label);
    if (index > 0 && (end === -1 || index < end)) end = index;
  }
  return end;
}

function stripPersonLabels(value) {
  const labelPattern = PERSON_LABELS
    .slice()
    .sort((a, b) => b.length - a.length)
    .join('|');
  const prefix = new RegExp(`^(?:[【\\[(（]?(?:${labelPattern})[】\\])）]?[:：]?)`);
  const suffix = new RegExp(`(?:[【\\[(（]?(?:${labelPattern})[】\\])）]?)$`);
  let result = value;
  for (let i = 0; i < 2; i += 1) {
    result = result.replace(prefix, '').replace(suffix, '');
  }
  return result.replace(/^[\s:：;；,，。]+|[\s:：;；,，。]+$/g, '');
}

function normalizePersonName(value) {
  if (value == null || typeof value === 'object') return '';
  let name = compactText(value);
  if (!name) return '';

  name = stripPersonLabels(name);
  const stopIndex = earliestStopIndex(name);
  if (stopIndex > 0) name = name.slice(0, stopIndex);
  name = stripPersonLabels(name);

  // 身份证号、地址串或 OCR 原文不能作为姓名返回；姓名本身不含数字。
  if (!name || name.length > 40 || /\d/.test(name)) return '';
  if (!/^[\p{Script=Han}A-Za-z·•.'’\-]+$/u.test(name)) return '';
  return name;
}

function normalizeLicenseName(value) {
  if (value == null || typeof value === 'object') return '';
  let name = String(value)
    .split(/[\r\n]/)[0]
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!name) return '';

  name = name.replace(/^(?:企业名称|公司名称|主体名称|名称)\s*[:：]?\s*/, '');
  const stopIndex = earliestStopIndex(name);
  if (stopIndex > 0) name = name.slice(0, stopIndex);
  name = name.replace(/^[\s:：;；,，。]+|[\s:：;；,，。]+$/g, '').trim();
  if (!name || name.length > 200 || /^\d+$/.test(name)) return '';
  return name;
}

function normalizeConfidence(value) {
  if (value == null || value === '' || typeof value === 'boolean' || typeof value === 'object') {
    return null;
  }
  const text = String(value).trim();
  const percent = /%$/.test(text);
  const raw = text.replace(/%$/, '');
  if (!raw) return null;
  const number = Number(raw);
  if (!Number.isFinite(number) || number < 0 || number > 100) return null;
  const normalized = percent || number > 1 ? number / 100 : number;
  if (normalized < 0 || normalized > 1) return null;
  return Math.round(normalized * 10000) / 10000;
}

function firstConfidence(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function readConfidence(object, fieldKey) {
  if (!object || typeof object !== 'object') return null;

  if (fieldKey) {
    const normalizedField = normalizeKey(fieldKey);
    for (const key of Object.keys(object)) {
      if (normalizeKey(key) === `${normalizedField}confidence`) {
        const confidence = normalizeConfidence(object[key]);
        if (confidence !== null) return confidence;
      }
    }

    for (const containerName of ['confidence', 'confidences', 'fieldConfidence', 'fieldConfidences']) {
      const container = object[containerName];
      if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
      for (const key of Object.keys(container)) {
        if (normalizeKey(key) === normalizedField) {
          const confidence = normalizeConfidence(container[key]);
          if (confidence !== null) return confidence;
        }
      }
    }
  }

  for (const key of [
    'valueConfidence', 'blockConfidence', 'paragraphConfidence', 'charConfidence',
    'confidence', 'probability', 'prob', 'score'
  ]) {
    const confidence = normalizeConfidence(object[key]);
    if (confidence !== null) return confidence;
  }
  return null;
}

function scalarText(value) {
  if (value == null) return '';
  if (typeof value !== 'object') return String(value);
  for (const key of ['value', 'text', 'word', 'blockContent', 'paragraphContent']) {
    if (value[key] != null && typeof value[key] !== 'object') return String(value[key]);
  }
  return '';
}

function parseJsonString(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed || !/^[[{]/.test(trimmed)) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function matchLabelPriority(label, spec) {
  const normalized = normalizeKey(label);
  if (!normalized) return -1;
  for (let i = 0; i < spec.aliases.length; i += 1) {
    const alias = normalizeKey(spec.aliases[i]);
    if (!alias) continue;
    if (normalized === alias || (alias.length >= 2 && normalized.includes(alias))) return i;
  }
  return -1;
}

function findCreditCode(text) {
  let compact = compactText(text).toUpperCase();
  // 通用文本扫描不得把恰为 18 位的身份证号当作信用代码返回。
  compact = compact.replace(
    /[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dX]/g,
    ' '
  );
  const match = compact.match(/(?:^|[^0-9A-Z])([0-9A-Z]{18})(?![0-9A-Z])/);
  return match ? match[1] : '';
}

function extractLabelledText(text, spec) {
  if (spec.kind === 'creditCode') return findCreditCode(text);

  const labels = spec.textLabels.slice().sort((a, b) => b.length - a.length);
  let match = null;
  for (const label of labels) {
    const index = text.indexOf(label);
    if (index === -1) continue;
    if (!match || index < match.index) {
      match = { index, label };
    }
  }
  if (!match) return '';

  let tail = text.slice(match.index + match.label.length);
  tail = tail.replace(/^[\s:：]+/, '');
  let end = tail.length;

  const newline = tail.search(/[\r\n]/);
  if (newline > 0) end = Math.min(end, newline);
  const candidateForStop = tail.slice(0, end);
  const stopIndex = earliestStopIndex(candidateForStop);
  if (stopIndex > 0) end = Math.min(end, stopIndex);

  return spec.normalize(tail.slice(0, end));
}

function buildSpec(options) {
  const aliasLookup = new Map(options.aliases.map((alias, index) => [normalizeKey(alias), index]));
  return {
    ...options,
    aliasLookup,
    textLabels: options.aliases.filter((alias) => /[\p{Script=Han}]/u.test(alias))
  };
}

const FIELD_SPECS = {
  licenseName: buildSpec({
    kind: 'licenseName',
    aliases: LICENSE_NAME_ALIASES,
    normalize: normalizeLicenseName
  }),
  legalPerson: buildSpec({
    kind: 'person',
    aliases: LEGAL_PERSON_ALIASES,
    normalize: normalizePersonName
  }),
  creditCode: buildSpec({
    kind: 'creditCode',
    aliases: CREDIT_CODE_ALIASES,
    normalize: normalizeCreditCode
  }),
  idName: buildSpec({
    kind: 'person',
    aliases: ID_NAME_ALIASES,
    normalize: normalizePersonName
  })
};

function extractField(raw, spec) {
  const structured = [];
  const texts = [];
  const visited = new WeakSet();
  let order = 0;

  function addStructured(priority, value, confidence) {
    const normalized = spec.normalize(value);
    if (!normalized) return;
    structured.push({ priority, order, value: normalized, confidence });
    order += 1;
  }

  function visit(input, depth, inheritedConfidence) {
    if (input == null || depth > 12) return;
    const value = parseJsonString(input);

    if (typeof value === 'string') {
      if (value.length > 5000) return;
      texts.push({ text: value, confidence: inheritedConfidence });
      return;
    }
    if (typeof value !== 'object') return;
    if (value instanceof Uint8Array || typeof value.pipe === 'function') return;
    if (visited.has(value)) return;
    visited.add(value);

    const objectConfidence = firstConfidence(readConfidence(value), inheritedConfidence);

    if (!Array.isArray(value)) {
      for (const key of Object.keys(value)) {
        const priority = spec.aliasLookup.get(normalizeKey(key));
        if (priority === undefined) continue;
        const fieldValue = value[key];
        const confidence = firstConfidence(
          readConfidence(fieldValue, key),
          readConfidence(value, key),
          objectConfidence
        );
        addStructured(priority, scalarText(fieldValue), confidence);
      }

      // kvDetails 的键可能是“姓名”，值为 { keyName, value, valueConfidence }。
      const ownLabel = scalarText(value.keyName || value.key || value.label);
      const ownPriority = matchLabelPriority(ownLabel, spec);
      if (ownPriority >= 0) {
        addStructured(
          ownPriority,
          scalarText(value),
          firstConfidence(readConfidence(value), objectConfidence)
        );
      }

      if (value.kvDetails && typeof value.kvDetails === 'object') {
        const details = value.kvDetails;
        if (Array.isArray(details)) {
          for (const detail of details) visit(detail, depth + 1, objectConfidence);
        } else {
          for (const [key, detail] of Object.entries(details)) {
            const label = scalarText(detail && detail.keyName) || key;
            const priority = matchLabelPriority(label, spec);
            if (priority < 0) continue;
            const fieldValue = detail && typeof detail === 'object' && 'value' in detail
              ? detail.value
              : detail;
            addStructured(
              priority,
              scalarText(fieldValue),
              firstConfidence(
                readConfidence(detail, key),
                readConfidence(value, key),
                objectConfidence
              )
            );
          }
        }
      }
    }

    for (const [key, child] of Object.entries(value)) {
      if (/^(?:image|img|base64|imageContent|imageBuffer)$/i.test(key)) continue;
      visit(child, depth + 1, objectConfidence);
    }
  }

  visit(raw, 0, null);

  structured.sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
  if (structured.length) {
    return {
      value: structured[0].value,
      confidence: typeof structured[0].confidence === 'number' ? structured[0].confidence : null
    };
  }

  for (const item of texts) {
    const value = extractLabelledText(item.text, spec);
    if (value) {
      return {
        value,
        confidence: typeof item.confidence === 'number' ? item.confidence : null
      };
    }
  }

  // 通用 OCR 常把标签和值拆成多个 word/block，拼接后再匹配一次。
  if (texts.length > 1) {
    const joined = texts.map((item) => item.text).join('\n');
    const value = extractLabelledText(joined, spec);
    if (value) return { value, confidence: null };
  }

  return { value: '', confidence: null };
}

function parseBusinessLicense(raw) {
  const licenseName = extractField(raw, FIELD_SPECS.licenseName);
  const legalPerson = extractField(raw, FIELD_SPECS.legalPerson);
  const creditCode = extractField(raw, FIELD_SPECS.creditCode);
  const confidences = [licenseName, legalPerson, creditCode]
    .map((field) => field.confidence)
    .filter((value) => typeof value === 'number');
  const confidence = confidences.length ? Math.min(...confidences) : null;

  return {
    licenseName: licenseName.value,
    legalPerson: legalPerson.value,
    creditCode: creditCode.value,
    confidence
  };
}

function parseIdCard(raw) {
  const idName = extractField(raw, FIELD_SPECS.idName);
  return {
    idName: idName.value,
    confidence: typeof idName.confidence === 'number' ? idName.confidence : null
  };
}

function unreadableError() {
  return new HttpError(422, UNREADABLE_MESSAGE, UNREADABLE_CODE);
}

function providerUnavailableError(status = 502) {
  if (status === 503) {
    return new HttpError(
      503,
      '证件 OCR 服务尚未配置或授权失败，请联系管理员',
      'OCR_NOT_CONFIGURED'
    );
  }
  return new HttpError(502, '证件识别服务暂时不可用，请稍后重试', 'OCR_UNAVAILABLE');
}

function isCredentialError(error) {
  const text = `${error && error.code || ''} ${error && error.message || ''}`;
  return /InvalidCredentials|InvalidAccessKey|SecurityToken|SignatureDoesNotMatch|NoPermission|Unauthorized|Forbidden|(?:^|[^A-Za-z])RAM(?:$|[^A-Za-z])|授权|权限/i.test(text);
}

function isNoContentError(error) {
  const text = `${error && error.code || ''} ${error && error.message || ''}`;
  return /InvalidImage\.Content|NoContent|NoRecognized|RecognizeFailed|Unrecognized|未识别|未检测|无法识别|无姓名/i.test(text);
}

function mapProviderError(error) {
  if (error instanceof HttpError) {
    if (error.code === UNREADABLE_CODE || error.status === 422) return unreadableError();
    if (error.status === 503) return providerUnavailableError(503);
  }
  if (isNoContentError(error)) return unreadableError();
  if (isCredentialError(error)) return providerUnavailableError(503);
  return providerUnavailableError(502);
}

function assertSuccessfulResponse(raw) {
  if (!raw || typeof raw !== 'object') return;
  if (raw.statusCode >= 400) {
    const error = new Error('OCR HTTP failure');
    error.code = `OCR_HTTP_${raw.statusCode}`;
    throw error;
  }
  const body = raw.body;
  if (body && body.code != null && String(body.code) !== '200') {
    const providerError = {
      code: String(body.code).slice(0, 80),
      message: typeof body.message === 'string' ? body.message.slice(0, 500) : ''
    };
    const error = new Error('OCR provider returned an error');
    if (isNoContentError(providerError)) error.code = 'NO_CONTENT';
    else if (isCredentialError(providerError)) error.code = 'OCR_CREDENTIAL_ERROR';
    else error.code = providerError.code;
    throw error;
  }
}

function assertImageBuffer(buffer, label) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new HttpError(400, `请上传${label}`, IMAGE_INVALID_CODE);
  }
}

function runtimeOptions(options = {}) {
  const timeout = Number(options.timeoutMs || config.aliyun.ocrTimeoutMs || 8000);
  return new RuntimeOptions({ connectTimeout: timeout, readTimeout: timeout });
}

async function requestViapi(AdvanceRequestClass, advanceMethod, buffer, options = {}) {
  const client = options.client || getViapiOcrClient();
  if (typeof client[advanceMethod] !== 'function') {
    const error = new Error('OCR method unavailable');
    error.code = 'OCR_METHOD_MISSING';
    throw error;
  }

  const request = new AdvanceRequestClass();
  request.imageURLObject = Readable.from(buffer);
  if (options.side) request.side = options.side;

  const response = await client[advanceMethod](request, runtimeOptions(options));
  assertSuccessfulResponse(response);
  return response;
}

async function defaultRecognizeLicense(buffer, options = {}) {
  return requestViapi(
    ViapiOcr.RecognizeBusinessLicenseAdvanceRequest,
    'recognizeBusinessLicenseAdvance',
    buffer,
    options
  );
}

async function defaultRecognizeIdFront(buffer, options = {}) {
  return requestViapi(
    ViapiOcr.RecognizeIdentityCardAdvanceRequest,
    'recognizeIdentityCardAdvance',
    buffer,
    { ...options, side: 'face' }
  );
}

async function defaultRecognizeIdBack(buffer, options = {}) {
  return requestViapi(
    ViapiOcr.RecognizeIdentityCardAdvanceRequest,
    'recognizeIdentityCardAdvance',
    buffer,
    { ...options, side: 'back' }
  );
}

async function recognizeBusinessLicense(buffer, options = {}) {
  assertImageBuffer(buffer, '营业执照照片');
  const provider = options.recognizeLicense || ((image) => defaultRecognizeLicense(image, options));

  let raw;
  try {
    raw = await provider(buffer, options);
    assertSuccessfulResponse(raw);
  } catch (error) {
    throw mapProviderError(error);
  }

  const result = parseBusinessLicense(raw);
  if (!result.licenseName || !result.legalPerson || !result.creditCode) {
    throw unreadableError();
  }
  return result;
}

function frontFromCombinedResult(result) {
  if (Array.isArray(result)) return result[0];
  if (result && typeof result === 'object') {
    if (Object.prototype.hasOwnProperty.call(result, 'front')) return result.front;
    if (Object.prototype.hasOwnProperty.call(result, 'frontResponse')) return result.frontResponse;
    if (Object.prototype.hasOwnProperty.call(result, 'idFront')) return result.idFront;
  }
  return result;
}

async function recognizeIdCard(frontBuffer, backBuffer, options = {}) {
  assertImageBuffer(frontBuffer, '身份证人像面照片');
  assertImageBuffer(backBuffer, '身份证国徽面照片');

  let frontRaw;
  try {
    if (options.recognizeIdCards) {
      const combined = await options.recognizeIdCards(frontBuffer, backBuffer, options);
      frontRaw = frontFromCombinedResult(combined);
    } else {
      const frontProvider = options.recognizeIdFront
        || ((buffer) => defaultRecognizeIdFront(buffer, options));
      frontRaw = await frontProvider(frontBuffer, options);
    }
    assertSuccessfulResponse(frontRaw);
  } catch (error) {
    throw mapProviderError(error);
  }

  const result = parseIdCard(frontRaw);
  if (!result.idName) throw unreadableError();

  if (!options.recognizeIdCards) {
    try {
      const backProvider = options.recognizeIdBack
        || options.recognizeIdFront
        || ((buffer) => defaultRecognizeIdBack(buffer, options));
      // 国徽面不返回、不保存任何文字；仅确认该面可被供应商处理。
      const backRaw = await backProvider(backBuffer, options);
      assertSuccessfulResponse(backRaw);
    } catch (error) {
      throw mapProviderError(error);
    }
  }

  return result;
}

module.exports = {
  normalizeCreditCode,
  normalizePersonName,
  parseBusinessLicense,
  parseIdCard,
  recognizeBusinessLicense,
  recognizeIdCard
};
