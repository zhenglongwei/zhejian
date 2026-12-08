require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const baseUrl = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000/api/v1';
const STORE = 's_001';
const suffix = crypto.randomUUID().slice(0, 8);
const ids = ['owner', 'advisor', 'tech'].map((role) => `u_rbac_${role}_${suffix}`);
const [ownerId, advisorId, techId] = ids;

function headers(employeeId) {
  return {
    'content-type': 'application/json',
    'x-store-id': STORE,
    'x-employee-id': employeeId
  };
}

async function request(path, employeeId, method = 'GET', body) {
  const response = await fetch(baseUrl + path, {
    method,
    headers: headers(employeeId),
    body: body === undefined || method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(body)
  });
  const json = await response.json();
  return { status: response.status, body: json };
}

async function expectForbidden(path, employeeId, method = 'POST', body = {}) {
  const result = await request(path, employeeId, method, body);
  assert.equal(result.status, 403, `${employeeId} ${method} ${path}: ${JSON.stringify(result.body)}`);
  assert.equal(result.body.code, 'FORBIDDEN');
}

async function expectAllowedPastPermission(path, employeeId, method = 'POST', body = {}) {
  const result = await request(path, employeeId, method, body);
  assert.notEqual(result.status, 403, `${employeeId} ${method} ${path}: ${JSON.stringify(result.body)}`);
  assert.notEqual(result.status, 401, `${employeeId} should remain active: ${JSON.stringify(result.body)}`);
  assert.ok(result.status >= 400 && result.status < 500,
    `${employeeId} ${method} ${path} should reach validation/business lookup, got ${result.status}: ${JSON.stringify(result.body)}`);
  assert.notEqual(result.body.code, 'FORBIDDEN');
}

async function main() {
  await prisma.employee.createMany({
    data: [
      { id: ownerId, storeId: STORE, name: 'RBAC老板', roles: 'owner' },
      { id: advisorId, storeId: STORE, name: 'RBAC顾问', roles: 'advisor' },
      { id: techId, storeId: STORE, name: 'RBAC师傅', roles: 'technician' }
    ]
  });
  const order = await request('/merchant/orders', techId, 'POST', {});
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const orderId = order.body.data.id;
  const createdOrderIds = [orderId];

  // 师傅允许读取、建单、预检、预约、派工、施工、质检、交车；禁止敏感写操作。
  await expectForbidden(`/merchant/orders/${orderId}/quote/suggestions`, techId);
  await expectForbidden(`/merchant/orders/${orderId}/quote`, techId, 'POST', { lines: [] });
  await expectForbidden(`/merchant/orders/${orderId}/confirm`, techId);
  await expectForbidden(`/merchant/orders/${orderId}/quotes/q_missing/confirm`, techId);
  await expectForbidden(`/merchant/orders/${orderId}/quotes/q_missing/reject`, techId, 'POST', { reason: '测试' });
  await expectForbidden(`/merchant/orders/${orderId}/diagnostic-authorizations`, techId, 'POST', {});
  await expectForbidden(`/merchant/orders/${orderId}/settlement`, techId, 'POST', {});
  await expectForbidden(`/merchant/orders/${orderId}/end`, techId, 'POST', {});
  await expectForbidden(`/merchant/cases/c_missing/publish`, techId);
  await expectForbidden('/merchant/employees/manage', techId, 'GET');
  await expectForbidden('/merchant/employees/manage', advisorId, 'GET');
  await expectForbidden('/merchant/certification', techId, 'GET');
  await expectForbidden('/merchant/certification', advisorId, 'GET');
  await expectForbidden('/merchant/certification', advisorId, 'POST', {});
  await expectForbidden('/merchant/store', advisorId, 'PATCH', { name: '越权改名' });
  await expectForbidden('/merchant/employees', advisorId, 'POST', { name: '越权', roles: ['technician'] });
  await expectForbidden(`/merchant/employees/${techId}`, advisorId, 'PATCH', { roles: ['owner'] });

  const techReads = await request(`/merchant/orders/${orderId}`, techId);
  assert.equal(techReads.status, 200);
  const employees = await request('/merchant/employees', techId);
  assert.equal(employees.status, 200, JSON.stringify(employees.body));

  // 允许项使用不存在的关联 ID 或空参数：只要不是 401/403，就证明已通过权限中间件。
  const fakeOrder = 'o_rbac_missing';
  const allowedWrites = [
    [`/merchant/orders/${fakeOrder}/intake`, 'PATCH', {}],
    [`/merchant/orders/${fakeOrder}/inspection`, 'PATCH', {}],
    ['/merchant/appointments', 'POST', {}],
    ['/merchant/appointments/a_missing/cancel', 'POST', {}],
    ['/merchant/appointments/a_missing/arrive', 'POST', {}],
    [`/merchant/orders/${fakeOrder}/assign`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/start`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/work-evidence`, 'PUT', { quoteLineId: 'l_missing' }],
    [`/merchant/orders/${fakeOrder}/complete-repair`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/quality-check`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/handover`, 'POST', {}]
  ];
  for (const [path, method, body] of allowedWrites) {
    await expectAllowedPastPermission(path, techId, method, body);
  }
  const techCreated = await request('/merchant/orders', techId, 'POST', {});
  assert.equal(techCreated.status, 201, JSON.stringify(techCreated.body));
  createdOrderIds.push(techCreated.body.data.id);
  await expectAllowedPastPermission('/merchant/vehicle/vin-decode', techId, 'POST', { vin: 'INVALID' });

  // 顾问/老板除员工管理外的写权限进入业务层；老板员工管理单独验证成功。
  await expectAllowedPastPermission(`/merchant/orders/${fakeOrder}/quote`, advisorId, 'POST', { lines: [] });
  await expectAllowedPastPermission(`/merchant/orders/${fakeOrder}/confirm`, advisorId, 'POST', {});
  await expectAllowedPastPermission(`/merchant/orders/${fakeOrder}/diagnostic-authorizations`, advisorId, 'POST', {});
  await expectAllowedPastPermission(`/merchant/orders/${fakeOrder}/settlement`, advisorId, 'POST', {});
  await expectAllowedPastPermission(`/merchant/orders/${fakeOrder}/end`, advisorId, 'POST', {});
  await expectAllowedPastPermission(`/merchant/orders/${fakeOrder}/quote`, ownerId, 'POST', { lines: [] });

  // 顾问可公开已通过真实隐私审核的案例；师傅在路由层已 403。
  const publishedOrder = await prisma.repairOrder.findFirst({ where: { storeId: STORE } });
  if (!publishedOrder) throw new Error('需要已有工单用于案例正向测试');
  const caseItem = await prisma.publicCase.create({
    data: {
      orderId: publishedOrder.id, storeId: STORE, title: 'RBAC公开测试', vehicle: '测试车辆',
      symptom: '测试', solution: '测试', privacyPassed: true, status: 'draft'
    }
  });
  await prisma.storeCertification.upsert({
    where: { storeId: STORE },
    update: { status: 'none', creditCode: null },
    create: { storeId: STORE, status: 'none' }
  });
  const deniedByCertification = await request(`/merchant/cases/${caseItem.id}/publish`, advisorId, 'POST', {});
  assert.equal(deniedByCertification.status, 409);
  assert.equal(deniedByCertification.body.data.certificationRequired, true);
  await prisma.storeCertification.update({
    where: { storeId: STORE }, data: { status: 'approved', creditCode: `RBAC-${suffix}` }
  });
  try {
    const published = await request(`/merchant/cases/${caseItem.id}/publish`, advisorId, 'POST', {});
    assert.equal(published.status, 200, JSON.stringify(published.body));
    assert.equal(published.body.data.status, 'published');
  } finally {
    await prisma.storeCertification.update({ where: { storeId: STORE }, data: { status: 'none', creditCode: null } });
    await prisma.auditTrail.deleteMany({ where: { action: 'case.published', orderId: publishedOrder.id, actorId: advisorId } });
    await prisma.caseSection.deleteMany({ where: { caseId: caseItem.id } });
    await prisma.publicCase.deleteMany({ where: { id: caseItem.id } });
  }

  // 老板可进入员工管理并创建兼岗员工。
  const list = await request('/merchant/employees/manage', ownerId);
  assert.equal(list.status, 200);
  const certificationView = await request('/merchant/certification', ownerId);
  assert.equal(certificationView.status, 200);
  const storeView = await request('/merchant/store', ownerId, 'GET');
  assert.equal(storeView.status, 200);
  const created = await request('/merchant/employees', ownerId, 'POST', {
    name: 'RBAC兼岗', roles: ['technician', 'advisor']
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const hybridId = created.body.data.employee.id;
  const hybridQuote = await request(`/merchant/orders/${orderId}/quote`, hybridId, 'POST', { lines: [] });
  assert.notEqual(hybridQuote.status, 403, '兼岗应取得顾问报价权限');

  // 角色修改后，旧 mock 身份下一次请求即使用最新角色（JWT 同样每次查库）。
  await request(`/merchant/employees/${hybridId}`, ownerId, 'PATCH', { roles: ['technician'] });
  await expectForbidden(`/merchant/orders/${orderId}/quote`, hybridId, 'POST', { lines: [] });
  await request(`/merchant/employees/${hybridId}`, ownerId, 'PATCH', { status: 'disabled' });
  const disabled = await request(`/merchant/orders/${orderId}`, hybridId);
  assert.equal(disabled.status, 401);

  console.log('RBAC HTTP: 角色矩阵、兼岗、旧会话降权/停用全部通过');

  await prisma.auditTrail.deleteMany({ where: { storeId: STORE, actorId: { in: [ownerId, advisorId, techId, hybridId] } } });
  await prisma.repairOrder.deleteMany({ where: { id: { in: createdOrderIds } } });
  await prisma.employee.deleteMany({ where: { id: { in: [ownerId, advisorId, techId, hybridId] } } });
}

main().catch(async (error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await prisma.$disconnect();
});
