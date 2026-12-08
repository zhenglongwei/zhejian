function sendData(res, data, status) {
  return res.status(status || 200).json({
    code: 0,
    message: 'success',
    data: data === undefined ? null : data,
    request_id: res.req.requestId
  });
}

function asyncHandler(handler) {
  return function wrappedHandler(req, res, next) {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

module.exports = { sendData, asyncHandler };
