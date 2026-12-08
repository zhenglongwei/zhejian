const express = require('express');
const { asyncHandler, sendData } = require('../lib/response');
const { requireMerchant } = require('../middleware/auth');
const auth = require('../services/wechat-auth-service');
const stores = require('../services/store-service');
const { registerStoreSchema } = require('../schemas/store');
const { parse } = require('../schemas/order');

const router = express.Router();

router.post('/wechat-login', asyncHandler(async (req, res) => {
  sendData(res, await auth.wechatLogin(req.body && req.body.code));
}));

router.post('/bind-wechat', asyncHandler(async (req, res) => {
  sendData(res, await auth.bindEmployee(req.body || {}));
}));

router.post('/register-store', asyncHandler(async (req, res) => {
  const payload = parse(registerStoreSchema, req.body);
  const bindTicket = req.body && req.body.bindTicket;
  sendData(res, await stores.registerStore(payload, bindTicket), 201);
}));

router.post('/switch-store', requireMerchant, asyncHandler(async (req, res) => {
  const employeeId = String((req.body && req.body.employeeId) || '').trim();
  if (!employeeId) {
    const error = new Error('请选择要进入的门店');
    error.status = 400;
    error.code = 'EMPLOYEE_ID_REQUIRED';
    throw error;
  }
  sendData(res, await auth.switchStore(req.auth, employeeId));
}));

router.get('/session', requireMerchant, asyncHandler(async (req, res) => {
  sendData(res, await auth.currentSession(req.auth.employeeId, req.auth.storeId, req.auth));
}));

module.exports = router;
