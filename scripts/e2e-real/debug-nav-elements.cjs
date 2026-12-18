const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch('/pages/workbench/index');
    await sleep(3000);
    const page = await flow.page();
    const bar = await page.$('nav-bar');
    const title = await bar.$('.nav-bar__title');
    const text = await bar.$('.nav-bar__title-text');
    console.log('BAR', await bar.data());
    console.log('TITLE_SIZE', await title.size(), 'SCROLL', await title.domProperty(['scrollWidth', 'clientWidth']));
    console.log('TEXT_SIZE', await text.size(), 'RECT', await text.offset());
    await flow.screenshot('debug-nav-current');
  } finally { flow.disconnect(); }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
