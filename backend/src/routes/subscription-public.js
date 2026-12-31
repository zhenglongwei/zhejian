// 网页/电脑端自助下单：门店凭运营后台生成的签名链接查看套餐、生成微信 Native 收款码并查询支付结果。
const express = require('express');
const QRCode = require('qrcode');
const subscription = require('../services/subscription-service');
const { asyncHandler, sendData } = require('../lib/response');

const router = express.Router();

router.use((req, res, next) => {
  res.set({
    'Cache-Control': 'no-store, max-age=0',
    'CDN-Cache-Control': 'no-store'
  });
  next();
});

router.get('/info', asyncHandler(async (req, res) => {
  sendData(res, await subscription.getWebPayInfo({
    storeId: req.query.store,
    sig: req.query.sig
  }));
}));

router.post('/native-orders', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const result = await subscription.createNativeOrder({
    storeId: body.store,
    sig: body.sig,
    plan: body.plan
  });
  const qrDataUrl = await QRCode.toDataURL(result.codeUrl, {
    type: 'image/png',
    width: 280,
    margin: 1,
    errorCorrectionLevel: 'M'
  });
  sendData(res, Object.assign({}, result, { qrDataUrl }), 201);
}));

router.get('/orders/:id', asyncHandler(async (req, res) => {
  sendData(res, await subscription.getNativeOrderStatus({
    storeId: req.query.store,
    sig: req.query.sig,
    orderId: req.params.id
  }));
}));

module.exports = router;
