const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/order/detail/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/order/detail/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order && cur.order.workflowStatus ? cur : null;
    }, { timeout: 30000 });
    console.log('ORDER', JSON.stringify({ status: s.order.workflowStatus, final: s.order.finalInspection, actions: s.workflowActions }));
    await flow.tapSelector('.workflow-btn[data-key="settlement"]');
    await flow.waitRoute('pages/settlement/index');
    s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order ? cur : null;
    }, { timeout: 30000, label: '结算页加载' });
    console.log('SETTLEMENT', JSON.stringify({
      amounts: s.order.amounts,
      settlement: s.order.settlement,
      discount: s.discount,
      otherDiscount: s.otherDiscount,
      paid: s.paid,
      method: s.method,
      keys: Object.keys(s).filter(k => /amount|discount|paid|method|settle|pay/i.test(k))
    }, null, 2));
    await flow.screenshot('120-settlement');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
