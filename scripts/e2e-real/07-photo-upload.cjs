/* 照片上传：进入固定主工单，点击真实上传入口，等待桌面文件选择器处理。 */
const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = process.env.TEST_ORDER_ID || 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';

(async () => {
  const flow = await RealFlow.connect();
  try {
    const state = await flow.state();
    if (state.route !== 'pages/inspect/index') {
      await flow.mp.reLaunch(`/pages/inspect/index?id=${ORDER_ID}`);
      await flow.waitRoute('pages/inspect/index');
    }
    await flow.waitFor(async () => !!(await flow.state()).pageData.intake, { timeout: 25000, label: '预检页加载' });
    let s = await flow.state();
    if (!s.pageData.intakeExpanded) {
      await flow.tapText('展开', { exact: true });
      await flow.waitFor(async () => (await flow.state()).pageData.intakeExpanded, { label: '接车登记展开' });
      s = await flow.state();
    }
    if (!s.pageData.intakeMoreExpanded) {
      await flow.tapText('车主信息、油量与随车物品', { exact: false });
      await sleep(500);
    }
    const before = (await flow.state()).pageData.photos.filter(x => x.evidenceKind === 'dashboard').length;
    console.log('DASHBOARD_PHOTOS_BEFORE', before);
    if (before > 0) {
      console.log('DASHBOARD_PHOTO_ALREADY_EXISTS');
      await flow.screenshot('43-dashboard-photo-existing');
      return;
    }
    const page = await flow.page();
    const uploadEntries = await page.$$('.intake-evidence-btn');
    let uploadEntry = null;
    for (const entry of uploadEntries) {
      if ((await entry.text()).includes('拍里程')) {
        uploadEntry = entry;
        break;
      }
    }
    if (!uploadEntry) throw new Error('找不到拍里程/油量入口');
    // 只读获取位置，再滚动让入口进入可视区；随后仍通过真实元素点击。
    const rect = await uploadEntry.offset();
    console.log('UPLOAD_ENTRY_RECT', JSON.stringify(rect));
    if (rect && rect.top > 520) {
      await flow.mp.pageScrollTo(Math.max(0, Math.round(rect.top - 300)));
      await sleep(800);
    }
    await uploadEntry.tap();
    console.log('UPLOAD_ENTRY_CLICKED');
    await sleep(3000);
    await flow.screenshot('44-after-upload-click');
    for (let i = 0; i < 90; i += 1) {
      s = await flow.state();
      const photos = s.pageData.photos.filter(x => x.evidenceKind === 'dashboard');
      if (photos.some(x => x.url && !x.uploading && !x.uploadError)) {
        console.log('DASHBOARD_PHOTO_UPLOADED', JSON.stringify(photos));
        await flow.screenshot('45-dashboard-photo-uploaded');
        break;
      }
      if (i % 10 === 0) console.log('WAIT_UPLOAD', i, JSON.stringify(photos.map(x => ({ uploading: x.uploading, error: x.uploadError, url: !!x.url }))));
      await sleep(1000);
    }
  } finally {
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
