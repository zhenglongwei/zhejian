const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/inspect/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/inspect/index');
    await flow.waitFor(async () => {
      const p = (await flow.state()).pageData;
      return p.checklist && p.checklist.length && p.order;
    }, { timeout: 30000, label: '预检加载' });
    await sleep(1500);
    const s = (await flow.state()).pageData;
    const all = s.checklist.flatMap(g => g.items);
    const abnormal = all.find(x => x.key === 'c_light_low_high');
    console.log('REOPEN_STATE', JSON.stringify({
      intake: s.intake,
      precheckMode: s.precheckMode,
      abnormal,
      photos: s.photos.map(p => ({ evidenceKind: p.evidenceKind, itemKey: p.itemKey, bodyPart: p.bodyPart, uploading: p.uploading, error: p.uploadError, hasUrl: !!p.url }))
    }, null, 2));
    const draft = await flow.mp.evaluate((id) => {
      const keys = wx.getStorageInfoSync().keys.filter(k => k.includes(id) || k.includes('inspect'));
      return keys.map(k => ({ key: k, value: wx.getStorageSync(k) }));
    }, ORDER_ID);
    console.log('DRAFTS', JSON.stringify(draft, null, 2).slice(0, 12000));
    await flow.screenshot('debug-reopen-inspect');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
