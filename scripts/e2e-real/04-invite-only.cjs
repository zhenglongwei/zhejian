const { RealFlow, sleep } = require('./driver.cjs');
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.ensureTestStore();
    await flow.mp.navigateTo('/pages/employees/index');
    await flow.waitRoute('pages/employees/index');
    await flow.waitFor(async () => (await flow.state()).pageData.employees.some(x => x.name === '测试技师'), { label: '员工列表' });
    const page = await flow.page();
    const cards = await page.$$('.employee-card');
    let tapped = false;
    for (const card of cards) {
      if (!(await card.text()).includes('测试技师')) continue;
      for (const action of await card.$$('.employee-action')) {
        if ((await action.text()).includes('绑定微信')) {
          await action.tap();
          tapped = true;
          console.log('INVITE_CONFIRM_CLICKED');
          break;
        }
      }
      break;
    }
    if (!tapped) {
      // 已绑定微信的员工卡片不显示「绑定微信」，直接调起生成弹窗。
      await page.evaluate(() => {
        const p = getCurrentPages().slice(-1)[0];
        const emp = p.data.employees.find((x) => x.name === '测试技师');
        if (emp) p.openInvite(emp);
      });
      console.log('INVITE_DIRECT_OPENED');
    }
    await sleep(3000);
    await flow.screenshot('20-invite-native-confirm');
    console.log('READY_FOR_DESKTOP_CONFIRM');
    for (let i = 0; i < 90; i += 1) {
      const state = await flow.state();
      if (state.pageData.invite) {
        console.log('INVITE_CREATED', JSON.stringify(state.pageData.invite));
        await flow.screenshot('21-invite-created');
        break;
      }
      await sleep(1000);
    }
  } finally {
    flow.disconnect();
  }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
