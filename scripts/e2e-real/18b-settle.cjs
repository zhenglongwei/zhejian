const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    let state = await flow.state();
    let s = state.pageData;
    if (state.route !== 'pages/settlement/index') {
      if (s.order && s.order.settlement && s.order.settlement.status === 'settled') { console.log('ALREADY_SETTLED'); return; }
      await flow.mp.reLaunch('/pages/order/detail/index?id=o_6fe9098a-8e5d-4e81-b30d-69bdcb057394');
      await flow.waitRoute('pages/order/detail/index');
      await flow.waitFor(async () => !!(await flow.state()).pageData.order, { timeout: 30000 });
      await flow.tapSelector('.workflow-btn[data-key="settlement"]');
      await flow.waitRoute('pages/settlement/index');
      s = (await flow.waitFor(async () => (await flow.state()).pageData.order ? (await flow.state()).pageData : null, { timeout: 30000 }));
    }
    if (s.order.settlement && s.order.settlement.status === 'settled') { console.log('ALREADY_SETTLED'); return; }
    await flow.tapSelector('.payment-method[data-key="cash"]');
    await flow.inputSelector('input[data-field="paidText"]', '260');
    let page = await flow.page();
    let submit = await page.$('.settlement-submit-bar .btn');
    await submit.tap();
    await flow.waitFor(async () => (await flow.state()).pageData.formErrorVisible, { timeout: 10000, label: '金额差异校验面板' });
    s = (await flow.state()).pageData;
    console.log('DIFFERENCE_BLOCKED', JSON.stringify(s.formErrors));
    await flow.screenshot('121-settlement-difference-validation');
    await flow.tapInside('form-error-panel', '.form-error-footer').catch(() => {});
    await flow.inputSelector('input[data-field="paidText"]', '280');
    await flow.inputSelector('textarea[data-field="note"]', '自动化测试：线下现金收款，未发生真实资金交易');
    await sleep(400);
    await flow.screenshot('122-settlement-filled');
    page = await flow.page();
    submit = await page.$('.settlement-submit-bar .btn');
    await submit.tap();
    s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order.settlement && cur.order.settlement.status === 'settled' ? cur : null;
    }, { timeout: 60000, interval: 1000, label: '结算结清' });
    console.log('SETTLED', JSON.stringify({ paid: s.order.settlement.paid, method: s.order.settlement.paymentMethod, status: s.order.settlement.status, amounts: s.order.amounts }));
    await flow.screenshot('123-settled');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
