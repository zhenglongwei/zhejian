const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, RUN_ID } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    await flow.waitFor(async () => !!(await flow.state()).pageData.item, { timeout: 30000 });
    await flow.mp.pageScrollTo(10000);
    await sleep(1500);
    const page = await flow.page();
    const buttons = await page.$$('.case-next__primary, .case-actions .btn');
    for (const button of buttons) {
      console.log('BUTTON', JSON.stringify({ text: await button.text(), offset: await button.offset() }));
    }
    const previewButton = buttons[1] || buttons[0];
    await previewButton.tap();
    for (let i = 0; i < 40; i += 1) {
      await sleep(700);
      const data = (await flow.state()).pageData;
      if (data.previewData || data.previewError) {
        console.log('PREVIEW', JSON.stringify({
          visible: data.previewVisible,
          loading: data.previewLoading,
          error: data.previewError,
          version: data.previewData && data.previewData.contentVersion,
          images: data.previewData && data.previewData.images
        }, null, 2));
        if (data.previewData && data.previewData.images[0]) {
          const url = data.previewData.images[0].url;
          const response = await fetch(url);
          const buffer = Buffer.from(await response.arrayBuffer());
          console.log('IMAGE', JSON.stringify({ status: response.status, bytes: buffer.length }));
          const dir = path.join(process.env.TEMP, 'zhejian-e2e-evidence', RUN_ID);
          fs.writeFileSync(path.join(dir, 'withdrawn-merchant-preview-image.jpg'), buffer);
          await sleep(1000);
          await flow.screenshot('192-withdrawn-preview-image-visible');
        }
        return;
      }
    }
    throw new Error('preview did not open');
  } finally { flow.disconnect(); }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
