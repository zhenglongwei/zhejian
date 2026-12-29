const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

function loadPage(relativePath) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    Object.keys(patch).forEach((key) => {
      const parts = key.replace(/\[(\d+)]/g, '.$1').split('.');
      let target = this.data;
      for (let i = 0; i < parts.length - 1; i += 1) {
        target[parts[i]] = target[parts[i]] || {};
        target = target[parts[i]];
      }
      target[parts[parts.length - 1]] = patch[key];
    });
    if (callback) callback();
  };
  return page;
}

function installWx() {
  const store = new Map();
  const calls = { toasts: [] };
  global.wx = {
    getStorageSync: (key) => (store.has(key) ? store.get(key) : ''),
    setStorageSync: (key, value) => store.set(key, value),
    removeStorageSync: (key) => store.delete(key),
    showToast: (options) => calls.toasts.push(options),
    showModal() {},
    showLoading() {},
    hideLoading() {},
    navigateTo() {},
    redirectTo() {},
    navigateBack() {},
    setClipboardData() {}
  };
  calls.store = store;
  return calls;
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function baseOrder(patch = {}) {
  return Object.assign({
    id: 'o_maint',
    updatedAt: '2026-12-28T00:00:00Z',
    demand: '',
    photos: [],
    findings: [],
    inspectionItems: [],
    mainQuote: null,
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: []
  }, patch);
}

function withOrder(order) {
  const api = require('../../services/api');
  const original = api.getOrder;
  api.getOrder = () => Promise.resolve(order);
  return () => { api.getOrder = original; };
}

function cleanup() {
  delete global.wx;
  delete global.getApp;
  delete global.Page;
}

test('保养诉求且检查全正常：报价页给出「带出保养项目」，一键带出小保养施工行且价格留空', async () => {
  const wxCalls = installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const restore = withOrder(baseOrder({
    demand: '做个小保养，换机油',
    inspectionItems: [
      { id: 'i1', name: '机油液位与品质', result: 'normal', handling: '', note: '', photoId: '' },
      { id: 'i2', name: '制动片与制动盘厚度', result: 'normal', handling: '', note: '', photoId: '' },
      { id: 'i3', name: '轮胎磨损与胎压', result: 'na', handling: '', note: '无备胎', photoId: '' }
    ]
  }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_maint' });
    await flush();
    assert.deepEqual(page.data.lines, [], '进页不自动填入保养行，由店员点击带出');
    assert.equal(page.data.missingFindingsCount, 0);
    assert.deepEqual(page.data.maintenanceNames, ['更换机油', '更换机油滤清器']);
    assert.match(page.data.linesEmptyHint, /带出保养项目/);

    page.useMaintenance();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换机油', '更换机油滤清器']);
    assert.ok(page.data.lines.every((line) => line.price === 0 && line.priceText === ''), '金额不预填，由店员按门店价格填写');
    assert.deepEqual(page.data.maintenanceNames, [], '带出后按钮消失');

    page.useMaintenance();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换机油', '更换机油滤清器'], '重复点击不重复添加');
    assert.equal(wxCalls.toasts[0].title, '没有可带出的保养项目');

    // 店员删掉一行后只补回缺的那一项
    page.removeLine({ currentTarget: { dataset: { index: 1 } } });
    assert.deepEqual(page.data.maintenanceNames, ['更换机油滤清器']);
  } finally {
    restore();
    cleanup();
  }
});

test('大保养与诉求里点名的滤芯/火花塞生成对应施工行', async () => {
  const checks = [{ id: 'i1', name: '轮胎磨损与胎压', result: 'normal', handling: '', note: '', photoId: '' }];
  const cases = [
    ['做大保养', ['更换机油', '更换机油滤清器', '更换空气滤芯', '更换空调滤芯', '更换火花塞']],
    ['常规保养，顺便换空调滤芯和雨刮', ['更换机油', '更换机油滤清器', '更换空调滤芯', '更换雨刮片']],
    ['更换机油机滤', ['更换机油', '更换机油滤清器']]
  ];
  for (const [demand, expected] of cases) {
    installWx();
    global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
    const restore = withOrder(baseOrder({ demand, inspectionItems: checks }));
    const page = loadPage('pages/quote/edit/index.js');
    try {
      page.onLoad({ id: 'o_maint' });
      await flush();
      assert.deepEqual(page.data.maintenanceNames, expected, demand);
    } finally {
      restore();
      cleanup();
    }
  }
});

test('有异常项、非保养诉求或未做预检时不提供保养带出', async () => {
  const cases = [
    {
      label: '有异常项走带出检测发现，不管诉求里有没有保养',
      order: baseOrder({
        demand: '做保养，顺便检查刹车异响',
        inspectionItems: [{ id: 'i1', name: '右前制动片', result: 'abnormal', handling: 'now', note: '厚度不足', photoId: '' }]
      })
    },
    {
      label: '检查全正常但诉求不是保养',
      order: baseOrder({
        demand: '车身有划痕看看怎么处理',
        inspectionItems: [{ id: 'i1', name: '灯光与喇叭功能', result: 'normal', handling: '', note: '', photoId: '' }]
      })
    },
    {
      label: '还没做预检',
      order: baseOrder({ demand: '做个小保养', inspectionItems: [] })
    }
  ];
  for (const entry of cases) {
    const wxCalls = installWx();
    global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
    const restore = withOrder(entry.order);
    const page = loadPage('pages/quote/edit/index.js');
    try {
      page.onLoad({ id: 'o_maint' });
      await flush();
      assert.deepEqual(page.data.maintenanceNames, [], entry.label);
      page.useMaintenance();
      assert.equal(page.data.lines.length, 0, entry.label);
      assert.equal(wxCalls.toasts[0].title, '没有可带出的保养项目');
    } finally {
      restore();
      cleanup();
    }
  }
});

test('增项报价不提供保养带出', async () => {
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const restore = withOrder(baseOrder({
    demand: '做个小保养',
    inspectionItems: [{ id: 'i1', name: '机油液位与品质', result: 'normal', handling: '', note: '', photoId: '' }]
  }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_maint', kind: 'supplement' });
    await flush();
    assert.deepEqual(page.data.maintenanceNames, []);
  } finally {
    restore();
    cleanup();
  }
});