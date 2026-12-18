const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.evaluate(() => {
      if (!wx.__e2eReq) {
        wx.__e2eReq = [];
        const original = wx.request;
        wx.request = function (options) {
          const start = Date.now();
          const opts = Object.assign({}, options);
          const success = opts.success;
          const fail = opts.fail;
          opts.success = res => {
            wx.__e2eReq.push({ url: options.url, method: options.method, status: res.statusCode, data: res.data, ms: Date.now() - start });
            if (success) success(res);
          };
          opts.fail = err => {
            wx.__e2eReq.push({ url: options.url, method: options.method, fail: err.errMsg, ms: Date.now() - start });
            if (fail) fail(err);
          };
          return original(opts);
        };
      }
      wx.__e2eReq = [];
      const p = getCurrentPages().slice(-1)[0];
      p.setData({ submitting: false });
      return true;
    });
    const page = await flow.page();
    const submit = await page.$('.completion-page > .btn--block');
    await submit.tap();
    for (let i = 0; i < 40; i += 1) {
      await sleep(1000);
      const data = await flow.mp.evaluate(() => ({
        requests: wx.__e2eReq.filter(x => x.url.includes('completion') || x.method !== 'GET'),
        declared: getCurrentPages().slice(-1)[0].data.declared,
        submitting: getCurrentPages().slice(-1)[0].data.submitting,
        route: getCurrentPages().slice(-1)[0].route
      }));
      if (i % 3 === 0) console.log('WAIT', i, JSON.stringify(data));
      if (data.declared || data.requests.some(x => x.url.includes('completion'))) {
        console.log('FINAL', JSON.stringify(data, null, 2));
        if (data.declared || data.requests.length) break;
      }
    }
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
