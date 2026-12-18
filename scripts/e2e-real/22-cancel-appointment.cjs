const { RealFlow, sleep } = require('./driver.cjs');
const PLATE = '浙A·Q0122';

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch('/pages/appointment/index');
    await flow.waitRoute('pages/appointment/index');
    await flow.waitFor(async () => !(await flow.state()).pageData.loading, { timeout: 20000 }).catch(() => {});
    await flow.tapText('新建预约', { exact: true });
    await flow.inputByDataField('plate', PLATE);
    await flow.inputByDataField('ownerName', '取消测试车主');
    await flow.inputByDataField('request', '自动化异常分支：稍后取消', { textarea: true });
    await flow.screenshot('150-appointment-cancel-create');
    await flow.tapText('保存预约', { exact: true });
    let s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.appointments.some((item) => item.plate === PLATE && item.status === 'booked') ? cur : null;
    }, { timeout: 30000, label: '新预约已保存' });
    const appointment = s.appointments.find((item) => item.plate === PLATE && item.status === 'booked');
    await flow.assert(!!appointment, '待取消预约存在');

    await flow.mp.evaluate(() => {
      wx.__e2eModals = [];
      wx.__e2eOriginalShowModal = wx.showModal;
      wx.showModal = function capture(options) {
        wx.__e2eModals.push({ title: options.title, content: options.content, confirmText: options.confirmText });
        if (options.success) options.success({ confirm: true, cancel: false });
      };
    });
    const page = await flow.page();
    let card = null;
    for (const candidate of await page.$$('.appointment-item')) {
      if ((await candidate.text()).includes(PLATE)) { card = candidate; break; }
    }
    await flow.assert(!!card, '找到预约卡片');
    const cancelButton = await card.$('.appointment-item__actions .btn--ghost');
    await cancelButton.tap();
    s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      const item = cur.appointments.find((entry) => entry.id === appointment.id);
      return item && item.status === 'cancelled' ? cur : null;
    }, { timeout: 30000, label: '预约取消完成' });
    const cancelled = s.appointments.find((item) => item.id === appointment.id);
    await flow.assert(cancelled.statusText === '已取消', '列表显示已取消', cancelled);
    await flow.screenshot('151-appointment-cancelled');
    console.log('APPOINTMENT_CANCEL_OK', JSON.stringify({ id: appointment.id, status: cancelled.status, statusText: cancelled.statusText }));
  } finally {
    await flow.mp.evaluate(() => {
      if (wx.__e2eOriginalShowModal) wx.showModal = wx.__e2eOriginalShowModal;
      delete wx.__e2eOriginalShowModal;
    }).catch(() => {});
    flow.disconnect();
  }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
