require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');
const config = require('../src/config');

config.authMode = 'jwt';
config.jwtSecret = 'store-onboarding-http-test-secret-32';
let storageDir;
config.storage.driver = 'local';

const app = require('../src/app');
const prisma = require('../src/lib/prisma');
const ocr = require('../src/services/certification-ocr-service');

const suffix = crypto.randomUUID().slice(0, 8);
const openid = `openid_onboarding_http_${suffix}`;
const storeIds = [];
let server;
let base;
let checks = 0;

function check(name, condition, extra) {
  assert.ok(condition, `${name}${extra ? `: ${JSON.stringify(extra)}` : ''}`);
  checks += 1;
  console.log(`PASS ${checks}. ${name}`);
}

function bindTicket(value = openid) {
  return jwt.sign(
    { aud: 'merchant-bind', openid: value, unionid: '', jti: crypto.randomUUID() },
    config.jwtSecret,
    { expiresIn: '10m', issuer: 'zhejian-merchant' }
  );
}

function tokenFor(employee) {
  return jwt.sign({
    aud: 'merchant', storeId: employee.storeId, employeeId: employee.id,
    authEpoch: employee.authEpoch || 1
  }, config.jwtSecret, { expiresIn: '1h', issuer: 'zhejian-merchant' });
}

async function request(url, options = {}) {
  const headers = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body;
  if (options.form) {
    body = options.form;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(base + url, {
    method: options.method || 'GET',
    headers,
    body
  });
  const json = await response.json();
  return { status: response.status, ...json };
}

function registration(overrides = {}) {
  return {
    name: `HTTP入驻店${suffix}`,
    address: '杭州市临平区入驻测试路 88 号',
    ownerName: '入驻老板',
    phone: '13800000000',
    ...overrides
  };
}

async function createStore(token, label, requestId = crypto.randomUUID()) {
  const result = await request('/merchant/stores', {
    token,
    method: 'POST',
    body: registration({ name: `HTTP${label}${suffix}`, requestId })
  });
  assert.equal(result.status, 201, JSON.stringify(result));
  storeIds.push(result.data.store.id);
  return { ...result.data, requestId };
}

async function createOrder(token) {
  const result = await request('/merchant/orders', { token, method: 'POST', body: {} });
  assert.equal(result.status, 201, JSON.stringify(result));
  return result.data;
}

async function createCase(orderId, storeId, privacyPassed = true) {
  return prisma.publicCase.create({
    data: {
      orderId, storeId, title: '入驻公开门禁测试', vehicle: '测试车辆',
      symptom: '测试', solution: '测试', privacyPassed, status: 'draft',
      qualityScore: 80, contentEdited: true, summaryVersion: 2,
      reviewStatus: privacyPassed ? 'passed' : 'unreviewed',
      reviewBatches: privacyPassed ? {
        create: {
          contentVersion: 1, scope: 'all', status: 'passed', completedAt: new Date()
        }
      } : undefined
    }
  });
}

async function uploadCertification(token, kind) {
  const form = new FormData();
  form.append('kind', kind);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZrX8AAAAASUVORK5CYII=', 'base64');
  form.append('image', new Blob([png], { type: 'image/png' }), `${kind}.png`);
  return request('/merchant/certification/uploads', { token, method: 'POST', form });
}

async function cleanup() {
  if (!storeIds.length) return;
  const ids = { in: storeIds };
  const cases = await prisma.publicCase.findMany({ where: { storeId: ids }, select: { id: true } });
  const caseIds = cases.map((item) => item.id);
  await prisma.caseReviewBatch.deleteMany({ where: { caseId: { in: caseIds } } });
  await prisma.caseImage.deleteMany({ where: { caseId: { in: caseIds } } });
  await prisma.caseSection.deleteMany({ where: { caseId: { in: caseIds } } });
  await prisma.publicCase.deleteMany({ where: { storeId: ids } });
  await prisma.auditTrail.deleteMany({ where: { storeId: ids } });
  await prisma.appointment.deleteMany({ where: { storeId: ids } });
  await prisma.repairOrder.deleteMany({ where: { storeId: ids } });
  await prisma.vehicle.deleteMany({ where: { storeId: ids } });
  await prisma.employeeInvite.deleteMany({ where: { storeId: ids } });
  await prisma.employee.deleteMany({ where: { storeId: ids } });
  await prisma.storeCertification.deleteMany({ where: { storeId: ids } });
  await prisma.storeRegistration.deleteMany({ where: { storeId: ids } });
  await prisma.store.deleteMany({ where: { id: ids } });
}

(async () => {
  storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhejian-cert-http-'));
  config.storage.localDir = storageDir;
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
  config.storage.publicBaseUrl = `${base}/files`;
  const originalOcr = {
    license: ocr.recognizeBusinessLicense,
    id: ocr.recognizeIdCard
  };

  try {
    const invalidTicket = await request('/merchant/auth/register-store', {
      method: 'POST', body: { ...registration(), bindTicket: 'invalid' }
    });
    check('无效微信票据不能注册', invalidTicket.status === 401 && invalidTicket.code === 'BIND_TICKET_INVALID', invalidTicket);

    const ticket = bindTicket();
    const invalidPayload = await request('/merchant/auth/register-store', {
      method: 'POST', body: { ...registration({ name: 'x' }), bindTicket: ticket }
    });
    check('注册参数错误返回 400', invalidPayload.status === 400, invalidPayload);

    const payload = registration();
    const [first, concurrent] = await Promise.all([
      request('/merchant/auth/register-store', { method: 'POST', body: { ...payload, bindTicket: ticket } }),
      request('/merchant/auth/register-store', { method: 'POST', body: { ...payload, bindTicket: ticket } })
    ]);
    check('同一票据并发注册只创建一店一老板并返回 JWT',
      first.status === 201 && concurrent.status === 201
      && first.data.store.id === concurrent.data.store.id
      && first.data.user.roles.includes('owner') && !!first.data.token,
      { first: first.status, concurrent: concurrent.status });
    const ownerA = first.data;
    storeIds.push(ownerA.store.id);
    const tokenA = ownerA.token;
    const dbOwnerA = await prisma.employee.findUnique({ where: { id: ownerA.user.id } });
    check('首个老板已绑定微信且审计落库', dbOwnerA.wechatOpenId === openid && dbOwnerA.authEpoch === 1
      && await prisma.auditTrail.count({ where: { storeId: ownerA.store.id, action: 'store.registered' } }) === 1);

    const duplicate = await request('/merchant/auth/register-store', {
      method: 'POST', body: { ...payload, bindTicket: ticket }
    });
    check('注册网络重试返回原门店', duplicate.status === 201 && duplicate.data.store.id === ownerA.store.id);

    const openedB = await createStore(tokenA, 'B');
    const ownerB = openedB;
    const tokenB = ownerB.token;
    check('已登录老板可开第二店，会话包含两店', ownerB.stores.length === 2
      && ownerB.stores.some((item) => item.store.id === ownerA.store.id)
      && ownerB.stores.some((item) => item.store.id === ownerB.store.id));
    const retryB = await request('/merchant/stores', {
      token: tokenA, method: 'POST',
      body: registration({ name: `HTTPB${suffix}`, requestId: openedB.requestId })
    });
    check('已登录开店同一 requestId 重试不重复建店', retryB.status === 201
      && retryB.data.store.id === ownerB.store.id, retryB);

    const switched = await request('/merchant/auth/switch-store', {
      token: tokenA, method: 'POST', body: { employeeId: ownerB.user.id }
    });
    check('切换到第二店签发目标店 token', switched.status === 200
      && switched.data.store.id === ownerB.store.id
      && switched.data.user.id === ownerB.user.id
      && switched.data.token !== tokenA, switched);
    const tokenBSwitched = switched.data.token;

    const orderA = await createOrder(tokenA);
    const orderB = await createOrder(tokenB);
    const crossA = await request(`/merchant/orders/${orderB.id}`, { token: tokenA });
    const crossB = await request(`/merchant/orders/${orderA.id}`, { token: tokenB });
    check('两家门店工单双向隔离', crossA.status === 404 && crossB.status === 404, { crossA, crossB });

    const staffB = await prisma.employee.create({
      data: {
        id: `u_http_staff_${suffix}`,
        storeId: ownerB.store.id, name: 'HTTP员工', roles: 'staff', status: 'active',
        wechatOpenId: `openid_staff_${suffix}`, authEpoch: 1
      }
    });
    const staffToken = tokenFor(staffB);
    const staffRead = await request('/merchant/store', { token: staffToken });
    const staffPatch = await request('/merchant/store', {
      token: staffToken, method: 'PATCH', body: { name: '员工越权改名' }
    });
    const staffCert = await request('/merchant/certification', { token: staffToken });
    const staffSubmit = await request('/merchant/certification', {
      token: staffToken, method: 'POST', body: {}
    });
    const staffUpload = await uploadCertification(staffToken, 'license');
    const genericForm = new FormData();
    genericForm.append('method', 'certification');
    genericForm.append('image', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'cert.png');
    const genericUpload = await request('/merchant/uploads/images', {
      token: staffToken, method: 'POST', form: genericForm
    });
    check('员工可读门店但不能改资料或管理证件，通用上传也不能指定认证用途', staffRead.status === 200
      && staffPatch.status === 403 && staffCert.status === 403
      && staffSubmit.status === 403 && staffUpload.status === 403
      && genericUpload.status === 400,
      { staffPatch, staffCert, staffSubmit, staffUpload, genericUpload });

    const patched = await request('/merchant/store', {
      token: tokenB, method: 'PATCH', body: { phone: '0571-88886666', address: '第二店新地址 1 号' }
    });
    check('老板可更新第二店资料', patched.status === 200 && patched.data.store.phone === '0571-88886666');
    const nameOnly = await request('/merchant/store', {
      token: tokenB, method: 'PATCH', body: { name: `HTTP第二店改名${suffix}` }
    });
    check('只改名称不会清空电话和地址', nameOnly.status === 200
      && nameOnly.data.store.phone === '0571-88886666'
      && nameOnly.data.store.address === '第二店新地址 1 号');

    const initialCert = await request('/merchant/certification', { token: tokenB });
    const initialText = JSON.stringify(initialCert);
    check('认证查询初始化且不泄露内部字段', initialCert.status === 200
      && initialCert.data.certification.status === 'none'
      && !/licenseKey|idFrontKey|idBackKey|wechatOpenId|openid|merchant-photos/.test(initialText), initialCert);

    for (const kind of ['license', 'idFront', 'idBack']) {
      const uploaded = await uploadCertification(tokenB, kind);
      const text = JSON.stringify(uploaded);
      check(`${kind} 上传成功且响应不含存储 key`, uploaded.status === 201
        && !!uploaded.data.previewUrl
        && !/licenseKey|idFrontKey|idBackKey|merchant-photos|"key"/.test(text), uploaded);
    }
    const storedCert = await prisma.storeCertification.findUnique({ where: { storeId: ownerB.store.id } });
    check('三张证件仅保存到当前门店私有路径', !!storedCert
      && [storedCert.licenseKey, storedCert.idFrontKey, storedCert.idBackKey]
        .every((key) => key.startsWith(`merchant-photos/${ownerB.store.id}/certification/`)));

    const licensePreview = await request('/merchant/certification', { token: tokenB });
    const previewUrl = licensePreview.data.certification.images.license;
    const preview = await fetch(previewUrl);
    check('老板限时预览地址可读取且不含内部存储路径', preview.status === 200
      && String(preview.headers.get('content-type') || '').startsWith('image/')
      && !previewUrl.includes('merchant-photos') && !previewUrl.includes('key='),
      { status: preview.status, contentType: preview.headers.get('content-type'), body: await preview.text() });
    const badSignature = await fetch(previewUrl.replace(/signature=[^&]+/, 'signature=bad'));
    check('错误签名不能读取证件', badSignature.status === 403);

    const blockedCase = await createCase(orderB.id, ownerB.store.id, true);
    const blockedPublish = await request(`/merchant/cases/${blockedCase.id}/publish`, {
      token: tokenB, method: 'POST', body: {}
    });
    const blockedDb = await prisma.publicCase.findUnique({ where: { id: blockedCase.id } });
    check('未认证公开返回稳定冲突且不改变案例状态', blockedPublish.status === 409
      && blockedPublish.data.certificationRequired === true
      && blockedPublish.data.certificationStatus === 'none'
      && blockedDb.status === 'draft', blockedPublish);
    const internalOrder = await request(`/merchant/orders/${orderB.id}`, { token: tokenB });
    check('未认证不阻断内部工单', internalOrder.status === 200);

    ocr.recognizeBusinessLicense = async () => ({
      licenseName: 'HTTP入驻测试维修有限公司', legalPerson: '张三',
      creditCode: `91330110MA${suffix.slice(0, 4)}HTTP01`.slice(0, 18).padEnd(18, '0'),
      confidence: 0.98
    });
    ocr.recognizeIdCard = async () => ({ idName: '张三', confidence: 0.97 });
    const submitted = await request('/merchant/certification', {
      token: tokenB, method: 'POST',
      body: { licenseImage: 'license', idFrontImage: 'idFront', idBackImage: 'idBack' }
    });
    check('证件提交通过 OCR 与法人一致性校验', submitted.status === 200
      && submitted.data.certification.status === 'approved', submitted);
    check('认证响应不含证件号、openid、存储 key 或 OCR 原文',
      !/licenseKey|idFrontKey|idBackKey|wechatOpenId|openid|ocrRaw|rawResponse|idNumber/.test(JSON.stringify(submitted)));

    const published = await request(`/merchant/cases/${blockedCase.id}/publish`, {
      token: tokenB, method: 'POST', body: { expectedVersion: 1, confirmed: true }
    });
    check('认证通过且隐私机审通过后可公开', published.status === 200 && published.data.status === 'published', published);

    const privacyCase = await createCase(orderB.id, ownerB.store.id, false);
    const privacyBlocked = await request(`/merchant/cases/${privacyCase.id}/publish`, {
      token: tokenB, method: 'POST', body: {}
    });
    check('已认证但隐私未通过仍禁止公开', privacyBlocked.status === 409
      && (privacyBlocked.data.reasons || privacyBlocked.message), privacyBlocked);

    const replacement = await uploadCertification(tokenB, 'license');
    const afterReplacement = await prisma.storeCertification.findUnique({ where: { storeId: ownerB.store.id } });
    check('认证后换证件立即失效并释放信用代码占用', replacement.status === 201
      && afterReplacement.status === 'none' && afterReplacement.creditCode === null);

    const openedCResponse = await request('/merchant/auth/register-store', {
      method: 'POST',
      body: { ...registration({ name: `HTTP第三方店${suffix}` }), bindTicket: bindTicket(`openid_inviter_${suffix}`) }
    });
    assert.equal(openedCResponse.status, 201, JSON.stringify(openedCResponse));
    const openedC = openedCResponse.data;
    storeIds.push(openedC.store.id);
    const employeeC = await request('/merchant/employees', {
      token: openedC.token, method: 'POST', body: { name: '第二店邀请员工', roles: ['staff'] }
    });
    const inviteC = await request(`/merchant/employees/${employeeC.data.employee.id}/invites`, {
      token: openedC.token, method: 'POST', body: {}
    });
    const boundC = await request('/merchant/employees/bind-invite', {
      token: tokenA, method: 'POST',
      body: { employeeId: employeeC.data.employee.id, bindCode: inviteC.data.invite.bindCode }
    });
    check('已绑定其他门店的微信仍可接受新门店邀请', boundC.status === 200
      && boundC.data.store.id === openedC.store.id && boundC.data.stores.length >= 3, boundC);

    const duplicateEmployeeC = await request('/merchant/employees', {
      token: openedC.token, method: 'POST', body: { name: '同店重复微信', roles: ['staff'] }
    });
    const duplicateInvite = await request(`/merchant/employees/${duplicateEmployeeC.data.employee.id}/invites`, {
      token: openedC.token, method: 'POST', body: {}
    });
    const duplicateBind = await request('/merchant/employees/bind-invite', {
      token: tokenA, method: 'POST',
      body: {
        employeeId: duplicateEmployeeC.data.employee.id,
        bindCode: duplicateInvite.data.invite.bindCode
      }
    });
    check('同一门店不能把同一微信绑定到第二个员工', duplicateBind.status === 409, duplicateBind);

    const wrongIdentity = await request('/merchant/auth/switch-store', {
      token: tokenA, method: 'POST', body: { employeeId: staffB.id }
    });
    check('不能切换到其他微信的员工身份', wrongIdentity.status === 404, wrongIdentity);

    await prisma.employee.update({ where: { id: ownerB.user.id }, data: { status: 'disabled' } });
    const disabledSwitch = await request('/merchant/auth/switch-store', {
      token: tokenA, method: 'POST', body: { employeeId: ownerB.user.id }
    });
    const disabledToken = await request('/merchant/store', { token: tokenBSwitched });
    check('停用门店身份不可切换且旧 token 立即失效', disabledSwitch.status === 404
      && disabledToken.status === 401, { disabledSwitch, disabledToken });

    console.log(`STORE_ONBOARDING_HTTP_OK: ${checks} checks`);
  } finally {
    ocr.recognizeBusinessLicense = originalOcr.license;
    ocr.recognizeIdCard = originalOcr.id;
    await cleanup();
    await new Promise((resolve) => server.close(resolve));
    await prisma.$disconnect();
    await fs.rm(storageDir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error('STORE_ONBOARDING_HTTP_FAIL', error);
  process.exitCode = 1;
});
