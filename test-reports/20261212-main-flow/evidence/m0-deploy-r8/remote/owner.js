const express = require('express');
const multer = require('multer');
const { asyncHandler, sendData } = require('../lib/response');
const { badRequest, HttpError } = require('../lib/http-error');
const ownerService = require('../services/owner-service');

const router = express.Router();
const signatureUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 3 },
  fileFilter(req, file, callback) {
    if (['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype)) {
      callback(null, true);
      return;
    }
    callback(badRequest('签名图片格式不正确'));
  }
});

function tokenOf(req) {
  return String(req.get('x-owner-token') || req.body?.token || req.query.token || '');
}

router.get('/intake', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getIntake(tokenOf(req)));
}));

router.post('/intake/confirm', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.confirmIntake(tokenOf(req), req.body || {}));
}));

router.get('/precheck', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getPrecheckReport(tokenOf(req)));
}));

router.get('/diagnosis', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getDiagnosis(tokenOf(req)));
}));

router.post('/diagnosis/confirm', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.confirmDiagnosis(tokenOf(req), req.body || {}));
}));

router.get('/quotes/:quoteId?', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getQuote(tokenOf(req), req.params.quoteId));
}));

router.post('/quotes/:quoteId/decision', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.decideQuote(tokenOf(req), req.params.quoteId, req.body || {}));
}));

router.get('/progress', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getProgress(tokenOf(req)));
}));

router.post('/progress/supplements/:quoteId/decision', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.decideProgressSupplement(tokenOf(req), req.params.quoteId, req.body || {}));
}));

router.get('/completion', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getCompletion(tokenOf(req)));
}));

router.get('/settlement', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getSettlement(tokenOf(req)));
}));

router.post('/settlement/payment-notice', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.notifyOwnerPayment(tokenOf(req), req.body || {}));
}));

router.get('/report', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getReport(tokenOf(req)));
}));

router.post('/report/sign', (req, res, next) => {
  signatureUpload.single('signature')(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') {
      next(new HttpError(413, '签名图片过大，请重新签名', 'SIGNATURE_TOO_LARGE'));
      return;
    }
    next(error instanceof HttpError ? error : badRequest('签名上传失败，请重试'));
  });
}, asyncHandler(async (req, res) => {
  const token = tokenOf(req);
  sendData(res, await ownerService.signReport(token, req.body || {}, req.file));
}));

module.exports = router;
