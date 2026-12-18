const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const context = JSON.parse(fs.readFileSync(path.join(EVIDENCE_DIR, 'journey-context.json'), 'utf8'));
const CASE_ID = context.caseId;
const API = 'https://staging.zhejian.simplewin.cn/m0-api/api/v1';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    let s = await flow.waitFor(async () => (await flow.state()).pageData.item ? (await flow.state()).pageData : null, { timeout: 45000 });
    if (s.item.status === 'published') {
      await flow.mp.evaluate(() => { wx.showModal = (options) => options.success && options.success({ confirm: true }); });
      await flow.mp.pageScrollTo(10000); await sleep(500);
      const page = await flow.page();
      for (const button of await page.$$('.case-next__primary, .case-actions .btn')) {
        if (String(await button.text() || '').includes('撤回公开')) { await button.tap(); break; }
      }
      await flow.waitFor(async () => (await flow.state()).pageData.item.status !== 'published', { timeout: 60000, label: '最终撤回测试案例' });
    }
    await sleep(1500);
    const detail = await fetch(`${API}/public/cases/${CASE_ID}?storeId=s_db4a7275-5b76-4868-97f1-1994e431ace0`, { cache: 'no-store' });
    const list = await fetch(`${API}/public/cases?storeId=s_db4a7275-5b76-4868-97f1-1994e431ace0`, { cache: 'no-store' });
    const listBody = await list.json();
    const result = {
      withdrawnApiStatus: detail.status,
      listContainsCase: (listBody.data.items || []).some((item) => item.id === CASE_ID),
      checkedAt: new Date().toISOString()
    };
    fs.writeFileSync(path.join(EVIDENCE_DIR, 'case-withdraw-web.json'), JSON.stringify(result, null, 2));
    console.log('WITHDRAW_API_OK', JSON.stringify(result));
  } finally { flow.disconnect(); }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
