const { RealFlow, sleep } = require('./driver.cjs');
const IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/车辆前方.jpg';

function qualityPhotosOf(state) {
  if (state && state.qualityLegacyMode) return state.qualityPhotos || [];
  return ((state && state.qualityProjectChecks) || []).reduce((all, item) => all.concat(item.photos || []), []);
}
(async () => {
  const flow = await RealFlow.connect();
  try {
    let s = (await flow.state()).pageData;
    if (!s.showQuality) throw new Error('质检面板未打开');
    if (!qualityPhotosOf(s).length) {
      await flow.useTestImage(IMAGE);
      const page = await flow.page();
      const add = await page.$('.quality-add-photo');
      await add.tap();
      console.log('QUALITY_PHOTO_TAP');
      await flow.waitFor(async () => qualityPhotosOf((await flow.state()).pageData).length > 0, { timeout: 20000, label: '质检照片进入列表' });
      await flow.waitFor(async () => qualityPhotosOf((await flow.state()).pageData).every(p => p.url && !p.uploading && !p.uploadError), { timeout: 60000, label: '质检照片上传完成' });
    }
    s = (await flow.state()).pageData;
    console.log('PHOTOS_READY', qualityPhotosOf(s).length);
    if (!s.qualityNote) {
      const page = await flow.page();
      const textarea = await page.$('.quality-input');
      await textarea.input('灯光与灯罩修复已复验，施工照片齐全，清洁与随车物品已核对');
    }
    s = (await flow.state()).pageData;
    if (!qualityPhotosOf(s).length || !s.qualityNote) throw new Error('质检照片或备注未写入');
    await flow.screenshot('105-quality-filled');
    const page = await flow.page();
    const submit = await page.$('.quality-sheet .btn--block');
    await submit.tap();
    console.log('QUALITY_SUBMIT_TAPPED');
    await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order.qualityStatus === 'passed' && !cur.showQuality;
    }, { timeout: 60000, label: '质检通过' });
    console.log('QUALITY_PASSED');
    s = (await flow.state()).pageData;
    console.log('NEXT', JSON.stringify(s.workflowActions));
  } finally {
    await flow.restoreChooseMedia();
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
