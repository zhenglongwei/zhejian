const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const prisma = require('../src/lib/prisma');
const employees = require('../src/services/employee-service');
const authService = require('../src/services/wechat-auth-service');
const jwt = require('jsonwebtoken');
const config = require('../src/config');

const STORE = 's_001';
const suffix = crypto.randomUUID().slice(0, 8);
let owner;
let managerAuth;
let tech;
let inviteCode;
let bindTicket;
const openid = `openid_test_${suffix}`;

test.before(async () => {
  owner = await prisma.employee.create({
    data: { id: `u_owner_${suffix}`, storeId: STORE, name: '权限测试老板', roles: 'owner', status: 'active' }
  });
  managerAuth = { storeId: STORE, employeeId: owner.id, actorName: owner.name, roles: ['owner'] };
  tech = await prisma.employee.create({
    data: { id: `u_tech_${suffix}`, storeId: STORE, name: '权限测试师傅', roles: 'technician', status: 'active' }
  });
  bindTicket = jwt.sign(
    { aud: 'merchant-bind', openid, unionid: '' },
    config.jwtSecret,
    { expiresIn: '10m', issuer: 'zhejian-merchant' }
  );
});

test.after(async () => {
  await prisma.auditTrail.deleteMany({ where: { storeId: STORE, actorId: { in: [owner.id, tech.id] } } });
  await prisma.employeeInvite.deleteMany({ where: { employeeId: { in: [owner.id, tech.id] } } });
  await prisma.employee.deleteMany({ where: { id: { in: [owner.id, tech.id] } } });
  await prisma.$disconnect();
});

test('老板生成一次性邀请码，数据库不保存明文', async () => {
  const result = await employees.createInvite(tech.id, managerAuth);
  inviteCode = result.invite.bindCode;
  assert.match(inviteCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const stored = await prisma.employeeInvite.findUnique({ where: { id: result.invite.id } });
  assert.equal(stored.codeHash, employees.hashInviteCode(inviteCode));
  assert.equal(stored.codeHash.includes(inviteCode), false);
});

test('专属码只能绑定指定员工，首次成功后不可复用', async () => {
  await assert.rejects(() => authService.bindEmployee({
    bindTicket, employeeId: owner.id, bindCode: inviteCode
  }), (error) => error.code === 'BIND_FAILED');
  const result = await authService.bindEmployee({
    bindTicket, employeeId: tech.id, bindCode: inviteCode
  }, {
    // 使用真实 Prisma 路径；通过默认依赖执行。
  });
  assert.equal(result.bound, true);
  assert.deepEqual(result.user.roles, ['technician']);
  await assert.rejects(() => authService.bindEmployee({
    bindTicket, employeeId: tech.id, bindCode: inviteCode
  }), (error) => ['WECHAT_ALREADY_BOUND', 'INVITE_EXPIRED', 'EMPLOYEE_ALREADY_BOUND'].includes(error.code));
  const audit = await prisma.auditTrail.findFirst({ where: { action: 'employee.wechat_bound', actorId: tech.id } });
  assert.ok(audit);
  assert.equal(JSON.stringify(audit).includes(inviteCode), false);
  assert.equal(JSON.stringify(audit).includes(openid), false);
});

test('并发使用同一邀请码最多一次绑定成功', async () => {
  const concurrentTech = await prisma.employee.create({
    data: { id: `u_concurrent_${suffix}`, storeId: STORE, name: '并发绑定师傅', roles: 'technician' }
  });
  try {
    const invite = await employees.createInvite(concurrentTech.id, managerAuth);
    const makeTicket = (openidValue) => jwt.sign(
      { aud: 'merchant-bind', openid: openidValue, unionid: '' },
      config.jwtSecret,
      { expiresIn: '10m', issuer: 'zhejian-merchant' }
    );
    const attempts = await Promise.allSettled([
      authService.bindEmployee({ bindTicket: makeTicket(`openid_a_${suffix}`), employeeId: concurrentTech.id, bindCode: invite.invite.bindCode }),
      authService.bindEmployee({ bindTicket: makeTicket(`openid_b_${suffix}`), employeeId: concurrentTech.id, bindCode: invite.invite.bindCode })
    ]);
    assert.equal(attempts.filter((item) => item.status === 'fulfilled').length, 1);
    assert.equal(attempts.filter((item) => item.status === 'rejected').length, 1);
    const used = await prisma.employeeInvite.count({ where: { employeeId: concurrentTech.id, usedAt: { not: null } } });
    assert.equal(used, 1);
  } finally {
    await prisma.auditTrail.deleteMany({ where: { actorId: concurrentTech.id } });
    await prisma.employeeInvite.deleteMany({ where: { employeeId: concurrentTech.id } });
    await prisma.employee.delete({ where: { id: concurrentTech.id } }).catch(() => {});
  }
});

test('过期和撤销的专属码不能绑定', async () => {
  const temp = await prisma.employee.create({
    data: { id: `u_expired_${suffix}`, storeId: STORE, name: '过期码师傅', roles: 'technician' }
  });
  try {
    const invite = await employees.createInvite(temp.id, managerAuth);
    await prisma.employeeInvite.update({ where: { id: invite.invite.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const ticket = jwt.sign({ aud: 'merchant-bind', openid: `openid_expired_${suffix}`, unionid: '' }, config.jwtSecret, { expiresIn: '10m', issuer: 'zhejian-merchant' });
    await assert.rejects(() => authService.bindEmployee({ bindTicket: ticket, employeeId: temp.id, bindCode: invite.invite.bindCode }), (error) => error.code === 'INVITE_EXPIRED');
    const second = await employees.createInvite(temp.id, managerAuth);
    await prisma.employeeInvite.updateMany({ where: { employeeId: temp.id, usedAt: null }, data: { revokedAt: new Date() } });
    const ticket2 = jwt.sign({ aud: 'merchant-bind', openid: `openid_revoked_${suffix}`, unionid: '' }, config.jwtSecret, { expiresIn: '10m', issuer: 'zhejian-merchant' });
    await assert.rejects(() => authService.bindEmployee({ bindTicket: ticket2, employeeId: temp.id, bindCode: second.invite.bindCode }), (error) => error.code === 'INVITE_EXPIRED');
  } finally {
    await prisma.employeeInvite.deleteMany({ where: { employeeId: temp.id } });
    await prisma.employee.delete({ where: { id: temp.id } }).catch(() => {});
  }
});

test('停用员工和已绑定员工的专属码均不能绑定', async () => {
  const disabled = await prisma.employee.create({
    data: { id: `u_disabled_invite_${suffix}`, storeId: STORE, name: '停用邀请码', roles: 'technician', status: 'disabled' }
  });
  const bound = await prisma.employee.create({
    data: { id: `u_bound_invite_${suffix}`, storeId: STORE, name: '已绑定邀请码', roles: 'technician', wechatOpenId: `openid_already_${suffix}` }
  });
  try {
    // 停用员工不能发新码；直接造一条有效码模拟停用前签发的邀请。
    const disabledCode = employees.generateInviteCode();
    await prisma.employeeInvite.create({
      data: { storeId: STORE, employeeId: disabled.id, codeHash: employees.hashInviteCode(disabledCode), expiresAt: new Date(Date.now() + 3600000) }
    });
    const ticket = jwt.sign({ aud: 'merchant-bind', openid: `openid_disabled_${suffix}` }, config.jwtSecret, { expiresIn: '10m', issuer: 'zhejian-merchant' });
    await assert.rejects(() => authService.bindEmployee({
      bindTicket: ticket, employeeId: disabled.id, bindCode: disabledCode
    }), (error) => error.status === 404 && error.code === 'EMPLOYEE_NOT_FOUND');

    const invite = await employees.createInvite(bound.id, managerAuth);
    const ticket2 = jwt.sign({ aud: 'merchant-bind', openid: `openid_bound_other_${suffix}` }, config.jwtSecret, { expiresIn: '10m', issuer: 'zhejian-merchant' });
    await assert.rejects(() => authService.bindEmployee({
      bindTicket: ticket2, employeeId: bound.id, bindCode: invite.invite.bindCode
    }), (error) => error.code === 'EMPLOYEE_ALREADY_BOUND');
  } finally {
    await prisma.auditTrail.deleteMany({ where: { actorId: { in: [disabled.id, bound.id] } } });
    await prisma.employeeInvite.deleteMany({ where: { employeeId: { in: [disabled.id, bound.id] } } });
    await prisma.employee.deleteMany({ where: { id: { in: [disabled.id, bound.id] } } });
  }
});

test('解绑后 currentSession 立即拒绝，重新绑定后恢复', async () => {
  await prisma.employee.update({ where: { id: tech.id }, data: { wechatOpenId: `openid_session_${suffix}` } });
  config.authMode = 'jwt';
  const session = await authService.currentSession(tech.id, STORE);
  assert.equal(session.user.id, tech.id);
  await employees.unbindEmployee(tech.id, managerAuth);
  await assert.rejects(() => authService.currentSession(tech.id, STORE), (error) => error.status === 401);
  await prisma.employee.update({ where: { id: tech.id }, data: { wechatOpenId: `openid_session_new_${suffix}` } });
  const restored = await authService.currentSession(tech.id, STORE);
  assert.equal(restored.user.id, tech.id);
  assert.ok(jwt.verify(restored.token, config.jwtSecret).authEpoch >= 1);
  config.authMode = 'mock';
});

test('旧会话在角色移除和停用后按数据库最新状态鉴权', async () => {
  const token = jwt.sign({ aud: 'merchant', storeId: STORE, employeeId: tech.id }, config.jwtSecret, { expiresIn: '1h' });
  const payload = jwt.verify(token, config.jwtSecret, { audience: 'merchant' });
  assert.equal(payload.employeeId, tech.id);
  await employees.updateEmployee(tech.id, { roles: ['advisor', 'technician'] }, managerAuth);
  const session = await authService.currentSession(tech.id, STORE);
  assert.deepEqual(new Set(session.user.roles), new Set(['technician', 'advisor']));
  await employees.updateEmployee(tech.id, { status: 'disabled' }, managerAuth);
  await assert.rejects(() => authService.currentSession(tech.id, STORE), (error) => error.status === 401);
  await employees.updateEmployee(tech.id, { status: 'active' }, managerAuth);
});

test('员工新增、资料变更、发码和解绑均写审计，响应不泄露敏感字段', async () => {
  const created = await employees.createEmployee({
    name: `审计员工${suffix}`, phone: '13800000000', roles: ['technician']
  }, managerAuth);
  const id = created.employee.id;
  assert.equal(created.employee.phone, '13800000000');
  assert.equal('wechatOpenId' in created.employee, false);
  try {
    await employees.updateEmployee(id, { name: '审计员工改', roles: ['advisor', 'technician'] }, managerAuth);
    const invite = await employees.createInvite(id, managerAuth);
    await prisma.employee.update({ where: { id }, data: { wechatOpenId: `openid_audit_${suffix}` } });
    await employees.unbindEmployee(id, managerAuth);
    // 审计文本只记录员工姓名，不记录内部 ID/openid/绑定码；按动作集合核验。
    const allOwnerActions = await prisma.auditTrail.findMany({
      where: { actorId: owner.id, createdAt: { gte: new Date(Date.now() - 60000) } }
    });
    const required = ['employee.created', 'employee.updated', 'employee.invite_created', 'employee.wechat_unbound'];
    for (const action of required) {
      assert.ok(allOwnerActions.some((item) => item.action === action), `missing ${action}`);
    }
    const serialized = JSON.stringify(allOwnerActions);
    assert.equal(serialized.includes(invite.invite.bindCode), false);
    assert.equal(serialized.includes(`openid_audit_${suffix}`), false);

    // 历史审计姓名是快照，员工改名不能改写既有操作记录。
    const historical = await prisma.auditTrail.create({
      data: { storeId: STORE, actorId: id, actorName: '改名前姓名', action: 'order.created', text: '历史工单操作' }
    });
    await employees.updateEmployee(id, { name: '改名后姓名' }, managerAuth);
    const unchangedAudit = await prisma.auditTrail.findUnique({ where: { id: historical.id } });
    assert.equal(unchangedAudit.actorName, '改名前姓名');
    await prisma.auditTrail.delete({ where: { id: historical.id } });
  } finally {
    await prisma.employeeInvite.deleteMany({ where: { employeeId: id } });
    await prisma.employee.deleteMany({ where: { id } });
  }
});

test('自我保护和最后老板约束生效，第二个老板存在时允许变更', async () => {
  await assert.rejects(() => employees.unbindEmployee(owner.id, managerAuth), /不能解绑/);
  await assert.rejects(() => employees.updateEmployee(owner.id, { status: 'disabled' }, managerAuth), /不能停用/);
  await assert.rejects(() => employees.updateEmployee(owner.id, { roles: ['advisor'] }, managerAuth), /不能/);
  const upperSelf = owner.id.toUpperCase();
  await assert.rejects(() => employees.updateEmployee(upperSelf, { status: 'disabled' }, managerAuth), /不能停用/);
  await assert.rejects(() => employees.updateEmployee(upperSelf, { roles: ['advisor'] }, managerAuth), /不能/);
  await assert.rejects(() => employees.unbindEmployee(upperSelf, managerAuth), /不能解绑/);
  assert.equal((await prisma.employee.findUnique({ where: { id: owner.id } })).status, 'active');
  assert.equal((await prisma.employee.findUnique({ where: { id: owner.id } })).roles, 'owner');
  const second = await prisma.employee.create({
    data: { id: `u_owner2_${suffix}`, storeId: STORE, name: '第二老板', roles: 'owner', status: 'active' }
  });
  const third = await prisma.employee.create({
    data: { id: `u_owner3_${suffix}`, storeId: STORE, name: '第三老板', roles: 'owner', status: 'active' }
  });
  try {
    // 还有老板本人在内时，正常降级另一位老板不会让门店失去老板。
    await employees.updateEmployee(third.id, { roles: ['advisor'] }, managerAuth);
    await employees.updateEmployee(second.id, { roles: ['advisor'] }, managerAuth);
    assert.equal((await prisma.employee.findUnique({ where: { id: second.id } })).roles, 'advisor');
    await employees.updateEmployee(second.id, { roles: ['owner'] }, managerAuth);
    await employees.updateEmployee(third.id, { roles: ['owner'] }, managerAuth);

    // 两位老板并发互相降级：行锁串行化后，后到的旧老板请求必须 403，不能继续提权/降级。
    const [first, secondResult] = await Promise.allSettled([
      employees.updateEmployee(second.id, { roles: ['advisor'] }, managerAuth),
      employees.updateEmployee(owner.id, { roles: ['advisor'] }, {
        ...managerAuth, employeeId: second.id, actorName: second.name
      })
    ]);
    assert.equal([first, secondResult].filter((item) => item.status === 'fulfilled').length, 1);
    const activeOwners = await prisma.employee.count({
      where: { storeId: STORE, status: 'active', roles: { contains: 'owner' } }
    });
    assert.ok(activeOwners >= 1);

    // 已被降权的老板旧请求不能在后续请求中把自己重新提为老板。
    // 并发胜者可能是 owner 或 second；用数据库还原第二老板，确保当前操作者仍是 owner。
    await prisma.employee.update({ where: { id: second.id }, data: { roles: 'advisor' } });
    await prisma.employee.update({ where: { id: owner.id }, data: { roles: 'owner' } });
    await assert.rejects(() => employees.updateEmployee(second.id, { roles: ['owner'] }, {
      ...managerAuth, employeeId: second.id, actorName: second.name
    }), (error) => error.status === 403 && error.code === 'FORBIDDEN');
    await employees.updateEmployee(owner.id, { roles: ['owner', 'advisor'] }, managerAuth);
    assert.equal((await prisma.employee.findUnique({ where: { id: owner.id } })).roles, 'owner,advisor');
  } finally {
    await prisma.auditTrail.deleteMany({ where: { actorId: { in: [second.id, third.id] } } });
    await prisma.employeeInvite.deleteMany({ where: { employeeId: { in: [second.id, third.id] } } });
    await prisma.employee.deleteMany({ where: { id: { in: [second.id, third.id] } } });
  }
});
