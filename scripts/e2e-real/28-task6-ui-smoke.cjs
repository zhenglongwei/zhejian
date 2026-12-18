const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = 'o_c3159af8-7580-4c20-ac80-7fefb660fe24';
const ARCHIVED_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch('/pages/workbench/index');
    await flow.waitRoute('pages/workbench/index');
    await sleep(3500);
    let s = (await flow.state()).pageData;
    const page = await flow.page();
    const navElement = await page.$('nav-bar');
    let nav = navElement ? await navElement.data().catch(() => null) : null;
    console.log('NAV_CURRENT', JSON.stringify(nav));
    const originalTitle = nav.title;
    if (!nav.titleOverflow) {
      await navElement.setData({ title: `${originalTitle}-超长名称边界验证` });
      await sleep(700);
      nav = await navElement.data();
    }
    await flow.assert(nav && nav.titleOverflow === true, '更长店名被识别为溢出', nav);
    await flow.mp.evaluate(() => {
      wx.__e2eModals = [];
      wx.__e2eOriginalShowModal = wx.showModal;
      wx.showModal = function capture(options) {
        wx.__e2eModals.push({ title: options.title, content: options.content });
        if (options.success) options.success({ confirm: true, cancel: false });
      };
    });
    const titleEl = await navElement.$('.nav-bar__title');
    await titleEl.tap();
    const modal = await flow.mp.evaluate(() => (wx.__e2eModals || []).slice(-1)[0]);
    await flow.assert(modal && modal.content === nav.title, '点击长店名显示完整名称', modal);
    await flow.screenshot('174-task6-long-store');
    await navElement.setData({ title: originalTitle });

    await flow.mp.reLaunch(`/pages/work-evidence/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/work-evidence/index');
    await sleep(3500);
    s = (await flow.state()).pageData;
    await flow.assert(s.items && s.items.length === 1 && !s.items[0].editable, '已完工施工页只读且正常渲染');
    await flow.screenshot('175-task6-work-readonly');

    await flow.mp.reLaunch(`/pages/handover/index?id=${ARCHIVED_ID}`);
    await flow.waitRoute('pages/handover/index');
    await sleep(3500);
    s = (await flow.state()).pageData;
    await flow.assert(!!s.order && !!s.reportSections, '已交车报告可读取', { route: await flow.route(), unlocked: s.formUnlocked });
    await flow.screenshot('176-task6-handover-readonly');
    console.log('TASK6_UI_SMOKE_OK');
  } finally {
    await flow.mp.evaluate(() => {
      if (wx.__e2eOriginalShowModal) wx.showModal = wx.__e2eOriginalShowModal;
      delete wx.__e2eOriginalShowModal;
    }).catch(() => {});
    flow.disconnect();
  }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
