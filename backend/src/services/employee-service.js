const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound, HttpError } = require('../lib/http-error');
const { VALID_ROLES, normalizeRoles, roleLabels } = require('../domain/permissions');
const { recordAudit } = require('./audit-service');

const INVITE_TTL_MS = 24 * 60 * 60 * 1000;

function normalizeInviteCode(code) {
  return String(code || '').replace(/[\s-]/g, '').toUpperCase();
}

function hashInviteCode(code) {
  return crypto.createHash('sha256').update(normalizeInviteCode(code)).digest('hex');
}

function generateInviteCode() {
  // 去掉易混字符；分组便于店员输入，数据库只保存去横线后的高熵随机码哈希。
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (let i = 0; i < 12; i += 1) raw += alphabet[bytes[i] % alphabet.length];
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function parseRoles(input) {
  const roles = normalizeRoles(input);
  if (!roles.length) throw badRequest('请选择一个角色');
  if (roles.some((role) => !VALID_ROLES.includes(role))) throw badRequest('包含无效角色');
  // 老板已含全部权限，兼岗提交时收敛为单一角色。
  return roles.includes('owner') ? ['owner'] : ['staff'];
}

function employeeView(employee, options = {}) {
  const view = {
    id: employee.id,
    name: employee.name,
    roles: normalizeRoles(employee.roles),
    status: employee.status,
    wechatBound: !!employee.wechatOpenId,
    wechatBoundAt: employee.wechatBoundAt ? new Date(employee.wechatBoundAt).getTime() : null,
    createdAt: employee.createdAt ? new Date(employee.createdAt).getTime() : null
  };
  if (options.includePhone) view.phone = employee.phone || '';
  return view;
}

async function listEmployees(storeId, options = {}) {
  const employees = await prisma.employee.findMany({
    where: { storeId },
    orderBy: [{ status: 'asc' }, { createdAt: 'asc' }]
  });
  return { employees: employees.map((employee) => employeeView(employee, options)) };
}

async function lockActiveEmployees(tx, storeId) {
  // 锁定本店全部启用员工，并用同一套角色规范化逻辑统计老板；
  // 避免 LIKE 误匹配无效角色，也避免普通 count 使用旧事务快照。
  return tx.$queryRaw(Prisma.sql`
    SELECT id, name, roles, status, wechatOpenId FROM Employee
    WHERE storeId = ${storeId} AND status = 'active'
    FOR UPDATE
  `);
}

function activeOwners(employees) {
  return employees.filter((employee) => normalizeRoles(employee.roles).includes('owner'));
}

function assertCurrentOwner(actor) {
  if (!actor || actor.status !== 'active' || !normalizeRoles(actor.roles).includes('owner')) {
    throw new HttpError(403, '当前角色无此操作权限', 'FORBIDDEN');
  }
}

function assertNotSelf(auth, employeeId, action) {
  // employeeId 使用数据库返回的真实大小写；MySQL 主键比较本身可能不区分大小写。
  if (String(auth.employeeId).toLowerCase() === String(employeeId).toLowerCase()) {
    throw badRequest(`不能${action}当前登录的自己`);
  }
}

async function createEmployee(payload, auth) {
  const name = String(payload.name || '').trim();
  if (!name || name.length > 40) throw badRequest('请填写员工姓名');
  const roles = parseRoles(payload.roles);
  const phone = payload.phone === undefined ? '' : String(payload.phone || '').trim().slice(0, 20);
  const employee = await prisma.$transaction(async (tx) => {
    const employees = await lockActiveEmployees(tx, auth.storeId);
    assertCurrentOwner(employees.find((item) => item.id.toLowerCase() === String(auth.employeeId).toLowerCase()));
    const created = await tx.employee.create({
      data: {
        id: `u_${crypto.randomUUID()}`,
        storeId: auth.storeId,
        name,
        phone: phone || null,
        roles: roles.join(','),
        status: 'active'
      }
    });
    await recordAudit(tx, {
      auth,
      action: 'employee.created',
      text: `新增员工 ${name}（${roleLabels(roles).join('/')}）`
    });
    return created;
  });
  return { employee: employeeView(employee, { includePhone: true }) };
}

async function updateEmployee(employeeId, payload, auth) {
  const result = await prisma.$transaction(async (tx) => {
    const employees = await lockActiveEmployees(tx, auth.storeId);
    assertCurrentOwner(employees.find((item) => item.id.toLowerCase() === String(auth.employeeId).toLowerCase()));
    const current = await tx.employee.findFirst({ where: { id: employeeId, storeId: auth.storeId } });
    if (!current) throw notFound('员工不存在');

    const nextRoles = payload.roles === undefined ? normalizeRoles(current.roles) : parseRoles(payload.roles);
    const nextStatus = payload.status === undefined ? current.status : payload.status;
    if (!['active', 'disabled'].includes(nextStatus)) throw badRequest('员工状态不正确');
    const removingOwner = current.status === 'active'
      && normalizeRoles(current.roles).includes('owner')
      && (!nextRoles.includes('owner') || nextStatus !== 'active');

    if (removingOwner) {
      assertNotSelf(auth, current.id, '停用或移除自己的老板角色');
      const owners = activeOwners(employees);
      const otherOwners = owners.filter((owner) => owner.id.toLowerCase() !== current.id.toLowerCase()).length;
      if (otherOwners < 1) throw conflict('门店至少需要保留一个启用中的老板');
    }
    if (payload.status === 'disabled') assertNotSelf(auth, current.id, '停用');

    const data = {};
    if (payload.name !== undefined) {
      const name = String(payload.name || '').trim();
      if (!name || name.length > 40) throw badRequest('请填写员工姓名');
      data.name = name;
    }
    if (payload.phone !== undefined) {
      data.phone = String(payload.phone || '').trim().slice(0, 20) || null;
    }
    if (payload.roles !== undefined) data.roles = nextRoles.join(',');
    if (payload.status !== undefined) data.status = nextStatus;
    if (payload.status !== undefined && nextStatus !== current.status) {
      // 停用和重新启用都撤销此前签发的 JWT；角色调整仍实时降权，不轮换纪元。
      data.authEpoch = { increment: 1 };
    }

    const updated = await tx.employee.update({ where: { id: current.id }, data });
    const changes = [];
    if (data.name && data.name !== current.name) changes.push(`姓名改为 ${data.name}`);
    if (data.roles && data.roles !== current.roles) changes.push(`角色改为 ${roleLabels(nextRoles).join('/')}`);
    if (data.status && data.status !== current.status) changes.push(data.status === 'disabled' ? '已停用' : '已启用');
    await recordAudit(tx, {
      auth,
      action: 'employee.updated',
      text: `员工 ${current.name}：${changes.join('，') || '资料无变化'}`
    });
    return updated;
  });
  return { employee: employeeView(result, { includePhone: true }) };
}

async function unbindEmployee(employeeId, auth) {
  const result = await prisma.$transaction(async (tx) => {
    const employees = await lockActiveEmployees(tx, auth.storeId);
    assertCurrentOwner(employees.find((item) => item.id.toLowerCase() === String(auth.employeeId).toLowerCase()));
    const current = await tx.employee.findFirst({ where: { id: employeeId, storeId: auth.storeId } });
    if (!current) throw notFound('员工不存在');
    assertNotSelf(auth, current.id, '解绑');
    if (!current.wechatOpenId) throw badRequest('该员工尚未绑定微信');
    const updated = await tx.employee.update({
      where: { id: current.id },
      data: {
        wechatOpenId: null,
        wechatUnionId: null,
        wechatBoundAt: null,
        authEpoch: { increment: 1 }
      }
    });
    await tx.employeeInvite.updateMany({
      where: { employeeId, usedAt: null, revokedAt: null },
      data: { revokedAt: new Date() }
    });
    await recordAudit(tx, {
      auth,
      action: 'employee.wechat_unbound',
      text: `已解除员工 ${current.name} 的微信绑定`
    });
    return updated;
  });
  return { employee: employeeView(result, { includePhone: true }) };
}

async function createInvite(employeeId, auth) {
  const bindCode = generateInviteCode();
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
  const invite = await prisma.$transaction(async (tx) => {
    const employees = await lockActiveEmployees(tx, auth.storeId);
    assertCurrentOwner(employees.find((item) => item.id.toLowerCase() === String(auth.employeeId).toLowerCase()));
    const employee = await tx.employee.findFirst({ where: { id: employeeId, storeId: auth.storeId } });
    if (!employee) throw notFound('员工不存在');
    if (employee.status !== 'active') throw conflict('请先启用员工再生成绑定码');
    await tx.employeeInvite.updateMany({
      where: { employeeId, usedAt: null, revokedAt: null },
      data: { revokedAt: new Date() }
    });
    const created = await tx.employeeInvite.create({
      data: {
        storeId: auth.storeId,
        employeeId,
        codeHash: hashInviteCode(bindCode),
        expiresAt,
        createdById: auth.employeeId
      }
    });
    await recordAudit(tx, {
      auth,
      action: 'employee.invite_created',
      text: `为员工 ${employee.name} 生成一次性微信绑定码`
    });
    return { created, employee };
  });
  return {
    invite: {
      id: invite.created.id,
      employeeId,
      bindCode,
      expiresAt: expiresAt.getTime()
    },
    employee: employeeView(invite.employee, { includePhone: true })
  };
}

module.exports = {
  INVITE_TTL_MS,
  normalizeInviteCode,
  hashInviteCode,
  generateInviteCode,
  parseRoles,
  employeeView,
  listEmployees,
  createEmployee,
  updateEmployee,
  unbindEmployee,
  createInvite
};
