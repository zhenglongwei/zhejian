const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/车辆前方.jpg';

function qualityPhotosOf(state) {
  if (state && state.qualityLegacyMode) return state.qualityPhotos || [];
  return ((state && state.qualityProjectChecks) || []).reduce((all, item) => all.concat(item.photos || []), []);
}
(async () => {
  const flow = await RealFlow.connect();
  try {
    if (await flow.route() !== 'pages/order/detail/index') {
      await flow.mp.reLaunch(`/pages/order/detail/index?id=${ORDER_ID}`);
      await flow.waitRoute('pages/order/detail/index');
    }
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order && cur.order.workflowStatus ? cur : null;
    }, { timeout: 30000 });
    if (s.order.workflowStatus === 'quality_pending') {
      await flow.tapText('质检', { exact: true });
      s = await flow.waitFor(async () => (await flow.state()).pageData.showQuality ? (await flow.state()).pageData : null, { timeout: 10000, label: '质检面板' });
      console.log('QUALITY_CHECKS', JSON.stringify(s.qualityChecks));
      const page = await flow.page();
      if (!s.qualityLegacyMode) {
        const projectCount = (s.qualityProjectChecks || []).length;
        for (let index = 0; index < projectCount; index += 1) {
          const item = ((await flow.state()).pageData.qualityProjectChecks || [])[index];
          if (item && !item.result) {
            await flow.tapSelector(`#quality-project-${index} .choice[data-value="passed"]`, { timeout: 10000 });
          }
        }
      } else {
        const rows = await page.$$('.quality-check-row');
        for (const row of rows) {
          const passed = await row.$('.choice[data-value="passed"]');
          if (passed) await passed.tap();
        }
      }
      await sleep(500);
      await flow.useTestImage(IMAGE);
      await flow.tapSelector('.quality-add-photo', { timeout: 10000 });
      await flow.waitFor(async () => qualityPhotosOf((await flow.state()).pageData).some(p => p.url && !p.uploading && !p.uploadError), { timeout: 60000, label: '质检照片上传' });
      await flow.inputSelector('.quality-input', '灯光与灯罩修复已复验，施工照片齐全，清洁与随车物品已核对');
      await flow.screenshot('105-quality-filled');
      await flow.tapSelector('.quality-sheet .btn--block');
      await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.order.qualityStatus === 'passed' && !cur.showQuality;
      }, { timeout: 60000, interval: 1000, label: '质检通过' });
      console.log('QUALITY_PASSED');
    } else {
      console.log('QUALITY_STATUS', s.order.workflowStatus, s.order.qualityStatus);
    }
    s = (await flow.state()).pageData;
    console.log('NEXT_ACTIONS', JSON.stringify(s.workflowActions));
    await flow.screenshot('106-quality-passed-order');
  } finally {
    await flow.restoreChooseMedia();
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
