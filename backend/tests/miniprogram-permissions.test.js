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

test('小程序角色规范化、员工权限与未知角色默认拒绝', () => {
  assert.deepEqual(normalizeRoles({ roles: ['tech', 'advisor'] }), ['staff']);
  assert.equal(can('staff', PERMISSIONS.PRECHECK_WRITE), true);
  assert.equal(can('staff', PERMISSIONS.QUOTE_WRITE), true);
  assert.equal(can('staff', PERMISSIONS.SETTLEMENT_WRITE), true);
  assert.equal(can('staff', PERMISSIONS.CASE_PUBLISH), true);
  assert.equal(can('staff', PERMISSIONS.EMPLOYEE_MANAGE), false);
  assert.equal(can('owner', PERMISSIONS.EMPLOYEE_MANAGE), true);
  assert.equal(can('unknown', PERMISSIONS.ORDER_READ), false);
  assert.equal(can([], PERMISSIONS.ORDER_READ), false);
  assert.equal(can(undefined, PERMISSIONS.ORDER_READ), false);
  assert.deepEqual(rolesOf({ id: 'u_001' }), ['staff']);
  assert.deepEqual(rolesOf({ id: 'u_001', role: 'owner', roles: [] }), []);
  assert.deepEqual(rolesOf({ role: 'owner' }), ['owner']);
  assert.deepEqual(rolesOf({}), []);
  assert.equal(can(rolesOf({ id: 'u_001', role: 'owner', roles: [] }), PERMISSIONS.ORDER_READ), false);
  assert.equal(can('owner', 'unregistered'), false);
  assert.equal(canAny('staff', [PERMISSIONS.QUOTE_WRITE, PERMISSIONS.REPAIR_WRITE]), true);
  assert.equal(roleLabel(['tech', 'advisor']), '员工');
  assert.equal(roleLabel(['owner']), '老板');
});

test('permissionView 为页面提供统一布尔权限', () => {
  const view = permissionView(['staff']);
  assert.equal(view.orderCreate, true);
  assert.equal(view.quoteWrite, true);
  assert.equal(view.employeeManage, false);
  assert.equal(view.casePublish, true);
  assert.deepEqual(view.roles, ['staff']);
  assert.equal(view.isStaff, true);
  assert.equal(view.isOwner, false);
});
