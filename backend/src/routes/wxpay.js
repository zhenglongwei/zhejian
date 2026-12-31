// 微信支付结果回调：验签、解密、幂等落库并延长门店订阅；按微信支付要求返回 SUCCESS/FAIL。
const express = require('express');
const subscription = require('../services/subscription-service');

const router = express.Router();

router.post('/notify', async (req, res) => {
  try {
    await subscription.handleWechatNotify({ headers: req.headers, rawBody: req.rawBody });
    res.status(200).json({ code: 'SUCCESS', message: '成功' });
  } catch (error) {
    console.warn('[wxpay] notify rejected', error.code || error.name || 'ERROR');
    res.status(500).json({ code: 'FAIL', message: '处理失败' });
  }
});

module.exports = router;
