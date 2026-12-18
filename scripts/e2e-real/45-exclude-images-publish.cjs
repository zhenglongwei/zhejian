const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const context = JSON.parse(fs.readFileSync(path.join(EVIDENCE_DIR, 'journey-context.json'), 'utf8'));
const CASE_ID = context.caseId;
const API = 'https://staging.zhejian.simplewin.cn/m0-api/api/v1';
const result = { caseId: CASE_ID };
const out = path.join(EVIDENCE_DIR, 'case-no-image-republish.json');
function save() { fs.writeFileSync(out, JSON.stringify(result, null, 2)); }
async function data(flow) { return (await flow.state()).pageData; }
async function primary(flow, text) {
  await flow.mp.pageScrollTo(10000); await sleep(400);
  const page = await flow.page();
  for (const button of await page.$$('.case-next__primary, .case-actions .btn')) {
    if (String(await button.text() || '').includes(text)) { await button.tap(); await sleep(700); return; }
  }
  throw new Error('找不到按钮 ' + text);
}
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    let s = await flow.waitFor(async () => (await data(flow)).item ? data(flow) : null, { timeout: 45000 });
    // 逐张排除所有入选图片，避免任何未通过隐私检测的照片公开。
    for (let pass = 0; pass < 6; pass += 1) {
      s = await data(flow);
      const selected = s.imageCandidates.filter((image) => !image.excluded);
      if (!selected.length) break;
      await flow.mp.pageScrollTo(1400); await sleep(300);
      const index = s.imageCandidates.findIndex((image) => !image.excluded);
      const page = await flow.page();
      const row = (await page.$$('.case-image-row'))[index];
      const buttons = row ? await row.$$('.case-mini-btn') : [];
      for (const button of buttons) {
        const label = String(await button.text() || '');
        if (label.includes('不公开') || label.includes('排除')) { await button.tap(); break; }
      }
      await sleep(500);
    }
    s = await data(flow);
    result.excludedCount = s.imageCandidates.filter((image) => image.excluded).length;
    if (s.dirty) { await primary(flow, '保存'); await flow.waitFor(async () => !(await data(flow)).saving, { timeout: 60000 }); }
    for (let i = 0; i < 3; i += 1) {
      s = await data(flow);
      if (s.reviewPassed) break;
      if (s.dirty || s.summarySaveRequired) { await primary(flow, '保存'); await sleep(3000); continue; }
      await primary(flow, '检测');
      s = await flow.waitFor(async () => {
        const current = await data(flow);
        if (current.reviewPassed) return current;
        if (!current.reviewing && current.reviewBatch && ['failed', 'risk'].includes(current.reviewBatch.status)) return current;
        return null;
      }, { timeout: 240000, interval: 1500, label: '无图版检测' });
      if (!s.reviewPassed) throw new Error('排除图片后文字/图片检测仍未通过 ' + JSON.stringify(s.reviewIssues).slice(0, 800));
    }
    await primary(flow, '预览');
    s = await flow.waitFor(async () => (await data(flow)).previewData ? data(flow) : null, { timeout: 60000 });
    if (s.previewData.images.length !== 0) throw new Error('预览仍含图片');
    await flow.mp.evaluate(() => { wx.showModal = (options) => options.success && options.success({ confirm: true }); });
    await flow.tapText('确认无误，公开此版本', { exact: true });
    await flow.waitFor(async () => (await data(flow)).item.status === 'published', { timeout: 90000, label: '无图版发布' });
    s = await data(flow);
    result.version = s.item.publishedContentVersion;
    const response = await fetch(`${API}/public/cases/${CASE_ID}?storeId=s_db4a7275-5b76-4868-97f1-1994e431ace0`, { cache: 'no-store' });
    const body = await response.json();
    result.api = { status: response.status, images: body.data.images.length, faq: body.data.faq.length };
    result.status = 'passed'; save();
    console.log('NO_IMAGE_PUBLISH_OK', JSON.stringify(result));
  } catch (error) {
    result.status = 'failed'; result.error = error.stack || String(error);
    const s = await data(flow).catch(() => null);
    result.failure = s && { status: s.item && s.item.status, nextStep: s.nextStep, errors: s.actionErrors, review: s.reviewIssues };
    save(); console.error(error.stack || error); process.exitCode = 1;
  } finally { flow.disconnect(); }
})();
