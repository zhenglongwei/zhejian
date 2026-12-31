const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const API_PATH = path.join(ROOT, 'services/api.js');
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-31T02:00:00.000Z');

function applyPatch(patch) {
  Object.keys(patch).forEach((key) => {
    const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
    let target = this.data;
    for (let i = 0; i < parts.length - 1; i += 1) {
      target[parts[i]] = target[parts[i]] || {};
      target = target[parts[i]];
    }
    target[parts[parts.length - 1]] = patch[key];
  });
}

function makeWx() {
  const calls = { toasts: [], navigations: [], payments: [] };
  global.wx = {
    showToast(options) { calls.toasts.push(options); },
    showModal() {},
    navigateTo(options) { calls.navigations.push(options.url); },
    switchTab() {},
    requestPayment(options) {
      calls.payments.push(options);
      if (global.__paymentOutcome === 'fail') {
        if (options.fail) options.fail({ errMsg: 'requestPayment:fail cancel' });
      } else if (options.success) {
        options.success({});
      }
    },
    showLoading() {},
    hideLoading() {}
  };
  return calls;
}

function allowPermissions(roles = ['owner']) {
  const app = {
    globalData: {
      user: { id: 'u1', name: '王老板', roles, role: roles[0] },
      store: { id: 's1', name: '临平示范店', subscription: null },
      stores: [],
      authState: 'bound',
      authMode: 'jwt',
      env: 'api',
      envName: 'production',
      envLabel: '正式环境',
      dataScope: ''
    },
    setStore(store) { this.globalData.store = store; }
  };
  global.getApp = () => app;
  global.getCurrentPages = () => [];
  return app;
}

function withApiStub(stub, fn) {
  const resolved = require.resolve(API_PATH);
  const original = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: stub };
  const cleanup = () => {
    if (original) require.cache[resolved] = original;
    else delete require.cache[resolved];
  };
  return Promise.resolve().then(fn).finally(cleanup);
}

function loadPage(relativePath) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    applyPatch.call(this, patch);
    if (callback) callback();
  };
  return page;
}

function loadComponent(relativePath) {
  let definition;
  global.Component = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  require(file);
  return definition;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function sub(state, extra = {}) {
  const base = {
    state,
    allowed: state !== 'expired',
    trialEndsAt: new Date(NOW.getTime() + 5 * DAY).toISOString(),
    paidThroughAt: null,
    periodEndsAt: new Date(NOW.getTime() + 5 * DAY).toISOString(),
    graceEndsAt: new Date(NOW.getTime() + 12 * DAY).toISOString(),
    daysLeft: 5,
    rules: { trialDays: 7, graceDays: 7 }
  };
  return Object.assign(base, extra);
}

const PLANS = [
  { key: 'monthly', name: '月付', amount: 9900, days: 30, priceText: '99元/月', periodText: '30天' },
  { key: 'yearly', name: '年付', amount: 99900, days: 365, priceText: '999元/年', periodText: '365天' }
];

test('订阅展示换算：四种状态的徽标、文案与是否允许开单', () => {
  const { subscriptionSummary } = require('../../utils/subscription-view');
  const trial = subscriptionSummary(sub('trial'));
  assert.equal(trial.badge, '试用 5天');
  assert.equal(trial.tone, 'trial');
  assert.equal(trial.allowed, true);
  assert.match(trial.detail, /试用至/);

  const active = subscriptionSummary(sub('active', {
    paidThroughAt: new Date(NOW.getTime() + 300 * DAY).toISOString(),
    daysLeft: 300
  }));
  assert.equal(active.badge, '', '使用中不打扰，不展示徽标');
  assert.equal(active.tone, 'active');
  assert.match(active.detail, /有效期至/);

  const grace = subscriptionSummary(sub('grace', { daysLeft: 2 }));
  assert.equal(grace.badge, '宽限期 2天');
  assert.equal(grace.tone, 'grace');
  assert.equal(grace.allowed, true);

  const expired = subscriptionSummary(sub('expired', { daysLeft: 0 }));
  assert.equal(expired.badge, '已到期');
  assert.equal(expired.tone, 'expired');
  assert.equal(expired.allowed, false);
  assert.equal(expired.expired, true);

  assert.equal(subscriptionSummary(null).present, false);
});

test('门店套餐页已注册，api 提供订阅方法，AI 对话框已接入到期字段', () => {
  const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  assert.ok(appJson.pages.includes('pages/subscription/index'));
  const apiSource = fs.readFileSync(API_PATH, 'utf8');
  assert.match(apiSource, /function getSubscription\(/);
  assert.match(apiSource, /function createSubscriptionOrder\(/);
  assert.match(apiSource, /function syncSubscriptionOrder\(/);
  assert.match(apiSource, /\/merchant\/subscription\/orders/);
  const chatWxml = fs.readFileSync(path.join(ROOT, 'components/agent-chat/index.wxml'), 'utf8');
  assert.match(chatWxml, /subscriptionExpired/);
  const workbenchWxml = fs.readFileSync(path.join(ROOT, 'pages/workbench/index.wxml'), 'utf8');
  assert.match(workbenchWxml, /wb-subpill/);
  assert.match(workbenchWxml, /wb-intake--locked/);
});

test('套餐页：在线开通开放后显示两档套餐，切换套餐并完成开通', async () => {
  const calls = makeWx();
  const app = allowPermissions(['owner']);
  let current = sub('trial');
  const orders = [];
  const stub = {
    getSubscription: async () => ({
      subscription: current,
      plans: PLANS,
      payable: true,
      orders: orders.slice()
    }),
    createSubscriptionOrder: async (plan) => ({
      orderId: 'so_1',
      plan,
      payParams: { timeStamp: '1', nonceStr: 'n', package: 'prepay_id=wx1', signType: 'RSA', paySign: 'sig' }
    }),
    syncSubscriptionOrder: async () => {
      current = sub('active', { paidThroughAt: new Date(NOW.getTime() + 30 * DAY).toISOString(), daysLeft: 30 });
      orders.unshift({ id: 'so_1', plan: 'monthly', planName: '月付', amount: 9900, channel: 'wechat', status: 'paid', paidAt: NOW.toISOString() });
      return { order: { id: 'so_1', status: 'paid' }, subscription: current };
    }
  };
  await withApiStub(stub, async () => {
    const page = loadPage('pages/subscription/index.js');
    page.onShow();
    await flush();
    assert.equal(page.data.loading, false);
    assert.equal(page.data.stateLabel, '试用中');
    assert.equal(page.data.headline, '试用剩 5 天');
    assert.equal(page.data.stateTone, 'trial');
    assert.equal(page.data.canManageStore, true);
    assert.equal(page.data.plans.length, 2);
    assert.equal(page.data.selectedPlan, 'yearly');
    assert.equal(page.data.plans.find((plan) => plan.key === 'yearly').selected, true);

    page.selectPlan({ currentTarget: { dataset: { key: 'monthly' } } });
    assert.equal(page.data.selectedPlan, 'monthly');

    page.pay();
    await flush();
    await flush();
    await flush();
    assert.equal(calls.payments.length, 1);
    assert.equal(calls.payments[0].package, 'prepay_id=wx1');
    assert.equal(page.data.stateLabel, '使用中');
    assert.match(page.data.headline, /有效期至/);
    assert.equal(page.data.orders.length, 1);
    assert.equal(page.data.orders[0].channelText, '在线开通');
    assert.equal(app.globalData.store.subscription.state, 'active', '开通后会话里的门店订阅同步刷新');
  });
});

test('套餐页：未开在线开通时只显示状态与开通记录，全端不出现购买入口和线下开通文案', async () => {
  const calls = makeWx();
  allowPermissions(['owner']);
  let createCalls = 0;
  const stub = {
    getSubscription: async () => ({
      subscription: sub('grace', { daysLeft: 3 }),
      plans: PLANS,
      payable: false,
      orders: [
        { id: 'so_off', plan: 'monthly', planName: '月付', amount: 9900, channel: 'offline', status: 'paid', paidAt: NOW.toISOString() }
      ]
    }),
    createSubscriptionOrder: async () => { createCalls += 1; throw new Error('不应调用'); },
    syncSubscriptionOrder: async () => { throw new Error('不应调用'); }
  };
  await withApiStub(stub, async () => {
    const page = loadPage('pages/subscription/index.js');
    page.onShow();
    await flush();
    assert.equal(page.data.stateLabel, '宽限期');
    assert.equal(page.data.headline, '宽限期剩 3 天');
    assert.equal(page.data.payable, false);
    assert.equal(page.data.plans.length, 0, '未开在线开通时不下发可选套餐');
    assert.equal(page.data.offlineContact, undefined);
    assert.equal(page.data.orders.length, 1);
    assert.equal(page.data.orders[0].channelText, '线下开通');

    page.selectPlan({ currentTarget: { dataset: { key: 'monthly' } } });
    page.pay();
    await flush();
    assert.equal(createCalls, 0, '未开在线开通时点支付不请求下单');
    assert.equal(calls.payments.length, 0);

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/subscription/index.wxml'), 'utf8');
    assert.match(wxml, /wx:if="\{\{payable\}\}"/);
    assert.doesNotMatch(wxml, /线下开通/);
    assert.doesNotMatch(wxml, /付款后开通/);
    assert.doesNotMatch(wxml, /offlineContact/);
    assert.doesNotMatch(wxml, /联系辙见/);
    const apiSource = fs.readFileSync(API_PATH, 'utf8');
    assert.doesNotMatch(apiSource, /offlineContact/);
  });
});

test('工作台：到期徽标、到期拦新开单并引导到套餐页；试用期正常开单', async () => {
  const calls = makeWx();
  allowPermissions(['owner']);
  let current = sub('expired', { daysLeft: 0 });
  const stub = {
    listTodo: async () => ({ items: [] }),
    getOverview: async () => ({ activeCount: 0, doneToday: 0, counts: {} }),
    listAppointments: async () => ({ appointments: [] }),
    getSubscription: async () => ({ subscription: current, plans: PLANS, payable: false, orders: [] })
  };
  await withApiStub(stub, async () => {
    const page = loadPage('pages/workbench/index.js');
    page.onShow();
    await flush();
    await flush();
    assert.equal(page.data.subState, 'expired');
    assert.equal(page.data.subBadge, '已到期');
    assert.equal(page.data.subTone, 'expired');

    page.goNewOrder();
    assert.deepEqual(calls.navigations, ['/pages/subscription/index']);
    assert.ok(calls.toasts.some((item) => /已到期/.test(item.title)));

    // 试用期内照常进入新建工单
    calls.navigations.length = 0;
    current = sub('trial');
    page.refresh();
    await flush();
    await flush();
    assert.equal(page.data.subState, 'trial');
    assert.equal(page.data.subBadge, '试用 5天');
    page.goNewOrder();
    assert.deepEqual(calls.navigations, ['/pages/order/detail/index?id=new']);
  });
});

test('「我的」页：展示套餐入口与状态徽标，点进套餐页', async () => {
  const calls = makeWx();
  allowPermissions(['owner']);
  const stub = {
    getSubscription: async () => ({ subscription: sub('trial'), plans: PLANS, payable: false, orders: [] })
  };
  await withApiStub(stub, async () => {
    const page = loadPage('pages/mine/index.js');
    page.onShow();
    await flush();
    assert.equal(page.data.subTitle, '门店套餐');
    assert.equal(page.data.subBadge, '试用 5天');
    assert.match(page.data.subDetail, /试用至/);
    page.goSubscription();
    assert.deepEqual(calls.navigations, ['/pages/subscription/index']);
  });
});

test('AI 对话框：到期回执置灰，点击发送不再请求并跳套餐页', async () => {
  const calls = makeWx();
  allowPermissions(['owner']);
  await withApiStub({}, async () => {
    const definition = loadComponent('components/agent-chat/index.js');
    const instance = Object.assign({}, definition.methods);
    instance.data = JSON.parse(JSON.stringify(definition.data));
    instance.data.messages = [{ id: 'm1', role: 'ai', status: 'sending', text: '' }];
    instance.setData = function setData(patch) { applyPatch.call(this, patch); };

    instance.finishMessage('m1', {
      aiUsed: false,
      subscriptionExpired: true,
      notice: '门店服务已到期，续费后可继续使用 AI 助手'
    }, 'precheck');
    assert.equal(instance.data.subscriptionExpired, true);
    assert.equal(instance.data.messages[0].status, 'error');
    assert.match(instance.data.messages[0].text, /到期/);

    instance.data.sending = false;
    instance.data.text = '帮我看看';
    instance.send();
    assert.equal(calls.payments.length, 0);
    assert.ok(calls.toasts.some((item) => /到期/.test(item.title)));
    assert.deepEqual(calls.navigations, ['/pages/subscription/index']);
  });
});
