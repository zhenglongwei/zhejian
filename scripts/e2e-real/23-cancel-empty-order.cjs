const { RealFlow, sleep } = require('./driver.cjs');
const ORDER_ID = process.env.TEST_CANCEL_ORDER_ID || 'o_2de1d62e-2eae-4ee5-863b-2a1b67af1d40';
const REASON = '自动化异常分支：车主暂时不修，取消空预检单';

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/order/detail/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/order/detail/index');
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order && !cur.loading ? cur : null;
    }, { timeout: 30000, label: '空预检工单加载' });
    if (s.order.cancelledAt) {
      console.log('ORDER_ALREADY_CANCELLED');
      return;
    }
    await flow.assert(!s.order.precheckCompletedAt && !s.order.mainQuote, '目标确认为未报价空预检单');
    await flow.screenshot('152-order-before-cancel');
    await flow.tapText('放弃 / 结束', { exact: true });
    await flow.waitFor(async () => (await flow.state()).pageData.showEnd, { label: '结束面板展开' });
    await flow.tapText('直接结束', { exact: true });
    s = await flow.state();
    await flow.assert((s.pageData.formErrors || []).some((item) => item.key === 'endReason'), '空结束原因被拦截');
    await flow.screenshot('153-order-cancel-reason-validation');

    await flow.inputSelector('.end-sheet textarea', REASON);
    await flow.mp.evaluate(() => {
      wx.__e2eModals = [];
      wx.__e2eOriginalShowModal = wx.showModal;
      wx.showModal = function capture(options) {
        wx.__e2eModals.push({ title: options.title, content: options.content, confirmText: options.confirmText });
        if (options.success) options.success({ confirm: true, cancel: false });
      };
    });
    await flow.tapText('直接结束', { exact: true });
    s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.order && cur.order.cancelledAt ? cur : null;
    }, { timeout: 30000, interval: 700, label: '工单结束完成' });
    await flow.assert(s.order.cancelReason === REASON, '结束原因完整保存', s.order.cancelReason);
    await flow.assert(s.order.workflowStatus === 'ended', '工单状态为已结束', s.order.workflowStatus);
    await flow.assert(!s.workflowActions.some((action) => action.key === 'inspect'), '结束后不再提供继续预检');
    const endEvent = (s.order.timeline || []).some((item) => String(item.text).includes('工单结束'));
    await flow.assert(endEvent, '时间轴保留结束事件', s.order.timeline);
    await flow.screenshot('154-order-cancelled');
    console.log('ORDER_CANCEL_OK', JSON.stringify({ id: ORDER_ID, status: s.order.workflowStatus, reason: s.order.cancelReason, timelineCount: s.order.timeline.length }));
  } finally {
    await flow.mp.evaluate(() => {
      if (wx.__e2eOriginalShowModal) wx.showModal = wx.__e2eOriginalShowModal;
      delete wx.__e2eOriginalShowModal;
    }).catch(() => {});
    flow.disconnect();
  }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
