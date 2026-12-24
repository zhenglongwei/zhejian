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
    let s = (await flow.state()).pageData;
    if (s.route !== 'pages/order/detail/index') {
      await flow.mp.reLaunch(`/pages/order/detail/index?id=${ORDER_ID}`);
      await flow.waitRoute('pages/order/detail/index');
      s = await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.order && cur.order.workflowStatus ? cur : null;
      }, { timeout: 30000 });
    }
    console.log('BEFORE', s.order.workflowStatus, s.showQuality);
    if (s.order.workflowStatus === 'quality_pending' && !s.showQuality) {
      await flow.tapSelector('.workflow-btn[data-key="quality"]');
      s = await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.showQuality ? cur : null;
      }, { timeout: 15000, label: '质检面板打开' });
    }
    if (!s.showQuality && s.order.qualityStatus !== 'passed') throw new Error('质检面板未打开');
    if (s.showQuality) {
      console.log('CHECKS', s.qualityChecks.map(x => x.label));
      if (!s.qualityLegacyMode) {
        const projectCount = (s.qualityProjectChecks || []).length;
        for (let index = 0; index < projectCount; index += 1) {
          const item = ((await flow.state()).pageData.qualityProjectChecks || [])[index];
          if (item && !item.result) {
            await flow.tapSelector(`#quality-project-${index} .choice[data-value="passed"]`, { timeout: 10000 });
          }
        }
      } else {
        for (const row of await (await flow.page()).$$('.quality-check-row')) {
          const passed = await row.$('.choice[data-value="passed"]');
          if (passed) await passed.tap();
        }
      }
      await flow.useTestImage(IMAGE);
      await flow.tapSelector('.quality-add-photo', { timeout: 10000 });
      await flow.waitFor(async () => qualityPhotosOf((await flow.state()).pageData).some(p => p.url && !p.uploading && !p.uploadError), { timeout: 60000, label: '质检照上传' });
      await flow.inputSelector('.quality-input', '灯光与灯罩修复已复验，施工照片齐全，清洁与随车物品已核对');
      await flow.screenshot('105-quality-filled');
      await flow.tapSelector('.quality-sheet .btn--block');
      await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.order.qualityStatus === 'passed' && !cur.showQuality;
      }, { timeout: 60000, label: '质检通过' });
      console.log('QUALITY_PASSED');
    }
    s = (await flow.state()).pageData;
    console.log('NEXT', JSON.stringify(s.workflowActions));
  } finally {
    await flow.restoreChooseMedia();
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
