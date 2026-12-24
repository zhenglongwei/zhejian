const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_c3159af8-7580-4c20-ac80-7fefb660fe24';
const IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/施工场景.png';

function qualityPhotosOf(state) {
  if (state && state.qualityLegacyMode) return state.qualityPhotos || [];
  return ((state && state.qualityProjectChecks) || []).reduce((all, item) => all.concat(item.photos || []), []);
}

async function openOrder(flow) {
  await flow.mp.reLaunch(`/pages/order/detail/index?id=${ORDER_ID}`);
  await flow.waitRoute('pages/order/detail/index');
  return flow.waitFor(async () => {
    const cur = (await flow.state()).pageData;
    return cur.order && !cur.loading ? cur : null;
  }, { timeout: 30000, label: '工单加载' });
}

async function uploadQuality(flow) {
  await flow.useTestImage(IMAGE);
  await flow.tapSelector('.quality-add-photo');
  await flow.waitFor(async () => {
    const cur = (await flow.state()).pageData;
    return qualityPhotosOf(cur).some((photo) => photo.url && !photo.uploading && !photo.uploadError);
  }, { timeout: 60000, interval: 800, label: '本轮质检照片' });
  await flow.restoreChooseMedia();
}

(async () => {
  const flow = await RealFlow.connect();
  try {
    let s = await openOrder(flow);
    if (s.order.qualityStatus === 'rework') {
      await flow.tapSelector('.workflow-btn[data-key="workEvidence"]');
      await flow.waitRoute('pages/work-evidence/index');
      s = await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.items && cur.items[0] ? cur : null;
      }, { timeout: 30000, label: '返工施工页' });
      await flow.assert(s.items[0].reworking && s.items[0].editable, '返工项目重新可编辑');
      await flow.inputSelector('.work-note[data-index="0"]', '返工复查：重新拆卸水泵接头，清理安装面并更换密封件，复紧后启动复验，接头无渗漏');
      await flow.useTestImage(IMAGE);
      await flow.tapSelector('.work-add-photo[data-index="0"][data-kind="finish"]');
      await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.items[0].groups.find((g) => g.kind === 'finish').photos.some((p) => p.url && !p.uploading && !p.uploadError);
      }, { timeout: 60000, label: '返工照片上传' });
      await flow.restoreChooseMedia();
      await flow.tapSelector('.work-card__actions .btn--secondary');
      await sleep(3500);
      await flow.tapSelector('.work-card__actions .btn--sm:last-child');
      await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.items[0].completedAt && !cur.items[0].saving;
      }, { timeout: 60000, interval: 800, label: '返工项目重新完工' });
      console.log('REWORK_ITEM_COMPLETED');
    }

    s = await openOrder(flow);
    if (s.order.qualityStatus === 'rework') {
      await flow.tapSelector('.workflow-btn[data-key="complete"]');
      await flow.waitFor(async () => (await flow.state()).pageData.order.workflowStatus === 'quality_pending', { timeout: 60000, label: '返工后整单重新送检' });
      console.log('REWORK_RESUBMITTED');
    }
    s = await openOrder(flow);
    if (s.order.qualityStatus === 'pending') {
      await flow.tapSelector('.workflow-btn[data-key="quality"]');
      await flow.waitFor(async () => (await flow.state()).pageData.showQuality, { label: '质检面板' });
      const page = await flow.page();
      for (const row of await page.$$('.quality-check-row')) {
        const passed = await row.$('.choice[data-value="passed"]');
        if (passed) await passed.tap();
      }
      await uploadQuality(flow);
      await flow.inputSelector('.quality-sheet textarea', '返工后重新检查接头、密封和渗漏，复验合格');
      await flow.screenshot('158-rework-quality-passed');
      await flow.tapSelector('.quality-sheet .btn--block');
      s = await flow.waitFor(async () => {
        const cur = (await flow.state()).pageData;
        return cur.order.qualityStatus === 'passed' && !cur.showQuality ? cur : null;
      }, { timeout: 60000, interval: 800, label: '返工复检合格' });
      await flow.assert(s.order.reworkCount === 1, '保留一次返工记录', s.order.reworkCount);
      await flow.assert(!!s.order.reworkReason, '返工原因仍保留在工单', s.order.reworkReason);
      await flow.screenshot('159-rework-quality-passed-order');
      console.log('REWORK_RECHECK_PASSED', JSON.stringify({ status: s.order.workflowStatus, reworkCount: s.order.reworkCount, reason: s.order.reworkReason }));
    } else if (s.order.qualityStatus === 'passed') {
      console.log('ALREADY_PASSED');
    } else {
      throw new Error(`当前不是待质检状态：${s.order.workflowStatus}/${s.order.qualityStatus}`);
    }
  } finally {
    await flow.restoreChooseMedia();
    flow.disconnect();
  }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
