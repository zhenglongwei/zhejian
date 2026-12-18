const { RealFlow, sleep } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/case/detail/index?id=${CASE_ID}`);
    await flow.waitRoute('pages/case/detail/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.item ? cur : null;
    }, { timeout: 30000, label: '案例详情加载' });
    if (s.published) {
      console.log('ALREADY_PUBLISHED');
      return;
    }
    await flow.assert(s.item.privacyPassed === false, '测试案例确实未通过公开检查');
    await flow.assert(!!s.privacyBlockText, '详情页展示具体拦截原因', s.privacyBlockText);
    await flow.screenshot('142-case-privacy-blocked');

    await flow.mp.evaluate(() => {
      wx.__e2eModals = [];
      wx.__e2eOriginalShowModal = wx.showModal;
      wx.showModal = function captureModal(options) {
        wx.__e2eModals.push({ title: options.title || '', content: options.content || '' });
        if (options.success) options.success({ confirm: false, cancel: true });
      };
    });
    await flow.tapText('查看公开条件', { exact: true });
    const modal = await flow.mp.evaluate(() => (wx.__e2eModals || []).slice(-1)[0] || null);
    await flow.assert(modal && modal.title === '暂时不能公开', '点击公开条件显示原因弹窗', modal);
    await flow.assert(modal.content.includes('脱敏与内容机审'), '弹窗说明未完成的检查', modal.content);
    s = (await flow.state()).pageData;
    await flow.assert(s.item.status === 'draft' && !s.published, '取消后案例仍为草稿');
    console.log('CASE_PRIVACY_FEEDBACK_OK', JSON.stringify({ blockText: s.privacyBlockText, modal, status: s.item.status }));
  } finally {
    await flow.mp.evaluate(() => {
      if (wx.__e2eOriginalShowModal) wx.showModal = wx.__e2eOriginalShowModal;
      delete wx.__e2eOriginalShowModal;
    }).catch(() => {});
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
