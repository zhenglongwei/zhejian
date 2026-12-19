const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const prisma = require('../lib/prisma');
const { badRequest, conflict, HttpError, notFound } = require('../lib/http-error');
const { PERMISSIONS, assertPermission } = require('../domain/permissions');
const { recordAudit } = require('./audit-service');
const { sessionView, employeesByOpenId, employeeInclude, storeView } = require('./wechat-auth-service');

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
  const storeId = `s_${crypto.randomUUID()}`;
  const employeeId = `u_${crypto.randomUUID()}`;
  const idempotencyKey = crypto.createHash('sha256')
    .update(String(ticket.registrationKey || `openid:${openid}`)).digest('hex');

  try {
    const employee = await prisma.$transaction(async (tx) => {
      await tx.store.create({
        data: { id: storeId, name, address, phone, contactName: ownerName, status: 'active' }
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

async function getStore(auth) {
  const store = await prisma.store.findUnique({
    where: { id: auth.storeId },
    include: { certification: true }
  });
  if (!store) throw notFound('门店不存在');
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
  if (payload.publicProfile !== undefined) data.publicProfile = payload.publicProfile === true;
  if (payload.certificateNoteDefault !== undefined) {
    data.certificateNoteDefault = String(payload.certificateNoteDefault).trim();
  }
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
  normalizePhone,
  __testing: {
    clearRegistrationAttempts() {
      registrationAttempts.clear();
    }
  }
};
