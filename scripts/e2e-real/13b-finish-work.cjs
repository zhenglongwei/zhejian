const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
(async () => {
  const flow = await RealFlow.connect();
  try {
    if (await flow.route() !== 'pages/work-evidence/index') {
      await flow.mp.reLaunch(`/pages/work-evidence/index?id=${ORDER_ID}`);
      await flow.waitRoute('pages/work-evidence/index');
    }
    await flow.waitFor(async () => !!(await flow.state()).pageData.items.length, { timeout: 30000 });
    let s = (await flow.state()).pageData;
    if (s.items[0].completedAt) { console.log('ALREADY_COMPLETED'); return; }
    const note = '已检查左前大灯灯泡与供电线路，更换灯泡并复测近光、远光，照明恢复正常';
    await flow.inputSelector('.work-note[data-index="0"]', note);
    await sleep(500);
    s = (await flow.state()).pageData;
    console.log('BEFORE_SAVE', JSON.stringify({ note: s.items[0].note, missing: s.items[0].missing, photos: s.items[0].groups.map(g => ({ kind: g.kind, photos: g.photos.map(p => ({ url: !!p.url, error: p.uploadError, saving: p.saving })) })) }));
    await flow.tapText('保存', { exact: true });
    await flow.waitFor(async () => !(await flow.state()).pageData.items[0].saving, { timeout: 45000, label: '保存结束' });
    await sleep(1500);
    s = (await flow.state()).pageData;
    console.log('AFTER_SAVE', JSON.stringify({ note: s.items[0].note, missing: s.items[0].missing, completedAt: s.items[0].completedAt }));
    if (s.items[0].missing.includes('施工说明')) throw new Error('施工说明未保存');
    await flow.tapText('确认完工', { exact: true });
    s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.items[0].completedAt ? cur : null;
    }, { timeout: 60000, interval: 1000, label: '确认完工' });
    console.log('WORK_COMPLETED', s.items[0].completedAt);
    await flow.screenshot('96-work-completed');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
