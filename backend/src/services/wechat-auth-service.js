const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const prisma = require('../lib/prisma');
const { HttpError, conflict } = require('../lib/http-error');
const { normalizeRoles, roleLabels } = require('../domain/permissions');
const { hashInviteCode } = require('./employee-service');
const { recordAudit } = require('./audit-service');
const { merchantProfileView } = require('./store-profile-service');
const { subscriptionView } = require('../domain/subscription');

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const BIND_CODE_TTL_MS = 10 * 60 * 1000;
const BIND_MAX_ATTEMPTS = 8;

// 绑定码失败记录只存在当前进程内；成功或过期后清理，不记录明文。
const bindAttempts = new Map();

function normalizeCode(code) {
  return String(code || '').trim();
}

function hashBindCode(code, openid) {
  return crypto.createHash('sha256').update(`${openid}:${code}`).digest('hex');
}

function checkBindRate(openid) {
  const now = Date.now();
  const current = bindAttempts.get(openid);
  if (current && current.resetAt <= now) bindAttempts.delete(openid);
  const record = bindAttempts.get(openid);
  if (record && record.count >= BIND_MAX_ATTEMPTS) {
    throw new HttpError(429, '绑定尝试次数过多，请 10 分钟后再试', 'BIND_RATE_LIMITED');
  }
}

function recordBindFailure(openid) {
  const now = Date.now();
  const current = bindAttempts.get(openid);
  if (!current || current.resetAt <= now) {
    bindAttempts.set(openid, { count: 1, resetAt: now + BIND_CODE_TTL_MS });
  } else {
    current.count += 1;
  }
}

async function code2Session(code) {
  const appId = config.wechat.appId;
  const appSecret = config.wechat.appSecret;
  if (!appId || !appSecret) {
    throw new HttpError(503, '微信登录尚未配置，请联系管理员', 'WECHAT_NOT_CONFIGURED');
  }
  if (!code || !/^[a-zA-Z0-9_-]{8,128}$/.test(String(code))) {
    throw new HttpError(400, '微信登录凭证无效，请重试', 'INVALID_WECHAT_CODE');
  }

  const params = new URLSearchParams({
    appid: appId,
    secret: appSecret,
    js_code: String(code),
    grant_type: 'authorization_code'
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.wechat.timeoutMs);
  let response;
  let data;
  try {
    response = await fetch(`https://api.weixin.qq.com/sns/jscode2session?${params}`, {
      signal: controller.signal
    });
    data = await response.json();
  } catch (error) {
    throw new HttpError(502, '微信登录服务暂时不可用，请稍后重试', 'WECHAT_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok || data.errcode || !data.openid) {
    // 不打印 code、secret 或微信完整响应。
    console.warn('[wechat-login] code2session failed', {
      httpStatus: response.status,
      errcode: data.errcode || null
    });
    const message = data.errcode === 40029
      ? '微信登录凭证已失效，请重试'
      : '微信登录失败，请稍后重试';
    throw new HttpError(401, message, 'WECHAT_LOGIN_FAILED');
  }

  return {
    openid: String(data.openid),
    unionid: data.unionid ? String(data.unionid) : ''
  };
}

function storeView(employee) {
  const certification = employee.store.certification;
  return {
    id: employee.store.id,
    name: employee.store.name,
    address: employee.store.address,
    phone: employee.store.phone,
    contactName: employee.store.contactName || '',
    city: employee.store.city || '',
    openingHours: employee.store.openingHours || '',
    intro: employee.store.intro || '',
    services: Array.isArray(employee.store.services) ? employee.store.services : [],
    capabilities: Array.isArray(employee.store.capabilities) ? employee.store.capabilities : [],
    certificates: Array.isArray(employee.store.certificates) ? employee.store.certificates : [],
    ...merchantProfileView(employee.store),
    publicProfile: employee.store.publicProfile !== false,
    certificationStatus: certification ? certification.status : 'none',
    // 认证通过后才有 creditCode（未通过时后端置空），老板可在门店资料查看自己的营业执照号。
    creditCode: certification && certification.creditCode ? certification.creditCode : '',
    licenseName: certification && certification.licenseName ? certification.licenseName : '',
    // 订阅状态（试用/使用中/宽限期/已到期）随会话下发，工作台与「我的」直接用，不再各自推算。
    subscription: subscriptionView(employee.store)
  };
}

function membershipView(employee) {
  return {
    employeeId: employee.id,
    name: employee.name,
    roles: normalizeRoles(employee.roles),
    store: storeView(employee),
    current: false
  };
}

function sessionView(employee, memberships) {
  const roles = normalizeRoles(employee.roles);
  return {
    token: jwt.sign(
      {
        aud: 'merchant',
        storeId: employee.storeId,
        employeeId: employee.id,
        name: employee.name,
        authEpoch: employee.authEpoch || 0
      },
      config.jwtSecret,
      { expiresIn: SESSION_TTL_SECONDS, issuer: 'zhejian-merchant' }
    ),
    user: {
      id: employee.id,
      name: employee.name,
      initial: employee.name.slice(0, 1),
      role: roles[0] || '',
      roles,
      roleLabel: roleLabels(roles).join(' / ') || '未分配角色'
    },
    store: storeView(employee),
    stores: (memberships || [employee]).map((item) => ({
      ...membershipView(item),
      current: item.id === employee.id
    })),
    expiresIn: SESSION_TTL_SECONDS
  };
}

const employeeInclude = { store: { include: { certification: true } } };

async function employeesByOpenId(openid) {
  return prisma.employee.findMany({
    where: { wechatOpenId: openid, status: 'active', store: { status: 'active' } },
    include: employeeInclude,
    orderBy: { createdAt: 'asc' }
  });
}

async function employeeByOpenId(openid) {
  const employees = await employeesByOpenId(openid);
  return employees[0] || null;
}

async function wechatLogin(code, dependencies = {}) {
  const exchange = dependencies.code2Session || code2Session;
  const findEmployees = dependencies.employeesByOpenId
    || (dependencies.employeeByOpenId ? async (openid) => {
        const employee = await dependencies.employeeByOpenId(openid);
        return employee ? [employee] : [];
      } : employeesByOpenId);
  const session = await exchange(code);
  const employees = await findEmployees(session.openid);
  const employee = employees[0];
  if (!employee) {
    return {
      bound: false,
      // 一次性 loginTicket 只用于首次绑定，不能作为业务接口 JWT。
      bindTicket: jwt.sign(
        { aud: 'merchant-bind', openid: session.openid, unionid: session.unionid || '', jti: crypto.randomUUID() },
        config.jwtSecret,
        { expiresIn: '10m', issuer: 'zhejian-merchant' }
      )
    };
  }
  if (session.unionid && !employee.wechatUnionId) {
    await prisma.employee.update({
      where: { id: employee.id },
      data: { wechatUnionId: session.unionid.slice(0, 64) }
    });
  }
  return { bound: true, ...sessionView(employee, employees) };
}

async function bindWithInvite(ticket, employeeId, bindCode) {
  const codeHash = hashInviteCode(bindCode);
  const invite = await prisma.employeeInvite.findFirst({
    where: { codeHash },
    include: { employee: { include: { store: true } } },
    orderBy: { createdAt: 'desc' }
  });
  if (!invite) return false;
  if (invite.employeeId !== employeeId) {
    recordBindFailure(ticket.openid);
    throw new HttpError(401, '员工编号或绑定码不正确', 'BIND_FAILED');
  }
  if (invite.usedAt || invite.revokedAt || invite.expiresAt.getTime() <= Date.now()) {
    recordBindFailure(ticket.openid);
    throw new HttpError(401, '绑定码已失效，请联系老板重新生成', 'INVITE_EXPIRED');
  }
  const employee = invite.employee;
  if (!employee || employee.status !== 'active' || !employee.store || employee.store.status !== 'active') {
    recordBindFailure(ticket.openid);
    throw new HttpError(404, '员工编号不存在或已停用', 'EMPLOYEE_NOT_FOUND');
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const consumed = await tx.employeeInvite.updateMany({
        where: { id: invite.id, usedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() }
      });
      if (consumed.count !== 1) throw conflict('绑定码已使用或已过期', 'INVITE_EXPIRED');
      const bound = await tx.employee.updateMany({
        where: { id: employee.id, storeId: employee.storeId, status: 'active', wechatOpenId: null },
        data: {
          wechatOpenId: ticket.openid,
          wechatUnionId: ticket.unionid || null,
          wechatBoundAt: new Date(),
          authEpoch: { increment: 1 }
        }
      });
      if (bound.count !== 1) {
        recordBindFailure(ticket.openid);
        throw conflict('该员工已绑定其他微信，请联系管理员', 'EMPLOYEE_ALREADY_BOUND');
      }
      await recordAudit(tx, {
        auth: { storeId: employee.storeId, employeeId: employee.id, actorName: employee.name },
        action: 'employee.wechat_bound',
        text: `员工 ${employee.name} 通过专属绑定码绑定微信`
      });
      return true;
    });
    return result;
  } catch (error) {
    if (error.code === 'P2002') throw conflict('该员工或微信已绑定，请刷新后重试', 'BIND_CONFLICT');
    throw error;
  }
}

async function bindEmployee(payload, dependencies = {}) {
  const findByOpenId = dependencies.employeeByOpenId || employeeByOpenId;
  const findEmployee = dependencies.findEmployee || (async (where) => prisma.employee.findFirst(where));
  const updateEmployee = dependencies.updateEmployee || (async (args) => prisma.employee.updateMany(args));
  const bindCode = normalizeCode(payload.bindCode);
  const employeeId = String(payload.employeeId || '').trim();
  if (!employeeId || employeeId.length > 64) {
    throw new HttpError(400, '请输入员工编号', 'EMPLOYEE_ID_REQUIRED');
  }

  let ticket;
  if (dependencies.verifiedIdentity) {
    if (config.authMode !== 'jwt' || !dependencies.verifiedIdentity.wechatOpenId) {
      throw new HttpError(400, '当前身份未绑定微信，不能加入其他门店', 'WECHAT_BINDING_REQUIRED');
    }
    ticket = { openid: dependencies.verifiedIdentity.wechatOpenId, unionid: '' };
  } else {
    try {
      ticket = jwt.verify(String(payload.bindTicket || ''), config.jwtSecret, {
        audience: 'merchant-bind',
        issuer: 'zhejian-merchant'
      });
    } catch (error) {
      throw new HttpError(401, '微信登录状态已过期，请重新登录', 'BIND_TICKET_INVALID');
    }
  }
  if (!ticket.openid) throw new HttpError(401, '微信身份无效', 'BIND_TICKET_INVALID');
  checkBindRate(ticket.openid);

  // 同一微信可接受其他门店的邀请；是否同店重复绑定由目标员工和数据库唯一约束拦截。
  // 依赖注入的旧单元测试只验证全局码；真实环境优先查询专属码。
  if (!dependencies.findEmployee) {
    const inviteResult = await bindWithInvite(ticket, employeeId, bindCode);
    if (inviteResult) {
      const updated = await prisma.employee.findUnique({
        where: { id: employeeId },
        include: employeeInclude
      });
      if (!updated) throw new Error('绑定后未能读取员工会话');
      bindAttempts.delete(ticket.openid);
      return { bound: true, ...sessionView(updated, await employeesByOpenId(ticket.openid)) };
    }
  }

  if (!config.merchantBindCode || config.merchantBindCode.length < 12) {
    // 专属码未命中后同样属于一次失败尝试，不能借 503 绕过失败计数。
    recordBindFailure(ticket.openid);
    throw new HttpError(503, '首次绑定尚未开放，请联系老板生成专属绑定码', 'BIND_DISABLED');
  }
  const expected = hashBindCode(config.merchantBindCode, ticket.openid);
  const actual = hashBindCode(bindCode, ticket.openid);
  const expectedBuffer = Buffer.from(expected, 'hex');
  const actualBuffer = Buffer.from(actual, 'hex');
  if (actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, actualBuffer)) {
    recordBindFailure(ticket.openid);
    throw new HttpError(401, '员工编号或绑定码不正确', 'BIND_FAILED');
  }

  const employee = await findEmployee({
    where: { id: employeeId, status: 'active', store: { status: 'active' } },
    include: { store: true }
  });
  if (!employee) {
    recordBindFailure(ticket.openid);
    throw new HttpError(404, '员工编号不存在或已停用', 'EMPLOYEE_NOT_FOUND');
  }
  if (employee.wechatOpenId) {
    recordBindFailure(ticket.openid);
    throw new HttpError(409, '该员工已绑定其他微信，请联系管理员', 'EMPLOYEE_ALREADY_BOUND');
  }

  try {
    const bindData = {
      wechatOpenId: ticket.openid,
      wechatUnionId: ticket.unionid || null,
      wechatBoundAt: new Date(),
      authEpoch: { increment: 1 }
    };
    const result = dependencies.updateEmployee
      ? await updateEmployee({
          where: { id: employee.id, storeId: employee.storeId, status: 'active', wechatOpenId: null },
          data: bindData
        })
      : await prisma.$transaction(async (tx) => {
          const updated = await tx.employee.updateMany({
            where: { id: employee.id, storeId: employee.storeId, status: 'active', wechatOpenId: null },
            data: bindData
          });
          if (updated.count !== 1) {
            throw conflict('该员工已绑定其他微信，请联系管理员', 'EMPLOYEE_ALREADY_BOUND');
          }
          await recordAudit(tx, {
            auth: { storeId: employee.storeId, employeeId: employee.id, actorName: employee.name },
            action: 'employee.wechat_bound',
            text: `员工 ${employee.name} 通过全局绑定码绑定微信`
          });
          return updated;
        });
    if (result.count !== 1) {
      throw new HttpError(409, '该员工已绑定其他微信，请联系管理员', 'EMPLOYEE_ALREADY_BOUND');
    }
    const updated = dependencies.employeeByOpenId
      ? await findByOpenId(ticket.openid)
      : await prisma.employee.findUnique({ where: { id: employeeId }, include: employeeInclude });
    if (!updated) throw new Error('绑定后未能读取员工会话');
    bindAttempts.delete(ticket.openid);
    return {
      bound: true,
      ...sessionView(updated, dependencies.employeeByOpenId ? [updated] : await employeesByOpenId(ticket.openid))
    };
  } catch (error) {
    if (error.code === 'P2002') {
      throw new HttpError(409, '该员工或微信已绑定，请刷新后重试', 'BIND_CONFLICT');
    }
    throw error;
  }
}

async function currentSession(employeeId, storeId, verifiedAuth = null) {
  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, storeId, status: 'active', store: { status: 'active' } },
    include: { store: employeeInclude.store }
  });
  if (!employee) {
    throw new HttpError(401, '账号或登录会话已失效，请重新登录', 'UNAUTHORIZED');
  }
  if (config.authMode === 'jwt') {
    // 中间件已验证一次；二次读取后仍须比对同一 epoch，堵住两次查询间解绑/停用的续签窗口。
    const expectedEpoch = verifiedAuth ? verifiedAuth.authEpoch : employee.authEpoch;
    if (!employee.wechatOpenId || employee.authEpoch !== expectedEpoch) {
      throw new HttpError(401, '账号或登录会话已失效，请重新登录', 'UNAUTHORIZED');
    }
  }
  const memberships = config.authMode === 'jwt' && employee.wechatOpenId
    ? await employeesByOpenId(employee.wechatOpenId)
    : [employee];
  return sessionView(employee, memberships);
}

async function switchStore(auth, targetEmployeeId) {
  if (config.authMode !== 'jwt') {
    if (String(targetEmployeeId) !== String(auth.employeeId)) {
      throw new HttpError(403, 'mock 模式请使用演示身份切换', 'MOCK_SWITCH_UNSUPPORTED');
    }
    return currentSession(auth.employeeId, auth.storeId, auth);
  }
  const target = await prisma.employee.findFirst({
    where: {
      id: targetEmployeeId,
      wechatOpenId: auth.wechatOpenId,
      status: 'active',
      store: { status: 'active' }
    },
    include: employeeInclude
  });
  if (!target) throw new HttpError(404, '可切换的门店不存在、已解绑或已停用', 'STORE_MEMBERSHIP_NOT_FOUND');
  // 目标员工的当前 epoch 会写入新 token；不能用 A 店 epoch 与 B 店比较。
  const memberships = await employeesByOpenId(auth.wechatOpenId);
  return sessionView(target, memberships);
}

module.exports = {
  wechatLogin,
  bindEmployee,
  currentSession,
  switchStore,
  employeesByOpenId,
  employeeInclude,
  sessionView,
  storeView
};
