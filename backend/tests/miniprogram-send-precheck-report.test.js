const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

function loadPage(relativePath, roles = ['owner']) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  global.getApp = () => ({
    globalData: {
      user: { id: 'u_001', roles },
      store: { id: 's_001' },
      env: 'api',
      authMode: 'mock'
    }
  });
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

function installWx(overrides = {}) {
  const calls = { navigations: [], modals: [], clipboard: [], toasts: [], loading: [] };
  global.wx = {
    navigateTo: (opts) => calls.navigations.push(opts),
    redirectTo: (opts) => calls.navigations.push(opts),
    navigateBack: () => calls.navigations.push({ navigateBack: true }),
    showModal: (opts) => {
      calls.modals.push(opts);
      if (opts.success) opts.success({ confirm: false, cancel: true });
    },
    showToast: (opts) => calls.toasts.push(opts),
    showLoading: (opts) => calls.loading.push(opts),
    hideLoading() {},
    setClipboardData: (opts) => { calls.clipboard.push(opts); if (opts.success) opts.success(); },
    ...overrides
  };
  return calls;
}

function publishedReport(overrides = {}) {
  return {
    id: 'r_pre',
    scope: 'precheck',
    scopeLabel: '预检报告',
    version: 1,
    publishedAt: Date.UTC(2027, 0, 1, 2, 0, 0),
    ...overrides
  };
}

function quoteReadyOrder(patch = {}) {
  return {
    id: 'o_quote_ready',
    plate: '浙A·Q1234',
    brand: '大众',
    model: '朗逸',
    mileage: '6万公里',
    workflowStatus: 'quote_ready',
    stage: 'quote',
    precheckCompletedAt: 1,
    precheckReports: [],
    mainQuote: null,
    quotes: [],
    supplements: [],
    photos: [],
    inspectionItems: [],
    timeline: [],
    ...patch
  };
}

function flush(times = 3) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i += 1) {
    chain = chain.then(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return chain;
}

test('预检完成后，工单详情/工作台/报告页都有明显的发送检测报告入口', () => {
  const detailWxml = fs.readFileSync(path.join(ROOT, 'pages/order/detail/index.wxml'), 'utf8');
  assert.match(detailWxml, /bindtap="sendPrecheckReport"/);
  assert.match(detailWxml, /发送检测报告给车主/);
  assert.doesNotMatch(detailWxml, /wx:if="\{\{order\.precheckReports && order\.precheckReports\.length\}\}"[\s\S]{0,300}发送检查报告给车主/);

  const workbenchWxml = fs.readFileSync(path.join(ROOT, 'pages/workbench/index.wxml'), 'utf8');
  assert.match(workbenchWxml, /focus\.workflowStatus === 'quote_ready'[\s\S]{0,80}bindtap="sendFocusReport"[\s\S]{0,60}发送检测报告/);

  const reportWxml = fs.readFileSync(path.join(ROOT, 'pages/precheck-report/index.wxml'), 'utf8');
  assert.match(reportWxml, /bindtap="createShareLink">发送检测报告给车主/);
  assert.match(reportWxml, /bindtap="publishAndSend"[\s\S]{0,80}发布并发送给车主/);
});

test('工单详情发送检测报告：未发布先自动发布再生成车主分享链接，已发布直接生成', async () => {
  const api = require('../../services/api');
  const calls = installWx();
  const originalPublish = api.publishPrecheckReport;
  const originalCreate = api.createOwnerLink;
  const originalGetOrder = api.getOrder;
  let publishCount = 0;
  const requests = [];
  api.publishPrecheckReport = () => { publishCount += 1; return Promise.resolve({ scopeLabel: '预检报告' }); };
  api.createOwnerLink = (orderId, scope) => {
    requests.push({ orderId, scope });
    return Promise.resolve({ path: '/pages/owner/precheck/index?token=pre-token', token: 'pre-token', scope });
  };
  api.getOrder = () => Promise.resolve(quoteReadyOrder({ precheckReports: [publishedReport()] }));
  const page = loadPage('pages/order/detail/index.js');
  page.orderId = 'o_quote_ready';
  page.setData({ order: quoteReadyOrder(), perm: { orderRead: true, precheckWrite: true } });
  try {
    page.sendPrecheckReport();
    await flush();
    assert.equal(publishCount, 1, '未发布时应先发布报告');
    assert.deepEqual(requests[0], { orderId: 'o_quote_ready', scope: 'precheck' });
    assert.equal(page.data.ownerLink.path, '/pages/owner/precheck/index?token=pre-token');
    assert.equal(page.data.sendingReport, false);
    assert.equal(calls.toasts.filter((t) => /无法/.test(t.title || '')).length, 0);

    page.setData({ order: quoteReadyOrder({ precheckReports: [publishedReport()] }), ownerLink: null });
    page.sendPrecheckReport();
    await flush();
    assert.equal(publishCount, 1, '已有报告时不应重复发布');
    assert.equal(requests.length, 2);
    assert.equal(page.data.ownerLink.path, '/pages/owner/precheck/index?token=pre-token');
  } finally {
    api.publishPrecheckReport = originalPublish;
    api.createOwnerLink = originalCreate;
    api.getOrder = originalGetOrder;
  }
});

test('工单详情发送检测报告：发布校验失败时弹窗说明原因并可去报告页处理', async () => {
  const api = require('../../services/api');
  const calls = installWx({
    showModal: (opts) => {
      calls.modals.push(opts);
      if (opts.success) opts.success({ confirm: true, cancel: false });
    }
  });
  const originalPublish = api.publishPrecheckReport;
  const originalCreate = api.createOwnerLink;
  let created = 0;
  api.publishPrecheckReport = () => Promise.reject(new Error('还有 1 项异常未选择处理结论'));
  api.createOwnerLink = () => { created += 1; return Promise.resolve({ path: '/should-not' }); };
  const page = loadPage('pages/order/detail/index.js');
  page.orderId = 'o_quote_ready';
  page.setData({ order: quoteReadyOrder(), perm: { orderRead: true, precheckWrite: true } });
  try {
    page.sendPrecheckReport();
    await flush();
    assert.equal(created, 0);
    assert.equal(calls.modals.length, 1);
    assert.match(calls.modals[0].title, /暂时无法发送检测报告/);
    assert.match(calls.modals[0].content, /异常未选择处理结论/);
    assert.match(calls.navigations[0].url, /\/pages\/precheck-report\/index\?id=o_quote_ready/);
    assert.equal(page.data.sendingReport, false);
  } finally {
    api.publishPrecheckReport = originalPublish;
    api.createOwnerLink = originalCreate;
  }
});

test('工作台优先卡：待报价工单可直接发送检测报告，并自动发布未发布报告', async () => {
  const api = require('../../services/api');
  const calls = installWx();
  const originalPublish = api.publishPrecheckReport;
  const originalCreate = api.createOwnerLink;
  let publishCount = 0;
  const requests = [];
  api.publishPrecheckReport = () => { publishCount += 1; return Promise.resolve({ scopeLabel: '预检报告' }); };
  api.createOwnerLink = (orderId, scope) => {
    requests.push({ orderId, scope });
    return Promise.resolve({ path: '/pages/owner/precheck/index?token=wb-token', token: 'wb-token', scope });
  };
  const page = loadPage('pages/workbench/index.js');
  page.setData({
    perm: { orderRead: true },
    focus: {
      id: 'o_quote_ready',
      workflowStatus: 'quote_ready',
      precheckReports: [],
      reportPublished: false
    }
  });
  try {
    page.sendFocusReport();
    await flush();
    assert.equal(publishCount, 1);
    assert.deepEqual(requests[0], { orderId: 'o_quote_ready', scope: 'precheck' });
    assert.equal(page.data.ownerLinkTitle, '发送车辆检查报告');
    assert.equal(page.data.ownerLink.path, '/pages/owner/precheck/index?token=wb-token');
    assert.equal(page.data.ownerLinkCanFaceConfirm, false);
    assert.deepEqual(page.data.availableReports, []);
    assert.equal(page.data.focus.reportPublished, true);
    assert.equal(calls.toasts.filter((t) => /无法/.test(t.title || '')).length, 0);

    page.setData({ focus: { id: 'o_quote_ready', workflowStatus: 'quote_ready', precheckReports: [publishedReport()], reportPublished: true } });
    page.sendFocusReport();
    await flush();
    assert.equal(publishCount, 1, '已有已发布报告时直接生成链接');
    assert.equal(requests.length, 2);
  } finally {
    api.publishPrecheckReport = originalPublish;
    api.createOwnerLink = originalCreate;
  }
});

test('报告预览页：未发布时点“发布并发送给车主”直接发布并弹出微信分享入口', async () => {
  const api = require('../../services/api');
  const calls = installWx();
  const originalPublish = api.publishPrecheckReport;
  const originalCreate = api.createOwnerLink;
  const originalGetReport = api.getPrecheckReport;
  const originalGetOrder = api.getOrder;
  let publishCount = 0;
  api.publishPrecheckReport = () => { publishCount += 1; return Promise.resolve({ scopeLabel: '预检报告' }); };
  api.createOwnerLink = (orderId, scope) => {
    assert.equal(orderId, 'o_quote_ready');
    assert.equal(scope, 'precheck');
    return Promise.resolve({ token: 'report-token', scope: 'precheck' });
  };
  api.getPrecheckReport = () => Promise.resolve({
    latest: publishedReport(),
    report: null,
    scopeChoices: [{ key: 'precheck', label: '预检报告', desc: '' }],
    defaultScope: 'precheck',
    canPublish: true,
    missingHandling: []
  });
  api.getOrder = () => Promise.resolve(quoteReadyOrder({ precheckReports: [publishedReport()] }));
  const page = loadPage('pages/precheck-report/index.js');
  page.setData({
    orderId: 'o_quote_ready',
    precheckCompleted: true,
    missingHandling: [],
    selectedScope: 'precheck',
    canWrite: true,
    canPublish: true,
    perm: { precheckWrite: true, orderRead: true }
  });
  try {
    page.publishAndSend();
    await flush(5);
    assert.equal(publishCount, 1);
    assert.equal(page.data.sharePath, '/pages/owner/precheck/index?token=report-token');
    assert.equal(page.data.ownerLink.path, '/pages/owner/precheck/index?token=report-token');
    assert.equal(page.data.publishing, false);
    assert.equal(calls.toasts.filter((t) => /无法|发布失败/.test(t.title || '')).length, 0);
  } finally {
    api.publishPrecheckReport = originalPublish;
    api.createOwnerLink = originalCreate;
    api.getPrecheckReport = originalGetReport;
    api.getOrder = originalGetOrder;
  }
});
