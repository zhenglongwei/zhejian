const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    let s = (await flow.state()).pageData;
    if (s.delivered) { console.log('ALREADY_DELIVERED'); return; }
    if (s.activeReportSection !== 'settlement') {
      await flow.tapSelector('#handover-section-settlement .report-section__head');
      await sleep(400);
    }
    await flow.inputSelector('#handover-section-settlement textarea', '已确认报价合计 280 元，其中已同意增项 100 元；实收现金 280 元，无减免。暂缓的制动系统深度检查 120 元未计入本次结算。');
    await flow.tapSelector('#handover-section-settlement .report-section__footer .report-section__button');
    await flow.waitFor(async () => (await flow.state()).pageData.reportSections.find(x => x.key === 'settlement').confirmed, { timeout: 10000 });
    await flow.tapText('复核并确认交车', { exact: true });
    await flow.waitFor(async () => (await flow.state()).pageData.showSubmitConfirm, { timeout: 10000 });
    await flow.tapText('确认无误，完成交车', { exact: true });
    s = await flow.waitFor(async () => (await flow.state()).pageData.delivered ? (await flow.state()).pageData : null, { timeout: 60000, label: '交车成功' });
    console.log('DELIVERED', JSON.stringify({ deliveredAt: s.order.deliveredAt, caseId: s.caseId, report: s.report && { finalMileage: s.report.finalMileage, ownerConfirmed: s.report.ownerConfirmed } }));
    await flow.screenshot('132-handover-delivered');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
