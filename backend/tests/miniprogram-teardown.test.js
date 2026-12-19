const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

function installWx() {
  const calls = { toasts: [], loading: 0, hidden: 0, navigate: [], preview: [] };
  global.wx = {
    showToast(options) { calls.toasts.push(options); },
    showLoading() { calls.loading += 1; },
    hideLoading() { calls.hidden += 1; },
    previewImage(options) { calls.preview.push(options); },
    setClipboardData() {},
    makePhoneCall() {},
    pageScrollTo() {},
    navigateTo(options) { calls.navigate.push(options.url); },
    redirectTo(options) { calls.navigate.push(options.url); },
    navigateBack() {},
    chooseMedia() {},
    createSelectorQuery() {
      const query = {
        in() { return this; },
        select() { return this; },
        boundingClientRect() { return this; },
        scrollOffset() { return this; },
        selectViewport() { return this; },
        exec(callback) { callback([{ top: 0 }, { scrollTop: 0 }]); }
      };
      return query;
    }
  };
  return calls;
}

function allowAllPermissions() {
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['owner'] }, store: { id: 's_001' }, authMode: 'mock' }
  });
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

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// 与后端 buildView 的字段保持一致
function teardownView(overrides = {}) {
  const items = overrides.items || [];
  const labels = ['预检', '授权', '拆检', '报告'];
  return Object.assign({
    orderId: 'o1',
    plate: '浙A12345',
    vehicle: '大众 朗逸',
    finished: false,
    precheckCompleted: true,
    step: 1,
    stepLabel: labels[1],
    steps: labels.map((label, index) => ({ label, done: index < 1, current: index === 1 })),
    canDraft: true,
    canEditItems: true,
    canAuthorize: true,
    canRecord: items.some((item) => item.recordable),
    canPublish: false,
    abnormalItems: [],
    items,
    counts: {
      total: items.length,
      unbound: items.filter((item) => !item.authorizationId).length,
      authorized: items.filter((item) => item.authorizationStatus === 'confirmed').length,
      pending: items.filter((item) => item.authorizationStatus === 'pending').length,
      missingResult: items.filter((item) => item.recordable && !item.result).length
    },
    missingResultParts: [],
    authorizations: [],
    judgments: [],
    reports: [],
    latestReport: null
  }, overrides);
}

function item(overrides = {}) {
  return Object.assign({
    id: 'ti_1',
    part: '前轮刹车卡钳',
    reason: '预检发现刹车片磨损接近极限',
    inspectTarget: '卡钳活塞是否发卡、刹车盘是否变形',
    source: 'precheck',
    sourceLabel: '预检异常项',
    sourceItemName: '刹车片厚度',
    result: '',
    resultLabel: '待拆检',
    finding: '',
    photoId: '',
    photos: [],
    authorizationId: '',
    authorizationStatus: '',
    authorizationAmount: 0,
    authorizationConfirmedAt: '',
    editable: true,
    recordable: false
  }, overrides);
}

function judgment(overrides = {}) {
  return Object.assign({
    judgmentId: 'aj_1',
    part: '前轮刹车卡钳',
    reason: '预检发现刹车片磨损接近极限',
    inspectTarget: '卡钳活塞是否发卡',
    source: 'precheck',
    sourceLabel: '预检异常项',
    sourceItemName: '刹车片厚度',
    basis: '预检异常项',
    confidence: 'high',
    confidenceLabel: '把握高',
    risk: 'price',
    riskLabel: '涉及价格',
    status: 'pending',
    statusLabel: '待确认',
    requiresIndividualReview: true,
    overridden: false,
    override: null,
    decidedByName: '',
    decidedAt: '',
    decisionNote: ''
  }, overrides);
}

function setupPage() {
  allowAllPermissions();
  const page = loadPage('pages/teardown/index.js');
  page.setData({ orderId: 'o1' });
  return page;
}

test('小程序端与后端共用同一份拆检口径，没有批量确认入口', () => {
  const source = fs.readFileSync(path.join(ROOT, 'services/api.js'), 'utf8');
  ['getTeardown', 'generateTeardownPlan', 'decideTeardownPlanItem', 'saveTeardownItems',
    'createTeardownAuthorization', 'saveTeardownResults', 'publishTeardownReport', 'getOwnerTeardownReport']
    .forEach((name) => {
      assert.match(source, new RegExp('function ' + name + '\\b'), `缺少 ${name}`);
      assert.match(source, new RegExp('\\n  ' + name + ','), `未导出 ${name}`);
    });
  const page = fs.readFileSync(path.join(ROOT, 'pages/teardown/index.js'), 'utf8');
  assert.match(page, /constants\/teardown/);
  // 拆检范围直接决定车主被授权的内容：只能逐项过目，页面不提供任何批量确认方法。
  assert.doesNotMatch(page, /confirmBatch|batchConfirm|decideAll/);
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  assert.ok(app.pages.includes('pages/teardown/index'));
  assert.ok(app.pages.includes('pages/owner/teardown/index'));
});

test('清单草稿逐项过目：确认、否决、改判都要写清三要素', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.decideTeardownPlanItem;
  const sent = [];
  api.decideTeardownPlanItem = async (orderId, judgmentId, payload) => {
    sent.push({ orderId, judgmentId, payload });
    return { judgment: { id: judgmentId }, teardown: teardownView({ judgments: [judgment({ status: 'accepted', statusLabel: '已确认' })] }) };
  };
  try {
    page.applyView(teardownView({ judgments: [judgment()] }));
    assert.equal(page.data.judgments.length, 1);
    assert.equal(page.data.judgments[0].sourceText, '预检异常项 · 刹车片厚度');

    await page.decidePlanItem({ currentTarget: { dataset: { id: 'aj_1', action: 'accept' } } });
    await page.decidePlanItem({ currentTarget: { dataset: { id: 'aj_1', action: 'reject' } } });
    assert.deepEqual(sent[0], { orderId: 'o1', judgmentId: 'aj_1', payload: { action: 'accept' } });
    assert.deepEqual(sent[1], { orderId: 'o1', judgmentId: 'aj_1', payload: { action: 'reject' } });

    page.decidePlanItem({ currentTarget: { dataset: { id: 'aj_1', action: 'override' } } });
    assert.equal(page.data.overrideForm.visible, true);
    assert.equal(page.data.overrideForm.part, '前轮刹车卡钳');
    page.setData({ 'overrideForm.part': '' });
    page.submitOverride();
    await flush();
    assert.equal(sent.length, 2, '改判缺三要素时不能提交');
    assert.equal(page.data.formErrorVisible, true);

    page.setData({
      'overrideForm.part': '前轮刹车卡钳总成',
      'overrideForm.reason': '预检发现刹车片磨损接近极限',
      'overrideForm.inspectTarget': '卡钳活塞是否发卡',
      'overrideForm.note': '按预检疑点改判'
    });
    page.submitOverride();
    await flush();
    assert.deepEqual(sent[2], {
      orderId: 'o1',
      judgmentId: 'aj_1',
      payload: {
        action: 'override',
        part: '前轮刹车卡钳总成',
        reason: '预检发现刹车片磨损接近极限',
        inspectTarget: '卡钳活塞是否发卡',
        note: '按预检疑点改判'
      }
    });
    assert.equal(page.data.overrideForm.visible, false);
  } finally {
    api.decideTeardownPlanItem = original;
    delete global.wx;
  }
});

test('AI 不可用时手工登记部位不受影响，未授权项可增删改', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalPlan = api.generateTeardownPlan;
  const originalSave = api.saveTeardownItems;
  let generated = 0;
  let saved = null;
  api.generateTeardownPlan = async () => { generated += 1; throw new Error('AI 拆检清单尚未配置，可手工登记拆检部位'); };
  api.saveTeardownItems = async (orderId, payload) => {
    saved = { orderId, payload };
    return teardownView({ items: [item()] });
  };
  try {
    page.applyView(teardownView({ judgments: [] }));
    page.generatePlan();
    await flush();
    assert.equal(generated, 1);
    assert.equal(page.data.items.length, 0, 'AI 不可用时清单保持为空，等待手工登记');

    page.openItemForm();
    page.setData({ 'itemForm.part': '' });
    page.submitItemForm();
    await flush();
    assert.equal(saved, null, '缺三要素不能保存');

    page.setData({
      'itemForm.part': '前轮刹车卡钳',
      'itemForm.reason': '预检发现刹车片磨损接近极限',
      'itemForm.inspectTarget': '卡钳活塞是否发卡',
      'itemForm.sourceItemName': '刹车片厚度'
    });
    page.submitItemForm();
    await flush();
    assert.deepEqual(saved, {
      orderId: 'o1',
      payload: {
        items: [{
          id: '',
          part: '前轮刹车卡钳',
          reason: '预检发现刹车片磨损接近极限',
          inspectTarget: '卡钳活塞是否发卡',
          source: 'manual',
          sourceItemName: '刹车片厚度'
        }]
      }
    });
    assert.equal(page.data.items.length, 1);
    assert.equal(page.data.authRows.length, 1, '未授权部位进入待授权列表');
    assert.equal(page.data.recordRows.length, 0, '未授权部位不能记录结果');
  } finally {
    api.generateTeardownPlan = originalPlan;
    api.saveTeardownItems = originalSave;
    delete global.wx;
  }
});

test('授权必须写明明确费用：不做上限授权、不做按实结算', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.createTeardownAuthorization;
  let sent = null;
  api.createTeardownAuthorization = async (orderId, payload) => {
    sent = { orderId, payload };
    return teardownView({
      items: [item({ editable: false, authorizationId: 'da_1', authorizationStatus: 'pending' })],
      authorizations: [{ id: 'da_1', status: 'pending', amount: 20000, feeTerms: '拆检费 200 元', risks: '拆装可能损伤密封件', parts: ['前轮刹车卡钳'] }]
    });
  };
  try {
    page.applyView(teardownView({ items: [item()] }));
    assert.deepEqual(page.data.channelLabels, ['车主小程序确认', '店员核对线下确认'], '门店不能代填车主链接确认');

    page.createAuthorization();
    await flush();
    assert.equal(sent, null, '未填金额、约定、风险不能发起授权');

    page.setData({
      'authForm.amountYuan': '200',
      'authForm.feeTerms': '按实结算',
      'authForm.risks': '拆装可能损伤密封件'
    });
    page.createAuthorization();
    await flush();
    assert.equal(sent, null, '按实结算不能发起授权');
    assert.match(page.data.fieldErrors.feeTerms, /不做上限授权/);

    page.setData({ 'authForm.feeTerms': '拆检费 200 元，维修时抵扣' });
    page.createAuthorization();
    await flush();
    assert.deepEqual(sent, {
      orderId: 'o1',
      payload: {
        amount: 20000,
        feeTerms: '拆检费 200 元，维修时抵扣',
        risks: '拆装可能损伤密封件',
        itemIds: ['ti_1'],
        confirmChannel: 'pending'
      }
    });
    assert.equal(page.data.authRows.length, 0, '已发起授权的部位不再重复授权');
    assert.equal(page.data.recordRows.length, 0, '待车主确认的部位不能记录拆检结果');
  } finally {
    api.createTeardownAuthorization = original;
    delete global.wx;
  }
});

test('只有车主已同意授权的部位才能记录结果；异常要写现象和照片', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.saveTeardownResults;
  let sent = null;
  api.saveTeardownResults = async (orderId, payload) => {
    sent = { orderId, payload };
    return teardownView({ items: [item({ editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed', result: 'abnormal', resultLabel: '拆检发现异常' })] });
  };
  try {
    page.applyView(teardownView({
      items: [
        item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed', authorizationAmount: 20000 }),
        item({ id: 'ti_2', part: '后轮刹车卡钳', editable: false, recordable: false, authorizationId: 'da_2', authorizationStatus: 'pending' }),
        item({ id: 'ti_3', part: '转向拉杆' })
      ]
    }));
    assert.deepEqual(page.data.recordRows.map((row) => row.id), ['ti_1'], '待确认与未授权部位不在结果录入里');

    page.saveResults();
    await flush();
    assert.equal(sent, null, '没有选择结果时不能保存');

    page.setDraftResult({ currentTarget: { dataset: { index: 0, result: 'abnormal' } } });
    page.saveResults();
    await flush();
    assert.equal(sent, null, '异常必须写现象并拍照');
    assert.equal(page.data.formErrors.length, 2);

    page.onFindingInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '卡钳活塞发卡' } });
    page.setData({ 'recordRows[0].draftPhotos': [{ url: 'storage://teardown/1.jpg', previewUrl: 'https://img/1.jpg', caption: '' }] });
    page.saveResults();
    await flush();
    assert.deepEqual(sent, {
      orderId: 'o1',
      payload: {
        items: [{
          id: 'ti_1',
          result: 'abnormal',
          finding: '卡钳活塞发卡',
          photos: [{ url: 'storage://teardown/1.jpg', caption: '' }]
        }]
      }
    });
  } finally {
    api.saveTeardownResults = original;
    delete global.wx;
  }
});

test('车主确认链接与拆检报告分享走各自的专属页面', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.createOwnerLink;
  const originalPublish = api.publishTeardownReport;
  const sent = [];
  api.createOwnerLink = async (orderId, scope, quoteId, authorizationId) => {
    sent.push({ orderId, scope, quoteId, authorizationId });
    return { token: 'tk_' + scope, scope, path: `/pages/owner/${scope}/index?token=tk_${scope}` };
  };
  api.publishTeardownReport = async () => Object.assign(teardownView({
    items: [item({ editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed', result: 'normal', resultLabel: '拆检未见异常' })],
    latestReport: { id: 'tr_1', version: 1, summary: { total: 1, abnormal: 0, normal: 1, unchecked: 0 } },
    reports: [{ id: 'tr_1', version: 1 }]
  }), { id: 'tr_1', version: 1 });
  try {
    page.applyView(teardownView({
      items: [item({ editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed', result: 'normal' })],
      authorizations: [{ id: 'da_1', status: 'pending', amount: 20000, feeTerms: '拆检费 200 元', risks: '拆装风险', parts: ['前轮刹车卡钳'] }],
      canPublish: true
    }));

    page.sendAuthorizationLink({ currentTarget: { dataset: { id: 'da_1' } } });
    await flush();
    // 拆检授权与预检报告合并成一个包发给车主，车主一次确认。
    assert.deepEqual(sent[0], { orderId: 'o1', scope: 'package', quoteId: '', authorizationId: 'da_1' });
    assert.equal(page.data.sharePath, '/pages/owner/package/index?token=tk_package');

    page.publishReport();
    await flush();
    assert.equal(page.data.latestReport.version, 1);

    page.shareReport();
    await flush();
    assert.deepEqual(sent[1], { orderId: 'o1', scope: 'teardown', quoteId: undefined, authorizationId: undefined });
    assert.equal(page.data.sharePath, '/pages/owner/teardown/index?token=tk_teardown');
  } finally {
    api.createOwnerLink = original;
    api.publishTeardownReport = originalPublish;
    delete global.wx;
  }
});

test('车主端拆检报告页展示已拆情况、未拆部位与授权，告知页展示要拆的部位', async () => {
  installWx();
  const api = require('../../services/api');
  allowAllPermissions();
  const original = api.getOwnerTeardownReport;
  api.getOwnerTeardownReport = async () => ({
    orderId: 'o1',
    plate: '浙A12345',
    storePhone: '0571-88888888',
    report: {
      id: 'tr_1',
      publishedAt: '2026-12-18T02:00:00.000Z',
      store: { name: '测试店', phone: '0571-88888888' },
      vehicle: { plate: '浙A12345', brand: '大众', model: '朗逸', mileage: 68000 },
      demand: '刹车异响',
      authorizations: [{ id: 'da_1', amount: 20000, feeTerms: '拆检费 200 元', risks: '拆装风险', confirmedAt: '2026-12-18T01:00:00.000Z', parts: ['前轮刹车卡钳'] }],
      findings: [{ id: 'ti_1', part: '前轮刹车卡钳', reason: '预检疑点', inspectTarget: '看卡钳', result: 'abnormal', resultLabel: '拆检发现异常', finding: '活塞发卡', photos: [{ id: 'p1', url: 'https://img/1.jpg', caption: '' }] }],
      unchecked: [{ id: 'ti_2', part: '后轮刹车卡钳', reason: '车主暂不处理', inspectTarget: '看卡钳' }],
      summary: { total: 2, abnormal: 1, normal: 0, unchecked: 1 },
      notice: '本报告只记录本次已授权拆检范围内实际看到的情况。'
    },
    quote: { available: false, text: '维修方案和费用以门店另行提供的报价单为准。' }
  });
  try {
    const page = loadPage('pages/owner/teardown/index.js');
    page.setData({ token: 'tk_1' });
    page.load();
    await flush();
    const report = page.data.report;
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].photos.length, 1);
    assert.equal(report.unchecked.length, 1);
    assert.equal(report.authorizations[0].amountText, '¥200');
    assert.equal(report.authorizations[0].partsText, '前轮刹车卡钳');
    assert.equal(report.vehicleText, '大众 朗逸');
    assert.ok(report.publishedAtText);
  } finally {
    api.getOwnerTeardownReport = original;
    delete global.wx;
  }

  const ownerWxml = fs.readFileSync(path.join(ROOT, 'pages/owner/teardown/index.wxml'), 'utf8');
  assert.match(ownerWxml, /report\.findings/);
  assert.match(ownerWxml, /report\.unchecked/);
  assert.match(ownerWxml, /report\.authorizations/);
  assert.match(ownerWxml, /report\.notice/);
  const diagnosisWxml = fs.readFileSync(path.join(ROOT, 'pages/owner/diagnosis/index.wxml'), 'utf8');
  assert.match(diagnosisWxml, /detail\.items/);
  assert.match(diagnosisWxml, /为什么必须拆/);
  assert.match(diagnosisWxml, /拆完看什么/);
});
