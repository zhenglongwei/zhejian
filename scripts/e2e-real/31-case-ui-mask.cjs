const { RealFlow, sleep } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
const SOURCE_ID = process.env.CASE_PHOTO_ID || 'p_1fbe763b-e640-43fb-a9b1-6460665ce33e';

async function main() {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    await flow.waitRoute('pages/case/detail/index');
    let state = await flow.waitFor(async () => {
      const current = (await flow.state()).pageData;
      return current.item && !current.loading ? current : null;
    }, { timeout: 30000, label: '案例详情' });
    const image = state.imageCandidates.find((entry) => entry.sourcePhotoId === SOURCE_ID);
    await flow.assert(!!image, '目标施工照存在', state.imageCandidates.map((entry) => entry.sourcePhotoId));
    console.log('BEFORE_MASK', JSON.stringify({
      version: state.item.contentVersion,
      summarySaveRequired: state.summarySaveRequired,
      dirty: state.dirty,
      image: { id: image.id, excluded: image.excluded, hasCopy: image.hasPublicCopy }
    }));

    await flow.tapSelector(`.case-image-row[data-source="${SOURCE_ID}"] .case-mini-btn--primary`, { timeout: 5000 })
      .catch(async () => {
        const page = await flow.page();
        const rows = await page.$$('.case-image-row');
        for (const row of rows) {
          const source = await row.attribute('data-source').catch(() => '');
          const outer = await row.outerWxml().catch(() => '');
          if (outer.includes(SOURCE_ID)) {
            const button = await row.$('.case-mini-btn--primary');
            await button.tap();
            return;
          }
        }
        throw new Error('未找到目标照片的处理按钮');
      });

    state = await flow.waitFor(async () => {
      const current = (await flow.state()).pageData;
      return current.maskVisible ? current : null;
    }, { timeout: 60000, label: '打码面板打开（首次会保存图片选择）' });
    await flow.assert(state.maskImage && state.maskImage.sourcePhotoId === SOURCE_ID, '当前处理的是目标照片');
    await flow.screenshot('180-case-mask-panel');

    const page = await flow.page();
    const canvas = await page.$('.case-mask-canvas');
    const rect = await canvas.offset();
    const size = await canvas.size();
    console.log('MASK_CANVAS', JSON.stringify({ rect, size }));
    await flow.assert(size.width > 100 && size.height > 100, '打码画布尺寸可触摸', { rect, size });

    // 使用组件真实触摸事件，在原图左上区域框选一块风险区域；不直接写入区域数据。
    const start = { clientX: rect.left + size.width * 0.08, clientY: rect.top + size.height * 0.08 };
    const end = { clientX: rect.left + size.width * 0.46, clientY: rect.top + size.height * 0.30 };
    await canvas.touchstart({ touches: [start], changedTouches: [start] });
    await sleep(250);
    await canvas.touchmove({ touches: [end], changedTouches: [end] });
    await sleep(250);
    await canvas.touchend({ touches: [], changedTouches: [end] });
    state = (await flow.state()).pageData;
    console.log('MASK_DRAFT', JSON.stringify({ regions: state.maskRegions, draft: state.maskDraft }));
    await flow.assert(state.maskRegions.length >= 1, '真实触摸生成遮挡区域', state.maskRegions);
    await flow.screenshot('181-case-mask-region');

    await flow.tapText('保存并生成公开副本', { exact: true, timeout: 8000 });
    state = await flow.waitFor(async () => {
      const current = (await flow.state()).pageData;
      return current.item && !current.maskVisible && !current.maskSaving ? current : null;
    }, { timeout: 90000, interval: 700, label: '公开副本生成完成' });
    const saved = state.imageCandidates.find((entry) => entry.sourcePhotoId === SOURCE_ID);
    await flow.assert(saved && saved.hasPublicCopy && !saved.excluded, '目标照片已生成公开副本并入选', saved);
    await flow.assert(state.item.contentVersion > 2, '图片处理写入新内容版本', state.item.contentVersion);
    console.log('MASK_SAVED', JSON.stringify({
      version: state.item.contentVersion,
      imageId: saved.id,
      hasPublicCopy: saved.hasPublicCopy,
      reviewStatus: saved.reviewStatus,
      nextStep: state.nextStep,
      actionErrors: state.actionErrors
    }));
    await flow.screenshot('182-case-public-copy-ready');
    await flow.saveReport({ caseId: CASE_ID, sourcePhotoId: SOURCE_ID, contentVersion: state.item.contentVersion });
  } finally {
    flow.disconnect();
  }
}

main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
