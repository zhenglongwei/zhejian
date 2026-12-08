/* 只读页面截图与交互抽查：不提交报价、结算、交车或员工变更。 */
const automator = require('C:/Users/longwei/node_modules/miniprogram-automator/out/index.js');
const assert = require('node:assert/strict');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ORDER_ID = 'o_002';
const shots = 'C:/Users/longwei/AppData/Local/Temp';

async function openAsTechnician(miniProgram, url) {
  await miniProgram.reLaunch(url);
  await sleep(1800);
  await miniProgram.evaluate(() => {
    const app = getApp();
    Object.assign(app.globalData, {
      env: 'api', authMode: 'mock', environmentBlocked: false,
      apiBase: 'http://127.0.0.1:3000/api/v1',
      store: { id: 's_001', name: '本地测试店' }
    });
    app.setUser({ id: 'u_tech_demo', name: '演示师傅', role: 'technician', roles: ['technician'] });
    const page = getCurrentPages().slice(-1)[0];
    if (page && typeof page.onShow === 'function') page.onShow();
  });
  await sleep(1200);
}

(async () => {
  const miniProgram = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420' });
  try {
    await openAsTechnician(miniProgram, `/pages/quote/edit/index?id=${ORDER_ID}`);
    const quote = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { readOnly: p.data.readOnly, canWrite: p.data.canWrite, canAuthorize: p.data.canAuthorize, order: !!p.data.order };
    });
    assert.deepEqual(quote, { readOnly: true, canWrite: false, canAuthorize: false, order: true });
    await miniProgram.screenshot({ path: `${shots}/rbac-quote-tech.png` });
    console.log('PASS  师傅报价页只读', quote);

    await openAsTechnician(miniProgram, `/pages/confirm/index?id=${ORDER_ID}`);
    const confirm = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { canConfirm: p.data.canConfirm, order: !!p.data.order };
    });
    assert.equal(confirm.canConfirm, false);
    assert.equal(confirm.order, true);
    await miniProgram.screenshot({ path: `${shots}/rbac-confirm-tech.png` });
    console.log('PASS  师傅确认页只读', confirm);

    await openAsTechnician(miniProgram, `/pages/settlement/index?id=${ORDER_ID}`);
    const settlement = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { canSettle: p.data.canSettle, order: !!p.data.order };
    });
    assert.equal(settlement.canSettle, false);
    assert.equal(settlement.order, true);
    await miniProgram.screenshot({ path: `${shots}/rbac-settlement-tech.png` });
    console.log('PASS  师傅结算页只读', settlement);

    await openAsTechnician(miniProgram, `/pages/handover/index?id=${ORDER_ID}`);
    const handover = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      let toast = '';
      wx.showToast = (options) => { toast = options.title; };
      p.submit();
      return { canHandover: p.data.canHandover, toast };
    });
    assert.equal(handover.canHandover, true);
    assert.match(handover.toast, /清洁|结算/);
    // 权限校验通过后进入原有业务校验；保持清洁/结算未勾选，不会发起诉求。
    console.log('PASS  师傅交车权限保留（未提交）', handover);

    await openAsTechnician(miniProgram, '/pages/employees/index');
    const denied = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      p.openCreate();
      return { hasAccess: p.data.hasAccess, showEditor: p.data.showEditor };
    });
    assert.deepEqual(denied, { hasAccess: false, showEditor: false });
    await miniProgram.screenshot({ path: `${shots}/rbac-employees-denied.png` });
    console.log('PASS  员工管理拒绝且不能打开新增层', denied);

    console.log('RBAC_VISUAL_OK');
  } finally {
    await miniProgram.disconnect();
  }
})().catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});
