const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const contextFile = path.join(EVIDENCE_DIR, 'flow-context.json');
const context = JSON.parse(fs.readFileSync(contextFile, 'utf8'));

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/quote/edit/index?id=${ORDER_ID}&kind=supplement`);
    await flow.waitRoute('pages/quote/edit/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order && cur.isSupplement ? cur : null;
    }, { timeout: 30000, label: '增项报价页' });
    await sleep(1000);
    console.log('SUPPLEMENT_INITIAL', JSON.stringify({ reason: s.changeReason, lines: s.lines.map(x => ({ name: x.name, price: x.priceText, supply: x.supplyType })), photos: s.photos.length, readOnly: s.readOnly }));
    if (s.readOnly) { console.log('SUPPLEMENT_READONLY'); return; }

    await flow.inputSelector('textarea[data-field="changeReason"]', '施工复核发现左前大灯灯罩发黄，单纯更换灯泡仍影响夜间照明，建议本次增加灯罩抛光修复');
    if (!s.lines.length) await flow.tapText('+ 添加项目', { exact: true });
    s = (await flow.state()).pageData;
    const index = s.lines.findIndex(x => !x.name) >= 0 ? s.lines.findIndex(x => !x.name) : 0;
    if (!s.lines[index].name || s.lines[index].name === '远近光') {
      await flow.inputSelector(`.line [data-index="${index}"][data-field="name"]`, '左前大灯灯罩抛光修复');
    }
    if (!s.lines[index].priceText) await flow.inputSelector(`.line [data-index="${index}"][data-field="price"]`, '100');
    await flow.inputSelector(`.line [data-index="${index}"][data-field="note"]`, '灯罩发黄，抛光恢复透光率');
    s = (await flow.state()).pageData;
    if (s.lines[index].supplyType !== 'service') {
      const page = await flow.page();
      const line = (await page.$$('.line'))[index];
      const option = await line.$('.supply-option[data-value="service"]');
      await option.tap();
    }
    // 选择第一张已确认的检查照片作为增项依据。
    const page = await flow.page();
    const photo = await page.$('.evidence-photo');
    if (photo) await photo.tap();
    else throw new Error('没有可关联的已确认现场照片');
    await sleep(500);
    await flow.screenshot('100-supplement-filled');
    await flow.tapText('发送增项给车主确认', { exact: true });
    s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      if (cur.formErrorVisible) throw new Error('增项校验失败 ' + JSON.stringify(cur.formErrors));
      return cur.quoteOwnerLink ? cur : null;
    }, { timeout: 60000, interval: 1000, label: '增项发送成功' });
    context.supplementQuoteId = s.quoteOwnerLink.quoteId;
    context.ownerSupplementPath = s.quoteOwnerLink.path;
    fs.writeFileSync(contextFile, JSON.stringify(context, null, 2));
    console.log('SUPPLEMENT_SENT', JSON.stringify({ id: context.supplementQuoteId, path: context.ownerSupplementPath }));
    await flow.screenshot('101-supplement-sent');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
