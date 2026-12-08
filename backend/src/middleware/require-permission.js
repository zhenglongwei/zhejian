const { assertPermission } = require('../domain/permissions');

function requirePermission(permission) {
  return (req, res, next) => {
    try {
      assertPermission(req.auth && req.auth.roles, permission);
      next();
    } catch (error) {
      next(error);
    }
  };
}

module.exports = { requirePermission };
