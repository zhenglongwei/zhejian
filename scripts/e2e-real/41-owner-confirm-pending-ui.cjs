const { RealFlow, sleep } = require('./driver.cjs');

(async () => {
  const endpoint = process.env.M0_OWNER_TOKEN_ENDPOINT;
  if (!endpoint) throw new Error('缺少一次性 token 获取命令');
  const token = await fetch(endpoint).then((r) => r.text());
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/owner/report/index?token=${encodeURIComponent(token)}`);
    await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data && !data.loading && !!data.report;
    }, { timeout: 45000, label: '车主报告加载' });
    const page = await flow.page();
    const initial = (await flow.state()).pageData;
    console.log('INITIAL', JSON.stringify({
      route: (await flow.state()).route,
      signedAt: initial.report && initial.report.ownerSignedAt,
      canConfirm: initial.report && initial.report.canConfirm
    }));
    await page.setData({
      'report.ownerSignedAt': null,
      'report.canConfirm': true,
      'report.ownerSignatureUrl': '',
      agreedRead: false
    });
    await sleep(500);
    const allButtons = await page.$$('button');
    const buttonTexts = [];
    let confirmButton = null;
    for (const button of allButtons) {
      const text = String(await button.text() || '').trim();
      buttonTexts.push(text);
      if (text.includes('确认交车')) confirmButton = button;
    }
    const canvas = await page.$('canvas');
    const afterSet = (await flow.state()).pageData;
    const result = {
      buttonTexts,
      dataAfterSet: {
        signedAt: afterSet.report && afterSet.report.ownerSignedAt,
        canConfirm: afterSet.report && afterSet.report.canConfirm
      },
      confirmButtonCount: confirmButton ? 1 : 0,
      canvasCount: canvas ? 1 : 0
    };

    if (!confirmButton) throw new Error(`未找到确认交车按钮：${JSON.stringify(buttonTexts)}`);
    await confirmButton.tap();
    await sleep(500);
    let state = (await flow.state()).pageData;
    result.uncheckedBlocked = !!state.formErrorVisible
      && (state.formErrors || []).some((error) => error.key === 'agreedRead');
    result.submittingAfterInvalid = state.submitting;

    await page.setData({ agreedRead: true });
    await sleep(250);
    await flow.screenshot('194-owner-report-confirm-ready');
    result.checkboxReady = (await flow.inspect('view.report-check.is-on')).length > 0;
    result.checks = {
      confirmButtonVisible: result.confirmButtonCount === 1,
      noCanvas: result.canvasCount === 0,
      uncheckedBlocked: result.uncheckedBlocked,
      notSubmittingWhenInvalid: result.submittingAfterInvalid === false,
      checkboxReady: result.checkboxReady
    };
    console.log(JSON.stringify(result, null, 2));

    // 恢复已确认记录的展示状态，避免自动化离开后仍显示待确认。
    state = (await flow.state()).pageData;
    await page.setData({
      'report.ownerSignedAt': state.report && state.report.ownerSignedAt,
      'report.canConfirm': false,
      agreedRead: false,
      formErrorVisible: false,
      formErrors: []
    });
    if (Object.values(result.checks).some((value) => value !== true)) process.exitCode = 1;
  } finally {
    flow.disconnect();
  }
})().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
