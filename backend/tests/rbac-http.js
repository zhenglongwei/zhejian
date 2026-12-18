require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
process.env.NODE_ENV = 'test';
process.env.AUTH_MODE = 'mock';
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { once } = require('node:events');
const { PrismaClient } = require('@prisma/client');
const app = require('../src/app');

const prisma = new PrismaClient();
const suffix = crypto.randomUUID().slice(0, 8);
const STORE = `s_rbac_${suffix}`;
const OTHER_STORE = `s_rbac_other_${suffix}`;
const ids = ['owner', 'staff'].map((role) => `u_rbac_${role}_${suffix}`);
const [ownerId, staffId] = ids;
const noRoleId = `u_rbac_norole_${suffix}`;
const otherEmployeeId = `u_rbac_other_${suffix}`;
const otherOrderId = `o_rbac_other_${suffix}`;
const otherVehicleId = `v_rbac_other_${suffix}`;
let server;
let baseUrl;
let cleaned = false;

function headers(employeeId, storeId = STORE) {
  return {
    'content-type': 'application/json',
    'x-store-id': storeId,
    'x-employee-id': employeeId
  };
}

async function request(path, employeeId, method = 'GET', body, storeId = STORE) {
  const response = await fetch(baseUrl + path, {
    method,
    headers: headers(employeeId, storeId),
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
  return result;
}

async function createFixtures() {
  await prisma.store.create({ data: { id: STORE, name: `RBAC隔离店${suffix}` } });
  await prisma.employee.createMany({
    data: [
      { id: ownerId, storeId: STORE, name: 'RBAC老板', roles: 'owner' },
      { id: staffId, storeId: STORE, name: 'RBAC员工', roles: 'staff' },
      { id: noRoleId, storeId: STORE, name: 'RBAC未分配角色', roles: '' }
    ]
  });

  // 仅用于验证跨店资源隔离，不推进任何维修业务状态。
  await prisma.store.create({ data: { id: OTHER_STORE, name: `RBAC另一店${suffix}` } });
  await prisma.employee.create({
    data: { id: otherEmployeeId, storeId: OTHER_STORE, name: '另一店员工', roles: 'owner' }
  });
  await prisma.vehicle.create({
    data: { id: otherVehicleId, storeId: OTHER_STORE, plateNumber: '测A00001' }
  });
  await prisma.repairOrder.create({
    data: {
      id: otherOrderId, storeId: OTHER_STORE, vehicleId: otherVehicleId,
      plateNumber: '测A00001', ownerRequest: '跨店权限夹具', createdById: otherEmployeeId
    }
  });
}

async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  const storeIds = [STORE, OTHER_STORE];
  await prisma.auditTrail.deleteMany({ where: { storeId: { in: storeIds } } }).catch(() => {});
  await prisma.repairOrder.deleteMany({ where: { id: otherOrderId, storeId: OTHER_STORE } }).catch(() => {});
  await prisma.vehicle.deleteMany({ where: { id: otherVehicleId, storeId: OTHER_STORE } }).catch(() => {});
  await prisma.employeeInvite.deleteMany({ where: { storeId: { in: storeIds } } }).catch(() => {});
  await prisma.employee.deleteMany({ where: { storeId: { in: storeIds } } }).catch(() => {});
  await prisma.storeCertification.deleteMany({ where: { storeId: { in: storeIds } } }).catch(() => {});
  await prisma.storeRegistration.deleteMany({ where: { storeId: { in: storeIds } } }).catch(() => {});
  await prisma.store.deleteMany({ where: { id: { in: storeIds } } }).catch(() => {});
}

async function main() {
  await createFixtures();
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;

  const fakeOrder = 'o_rbac_missing';
  // 员工可完成全部业务动作；仅员工管理、门店资料与资质认证归老板。
  const staffForbidden = [
    ['/merchant/employees/manage', 'GET'],
    ['/merchant/employees', 'POST'],
    ['/merchant/employees/e_missing', 'PATCH'],
    ['/merchant/certification', 'GET'],
    ['/merchant/certification', 'POST'],
    ['/merchant/store', 'PATCH']
  ];
  for (const [path, method] of staffForbidden) {
    await expectForbidden(path, staffId, method, method === 'GET' ? undefined : { name: '越权', roles: ['staff'] });
  }

  // 未分配角色的账号不获得任何业务权限。
  const noRoleForbidden = [
    ['/merchant/orders/o_missing', 'GET'],
    ['/merchant/orders/o_missing/quote', 'POST'],
    ['/merchant/orders/o_missing/intake', 'PATCH'],
    ['/merchant/cases/c_missing/review/latest', 'GET']
  ];
  for (const [path, method] of noRoleForbidden) {
    await expectForbidden(path, noRoleId, method, method === 'GET' ? undefined : {});
  }

  const staffReads = await request('/merchant/orders/o_missing', staffId);
  assert.equal(staffReads.status, 404);
  const employees = await request('/merchant/employees', staffId);
  assert.equal(employees.status, 200, JSON.stringify(employees.body));
  const caseRead = await request('/merchant/cases/c_missing/review/latest', staffId);
  assert.equal(caseRead.status, 404, JSON.stringify(caseRead.body));

  // 允许项使用不存在的关联 ID 或空参数：只要不是 401/403，就证明已通过权限中间件。
  const allowedWrites = [
    [`/merchant/orders/${fakeOrder}/intake`, 'PATCH', {}],
    [`/merchant/orders/${fakeOrder}/inspection`, 'PATCH', {}],
    ['/merchant/appointments', 'POST', {}],
    ['/merchant/appointments/a_missing/cancel', 'POST', {}],
    ['/merchant/appointments/a_missing/arrive', 'POST', {}],
    [`/merchant/orders/${fakeOrder}/quote`, 'POST', { lines: [] }],
    [`/merchant/orders/${fakeOrder}/confirm`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/diagnostic-authorizations`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/settlement`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/end`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/assign`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/start`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/work-evidence`, 'PUT', { quoteLineId: 'l_missing' }],
    [`/merchant/orders/${fakeOrder}/complete-repair`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/quality-check`, 'POST', {}],
    [`/merchant/orders/${fakeOrder}/handover`, 'POST', {}]
  ];
  for (const [path, method, body] of allowedWrites) {
    await expectAllowedPastPermission(path, staffId, method, body);
  }
  await expectAllowedPastPermission('/merchant/vehicle/vin-decode', staffId, 'POST', { vin: 'INVALID' });
  // 非法版本在查询案例前返回 400；用于证明员工已通过案例发布权限，且不依赖本地库是否已迁移。
  const staffCasePermission = await request('/merchant/cases/c_missing/publish', staffId, 'POST', { expectedVersion: 'invalid' });
  assert.equal(staffCasePermission.status, 400, JSON.stringify(staffCasePermission.body));
  assert.equal(staffCasePermission.body.code, 'CASE_VERSION_INVALID');
  await expectAllowedPastPermission(`/merchant/orders/${fakeOrder}/quote`, ownerId, 'POST', { lines: [] });

  // 跨店真实工单：当前店账号不能读取或修改，响应为资源不存在。
  const crossRead = await request(`/merchant/orders/${otherOrderId}`, staffId);
  assert.equal(crossRead.status, 404, JSON.stringify(crossRead.body));
  const crossWrite = await request(`/merchant/orders/${otherOrderId}/intake`, staffId, 'PATCH', {});
  assert.equal(crossWrite.status, 404, JSON.stringify(crossWrite.body));

  // 老板可进入员工管理并创建员工。
  const list = await request('/merchant/employees/manage', ownerId);
  assert.equal(list.status, 200);
  const certificationView = await request('/merchant/certification', ownerId);
  assert.equal(certificationView.status, 200);
  const storeView = await request('/merchant/store', ownerId, 'GET');
  assert.equal(storeView.status, 200);
  const created = await request('/merchant/employees', ownerId, 'POST', {
    name: 'RBAC新员工', roles: ['staff']
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const newStaffId = created.body.data.employee.id;
  const newStaffQuote = await request(`/merchant/orders/${fakeOrder}/quote`, newStaffId, 'POST', { lines: [] });
  assert.notEqual(newStaffQuote.status, 403, '员工应取得报价权限');

  // 旧版本客户端提交的老角色值仍被接受并归一为员工。
  const legacy = await request('/merchant/employees', ownerId, 'POST', {
    name: 'RBAC旧角色员工', roles: ['technician', 'advisor']
  });
  assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
  assert.deepEqual(legacy.body.data.employee.roles, ['staff']);

  // 角色修改后，下一次请求即使用最新角色；停用后旧 mock 身份也不能继续访问。
  const downgraded = await request(`/merchant/employees/${newStaffId}`, ownerId, 'PATCH', { roles: ['staff'] });
  assert.equal(downgraded.status, 200, JSON.stringify(downgraded.body));
  const disabled = await request(`/merchant/employees/${newStaffId}`, ownerId, 'PATCH', { status: 'disabled' });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  const disabledRead = await request(`/merchant/orders/${fakeOrder}`, newStaffId);
  assert.equal(disabledRead.status, 401);

  return {
    stores: 2,
    forbiddenChecks: staffForbidden.length + noRoleForbidden.length,
    allowedPastPermissionChecks: allowedWrites.length + 2,
    crossStoreChecks: 2,
    legacyRoleNormalized: true,
    disabledSessionRejected: true
  };
}

main().then((summary) => {
  console.log(`RBAC HTTP 通过：${JSON.stringify(summary)}`);
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await cleanup();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await prisma.$disconnect();
});
