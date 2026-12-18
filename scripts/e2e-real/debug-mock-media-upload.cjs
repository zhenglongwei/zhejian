const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/表面破损.jpeg';

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/inspect/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/inspect/index');
    await flow.waitFor(async () => !!(await flow.state()).pageData.checklist, { timeout: 30000, label: '预检加载' });
    await sleep(1000);
    await flow.mp.mockWxMethod('chooseMedia', {
      tempFiles: [{ tempFilePath: IMAGE, size: 123456, fileType: 'image' }],
      type: 'image'
    });
    console.log('CHOOSE_MEDIA_MOCKED', IMAGE);
    const page = await flow.page();
    const item = await page.$('#item-c_light_low_high');
    const add = await item.$('.evidence-add');
    await add.tap();
    console.log('ADD_TAPPED');
    for (let i = 0; i < 60; i += 1) {
      await sleep(1000);
      const s = (await flow.state()).pageData;
      const it = s.checklist.flatMap(g => g.items).find(x => x.key === 'c_light_low_high');
      if (i % 3 === 0) console.log('WAIT', i, 'route', await flow.route(), 'photos', s.photos.length, 'bound', it && it.photoCount);
      if (it && it.photoCount > 0) {
        console.log('UPLOAD_OK', JSON.stringify(s.photos.filter(p => p.itemKey === 'c_light_low_high')));
        break;
      }
    }
    await flow.screenshot('debug-mock-media-upload');
  } finally {
    await flow.mp.restoreWxMethod('chooseMedia').catch(() => {});
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
