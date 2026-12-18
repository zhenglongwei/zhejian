const { RealFlow, sleep } = require('./driver.cjs');
const fs = require('node:fs');
const path = require('node:path');

const endpoint = process.env.M0_OWNER_TOKEN_ENDPOINT;
const evidence = process.env.OWNER_CONFIRM_EVIDENCE;

(async () => {
  if (!endpoint) throw new Error('缺少一次性 token 获取命令');
  const token = await fetch(endpoint).then((r) => r.text());
  if (!token || token.length < 40) throw new Error('未取得有效测试凭证');
  const flow = await RealFlow.connect();
  const result = {};
  try {
    await flow.mp.reLaunch(`/pages/owner/report/index?token=${encodeURIComponent(token)}`);
    await flow.waitFor(async () => {
      const data = (await flow.state()).pageData;
      return data && !data.loading && (!!data.report || !!data.error);
    }, { timeout: 45000, label: '车主报告加载' });
    const state = await flow.state();
    const data = state.pageData;
    result.route = state.route;
    result.error = data.error || '';
    result.hasReport = !!data.report;
    result.ownerConfirmedText = data.report && data.report.ownerSignedAt ? 'confirmed' : '';
    result.canConfirm = !!(data.report && data.report.canConfirm);
    result.hasSignatureUrl = !!(data.report && data.report.ownerSignatureUrl);

    const page = await flow.page();
    const canvas = await page.$('canvas');
    const signButton = await page.$('button[bindtap="submitSignature"]');
    const confirmButton = await page.$('button[bindtap="submitConfirmation"]');
    result.canvasCount = canvas ? 1 : 0;
    result.legacySignButtonCount = signButton ? 1 : 0;
    result.confirmButtonCount = confirmButton ? 1 : 0;

    const texts = await flow.inspect('view, button, text');
    result.visibleTexts = texts.map((item) => item.text).filter(Boolean).slice(-35);
    result.hasFinalConfirmationCopy = texts.some((item) => item.text.includes('车主已核对并确认'));
    result.hasHandwritingCopy = texts.some((item) => /手写签名|签字确认|确认签名/.test(item.text));
    await flow.screenshot('193-owner-report-final-confirmation');

    const checks = {
      reportLoaded: result.hasReport,
      noCanvas: result.canvasCount === 0,
      noLegacySignButton: result.legacySignButtonCount === 0,
      noHandwritingCopy: !result.hasHandwritingCopy,
      confirmedRecord: result.hasFinalConfirmationCopy,
      noPendingConfirmAfterSubmit: result.canConfirm === false && result.confirmButtonCount === 0
    };
    result.checks = checks;
    if (evidence) {
      fs.mkdirSync(path.dirname(evidence), { recursive: true });
      fs.writeFileSync(evidence, JSON.stringify(result, null, 2));
    }
    console.log(JSON.stringify(result, null, 2));
    if (Object.values(checks).some((value) => value !== true)) process.exitCode = 1;
  } finally {
    flow.disconnect();
  }
})().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
