const { HttpError } = require('../lib/http-error');

function notFoundHandler(req, res, next) {
  next(new HttpError(404, '接口不存在', 'ROUTE_NOT_FOUND'));
}

function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);

  const status = error.status || 500;
  const code = error.code || 'INTERNAL_ERROR';
  const message = status >= 500 && !(error instanceof HttpError) ? '服务暂时不可用' : error.message;

  if (status >= 500) {
    console.error(`[${req.requestId}]`, error);
  }

  return res.status(status).json({
    code,
    message,
    data: error.data || null,
    request_id: req.requestId
  });
}

module.exports = { notFoundHandler, errorHandler };
