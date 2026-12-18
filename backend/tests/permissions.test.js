const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PERMISSIONS,
  ALL_PERMISSIONS,
  normalizeRoles,
  can,
  assertPermission
} = require('../src/domain/permissions');

test('角色归一、老板全权限、员工仅缺员工管理、未知角色默认拒绝', () => {
  assert.deepEqual(normalizeRoles(['tech', 'advisor', 'advisor']), ['staff']);
  assert.deepEqual(normalizeRoles(['technician', 'owner']), ['staff', 'owner']);
  assert.equal(can('staff', PERMISSIONS.PRECHECK_WRITE), true);
  assert.equal(can('staff', PERMISSIONS.QUOTE_WRITE), true);
  assert.equal(can('staff', PERMISSIONS.QUOTE_CONFIRM), true);
  assert.equal(can('staff', PERMISSIONS.SETTLEMENT_WRITE), true);
  assert.equal(can('staff', PERMISSIONS.CASE_PUBLISH), true);
  assert.equal(can('staff', PERMISSIONS.EMPLOYEE_MANAGE), false);
  assert.equal(can('technician', PERMISSIONS.QUOTE_WRITE), true);
  assert.equal(can('advisor', PERMISSIONS.CASE_PUBLISH), true);
  assert.equal(can('advisor', PERMISSIONS.EMPLOYEE_MANAGE), false);
  assert.equal(can('unknown', PERMISSIONS.ORDER_READ), false);
  assert.equal(can('owner', 'unregistered:write'), false);
  assert.equal(can('owner', undefined), false);
  ALL_PERMISSIONS.forEach((permission) => {
    assert.equal(can('owner', permission), true, `owner should allow ${permission}`);
  });
});

test('assertPermission 对禁止操作返回 403/FORBIDDEN', () => {
  assert.doesNotThrow(() => assertPermission('staff', PERMISSIONS.QUOTE_WRITE));
  assert.throws(
    () => assertPermission('staff', PERMISSIONS.EMPLOYEE_MANAGE),
    (error) => error.status === 403 && error.code === 'FORBIDDEN'
  );
});
