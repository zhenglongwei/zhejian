const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { RealFlow, sleep, RUN_ID } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
const evidenceDir = process.env.TEST_EVIDENCE_DIR || path.join(os.tmpdir(), 'zhejian-e2e-evidence', RUN_ID);

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    let state = await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data.item && !data.loading ? data : null;
    }, { timeout: 30000, label: '撤回案例详情' });
    await flow.assert(state.item.status === 'withdrawn', '案例处于撤回稿，可验证发布前预览');

    await flow.mp.pageScrollTo(10000);
    await sleep(1200);
    const page = await flow.page();
    const buttons = await page.$$('.case-next__primary, .case-actions .btn');
    for (const button of buttons) {
      if (String(await button.text() || '').trim() === '预览公开稿') {
        await button.tap();
        break;
      }
    }
    state = await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data.previewData && !data.previewLoading ? data : null;
    }, { timeout: 60000, label: '撤回稿公开预览' });
    const image = state.previewData.images[0];
    await flow.assert(!!image && /\/merchant\/case-preview-images\//.test(image.url), '预览图使用商家签名地址', image);
    const response = await fetch(image.url);
    const buffer = Buffer.from(await response.arrayBuffer());
    await flow.assert(response.status === 200 && buffer.length > 1000, '撤回稿预览图片匿名直接加载仍受签名保护且可读', {
      status: response.status, bytes: buffer.length
    });
    fs.writeFileSync(path.join(evidenceDir, 'withdrawn-merchant-preview-image.jpg'), buffer);
    await sleep(1500);
    await flow.screenshot('192-withdrawn-preview-image-visible');
    const result = {
      caseStatus: state.item.status,
      contentVersion: state.previewData.contentVersion,
      imageStatus: response.status,
      imageBytes: buffer.length,
      cacheControl: response.headers.get('cache-control')
    };
    await flow.saveReport(result);
    console.log('MERCHANT_PREVIEW_IMAGE_OK', JSON.stringify(result));
  } finally {
    flow.disconnect();
  }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
