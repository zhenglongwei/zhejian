const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.evaluate(() => {
      if (!wx.__e2eOriginalRequest) {
        wx.__e2eRequestLogs = [];
        wx.__e2eToastLogs = [];
        wx.__e2eModalLogs = [];
        wx.__e2eOriginalRequest = wx.request;
        wx.request = function (options) {
          const started = Date.now();
          const opts = Object.assign({}, options);
          const success = opts.success;
          const fail = opts.fail;
          opts.success = (res) => {
            wx.__e2eRequestLogs.push({ url: options.url, method: options.method, statusCode: res.statusCode, code: res.data && res.data.code, message: res.data && res.data.message, at: Date.now() - started });
            if (success) success(res);
          };
          opts.fail = (err) => {
            wx.__e2eRequestLogs.push({ url: options.url, method: options.method, networkError: err.errMsg, at: Date.now() - started });
            if (fail) fail(err);
          };
          return wx.__e2eOriginalRequest(opts);
        };
        const toast = wx.showToast;
        wx.showToast = function (opts) { wx.__e2eToastLogs.push({ title: opts.title, icon: opts.icon }); return toast(opts); };
        const modal = wx.showModal;
        wx.showModal = function (opts) { wx.__e2eModalLogs.push({ title: opts.title, content: opts.content }); return modal(opts); };
      }
      wx.__e2eRequestLogs = [];
      wx.__e2eToastLogs = [];
      wx.__e2eModalLogs = [];
      return true;
    });
    const page = await flow.page();
    const submit = await page.$('.quote-submit');
    await submit.tap();
    console.log('TAPPED');
    await sleep(12000);
    const logs = await flow.mp.evaluate(() => ({
      requests: wx.__e2eRequestLogs,
      toasts: wx.__e2eToastLogs,
      modals: wx.__e2eModalLogs,
      submitting: getCurrentPages().slice(-1)[0].data.submitting,
      formErrors: getCurrentPages().slice(-1)[0].data.formErrors,
      formErrorVisible: getCurrentPages().slice(-1)[0].data.formErrorVisible,
      link: getCurrentPages().slice(-1)[0].data.quoteOwnerLink,
      changeReason: getCurrentPages().slice(-1)[0].data.changeReason,
      lines: getCurrentPages().slice(-1)[0].data.lines.map(x => ({ name: x.name, photoId: x.photoId, supplyType: x.supplyType }))
    }));
    console.log('SUBMIT_DEBUG', JSON.stringify(logs, null, 2));
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
