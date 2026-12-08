const prisma = require('../lib/prisma');
const config = require('../config');
const { badRequest, conflict, HttpError } = require('../lib/http-error');
const storage = require('./storage-service');
const { recordAudit } = require('./audit-service');
const ocr = require('./certification-ocr-service');

const MIN_CONFIDENCE = 0.8;

// viapi 不返回逐字段置信度：缺置信度不等于识别失败，只有供应商给了值才做阈值校验。
function providedConfidence(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function combinedConfidence(...values) {
  const numbers = values.filter((value) => typeof value === 'number');
  return numbers.length ? Math.min(...numbers) : null;
}
const CERT_FIELDS = [
  { input: 'licenseImage', column: 'licenseKey', kind: 'license' },
  { input: 'idFrontImage', column: 'idFrontKey', kind: 'idFront' },
  { input: 'idBackImage', column: 'idBackKey', kind: 'idBack' }
];

function publicView(certification) {
  const status = certification && certification.status ? certification.status : 'none';
  const view = {
    status,
    rejectReason: certification && certification.rejectReason ? certification.rejectReason : '',
    licenseName: certification && certification.licenseName ? certification.licenseName : '',
    legalPerson: certification && certification.legalPerson ? certification.legalPerson : '',
    idName: certification && certification.idName ? certification.idName : '',
    creditCode: certification && certification.creditCode ? certification.creditCode : '',
    ocrConfidence: certification && certification.ocrConfidence != null ? certification.ocrConfidence : null,
    submittedAt: certification && certification.submittedAt ? certification.submittedAt.getTime() : null,
    reviewedAt: certification && certification.reviewedAt ? certification.reviewedAt.getTime() : null,
    images: { license: '', idFront: '', idBack: '' }
  };
  if (certification) {
    for (const field of CERT_FIELDS) {
      if (certification[field.column]) {
        view.images[field.kind] = storage.signCertificationUrl(
          certification.storeId,
          field.kind,
          certification[field.column]
        );
      }
    }
  }
  return view;
}

async function getCertification(auth) {
  const certification = await prisma.storeCertification.findUnique({ where: { storeId: auth.storeId } });
  return { certification: publicView(certification || { storeId: auth.storeId }) };
}

async function saveUploadedImage(storeId, file) {
  const kind = String(file.bodyKind || '').trim();
  const column = CERT_FIELDS.find((field) => field.kind === kind)?.column;
  if (!column) throw badRequest('证件类型不正确');
  const existing = await prisma.storeCertification.findUnique({ where: { storeId } });
  if (existing && existing.status === 'pending') {
    throw conflict('证件正在识别中，请稍候再更换', 'CERTIFICATION_PENDING');
  }
  const result = await storage.saveImage(storeId, file.buffer, file.originalname, 'certification');
  // 上传草稿不是 OCR 提交，保持 none/rejected；已通过后换证件则立即收回公开资格。
  const invalidatesApproval = existing && existing.status === 'approved';
  await prisma.storeCertification.upsert({
    where: { storeId },
    update: {
      [column]: result.key,
      ...(invalidatesApproval ? {
        status: 'none',
        creditCode: null,
        rejectReason: '',
        reviewedAt: null
      } : {})
    },
    create: { storeId, [column]: result.key, status: 'none' }
  });
  return { previewUrl: storage.signCertificationUrl(storeId, kind) };
}

function assertFieldKeys(storeId, fields) {
  const prefix = `${config.storage.oss.prefix.replace(/^\/+|\/+$/g, '')}/${storeId}/certification/`;
  for (const field of CERT_FIELDS) {
    const key = fields[field.column];
    if (!key) throw badRequest('证件图片尚未上传完整');
    if (!String(key).startsWith(prefix)) throw badRequest('证件图片不属于当前门店，请重新上传');
  }
}

async function resolveSubmissionKeys(storeId, payload) {
  const certification = await prisma.storeCertification.findUnique({ where: { storeId } });
  const fields = {};
  for (const field of CERT_FIELDS) {
    const kind = String(payload[field.input] || '').trim();
    if (kind && kind !== field.kind) throw badRequest('证件类型不正确，请重新上传');
    fields[field.column] = certification && certification[field.column];
  }
  assertFieldKeys(storeId, fields);
  return fields;
}

// viapi 识别用 1600 宽 JPEG：原图 PNG 动辄 3MB，识别要 5-8 秒；缩放转码后 1-2 秒，字段结果一致。
const OCR_INPUT_PROCESS = 'image/resize,w_1600/format,jpg/quality,q_85';

async function readBuffer(key) {
  const image = await storage.readImageBuffer(key, { process: OCR_INPUT_PROCESS });
  if (image && image.buffer) return image.buffer;
  throw new HttpError(400, '证件图片读取失败，请重新上传', 'CERTIFICATE_READ_FAILED');
}

async function rejectSubmission(storeId, reason, fields, recognized = {}) {
  // 唯一列只承载已通过的信用代码；失败或待重试记录不能阻塞其他门店。
  const creditCode = null;
  return prisma.storeCertification.upsert({
    where: { storeId },
    update: {
      ...fields,
      status: 'rejected',
      rejectReason: String(reason).slice(0, 500),
      submittedAt: new Date(),
      reviewedAt: new Date(),
      licenseName: recognized.licenseName || null,
      legalPerson: recognized.legalPerson || null,
      creditCode,
      idName: recognized.idName || null,
      ocrConfidence: recognized.ocrConfidence != null ? recognized.ocrConfidence : (recognized.confidence || null)
    },
    create: {
      storeId,
      ...fields,
      status: 'rejected',
      rejectReason: String(reason).slice(0, 500),
      submittedAt: new Date(),
      reviewedAt: new Date(),
      licenseName: recognized.licenseName || null,
      legalPerson: recognized.legalPerson || null,
      creditCode,
      idName: recognized.idName || null,
      ocrConfidence: recognized.ocrConfidence != null ? recognized.ocrConfidence : (recognized.confidence || null)
    }
  });
}

async function submitCertification(payload, auth, dependencies = {}) {
  const fields = {
    licenseKey: payload.licenseKey,
    idFrontKey: payload.idFrontKey,
    idBackKey: payload.idBackKey
  };
  if (dependencies.resolveKeys) {
    Object.assign(fields, await dependencies.resolveKeys(auth.storeId, payload));
  } else if (!fields.licenseKey) {
    Object.assign(fields, await resolveSubmissionKeys(auth.storeId, payload));
  }
  assertFieldKeys(auth.storeId, fields);
  const recognizeLicense = dependencies.recognizeBusinessLicense || ocr.recognizeBusinessLicense;
  const recognizeId = dependencies.recognizeIdCard || ocr.recognizeIdCard;
  await prisma.storeCertification.upsert({
    where: { storeId: auth.storeId },
    update: { ...fields, status: 'pending', rejectReason: '', submittedAt: new Date() },
    create: { storeId: auth.storeId, ...fields, status: 'pending', creditCode: null, submittedAt: new Date() }
  });

  try {
    const licenseBuffer = await (dependencies.readBuffer || readBuffer)(fields.licenseKey);
    const license = await recognizeLicense(licenseBuffer);
    const creditCode = ocr.normalizeCreditCode(license.creditCode);
    const licenseConfidence = providedConfidence(license.confidence);
    if (!creditCode || !license.legalPerson
      || (licenseConfidence !== null && licenseConfidence < MIN_CONFIDENCE)) {
      throw new HttpError(422, '营业执照信息不清晰，请重新上传', 'LICENSE_OCR_UNREADABLE');
    }
    const occupied = await prisma.storeCertification.findUnique({ where: { creditCode } });
    if (occupied && occupied.storeId !== auth.storeId && occupied.creditCode) {
      await rejectSubmission(auth.storeId, '该统一社会信用代码已认证其他门店', fields, {
        licenseName: license.licenseName,
        legalPerson: license.legalPerson,
        creditCode,
        confidence: license.confidence
      });
      throw conflict('该统一社会信用代码已认证其他门店', 'CREDIT_CODE_OCCUPIED');
    }

    // 信用代码未占用后才读取/识别身份证，避免不必要的敏感信息处理。
    // 两面互不依赖，并行读取减少一次 OSS 往返。
    const bufferReader = dependencies.readBuffer || readBuffer;
    const [frontBuffer, backBuffer] = await Promise.all([
      bufferReader(fields.idFrontKey),
      bufferReader(fields.idBackKey)
    ]);
    const identity = await recognizeId(frontBuffer, backBuffer);
    const identityConfidence = providedConfidence(identity.confidence);
    if (!identity.idName
      || (identityConfidence !== null && identityConfidence < MIN_CONFIDENCE)) {
      throw new HttpError(422, '身份证信息不清晰，请重新上传', 'ID_CARD_OCR_UNREADABLE');
    }
    if (ocr.normalizePersonName(identity.idName) !== ocr.normalizePersonName(license.legalPerson)) {
      await rejectSubmission(auth.storeId, '营业执照法人与身份证姓名不一致', fields, {
        licenseName: license.licenseName,
        legalPerson: license.legalPerson,
        creditCode,
        idName: identity.idName,
        confidence: combinedConfidence(licenseConfidence, identityConfidence)
      });
      throw conflict('营业执照法人与身份证姓名不一致', 'LEGAL_PERSON_MISMATCH');
    }

    const certification = await prisma.storeCertification.update({
      where: { storeId: auth.storeId },
      data: {
        ...fields,
        status: 'approved',
        licenseName: license.licenseName || '',
        legalPerson: license.legalPerson,
        creditCode,
        idName: identity.idName,
        ocrConfidence: combinedConfidence(licenseConfidence, identityConfidence),
        rejectReason: null,
        reviewedAt: new Date()
      }
    });
    await recordAudit(prisma, {
      auth,
      action: 'store.certification_approved',
      text: '门店资质认证通过（OCR 信息一致性校验）'
    });
    return { certification: publicView(certification) };
  } catch (error) {
    const failure = error.code === 'P2002'
      ? conflict('该统一社会信用代码已认证其他门店', 'CREDIT_CODE_OCCUPIED')
      : error;
    const alreadyRecorded = failure.code === 'LEGAL_PERSON_MISMATCH';
    const status = Number(failure.status || failure.statusCode) || 500;
    const publicMessage = status >= 500
      ? '证件识别服务暂时不可用，请稍后重试；资料已保留'
      : (failure.message || '认证失败，请重新提交');
    if (failure.code === 'CREDIT_CODE_OCCUPIED' || !alreadyRecorded) {
      await rejectSubmission(auth.storeId, publicMessage, fields);
    }
    if (!alreadyRecorded && failure.code !== 'CREDIT_CODE_OCCUPIED') {
      await recordAudit(prisma, {
        auth,
        action: 'store.certification_rejected',
        text: `门店资质认证未通过：${publicMessage}`
      });
    }
    throw failure;
  }
}

module.exports = {
  MIN_CONFIDENCE,
  CERT_FIELDS,
  publicView,
  getCertification,
  saveUploadedImage,
  resolveSubmissionKeys,
  submitCertification
};
