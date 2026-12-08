const crypto = require('crypto');

function requestContext(req, res, next) {
  const incoming = req.get('x-request-id');
  req.requestId = incoming && incoming.length <= 80 ? incoming : `req_${crypto.randomUUID()}`;
  res.setHeader('x-request-id', req.requestId);
  next();
}

module.exports = requestContext;
