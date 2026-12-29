const { RealFlow, sleep } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
const STORE_ID = 's_db4a7275-5b76-4868-97f1-1994e431ace0';
const PUBLIC_BASE = 'https://staging.zhejian.simplewin.cn/m0-api/api/v1';

async function anonymous(pathname) {
  const response = await fetch(`${PUBLIC_BASE}${pathname}`);
  let body = null;
  try { body = await response.json(); } catch {}
  return { status: response.status, view: body && body.data };
}

async function inspectPublicImage(viewOrUrl) {
  const url = typeof viewOrUrl === 'string' ? viewOrUrl : viewOrUrl.images[0].publicUrl;
  const response = await fetch(url);
  const body = await response.arrayBuffer();
  const pick = (name) => response.headers.get(name) || '';
  return {
    url,
    status: response.status,
    bytes: body.byteLength,
    cacheControl: pick('cache-control'),
    cdnCacheControl: pick('cdn-cache-control'),
    age: pick('age'),
    xCache: pick('x-cache'),
    via: pick('via'),
    server: pick('server'),
    requestId: pick('x-request-id')
  };
}

async function bottomButton(flow, text) {
  await flow.mp.pageScrollTo(10000);
  await sleep(1000);
  const page = await flow.page();
  const buttons = await page.$$('.case-next__primary, .case-actions .btn');
  for (const button of buttons) {
    if (String(await button.text() || '').trim() === text) {
      await button.tap();
      await sleep(500);
      return;
    }
  }
  throw new Error(`找不到底部按钮 ${text}`);
}

async function confirmModals(flow) {
  await flow.mp.evaluate(() => {
    if (!wx.__e2eOriginalShowModal) wx.__e2eOriginalShowModal = wx.showModal;
    wx.showModal = (options) => {
      if (options.success) options.success({ confirm: true, cancel: false });
    };
  });
}

(async () => {
  const flow = await RealFlow.connect();
  const result = {};
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    let state = await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data.item && !data.loading
        && (data.item.status === 'withdrawn' || data.item.contentVersion === 6) ? data : null;
    }, { timeout: 30000, label: '撤回后或已保存的 v6 案例' });
    if (state.item.contentVersion === 6 && state.reviewBatch && state.reviewBatch.status === 'passed') {
      await flow.waitFor(async () => (await flow.state()).pageData.reviewPassed, { timeout: 15000, label: 'v6 前端状态修复后识别通过批次' });
      result.editedVersion = 6;
      result.reviewBatchId = state.reviewBatch.id;
      await bottomButton(flow, '预览并公开');
      state = await flow.waitFor(async () => {
        const data = (await flow.state()).pageData;
        return data.previewData && !data.previewLoading ? data : null;
      }, { timeout: 60000, label: 'v6 预览' });
      await flow.assert(state.previewData.contentVersion === 6 && state.previewCanPublish, 'v6 预览可发布');
      await flow.screenshot('190-case-v6-preview');
      await confirmModals(flow);
      await flow.tapText('确认无误，公开此版本', { exact: true, timeout: 8000 });
      state = await flow.waitFor(async () => {
        const data = (await flow.state()).pageData;
        return data.item && data.item.status === 'published' && !data.publishing ? data : null;
      }, { timeout: 60000, label: 'v6 重新发布' });
      await flow.assert(state.item.publishedContentVersion === 6, '修改后以 v6 重新公开');
      const publicView = await anonymous(`/public/cases/${CASE_ID}?storeId=${STORE_ID}`);
      await flow.assert(publicView.status === 200 && publicView.view.symptom.includes('暂缓'), '匿名公开内容为修改后的 v6 文本');
      const publishedImage = await inspectPublicImage(publicView.view);
      await flow.assert(publishedImage.status === 200 && publishedImage.bytes > 1000, 'v6 公开图片仍可读取');
      result.publishedImage = publishedImage;
      result.publicStatus = publicView.status;
      result.publishedVersion = state.item.publishedContentVersion;
      await flow.screenshot('191-case-v6-republished');
      await confirmModals(flow);
      await bottomButton(flow, '撤回公开');
      await flow.waitFor(async () => (await flow.state()).pageData.item.status === 'withdrawn', { timeout: 60000, label: '再次撤回' });
      const after = await anonymous(`/public/cases/${CASE_ID}?storeId=${STORE_ID}`);
      await flow.assert(after.status === 404, '再次撤回后公开读取 404');
      result.finalStatus = 'withdrawn';
      result.afterWithdrawStatus = after.status;
      result.afterWithdrawImage = await inspectPublicImage(publishedImage.url);
      await flow.assert(result.afterWithdrawImage.status === 404, '撤回后旧公开图片地址立即不可读');
      await flow.saveReport(result);
      console.log('CASE_REPUBLISH_OK', JSON.stringify(result, null, 2));
      return;
    }

    await flow.assert(state.item.contentVersion === 5, '撤回后保留 v5 内容与检测记录');

    // 真实编辑车主诉求：保留原始制动诉求，并明确本单暂缓，避免公开读者误解已维修。
    const nextSymptom = '刹车冷车异响，车主希望检查制动系统；本次车主选择暂缓该项目。';
    await flow.inputByDataField('symptom', nextSymptom, { textarea: true, timeout: 10000 });
    state = (await flow.state()).pageData;
    await flow.assert(state.dirty && state.primaryAction === 'save', '编辑后要求先保存');
    await bottomButton(flow, '保存修改');
    state = await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data.item && data.item.symptom === nextSymptom && !data.saving ? data : null;
    }, { timeout: 60000, label: '保存编辑' });
    await flow.assert(state.item.contentVersion === 6, '编辑生成 v6', state.item.contentVersion);
    await flow.assert(!state.reviewPassed, '旧版本检测不能继续使用');
    result.editedVersion = state.item.contentVersion;
    await flow.screenshot('189-case-edit-republish-v6');

    await flow.tapText('检测文字与图片', { exact: true, timeout: 10000 });
    state = await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data.reviewBatch && data.reviewBatch.contentVersion === 6
        && data.reviewBatch.completedAt && !data.reviewing ? data : null;
    }, { timeout: 180000, interval: 1200, label: 'v6 重新检测' });
    await flow.assert(state.reviewBatch.status === 'passed' && state.reviewPassed, 'v6 全部文字和图片重新检测通过', state.reviewIssues);
    result.reviewBatchId = state.reviewBatch.id;

    await bottomButton(flow, '预览并公开');
    state = await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data.previewData && !data.previewLoading ? data : null;
    }, { timeout: 60000, label: 'v6 预览' });
    await flow.assert(state.previewData.contentVersion === 6 && state.previewCanPublish, 'v6 预览可发布');
    await flow.screenshot('190-case-v6-preview');
    await confirmModals(flow);
    await flow.tapText('确认无误，公开此版本', { exact: true, timeout: 8000 });
    state = await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data.item && data.item.status === 'published' && !data.publishing ? data : null;
    }, { timeout: 60000, label: 'v6 重新发布' });
    await flow.assert(state.item.publishedContentVersion === 6, '修改后以 v6 重新公开');

    const publicView = await anonymous(`/public/cases/${CASE_ID}?storeId=${STORE_ID}`);
    await flow.assert(publicView.status === 200 && publicView.view.symptom.includes('暂缓'), '匿名公开内容为修改后的 v6 文本');
    const publishedImage = await inspectPublicImage(publicView.view);
    await flow.assert(publishedImage.status === 200 && publishedImage.bytes > 1000, 'v6 公开图片仍可读取');
    result.publishedImage = publishedImage;
    result.publicStatus = publicView.status;
    result.publishedVersion = state.item.publishedContentVersion;
    await flow.screenshot('191-case-v6-republished');

    await confirmModals(flow);
    await bottomButton(flow, '撤回公开');
    await flow.waitFor(async () => (await flow.state()).pageData.item.status === 'withdrawn', { timeout: 60000, label: '再次撤回' });
    const after = await anonymous(`/public/cases/${CASE_ID}?storeId=${STORE_ID}`);
    await flow.assert(after.status === 404, '再次撤回后公开读取 404');
    result.finalStatus = 'withdrawn';
    result.afterWithdrawStatus = after.status;
    result.afterWithdrawImage = await inspectPublicImage(publishedImage.url);
    await flow.assert(result.afterWithdrawImage.status === 404, '撤回后旧公开图片地址立即不可读');
    await flow.saveReport(result);
    console.log('CASE_REPUBLISH_OK', JSON.stringify(result, null, 2));
  } finally {
    await flow.mp.evaluate(() => {
      if (wx.__e2eOriginalShowModal) wx.showModal = wx.__e2eOriginalShowModal;
      delete wx.__e2eOriginalShowModal;
    }).catch(() => {});
    flow.disconnect();
  }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
