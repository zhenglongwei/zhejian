const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const context = JSON.parse(fs.readFileSync(path.join(EVIDENCE_DIR, 'flow-context.json'), 'utf8'));
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(context.ownerSupplementPath);
    await flow.waitRoute('pages/owner/quote/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.detail && cur.lines ? cur : null;
    }, { timeout: 30000, label: '增项车主页' });
    console.log('SUPPLEMENT_DETAIL', JSON.stringify({ kind: s.detail.quote.kind, status: s.detail.quote.status, lines: s.lines.map(x => ({ name: x.name, amount: x.amountText })) }));
    if (s.detail.quote.status === 'sent') {
      await flow.tapSelector('.decision-btn[data-index="0"][data-decision="agree"]');
      await sleep(400);
      await flow.tapText('确认报价', { exact: false });
      console.log('WAITING_NATIVE_SUPPLEMENT_CONFIRM');
      await flow.waitFor(async () => (await flow.state()).pageData.detail.quote.status === 'confirmed', { timeout: 180000, interval: 1000, label: '增项确认' });
      console.log('SUPPLEMENT_CONFIRMED');
      await flow.screenshot('102-supplement-confirmed');
    } else {
      console.log('SUPPLEMENT_ALREADY_CONFIRMED');
    }
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
