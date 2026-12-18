const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/completion/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/completion/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order && cur.checks ? cur : null;
    }, { timeout: 30000, label: '竣工页加载' });
    console.log('COMPLETION_INIT', JSON.stringify({ quality: s.order.qualityStatus, declared: s.declared, checks: s.checks.map(x => ({ key: x.key, checked: x.checked })) }));
    if (!s.declared) {
      for (const key of ['torque', 'cleaning']) {
        const current = (await flow.state()).pageData.checks.find(x => x.key === key);
        if (current.checked) continue;
        const page = await flow.page();
        const row = await page.$(`#completion-check-${key}`);
        if (!row) throw new Error('找不到自检项 ' + key);
        await row.tap();
        await flow.waitFor(async () => (await flow.state()).pageData.checks.find(x => x.key === key).checked,
          { timeout: 8000, label: `勾选${key}` });
      }
      await flow.inputSelector('input[data-field="roadTestDistance"]', '0');
      await flow.inputSelector('textarea[data-field="roadTestResult"]', '本次仅检修灯光与灯罩，未安排道路试验；已在原地复测远近光及制动相关故障提示，无异常');
      await flow.tapSelector('.cert-mode[data-value="no"]');
      await flow.inputSelector('textarea[data-field="certificateNote"]', '测试门店未取得相应维修资质，本次未签发竣工出厂合格证');
      await sleep(500);
      s = (await flow.state()).pageData;
      console.log('COMPLETION_FILLED', JSON.stringify({ checks: s.checks.map(x => ({ key: x.key, checked: x.checked })), distance: s.roadTestDistance, road: s.roadTestResult, cert: s.certificateMode, note: s.certificateNote }));
      await flow.screenshot('110-completion-filled');
      await flow.tapText('确认并留档', { exact: true });
      await flow.waitFor(async () => (await flow.state()).pageData.declared, { timeout: 60000, label: '竣工声明留档' });
      console.log('COMPLETION_DECLARED');
    }
    await flow.screenshot('111-completion-declared');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
