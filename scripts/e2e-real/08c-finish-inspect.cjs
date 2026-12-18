const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
(async () => {
  const flow = await RealFlow.connect();
  try {
    let route = await flow.route();
    if (route !== 'pages/inspect/index') {
      await flow.mp.reLaunch(`/pages/inspect/index?id=${ORDER_ID}`);
      await flow.waitRoute('pages/inspect/index');
      await flow.waitFor(async () => !!(await flow.state()).pageData.checklist, { timeout: 30000 });
    }
    await sleep(1000);
    const before = (await flow.state()).pageData;
    const missing = before.checklist.flatMap(g => g.items).filter(x => x.requiredNow && !x.result);
    const abnormal = before.checklist.flatMap(g => g.items).find(x => x.key === 'c_light_low_high');
    console.log('BEFORE_COMPLETE', JSON.stringify({ missing: missing.map(x => x.key), abnormal: { result: abnormal.result, photoCount: abnormal.photoCount, note: abnormal.note, bodyPart: abnormal.bodyPart, handling: abnormal.handling } }));
    if (!before.order.precheckCompletedAt) {
      await flow.tapText('完成预检', { exact: true });
    }
    const result = await flow.waitFor(async () => {
      const s = await flow.state();
      if (s.route === 'pages/order/detail/index' && s.pageData.order && s.pageData.order.precheckCompletedAt) return s;
      if (s.route === 'pages/inspect/index' && s.pageData.order && s.pageData.order.precheckCompletedAt) return s;
      return null;
    }, { timeout: 90000, interval: 1500, label: '预检完成' });
    console.log('PRECHECK_COMPLETED', JSON.stringify({ route: result.route, orderId: result.pageData.order.id, at: result.pageData.order.precheckCompletedAt, status: result.pageData.order.workflowStatus }));
    await flow.screenshot('53-precheck-completed');
    if (result.route === 'pages/order/detail/index') {
      console.log('REPORT_ENTRY_PRESENT', await flow.findByText('车主检查报告', { exact: false, timeout: 5000 }).then(() => true).catch(() => false));
    }
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
