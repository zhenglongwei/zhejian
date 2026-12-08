const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const prisma = require('../src/lib/prisma');
const auth = require('../src/services/wechat-auth-service');

const original = {
  jwtSecret: config.jwtSecret,
  merchantBindCode: config.merchantBindCode
};
let failAuditCreate = false;
prisma.$use(async (params, next) => {
  if (failAuditCreate && params.model === 'AuditTrail' && params.action === 'create') {
    throw new Error('forced audit failure');
  }
  return next(params);
});

test.beforeEach(() => {
  config.jwtSecret = 'test-jwt-secret-with-at-least-32-characters';
  config.merchantBindCode = 'staging-bind-code-123456';
});

test.after(async () => {
  config.jwtSecret = original.jwtSecret;
  config.merchantBindCode = original.merchantBindCode;
  await prisma.$disconnect();
});

function bindTicket(openid) {
  return jwt.sign(
    { aud: 'merchant-bind', openid, unionid: '' },
    config.jwtSecret,
    { expiresIn: '10m', issuer: 'zhejian-merchant' }
  );
}

function employee(overrides) {
  return {
    id: 'u_001',
    storeId: 's_001',
    name: '陈师傅',
    roles: 'advisor',
    status: 'active',
    wechatOpenId: null,
    store: {
      id: 's_001',
      name: '测试门店',
      address: '测试地址',
      phone: '0571-00000000',
      status: 'active'
    },
    ...overrides
  };
}

const exchange = async () => ({ openid: 'openid_test_001', unionid: '' });

test('未绑定微信只返回临时绑定票据，不返回商家 JWT', async () => {
  const result = await auth.wechatLogin('valid-code', {
    code2Session: exchange,
    employeeByOpenId: async () => null
  });
  assert.equal(result.bound, false);
  assert.equal(result.token, undefined);
  const ticket = jwt.verify(result.bindTicket, config.jwtSecret, { audience: 'merchant-bind' });
  assert.equal(ticket.openid, 'openid_test_001');
  assert.equal(ticket.aud, 'merchant-bind');
});

test('错误绑定码被拒绝，不更新员工微信身份', async () => {
  const login = await auth.wechatLogin('valid-code', {
    code2Session: exchange,
    employeeByOpenId: async () => null
  });
  let updateCalled = false;
  await assert.rejects(() => auth.bindEmployee({
    bindTicket: login.bindTicket,
    employeeId: 'u_001',
    bindCode: 'wrong-code'
  }, {
    employeeByOpenId: async () => null,
    findEmployee: async () => employee(),
    updateEmployee: async () => { updateCalled = true; }
  }), (error) => error.status === 401 && error.code === 'BIND_FAILED');
  assert.equal(updateCalled, false);
});

test('正确绑定后签发七天商家 JWT，并返回员工和门店资料', async () => {
  const login = await auth.wechatLogin('valid-code', {
    code2Session: exchange,
    employeeByOpenId: async () => null
  });
  let boundEmployee = null;
  const result = await auth.bindEmployee({
    bindTicket: login.bindTicket,
    employeeId: 'u_001',
    bindCode: config.merchantBindCode
  }, {
    employeeByOpenId: async () => boundEmployee,
    findEmployee: async () => employee(),
    updateEmployee: async (args) => {
      boundEmployee = employee({ wechatOpenId: args.data.wechatOpenId });
      return { count: 1 };
    }
  });
  assert.equal(result.bound, true);
  assert.equal(result.user.id, 'u_001');
  assert.equal(result.store.id, 's_001');
  const payload = jwt.verify(result.token, config.jwtSecret, { audience: 'merchant' });
  assert.equal(payload.employeeId, 'u_001');
  assert.equal(payload.storeId, 's_001');
  assert.equal(payload.aud, 'merchant');
});

test('空角色会话不回退为顾问；mock session 不要求 openid', async () => {
  const emptyRoleEmployee = employee({ roles: '', authEpoch: 0 });
  const session = auth.wechatLogin('valid-code', {
    code2Session: exchange,
    employeeByOpenId: async () => emptyRoleEmployee
  });
  const login = await session;
  assert.deepEqual(login.user.roles, []);
  assert.equal(login.user.role, '');
  assert.equal(login.user.roleLabel, '未分配角色');

  const originalMode = config.authMode;
  config.authMode = 'mock';
  try {
    const mockSession = await auth.currentSession('u_001', 's_001');
    assert.equal(mockSession.user.id, 'u_001');
  } finally {
    config.authMode = originalMode;
  }
});

test('session 二次读取发现 epoch 轮换或员工删除时返回 401', async () => {
  const originalMode = config.authMode;
  config.authMode = 'jwt';
  const originalFindFirst = prisma.employee.findFirst;
  prisma.employee.findFirst = async (...args) => {
    const result = await originalFindFirst.apply(prisma.employee, args);
    if (result) return { ...result, authEpoch: (result.authEpoch || 0) + 1 };
    return result;
  };
  try {
    await assert.rejects(() => auth.currentSession('u_001', 's_001', { authEpoch: 0 }),
      (error) => error.status === 401 && error.code === 'UNAUTHORIZED');
  } finally {
    prisma.employee.findFirst = originalFindFirst;
  }

  prisma.employee.findFirst = async () => null;
  try {
    await assert.rejects(() => auth.currentSession('u_deleted', 's_001', { authEpoch: 0 }),
      (error) => error.status === 401);
  } finally {
    prisma.employee.findFirst = originalFindFirst;
    config.authMode = originalMode;
  }
});

test('无效或过期绑定票据不能绑定', async () => {
  await assert.rejects(() => auth.bindEmployee({
    bindTicket: 'not-a-jwt',
    employeeId: 'u_001',
    bindCode: config.merchantBindCode
  }), (error) => error.status === 401 && error.code === 'BIND_TICKET_INVALID');
});

test('全局码真实事务绑定成功写审计，审计失败时员工更新回滚', async () => {
  const crypto = require('crypto');
  const suffix = crypto.randomUUID().slice(0, 8);
  const employeeId = `u_global_bind_${suffix}`;
  const openid = `openid_global_${suffix}`;
  await prisma.employee.create({
    data: { id: employeeId, storeId: 's_001', name: '全局码事务测试', roles: 'technician' }
  });
  const ticket = bindTicket(openid);
  try {
    const result = await auth.bindEmployee({
      bindTicket: ticket, employeeId, bindCode: config.merchantBindCode
    });
    assert.equal(result.bound, true);
    const audit = await prisma.auditTrail.findFirst({ where: { action: 'employee.wechat_bound', actorId: employeeId } });
    assert.ok(audit);
    assert.equal(audit.text.includes(config.merchantBindCode), false);
  } finally {
    await prisma.auditTrail.deleteMany({ where: { actorId: employeeId } });
    await prisma.employee.deleteMany({ where: { id: employeeId } });
  }

  // 用数据库约束制造审计写入失败，验证同一事务中的员工绑定回滚。
  const rollbackId = `u_global_rollback_${suffix}`;
  const rollbackOpenid = `openid_global_rb_${suffix}`;
  await prisma.employee.create({
    data: { id: rollbackId, storeId: 's_001', name: '全局码回滚测试', roles: 'technician' }
  });
  failAuditCreate = true;
  try {
    await assert.rejects(() => auth.bindEmployee({
      bindTicket: bindTicket(rollbackOpenid), employeeId: rollbackId, bindCode: config.merchantBindCode
    }), /forced audit failure/);
    const unchanged = await prisma.employee.findUnique({ where: { id: rollbackId } });
    assert.equal(unchanged.wechatOpenId, null);
  } finally {
    failAuditCreate = false;
    await prisma.employee.deleteMany({ where: { id: rollbackId } });
  }
});

test('连续绑定失败达到阈值后限流，成功绑定清理计数', async () => {
  const openid = `openid_rate_${Date.now()}`;
  const ticket = bindTicket(openid);
  const dependencies = {
    employeeByOpenId: async () => null,
    findEmployee: async () => employee(),
    updateEmployee: async () => ({ count: 1 })
  };
  for (let i = 0; i < 8; i += 1) {
    await assert.rejects(() => auth.bindEmployee({
      bindTicket: ticket, employeeId: 'u_001', bindCode: 'wrong-code'
    }, dependencies), (error) => error.code === 'BIND_FAILED');
  }
  await assert.rejects(() => auth.bindEmployee({
    bindTicket: ticket, employeeId: 'u_001', bindCode: config.merchantBindCode
  }, dependencies), (error) => error.status === 429 && error.code === 'BIND_RATE_LIMITED');

  const successOpenid = `openid_rate_ok_${Date.now()}`;
  const successTicket = bindTicket(successOpenid);
  let bound = null;
  await auth.bindEmployee({
    bindTicket: successTicket, employeeId: 'u_001', bindCode: config.merchantBindCode
  }, {
    employeeByOpenId: async () => bound,
    findEmployee: async () => employee(),
    updateEmployee: async (args) => {
      bound = employee({ wechatOpenId: args.data.wechatOpenId });
      return { count: 1 };
    }
  });
  assert.ok(bound);
});

test('全局码未配置时失败尝试仍计数并最终限流', async () => {
  config.merchantBindCode = '';
  const openid = `openid_disabled_code_${Date.now()}`;
  const ticket = bindTicket(openid);
  const dependencies = { employeeByOpenId: async () => null };
  for (let i = 0; i < 8; i += 1) {
    await assert.rejects(() => auth.bindEmployee({
      bindTicket: ticket, employeeId: 'u_001', bindCode: 'guess'
    }, dependencies), (error) => error.code === 'BIND_DISABLED');
  }
  await assert.rejects(() => auth.bindEmployee({
    bindTicket: ticket, employeeId: 'u_001', bindCode: 'guess'
  }, dependencies), (error) => error.status === 429 && error.code === 'BIND_RATE_LIMITED');
});

test('已有门店身份不会在邀请前被全局拦截，错误凭证仍计入失败限流', async () => {
  const openid = `openid_existing_${Date.now()}`;
  const ticket = bindTicket(openid);
  for (let i = 0; i < 8; i += 1) {
    await assert.rejects(() => auth.bindEmployee({
      bindTicket: ticket, employeeId: 'u_001', bindCode: 'wrong-code'
    }, { employeeByOpenId: async () => employee() }), (error) => error.code === 'BIND_FAILED');
  }
  await assert.rejects(() => auth.bindEmployee({
    bindTicket: ticket, employeeId: 'u_001', bindCode: config.merchantBindCode
  }, { employeeByOpenId: async () => employee() }), (error) => error.code === 'BIND_RATE_LIMITED');
});
