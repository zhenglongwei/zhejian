const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch('/pages/cases/index');
    await flow.waitRoute('pages/cases/index');
    await sleep(3000);
    const s = (await flow.state()).pageData;
    console.log('CASES', JSON.stringify((s.cases || []).map((x) => ({
      id: x.id, title: x.title, status: x.status, reviewStatus: x.reviewStatus,
      contentVersion: x.contentVersion, summarySaveRequired: x.summarySaveRequired,
      imageCount: (x.images || []).length, amounts: x.amounts
    })), null, 2));
    await flow.screenshot('177-cases-after-backend-deploy');
  } finally { flow.disconnect(); }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
