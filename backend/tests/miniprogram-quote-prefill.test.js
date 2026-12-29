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

function installWx(overrides = {}) {
  const store = new Map();
  const calls = { toasts: [], navigations: [], modals: [] };
  global.wx = {
    getStorageSync: (key) => (store.has(key) ? store.get(key) : ''),
    setStorageSync: (key, value) => store.set(key, value),
    removeStorageSync: (key) => store.delete(key),
    showToast: (options) => calls.toasts.push(options),
    showModal: (options) => calls.modals.push(options),
    showLoading() {},
    hideLoading() {},
    navigateTo: (options) => calls.navigations.push(options),
    redirectTo: (options) => calls.navigations.push(options),
    navigateBack: () => calls.navigations.push({ navigateBack: true }),
    setClipboardData() {},
    ...overrides
  };
  calls.store = store;
  return calls;
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function precheckOrder(patch = {}) {
  return {
    id: 'o_prefill',
    updatedAt: '2026-12-17T00:00:00Z',
    photos: [],
    findings: [],
    inspectionItems: [],
    mainQuote: null,
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: [],
    ...patch
  };
}

function withOrder(order) {
  const api = require('../../services/api');
  const original = api.getOrder;
  api.getOrder = () => Promise.resolve(order);
  return () => { api.getOrder = original; };
}

test('报价页不再自动平铺预检异常项，由店员手动点「带出检测发现」或手工加行', async () => {
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const restore = withOrder(precheckOrder({
    inspectionItems: [
      { id: 'i_now', name: '右前刹车片', result: 'abnormal', handling: 'now', note: '厚度不足', photoId: '' },
      { id: 'i_suggest', name: '空调滤芯', result: 'abnormal', handling: 'suggest', note: '偏脏', photoId: '' },
      { id: 'i_observe', name: '轮胎花纹', result: 'abnormal', handling: 'observe', note: '接近极限', photoId: '' },
      { id: 'i_legacy', name: '旧数据异常项', result: '', state: 'watch', handling: '', note: '', photoId: '' },
      { id: 'i_normal', name: '发动机舱', result: 'normal', handling: '', note: '', photoId: '' },
      { id: 'i_na', name: '备胎', result: 'na', handling: '', note: '无备胎', photoId: '' },
      { id: 'i_unchecked', name: '底盘', result: 'unchecked', handling: '', note: '', photoId: '' }
    ]
  }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_prefill' });
    await flush();
    assert.deepEqual(page.data.lines, [], '可编辑新主报价进页为空，不自动铺异常项');
    assert.equal(page.data.missingFindingsCount, 4, '正常/不适用/未检查不计入可带出发现');
    assert.match(page.data.linesEmptyHint, /带出检测发现/);

    page.useFindings();
    assert.deepEqual(
      page.data.lines.map((line) => line.name),
      ['右前刹车片', '空调滤芯', '轮胎花纹', '旧数据异常项']
    );
    assert.equal(page.data.lines[0].note, '厚度不足');
    assert.equal(page.data.missingFindingsCount, 0);
  } finally {
    restore();
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('预检只有正常/不适用项时可带出发现为 0，初始清单为空', async () => {
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const restore = withOrder(precheckOrder({
    inspectionItems: [
      { id: 'i_normal', name: '发动机舱', result: 'normal', handling: '', note: '', photoId: '' },
      { id: 'i_na', name: '备胎', result: 'na', handling: '', note: '无备胎', photoId: '' }
    ]
  }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_prefill' });
    await flush();
    assert.equal(page.data.lines.length, 0);
    assert.equal(page.data.missingFindingsCount, 0);
    assert.match(page.data.linesEmptyHint, /暂无可报价的维修项目/);
    assert.equal(page.data.totalText, '¥0');
  } finally {
    restore();
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('没有检测数据时提示手动添加，删除最后一行后保持为空', async () => {
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const restore = withOrder(precheckOrder());
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_prefill' });
    await flush();
    assert.equal(page.data.lines.length, 0);
    assert.match(page.data.linesEmptyHint, /暂无检测结果/);

    page.addLine();
    assert.equal(page.data.lines.length, 1);
    page.removeLine({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines.length, 0);
  } finally {
    restore();
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('恢复本机草稿时丢弃完全空白的行', async () => {
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const { draftKey, VERSION } = require('../../utils/order-draft');
  const storage = require('../../utils/storage');
  storage.set(draftKey('o_prefill', 'quote'), {
    version: VERSION,
    savedAt: Date.now(),
    serverUpdatedAt: '2026-12-17T00:00:00Z',
    payload: {
      lines: [
        { key: 'l_blank', name: '', qty: 1, price: 0, priceText: '', note: '', photoId: '', supplyType: '', partBrand: '', partModel: '', feeSplitEnabled: false },
        { key: 'l_filled', name: '更换刹车片', qty: 1, price: 18000, priceText: '180.00', note: '', photoId: '', supplyType: 'service', partBrand: '', partModel: '', feeSplitEnabled: false }
      ]
    }
  });
  const restore = withOrder(precheckOrder({
    inspectionItems: [{ id: 'i_now', name: '右前刹车片', result: 'abnormal', handling: 'now', note: '厚度不足', photoId: '' }]
  }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_prefill' });
    await flush();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换刹车片']);
  } finally {
    restore();
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('报价页列出本次未检查项目，发送前先看清哪些没查', async () => {
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const restore = withOrder(precheckOrder({
    inspectionItems: [
      { id: 'i1', name: '右前刹车片', result: 'abnormal', handling: 'now', note: '厚度不足' },
      { id: 'i2', name: '底盘管路', result: '', handling: '', note: '' },
      { id: 'i3', name: '后备箱随车工具', result: 'unchecked', handling: '', note: '车主不在场，未开后备箱' }
    ]
  }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_prefill' });
    await flush();
    const names = page.data.uncheckedItems.map((item) => item.name);
    const reasonOf = (name) => (page.data.uncheckedItems.find((item) => item.name === name) || {}).reason;
    // 必检项没记录的要列出来；明确记未检的带原因；清单外新增项也如实列出。
    assert.ok(names.includes('远近光'));
    assert.equal(reasonOf('远近光'), '本次未检查');
    assert.ok(names.includes('后备箱随车工具'));
    assert.equal(reasonOf('后备箱随车工具'), '车主不在场，未开后备箱');
    assert.ok(names.includes('底盘管路'));
    // 记过结论的项不混进未检查清单。
    assert.ok(!names.includes('右前刹车片'));
    assert.equal(page.data.uncheckedExpanded, false);
    page.toggleUnchecked();
    assert.equal(page.data.uncheckedExpanded, true);
  } finally {
    restore();
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});
