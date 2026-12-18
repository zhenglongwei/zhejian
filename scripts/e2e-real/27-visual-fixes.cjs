const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_c3159af8-7580-4c20-ac80-7fefb660fe24';
(async () => {
  const flow = await RealFlow.connect();
  try {
    const pages = [
      ['170-fixed-workbench', '/pages/workbench/index'],
      ['171-fixed-orders', '/pages/orders/index'],
      ['172-fixed-quote', `/pages/quote/edit/index?id=${ORDER_ID}`],
      ['173-fixed-employees', '/pages/employees/index']
    ];
    for (const [name, route] of pages) {
      await flow.mp.reLaunch(route);
      await sleep(4500);
      const s = await flow.state();
      await flow.screenshot(name);
      console.log('SHOT', name, s.route, s.pageData.heroMeta || '');
    }
  } finally { flow.disconnect(); }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
