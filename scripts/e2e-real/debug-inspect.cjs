const { RealFlow } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    const state = await flow.state();
    console.log('ROUTE', state.route, 'DATA_KEYS', Object.keys(state.pageData || {}).slice(0, 10));
    const page = await flow.page();
    console.log('PAGE_PATH', page.path);
    for (const selector of ['view', 'text', 'button', '.mine-employees', 'page']) {
      try {
        const els = await page.$$(selector);
        console.log('SELECTOR', selector, 'COUNT', els.length);
        if (els.length && selector !== 'view' && selector !== 'text') {
          console.log('FIRST_TAG', els[0].tagName);
          try { console.log('FIRST_TEXT', await els[0].text()); } catch (e) { console.log('TEXT_ERR', e.message); }
        }
      } catch (e) { console.log('SELECTOR_ERR', selector, e.stack || e.message); }
    }
    const all = await flow.inspect();
    console.log('INSPECT_COUNT', all.length, JSON.stringify(all.slice(0, 20), null, 2));
    await flow.screenshot('debug-inspect');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
