const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PERMISSIONS,
  ALL_PERMISSIONS,
  normalizeRoles,
  can,
  assertPermission
} = require('../src/domain/permissions');

test('角色别名、兼岗与未知角色按并集和默认拒绝处理', () => {
  assert.deepEqual(normalizeRoles(['tech', 'advisor', 'advisor']), ['technician', 'advisor']);
  assert.equal(can('technician', PERMISSIONS.PRECHECK_WRITE), true);
  assert.equal(can('technician', PERMISSIONS.QUOTE_WRITE), false);
  assert.equal(can('technician', PERMISSIONS.SETTLEMENT_WRITE), false);
  assert.equal(can('technician', PERMISSIONS.CASE_PUBLISH), false);
  assert.equal(can('technician', PERMISSIONS.EMPLOYEE_MANAGE), false);
  assert.equal(can('advisor', PERMISSIONS.QUOTE_WRITE), true);
  assert.equal(can('advisor', PERMISSIONS.CASE_PUBLISH), true);
  assert.equal(can('advisor', PERMISSIONS.EMPLOYEE_MANAGE), false);
  assert.equal(can(['technician', 'advisor'], PERMISSIONS.SETTLEMENT_WRITE), true);
  assert.equal(can('unknown', PERMISSIONS.ORDER_READ), false);
  assert.equal(can('owner', 'unregistered:write'), false);
  assert.equal(can('owner', undefined), false);
  ALL_PERMISSIONS.forEach((permission) => {
    assert.equal(can('owner', permission), true, `owner should allow ${permission}`);
  });
});

test('assertPermission 对禁止操作返回 403/FORBIDDEN', () => {
  assert.doesNotThrow(() => assertPermission('advisor', PERMISSIONS.QUOTE_WRITE));
  assert.throws(
    () => assertPermission('technician', PERMISSIONS.QUOTE_WRITE),
    (error) => error.status === 403 && error.code === 'FORBIDDEN'
  );
});
