const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    let s = (await flow.state()).pageData;
    if (s.delivered) { console.log('ALREADY_DELIVERED'); return; }
    await flow.mp.evaluate(() => {
      wx.__handoverReq = [];
      const original = wx.request;
      wx.request = function (options) {
        const start = Date.now();
        const opts = Object.assign({}, options);
        const success = opts.success;
        const fail = opts.fail;
        opts.success = res => {
          if (options.url.includes('/handover')) wx.__handoverReq.push({ status: res.statusCode, data: res.data, ms: Date.now() - start });
          if (success) success(res);
        };
        opts.fail = err => {
          if (options.url.includes('/handover')) wx.__handoverReq.push({ fail: err.errMsg, ms: Date.now() - start });
          if (fail) fail(err);
        };
        return original(opts);
      };
    });
    await flow.tapText('复核并确认交车', { exact: true });
    await flow.waitFor(async () => (await flow.state()).pageData.showSubmitConfirm, { timeout: 10000 });
    await flow.tapText('确认无误，完成交车', { exact: true });
    for (let i = 0; i < 30; i += 1) {
      await sleep(1000);
      const logs = await flow.mp.evaluate(() => wx.__handoverReq);
      s = (await flow.state()).pageData;
      if (logs.length || s.delivered) {
        console.log('HANDOVER_RESULT', JSON.stringify({ logs, delivered: s.delivered, submitting: s.submitting, orderDelivered: s.order && s.order.deliveredAt }, null, 2));
        break;
      }
    }
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
