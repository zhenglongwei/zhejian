// 方案 A（允许多次增项）的小程序侧口径：
//   1. 最新一版增项已被车主确认 → 进入「新建增项」模式：可编辑、不复制已确认项目、提示已有已同意增项；
//   2. 带 quoteId 进入 → 「查看某一版增项」只读模式；
//   3. 草稿按「主报价 / 编辑现有增项 / 新建增项 / 查看」分开存，避免上一版内容串进新一版；
//   4. 详情页不展示作废的中间版本，已确认 / 已拒绝的增项提供「查看」入口。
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
    setClipboardData() {}
  };
  return calls;
}

function installApp() {
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
}

async function settle() {
  for (let index = 0; index < 6; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function supplementQuote(overrides = {}) {
  return Object.assign({
    id: 'q_sup1',
    kind: 'supplement',
    version: 1,
    status: 'confirmed',
    total: 26000,
    changeReason: 'E2E：拆下后发现刹车盘磨损超差，建议同步更换',
    lines: [{
      kind: 'repair',
      name: '前刹车盘更换',
      qty: 1,
      price: 26000,
      feeTerms: '',
      supplyType: 'service',
      partSource: '',
      partBrand: '',
      partModel: '',
      warranty: '',
      evidence: { note: 'E2E：增项一', photoId: 'p1' }
    }]
  }, overrides);
}

function order(patch = {}) {
  return Object.assign({
    id: 'o_sup',
    plate: '浙A·S1A09',
    model: '测试车型',
    updatedAt: '2026-12-20T00:00:00Z',
    workflowStatus: 'repairing',
    stage: 'repair',
    photos: [{ id: 'p1', caption: '过程照', captionStatus: 'confirmed', url: 'https://img/p1.jpg' }],
    findings: [],
    inspectionItems: [],
    mainQuote: {
      id: 'q_main',
      kind: 'main',
      status: 'confirmed',
      total: 38000,
      lines: [{ kind: 'repair', name: '右前翼子板补漆', qty: 1, price: 38000 }]
    },
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: [],
    teardown: { items: [] }
  }, patch);
}

function withApi(orderData) {
  const api = require('../../services/api');
  const original = {
    getOrder: api.getOrder,
    getRecentFeeTerms: api.getRecentFeeTerms,
    getCommonParts: api.getCommonParts,
    getQuoteDraft: api.getQuoteDraft
  };
  const calls = { getDraft: 0 };
  api.getOrder = () => Promise.resolve(orderData);
  api.getRecentFeeTerms = () => Promise.resolve({ terms: [] });
  api.getCommonParts = () => Promise.resolve({ parts: [] });
  api.getQuoteDraft = () => {
    calls.getDraft += 1;
    return Promise.resolve({ orderId: orderData.id, canDraft: false, generated: false, stale: false, judgments: [], findings: [], counts: {} });
  };
  return {
    calls,
    restore() { Object.assign(api, original); }
  };
}

function cleanup() {
  delete global.wx;
  delete global.getApp;
  delete global.Page;
}

test('最新一版增项已被车主确认：进入「新建增项」，可编辑且不复制已确认项目', async () => {
  installWx();
  installApp();
  const sup = supplementQuote();
  const api = withApi(order({ supplements: [sup], quotes: [sup] }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_sup', kind: 'supplement' });
    await settle();

    assert.equal(page.data.supplementNew, true, '进入新建增项模式');
    assert.equal(page.data.readOnly, false, '新建增项不锁页面');
    assert.equal(page.data.quoteLocked, false);
    assert.equal(page.data.viewQuoteId, '');
    assert.equal(page.data.confirmedSupplements.length, 1);
    assert.equal(page.data.confirmedSupplements[0].id, 'q_sup1');
    assert.equal(page.data.confirmedSupplementTotalText, '¥260');
    // 已确认增项的项目不能被复制进新一版，否则会重复收费。
    assert.deepEqual(page.data.lines.map((line) => line.name), []);
    assert.equal(page.data.changeReason, '', '新建增项不带上一版的变更原因');
    assert.equal(api.calls.getDraft, 0, '增项页不请求主报价草稿');
  } finally {
    api.restore();
    cleanup();
  }
});

test('带 quoteId 进入：只读查看某一版增项，显示该版明细与变更原因', async () => {
  installWx();
  installApp();
  const sup = supplementQuote();
  const api = withApi(order({ supplements: [sup], quotes: [sup] }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_sup', kind: 'supplement', quoteId: 'q_sup1' });
    await settle();

    assert.equal(page.data.viewQuoteId, 'q_sup1');
    assert.equal(page.data.viewQuoteVersion, 1);
    assert.equal(page.data.supplementNew, false);
    assert.equal(page.data.quoteLocked, true, '查看模式整页只读');
    assert.equal(page.data.readOnly, true);
    assert.deepEqual(page.data.lines.map((line) => line.name), ['前刹车盘更换']);
    assert.equal(page.data.changeReason, 'E2E：拆下后发现刹车盘磨损超差，建议同步更换');

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
    assert.match(wxml, /data-action="new"/, '只读页提供「新建增项」入口');
    assert.match(wxml, /bindtap="startNewSupplement"/);
    assert.match(wxml, /bindtap="openSupplementView"/);
  } finally {
    api.restore();
    cleanup();
  }
});

test('草稿按「主报价 / 编辑现有增项 / 新建增项 / 查看」分开存', async () => {
  installWx();
  installApp();
  const orderDraft = require('../../utils/order-draft');
  const originalCreate = orderDraft.create;
  const nodes = [];
  orderDraft.create = (targetPage, options) => {
    nodes.push(options.node);
    return {
      apply: () => false,
      clear() {},
      schedule() {},
      flush() {},
      read: () => null,
      shouldUse: () => false,
      markApplied() {}
    };
  };
  const confirmed = supplementQuote();
  const sent = supplementQuote({ id: 'q_sup2', version: 2, status: 'sent' });
  const api = withApi(order({ supplements: [confirmed], quotes: [confirmed] }));
  try {
    let page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_sup', kind: 'supplement' });
    await settle();

    page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_sup', kind: 'supplement', quoteId: 'q_sup1' });
    await settle();

    api.restore();
    const api2 = withApi(order({ supplements: [sent], quotes: [sent] }));
    page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_sup', kind: 'supplement' });
    await settle();

    page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_sup' });
    await settle();

    assert.deepEqual(nodes, ['quote-supplement-new', 'quote-supplement-view', 'quote-supplement', 'quote']);
    api2.restore();
  } finally {
    orderDraft.create = originalCreate;
    api.restore();
    cleanup();
  }
});

test('详情页：不展示作废的中间版本，已确认 / 已拒绝的增项给「查看」入口', async () => {
  const calls = installWx();
  installApp();
  const page = loadPage('pages/order/detail/index.js');
  const voided = supplementQuote({ id: 'q_sup0', version: 0, status: 'void' });
  const confirmed = supplementQuote();
  const rejected = supplementQuote({ id: 'q_sup2', version: 2, status: 'rejected', total: 8000 });
  try {
    page.orderId = 'o_sup';
    page.setData({ currentRoles: ['advisor'], perm: { orderRead: true, quoteRead: true } });
    page.applyOrder(order({ supplements: [voided, confirmed, rejected], quotes: [voided, confirmed, rejected] }));

    assert.deepEqual(page.data.supplements.map((quote) => quote.id), ['q_sup1', 'q_sup2'], '作废版本不展示');

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/order/detail/index.wxml'), 'utf8');
    assert.match(wxml, /class="supplement-share supplement-view"/);
    assert.match(wxml, /bindtap="openSupplementDetail"/);

    page.openSupplementDetail({ currentTarget: { dataset: { quoteId: 'q_sup1' } } });
    assert.equal(calls.navigations.length, 1);
    assert.match(calls.navigations[0].url, /\/pages\/quote\/edit\/index\?id=o_sup&kind=supplement&quoteId=q_sup1/);
  } finally {
    cleanup();
  }
});
