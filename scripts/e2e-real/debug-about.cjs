const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.ensureTestStore();
    await flow.mp.switchTab('/pages/mine/index');
    await flow.waitRoute('pages/mine/index');
    await sleep(800);
    await flow.tapText('关于辙见', { exact: false });
    await sleep(1500);
    const state = await flow.state();
    console.log('ABOUT_STATE', JSON.stringify({ route: state.route, modal: state.pageData.__modal, dataKeys: Object.keys(state.pageData) }, null, 2));
    console.log('VISIBLE_TEXTS', JSON.stringify((await flow.inspect()).filter(x => x.text).slice(-15), null, 2));
    await flow.screenshot('debug-about-modal');
    await sleep(10000);
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
