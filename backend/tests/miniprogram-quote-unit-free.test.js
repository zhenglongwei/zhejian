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

function installWx(overrides = {}) {
  const store = new Map();
  const calls = { toasts: [], actionSheets: [] };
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
    showActionSheet: (options) => calls.actionSheets.push(options),
    ...overrides
  };
  calls.store = store;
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

function cleanup() {
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

function order(patch = {}) {
  return Object.assign({
    id: 'o_unit',
    updatedAt: '2026-12-28T00:00:00Z',
    precheckCompletedAt: '2026-12-28T00:00:00Z',
    photos: [],
    findings: [],
    inspectionItems: [],
    mainQuote: null,
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: []
  }, patch);
}

function quotePage() {
  const page = loadPage('pages/quote/edit/index.js');
  page.setData({
    orderId: 'o_unit',
    quoteKind: 'main',
    isSupplement: false,
    readOnly: false,
    submitting: false,
    detectionEnabled: false,
    selectedAuthorizationId: '',
    changeReason: '',
    order: order(),
    lines: []
  });
  page.draft = { clear() {}, flush() {}, schedule() {}, markApplied() {} };
  return page;
}

function input(page, index, field, value) {
  page.onLineInput({ currentTarget: { dataset: { index, field } }, detail: { value } });
}

function mountSaveApi() {
  const api = require('../../services/api');
  const originalSave = api.saveQuote;
  const originalScan = api.scanOrderAlerts;
  const originalLink = api.createOwnerLink;
  const calls = { saves: [] };
  api.saveQuote = (orderId, lines, options) => {
    calls.saves.push({ orderId, lines, options });
    return Promise.resolve({
      mainQuote: { id: 'q_unit', kind: 'main', status: 'sent', lines },
      quotes: [{ id: 'q_unit', kind: 'main', status: 'sent', lines }],
      precheckReports: [{ id: 'r_pre', scope: 'precheck', publishedAt: 1 }]
    });
  };
  api.scanOrderAlerts = () => Promise.resolve({
    alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 }
  });
  api.createOwnerLink = () => Promise.resolve({ path: '/pages/owner/quote/index?token=x', scope: 'quote' });
  return {
    calls,
    restore() {
      api.saveQuote = originalSave;
      api.scanOrderAlerts = originalScan;
      api.createOwnerLink = originalLink;
    }
  };
}

test('数量可填小数（4.5），按 4.5 × 单价计行金额；报价行不再录单位，提交单位为空', async () => {
  const wx = installWx();
  installApp();
  const mounts = mountSaveApi();
  const page = quotePage();
  try {
    page.addLine();
    input(page, 0, 'name', '更换机油');
    input(page, 0, 'qty', '4.5');
    input(page, 0, 'price', '120');
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'service' } } });
    assert.equal(page.data.lines[0].qty, 4.5);
    assert.equal(page.data.lines[0].qtyText, '4.5');
    assert.equal(page.data.lines[0].amountText, '¥540');
    assert.equal(page.data.lines[0].unit, '');
    assert.equal(page.data.unitMax, undefined, '页面不再保留单位输入配置');
    assert.equal(wx.actionSheets.length, 0);

    page.submit();
    await settle();
    assert.equal(mounts.calls.saves.length, 1);
    const saved = mounts.calls.saves[0].lines[0];
    assert.equal(saved.qty, 4.5);
    assert.equal(saved.unit, '');
    assert.equal(saved.price, 12000);
    assert.equal(saved.supplyType, 'service');
  } finally {
    mounts.restore();
    cleanup();
  }
});

test('数量最多两位小数：多位小数、0 与清空都拦下，提示明确', () => {
  installWx();
  installApp();
  const page = quotePage();
  try {
    page.addLine();
    input(page, 0, 'name', '更换机油');
    input(page, 0, 'price', '120');
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'service' } } });
    input(page, 0, 'qty', '4.567');
    assert.equal(page.submit(), false);
    assert.equal(page.data.fieldErrors[`line_${page.data.lines[0].key}_qty`], '项目数量需大于 0，最多两位小数');
    input(page, 0, 'qty', '');
    assert.equal(page.submit(), false);
    assert.equal(page.data.fieldErrors[`line_${page.data.lines[0].key}_qty`], '项目数量需大于 0，最多两位小数');
    input(page, 0, 'qty', '0.5');
    assert.equal(page.buildQuoteValidation().rules.some((rule) => rule.key.endsWith('_qty')), true);
    assert.equal(page.data.lines[0].amountText, '¥60');
  } finally {
    cleanup();
  }
});

test('金额允许 0 元免费项：必须显式点「免费」或手填 0，没填金额仍拦下，0 元行可正常发出', async () => {
  installWx();
  installApp();
  const mounts = mountSaveApi();
  const page = quotePage();
  try {
    page.addLine();
    input(page, 0, 'name', '赠送洗车');
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'service' } } });
    // 没填金额（也不是免费）仍然拦截
    assert.equal(page.submit(), false);
    assert.equal(page.data.fieldErrors[`line_${page.data.lines[0].key}_price`], '请填写项目金额（免费项目请填 0）');

    page.setLineFree({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines[0].price, 0);
    assert.equal(page.data.lines[0].priceText, '0');
    assert.equal(page.data.lines[0].amountText, '¥0');
    assert.equal(page.data.fieldErrors[`line_${page.data.lines[0].key}_price`], '');

    page.submit();
    await settle();
    assert.equal(mounts.calls.saves.length, 1);
    assert.equal(mounts.calls.saves[0].lines[0].price, 0);
    assert.equal(mounts.calls.saves[0].lines[0].name, '赠送洗车');
  } finally {
    mounts.restore();
    cleanup();
  }
});

test('手填 0 元也算显式免费；车主确认页与工单详情按 4.5 升展示、0 元行显示「免费」', async () => {
  installWx();
  installApp();
  const page = quotePage();
  try {
    page.addLine();
    input(page, 0, 'name', '赠送补胎');
    input(page, 0, 'price', '0');
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'service' } } });
    assert.equal(page.data.lines[0].price, 0);
    assert.equal(page.data.lines[0].priceText, '0');
    assert.deepEqual(page.buildQuoteValidation().rules
      .filter((rule) => rule.key.includes('_price') || rule.key.includes('_qty'))
      .length, 2);
    const { rules, values } = page.buildQuoteValidation();
    const validation = require('../../utils/form-validation');
    assert.equal(validation.collectErrors(rules, values).valid, true);
  } finally {
    cleanup();
  }

  const confirmPage = loadPage('pages/confirm/index.js');
  confirmPage.applyQuote(
    { id: 'o_unit', plate: '浙A12345', model: '测试车' },
    {
      id: 'q_view', kind: 'main', status: 'sent', total: 54000,
      lines: [
        { id: 'l1', kind: 'repair', name: '更换机油', qty: 4.5, unit: '升', price: 12000, supplyType: 'service', partSource: '', partBrand: '', partModel: '', warranty: '', feeSplitNote: '' },
        { id: 'l2', kind: 'repair', name: '赠送洗车', qty: 1, unit: '', price: 0, supplyType: 'service', partSource: '', partBrand: '', partModel: '', warranty: '', feeSplitNote: '' }
      ]
    }
  );
  assert.equal(confirmPage.data.lines[0].amountText, '¥540');
  assert.equal(confirmPage.data.lines[0].unit, '升');
  assert.equal(confirmPage.data.lines[1].amountText, '免费');

  const confirmWxml = fs.readFileSync(path.join(ROOT, 'pages/confirm/index.wxml'), 'utf8');
  assert.match(confirmWxml, /\{\{item\.displayName\}\} × \{\{item\.qty\}\}\{\{item\.unit \? ' ' \+ item\.unit : ''\}\}/);
  const editWxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
  assert.match(editWxml, /type="digit"[\s\S]*?value="\{\{item\.qtyText\}\}"/);
  assert.match(editWxml, /bindtap="setLineFree"/);
  assert.match(editWxml, /placeholder="金额（免费填 0）"/);
  assert.doesNotMatch(editWxml, /bindtap="pickUnit"|line__unit-input|placeholder="单位"|unitMax/, '数量后不再放单位输入');
});