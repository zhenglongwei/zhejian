const jwt = require('jsonwebtoken');
const config = require('../config');
const prisma = require('../lib/prisma');
const { HttpError } = require('../lib/http-error');
const { asyncHandler } = require('../lib/response');
const { normalizeRoles } = require('../domain/permissions');

function tokenPayload(req) {
  if (config.authMode === 'mock') {
    if (config.nodeEnv === 'production') {
      throw new HttpError(401, '生产环境禁止 mock 身份', 'UNAUTHORIZED');
    }
    return {
      storeId: req.get('x-store-id') || config.mockStoreId,
      employeeId: req.get('x-employee-id') || config.mockEmployeeId
    };
  }

  const header = req.get('authorization') || '';
  if (!header.startsWith('Bearer ')) {
    throw new HttpError(401, '请先登录', 'UNAUTHORIZED');
  }

  try {
    const payload = jwt.verify(header.slice(7), config.jwtSecret);
    if (payload.aud !== 'merchant' || !payload.storeId || !payload.employeeId) {
      throw new Error('invalid merchant token');
    }
    return payload;
  } catch (error) {
    throw new HttpError(401, '登录已失效，请重新登录', 'UNAUTHORIZED');
  }
}

const requireMerchant = asyncHandler(async (req, res, next) => {
  const payload = tokenPayload(req);
  const employee = await prisma.employee.findFirst({
    // 员工 ID 在 MySQL 中可能大小写不敏感，鉴权后必须使用数据库真实 ID。
    where: { id: payload.employeeId, storeId: payload.storeId, status: 'active' },
    include: { store: { include: { certification: true } } }
  });

  const sessionRevoked = config.authMode === 'jwt' && employee
    && (!employee.wechatOpenId || (payload.authEpoch || 0) !== employee.authEpoch);
  if (!employee || employee.store.status !== 'active' || sessionRevoked) {
    throw new HttpError(401, '账号或登录会话已失效，请重新登录', 'UNAUTHORIZED');
  }

  req.auth = {
    storeId: employee.storeId,
    employeeId: employee.id,
    actorName: employee.name,
    name: employee.name,
    roles: normalizeRoles(employee.roles),
    authEpoch: employee.authEpoch || 0,
    wechatOpenId: employee.wechatOpenId || ''
  };
  next();
});

module.exports = { requireMerchant };
