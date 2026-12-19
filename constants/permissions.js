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
  AI_JUDGMENT_WRITE: 'ai-judgment:write',
  EMPLOYEE_READ: 'employee:read',
  EMPLOYEE_MANAGE: 'employee:manage'
});

const ALL_PERMISSIONS = Object.freeze(Object.values(PERMISSIONS));
// 历史数据与旧版本小程序仍会提交顾问、师傅角色，统一归一为员工。
const ROLE_ALIASES = Object.freeze({ tech: 'staff', advisor: 'staff', technician: 'staff' });
const VALID_ROLES = Object.freeze(['owner', 'staff']);

const ROLE_LABELS = Object.freeze({
  owner: '老板',
  staff: '员工'
});

// 员工可完成全部门店业务动作；仅员工与门店管理归老板。
const STAFF_PERMISSIONS = new Set(
  ALL_PERMISSIONS.filter((permission) => permission !== PERMISSIONS.EMPLOYEE_MANAGE)
);

const ROLE_PERMISSIONS = Object.freeze({
  owner: new Set(ALL_PERMISSIONS),
  staff: STAFF_PERMISSIONS
});

const VIEW_KEYS = Object.freeze({
  orderRead: PERMISSIONS.ORDER_READ,
  orderCreate: PERMISSIONS.ORDER_CREATE,
  precheckWrite: PERMISSIONS.PRECHECK_WRITE,
  appointmentWrite: PERMISSIONS.APPOINTMENT_WRITE,
  quoteRead: PERMISSIONS.QUOTE_READ,
  quoteWrite: PERMISSIONS.QUOTE_WRITE,
  quoteConfirm: PERMISSIONS.QUOTE_CONFIRM,
  diagnosticAuthorize: PERMISSIONS.DIAGNOSTIC_AUTHORIZE,
  assignmentWrite: PERMISSIONS.ASSIGNMENT_WRITE,
  repairWrite: PERMISSIONS.REPAIR_WRITE,
  qualityWrite: PERMISSIONS.QUALITY_WRITE,
  settlementWrite: PERMISSIONS.SETTLEMENT_WRITE,
  handoverWrite: PERMISSIONS.HANDOVER_WRITE,
  caseRead: PERMISSIONS.CASE_READ,
  casePublish: PERMISSIONS.CASE_PUBLISH,
  aiJudgmentWrite: PERMISSIONS.AI_JUDGMENT_WRITE,
  employeeRead: PERMISSIONS.EMPLOYEE_READ,
  employeeManage: PERMISSIONS.EMPLOYEE_MANAGE
});

function normalizeRoles(roles) {
  let source;
  if (Array.isArray(roles)) {
    source = roles;
  } else if (roles && typeof roles === 'object') {
    source = roles.roles || roles.role || '';
    return normalizeRoles(source);
  } else {
    source = String(roles || '').split(',');
  }
  return [...new Set(source.map((role) => String(role || '').trim()).filter(Boolean)
    .map((role) => ROLE_ALIASES[role] || role))];
}

function rolesOf(userOrRoles) {
  if (userOrRoles && !Array.isArray(userOrRoles) && typeof userOrRoles === 'object') {
    // 新会话明确返回 roles（包括空数组/空串）时，不再回退到可能陈旧的 role。
    if (Object.prototype.hasOwnProperty.call(userOrRoles, 'roles')) {
      return normalizeRoles(userOrRoles.roles);
    }
    if (Object.prototype.hasOwnProperty.call(userOrRoles, 'role')) {
      return normalizeRoles(userOrRoles.role);
    }
    // 仅兼容带员工 ID 的旧本地缓存/测试注入；未登录空对象不授予任何角色。
    return userOrRoles.id ? ['staff'] : [];
  }
  return normalizeRoles(userOrRoles);
}

function can(roles, permission) {
  if (!ALL_PERMISSIONS.includes(permission)) return false;
  const normalized = normalizeRoles(roles);
  // 空角色与未知角色均默认拒绝；仅完全未提供角色信息的旧调用方由 rolesOf 兼容。
  return normalized.some((role) => {
    const granted = ROLE_PERMISSIONS[role];
    return !!granted && granted.has(permission);
  });
}

function canAny(roles, permissions) {
  return (permissions || []).some((permission) => can(roles, permission));
}

function roleLabels(roles) {
  return normalizeRoles(roles).map((role) => ROLE_LABELS[role] || role);
}

function roleLabel(roles) {
  const labels = roleLabels(roles);
  return labels.length ? labels.join(' / ') : '门店员工';
}

// 兼容 tasks 中的 rolesLabel 命名。
const rolesLabel = roleLabel;

function permissionView(roles) {
  const normalized = normalizeRoles(roles);
  const result = {};
  Object.keys(VIEW_KEYS).forEach((key) => {
    result[key] = can(normalized, VIEW_KEYS[key]);
  });
  result.roles = normalized;
  result.roleLabel = roleLabel(normalized);
  result.isOwner = normalized.includes('owner');
  result.isStaff = normalized.includes('staff');
  return result;
}

function forbiddenError(message) {
  const error = new Error(message || '当前角色无此操作权限');
  error.statusCode = 403;
  error.code = 'FORBIDDEN';
  return error;
}

function assertCan(roles, permission, message) {
  if (can(roles, permission)) return;
  throw forbiddenError(message);
}

function currentUser() {
  try {
    const app = getApp();
    return app && app.globalData ? (app.globalData.user || {}) : {};
  } catch (error) {
    return {};
  }
}

function refreshPermissions(page) {
  const user = currentUser();
  const perm = permissionView(rolesOf(user));
  if (page && typeof page.setData === 'function') {
    page.setData({
      perm,
      currentRoles: perm.roles,
      roleLabel: perm.roleLabel
    });
  }
  return perm;
}

function ensurePermission(page, permission, options) {
  const settings = options || {};
  const user = currentUser();
  const roles = rolesOf(user);
  if (can(roles, permission)) {
    if (page && typeof page.setData === 'function') refreshPermissions(page);
    return true;
  }
  if (page && typeof page.setData === 'function') refreshPermissions(page);
  if (settings.toast !== false && typeof wx !== 'undefined' && wx.showToast) {
    wx.showToast({
      title: settings.message || '当前角色无此操作权限',
      icon: 'none',
      duration: 2200
    });
  }
  return false;
}

module.exports = {
  PERMISSIONS,
  ALL_PERMISSIONS,
  VALID_ROLES,
  ROLE_LABELS,
  ROLE_ALIASES,
  normalizeRoles,
  rolesOf,
  can,
  canAny,
  roleLabel,
  rolesLabel,
  roleLabels,
  permissionView,
  forbiddenError,
  assertCan,
  refreshPermissions,
  ensurePermission
};
