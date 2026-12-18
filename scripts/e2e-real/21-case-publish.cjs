const { RealFlow, sleep } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch('/pages/cases/index');
    await flow.waitRoute('pages/cases/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.cases && cur.cases.length ? cur : null;
    }, { timeout: 30000, label: '案例列表加载' });
    const item = s.cases.find((entry) => entry.id === CASE_ID);
    await flow.assert(item && item.privacyPassed === false, '列表返回未通过公开检查的测试案例');
    await flow.screenshot('143-case-list-privacy');

    await flow.mp.evaluate(() => {
      wx.__e2eModals = [];
      wx.__e2eOriginalShowModal = wx.showModal;
      wx.showModal = function captureModal(options) {
        wx.__e2eModals.push({ title: options.title || '', content: options.content || '' });
        if (options.success) options.success({ confirm: false, cancel: true });
      };
    });
    await flow.tapText('公开条件', { exact: true });
    const modal = await flow.mp.evaluate(() => (wx.__e2eModals || []).slice(-1)[0] || null);
    await flow.assert(modal && modal.title === '暂时不能公开', '列表公开条件展示原因', modal);

    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    await flow.waitRoute('pages/case/detail/index');
    await flow.waitFor(async () => !!(await flow.state()).pageData.item, { timeout: 30000 });
    const titles = (await flow.inspect('.case-section .card-title')).map((entry) => entry.text.trim());
    await flow.assert(titles.filter((title) => title === '车主诉求').length === 1, '车主诉求只展示一次', titles);
    await flow.assert(titles.includes('检查发现'), '保留检查发现正文', titles);
    await flow.mp.pageScrollTo(0, 850);
    await sleep(700);
    await flow.screenshot('144-case-detail-no-duplicate-intake');
    console.log('CASE_LIST_AND_DETAIL_OK', JSON.stringify({ titles, modal }));
  } finally {
    await flow.mp.evaluate(() => {
      if (wx.__e2eOriginalShowModal) wx.showModal = wx.__e2eOriginalShowModal;
      delete wx.__e2eOriginalShowModal;
    }).catch(() => {});
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
