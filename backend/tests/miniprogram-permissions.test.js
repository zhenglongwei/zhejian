const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PERMISSIONS,
  normalizeRoles,
  rolesOf,
  can,
  canAny,
  permissionView,
  roleLabel
} = require('../../constants/permissions');

test('小程序角色规范化、兼岗与未知角色默认拒绝', () => {
  assert.deepEqual(normalizeRoles({ roles: ['tech', 'advisor'] }), ['technician', 'advisor']);
  assert.equal(can('technician', PERMISSIONS.PRECHECK_WRITE), true);
  assert.equal(can('technician', PERMISSIONS.QUOTE_WRITE), false);
  assert.equal(can('technician', PERMISSIONS.SETTLEMENT_WRITE), false);
  assert.equal(can('technician', PERMISSIONS.CASE_PUBLISH), false);
  assert.equal(can('advisor', PERMISSIONS.EMPLOYEE_MANAGE), false);
  assert.equal(can(['technician', 'advisor'], PERMISSIONS.QUOTE_WRITE), true);
  assert.equal(can('unknown', PERMISSIONS.ORDER_READ), false);
  assert.equal(can([], PERMISSIONS.ORDER_READ), false);
  assert.equal(can(undefined, PERMISSIONS.ORDER_READ), false);
  assert.deepEqual(rolesOf({ id: 'u_001' }), ['advisor']);
  assert.deepEqual(rolesOf({ id: 'u_001', role: 'owner', roles: [] }), []);
  assert.deepEqual(rolesOf({ role: 'owner' }), ['owner']);
  assert.deepEqual(rolesOf({}), []);
  assert.equal(can(rolesOf({ id: 'u_001', role: 'owner', roles: [] }), PERMISSIONS.ORDER_READ), false);
  assert.equal(can('owner', 'unregistered'), false);
  assert.equal(canAny('technician', [PERMISSIONS.QUOTE_WRITE, PERMISSIONS.REPAIR_WRITE]), true);
  assert.equal(roleLabel(['tech', 'advisor']), '师傅 / 服务顾问');
});

test('permissionView 为页面提供统一布尔权限', () => {
  const view = permissionView(['technician', 'advisor']);
  assert.equal(view.orderCreate, true);
  assert.equal(view.quoteWrite, true);
  assert.equal(view.employeeManage, false);
  assert.equal(view.casePublish, true);
  assert.deepEqual(view.roles, ['technician', 'advisor']);
});
