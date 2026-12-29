const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { RealFlow, sleep, RUN_ID } = require('./driver.cjs');

const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
const STORE_ID = 's_db4a7275-5b76-4868-97f1-1994e431ace0';
const PUBLIC_BASE = 'https://staging.zhejian.simplewin.cn/m0-api/api/v1';
const evidenceDir = process.env.TEST_EVIDENCE_DIR || path.join(os.tmpdir(), 'zhejian-e2e-evidence', RUN_ID);

async function anonymous(pathname) {
  const response = await fetch(`${PUBLIC_BASE}${pathname}`, { headers: { Accept: 'application/json' } });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 200) }; }
  return { status: response.status, headers: { cacheControl: response.headers.get('cache-control') }, body };
}

function publicCase(body) {
  return body && body.data ? body.data : body;
}

async function readState(flow) {
  return (await flow.state()).pageData;
}

async function tapBottomAction(flow, text) {
  await flow.mp.pageScrollTo(10000);
  await sleep(1200);
  const page = await flow.page();
  const buttons = await page.$$('.case-next__primary, .case-actions .btn');
  for (const button of buttons) {
    const label = String(await button.text() || '').trim();
    if (label === text) {
      await button.tap();
      flow.log('tap-bottom-action', { text });
      await sleep(500);
      return;
    }
  }
  throw new Error(`底部操作不存在：${text}`);
}

(async () => {
  const flow = await RealFlow.connect();
  const result = { checks: [], anonymous: {} };
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    await flow.waitRoute('pages/case/detail/index');
    let state = await flow.waitFor(async () => {
      const data = await readState(flow);
      return data.item && !data.loading && data.reviewPassed ? data : null;
    }, { timeout: 45000, label: '当前版本检测通过' });
    await flow.assert(state.item.contentVersion === 5 && state.reviewPassed, '发布前确认是已通过检测的 v5', {
      version: state.item.contentVersion, reviewPassed: state.reviewPassed
    });

    if (state.item.status !== 'published') {
      await tapBottomAction(flow, '预览并公开');
      state = await flow.waitFor(async () => {
        const data = await readState(flow);
        return data.previewVisible && data.previewData && !data.previewLoading ? data : null;
      }, { timeout: 60000, label: '公开预览' });
      await flow.assert(state.previewData.contentVersion === state.item.contentVersion, '预览绑定当前内容版本');
      await flow.assert(state.previewCanPublish, '预览确认按钮可用', state.previewError);
      await flow.screenshot('186-case-public-preview');
      result.preview = {
        version: state.previewData.contentVersion,
        title: state.previewData.title,
        imageCount: state.previewData.images.length,
        totalText: state.previewData.totalText,
        sectionKeys: state.previewData.sections.map((section) => section.key)
      };

      await flow.mp.evaluate(() => {
        wx.__e2eModals = [];
        wx.__e2eOriginalShowModal = wx.showModal;
        wx.showModal = function capture(options) {
          wx.__e2eModals.push({ title: options.title || '', content: options.content || '', confirmText: options.confirmText || '' });
          if (options.success) options.success({ confirm: true, cancel: false });
        };
      });
      await flow.tapText('确认无误，公开此版本', { exact: true, timeout: 8000 });
      state = await flow.waitFor(async () => {
        const data = await readState(flow);
        return data.item && data.item.status === 'published' && !data.publishing ? data : null;
      }, { timeout: 60000, interval: 700, label: '发布成功' });
    }
    await flow.assert(state.item.status === 'published' && state.item.publishedContentVersion === 5, '发布版本与预览一致', state.item.publishedContentVersion);
    await flow.screenshot('187-case-published');
    result.published = { version: state.item.contentVersion, publishedContentVersion: state.item.publishedContentVersion };

    const detail = await anonymous(`/public/cases/${CASE_ID}?storeId=${STORE_ID}`);
    const list = await anonymous(`/public/cases?storeId=${STORE_ID}`);
    const view = publicCase(detail.body);
    await flow.assert(detail.status === 200 && view && view.id === CASE_ID, '匿名公开详情可读', detail.status);
    await flow.assert(list.status === 200 && (list.body.data.items || []).some((item) => item.id === CASE_ID), '匿名公开列表包含本案例');
    await flow.assert(view.amountSummary.totalCents === 28000, '公开金额只含已确认主报价与增项', view.amountSummary);
    const serialized = JSON.stringify(view);
    for (const forbidden of ['ownerName', 'ownerPhone', 'plateNumber', 'vin', 'costCents', 'publicKey', 'reviewBatch', 'employee']) {
      await flow.assert(!serialized.includes(`"${forbidden}"`), `公开响应不含 ${forbidden}`);
    }
    await flow.assert(!/浙A|T0312|L[S-V][A-HJ-NPR-Z0-9]{14}/i.test(serialized), '公开响应不含车牌或 VIN 原值');
    await flow.assert(view.images.length === 1 && /\/public\/case-images\//.test(view.images[0].publicUrl), '公开图片只返回受控副本地址', view.images);

    const imageResponse = await fetch(view.images[0].publicUrl);
    const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
    await flow.assert(imageResponse.status === 200 && imageBuffer.length > 1000, '匿名公开图片可读', {
      status: imageResponse.status, bytes: imageBuffer.length
    });
    fs.writeFileSync(path.join(evidenceDir, 'public-case-image.jpg'), imageBuffer);
    result.anonymous = {
      detailStatus: detail.status,
      listStatus: list.status,
      cacheControl: detail.headers.cacheControl,
      imageStatus: imageResponse.status,
      imageBytes: imageBuffer.length,
      title: view.title,
      publishedAt: view.publishedAt,
      amountSummary: view.amountSummary,
      imageUrl: view.images[0].publicUrl
    };
    fs.writeFileSync(path.join(evidenceDir, 'public-case-before-withdraw.json'), JSON.stringify(view, null, 2));

    await flow.mp.evaluate(() => {
      wx.__e2eModals = [];
      wx.__e2eOriginalShowModal = wx.showModal;
      wx.showModal = function capture(options) {
        wx.__e2eModals.push({ title: options.title || '', content: options.content || '', confirmText: options.confirmText || '' });
        if (options.success) options.success({ confirm: true, cancel: false });
      };
    });
    await tapBottomAction(flow, '撤回公开');
    state = await flow.waitFor(async () => {
      const data = await readState(flow);
      return data.item && data.item.status === 'withdrawn' && !data.withdrawing ? data : null;
    }, { timeout: 60000, interval: 700, label: '撤回成功' });
    await flow.screenshot('188-case-withdrawn');
    result.withdrawn = { status: state.item.status, withdrawnContentVersion: state.item.withdrawnContentVersion };

    const afterDetail = await anonymous(`/public/cases/${CASE_ID}?storeId=${STORE_ID}`);
    const afterList = await anonymous(`/public/cases?storeId=${STORE_ID}`);
    const afterImage = await fetch(view.images[0].publicUrl);
    await flow.assert([404, 410].includes(afterDetail.status), '撤回后匿名详情不可读', afterDetail.status);
    await flow.assert(afterList.status === 200 && !(afterList.body.data.items || []).some((item) => item.id === CASE_ID), '撤回后公开列表立即移除');
    await flow.assert([404, 410].includes(afterImage.status), '撤回后旧公开图片地址不可继续读取', afterImage.status);
    result.anonymous.afterWithdraw = {
      detailStatus: afterDetail.status,
      listContainsCase: (afterList.body.data.items || []).some((item) => item.id === CASE_ID),
      imageStatus: afterImage.status
    };
    result.checks = flow.actions.filter((entry) => entry.action === 'PASS').map((entry) => entry.name);
    await flow.saveReport(result);
    console.log('CASE_PUBLISH_WITHDRAW_OK', JSON.stringify(result, null, 2));
  } finally {
    await flow.mp.evaluate(() => {
      if (wx.__e2eOriginalShowModal) wx.showModal = wx.__e2eOriginalShowModal;
      delete wx.__e2eOriginalShowModal;
      delete wx.__e2eModals;
    }).catch(() => {});
    flow.disconnect();
  }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
