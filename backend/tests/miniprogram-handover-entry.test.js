const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '../..');

function loadDetail(roles = ['advisor']) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, 'pages/order/detail/index.js');
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    Object.keys(patch).forEach((key) => { this.data[key] = patch[key]; });
    if (callback) callback();
  };
  global.getApp = () => ({ globalData: { user: { id: 'u1', roles }, env: 'api' } });
  global.wx = {
    showToast(options) { page.__toast = options; },
    navigateTo(options) { page.__navigation = options; },
    pageScrollTo() {}
  };
  return page;
}

function order(patch = {}) {
  return {
    id: 'o_a98j6', plate: '浙A·A98J6', stage: 'repair', workflowStatus: 'repairing',
    precheckCompletedAt: 1, startedAt: new Date(), repairCompletedAt: null,
    qualityStatus: '', finalInspection: { declared: false },
    mainQuote: { id: 'q1', status: 'confirmed', lines: [] }, quotes: [], supplements: [],
    photos: [], inspectionItems: [], timeline: [], diagnosticAuthorizations: [],
    settlement: null, amounts: {}, ...patch
  };
}

test('施工中的详情页只显示交车准备清单，不显示提前办理按钮', () => {
  const page = loadDetail();
  page.applyOrder(order());
  assert.equal(page.data.handoverReady, false);
  assert.equal(page.data.handoverPendingCount, 3);
  assert.equal(page.data.handoverChecklist[1].key, 'repair');
  assert.equal(page.data.handoverChecklist[1].done, false);
  assert.equal(page.data.handoverChecklist[3].key, 'settlement');

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/order/detail/index.wxml'), 'utf8');
  assert.match(wxml, /wx:if="\{\{handoverReady && canHandover\}\}"/);
  assert.doesNotMatch(wxml, /order\.mainQuote && order\.mainQuote\.status === 'confirmed'"\)\}\}" class="btn btn--block" bindtap="goHandover"/);
});

test('未就绪时即使直接调用 goHandover 也不会进入长表单', () => {
  const page = loadDetail();
  page.orderId = 'o_a98j6';
  page.applyOrder(order());
  page.goHandover();
  assert.equal(page.__navigation, undefined);
  assert.match(page.__toast.title, /施工完成并已送检/);
});

test('全部就绪后详情页允许进入交车核验', () => {
  const page = loadDetail();
  page.orderId = 'o_ready';
  page.applyOrder(order({
    workflowStatus: 'paid', repairCompletedAt: new Date(), qualityStatus: 'passed',
    finalInspection: { declared: true },
    settlement: { kind: 'repair', status: 'settled' }
  }));
  assert.equal(page.data.handoverReady, true);
  page.goHandover();
  assert.equal(page.__navigation.url, '/pages/handover/index?id=o_ready');
});

test('点击施工待办在已开工时进入施工留证，结算待办进入结算页', () => {
  const page = loadDetail();
  page.orderId = 'o_a98j6';
  page.applyOrder(order());
  page.goHandoverStep({ currentTarget: { dataset: { action: 'repair' } } });
  assert.equal(page.__navigation.url, '/pages/work-evidence/index?id=o_a98j6');
  page.goHandoverStep({ currentTarget: { dataset: { action: 'settlement' } } });
  assert.equal(page.__navigation.url, '/pages/settlement/index?id=o_a98j6');
});
