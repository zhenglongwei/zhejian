const { RealFlow } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    const s = await flow.state();
    const d = s.pageData || {};
    console.log(JSON.stringify({
      route: s.route,
      orderId: d.orderId,
      submitting: d.submitting,
      readOnly: d.readOnly,
      quoteLocked: d.quoteLocked,
      formErrors: d.formErrors,
      quoteOwnerLink: d.quoteOwnerLink,
      diagnosisLink: d.diagnosisLink,
      mainQuote: d.order && d.order.mainQuote,
      lines: d.lines && d.lines.map((x) => ({ name: x.name, supplyType: x.supplyType, partSource: x.partSource, partBrand: x.partBrand, partModel: x.partModel, errors: x.errors })),
      actions: await flow.inspect('view, text, button').then((items) => items.filter((x) => x.text).slice(-30))
    }, null, 2));
    await flow.screenshot('debug-current');
  } finally { flow.disconnect(); }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
