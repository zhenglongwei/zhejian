const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const validation = require('../../utils/form-validation');

function installWx() {
  const calls = { toasts: [], scrolls: [], queries: [] };
  global.wx = {
    showToast(options) { calls.toasts.push(options); },
    pageScrollTo(options) { calls.scrolls.push(options); },
    createSelectorQuery() {
      const query = {
        in() { return this; },
        select(selector) { this.selected = selector; return this; },
        boundingClientRect() { return this; },
        scrollOffset() { return this; },
        selectViewport() { return this; },
        exec(callback) {
          calls.queries.push(this.selected);
          callback([{ top: 120 }, { scrollTop: 300 }]);
        }
      };
      return query;
    }
  };
  return calls;
}

function loadPage(relativePath) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.route = relativePath.replace(/^pages\//, 'pages/').replace(/\/index\.js$/, '/index');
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

function allowAllPermissions() {
  global.getApp = () => ({
    globalData: {
      user: { id: 'u_001', roles: ['owner'] },
      store: { id: 's_001' },
      authMode: 'mock'
    }
  });
}

test('collectErrors 收集全部空值、支持嵌套键和条件校验', () => {
  const result = validation.collectErrors([
    { key: 'plate', label: '车牌' },
    { key: 'mileage', label: '里程' },
    { key: 'vin', label: 'VIN', validate: (value) => !value || value.length === 17 }
  ], { plate: '  ', mileage: '', vin: 'bad' });
  assert.equal(result.valid, false);
  assert.deepEqual(result.errors.map((error) => error.key), ['plate', 'mileage', 'vin']);
  assert.equal(result.first.target, 'field-plate');
  assert.equal(result.errors[0].message, '请填写车牌');

  const nested = validation.collectErrors([
    { key: 'store.name', label: '门店名称' },
    { key: 'store.address', label: '地址' }
  ], { store: { name: '辙见', address: '' } });
  assert.deepEqual(nested.errors.map((error) => error.key), ['store.address']);
});

test('toFieldErrors 与 summarize 为每个字段保留错误，多项时汇总数量', () => {
  const errors = [
    { key: 'plate', label: '车牌', message: '请填写车牌' },
    { key: 'mileage', label: '进店里程', message: '请填写进店里程' },
    { key: 'demand', label: '车主诉求', message: '请填写车主诉求' },
    { key: 'vin', label: '车架号', message: 'VIN 不正确' }
  ];
  assert.deepEqual(validation.toFieldErrors(errors), {
    plate: '请填写车牌',
    mileage: '请填写进店里程',
    demand: '请填写车主诉求',
    vin: 'VIN 不正确'
  });
  assert.match(validation.summarize(errors), /还有 4 项未完成/);
  assert.match(validation.summarize(errors), /车牌、进店里程、车主诉求等/);
  assert.equal(validation.summarize([errors[0]]), '请填写车牌');
  assert.equal(validation.summarize([]), '');
});

test('showErrors 写入面板与字段错误，locate 定位目标；clearOnInput 清除当前字段', async () => {
  const calls = installWx();
  const page = { data: { fieldErrors: {} }, setData: loadPage('pages/appointment/index.js').setData };
  const errors = [
    { key: 'plate', label: '车牌', message: '请填写车牌', target: 'appointment-plate' },
    { key: 'date', label: '日期', message: '请选择日期', target: 'appointment-date' }
  ];
  assert.equal(validation.showErrors(page, errors, { toast: false }), false);
  assert.equal(page.data.formErrorVisible, true);
  assert.equal(page.data.formErrors.length, 2);
  assert.equal(page.data.fieldErrors.plate, '请填写车牌');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls.queries[0], '#appointment-plate');
  assert.equal(calls.scrolls.length, 1);

  validation.clearOnInput(page, { currentTarget: { dataset: { field: 'plate' } } });
  assert.equal(page.data.fieldErrors.plate, '');
  validation.closeErrors(page);
  assert.equal(page.data.formErrorVisible, false);
  delete global.wx;
});

test('预检接车校验一次返回车牌、里程、诉求和 VIN 错误，并在输入后清除', async () => {
  installWx();
  allowAllPermissions();
  const page = loadPage('pages/inspect/index.js');
  page.schedulePersistDraft = function () {};
  page.data.intakeLocked = false;
  page.data.intake = { plate: '', mileage: '', demand: '', vin: 'bad' };
  assert.equal(page.validateIntake(), false);
  assert.deepEqual(page.data.formErrors.map((error) => error.key), ['plate', 'mileage', 'demand', 'vin']);
  assert.equal(page.data.fieldErrors.mileage, '请填写进店里程');
  assert.equal(page.data.formErrorVisible, true);

  page.onFieldInput({ currentTarget: { dataset: { field: 'intake.plate' } }, detail: { value: '浙A12345' } });
  assert.equal(page.data.fieldErrors.plate, '');
  assert.equal(page.data.intake.plate, '浙A12345');
  await new Promise((resolve) => setTimeout(resolve, 180));
  delete global.wx;
  delete global.getApp;
  delete global.Page;
});

test('解析车型配置在提交接口前校验 VIN 规范，含第 9 位校验位', async () => {
  const wxCalls = installWx();
  allowAllPermissions();
  const api = require('../../services/api');
  const originalDecodeVin = api.decodeVin;
  const decoded = [];
  api.decodeVin = (vin) => {
    decoded.push(vin);
    return Promise.resolve({ vin, brand: '大众', model: '朗逸 2024款' });
  };
  try {
    const page = loadPage('pages/inspect/index.js');
    page.schedulePersistDraft = function () {};
    page.refreshIntakeVehicleMoreSummary = function () {};
    page.data.intake = { vin: '12345678901234567' };
    await page.decodeVinModel({});
    page.data.intake.vin = 'LSVAM4187C2184840';
    await page.decodeVinModel({});
    assert.deepEqual(decoded, [], '校验位不符的 17 位车架号不应发出解析请求');
    assert.match(wxCalls.toasts[wxCalls.toasts.length - 1].title, /第 9 位校验位/);

    page.data.intake.vin = ' lsvam4187c2184847 ';
    await page.decodeVinModel({});
    assert.deepEqual(decoded, ['LSVAM4187C2184847'], '校验位正确时规范化后才请求解析接口');

    const blurCalled = [];
    page.decodeVinModel = (options) => {
      blurCalled.push(options);
      return Promise.resolve(null);
    };
    page.data.intake.vin = 'LSVAA123456789012';
    page.onVinBlur();
    page.data.intake.vin = 'LSVAM4187C2184840';
    page.onVinBlur();
    assert.equal(blurCalled.length, 1, '失焦自动解析也只对校验位正确的 VIN 触发');
    delete require.cache[require.resolve('../../pages/inspect/index.js')];
  } finally {
    api.decodeVin = originalDecodeVin;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('预检完成校验汇总全部未确认必检项，而不是只提示第一项', async () => {
  installWx();
  allowAllPermissions();
  const page = loadPage('pages/inspect/index.js');
  const first = {
    key: 'c_brake', name: '刹车片', result: '', fullRequired: true, quickRequired: true,
    requiredNow: true, liftBlocked: false, locked: false, invalid: false
  };
  const second = {
    key: 'c_tire', name: '轮胎', result: '', fullRequired: true, quickRequired: true,
    requiredNow: true, liftBlocked: false, locked: false, invalid: false
  };
  page.data.checklist = [{ gi: 0, collapsed: false, items: [first] }];
  page.data.extras = [{ ...second }];
  page.data.photos = [];
  page.data.precheckMode = 'full';
  page.data.progress = {};
  page.refreshGroupSummaries = function () {};
  assert.equal(page.validateCompletion(), false);
  assert.equal(page.data.formErrors.length, 2);
  assert.deepEqual(page.data.formErrors.map((error) => error.itemKey), ['c_brake', 'c_tire']);
  assert.equal(page.data.formErrors[0].target, 'item-c_brake');
  assert.equal(page.data.checklist[0].items[0].invalid, true);
  assert.match(page.data.checklist[0].items[0].errorText, /必检项未确认/);
  assert.equal(page.data.formErrorGroups.length, 1, '同类提示在面板里合并为一行');
  assert.equal(page.data.formErrorGroups[0].count, 2);
  assert.equal(page.data.formErrorGroups[0].label, '还有 2 项必检未确认');
  assert.equal(page.data.formErrorGroups[0].actionLabel, '逐项确认');
  assert.equal(page.data.formErrorTitle, '还有 2 项必检未确认');
  page.locateFormError({ detail: page.data.formErrorGroups[0] });
  assert.equal(page.data.checkFilter, 'all', '逐项确认保持全部视图，已确认的项不会从列表消失');
  await new Promise((resolve) => setTimeout(resolve, 280));
  delete global.wx;
  delete global.getApp;
  delete global.Page;
});

test('必检项确认未检视为已确认；未检可显示选中态并可取消', () => {
  installWx();
  allowAllPermissions();
  const page = loadPage('pages/inspect/index.js');
  const item = {
    key: 'c_brake', name: '刹车片', result: '', fullRequired: true, quickRequired: true,
    requiredNow: true, liftBlocked: false, locked: false, invalid: false
  };
  page.data.checklist = [{ gi: 0, collapsed: false, items: [item] }];
  page.data.extras = [];
  page.data.photos = [];
  page.data.precheckMode = 'full';
  page.data.progress = {};
  page.refreshGroupSummaries = function () {};
  page.schedulePersistDraft = function () {};
  assert.equal(page.data.results.map((entry) => entry.key).join(','), 'normal,abnormal,unchecked,na');

  page.setResult({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0, result: 'unchecked' } } });
  assert.equal(page.data.checklist[0].items[0].result, 'unchecked');
  assert.equal(page.validateCompletion(), true, '必检项确认未检后不再被拦');

  page.setResult({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0, result: 'unchecked' } } });
  assert.equal(page.data.checklist[0].items[0].result, '', '再点一次取消选中');
  assert.equal(page.validateCompletion(), false, '取消后重新算未确认');

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.match(wxml, /item\.result === res\.key \? 'is-on'/);
  assert.doesNotMatch(wxml, /res\.key &&/);
  delete global.wx;
  delete global.getApp;
  delete global.Page;
});

test('异常项只保留现象说明一个输入框，要求写清情况与处理建议', () => {
  installWx();
  allowAllPermissions();
  const page = loadPage('pages/inspect/index.js');
  const item = {
    key: 'c_brake', id: 'i_brake', name: '刹车片', result: 'abnormal',
    bodyPart: '左前刹车片', note: '', handling: 'now', locked: false
  };
  page.data.checklist = [{ collapsed: false, items: [item] }];
  page.data.extras = [];
  page.data.photos = [];
  page.data.orderId = 'o_1';
  page.data.readOnly = false;
  page.data.orderLocked = false;
  page.schedulePersistDraft = function () {};
  page.refreshGroupSummaries = function () {};

  page.onItemNoteInput({
    currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } },
    detail: { value: '剩余约 3mm；建议尽快更换' }
  });
  assert.equal(page.data.checklist[0].items[0].note, '剩余约 3mm；建议尽快更换');
  assert.equal(typeof page.onOwnerAdviceInput, 'undefined', '不再保留建议和理由输入');
  assert.equal(typeof page.persistOwnerAdvice, 'undefined', '不再保留建议和理由自动保存');
  assert.equal(page.inspectionItemsPayload()[0].ownerAdvice, undefined, '保存预检不再提交建议和理由');

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.match(wxml, /现象说明/);
  assert.match(wxml, /必填 · 情况 \+ 处理建议/);
  assert.doesNotMatch(wxml, /建议和理由/);
  assert.doesNotMatch(wxml, /owner-advice/);
  delete global.wx;
  delete global.getApp;
  delete global.Page;
});

test('报价行不再录费用组成；旧拆分数据提交时按项目总价清空，质保与配件字段照常提交', async () => {
  installWx();
  allowAllPermissions();
  const api = require('../../services/api');
  const originalSave = api.saveQuote;
  const originalScan = api.scanOrderAlerts;
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  const originalLink = api.createOwnerLink;
  const submissions = [];
  api.saveQuote = (orderId, lines) => {
    submissions.push({ orderId, lines: structuredClone(lines) });
    return Promise.resolve({
      id: 'o_quote_split',
      updatedAt: Date.now(),
      mainQuote: { id: 'q_new', kind: 'main', status: 'sent', lines: [] },
      quotes: [],
      precheckReports: [{ id: 'r_pre', scope: 'precheck', publishedAt: Date.now() }]
    });
  };
  api.createOwnerLink = () => Promise.resolve({ path: '/pages/owner/quote/index?token=test', quoteId: 'q_new' });
  try {
    const page = loadPage('pages/quote/edit/index.js');
    page.data.orderId = 'o_quote_split';
    page.data.readOnly = false;
    page.data.canWrite = true;
    page.data.order = { id: 'o_quote_split', photos: [], findings: [] };
    page.draft = { schedule() {}, clear() {} };
    const line = {
      ...page.data.lines[0],
      name: '更换前刹车片', qty: 1, price: 18000, priceText: '180.00',
      supplyType: 'parts', partSource: 'store', partBrand: '', partModel: '', warranty: '',
      // 旧草稿残留在页面数据上的拆分开关/字段：新页面不展示也不能再卡住提交。
      feeSplitEnabled: true, feeSplitExpanded: true, splitMatched: false,
      partsFeeText: '100.00', laborFeeText: '0.00', otherFeeText: '0.00', feeSplitNote: '旧拆分'
    };
    page.setData({ lines: [line] });

    page.onLineInput({
      currentTarget: { dataset: { index: 0, field: 'warranty' } },
      detail: { value: '3个月 / 5000公里' }
    });
    assert.equal(page.data.lines[0].warranty, '3个月 / 5000公里');
    page.submit();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(submissions.length, 1, '不再因为费用组成校验卡住提交');
    assert.equal(submissions[0].lines[0].partsFee, null);
    assert.equal(submissions[0].lines[0].laborFee, null);
    assert.equal(submissions[0].lines[0].otherFee, null);
    assert.equal(submissions[0].lines[0].feeSplitNote, '', '不向车主端/结算端输出拆分');
    assert.equal(submissions[0].lines[0].warranty, '3个月 / 5000公里');
    assert.equal(submissions[0].lines[0].price, 18000, '项目总价原样保留');

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
    assert.match(wxml, /quote-line-\{\{item\.key\}\}-warranty/);
    assert.doesNotMatch(wxml, /fee-split|feeSplit|费用组成|费用拆分|填入余额|partsFee|laborFee|otherFee/);
    assert.doesNotMatch(wxml, /warranty-presets|selectWarranty/, '质保预设整排已从明细里删掉');
    const js = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.js'), 'utf8');
    assert.doesNotMatch(js, /toggleFeeSplit|disableFeeSplit|fillRemainderFee|splitView\(/);
  } finally {
    api.saveQuote = originalSave;
    api.scanOrderAlerts = originalScan;
    api.createOwnerLink = originalLink;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('发布报告不再校验建议和理由，缺处理结论时提示返回预检', () => {
  installWx();
  allowAllPermissions();
  const page = loadPage('pages/precheck-report/index.js');
  page.data.precheckCompleted = true;
  page.data.publishing = false;
  page.data.missingHandling = [
    { id: 'i_1', name: '刹车片', reason: '请先选择处理结论' },
    { id: 'i_2', name: '轮胎', reason: '请先选择处理结论' }
  ];
  assert.equal(page.publish(), false);
  assert.equal(page.data.formErrors.length, 1);
  assert.equal(page.data.formErrors[0].action, 'inspect');
  assert.match(page.data.formErrorSummary, /2 项异常未选择处理结论/);
  assert.equal(page.data.publishing, false);
  delete global.wx;
  delete global.getApp;
  delete global.Page;
});

test('主要填写页均接入统一错误面板、锚点和必填标识', () => {
  const pages = [
    'pages/inspect/index',
    'pages/precheck-report/index',
    'pages/appointment/index',
    'pages/onboarding/index',
    'pages/employees/index',
    'pages/certification/index',
    'pages/completion/index',
    'pages/handover/index',
    'pages/mine/index', 'pages/store-profile/index',
    'pages/order/detail/index',
    'pages/quote/edit/index',
    'pages/settlement/index',
    'pages/work-evidence/index',
    'pages/owner/intake/index',
    'pages/owner/diagnosis/index',
    'pages/owner/report/index',
    'pages/owner/quote/index',
    'pages/owner/progress/index'
  ];
  pages.forEach((name) => {
    const js = fs.readFileSync(path.join(ROOT, name + '.js'), 'utf8');
    const wxml = fs.readFileSync(path.join(ROOT, name + '.wxml'), 'utf8');
    assert.match(js, /formErrorVisible/, `${name}.js 缺少错误面板状态`);
    assert.match(js, /locateFormError/, `${name}.js 缺少定位处理`);
    assert.match(wxml, /<form-error-panel/, `${name}.wxml 缺少错误面板`);
    assert.match(wxml, /bind:locate="locateFormError"/, `${name}.wxml 缺少定位事件`);
  });

  const inspectWxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  ['field-intake-plate', 'field-intake-mileage', 'field-intake-demand', 'field-intake-vin'].forEach((id) => {
    assert.ok(inspectWxml.includes(`id="${id}"`), `预检缺少锚点 ${id}`);
  });
  assert.match(inspectWxml, /车牌<text class="form-required">必填<\/text>/);
  assert.match(inspectWxml, /车架号 VIN <text class="form-label__optional">选填/);
  assert.doesNotMatch(inspectWxml, /车牌 \*/, '旧星号标记应替换');

  const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  assert.equal(appJson.usingComponents['form-error-panel'], '/components/form-error-panel/index');
  const panelFiles = ['index.js', 'index.json', 'index.wxml', 'index.wxss'];
  panelFiles.forEach((file) => assert.ok(fs.existsSync(path.join(ROOT, 'components/form-error-panel', file))));
});

test('车主交车报告只做阅读勾选和最终确认，不再打开手写签名板', async () => {
  installWx();
  allowAllPermissions();
  const api = require('../../services/api');
  const originalConfirm = api.confirmOwnerReport;
  const submissions = [];
  api.confirmOwnerReport = async (token, payload) => {
    submissions.push({ token, payload });
    return { report: { ownerSignedAt: new Date().toISOString() } };
  };
  try {
    const page = loadPage('pages/owner/report/index.js');
    page.token = '';
    page.data.token = 'owner-token';
    page.data.report = { ownerSignedAt: null };
    page.load = () => {};

    page.submitConfirmation();
    assert.equal(submissions.length, 0, '未勾选阅读确认不能提交');
    assert.equal(page.data.formErrorVisible, true);

    page.data.agreedRead = true;
    page.submitConfirmation();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(submissions.length, 1);
    assert.deepEqual(submissions[0], { token: 'owner-token', payload: { confirmed: true } });
    assert.equal(page.data.submitting, false);

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/owner/report/index.wxml'), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, 'pages/owner/report/index.js'), 'utf8');
    const apiSource = fs.readFileSync(path.join(ROOT, 'services/api.js'), 'utf8');
    assert.match(wxml, /bindtap="submitConfirmation"/);
    assert.match(wxml, /确认交车/);
    assert.doesNotMatch(wxml, /<canvas|signatureCanvas|openSign|submitSignature/);
    assert.doesNotMatch(js, /initCanvas|startDraw|clearSignature|signOwnerReport/);
    assert.match(apiSource, /function confirmOwnerReport/);
    assert.doesNotMatch(apiSource, /function signOwnerReport/);
  } finally {
    api.confirmOwnerReport = originalConfirm;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('质检可切换打回返工，空返工原因仍被拦截', () => {
  installWx();
  allowAllPermissions();
  const page = loadPage('pages/order/detail/index.js');
  page.openQuality(true);
  assert.equal(page.data.qualityPassed, true);
  page.setQualityMode({ currentTarget: { dataset: { passed: false } } });
  assert.equal(page.data.qualityPassed, false);
  page.submitQuality();
  assert.equal(page.data.formErrors.some((error) => error.key === 'qualityNote'), true);
  assert.match(page.data.formErrors[0].message, /不合格原因|返工原因/);
  delete global.wx;
  delete global.getApp;
  delete global.Page;
});

test('车辆列表已结清显示实收，已结束无报价不伪装成待报价', async () => {
  installWx();
  allowAllPermissions();
  const api = require('../../services/api');
  const original = api.listOrders;
  api.listOrders = () => Promise.resolve([
    { id: 'o_paid', deliveredAt: 1, settlement: { status: 'settled', paid: 28000 }, mainQuote: { total: 30000 } },
    { id: 'o_ended', cancelledAt: 1, mainQuote: null },
    { id: 'o_quote', precheckCompletedAt: 1, mainQuote: null }
  ]);
  try {
    const page = loadPage('pages/orders/index.js');
    page.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(page.data.orders[0].amountText, '¥280');
    assert.equal(page.data.orders[1].amountText, '未产生报价');
    assert.equal(page.data.orders[2].amountText, '待报价');
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'pages/workbench/index.wxml'), 'utf8'), /bell__count">3/);
  } finally {
    api.listOrders = original;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('页面与组件不存在低于 20rpx 的固定字号', () => {
  const roots = ['pages', 'components'];
  const files = [];
  function walk(dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.wxss')) files.push(full);
    });
  }
  roots.forEach((dir) => walk(path.join(ROOT, dir)));
  const tiny = [];
  files.forEach((file) => {
    const source = fs.readFileSync(file, 'utf8');
    const pattern = /font-size:\s*([0-9.]+)(px|rpx)/g;
    let match;
    while ((match = pattern.exec(source))) {
      const value = Number(match[1]);
      const rpx = match[2] === 'px' ? value * 2 : value;
      if (rpx < 20) tiny.push(`${path.relative(ROOT, file)}:${match[0]}`);
    }
  });
  assert.deepEqual(tiny, []);
});

test('接入页面的 WXML 标签保持配平', () => {
  const pages = [
    'pages/inspect/index', 'pages/precheck-report/index', 'pages/appointment/index',
    'pages/onboarding/index', 'pages/employees/index', 'pages/certification/index',
    'pages/completion/index', 'pages/handover/index', 'pages/mine/index', 'pages/store-profile/index',
    'pages/order/detail/index', 'pages/settlement/index', 'pages/work-evidence/index',
    'pages/owner/intake/index', 'pages/owner/diagnosis/index', 'pages/owner/report/index',
    'pages/owner/quote/index', 'pages/owner/progress/index', 'pages/quote/edit/index',
    'pages/case/detail/index', 'pages/cases/index'
  ];
  pages.forEach((name) => {
    const source = fs.readFileSync(path.join(ROOT, name + '.wxml'), 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\{\{[\s\S]*?\}\}/g, '');
    const stack = [];
    const pattern = /<\/?([a-zA-Z][\w-]*)(?:\s[^<>]*?)?\/?>/g;
    let match;
    while ((match = pattern.exec(source))) {
      if (match[0].endsWith('/>')) continue;
      if (match[0].startsWith('</')) {
        assert.equal(stack.pop(), match[1], `${name}: 闭合标签 ${match[1]} 不匹配`);
      } else {
        stack.push(match[1]);
      }
    }
    assert.deepEqual(stack, [], `${name}: 存在未闭合标签`);
  });
});

test('预检外观项非异常状态不显示照片区，异常仍走统一异常流程', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.doesNotMatch(wxml, /外观与划痕照片/);
  assert.doesNotMatch(wxml, /拍外观/);
  assert.doesNotMatch(wxml, /photoOptional/);
  assert.match(wxml, /现场照片/);
  const { PRECHECK_CHECKLIST } = require('../../constants/precheck-checklist');
  const bodyParts = PRECHECK_CHECKLIST
    .reduce((all, group) => all.concat(group.items), [])
    .find((item) => item.key === 'body_parts');
  assert.ok(bodyParts, '清单仍包含车身划痕、漆面与外观件');
  assert.equal(bodyParts.photoOptional, undefined);
});

test('创建门店地址改为地图选点自动带出地址与经纬度，员工加入入口已移出开店页', async () => {
  const calls = installWx();
  allowAllPermissions();
  const page = loadPage('pages/onboarding/index.js');
  page.onLoad({});
  assert.equal(page.data.form.latitude, null);
  assert.equal(typeof page.submitJoin, 'undefined', '员工加入已移出开店页');
  assert.equal(typeof page.switchMode, 'undefined', '开店页不再有创建/加入切换');
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/onboarding/index.wxml'), 'utf8');
  assert.doesNotMatch(wxml, /员工加入|绑定并加入|onboarding-tabs|data-field="address"/);
  assert.match(wxml, /bindtap="chooseLocation"/);

  // 手写不进地址：没有地图选点坐标时不能提交
  page.setData({
    'form.name': '临平辙见维修中心',
    'form.address': '手写地址',
    'form.latitude': null,
    'form.longitude': null,
    'form.ownerName': '陈师傅',
    'form.phone': '13800000000'
  });
  await page.submitRegister();
  assert.equal(page.data.formErrorVisible, true);
  assert.equal(page.data.fieldErrors.address, '请在地图上选择门店地址');

  // 取消选点不提示；定位失败给出权限提示
  const failLocation = (errMsg) => (options) => {
    options.fail({ errMsg });
    if (options.complete) options.complete();
  };
  global.wx.chooseLocation = failLocation('chooseLocation:fail cancel');
  page.chooseLocation();
  assert.equal(calls.toasts.some((item) => /未能获取位置/.test(item.title)), false);
  await new Promise((resolve) => setTimeout(resolve, 220));
  global.wx.chooseLocation = failLocation('chooseLocation:fail auth deny');
  page.chooseLocation();
  assert.equal(calls.toasts.some((item) => /未能获取位置/.test(item.title)), true);
  await new Promise((resolve) => setTimeout(resolve, 220));

  // 选点成功自动带出地址名称、地址和经纬度，并清掉地址错误
  page.setData({ fieldErrors: { address: '请在地图上选择门店地址' } });
  global.wx.chooseLocation = (options) => {
    options.success({
      name: '临平辙见维修中心',
      address: '浙江省杭州市临平区东湖街道兴国路 8 号',
      latitude: 30.4212,
      longitude: 120.2983
    });
    options.complete();
  };
  page.chooseLocation();
  assert.equal(page.data.locationName, '临平辙见维修中心');
  assert.equal(page.data.form.address, '浙江省杭州市临平区东湖街道兴国路 8 号');
  assert.equal(page.data.form.latitude, 30.4212);
  assert.equal(page.data.form.longitude, 120.2983);
  assert.equal(page.data.fieldErrors.address, '');

  delete global.wx;
  delete global.getApp;
  delete global.Page;
});

test('生产环境的我的页隐藏当前环境、登录会话、演示身份与关于辙见等开发信息', () => {
  installWx();
  const page = loadPage('pages/mine/index.js');
  const setGlobal = (envName) => {
    global.getApp = () => ({
      globalData: {
        user: { id: 'u_001', name: '林录和', roles: ['owner'] },
        store: { id: 's_001', name: '西湖辙见服务分店', certificationStatus: 'none', profileCompletion: { percent: 13 } },
        stores: [],
        authMode: 'jwt',
        authState: 'bound',
        envName,
        envLabel: envName === 'production' ? '生产环境' : '预发环境',
        dataScope: '正式生产数据库。'
      }
    });
  };

  setGlobal('production');
  page.refreshView();
  assert.equal(page.data.showDevInfo, false, '正式环境不展示开发信息');
  assert.equal(page.data.canManageStore, true, '老板的门店管理入口仍正常');
  assert.equal(page.data.canManageEmployees, true, '老板的员工管理入口仍正常');

  setGlobal('staging');
  page.refreshView();
  assert.equal(page.data.showDevInfo, true, '预发环境保留环境标记便于自测');
  setGlobal('local');
  page.refreshView();
  assert.equal(page.data.showDevInfo, true, '本地 mock 保留演示身份切换');

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/mine/index.wxml'), 'utf8');
  assert.match(wxml, /wx:if="\{\{showDevInfo\}\}" class="card mine-env/);
  assert.match(wxml, /class="card mine-demo" wx:if="\{\{showDevInfo && isMock\}\}"/);
  assert.match(wxml, /class="card mine-session" wx:elif="\{\{showDevInfo && authState === 'bound'\}\}"/);
  assert.match(wxml, /wx:if="\{\{showDevInfo\}\}" class="card mine-about"/);
  delete global.getApp;
  delete global.Page;
});
