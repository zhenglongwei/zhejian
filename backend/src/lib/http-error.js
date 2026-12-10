class HttpError extends Error {
  constructor(status, message, code, data) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code || 'BUSINESS_ERROR';
    this.data = data || null;
  }
}

function badRequest(message, dataOrCode) {
  // 兼容 badRequest(message, { reasons }) 与 badRequest(message, 'STABLE_CODE') 两种用法。
  if (typeof dataOrCode === 'string') {
    return new HttpError(400, message, dataOrCode);
  }
  return new HttpError(400, message, 'BAD_REQUEST', dataOrCode);
}

function notFound(message) {
  return new HttpError(404, message || '资源不存在', 'NOT_FOUND');
}

function conflict(message, dataOrCode) {
  // 兼容 conflict(message, 'STABLE_CODE') 与 conflict(message, { reasons }) 两种用法。
  if (typeof dataOrCode === 'string') {
    return new HttpError(409, message, dataOrCode);
  }
  return new HttpError(409, message, 'STATE_CONFLICT', dataOrCode);
}

module.exports = { HttpError, badRequest, notFound, conflict };
