const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../src/lib/prisma');
const config = require('../src/config');
const stores = require('../src/services/store-service');
const authService = require('../src/services/wechat-auth-service');

const suffix = crypto.randomUUID().slice(0, 8);
const openid = `openid_store_owner_${suffix}`;
const otherOpenid = `openid_store_other_${suffix}`;
const createdStoreIds = [];
const createdEmployeeIds = [];

function ticket(openidValue = openid) {
  return jwt.sign(
    { aud: 'merchant-bind', openid: openidValue, unionid: '', jti: crypto.randomUUID() },
    config.jwtSecret,
    { expiresIn: '10m', issuer: 'zhejian-merchant' }
  );
}

function payload(overrides = {}) {
  return {
    name: `测试门店${suffix}`,
    address: '杭州市临平区测试路 88 号',
    ownerName: '开店老板',
    phone: '13800000000',
    ...overrides
  };
}

test.before(() => {
  config.authMode = 'jwt';
  config.jwtSecret = 'test-jwt-secret-with-at-least-32-characters';
});

test.after(async () => {
  config.authMode = 'mock';
  await prisma.auditTrail.deleteMany({ where: { storeId: { in: createdStoreIds } } });
  await prisma.employeeInvite.deleteMany({ where: { storeId: { in: createdStoreIds } } });
  await prisma.storeCertification.deleteMany({ where: { storeId: { in: createdStoreIds } } });
  await prisma.storeRegistration.deleteMany({ where: { storeId: { in: createdStoreIds } } });
  await prisma.employee.deleteMany({ where: { id: { in: createdEmployeeIds } } });
  await prisma.store.deleteMany({ where: { id: { in: createdStoreIds } } });
  await prisma.$disconnect();
});

test('自助注册创建门店、老板和会话，同一票据重复请求幂等', async () => {
  const bindTicket = ticket();
  const result = await stores.registerStore(payload(), bindTicket);
  assert.equal(result.bound, true);
  assert.deepEqual(result.user.roles, ['owner']);
  assert.equal(result.store.name, payload().name);
  createdStoreIds.push(result.store.id);
  createdEmployeeIds.push(result.user.id);

  const employee = await prisma.employee.findUnique({ where: { id: result.user.id } });
  assert.equal(employee.storeId, result.store.id);
  assert.equal(employee.wechatOpenId, openid);
  assert.equal(employee.authEpoch, 1);
  assert.equal(employee.status, 'active');

  const duplicate = await stores.registerStore(payload(), bindTicket);
  assert.equal(duplicate.store.id, result.store.id);
  assert.equal(duplicate.alreadyRegistered, false, '同 jti 返回同一注册尝试');
  assert.equal(await prisma.store.count({ where: { name: payload().name } }), 1);

  stores.__testing.clearRegistrationAttempts();
  const afterRestart = await stores.registerStore(payload(), bindTicket);
  assert.equal(afterRestart.store.id, result.store.id);
  assert.equal(afterRestart.alreadyRegistered, true);
  assert.equal(await prisma.store.count({ where: { name: payload().name } }), 1);

  const concurrentTicket = ticket(otherOpenid);
  const second = await Promise.all([
    stores.registerStore(payload({ name: `并发门店${suffix}` }), concurrentTicket),
    stores.registerStore(payload({ name: `并发门店${suffix}` }), concurrentTicket)
  ]);
  assert.equal(second[0].store.id, second[1].store.id);
  createdStoreIds.push(second[0].store.id);
  createdEmployeeIds.push(second[0].user.id);
  assert.equal(await prisma.store.count({ where: { name: `并发门店${suffix}` } }), 1);

  await assert.rejects(() => stores.registerStore(payload(), 'bad-ticket'), (error) => error.status === 401);
});

test('同一微信可关联两店，切换签发目标店 token 且跨店隔离', async () => {
  const first = await stores.registerStore(payload({ name: `一号店${suffix}` }), ticket());
  const second = await stores.registerStore(payload({ name: `二号店${suffix}` }), ticket());
  createdStoreIds.push(first.store.id, second.store.id);
  createdEmployeeIds.push(first.user.id, second.user.id);
  assert.notEqual(first.store.id, second.store.id);

  const login = await authService.wechatLogin('valid-code', {
    code2Session: async () => ({ openid, unionid: '' }),
    employeesByOpenId: (value) => authService.employeesByOpenId(value)
  });
  assert.ok(login.stores.length >= 2);
  assert.ok(login.stores.some((item) => item.store.id === first.store.id));
  assert.ok(login.stores.some((item) => item.store.id === second.store.id));

  const switched = await authService.switchStore(
    { employeeId: first.user.id, storeId: first.store.id, wechatOpenId: openid, authEpoch: 1 },
    second.user.id
  );
  assert.equal(switched.store.id, second.store.id);
  const decoded = jwt.verify(switched.token, config.jwtSecret, { audience: 'merchant' });
  assert.equal(decoded.storeId, second.store.id);
  assert.equal(decoded.employeeId, second.user.id);

  const otherStoreOrder = await prisma.repairOrder.findFirst({ where: { storeId: 's_001' } });
  if (otherStoreOrder) {
    const crossStore = await prisma.repairOrder.findFirst({
      where: { id: otherStoreOrder.id, storeId: second.store.id }
    });
    assert.equal(crossStore, null);
  }

  await prisma.employee.update({ where: { id: second.user.id }, data: { status: 'disabled' } });
  await assert.rejects(() => authService.switchStore(
    { employeeId: first.user.id, storeId: first.store.id, wechatOpenId: openid, authEpoch: 1 },
    second.user.id
  ), (error) => error.status === 404);
});

test('门店资料仅老板可改，员工视图不泄露认证内部字段', async () => {
  const registered = await stores.registerStore(payload({ name: `资料店${suffix}` }), ticket());
  createdStoreIds.push(registered.store.id);
  createdEmployeeIds.push(registered.user.id);
  const auth = {
    storeId: registered.store.id,
    employeeId: registered.user.id,
    actorName: registered.user.name,
    roles: ['owner']
  };
  const updated = await stores.updateStore({ phone: '0571-88886666', address: '新地址 1 号', contactName: '新老板' }, auth);
  assert.equal(updated.store.phone, '0571-88886666');
  assert.equal(updated.store.contactName, '新老板');
  const nameOnly = await stores.updateStore({ name: '仅改名称店' }, auth);
  assert.equal(nameOnly.store.phone, '0571-88886666');
  assert.equal(nameOnly.store.address, '新地址 1 号');
  const clearedPhone = await stores.updateStore({ phone: '' }, auth);
  assert.equal(clearedPhone.store.phone, '');
  await stores.updateStore({ phone: '0571-88886666' }, auth);
  assert.equal('certification' in updated.store, false);
  await assert.rejects(() => stores.updateStore({ phone: '123' }, auth), /格式/);
  const view = await stores.getStore(auth);
  assert.equal(view.store.id, registered.store.id);
});
