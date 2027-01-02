// 运营后台接口：口令登录拿短时 JWT，查询门店订阅状态、线下收款开通/续期、查收款记录。
const express = require('express');
const { asyncHandler, sendData } = require('../lib/response');
const subscription = require('../services/subscription-service');
const reminderDigest = require('../services/reminder-digest-service');
const mvpBilling = require('../services/mvp-billing-service');
const { HttpError } = require('../lib/http-error');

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

// 极简案例文案小程序：全局收费开关（关闭时全部免费，不扣体验/月额度）。
router.get('/mvp-billing', requireOps, asyncHandler(async (req, res) => {
  sendData(res, await mvpBilling.getMvpBillingSetting());
}));

router.put('/mvp-billing', requireOps, asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (typeof body.enabled !== 'boolean') {
    throw new HttpError(400, 'enabled 必须为布尔值', 'INVALID_BILLING_SWITCH');
  }
  sendData(res, await mvpBilling.setMvpBillingEnabled(body.enabled, {
    operator: body.operator
  }));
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

// 每日售后提醒汇总：外部定时任务（cron）带运营后台 Bearer 口令调用，给已订阅员工各发一条订阅消息。
router.post('/reminders/digest/run', requireOps, asyncHandler(async (req, res) => {
  const body = req.body || {};
  sendData(res, await reminderDigest.runDailyDigest({ now: body.now || undefined }));
}));

module.exports = router;
