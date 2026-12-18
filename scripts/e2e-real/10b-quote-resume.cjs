const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';

(async () => {
  const flow = await RealFlow.connect();
  try {
    if (await flow.route() !== 'pages/quote/edit/index') {
      await flow.mp.reLaunch(`/pages/quote/edit/index?id=${ORDER_ID}`);
      await flow.waitRoute('pages/quote/edit/index');
    }
    await flow.waitFor(async () => !!(await flow.state()).pageData.lines, { timeout: 30000 });
    let s = (await flow.state()).pageData;
    if (!s.lines[0].priceText) await flow.inputSelector('.line [data-index="0"][data-field="price"]', '180');
    if (s.lines[0].supplyType !== 'service') {
      const page = await flow.page();
      const line = (await page.$$('.line'))[0];
      const option = await line.$('.supply-option[data-value="service"]');
      await option.tap();
      await sleep(300);
    }
    if (s.lines[1] && s.lines[1].supplyType === 'parts' && !s.lines[1].partSource) {
      const page = await flow.page();
      const line = (await page.$$('.line'))[1];
      const source = await line.$('.source-option[data-value="store"]');
      await source.tap();
      await sleep(300);
    }
    s = (await flow.state()).pageData;
    console.log('LINES_READY', JSON.stringify(s.lines.map(x => ({ name: x.name, price: x.priceText, supply: x.supplyType, source: x.partSource }))));
    const invalid = s.lines.some(x => !x.name || !(Number(x.qty) > 0) || !(Number(x.priceText) > 0) || !x.supplyType || (x.supplyType === 'parts' && (!x.partSource || !x.partBrand || !x.partModel)));
    if (invalid) throw new Error('报价必填项仍不完整');

    const page = await flow.page();
    const submit = await page.$('.quote-submit');
    await submit.tap();
    console.log('SUBMIT_TAPPED');
    for (let i = 0; i < 60; i += 1) {
      await sleep(1000);
      s = (await flow.state()).pageData;
      if (s.quoteOwnerLink) {
        console.log('QUOTE_SENT', JSON.stringify({ quoteId: s.quoteOwnerLink.quoteId, path: s.quoteOwnerLink.path, reportId: s.selectedReportId, report: s.selectedReportLabel }));
        await flow.screenshot('73-quote-sent-share');
        return;
      }
      if (s.formErrorVisible) throw new Error('报价校验失败 ' + JSON.stringify(s.formErrors));
      if (i % 5 === 0) console.log('WAIT', i, 'submitting', s.submitting, 'toast?', s.loginError);
    }
    throw new Error('报价发送后未出现分享面板');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
