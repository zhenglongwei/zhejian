const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const prisma = require('../lib/prisma');
const { badRequest, conflict, HttpError, notFound } = require('../lib/http-error');
const { PERMISSIONS, assertPermission } = require('../domain/permissions');
const { recordAudit } = require('./audit-service');
const { sessionView, employeesByOpenId, employeeInclude, storeView } = require('./wechat-auth-service');
const { normalizeProfileData } = require('./store-profile-service');
const publicCases = require('./public-case-service');
const { normalizePartPolicies } = require('../../../constants/part-types');
const { DAY_MS, SUBSCRIPTION_RULES } = require('../../../constants/subscription-plans');

function verifyBindTicket(ticket) {
  try {
    const payload = jwt.verify(String(ticket || ''), config.jwtSecret, {
      audience: 'merchant-bind',
      issuer: 'zhejian-merchant'
    });
    if (!payload.openid) throw new Error('missing openid');
    return payload;
  } catch (error) {
    throw new HttpError(401, '微信注册状态已过期，请重新登录', 'BIND_TICKET_INVALID');
  }
}

function normalizePhone(value) {
  const phone = String(value || '').trim();
  if (phone && !/^[0-9+\-()\s]{5,30}$/.test(phone)) {
    throw badRequest('联系电话格式不正确');
  }
  return phone;
}

const registrationAttempts = new Map();

async function registerStore(payload, bindTicket) {
  const ticket = verifyBindTicket(bindTicket);
  return registerWithIdentity(payload, ticket.openid, ticket.unionid, ticket.jti);
}

async function registerStoreForAuth(payload, auth, requestId) {
  if (config.authMode !== 'jwt' || !auth.wechatOpenId) {
    throw new HttpError(400, '当前身份未绑定微信，不能创建新店', 'WECHAT_BINDING_REQUIRED');
  }
  return registerWithIdentity(payload, auth.wechatOpenId, '', `auth:${auth.employeeId}:${requestId || crypto.randomUUID()}`);
}

async function registerWithIdentity(payload, openid, unionid, idempotencyKey) {
  const registrationKey = idempotencyKey || openid;
  if (registrationAttempts.has(registrationKey)) return registrationAttempts.get(registrationKey);
  const attempt = createStoreRegistration(payload, { openid, unionid, registrationKey });
  registrationAttempts.set(registrationKey, attempt);
  attempt.then(() => {
    // 成功结果保留短时间，覆盖网络重试；失败立即释放，允许修正后重新提交。
    setTimeout(() => registrationAttempts.delete(registrationKey), 10 * 60 * 1000).unref?.();
  }, () => {
    registrationAttempts.delete(registrationKey);
  });
  return attempt;
}

async function createStoreRegistration(payload, ticket) {
  const openid = String(ticket.openid);
  const unionid = ticket.unionid || '';
  const name = String(payload.name || '').trim();
  const address = String(payload.address || '').trim();
  const ownerName = String(payload.ownerName || '').trim();
  const phone = normalizePhone(payload.phone);
  const latitude = Number.isFinite(payload.latitude) ? payload.latitude : null;
  const longitude = Number.isFinite(payload.longitude) ? payload.longitude : null;
  const storeId = `s_${crypto.randomUUID()}`;
  const employeeId = `u_${crypto.randomUUID()}`;
  const idempotencyKey = crypto.createHash('sha256')
    .update(String(ticket.registrationKey || `openid:${openid}`)).digest('hex');

  try {
    const employee = await prisma.$transaction(async (tx) => {
      await tx.store.create({
        data: {
          id: storeId,
          name,
          address,
          phone,
          contactName: ownerName,
          status: 'active',
          latitude,
          longitude,
          // 新店注册起 7 天免费试用；到期后再 7 天宽限期，宽限期满锁 AI 助手与新开单。
          trialEndsAt: new Date(Date.now() + SUBSCRIPTION_RULES.trialDays * DAY_MS)
        }
      });
      const registration = await tx.storeRegistration.create({
        data: { idempotencyKey, openid, storeId }
      });
      const created = await tx.employee.create({
        data: {
          id: employeeId,
          storeId: registration.storeId,
          name: ownerName,
          phone: phone || null,
          roles: 'owner',
          status: 'active',
          authEpoch: 1,
          wechatOpenId: openid,
          wechatUnionId: unionid ? String(unionid).slice(0, 64) : null,
          wechatBoundAt: new Date()
        },
        include: employeeInclude
      });
      await recordAudit(tx, {
        auth: { storeId: registration.storeId, employeeId, actorName: ownerName },
        action: 'store.registered',
        text: `注册门店 ${name}，并创建首个老板账号`
      });
      await recordAudit(tx, {
        auth: { storeId: registration.storeId, employeeId, actorName: ownerName },
        action: 'employee.wechat_bound',
        text: `老板 ${ownerName} 在门店注册时绑定微信`
      });
      return created;
    });
    const memberships = await employeesByOpenId(openid);
    return {
      bound: true,
      ...sessionView(employee, memberships),
      alreadyRegistered: false
    };
  } catch (error) {
    if (error.code === 'P2002') {
      const existing = await findCompletedRegistration(ticket.registrationKey, openid);
      if (existing) return existing;
      throw conflict('注册发生并发冲突，请刷新后重试', 'STORE_REGISTRATION_CONFLICT');
    }
    throw error;
  }
}

async function findCompletedRegistration(registrationKey, openid) {
  const idempotencyKey = crypto.createHash('sha256')
    .update(String(registrationKey || `openid:${openid}`)).digest('hex');
  const registration = await prisma.storeRegistration.findUnique({ where: { idempotencyKey } });
  if (!registration || registration.openid !== openid) return null;
  const employee = await prisma.employee.findFirst({
    where: { storeId: registration.storeId, wechatOpenId: openid, roles: { contains: 'owner' } },
    include: employeeInclude
  });
  if (!employee) return null;
  const memberships = await employeesByOpenId(openid);
  return { bound: true, ...sessionView(employee, memberships), alreadyRegistered: true };
}

// 商家侧 AI 推荐力体检：只提示资料/案例证据缺口，不把「待补」当成发布拦截。
function buildRecommendationReadiness(store, profile = {}) {
  const photos = store.profilePhotos && typeof store.profilePhotos === 'object' ? store.profilePhotos : {};
  const hasPhotos = Object.values(photos).some((list) => Array.isArray(list) && list.length > 0);
  const qualification = store.qualification && typeof store.qualification === 'object' ? store.qualification : {};
  const policies = normalizePartPolicies(store.partsPolicy);
  const caseCount = Number(profile.caseCount) || 0;
  const partCaseCount = Number(profile.partUsage && profile.partUsage.caseCount) || 0;
  const items = [
    { key: 'contact', label: '名称、地址与电话', done: !!(store.name && store.address && store.phone), anchor: '#store-name' },
    { key: 'location', label: '地图坐标与营业时间', done: Number.isFinite(store.latitude) && Number.isFinite(store.longitude) && !!store.openingHours, anchor: '#store-hours' },
    { key: 'photos', label: '门头或车间实景', done: hasPhotos, anchor: '#store-photos' },
    { key: 'services', label: '服务与车型能力', done: (Array.isArray(store.services) && store.services.length > 0) && (Array.isArray(store.capabilities) && store.capabilities.length > 0), anchor: '#store-services' },
    { key: 'technicians', label: '技师团队', done: Array.isArray(store.technicians) && store.technicians.length > 0, anchor: '#store-technicians' },
    { key: 'qualification', label: '资质或证书', done: (Array.isArray(store.certificates) && store.certificates.length > 0) || !!qualification.type || qualification.newEnergy === true, anchor: '#store-qualification' },
    { key: 'invoice', label: '开票说明', done: !!String(store.invoiceNote || '').trim(), anchor: '#store-invoice' },
    { key: 'policy', label: '配件选择原则', done: policies.length > 0, anchor: '#store-parts-policy' },
    { key: 'official', label: '官方主页链接', done: Array.isArray(store.officialLinks) && store.officialLinks.length > 0, anchor: '#store-official-links' },
    { key: 'cases', label: '至少 1 篇公开案例', done: caseCount > 0, page: '/pages/cases/index' },
    { key: 'partRecord', label: '案例中记录配件类型', done: partCaseCount > 0, page: '/pages/cases/index' }
  ];
  const readyCount = items.filter((item) => item.done).length;
  return { readyCount, total: items.length, items, missing: items.filter((item) => !item.done) };
}

async function getStore(auth) {
  const store = await prisma.store.findUnique({
    where: { id: auth.storeId },
    include: { certification: true }
  });
  if (!store) throw notFound('门店不存在');
  let profile = {};
  if (store.status === 'active' && store.publicProfile !== false) {
    try {
      profile = await publicCases.getStoreProfile(auth.storeId);
    } catch (error) {
      profile = {};
    }
  }
  return { store: storeView({ store }), readiness: buildRecommendationReadiness(store, profile) };
}

// 极简案例企业信息页：沿用原门店资料的完整字段，排除平台认证（营业执照/认证状态）；
// 权限由路由按案例发布权限控制，普通员工也能维护用于案例展示的门店资料。
async function updateEnterpriseInfo(payload, auth) {
  const input = payload && typeof payload === 'object' ? payload : {};
  const raw = Object.assign({}, input);
  // 平台认证相关开关不随极简版企业信息开放。
  delete raw.showLicense;
  const { updateStoreSchema } = require('../schemas/store');
  const checked = updateStoreSchema.safeParse(raw);
  if (!checked.success) {
    const issue = checked.error.issues && checked.error.issues[0];
    throw badRequest((issue && issue.message) || '企业信息格式不正确');
  }
  const parsed = checked.data;
  const data = {};
  if (parsed.name !== undefined) {
    if (parsed.name.length < 2) throw badRequest('请填写企业名称');
    data.name = parsed.name;
  }
  if (parsed.address !== undefined) {
    if (parsed.address.length < 2) throw badRequest('请填写企业地址');
    data.address = parsed.address;
  }
  if (parsed.contactName !== undefined) {
    if (!parsed.contactName) throw badRequest('请填写联系人');
    data.contactName = parsed.contactName;
  }
  if (parsed.phone !== undefined) data.phone = normalizePhone(parsed.phone);
  if (parsed.city !== undefined) data.city = parsed.city;
  if (parsed.openingHours !== undefined) data.openingHours = parsed.openingHours;
  if (parsed.intro !== undefined) data.intro = parsed.intro;
  for (const key of ['services', 'capabilities', 'certificates']) {
    if (parsed[key] !== undefined) {
      data[key] = [...new Set((parsed[key] || []).map((value) => String(value).trim()).filter(Boolean))];
    }
  }
  Object.assign(data, normalizeProfileData(parsed, auth.storeId));
  if (parsed.publicProfile !== undefined) data.publicProfile = parsed.publicProfile === true;
  if (!Object.keys(data).length) throw badRequest('请填写企业信息');
  const store = await prisma.$transaction(async (tx) => {
    const result = await tx.store.updateMany({ where: { id: auth.storeId, status: 'active' }, data });
    if (result.count !== 1) throw notFound('门店不存在或已停用');
    const updated = await tx.store.findUnique({
      where: { id: auth.storeId },
      include: { certification: true }
    });
    await recordAudit(tx, {
      auth,
      action: 'store.enterprise_info_updated',
      text: `更新企业信息与门店资料：${Object.keys(data).join('、')}`
    });
    return updated;
  });
  return { store: storeView({ store }) };
}

async function updateStore(payload, auth) {
  assertPermission(auth.roles || [], PERMISSIONS.EMPLOYEE_MANAGE);
  const data = {};
  if (payload.name !== undefined) data.name = String(payload.name).trim();
  if (payload.address !== undefined) data.address = String(payload.address).trim();
  if (payload.contactName !== undefined) data.contactName = String(payload.contactName).trim();
  if (payload.phone !== undefined) data.phone = normalizePhone(payload.phone);
  if (payload.city !== undefined) data.city = String(payload.city).trim();
  if (payload.openingHours !== undefined) data.openingHours = String(payload.openingHours).trim();
  if (payload.intro !== undefined) data.intro = String(payload.intro).trim();
  for (const key of ['services', 'capabilities', 'certificates']) {
    if (payload[key] !== undefined) {
      data[key] = [...new Set((payload[key] || []).map((value) => String(value).trim()).filter(Boolean))];
    }
  }
  Object.assign(data, normalizeProfileData(payload, auth.storeId));
  if (payload.publicProfile !== undefined) data.publicProfile = payload.publicProfile === true;
  const store = await prisma.$transaction(async (tx) => {
    const result = await tx.store.updateMany({ where: { id: auth.storeId, status: 'active' }, data });
    if (result.count !== 1) throw notFound('门店不存在或已停用');
    const updated = await tx.store.findUnique({
      where: { id: auth.storeId },
      include: { certification: true }
    });
    await recordAudit(tx, {
      auth,
      action: 'store.updated',
      text: `更新门店资料：${Object.keys(data).join('、')}`
    });
    return updated;
  });
  return { store: storeView({ store }) };
}

module.exports = {
  registerStore,
  registerStoreForAuth,
  verifyBindTicket,
  getStore,
  updateStore,
  updateEnterpriseInfo,
  normalizePhone,
  buildRecommendationReadiness,
  __testing: {
    clearRegistrationAttempts() {
      registrationAttempts.clear();
    }
  }
};
