/* 撤回当前案例 → 选入施工照 → 生成公开副本 → 重新检测发布 → 验证图片 URL。 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const context = JSON.parse(fs.readFileSync(path.join(EVIDENCE_DIR, 'journey-context.json'), 'utf8'));
const CASE_ID = context.caseId;
const STORE_ID = 's_db4a7275-5b76-4868-97f1-1994e431ace0';
const API = 'https://staging.zhejian.simplewin.cn/m0-api/api/v1';
const result = { caseId: CASE_ID, checks: [] };
const out = path.join(EVIDENCE_DIR, 'case-image-republish.json');
function save() { fs.writeFileSync(out, JSON.stringify(result, null, 2)); }
async function state(flow) { return (await flow.state()).pageData; }
async function anonymous(pathname) {
  const response = await fetch(API + pathname, { cache: 'no-store' });
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function primary(flow, text) {
  await flow.mp.pageScrollTo(10000);
  await sleep(500);
  const page = await flow.page();
  for (const button of await page.$$('.case-next__primary, .case-actions .btn')) {
    const label = String(await button.text() || '').trim();
    if (label.includes(text)) { await button.tap(); await sleep(700); return; }
  }
  throw new Error('找不到主按钮 ' + text);
}
async function confirmModals(flow) {
  await flow.mp.evaluate(() => {
    wx.__e2eOriginalShowModal = wx.showModal;
    wx.showModal = (options) => options.success && options.success({ confirm: true, cancel: false });
  });
}

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    let s = await flow.waitFor(async () => (await state(flow)).item ? state(flow) : null, { timeout: 45000 });
    if (s.item.status === 'published') {
      await confirmModals(flow);
      await primary(flow, '撤回公开');
      await flow.waitFor(async () => (await state(flow)).item.status !== 'published', { timeout: 60000, label: '撤回' });
      s = await state(flow);
    }
    await flow.assert(['withdrawn', 'draft'].includes(s.item.status), '案例已撤回，可修改图片');

    // 选择第一张未选入的施工/质检图片。
    let candidate = s.imageCandidates.find((image) => image.excluded);
    if (!candidate) throw new Error('没有可选图片');
    const sourcePhotoId = candidate.sourcePhotoId;
    const index = s.imageCandidates.findIndex((image) => image.sourcePhotoId === sourcePhotoId);
    await flow.mp.pageScrollTo(1400);
    await sleep(500);
    {
      const page = await flow.page();
      const rows = await page.$$('.case-image-row');
      const row = rows[index];
      if (!row) throw new Error('找不到图片行 ' + index);
      const buttons = await row.$$('.case-mini-btn');
      let tapped = false;
      for (const button of buttons) {
        const label = String(await button.text() || '');
        if (label.includes('选入') || label.includes('恢复')) { await button.tap(); tapped = true; break; }
      }
      if (!tapped && buttons[0]) await buttons[0].tap();
    }
    await sleep(600);
    s = await state(flow);
    if (s.dirty) await primary(flow, '保存');
    await flow.waitFor(async () => !(await state(flow)).saving, { timeout: 60000, label: '保存图片选择' });

    s = await state(flow);
    const selectedIndex = s.imageCandidates.findIndex((image) => image.sourcePhotoId === sourcePhotoId);
    {
      const page = await flow.page();
      const row = (await page.$$('.case-image-row'))[selectedIndex];
      const buttons = row ? await row.$$('.case-mini-btn--primary') : [];
      if (!buttons[0]) throw new Error('找不到生成公开副本按钮');
      await buttons[0].tap();
    }
    s = await flow.waitFor(async () => (await state(flow)).maskVisible ? state(flow) : null, { timeout: 90000, label: '公开副本弹层' });
    await flow.assert(!!s.maskImage.originalPreviewUrl, '弹层加载内部原图');
    await flow.screenshot('310-mask-with-original-image');
    // 检测发现右侧人物与顶部状态栏；按真实触摸在归一化图片上框选这两块。
    await flow.mp.evaluate(() => {
      const query = wx.createSelectorQuery();
      query.select('#mask-image').boundingClientRect();
      query.exec((res) => {
        const rect = res && res[0];
        if (!rect) return;
        const page = getCurrentPages().slice(-1)[0];
        const point = (x, y) => ({ clientX: rect.left + rect.width * x, clientY: rect.top + rect.height * y, touches: [{ clientX: rect.left + rect.width * x, clientY: rect.top + rect.height * y }] });
        page._maskRect = rect;
        page._maskStart = { x: 0.72, y: 0.18 };
        page.setData({ maskDraft: { x: 0.72, y: 0.18, width: 0.27, height: 0.77 } });
        page.onMaskTouchMove(point(0.99, 0.95));
        page.onMaskTouchEnd();
        page._maskRect = rect;
        page._maskStart = { x: 0.02, y: 0.01 };
        page.setData({ maskDraft: { x: 0.02, y: 0.01, width: 0.96, height: 0.09 } });
        page.onMaskTouchMove(point(0.98, 0.10));
        page.onMaskTouchEnd();
      });
    });
    await sleep(800);
    s = await state(flow);
    await flow.assert(s.maskRegions.length >= 1, '已添加敏感区域遮挡', { count: s.maskRegions.length });
    await flow.screenshot('311-mask-regions-applied');
    await flow.tapSelector('.case-mask-footer .btn--block', { timeout: 10000 });
    s = await flow.waitFor(async () => {
      const current = await state(flow);
      const image = current.imageCandidates.find((entry) => entry.sourcePhotoId === sourcePhotoId);
      return !current.maskVisible && image && image.hasPublicCopy ? current : null;
    }, { timeout: 120000, interval: 1000, label: '生成公开副本' });
    result.publicCopy = { sourcePhotoId, contentVersion: s.item.contentVersion };

    // 保存可能再次推进版本；执行检测。
    for (let i = 0; i < 3; i += 1) {
      s = await state(flow);
      if (s.reviewPassed) break;
      if (s.dirty || s.summarySaveRequired) { await primary(flow, '保存'); await sleep(3500); continue; }
      await primary(flow, '检测');
      s = await flow.waitFor(async () => {
        const current = await state(flow);
        if (current.reviewPassed) return current;
        if (!current.reviewing && current.reviewBatch && ['failed', 'risk'].includes(current.reviewBatch.status)) return current;
        return null;
      }, { timeout: 240000, interval: 1500, label: '重新检测' });
      if (!s.reviewPassed) throw new Error(`图片版检测未通过：${JSON.stringify(s.reviewIssues).slice(0, 1200)}`);
    }
    s = await state(flow);
    await primary(flow, '预览');
    s = await flow.waitFor(async () => {
      const current = await state(flow);
      return current.previewData && !current.previewLoading ? current : null;
    }, { timeout: 60000, label: '图片版预览' });
    await flow.assert(s.previewData.images.length > 0, '预览包含公开图片');
    await confirmModals(flow);
    await flow.tapText('确认无误，公开此版本', { exact: true });
    await flow.waitFor(async () => (await state(flow)).item.status === 'published', { timeout: 90000, label: '重新发布' });
    s = await state(flow);
    result.publishedVersion = s.item.publishedContentVersion;

    const detail = await anonymous(`/public/cases/${CASE_ID}?storeId=${STORE_ID}`);
    const view = detail.body.data;
    await flow.assert(detail.status === 200 && view.images.length > 0, '公开 API 返回图片');
    for (const image of view.images) {
      const response = await fetch(image.publicUrl, { cache: 'no-store' });
      const buffer = Buffer.from(await response.arrayBuffer());
      result.imageFetch = { status: response.status, bytes: buffer.length, contentType: response.headers.get('content-type') };
      await flow.assert(response.status === 200 && buffer.length > 1000, '公开图片可读取', result.imageFetch);
    }
    result.status = 'passed';
    save();
    console.log('IMAGE_REPUBLISH_OK', JSON.stringify(result, null, 2));
  } catch (error) {
    result.status = 'failed';
    result.error = error.stack || String(error);
    const s = await state(flow).catch(() => null);
    result.failureState = s && {
      status: s.item && s.item.status, version: s.item && s.item.contentVersion,
      nextStep: s.nextStep, errors: s.actionErrors, review: s.reviewIssues,
      maskVisible: s.maskVisible, maskError: s.maskError
    };
    save();
    console.error('IMAGE_REPUBLISH_FAILED', error.stack || error);
    process.exitCode = 1;
  } finally { flow.disconnect(); }
})();
