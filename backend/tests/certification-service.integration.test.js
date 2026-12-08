const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const config = require('../src/config');
const prisma = require('../src/lib/prisma');
const stores = require('../src/services/store-service');
const certification = require('../src/services/certification-service');

const suffix = crypto.randomUUID().slice(0, 8);
const openid = `openid_cert_${suffix}`;
const storeIds = [];
const employeeIds = [];

function bindTicket() {
  const jwt = require('jsonwebtoken');
  return jwt.sign(
    { aud: 'merchant-bind', openid, unionid: '', jti: crypto.randomUUID() },
    config.jwtSecret,
    { expiresIn: '10m', issuer: 'zhejian-merchant' }
  );
}

function keys(storeId) {
  const base = `merchant-photos/${storeId}/certification/2026/12/07`;
  return {
    licenseKey: `${base}/license.jpg`,
    idFrontKey: `${base}/front.jpg`,
    idBackKey: `${base}/back.jpg`
  };
}

async function createStore(label) {
  const result = await stores.registerStore({
    name: `认证测试${label}${suffix}`,
    address: '测试地址 88 号',
    ownerName: '认证老板',
    phone: '13800000000'
  }, bindTicket());
  storeIds.push(result.store.id);
  employeeIds.push(result.user.id);
  return { storeId: result.store.id, auth: {
    storeId: result.store.id, employeeId: result.user.id, actorName: result.user.name, roles: ['owner']
  } };
}

let licenseSequence = 0;
const license = (overrides = {}) => {
  licenseSequence += 1;
  const serial = `${suffix.slice(0, 4)}${String(licenseSequence).padStart(4, '0')}`.toUpperCase();
  return {
    licenseName: '杭州测试维修有限公司',
    legalPerson: '张三',
    creditCode: `91330110MA${serial}`.padEnd(18, '0').slice(0, 18),
    confidence: 0.98,
    ...overrides
  };
};

const dependencies = (licenseValue, idValue, calls = {}) => ({
  readBuffer: async () => Buffer.from('fake-image'),
  recognizeBusinessLicense: async () => {
    calls.license = (calls.license || 0) + 1;
    return typeof licenseValue === 'function' ? licenseValue() : licenseValue;
  },
  recognizeIdCard: async () => {
    calls.id = (calls.id || 0) + 1;
    if (idValue instanceof Error) throw idValue;
    return idValue || { idName: '张三', confidence: 0.97 };
  }
});

test.before(() => {
  config.authMode = 'jwt';
  config.jwtSecret = 'test-jwt-secret-with-at-least-32-characters';
});

test.after(async () => {
  config.authMode = 'mock';
  await prisma.auditTrail.deleteMany({ where: { storeId: { in: storeIds } } });
  await prisma.storeCertification.deleteMany({ where: { storeId: { in: storeIds } } });
  await prisma.storeRegistration.deleteMany({ where: { storeId: { in: storeIds } } });
  await prisma.employee.deleteMany({ where: { id: { in: employeeIds } } });
  await prisma.store.deleteMany({ where: { id: { in: storeIds } } });
  await prisma.$disconnect();
});

test('信用代码占用时先拒绝且不调用身份证 OCR', async () => {
  const other = await createStore('占用方');
  const current = await createStore('当前');
  const creditCode = license().creditCode;
  await prisma.storeCertification.create({
    data: { storeId: other.storeId, status: 'approved', creditCode }
  });
  const calls = {};
  await assert.rejects(() => certification.submitCertification(keys(current.storeId), current.auth,
    dependencies(license({ creditCode }), null, calls)),
  (error) => error.code === 'CREDIT_CODE_OCCUPIED');
  assert.equal(calls.license, 1);
  assert.equal(calls.id, undefined);
  const saved = await prisma.storeCertification.findUnique({ where: { storeId: current.storeId } });
  assert.equal(saved.status, 'rejected');
});

test('法人不一致和低置信度均不通过并保留材料', async () => {
  const mismatch = await createStore('不一致');
  const mismatchLicense = license();
  const payload = keys(mismatch.storeId);
  await assert.rejects(() => certification.submitCertification(payload, mismatch.auth,
    dependencies(mismatchLicense, { idName: '李四', confidence: 0.99 })),
  (error) => error.code === 'LEGAL_PERSON_MISMATCH');
  let saved = await prisma.storeCertification.findUnique({ where: { storeId: mismatch.storeId } });
  assert.equal(saved.status, 'rejected');
  assert.equal(saved.idName, '李四');
  assert.ok(saved.licenseKey && saved.idFrontKey && saved.idBackKey);

  const low = await createStore('低置信度');
  const lowLicense = license({ confidence: 0.5 });
  await assert.rejects(() => certification.submitCertification(keys(low.storeId), low.auth,
    dependencies(lowLicense, null)),
  (error) => error.status === 422);
  saved = await prisma.storeCertification.findUnique({ where: { storeId: low.storeId } });
  assert.equal(saved.status, 'rejected');
});

test('已通过门店重试处于 pending 时仍占用代码，他店先被拦截且不识别身份证', async () => {
  const retryStore = await createStore('占用重试');
  const other = await createStore('占用他店');
  const approvedLicense = license();
  const payload = keys(retryStore.storeId);
  await certification.submitCertification(payload, retryStore.auth, dependencies(approvedLicense, null));
  await prisma.storeCertification.update({
    where: { storeId: retryStore.storeId }, data: { status: 'pending' }
  });

  const calls = {};
  await assert.rejects(() => certification.submitCertification(keys(other.storeId), other.auth,
    dependencies(approvedLicense, null, calls)),
  (error) => error.code === 'CREDIT_CODE_OCCUPIED');
  assert.equal(calls.id, undefined);

  const ownRetry = await certification.submitCertification(payload, retryStore.auth,
    dependencies(approvedLicense, null, calls));
  assert.equal(ownRetry.certification.status, 'approved');
  assert.equal(calls.id, 1, '当前店自身重试不应误判占用');
});

test('执照或身份证缺少置信度均失败关闭，不能按 1 放行', async () => {
  const noLicenseConfidence = await createStore('执照无置信度');
  await assert.rejects(() => certification.submitCertification(keys(noLicenseConfidence.storeId), noLicenseConfidence.auth,
    dependencies(license({ confidence: null }), null)),
  (error) => error.code === 'LICENSE_OCR_UNREADABLE');
  let saved = await prisma.storeCertification.findUnique({ where: { storeId: noLicenseConfidence.storeId } });
  assert.equal(saved.status, 'rejected');

  const noIdConfidence = await createStore('身份证无置信度');
  await assert.rejects(() => certification.submitCertification(keys(noIdConfidence.storeId), noIdConfidence.auth,
    dependencies(license(), { idName: '张三', confidence: null })),
  (error) => error.code === 'ID_CARD_OCR_UNREADABLE');
  saved = await prisma.storeCertification.findUnique({ where: { storeId: noIdConfidence.storeId } });
  assert.equal(saved.status, 'rejected');
});

test('正常认证通过，当前店重试允许，响应脱敏且审计可追踪', async () => {
  const current = await createStore('成功');
  const payload = keys(current.storeId);
  const approvedLicense = license();
  const result = await certification.submitCertification(payload, current.auth, dependencies(approvedLicense, null));
  assert.equal(result.certification.status, 'approved');
  assert.equal(result.certification.legalPerson, '张三');
  assert.equal(JSON.stringify(result).includes('licenseKey'), false);
  assert.equal(JSON.stringify(result).includes('idFrontKey'), false);
  assert.ok(result.certification.images.license.includes('/files/certification/'));
  assert.ok(result.certification.images.license.includes('/license?'));
  assert.ok(result.certification.images.idFront.includes('signature='));
  assert.equal(result.certification.images.license.includes(encodeURIComponent(payload.licenseKey)), false);

  const retry = await certification.submitCertification(payload, current.auth, dependencies(approvedLicense, null));
  assert.equal(retry.certification.status, 'approved');
  const audit = await prisma.auditTrail.findFirst({
    where: { storeId: current.storeId, action: 'store.certification_approved' }
  });
  assert.ok(audit);
  assert.equal(JSON.stringify(audit).includes(payload.licenseKey), false);
});

test('外部或跨店证件 key 被拒绝', async () => {
  const current = await createStore('图片校验');
  const payload = keys(current.storeId);
  payload.licenseKey = 'merchant-photos/s_other/certification/license.jpg';
  await assert.rejects(() => certification.submitCertification(payload, current.auth,
    dependencies(license(), null)), /不属于当前门店/);
});
