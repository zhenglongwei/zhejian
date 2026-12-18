const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/handover/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/handover/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order && cur.formUnlocked ? cur : null;
    }, { timeout: 30000 });
    console.log('LOADED', JSON.stringify({ delivered: s.delivered, checks: [s.cleaned, s.pendingConfirmed, s.settled, s.ownerConfirmed, s.warrantyConfirmed], sections: s.reportSections.map(x => [x.key, x.confirmed, !!x.value]), photos: s.photos.length }));
    if (s.delivered) { console.log('ALREADY_DELIVERED'); return; }
    const missing = [];
    if (!s.cleaned) missing.push('cleaned');
    if (!s.pendingConfirmed) missing.push('pending');
    if (!s.settled) missing.push('settled');
    if (!s.ownerConfirmed) missing.push('owner');
    if (!s.warrantyConfirmed) missing.push('warranty');
    if (s.reportSections.some(x => !x.confirmed || !x.value)) missing.push('sections');
    if (!s.photos.length) missing.push('photos');
    if (missing.length) throw new Error('交车信息不完整：' + missing.join(','));
    await flow.tapText('复核并确认交车', { exact: true });
    await flow.waitFor(async () => (await flow.state()).pageData.showSubmitConfirm, { timeout: 10000 });
    await flow.tapText('确认无误，完成交车', { exact: true });
    for (let i = 0; i < 45; i += 1) {
      await sleep(1000);
      const cur = (await flow.state()).pageData;
      if (cur.delivered || (cur.order && cur.order.deliveredAt)) {
        console.log('DELIVERED', JSON.stringify({ at: cur.order.deliveredAt, caseId: cur.caseId }));
        await flow.screenshot('132-handover-delivered');
        return;
      }
      if (i % 5 === 0) console.log('WAIT', i, 'submitting', cur.submitting, 'confirm', cur.showSubmitConfirm);
    }
    throw new Error('交车结果等待超时');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
