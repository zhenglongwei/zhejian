const fs = require('node:fs');
const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const SOURCE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/表面破损.jpeg';

(async () => {
  const flow = await RealFlow.connect();
  try {
    let route = await flow.route();
    if (route !== 'pages/inspect/index') {
      await flow.mp.reLaunch(`/pages/inspect/index?id=${ORDER_ID}`);
      await flow.waitRoute('pages/inspect/index');
    }
    await flow.waitFor(async () => !!(await flow.state()).pageData.checklist, { timeout: 30000, label: '预检加载' });
    const base64 = fs.readFileSync(SOURCE).toString('base64');
    const dest = await flow.mp.evaluate((data) => {
      const fsm = wx.getFileSystemManager();
      const target = `${wx.env.USER_DATA_PATH}/e2e-evidence-${Date.now()}.jpg`;
      fsm.writeFileSync(target, data, 'base64');
      const stat = fsm.statSync(target);
      return { target, size: stat.size, userPath: wx.env.USER_DATA_PATH };
    }, base64);
    console.log('COPIED_TO_WX_PATH', JSON.stringify(dest));

    // 删除上一次路径非法导致上传失败的照片（真实点击删除）。
    const page = await flow.page();
    const item = await page.$('#item-c_light_low_high');
    const dels = await item.$$('.inspect-photo__del');
    for (const del of dels) {
      try { await del.tap(); } catch (e) {}
    }
    await sleep(800);

    await flow.mp.mockWxMethod('chooseMedia', {
      tempFiles: [{ tempFilePath: dest.target, size: dest.size, fileType: 'image' }],
      type: 'image'
    });
    const item2 = await (await flow.page()).$('#item-c_light_low_high');
    const add = await item2.$('.evidence-add');
    await add.tap();
    console.log('ADD_TAPPED');
    for (let i = 0; i < 60; i += 1) {
      await sleep(1000);
      const s = (await flow.state()).pageData;
      const it = s.checklist.flatMap(g => g.items).find(x => x.key === 'c_light_low_high');
      const photos = s.photos.filter(p => p.itemKey === 'c_light_low_high');
      if (i % 3 === 0) console.log('WAIT', i, 'route', await flow.route(), JSON.stringify(photos.map(p => ({ uploading: p.uploading, error: p.uploadError, url: !!p.url }))));
      if (photos.some(p => p.url && !p.uploading && !p.uploadError)) {
        console.log('UPLOAD_SUCCESS', JSON.stringify(photos));
        break;
      }
    }
    await flow.screenshot('debug-media-userpath-upload');
  } finally {
    await flow.mp.restoreWxMethod('chooseMedia').catch(() => {});
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
