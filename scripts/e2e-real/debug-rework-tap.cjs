const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    const read = async () => {
      const s = await flow.state();
      const d = s.pageData || {};
      const item = d.items && d.items[0];
      return {
        route: s.route,
        orderStatus: d.order && d.order.workflowStatus,
        qualityStatus: d.order && d.order.qualityStatus,
        item: item && {
          note: item.note, saving: item.saving, editable: item.editable,
          completedAt: item.completedAt, reworking: item.reworking,
          missing: item.missing, photos: item.groups.map((g) => ({ kind: g.kind, count: g.photos.length, uploading: g.photos.some((p) => p.uploading), error: g.photos.some((p) => p.uploadError) }))
        },
        errors: d.formErrors
      };
    };
    console.log('BEFORE', JSON.stringify(await read(), null, 2));
    await flow.mp.evaluate(() => {
      wx.__e2eRequests = [];
      if (!wx.__e2eOriginalRequest) {
        wx.__e2eOriginalRequest = wx.request;
        wx.request = function (options) {
          const entry = { url: options.url, method: options.method, at: Date.now() };
          wx.__e2eRequests.push(entry);
          const success = options.success;
          const fail = options.fail;
          options.success = function (res) {
            entry.statusCode = res.statusCode;
            entry.response = typeof res.data === 'string' ? res.data.slice(0, 800) : JSON.stringify(res.data || {}).slice(0, 800);
            if (success) success(res);
          };
          options.fail = function (error) { entry.fail = error; if (fail) fail(error); };
          return wx.__e2eOriginalRequest(options);
        };
      }
    });
    const page = await flow.page();
    const buttons = await page.$$('.work-card__actions .btn');
    console.log('BUTTONS', buttons.length);
    await buttons[buttons.length - 1].tap();
    await sleep(6000);
    console.log('AFTER', JSON.stringify(await read(), null, 2));
    console.log('REQUESTS', JSON.stringify(await flow.mp.evaluate(() => wx.__e2eRequests), null, 2));
    await flow.screenshot('debug-rework-after-tap');
  } finally {
    flow.disconnect();
  }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
