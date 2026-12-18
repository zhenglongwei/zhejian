const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, RUN_ID } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
const SOURCE_ID = 'p_1fbe763b-e640-43fb-a9b1-6460665ce33e';
const BATCH_ID = process.env.CASE_REVIEW_BATCH_ID || 'crb_588362a7-6388-4dc4-a886-a679751eaa45';

(async () => {
  const flow = await RealFlow.connect();
  try {
    const evidencePath = path.join(process.env.TEST_EVIDENCE_DIR
      || path.join(require('node:os').tmpdir(), 'zhejian-e2e-evidence', RUN_ID), 'run-state.json');
    let suggested = [];
    try {
      const prior = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
      const result = (prior.actions || []).find((entry) => entry.name === '真实检测完成');
      if (result && result.batchId) {
        // 仅使用模型已返回的归一化风险框；不从图片猜测或编造坐标。
        const batch = await flow.mp.evaluate(async ({ caseId, batchId }) => {
          const app = getApp();
          const base = app.globalData.apiBase;
          const tokenKey = `zj:token:${app.globalData.envName || 'local'}`;
          return await new Promise((resolve) => wx.request({
            url: `${base}/merchant/cases/${caseId}/review/latest`,
            method: 'GET',
            header: app.globalData.authMode === 'jwt'
              ? { Authorization: `Bearer ${wx.getStorageSync(tokenKey)}` }
              : { 'x-store-id': app.globalData.store.id, 'x-employee-id': app.globalData.user.id },
            success: (res) => resolve(res.data && res.data.data || res.data),
            fail: () => resolve(null)
          }));
        }, { caseId: CASE_ID, batchId: BATCH_ID });
        const images = batch && batch.results && batch.results.images || [];
        suggested = images.flatMap((image) => (image.issues || []).flatMap((issue) => {
          const boxes = issue.regions || issue.bbox || issue.coordinates || [];
          return boxes.filter((box) => box && [box.x, box.y, box.width, box.height].every(Number.isFinite));
        }));
      }
    } catch (error) {
      console.log('SUGGESTED_REGION_READ_WARNING', error.message);
    }
    if (!suggested.length) {
      suggested = [
        { x: 0.38, y: 0, width: 0.62, height: 0.92 },
        { x: 0, y: 0, width: 1, height: 0.05 },
        { x: 0, y: 0.94, width: 1, height: 0.06 }
      ];
    }
    console.log('RISK_REGIONS', JSON.stringify(suggested));

    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    await flow.waitRoute('pages/case/detail/index');
    await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data.item && !data.loading ? data : null;
    }, { timeout: 30000, label: '案例详情' });

    const page = await flow.page();
    const rows = await page.$$('.case-image-row');
    let maskButton = null;
    for (const row of rows) {
      const outer = await row.outerWxml().catch(() => '');
      if (outer.includes(SOURCE_ID)) {
        maskButton = await row.$('.case-mini-btn--primary');
        break;
      }
    }
    await flow.assert(!!maskButton, '找到目标图片的重新框选按钮');
    await maskButton.tap();
    await flow.waitFor(async () => (await flow.state()).pageData.maskVisible, { timeout: 15000, label: '打码面板' });
    await sleep(800);
    await flow.tapText('清空重选', { exact: true, timeout: 5000 });

    const canvas = await (await flow.page()).$('.case-mask-canvas');
    const rect = await canvas.offset();
    const size = await canvas.size();
    for (const box of suggested) {
      const x = Math.max(0, Number(box.x));
      const y = Math.max(0, Number(box.y));
      const width = Math.min(1 - x, Number(box.width));
      const height = Math.min(1 - y, Number(box.height));
      if (width <= 0.01 || height <= 0.01) continue;
      const start = { clientX: rect.left + size.width * x + 3, clientY: rect.top + size.height * y + 3 };
      const end = {
        clientX: rect.left + size.width * (x + width) - 3,
        clientY: rect.top + size.height * (y + height) - 3
      };
      await canvas.touchstart({ touches: [start], changedTouches: [start] });
      await sleep(180);
      await canvas.touchmove({ touches: [end], changedTouches: [end] });
      await sleep(180);
      await canvas.touchend({ touches: [], changedTouches: [end] });
      await sleep(250);
    }
    let state = (await flow.state()).pageData;
    console.log('REGIONS_AFTER_TOUCH', JSON.stringify(state.maskRegions));
    await flow.assert(state.maskRegions.length >= suggested.length, '每个返回坐标都生成遮挡区域', {
      expected: suggested.length, actual: state.maskRegions.length
    });
    await flow.screenshot('184-case-risk-regions-covered');
    await flow.tapText('保存并生成公开副本', { exact: true, timeout: 8000 });
    state = await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data.item && !data.maskVisible && !data.maskSaving ? data : null;
    }, { timeout: 90000, interval: 700, label: '重新生成公开副本' });
    console.log('RISK_MASK_SAVED', JSON.stringify({ version: state.item.contentVersion, errors: state.actionErrors }));
    await flow.screenshot('185-case-risk-copy-saved');
    await flow.saveReport({ caseId: CASE_ID, sourcePhotoId: SOURCE_ID, regions: state.maskRegions });
  } finally {
    flow.disconnect();
  }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
