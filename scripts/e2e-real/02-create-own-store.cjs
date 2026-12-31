/* 阶段 1：我的 → 切换/创建门店 → 创建新门店。全部通过可见元素真实点击和输入。 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const STATE_FILE = path.join(EVIDENCE_DIR, 'flow-state.json');
const storeName = process.env.TEST_STORE_NAME || `自动化测试专属店-${new Date().toISOString().slice(0, 10)}`;
const storeAddress = process.env.TEST_STORE_ADDRESS || '浙江省杭州市临平区自动化测试路 88 号';
const ownerName = process.env.TEST_OWNER_NAME || '自动测试老板';
const phone = process.env.TEST_PHONE || '13800000000';

function save(data) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
}

(async () => {
  const flow = await RealFlow.connect();
  const result = { stage: 'create-store', storeName, startedAt: new Date().toISOString() };
  try {
    const initial = await flow.state();
    if (initial.route !== 'pages/mine/index') {
      await flow.mp.switchTab('/pages/mine/index');
      await flow.waitRoute('pages/mine/index');
    }
    await sleep(800);
    await flow.screenshot('01-mine-before-create');

    await flow.tapText('切换 / 创建门店', { exact: false });
    await flow.waitRoute('pages/stores/index');
    await flow.screenshot('02-store-list');

    const storesBefore = (await flow.state()).pageData.stores;
    result.storesBefore = storesBefore.map((x) => x.name);
    await flow.assert(!storesBefore.some((x) => x.name === storeName), '当前没有同名测试店', storesBefore);

    await flow.tapText('+ 创建新门店');
    await flow.waitRoute('pages/onboarding/index');
    await sleep(600);
    await flow.screenshot('03-register-empty');

    let state;
    // 老板姓名会带出当前账号昵称，因此初始空缺的是门店名、地址、电话。
    await flow.tapSelector('.onboarding-card button.btn--primary');
    await sleep(700);
    state = await flow.state();
    await flow.assert(state.pageData.formErrorVisible === true, '空表单显示错误面板', state.pageData.formErrors);
    const missingLabels = state.pageData.formErrors.map((x) => x.label);
    await flow.assert(JSON.stringify(missingLabels) === JSON.stringify(['门店名称', '门店地址', '联系电话']),
      '空缺资料逐项标记必填', missingLabels);
    await flow.screenshot('04-register-validation');
    await flow.tapInside('form-error-panel', '.form-error-footer');
    await sleep(400);

    await flow.inputByDataField('name', storeName);
    await flow.inputByDataField('ownerName', ownerName);
    await flow.inputByDataField('phone', phone);
    // 地址改为地图选点：桩掉微信原生选点后触发页面的选点入口，断言自动带出地址与经纬度。
    await flow.mp.evaluate((address) => {
      const page = getCurrentPages().slice(-1)[0];
      wx.chooseLocation = (options) => {
        options.success({ name: '自动化测试门店位置', address, latitude: 30.4212, longitude: 120.2983 });
        if (options.complete) options.complete();
      };
      page.chooseLocation();
    }, storeAddress);
    await sleep(300);
    state = await flow.state();
    await flow.assert(state.pageData.form.name === storeName, '门店名称已真实写入');
    await flow.assert(state.pageData.form.address === storeAddress, '门店地址已由地图选点带出');
    await flow.assert(state.pageData.form.latitude === 30.4212 && state.pageData.form.longitude === 120.2983,
      '经纬度已由地图选点带出', { latitude: state.pageData.form.latitude, longitude: state.pageData.form.longitude });
    await flow.assert(state.pageData.form.ownerName === ownerName, '老板姓名已真实写入');
    await flow.assert(state.pageData.form.phone === phone, '联系电话已真实写入');
    await flow.screenshot('05-register-filled');

    await flow.tapSelector('.onboarding-card button.btn--primary');
    await flow.waitFor(async () => {
      const s = await flow.state();
      return s.route === 'pages/workbench/index'
        || (s.route === 'pages/onboarding/index' && !!s.pageData.loginError);
    }, { timeout: 30000, label: '门店创建结果' });

    state = await flow.state();
    if (state.route !== 'pages/workbench/index') {
      result.loginError = state.pageData.loginError;
      await flow.screenshot('06-register-submit-error');
      throw new Error(`创建门店未进入工作台：${state.pageData.loginError || state.route}`);
    }
    await sleep(1500);
    state = await flow.state();
    await flow.assert(state.store.name === storeName, '已进入新测试店', state.store);
    await flow.assert(Array.isArray(state.user.roles) && state.user.roles.includes('owner'), '当前账号是新店老板', state.user);
    result.store = state.store;
    result.user = state.user;
    result.storeCount = state.storeCount;
    result.status = 'passed';
    result.finishedAt = new Date().toISOString();
    save(result);
    await flow.screenshot('06-workbench-new-store');
    await flow.saveReport({ status: 'create-store-passed', result });
    console.log('CREATE_STORE_RESULT', JSON.stringify(result, null, 2));
  } catch (error) {
    result.status = 'failed';
    result.error = error && error.stack || String(error);
    try {
      result.failureState = await flow.state();
      result.failureScreenshot = await flow.screenshot('99-create-store-failure');
    } catch (screenshotError) {
      result.screenshotError = String(screenshotError);
    }
    save(result);
    await flow.saveReport({ status: 'create-store-failed', result }).catch(() => {});
    console.error('CREATE_STORE_FAILED', result.error);
    process.exitCode = 1;
  } finally {
    flow.disconnect();
  }
})();
