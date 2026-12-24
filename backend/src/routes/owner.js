const express = require('express');
const multer = require('multer');
const { asyncHandler, sendData } = require('../lib/response');
const { badRequest, HttpError } = require('../lib/http-error');
const ownerService = require('../services/owner-service');
const ownerQa = require('../services/owner-qa-service');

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

router.get('/teardown', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getTeardownReport(tokenOf(req)));
}));

router.get('/diagnosis', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getDiagnosis(tokenOf(req)));
}));

router.post('/diagnosis/confirm', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.confirmDiagnosis(tokenOf(req), req.body || {}));
}));

// 合并包：预检报告、拆检方案、拆检报价一次发送、一次确认。
router.get('/package', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getPackage(tokenOf(req)));
}));

router.post('/package/confirm', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.confirmPackage(tokenOf(req), req.body || {}));
}));

router.get('/quotes/:quoteId?', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getQuote(tokenOf(req), req.params.quoteId));
}));

router.post('/quotes/:quoteId/decision', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.decideQuote(tokenOf(req), req.params.quoteId, req.body || {}));
}));

router.post('/quotes/:quoteId/unchecked-ack', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.ackUnchecked(tokenOf(req), req.params.quoteId, req.body || {}));
}));

router.get('/progress', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.getProgress(tokenOf(req)));
}));

router.post('/progress/supplements/:quoteId/decision', asyncHandler(async (req, res) => {
  sendData(res, await ownerService.decideProgressSupplement(tokenOf(req), req.params.quoteId, req.body || {}));
}));

// 车主问答：任何有效车主链接都可提问；中立的 AI 只依据本单事实回答，不转交门店。
router.get('/qa', asyncHandler(async (req, res) => {
  sendData(res, await ownerQa.listForOwner(tokenOf(req)));
}));

router.post('/qa', asyncHandler(async (req, res) => {
  sendData(res, await ownerQa.ask(tokenOf(req), req.body || {}));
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

router.post('/report/confirm', asyncHandler(async (req, res) => {
  const token = tokenOf(req);
  sendData(res, await ownerService.confirmOwnerReport(token, req.body || {}));
}));

// 兼容旧版小程序的 multipart 请求；即使仍带签名文件，也只解析表单，不保存图片。
router.post('/report/sign', (req, res, next) => {
  signatureUpload.single('signature')(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') {
      next(new HttpError(413, '确认图片过大，请重试', 'SIGNATURE_TOO_LARGE'));
      return;
    }
    next(error instanceof HttpError ? error : badRequest('确认提交失败，请重试'));
  });
}, asyncHandler(async (req, res) => {
  const token = tokenOf(req);
  sendData(res, await ownerService.confirmOwnerReport(token, req.body || {}));
}));

module.exports = router;
