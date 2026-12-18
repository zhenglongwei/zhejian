/* 本次案例：真实 UI 检查/图片处理/检测/预览/发布，并记录公开 API 证据。 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const contextFile = path.join(EVIDENCE_DIR, 'journey-context.json');
const context = JSON.parse(fs.readFileSync(contextFile, 'utf8'));
const CASE_ID = context.caseId;
const STORE_ID = 's_db4a7275-5b76-4868-97f1-1994e431ace0';
const API = 'https://staging.zhejian.simplewin.cn/m0-api/api/v1';
const result = { caseId: CASE_ID, checks: [], startedAt: new Date().toISOString() };

function save() {
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'case-web-result.json'), JSON.stringify(result, null, 2));
}
async function pageData(flow) { return (await flow.state()).pageData; }
async function anonymous(pathname) {
  const response = await fetch(API + pathname, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text.slice(0, 500); }
  return { status: response.status, body, cacheControl: response.headers.get('cache-control') };
}
async function tapPrimary(flow, text) {
  await flow.mp.pageScrollTo(10000);
  await sleep(500);
  const page = await flow.page();
  const buttons = await page.$$('.case-next__primary, .case-actions .btn');
  for (const button of buttons) {
    const label = String(await button.text() || '').trim();
    if (label.includes(text)) {
      await button.tap();
      await sleep(700);
      return true;
    }
  }
  throw new Error(`找不到发布按钮：${text}`);
}

(async () => {
  const flow = await RealFlow.connect();
  try {
    if (!CASE_ID) throw new Error('缺少案例 ID');
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    await flow.waitRoute('pages/case/detail/index');
    let s = await flow.waitFor(async () => {
      const current = await pageData(flow);
      return current.item && !current.loading ? current : null;
    }, { timeout: 45000, label: '案例加载' });

    result.initial = {
      version: s.item.contentVersion,
      status: s.item.status,
      summarySaveRequired: s.summarySaveRequired,
      sections: s.formSections.map((section) => section.key),
      images: s.imageCandidates.map((image) => ({
        sourcePhotoId: image.sourcePhotoId, excluded: image.excluded, hasPublicCopy: image.hasPublicCopy
      })),
      nextStep: s.nextStep
    };
    await flow.assert(s.formSections.some((section) => section.key === 'faq'), '案例详情显示 FAQ 分组');
    await flow.assert(Array.isArray(s.publishSteps) && s.publishSteps.length === 4, '发布步骤可见', s.publishSteps);
    await flow.screenshot('300-case-initial-faq-steps');

    if (s.summarySaveRequired || s.dirty) {
      await tapPrimary(flow, '保存');
      s = await flow.waitFor(async () => {
        const current = await pageData(flow);
        return current.item && !current.saving ? current : null;
      }, { timeout: 60000, label: '保存案例汇总' });
    }

    // 只选施工/质检照片；逐张生成安全公开副本。无敏感区域时直接确认，不伪造框选。
    let imageIndex = 0;
    while (true) {
      s = await pageData(flow);
      const pending = s.imageCandidates.find((image) => !image.excluded && !image.hasPublicCopy);
      if (!pending) break;
      await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
      await flow.waitFor(async () => !!(await pageData(flow)).item, { timeout: 30000 });
      s = await pageData(flow);
      const index = s.imageCandidates.findIndex((image) => image.sourcePhotoId === pending.sourcePhotoId);
      const image = s.imageCandidates[index];
      await flow.tapSelector(`.case-image-row:nth-child(${index + 1}) .case-mini-btn--primary`, { timeout: 10000 });
      s = await flow.waitFor(async () => (await pageData(flow)).maskVisible ? pageData(flow) : null,
        { timeout: 60000, label: '公开图片弹层' });
      await flow.assert(!!s.maskImage, '图片框选弹层显示当前原图');
      await flow.screenshot(`301-mask-visible-${imageIndex}`);
      await flow.tapSelector('.case-mask-footer .btn--block', { timeout: 10000 });
      await flow.waitFor(async () => !(await pageData(flow)).maskVisible, { timeout: 90000, label: '公开副本生成' });
      imageIndex += 1;
      if (imageIndex > 12) throw new Error('公开图片处理数量异常');
    }
    result.publicCopiesCreated = imageIndex;

    // 检测：主按钮在保存后进入“检测文字与图片”。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      s = await flow.waitFor(async () => {
        const current = await pageData(flow);
        return current.item && !current.reviewing ? current : null;
      }, { timeout: 30000 });
      if (s.reviewPassed) break;
      if (s.primaryAction === 'review' || s.primaryText.includes('检测')) {
        await tapPrimary(flow, '检测');
        await sleep(1500);
        s = await flow.waitFor(async () => {
          const current = await pageData(flow);
          if (current.reviewPassed) return current;
          if (!current.reviewing && current.reviewBatch && ['failed', 'risk', 'review_failed'].includes(current.reviewBatch.status)) return current;
          return null;
        }, { timeout: 240000, interval: 1500, label: '图文检测完成' });
        if (!s.reviewPassed) {
          result.reviewFailure = { issues: s.reviewIssues, errors: s.actionErrors, nextStep: s.nextStep };
          save();
          throw new Error(`检测未通过：${JSON.stringify(result.reviewFailure).slice(0, 1500)}`);
        }
      } else if (s.dirty || s.summarySaveRequired) {
        await tapPrimary(flow, '保存');
        await sleep(4000);
      } else {
        throw new Error(`当前不能检测：${s.nextStep}`);
      }
    }
    s = await pageData(flow);
    await flow.assert(s.reviewPassed, '当前版本图文检测通过');

    // 预览并确认发布。
    await tapPrimary(flow, '预览');
    s = await flow.waitFor(async () => {
      const current = await pageData(flow);
      return current.previewVisible && current.previewData && !current.previewLoading ? current : null;
    }, { timeout: 60000, label: '公开预览' });
    await flow.assert(s.previewData.faqs.length >= 4, '公开预览包含结构化 FAQ', s.previewData.faqs.length);
    await flow.screenshot('302-public-preview-faq');
    result.preview = {
      version: s.previewData.contentVersion,
      faqCount: s.previewData.faqs.length,
      imageCount: s.previewData.images.length,
      canPublish: s.previewCanPublish
    };
    if (!s.previewCanPublish) throw new Error(`预览不允许发布：${s.previewError}`);

    await flow.mp.evaluate(() => {
      wx.__e2eOriginalShowModal = wx.showModal;
      wx.showModal = (options) => options.success && options.success({ confirm: true, cancel: false });
    });
    await flow.tapText('确认无误，公开此版本', { exact: true });
    s = await flow.waitFor(async () => (await pageData(flow)).item.status === 'published',
      { timeout: 90000, interval: 1000, label: '案例发布成功' });
    s = await pageData(flow);
    await flow.screenshot('303-case-published');
    result.published = { version: s.item.contentVersion, publishedContentVersion: s.item.publishedContentVersion };

    const detail = await anonymous(`/public/cases/${CASE_ID}?storeId=${STORE_ID}`);
    const list = await anonymous(`/public/cases?storeId=${STORE_ID}`);
    const view = detail.body && detail.body.data || detail.body;
    await flow.assert(detail.status === 200 && view.id === CASE_ID, '匿名公开详情可读取');
    await flow.assert(list.status === 200 && (list.body.data.items || []).some((item) => item.id === CASE_ID), '公开列表包含本案例');
    await flow.assert(Array.isArray(view.faq) && view.faq.length >= 4, '公开 API 返回 FAQ');
    await flow.assert(view.sections.some((section) => section.key === 'faq'), '公开正文白名单包含 FAQ');
    await flow.assert(view.images.every((image) => image.publicUrl.includes('/public/case-images/')), '图片只返回受控公开地址');
    result.publicApi = {
      detailStatus: detail.status,
      listStatus: list.status,
      title: view.title,
      faqCount: view.faq.length,
      sectionKeys: view.sections.map((section) => section.key),
      imageCount: view.images.length,
      totalCents: view.amountSummary.totalCents,
      store: view.store,
      publishedAt: view.publishedAt,
      imageUrls: view.images.map((image) => image.publicUrl)
    };
    result.status = 'passed';
    result.finishedAt = new Date().toISOString();
    save();
    console.log('CASE_PUBLISH_OK', JSON.stringify(result, null, 2));
  } catch (error) {
    result.status = 'failed';
    result.error = error.stack || String(error);
    const state = await flow.state().catch(() => null);
    result.failureState = state && {
      route: state.route,
      status: state.pageData.item && state.pageData.item.status,
      version: state.pageData.item && state.pageData.item.contentVersion,
      nextStep: state.pageData.nextStep,
      actionErrors: state.pageData.actionErrors,
      reviewIssues: state.pageData.reviewIssues,
      missingCopyCount: state.pageData.missingCopyCount,
      primaryText: state.pageData.primaryText,
      primaryAction: state.pageData.primaryAction
    };
    save();
    console.error('CASE_PUBLISH_FAILED', error.stack || error);
    process.exitCode = 1;
  } finally {
    flow.disconnect();
  }
})();
