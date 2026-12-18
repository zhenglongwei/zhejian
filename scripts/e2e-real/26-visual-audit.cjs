const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_c3159af8-7580-4c20-ac80-7fefb660fe24';
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';

(async () => {
  const flow = await RealFlow.connect();
  const results = [];
  async function shot(name, route, wait) {
    await flow.mp.reLaunch(route);
    await sleep(wait || 4000);
    const state = await flow.state();
    const errors = (state.pageData && state.pageData.formErrors) || [];
    const file = await flow.screenshot(name);
    results.push({ name, route: state.route, file, formErrors: errors.length });
  }
  try {
    await shot('160-visual-workbench', '/pages/workbench/index');
    await shot('161-visual-orders', '/pages/orders/index');
    await shot('162-visual-order', `/pages/order/detail/index?id=${ORDER_ID}`);
    await shot('163-visual-inspect', `/pages/inspect/index?id=${ORDER_ID}`);
    await shot('164-visual-quote', `/pages/quote/edit/index?id=${ORDER_ID}`);
    await shot('165-visual-work', `/pages/work-evidence/index?id=${ORDER_ID}`);
    await shot('166-visual-settlement', `/pages/settlement/index?id=${ORDER_ID}`);
    await shot('167-visual-employees', '/pages/employees/index');
    await shot('168-visual-cases', '/pages/cases/index');
    await shot('169-visual-case-detail', `/pages/case/detail/index?id=${CASE_ID}`);
    console.log('VISUAL_AUDIT_DONE', JSON.stringify(results, null, 2));
  } finally {
    flow.disconnect();
  }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
