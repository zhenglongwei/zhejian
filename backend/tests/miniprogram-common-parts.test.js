const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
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

test('常用配件一键带出品牌与型号：名称为空时一并带出，已有名称不覆盖，只读报价不响应', () => {
  global.wx = {
    showToast() {},
    showLoading() {},
    hideLoading() {},
    getStorageSync() { return ''; },
    setStorageSync() {},
    removeStorageSync() {},
    createSelectorQuery() {
      const query = {
        in() { return this; },
        select() { return this; },
        selectViewport() { return this; },
        boundingClientRect() { return this; },
        scrollOffset() { return this; },
        exec(callback) { callback([{ top: 0 }, { scrollTop: 0 }]); }
      };
      return query;
    },
    pageScrollTo() {}
  };
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['advisor'] }, store: { id: 's_001' }, env: 'api', authMode: 'mock' }
  });
  try {
    const page = loadPage('pages/quote/edit/index.js');
    page.setData({
      readOnly: false,
      lines: [
        { key: 'l1', name: '', supplyType: 'parts', partBrand: '', partModel: '' },
        { key: 'l2', name: '更换机油滤芯', supplyType: 'parts', partBrand: '', partModel: '' }
      ],
      recentParts: [
        { id: '博世｜0986AB1234', name: '前刹车片', partBrand: '博世', partModel: '0986AB1234' },
        { id: '曼牌｜W712', name: '机油滤芯', partBrand: '曼牌', partModel: 'W712' }
      ],
      fieldErrors: { line_l1_partBrand: '请填写配件品牌', line_l1_partModel: '请填写型号' }
    });

    page.applyRecentPart({ currentTarget: { dataset: { index: 0, recentIndex: 0 } } });
    assert.equal(page.data.lines[0].partBrand, '博世');
    assert.equal(page.data.lines[0].partModel, '0986AB1234');
    assert.equal(page.data.lines[0].name, '前刹车片', '名称为空时一并带出');
    assert.equal(page.data.fieldErrors.line_l1_partBrand, '', '带出后清除品牌缺失提示');
    assert.equal(page.data.fieldErrors.line_l1_partModel, '');

    page.applyRecentPart({ currentTarget: { dataset: { index: 1, recentIndex: 1 } } });
    assert.equal(page.data.lines[1].partBrand, '曼牌');
    assert.equal(page.data.lines[1].partModel, 'W712');
    assert.equal(page.data.lines[1].name, '更换机油滤芯', '已有名称不覆盖');

    page.setData({ readOnly: true });
    page.applyRecentPart({ currentTarget: { dataset: { index: 0, recentIndex: 1 } } });
    assert.equal(page.data.lines[0].partBrand, '博世', '只读报价不响应');

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
    assert.match(wxml, /常用配件/);
    assert.match(wxml, /bindtap="applyRecentPart"/);
  } finally {
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

function stubRuntime(store) {
  global.wx = {
    showToast() {},
    showLoading() {},
    hideLoading() {},
    showModal() {},
    getStorageSync: (key) => (key in store ? store[key] : ''),
    setStorageSync: (key, value) => { store[key] = value; },
    removeStorageSync: (key) => { delete store[key]; },
    createSelectorQuery() {
      const query = {
        in() { return this; },
        select() { return this; },
        selectViewport() { return this; },
        boundingClientRect() { return this; },
        scrollOffset() { return this; },
        exec(callback) { callback([{ top: 0 }, { scrollTop: 0 }]); }
      };
      return query;
    },
    pageScrollTo() {}
  };
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['advisor'] }, store: { id: 's_001' }, env: 'api', authMode: 'mock' }
  });
  return store;
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function orderStub() {
  return {
    id: 'o_parts', updatedAt: '2026-12-18T00:00:00Z', photos: [], findings: [], inspectionItems: [],
    mainQuote: null, quotes: [], supplements: [], diagnosticAuthorizations: []
  };
}

test('常用配件以门店级为准：加载成功用门店列表，接口失败保留本机兜底', async () => {
  const api = require('../../services/api');
  const originalGet = api.getOrder;
  const originalTerms = api.getRecentFeeTerms;
  const originalParts = api.getCommonParts;
  api.getOrder = () => Promise.resolve(orderStub());
  api.getRecentFeeTerms = () => Promise.resolve({ terms: [] });
  try {
    stubRuntime({
      'zj:quote_recent_parts': [{ name: '本机项目', partBrand: '本机品牌', partModel: '本机型号' }]
    });
    api.getCommonParts = () => Promise.resolve({
      parts: [
        { id: 'sp_1', name: '前刹车片', partBrand: '博世', partModel: '0986AB1234' },
        { id: '', name: '脏数据', partBrand: '无编号', partModel: 'X' }
      ]
    });

    let page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_parts' });
    await flush();
    assert.deepEqual(page.data.recentParts, [
      { id: 'sp_1', name: '前刹车片', partBrand: '博世', partModel: '0986AB1234' }
    ], '门店列表覆盖本机列表，缺编号的条目不展示');

    api.getCommonParts = () => Promise.reject(new Error('网络异常'));
    page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_parts' });
    await flush();
    assert.deepEqual(page.data.recentParts.map((part) => part.partBrand), ['本机品牌'], '接口失败时保留本机兜底');
    assert.equal(page.data.orderId, 'o_parts');
  } finally {
    api.getOrder = originalGet;
    api.getRecentFeeTerms = originalTerms;
    api.getCommonParts = originalParts;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});
