const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch('/pages/workbench/index');
    await sleep(3000);
    const page = await flow.page();
    const bar = await page.$('nav-bar');
    const result = await flow.mp.evaluate(() => new Promise((resolve) => {
      const pages = getCurrentPages();
      const page = pages[pages.length - 1];
      const query = page.createSelectorQuery();
      query.select('nav-bar >>> .nav-bar__title').boundingClientRect();
      query.select('nav-bar >>> .nav-bar__title-text').boundingClientRect();
      query.select('nav-bar').boundingClientRect();
      query.exec((res) => resolve({ res, route: page.route }));
      setTimeout(() => resolve({ timeout: true }), 3000);
    }));
    console.log(JSON.stringify(result, null, 2));
  } finally { flow.disconnect(); }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
