const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

function installWx() {
  const calls = { toasts: [], loading: 0, hidden: 0, navigate: [], preview: [] };
  global.wx = {
    __calls: calls,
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
  const routes = app.pages.concat(
    (app.subpackages || app.subPackages || []).flatMap((pkg) => pkg.pages.map((page) => `${pkg.root}/${page}`))
  );
  assert.ok(routes.includes('pages/teardown/index'));
  assert.ok(routes.includes('pages/owner/teardown/index'));
});

test('拆检页不再提供 AI 清单草稿；头部展示已授权内容并可直达拆检 tab', () => {
  installWx();
  const page = setupPage();
  assert.equal(typeof page.generatePlan, 'undefined', '拆检页不再提供 AI 清单草稿生成');
  assert.equal(typeof page.decidePlanItem, 'undefined');
  const auth = { id: 'da_1', amount: 10000, feeTerms: '检测费可抵扣后续维修费', risks: '拆装可能损伤螺丝', status: 'confirmed', parts: ['前轮刹车卡钳'], channelLabel: '车主通过专属链接确认' };
  page.applyView(teardownView({
    items: [item({ authorizationId: 'da_1', authorizationStatus: 'confirmed', authorizationAmount: 10000, authorizationFeeTerms: '检测费可抵扣后续维修费', authorizationConfirmChannel: 'owner_link', recordable: true })],
    authorizations: [auth],
    missingResultParts: ['前轮刹车卡钳']
  }));
  assert.equal(page.data.activeTab, 'record', '车主已同意拆检时默认进入拆检 tab');
  assert.equal(page.data.hero.authorizedCount, 1);
  assert.equal(page.data.hero.actionTab, 'record');
  assert.match(page.data.hero.actionLabel, /进入拆检记录/);
  assert.equal(page.data.items[0].resultText, '待记录');
  assert.equal(page.data.items[0].authorizationChannelText, '车主通过专属链接确认');
  assert.equal(page.data.tabs.length, 3);
  assert.deepEqual(page.data.tabs.map((tab) => tab.label), ['授权', '拆检', '报告']);
  assert.equal(page.data.tabs[1].badge, '1');

  page.switchTab({ currentTarget: { dataset: { tab: 'auth' } } });
  assert.equal(page.data.activeTab, 'auth');
  page.heroAction();
  assert.equal(page.data.activeTab, 'record');

  // 全部部位已记录且未见异常：此前只有拆检项时头部动作直接去报价页新增项目重新报价（不再单独卡发布报告）。
  page.applyView(teardownView({
    items: [item({ authorizationId: 'da_1', authorizationStatus: 'confirmed', recordable: true, result: 'normal', resultLabel: '拆检未见异常' })],
    authorizations: [auth],
    missingResultParts: [],
    hasConfirmedRepairItems: false
  }));
  assert.equal(page.data.allResultsRecorded, true);
  assert.equal(page.data.hasAbnormalResult, false);
  assert.equal(page.data.hero.actionKind, 'quote');
  assert.match(page.data.hero.actionLabel, /^去报价$/);

  // 全部部位未见异常且已确认报价里已有施工项目：直接去工单安排施工。
  page.applyView(teardownView({
    items: [item({ authorizationId: 'da_1', authorizationStatus: 'confirmed', recordable: true, result: 'normal', resultLabel: '拆检未见异常' })],
    authorizations: [auth],
    missingResultParts: [],
    hasConfirmedRepairItems: true
  }));
  assert.equal(page.data.hero.actionKind, 'order');
  assert.match(page.data.hero.actionLabel, /去工单安排施工/);

  // 全部部位已记录且有异常：头部动作去报价页带出增项。
  page.applyView(teardownView({
    items: [item({ authorizationId: 'da_1', authorizationStatus: 'confirmed', recordable: true, result: 'abnormal', resultLabel: '拆检发现异常', finding: '活塞卡滞' })],
    authorizations: [auth],
    missingResultParts: []
  }));
  assert.equal(page.data.hasAbnormalResult, true);
  assert.equal(page.data.hero.actionKind, 'quote');
  assert.match(page.data.hero.actionLabel, /^去报价$/);
  assert.equal(page.data.reportFindings.length, 1, '报告页签能直接预览拆检发现内容');
  assert.equal(page.data.reportFindings[0].part, '前轮刹车卡钳');
  assert.equal(page.data.reportFindings[0].reportDetailLabel, '拆检发现');
  assert.equal(page.data.reportFindings[0].finding, '活塞卡滞');

  // 还没有授权时头部为空态，动作去发起授权。
  page.applyView(teardownView({ items: [], authorizations: [] }));
  assert.equal(page.data.hero.authorizedCount, 0);
  assert.equal(page.data.hero.actionTab, 'auth');
  assert.match(page.data.hero.emptyText, /车主同意/);
});

test('未授权项可手工登记与增删改', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalSave = api.saveTeardownItems;
  let saved = null;
  api.saveTeardownItems = async (orderId, payload) => {
    saved = { orderId, payload };
    return teardownView({ items: [item()] });
  };
  try {
    page.applyView(teardownView({ items: [] }));
    assert.equal(page.data.items.length, 0);

    page.openItemForm();
    page.setData({ 'itemForm.part': '' });
    page.submitItemForm();
    await flush();
    assert.equal(saved, null, '缺必填项不能保存');

    const mergedReason = '预检发现刹车片磨损接近极限，拆开看卡钳活塞是否发卡';
    page.setData({
      'itemForm.part': '前轮刹车卡钳',
      'itemForm.reason': mergedReason,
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
          reason: mergedReason,
          inspectTarget: mergedReason,
          source: 'manual',
          sourceItemName: '刹车片厚度',
          nonTeardownBasis: {
            doubt: `前轮刹车卡钳：${mergedReason}`,
            checks: []
          }
        }]
      }
    });
    assert.equal(page.data.items.length, 1);
    assert.equal(page.data.authRows.length, 1, '未授权部位进入待授权列表');
    assert.equal(page.data.recordRows.length, 0, '未授权部位不能记录结果');

    // 编辑已有部位：原已关联的已做检查与来源异常项不因隐藏字段而丢失。
    page.applyView(teardownView({
      items: [item({
        id: 'ti_edit',
        sourceItemName: '刹车片厚度异常',
        nonTeardownBasis: {
          doubt: '前轮刹车卡钳：预检发现刹车片磨损接近极限',
          checks: [{ status: 'done', inspectionItemId: 'i1' }, { status: 'not_done', reasonCode: 'no_equipment' }]
        }
      })]
    }));
    page.openItemForm({ currentTarget: { dataset: { id: 'ti_edit' } } });
    assert.deepEqual(page.data.itemForm.basisCheckIds, ['i1']);
    assert.equal(page.data.itemForm.basisReasonCode, 'no_equipment');
    assert.equal(page.data.itemForm.sourceItemName, '刹车片厚度异常');
    assert.equal(page.data.itemForm.visible, true);
    assert.match(page.data.itemForm.reason, /预检发现刹车片磨损接近极限/, '编辑时合并回显原因为与检查目标');
  } finally {
    api.saveTeardownItems = originalSave;
    delete global.wx;
  }

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/teardown/index.wxml'), 'utf8');
  assert.match(wxml, /id="teardown-item-form"/);
  assert.match(wxml, /activeTab !== 'record'/);
  assert.match(wxml, /reportFindings/);
  assert.match(wxml, /报告内容/);
  assert.doesNotMatch(wxml, /去报价页/);
  assert.match(wxml, /登记拆检部位/);
  assert.match(wxml, /为什么拆、拆完看什么/);
  assert.doesNotMatch(wxml, /id="teardown-item-target"/);
  assert.doesNotMatch(wxml, /不做其他检查的原因/);
  assert.doesNotMatch(wxml, /basisReasonOptions/);
  assert.doesNotMatch(wxml, /chooseBasisReason/);
  assert.doesNotMatch(wxml, /依据的预检异常项/);
  assert.doesNotMatch(wxml, /已做检查（点选关联/);
  assert.doesNotMatch(wxml, /basisCheckOptions/);
  assert.doesNotMatch(wxml, /toggleBasisCheck/);
  const formAt = wxml.indexOf('id="teardown-item-form"');
  const listAt = wxml.indexOf('id="teardown-auth-items"');
  assert.ok(formAt > 0 && listAt > formAt, '登记表单放到候选部位列表上方，打开即见');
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
    assert.equal(page.data.channelLabels, undefined, '授权页不再让店员选确认方式，统一走车主小程序确认');
    assert.equal(typeof page.onChannelChange, 'undefined');
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/teardown/index.wxml'), 'utf8');
    assert.doesNotMatch(wxml, /确认方式/);
    assert.doesNotMatch(wxml, /channelLabels/);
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

test('可预见风险没有时允许填“无”', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.createTeardownAuthorization;
  let sent = null;
  api.createTeardownAuthorization = async (orderId, payload) => {
    sent = { orderId, payload };
    return teardownView({
      items: [item({ editable: false, authorizationId: 'da_1', authorizationStatus: 'pending' })],
      authorizations: [{ id: 'da_1', status: 'pending', amount: 0, feeTerms: '本次免费拆检不收费', risks: '无', parts: ['前轮刹车卡钳'] }]
    });
  };
  try {
    page.applyView(teardownView({ items: [item()] }));
    page.setData({
      'authForm.amountYuan': '0',
      'authForm.feeTerms': '本次免费拆检不收费',
      'authForm.risks': '无'
    });
    page.createAuthorization();
    await flush();
    assert.ok(sent, '风险填“无”可以发起授权');
    assert.equal(sent.payload.risks, '无');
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
      findings: [
        { id: 'ti_1', part: '前轮刹车卡钳', reason: '预检疑点', inspectTarget: '看卡钳', result: 'abnormal', resultLabel: '拆检发现异常', finding: '活塞发卡', photos: [{ id: 'p1', url: 'https://img/1.jpg', caption: '' }] },
        { id: 'ti_3', part: '右前轮', reason: '复检确认', inspectTarget: '看轴承', result: 'normal', resultLabel: '拆检未见异常', finding: '', photos: [] }
      ],
      unchecked: [{ id: 'ti_2', part: '后轮刹车卡钳', reason: '车主暂不处理', inspectTarget: '看卡钳' }],
      summary: { total: 3, abnormal: 1, normal: 1, unchecked: 1 },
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
    assert.equal(report.findings.length, 2);
    assert.equal(report.findings[0].photos.length, 1);
    assert.deepEqual(report.abnormalFindings.map((item) => item.part), ['前轮刹车卡钳']);
    assert.deepEqual(report.normalFindings.map((item) => item.part), ['右前轮']);
    assert.equal(report.abnormalFindings[0].finding, '活塞发卡');
    assert.equal(report.unchecked.length, 1);
    assert.equal(report.authorizations[0].amountText, '¥200');
    assert.equal(report.authorizations[0].partsText, '前轮刹车卡钳');
    assert.deepEqual(report.authorizations[0].items, [{ part: '前轮刹车卡钳', reason: '预检疑点' }],
      '旧快照没有授权 items 时，用报告 findings 里的同部位拆检原因回填');
    assert.equal(report.vehicleText, '大众 朗逸');
    assert.equal(report.noticeLines.length, 1, '注意事项按句拆成独立条目');
    assert.ok(report.publishedAtText);
  } finally {
    api.getOwnerTeardownReport = original;
    delete global.wx;
  }

  const ownerWxml = fs.readFileSync(path.join(ROOT, 'pages/owner/teardown/index.wxml'), 'utf8');
  assert.match(ownerWxml, /report\.abnormalFindings/);
  assert.match(ownerWxml, /report\.normalFindings/);
  assert.match(ownerWxml, /report\.unchecked/);
  assert.match(ownerWxml, /report\.authorizations/);
  assert.match(ownerWxml, /report\.noticeLines/);
  assert.match(ownerWxml, /拆检原因/);
  assert.doesNotMatch(ownerWxml, /为什么拆|拆完看什么|请您留意/, '车主拆检报告不再重复授权时的口语化说明');
  const diagnosisWxml = fs.readFileSync(path.join(ROOT, 'pages/owner/diagnosis/index.wxml'), 'utf8');
  assert.match(diagnosisWxml, /detail\.items/);
  assert.match(diagnosisWxml, /为什么必须拆/);
  assert.match(diagnosisWxml, /拆完看什么/);
});

test('拆检页接入悬浮对话；车主侧未拆检与未检查口径一致', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/teardown/index.wxml'), 'utf8');
  assert.match(wxml, /<agent-chat/);
  assert.match(wxml, /wx:if="\{\{view && !loading && !error && !finished\}\}"/);
  assert.match(wxml, /scene="\{\{agentScene\}\}"/);
  assert.match(wxml, /bind:agentactions="onAgentActions"/);
  assert.match(wxml, /assistantSuggestions/);
  assert.match(wxml, /confirmAssistantSuggestion/);
  assert.match(wxml, /dismissAssistantSuggestion/);
  assert.match(wxml, /abnormalResultItems/);
  assert.match(wxml, /goSupplementQuote/);
  assert.match(wxml, /teardown-hero/);
  assert.match(wxml, /车主已同意拆检/);
  assert.match(wxml, /bindtap="heroAction"/);
  assert.match(wxml, /bindtap="switchTab"/);
  assert.match(wxml, /activeTab === 'record'/);
  assert.match(wxml, /activeTab === 'report'/);
  assert.doesNotMatch(wxml, /拆检清单草稿/, '拆检页不再出现 AI 清单草稿');
  assert.doesNotMatch(wxml, /generatePlan/);
  assert.doesNotMatch(wxml, /decidePlanItem/);
  // 新增部位入口只挂在“发起拆检授权”候选区，已同意项头部卡片保持纯只读
  const agreeCard = wxml.slice(0, wxml.indexOf('<!-- 拆检授权'));
  assert.doesNotMatch(agreeCard, /openItemForm/, '已授权头部卡片不应出现手工登记/修改入口');
  const authCard = wxml.slice(wxml.indexOf('<!-- 拆检授权'));
  assert.match(authCard, /\+ 登记新部位/);
  assert.match(authCard, /openItemForm/);
  const json = JSON.parse(fs.readFileSync(path.join(ROOT, 'pages/teardown/index.json'), 'utf8'));
  assert.equal(json.usingComponents['agent-chat'], '/components/agent-chat/index');

  const ownerTeardown = fs.readFileSync(path.join(ROOT, 'pages/owner/teardown/index.wxml'), 'utf8');
  assert.match(ownerTeardown, /本次未拆检，不代表正常；如需补检请联系门店。/);
  assert.match(ownerTeardown, /item\.reason \|\| '本次未拆检'/);
  const ownerQuote = fs.readFileSync(path.join(ROOT, 'pages/owner/quote/index.wxml'), 'utf8');
  assert.match(ownerQuote, /teardownReport\.unchecked\.length/);
  assert.match(ownerQuote, /个部位本次未拆检，不代表正常，如需补检请联系门店。/);
  assert.match(ownerQuote, /本次未拆检的部位（以下部位本次没有拆检，不代表正常）/);
  assert.match(ownerQuote, /没检查过不代表正常，如需补检请联系门店。/);
  const reportComponent = fs.readFileSync(path.join(ROOT, 'components/precheck-report/index.wxml'), 'utf8');
  assert.match(reportComponent, /以下部位本次没有拆检，不代表正常。/);
  assert.match(reportComponent, /原因：\{\{item\.reason\}\}/);
});

test('拆检页对话上下文带当前草稿、授权状态与三要素', () => {
  installWx();
  const page = setupPage();
  try {
    page.applyView(teardownView({
      items: [
        item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed' }),
        item({ id: 'ti_2', part: '后轮刹车卡钳', editable: false, recordable: false, authorizationId: 'da_2', authorizationStatus: 'pending' }),
        item({ id: 'ti_3', part: '转向拉杆', source: 'manual', sourceLabel: '手工登记', sourceItemName: '' })
      ]
    }));
    page.setDraftResult({ currentTarget: { dataset: { index: 0, result: 'abnormal' } } });
    page.onFindingInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '活塞发卡' } });

    let context = page.buildAssistantContext();
    assert.equal(context.plate, '浙A12345');
    assert.equal(context.items.length, 3);
    assert.deepEqual({
      checklistKey: context.items[0].checklistKey,
      name: context.items[0].name,
      status: context.items[0].status,
      result: context.items[0].result,
      note: context.items[0].note,
      finding: context.items[0].finding,
      recordable: context.items[0].recordable,
      authorizationStatus: context.items[0].authorizationStatus
    }, {
      checklistKey: 'ti_1',
      name: '前轮刹车卡钳',
      status: 'abnormal',
      result: 'abnormal',
      note: '活塞发卡',
      finding: '活塞发卡',
      recordable: true,
      authorizationStatus: 'confirmed'
    });
    assert.equal(context.items[0].reason, '预检发现刹车片磨损接近极限');
    assert.equal(context.items[0].inspectTarget, '卡钳活塞是否发卡、刹车盘是否变形');
    assert.equal(context.items[1].recordable, false);
    assert.equal(context.items[1].authorizationStatus, 'pending');
    assert.equal(context.items[2].authorizationStatus, '');

    // 正常项不把旧备注带给模型。
    page.setData({ 'recordRows[0].draftResult': 'normal' });
    context = page.buildAssistantContext();
    assert.equal(context.items[0].status, 'normal');
    assert.equal(context.items[0].note, '');
    assert.equal(context.items[0].finding, '');
  } finally {
    delete global.wx;
  }
});

test('未拆检缺原因不能保存；正常项不留备注', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.saveTeardownResults;
  const sent = [];
  api.saveTeardownResults = async (orderId, payload) => {
    sent.push({ orderId, payload });
    const entry = payload.items[0];
    return teardownView({
      items: [item({
        id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed',
        result: entry.result, resultLabel: entry.result === 'normal' ? '拆检未见异常' : '本次未拆检', finding: entry.finding
      })]
    });
  };
  try {
    page.applyView(teardownView({
      items: [item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed' })]
    }));
    page.setDraftResult({ currentTarget: { dataset: { index: 0, result: 'unchecked' } } });
    const blocked = await page.saveResults();
    assert.equal(blocked, false);
    assert.equal(sent.length, 0, '未拆检缺原因不提交');
    assert.equal(page.data.formErrorVisible, true);
    assert.ok(page.data.formErrors.some((error) => /本次未拆检请写明原因/.test(error.message)));

    page.onFindingInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '车主暂不同意拆检' } });
    const saved = await page.saveResults();
    assert.equal(saved, true);
    assert.deepEqual(sent[0].payload, {
      items: [{ id: 'ti_1', result: 'unchecked', finding: '车主暂不同意拆检', photos: [] }]
    });

    page.setDraftResult({ currentTarget: { dataset: { index: 0, result: 'normal' } } });
    const savedNormal = await page.saveResults();
    assert.equal(savedNormal, true);
    assert.deepEqual(sent[1].payload, {
      items: [{ id: 'ti_1', result: 'normal', finding: '', photos: [] }]
    });
  } finally {
    api.saveTeardownResults = original;
    delete global.wx;
  }
});

test('拆检对话应用只写本地草稿：未授权跳过、冲突待选、逐项协商与撤回恢复照片', async () => {
  const wxCalls = installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalTrace = api.assistantTrace;
  const traces = [];
  api.assistantTrace = async (orderId, payload) => {
    traces.push({ orderId, payload });
    return { recorded: true };
  };
  try {
    page.applyView(teardownView({
      items: [
        item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed' }),
        item({
          id: 'ti_2', part: '后轮刹车卡钳', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed',
          result: 'abnormal', resultLabel: '拆检发现异常', finding: '卡钳活塞发卡'
        }),
        item({ id: 'ti_3', part: '转向拉杆', authorizationId: 'da_2', authorizationStatus: 'pending', recordable: false })
      ]
    }));

    await page.onAssistantApply({
      detail: {
        messageId: 'm_1',
        result: {
          intent: 'record',
          items: [
            { checklistKey: 'ti_1', name: '前轮刹车卡钳', status: 'abnormal', note: '活塞发卡', confidence: 'high', sourceIndex: 1 },
            { checklistKey: 'ti_2', name: '后轮刹车卡钳', status: 'normal', note: '', confidence: 'high', sourceIndex: 2 },
            { checklistKey: 'ti_3', name: '转向拉杆', status: 'normal', note: '', confidence: 'high', sourceIndex: 1 }
          ],
          photos: [
            { sourceIndex: 1, name: '前轮刹车卡钳', checklistKey: 'ti_1', kind: 'teardown' },
            { sourceIndex: 2, name: '后轮刹车卡钳', checklistKey: 'ti_2', kind: 'teardown' }
          ],
          custom: [
            { name: '前轮轴承', reason: '前轮有异响', inspectTarget: '轴承是否磨损', confidence: 'high', sourceIndex: 0 },
            { name: '平衡杆胶套', reason: '有异响', confidence: 'low', sourceIndex: 0 }
          ],
          removals: [{ name: '前轮刹车卡钳', reason: '想删掉' }]
        },
        photos: [
          { url: 'storage://p1', previewUrl: 'http://p1' },
          { url: 'storage://p2', previewUrl: 'http://p2' }
        ]
      }
    });

    // 只改页面草稿，已保存的工单结果保持原样。
    assert.equal(page.data.items[0].result, '', '未保存前不改工单结果');
    assert.equal(page.data.items[1].result, 'abnormal');
    const first = page.data.recordRows[0];
    assert.equal(first.draftResult, 'abnormal');
    assert.equal(first.draftFinding, '活塞发卡');
    assert.deepEqual(first.draftPhotos, [{ url: 'storage://p1', previewUrl: 'http://p1', caption: '' }]);
    const second = page.data.recordRows[1];
    assert.equal(second.draftResult, 'abnormal', '与已有草稿不一致不覆盖');
    assert.equal(second.draftFinding, '卡钳活塞发卡');

    const summary = page.data.assistantApplied;
    assert.match(summary.itemsText, /前轮刹车卡钳：拆检发现异常：活塞发卡/);
    assert.match(summary.skippedText, /转向拉杆（待车主确认授权，不能记录结果）/);
    assert.match(summary.skippedText, /前轮刹车卡钳（拆检结果不能删除，请在记录区直接改判）/);
    assert.match(summary.reviewText, /平衡杆胶套（拆检三要素不完整，请手工登记）/);
    assert.match(summary.customText, /新增拆检部位建议 1 项（前轮轴承）/);
    assert.match(summary.progressText, /发现异常请至少拍一张现场照片/);
    assert.equal(summary.advance.status, 'blocked');
    assert.deepEqual(summary.advance.choices, ['continue']);
    assert.equal(summary.undoable, true);
    assert.deepEqual(summary.undo.items.map((entry) => entry.checklistKey), ['ti_1']);
    assert.deepEqual(summary.undo.photoUrls, ['storage://p1']);
    assert.equal(summary.conflicts.length, 1);
    const conflict = summary.conflicts[0];
    assert.equal(conflict.kind, 'item');
    assert.equal(conflict.label, '后轮刹车卡钳');
    assert.equal(conflict.checklistKey, 'ti_2');
    assert.equal(conflict.status, 'pending');
    assert.equal(conflict.result, 'normal');
    assert.equal(conflict.note, '');
    assert.equal(conflict.photoUrl, 'storage://p2');
    assert.equal(conflict.currentText, '当前草稿：拆检发现异常：卡钳活塞发卡');
    assert.equal(conflict.nextText, 'AI 建议：拆检未见异常');
    assert.equal(page.data.assistantSuggestions.length, 1);
    assert.equal(page.data.assistantSuggestions[0].part, '前轮轴承');
    assert.equal(page.data.assistantSuggestions[0].reason, '前轮有异响');
    assert.equal(page.data.assistantSuggestions[0].inspectTarget, '轴承是否磨损');
    assert.equal(page.data.assistantSuggestions[0].confidenceLabel, '把握高');
    assert.equal(page.data.assistantSuggestions[0].requiresIndividualReview, true);
    assert.equal(traces.length, 1);
    assert.equal(traces[0].orderId, 'o1');
    assert.equal(traces[0].payload.messageId, 'm_1');
    assert.deepEqual(traces[0].payload.items, ['前轮刹车卡钳']);
    assert.deepEqual(traces[0].payload.custom, ['前轮轴承']);
    assert.equal(traces[0].payload.summary.conflicts.length, 1);

    // 对话上下文里带的是刚填的草稿结果。
    let context = page.buildAssistantContext();
    assert.equal(context.items[0].status, 'abnormal');
    assert.equal(context.items[0].note, '活塞发卡');

    // 采用新结果：写回草稿并带上照片，草稿补齐后推进按钮转为可保存。
    await page.onAssistantResolve({ detail: { messageId: 'm_1', conflictId: conflict.id, decision: 'accept' } });
    assert.equal(conflict.status, 'accepted');
    assert.equal(page.data.recordRows[1].draftResult, 'normal');
    assert.equal(page.data.recordRows[1].draftFinding, '');
    assert.deepEqual(page.data.recordRows[1].draftPhotos, [{ url: 'storage://p2', previewUrl: 'http://p2', caption: '' }]);
    assert.equal(page.data.assistantApplied.undoable, true);
    assert.ok(page.data.assistantApplied.undo.items.some((entry) => entry.checklistKey === 'ti_2' && entry.result === 'abnormal'));
    assert.equal(page.data.assistantApplied.advance.status, 'ready');
    assert.equal(page.data.assistantApplied.advance.nextLabel, '保存拆检结果');
    assert.match(page.data.assistantApplied.progressText, /拆检结果草稿已填好/);
    assert.equal(traces.length, 2);
    assert.equal(traces[1].payload.event, 'update');
    context = page.buildAssistantContext();
    assert.equal(context.items[1].status, 'normal');
    assert.equal(context.items[1].note, '');

    // 撤回只恢复草稿与照片，不动已保存结果。
    await page.onAssistantUndo({ detail: { messageId: 'm_1' } });
    assert.match(wxCalls.toasts[wxCalls.toasts.length - 1].title, /已撤回/);
    assert.equal(page.data.recordRows[0].draftResult, '');
    assert.equal(page.data.recordRows[0].draftFinding, '');
    assert.deepEqual(page.data.recordRows[0].draftPhotos, []);
    assert.equal(page.data.recordRows[1].draftResult, 'abnormal');
    assert.equal(page.data.recordRows[1].draftFinding, '卡钳活塞发卡');
    assert.deepEqual(page.data.recordRows[1].draftPhotos, []);
    assert.equal(page.data.assistantApplied.undoable, false);
    assert.match(page.data.assistantApplied.undoneText, /已撤回：前轮刹车卡钳、后轮刹车卡钳/);
    assert.equal(traces.length, 3);
    assert.equal(traces[2].payload.event, 'undo');
  } finally {
    api.assistantTrace = originalTrace;
    delete global.wx;
  }
});

test('拆检对话改动已保存到工单后不能撤回，提示页面直接修改', async () => {
  const wxCalls = installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalTrace = api.assistantTrace;
  const originalSave = api.saveTeardownResults;
  api.assistantTrace = async () => ({ recorded: true });
  api.saveTeardownResults = async () => teardownView({
    items: [item({
      id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed',
      result: 'abnormal', resultLabel: '拆检发现异常', finding: '活塞发卡',
      photos: [{ id: 'p1', url: 'storage://p1', previewUrl: 'http://p1' }]
    })]
  });
  try {
    page.applyView(teardownView({
      items: [item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed' })]
    }));
    await page.onAssistantApply({
      detail: {
        messageId: 'm_saved',
        result: {
          intent: 'record',
          items: [{ checklistKey: 'ti_1', name: '前轮刹车卡钳', status: 'abnormal', note: '活塞发卡', confidence: 'high', sourceIndex: 1 }],
          photos: [{ sourceIndex: 1, name: '前轮刹车卡钳', checklistKey: 'ti_1', kind: 'teardown' }]
        },
        photos: [{ url: 'storage://p1', previewUrl: 'http://p1' }]
      }
    });
    assert.equal(page.data.assistantApplied.undoable, true);
    const saved = await page.saveResults();
    assert.equal(saved, true);
    assert.equal(page.data.items[0].result, 'abnormal');

    await page.onAssistantUndo({ detail: { messageId: 'm_saved' } });
    assert.match(wxCalls.toasts[wxCalls.toasts.length - 1].title, /已保存到工单，不能通过对话撤回/);
    assert.equal(page.data.recordRows[0].draftResult, 'abnormal');
    assert.equal(page.data.recordRows[0].draftFinding, '活塞发卡');
  } finally {
    api.assistantTrace = originalTrace;
    api.saveTeardownResults = originalSave;
    delete global.wx;
  }
});

test('对话推进：先保存拆检结果，异常项带出增项进入补充报价页', async () => {
  const wxCalls = installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalTrace = api.assistantTrace;
  const originalSave = api.saveTeardownResults;
  const originalSaveItems = api.saveTeardownItems;
  const originalPublish = api.publishTeardownReport;
  api.assistantTrace = async () => ({ recorded: true });
  const savedPayloads = [];
  api.saveTeardownResults = async (orderId, payload) => {
    savedPayloads.push({ orderId, payload });
    return teardownView({
      items: [
        item({
          id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed',
          result: 'abnormal', resultLabel: '拆检发现异常', finding: '活塞发卡',
          photos: [{ id: 'p1', url: 'storage://p1', previewUrl: 'http://p1' }]
        }),
        item({ id: 'ti_4', part: '前轮轴承', reason: '前轮有异响', inspectTarget: '轴承是否磨损', source: 'manual', sourceLabel: '手工登记', sourceItemName: '', editable: true })
      ],
      canPublish: true
    });
  };
  let publishCount = 0;
  api.publishTeardownReport = async () => {
    publishCount += 1;
    return Object.assign(teardownView({
      items: [item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed', result: 'abnormal', resultLabel: '拆检发现异常', finding: '活塞发卡', photos: [{ id: 'p1', url: 'storage://p1' }] })],
      latestReport: { id: 'tr_1', version: 1, summary: { total: 1, abnormal: 1, normal: 0, unchecked: 0 } },
      reports: [{ id: 'tr_1', version: 1 }]
    }), { id: 'tr_1', version: 1 });
  };
  const itemPayloads = [];
  api.saveTeardownItems = async (orderId, payload) => {
    itemPayloads.push({ orderId, payload });
    return teardownView({
      items: [
        item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed' }),
        item({ id: 'ti_4', part: '前轮轴承', reason: '前轮有异响', inspectTarget: '轴承是否磨损', source: 'manual', sourceLabel: '手工登记', sourceItemName: '', editable: true })
      ]
    });
  };
  try {
    page.applyView(teardownView({
      items: [item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed' })]
    }));
    await page.onAssistantApply({
      detail: {
        messageId: 'm_1',
        result: {
          intent: 'record',
          items: [{ checklistKey: 'ti_1', name: '前轮刹车卡钳', status: 'abnormal', note: '活塞发卡', confidence: 'high', sourceIndex: 1 }],
          photos: [{ sourceIndex: 1, name: '前轮刹车卡钳', checklistKey: 'ti_1', kind: 'teardown' }],
          custom: [{ name: '前轮轴承', reason: '前轮有异响', inspectTarget: '轴承是否磨损', confidence: 'high', sourceIndex: 0 }]
        },
        photos: [{ url: 'storage://p1', previewUrl: 'http://p1' }]
      }
    });
    assert.equal(page.data.assistantApplied.advance.status, 'ready');
    assert.equal(page.data.assistantApplied.advance.nextLabel, '保存拆检结果');
    assert.match(page.data.assistantApplied.progressText, /草稿已填好/);
    assert.equal(savedPayloads.length, 0, '对话应用只改草稿，不直接保存');

    // 新部位建议逐项确认才进清单，并保留其他部位的草稿。
    const suggestion = page.data.assistantSuggestions[0];
    await page.confirmAssistantSuggestion({ currentTarget: { dataset: { id: suggestion.id } } });
    assert.deepEqual(itemPayloads[0], {
      orderId: 'o1',
      payload: {
        items: [{
          id: '',
          part: '前轮轴承',
          reason: '前轮有异响',
          inspectTarget: '轴承是否磨损',
          source: 'manual',
          sourceItemName: ''
        }]
      }
    });
    assert.equal(page.data.items.length, 2);
    assert.equal(page.data.items[1].part, '前轮轴承');
    assert.equal(page.data.assistantSuggestions.length, 0);
    assert.equal(page.data.recordRows[0].draftResult, 'abnormal', '确认建议不丢已有草稿');
    assert.equal(page.data.recordRows[0].draftFinding, '活塞发卡');
    assert.equal(page.data.recordRows[0].draftPhotos.length, 1);
    assert.match(wxCalls.toasts[wxCalls.toasts.length - 1].title, /已记入拆检清单，需单独发起授权/);
    const contextAfterAdd = page.buildAssistantContext();
    assert.equal(contextAfterAdd.items.length, 2);
    assert.equal(contextAfterAdd.items[1].authorizationStatus, '');

    // 第一次推进：保存草稿；异常项让下一步变成「去报价页带出增项」。
    await page.onAssistantAdvance({ detail: { messageId: 'm_1', action: 'next' } });
    assert.equal(savedPayloads.length, 1);
    assert.deepEqual(savedPayloads[0].payload, {
      items: [{ id: 'ti_1', result: 'abnormal', finding: '活塞发卡', photos: [{ url: 'storage://p1', caption: '' }] }]
    });
    assert.equal(page.data.assistantApplied.advance.status, 'ready');
    assert.equal(page.data.assistantApplied.advance.nextLabel, '去报价');
    assert.match(page.data.assistantApplied.progressText, /异常项可以带到报价页作为检测发现/);
    assert.equal(page.data.abnormalResultItems.length, 1);
    assert.equal(page.data.abnormalResultItems[0].part, '前轮刹车卡钳');
    assert.equal(page.data.abnormalResultItems[0].finding, '活塞发卡');

    // 第二次推进：打开补充报价页，带出拆检异常。
    await page.onAssistantAdvance({ detail: { messageId: 'm_1', action: 'next' } });
    assert.equal(publishCount, 0, '有异常项时先带去报价，不发布报告');
    assert.equal(page.data.assistantApplied.advance.status, 'done');
    assert.equal(page.data.assistantApplied.advance.nextUrl, '/pages/quote/edit/index?id=o1&kind=supplement');
    assert.equal(page.data.assistantApplied.advance.nextUrlLabel, '去报价');
    assert.match(page.data.assistantApplied.advance.hint, /已打开报价页/);
    assert.ok(wxCalls.navigate.includes('/pages/quote/edit/index?id=o1&kind=supplement'));

    // 工单结束后对话不再改动页面，也不再跳转。
    page.applyView(teardownView({
      finished: true,
      items: [item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed', result: 'abnormal', finding: '活塞发卡' })]
    }));
    const beforeRows = JSON.stringify(page.data.recordRows);
    await page.onAssistantApply({
      detail: {
        messageId: 'm_after',
        result: { intent: 'record', items: [{ checklistKey: 'ti_1', name: '前轮刹车卡钳', status: 'normal', note: '', confidence: 'high', sourceIndex: 1 }] },
        photos: []
      }
    });
    assert.equal(JSON.stringify(page.data.recordRows), beforeRows);
    const navigatedBefore = wxCalls.navigate.length;
    page.goSupplementQuote();
    await page.onAssistantAdvance({ detail: { messageId: 'm_1', action: 'next' } });
    assert.equal(wxCalls.navigate.length, navigatedBefore);
  } finally {
    api.assistantTrace = originalTrace;
    api.saveTeardownResults = originalSave;
    api.saveTeardownItems = originalSaveItems;
    api.publishTeardownReport = originalPublish;
    delete global.wx;
  }
});

test('对话推进：没有异常项时保存后不再发布报告，按已确认报价分流去重新报价或直接施工；继续只提示补齐', async () => {
  const calls = installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalTrace = api.assistantTrace;
  const originalSave = api.saveTeardownResults;
  const originalPublish = api.publishTeardownReport;
  api.assistantTrace = async () => ({ recorded: true });
  let saveCount = 0;
  api.saveTeardownResults = async () => {
    saveCount += 1;
    return teardownView({
      items: [item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed', result: 'normal', resultLabel: '拆检未见异常' })],
      canPublish: true,
      hasConfirmedRepairItems: false,
      latestReport: { id: 'tr_1', version: 1, summary: { total: 1, abnormal: 0, normal: 1, unchecked: 0 } }
    });
  };
  let publishCount = 0;
  api.publishTeardownReport = async () => {
    publishCount += 1;
    return teardownView({});
  };
  try {
    page.applyView(teardownView({
      items: [item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed' })]
    }));
    await page.onAssistantApply({
      detail: {
        messageId: 'm_2',
        result: {
          intent: 'record',
          items: [{ checklistKey: 'ti_1', name: '前轮刹车卡钳', status: 'normal', note: '模型备注应清空', confidence: 'high', sourceIndex: 1 }],
          photos: []
        },
        photos: []
      }
    });
    assert.equal(page.data.recordRows[0].draftResult, 'normal');
    assert.equal(page.data.recordRows[0].draftFinding, '', '正常项不留备注');
    assert.equal(page.data.assistantApplied.advance.nextLabel, '保存拆检结果');

    await page.onAssistantAdvance({ detail: { messageId: 'm_2', action: 'continue' } });
    assert.match(calls.toasts[calls.toasts.length - 1].title, /继续补齐拆检结果/);
    assert.equal(saveCount, 0);

    await page.onAssistantAdvance({ detail: { messageId: 'm_2', action: 'next' } });
    assert.equal(saveCount, 1);
    assert.equal(page.data.assistantApplied.advance.status, 'ready');
    assert.equal(page.data.assistantApplied.advance.nextLabel, '去报价');
    assert.equal(page.data.abnormalResultItems.length, 0);

    // 拆检结果记全后报告已自动生成，推进时不再单独调用发布报告，直接带去报价页新增项目。
    await page.onAssistantAdvance({ detail: { messageId: 'm_2', action: 'next' } });
    assert.equal(publishCount, 0);
    assert.equal(page.data.assistantApplied.advance.status, 'done');
    assert.match(page.data.assistantApplied.progressText, /拆检结果已保存且未见异常/);
    assert.match(page.data.assistantApplied.advance.nextUrl, /pages\/quote\/edit\/index\?id=o1&kind=supplement/);
    assert.match(calls.navigate[calls.navigate.length - 1], /pages\/quote\/edit\/index\?id=o1&kind=supplement/);

    // 已有车主确认的施工项目时：未见异常保存后直接回工单安排施工，不进报价页。
    page.applyView(teardownView({
      items: [item({ id: 'ti_1', editable: false, recordable: true, authorizationId: 'da_1', authorizationStatus: 'confirmed', result: 'normal', resultLabel: '拆检未见异常' })],
      hasConfirmedRepairItems: true,
      latestReport: { id: 'tr_1', version: 1, summary: { total: 1, abnormal: 0, normal: 1, unchecked: 0 } }
    }));
    await page.onAssistantAdvance({ detail: { messageId: 'm_3', action: 'next' } });
    assert.equal(publishCount, 0);
    assert.equal(page.data.assistantApplied.advance.status, 'done');
    assert.equal(page.data.assistantApplied.advance.nextUrlLabel, '去工单安排施工');
    assert.match(page.data.assistantApplied.advance.nextUrl, /pages\/order\/detail\/index\?id=o1/);
    assert.match(calls.navigate[calls.navigate.length - 1], /pages\/order\/detail\/index\?id=o1/);
  } finally {
    api.assistantTrace = originalTrace;
    api.saveTeardownResults = originalSave;
    api.publishTeardownReport = originalPublish;
    delete global.wx;
  }
});
