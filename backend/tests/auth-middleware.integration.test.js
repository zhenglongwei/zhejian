const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../src/lib/prisma');
const config = require('../src/config');

const suffix = crypto.randomUUID().slice(0, 8);
const id = `u_jwt_${suffix}`;
const secret = 'test-jwt-secret-with-at-least-32-characters';
let originalMode;
let originalSecret;

test.before(async () => {
  originalMode = config.authMode;
  originalSecret = config.jwtSecret;
  config.authMode = 'jwt';
  config.jwtSecret = secret;
  await prisma.employee.create({
    data: { id, storeId: 's_001', name: 'JWT中间件测试', roles: 'technician', wechatOpenId: `openid_jwt_${suffix}` }
  });
});

test.after(async () => {
  config.authMode = originalMode;
  config.jwtSecret = originalSecret;
  await prisma.employee.delete({ where: { id } }).catch(() => {});
  await prisma.$disconnect();
});

test('requireMerchant 每次从数据库加载最新角色并拒绝停用员工', async () => {
  const { requireMerchant } = require('../src/middleware/auth');
  const token = jwt.sign({ aud: 'merchant', storeId: 's_001', employeeId: id }, secret, { expiresIn: '10m' });
  const req = { get(name) { return name.toLowerCase() === 'authorization' ? `Bearer ${token}` : ''; } };
  const run = () => new Promise((resolve, reject) => {
    requireMerchant(req, {}, (error) => error ? reject(error) : resolve(req.auth));
  });

  const techAuth = await run();
  assert.deepEqual(techAuth.roles, ['technician']);
  await prisma.employee.update({ where: { id }, data: { roles: 'owner,advisor' } });
  const ownerAuth = await run();
  assert.deepEqual(new Set(ownerAuth.roles), new Set(['owner', 'advisor']));
  await prisma.employee.update({
    where: { id },
    data: { wechatOpenId: null, authEpoch: { increment: 1 } }
  });
  await assert.rejects(run(), (error) => error.status === 401);
  await prisma.employee.update({ where: { id }, data: { wechatOpenId: `openid_jwt_new_${suffix}` } });
  // 重新绑定同一员工不会把会话纪元回退，旧 JWT 不得复活。
  await assert.rejects(run(), (error) => error.status === 401 && /会话已失效/.test(error.message));
  let current = await prisma.employee.findUnique({ where: { id } });
  const reboundToken = jwt.sign(
    { aud: 'merchant', storeId: 's_001', employeeId: id, authEpoch: current.authEpoch },
    secret,
    { expiresIn: '10m' }
  );
  const runWithToken = (tokenValue) => new Promise((resolve, reject) => {
    const req = { get(name) { return name.toLowerCase() === 'authorization' ? `Bearer ${tokenValue}` : ''; } };
    requireMerchant(req, {}, (error) => error ? reject(error) : resolve(req.auth));
  });
  assert.equal((await runWithToken(reboundToken)).employeeId, id);

  await prisma.employee.update({
    where: { id },
    data: { status: 'disabled', authEpoch: { increment: 1 } }
  });
  await assert.rejects(runWithToken(reboundToken), (error) => error.status === 401);
  await prisma.employee.update({
    where: { id },
    data: { status: 'active', authEpoch: { increment: 1 } }
  });
  await assert.rejects(runWithToken(reboundToken), (error) => error.status === 401);
  current = await prisma.employee.findUnique({ where: { id } });
  const enabledToken = jwt.sign(
    { aud: 'merchant', storeId: 's_001', employeeId: id, authEpoch: current.authEpoch },
    secret,
    { expiresIn: '10m' }
  );
  assert.equal((await runWithToken(enabledToken)).employeeId, id);
});
