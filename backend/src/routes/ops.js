// 运营后台接口：口令登录拿短时 JWT，查询门店订阅状态、线下收款开通/续期、查收款记录。
const express = require('express');
const { asyncHandler, sendData } = require('../lib/response');
const subscription = require('../services/subscription-service');

const router = express.Router();

function bearerToken(req) {
  const header = req.get('authorization') || '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

const requireOps = asyncHandler(async (req, res, next) => {
  subscription.verifyOpsToken(bearerToken(req));
  next();
});

router.post('/login', asyncHandler(async (req, res) => {
  sendData(res, subscription.opsLogin(req.body && req.body.password));
}));

router.get('/stores', requireOps, asyncHandler(async (req, res) => {
  sendData(res, { stores: await subscription.opsListStores(req.query.query || '') });
}));

router.post('/stores/:id/grant', requireOps, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const payload = {
    storeId: req.params.id,
    plan: body.plan,
    note: body.note,
    amountFen: body.amountFen
  };
  sendData(res, await subscription.grantOffline(payload, String(body.operator || '').trim() || '运营'));
}));

router.get('/stores/:id/orders', requireOps, asyncHandler(async (req, res) => {
  sendData(res, { orders: await subscription.listStoreOrders(req.params.id) });
}));

module.exports = router;
