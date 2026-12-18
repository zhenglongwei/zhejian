const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/表面破损.jpeg';
const KEY = 'c_light_low_high';

(async () => {
  const flow = await RealFlow.connect();
  try {
    let route = await flow.route();
    if (route !== 'pages/inspect/index') {
      await flow.mp.reLaunch(`/pages/inspect/index?id=${ORDER_ID}`);
      await flow.waitRoute('pages/inspect/index');
    }
    await flow.waitFor(async () => !!(await flow.state()).pageData.checklist, { timeout: 30000, label: '预检加载' });
    const before = (await flow.state()).pageData.photos.filter(p => p.itemKey === KEY && p.url && !p.uploadError);
    if (before.length) {
      console.log('ALREADY_UPLOADED', before.length);
      return;
    }
    await flow.useTestImage(IMAGE);
    const page = await flow.page();
    const item = await page.$(`#item-${KEY}`);
    const add = await item.$('.evidence-add');
    await add.tap();
    console.log('ADD_TAPPED');
    const photo = await flow.waitFor(async () => {
      const s = (await flow.state()).pageData;
      return s.photos.find(p => p.itemKey === KEY && p.url && !p.uploading && !p.uploadError) || null;
    }, { timeout: 60000, interval: 1000, label: '异常照片上传成功' });
    console.log('UPLOAD_OK', photo.id, photo.key);
    await sleep(1500);
    await flow.tapText('草稿', { exact: true });
    await sleep(4000);
    const after = (await flow.state()).pageData;
    console.log('AFTER_DRAFT', JSON.stringify({
      route: await flow.route(),
      photos: after.photos.map(p => ({ key: p.key, url: !!p.url, error: p.uploadError })),
      item: after.checklist.flatMap(g => g.items).find(x => x.key === KEY).photoCount
    }));
  } finally {
    await flow.restoreChooseMedia();
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
