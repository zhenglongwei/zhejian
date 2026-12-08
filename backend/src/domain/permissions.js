const { HttpError } = require('../lib/http-error');

const PERMISSIONS = Object.freeze({
  ORDER_READ: 'order:read',
  ORDER_CREATE: 'order:create',
  PRECHECK_WRITE: 'precheck:write',
  APPOINTMENT_WRITE: 'appointment:write',
  QUOTE_READ: 'quote:read',
  QUOTE_WRITE: 'quote:write',
  QUOTE_CONFIRM: 'quote:confirm',
  DIAGNOSTIC_AUTHORIZE: 'diagnostic:authorize',
  ASSIGNMENT_WRITE: 'assignment:write',
  REPAIR_WRITE: 'repair:write',
  QUALITY_WRITE: 'quality:write',
  SETTLEMENT_WRITE: 'settlement:write',
  HANDOVER_WRITE: 'handover:write',
  CASE_READ: 'case:read',
  CASE_PUBLISH: 'case:publish',
  EMPLOYEE_READ: 'employee:read',
  EMPLOYEE_MANAGE: 'employee:manage'
});

const ALL_PERMISSIONS = Object.freeze(Object.values(PERMISSIONS));
const ROLE_ALIASES = Object.freeze({ tech: 'technician' });
const VALID_ROLES = Object.freeze(['owner', 'advisor', 'technician']);

const ADVISOR_PERMISSIONS = new Set([
  PERMISSIONS.ORDER_READ,
  PERMISSIONS.ORDER_CREATE,
  PERMISSIONS.PRECHECK_WRITE,
  PERMISSIONS.APPOINTMENT_WRITE,
  PERMISSIONS.QUOTE_READ,
  PERMISSIONS.QUOTE_WRITE,
  PERMISSIONS.QUOTE_CONFIRM,
  PERMISSIONS.DIAGNOSTIC_AUTHORIZE,
  PERMISSIONS.ASSIGNMENT_WRITE,
  PERMISSIONS.REPAIR_WRITE,
  PERMISSIONS.QUALITY_WRITE,
  PERMISSIONS.SETTLEMENT_WRITE,
  PERMISSIONS.HANDOVER_WRITE,
  PERMISSIONS.CASE_READ,
  PERMISSIONS.CASE_PUBLISH,
  PERMISSIONS.EMPLOYEE_READ
]);

const TECHNICIAN_PERMISSIONS = new Set([
  PERMISSIONS.ORDER_READ,
  PERMISSIONS.ORDER_CREATE,
  PERMISSIONS.PRECHECK_WRITE,
  PERMISSIONS.APPOINTMENT_WRITE,
  PERMISSIONS.QUOTE_READ,
  PERMISSIONS.ASSIGNMENT_WRITE,
  PERMISSIONS.REPAIR_WRITE,
  PERMISSIONS.QUALITY_WRITE,
  PERMISSIONS.HANDOVER_WRITE,
  PERMISSIONS.CASE_READ
]);

const ROLE_PERMISSIONS = Object.freeze({
  owner: new Set(ALL_PERMISSIONS),
  advisor: ADVISOR_PERMISSIONS,
  technician: TECHNICIAN_PERMISSIONS
});

function normalizeRoles(roles) {
  const source = Array.isArray(roles) ? roles : String(roles || '').split(',');
  return [...new Set(source.map((role) => String(role || '').trim()).filter(Boolean)
    .map((role) => ROLE_ALIASES[role] || role))];
}

function can(roles, permission) {
  if (!ALL_PERMISSIONS.includes(permission)) return false;
  return normalizeRoles(roles).some((role) => {
    const granted = ROLE_PERMISSIONS[role];
    return !!granted && granted.has(permission);
  });
}

function assertPermission(roles, permission) {
  if (can(roles, permission)) return;
  throw new HttpError(403, '当前角色无此操作权限', 'FORBIDDEN');
}

module.exports = {
  PERMISSIONS,
  ALL_PERMISSIONS,
  VALID_ROLES,
  normalizeRoles,
  can,
  assertPermission
};
