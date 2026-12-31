const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

function loadPage(relativePath, options = {}) {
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
  if (options.roles) {
    global.getApp = () => ({
      globalData: {
        user: { id: options.userId || 'u_001', roles: options.roles },
        env: 'api',
        authMode: 'mock'
      }
    });
  }
  return page;
}

function installWx(overrides = {}) {
  const calls = { navigations: [], modals: [], clipboard: [], toasts: [], loading: [] };
  global.wx = {
    navigateTo: (opts) => calls.navigations.push(opts),
    redirectTo: (opts) => calls.navigations.push(opts),
    navigateBack: () => calls.navigations.push({ navigateBack: true }),
    showModal: (opts) => { calls.modals.push(opts); if (opts.success) opts.success({ confirm: false, cancel: true }); },
    showToast: (opts) => calls.toasts.push(opts),
    showLoading: (opts) => calls.loading.push(opts),
    hideLoading() {},
    setClipboardData: (opts) => { calls.clipboard.push(opts); if (opts.success) opts.success(); },
    ...overrides
  };
  return calls;
}

function pendingOrder(patch = {}) {
  return {
    id: 'o_a98j6',
    plate: '浙A·A98J6',
    workflowStatus: 'quote_pending',
    stage: 'quote',
    precheckCompletedAt: 1,
    mainQuote: { id: 'q_main', kind: 'main', status: 'sent', total: 60000, lines: [] },
    quotes: [{ id: 'q_main', kind: 'main', status: 'sent', total: 60000, lines: [] }],
    supplements: [],
    photos: [],
    inspectionItems: [],
    timeline: [],
    ...patch
  };
}

function publishedReport(overrides = {}) {
  return {
    id: 'r_pre',
    scope: 'precheck',
    scopeLabel: '预检报告',
    version: 1,
    publishedAt: Date.UTC(2026, 11, 9, 2, 0, 0),
    ...overrides
  };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('工作台待确认主按钮生成车主本人链接，不再直接进入门店代确认', async () => {
  const api = require('../../services/api');
  const calls = installWx();
  global.getApp = () => ({
    globalData: {
      user: { id: 'u_001', roles: ['advisor'] },
      store: { id: 's_001' },
      env: 'api',
      authMode: 'mock'
    }
  });
  const page = loadPage('pages/workbench/index.js');
  page.setData({
    focus: {
      id: 'o_a98j6', workflowStatus: 'quote_pending', quoteId: 'q_main', primaryText: '发送给车主确认',
      precheckReports: [publishedReport()],
      quotes: [{ id: 'q_main', kind: 'main', status: 'sent', precheckReportId: 'r_pre' }]
    },
    perm: { orderRead: true, quoteConfirm: true }
  });
  const original = api.createOwnerLink;
  let request = null;
  api.createOwnerLink = (orderId, scope, quoteId, authorizationId, reportId) => {
    request = { orderId, scope, quoteId, reportId };
    return Promise.resolve({ path: '/pages/owner/quote/index?token=owner-token', token: 'owner-token', scope: 'quote' });
  };
  try {
    page.goFocus();
    await flush();
    assert.deepEqual(request, { orderId: 'o_a98j6', scope: 'quote', quoteId: 'q_main', reportId: 'r_pre' });
    assert.equal(page.data.selectedReportLabel, '预检报告');
    assert.equal(calls.navigations.length, 0, '不得直接跳门店代确认页');
    assert.equal(page.data.ownerLink.path, '/pages/owner/quote/index?token=owner-token');
    assert.match(page.data.ownerLinkTitle, /车主本人/);
    assert.equal(page.data.ownerLinkCanFaceConfirm, true);

    const share = page.onShareAppMessage();
    assert.equal(share.path, '/pages/owner/quote/index?token=owner-token');

    page.copyOwnerPath();
    assert.equal(calls.clipboard[0].data, '/pages/owner/quote/index?token=owner-token');

    page.goFaceConfirm();
    assert.equal(calls.navigations.length, 1);
    assert.match(calls.navigations[0].url, /\/pages\/confirm\/index\?id=o_a98j6&mode=face&quoteId=q_main/);

    page.setData({ ownerLink: { path: '/pages/owner/quote/index?token=owner-token' } });
    page.goFocusOrder();
    assert.equal(page.data.ownerLink, null);
    assert.equal(calls.navigations.length, 2);
    assert.match(calls.navigations[1].url, /\/pages\/order\/detail\/index\?id=o_a98j6/);
  } finally {
    api.createOwnerLink = original;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('工作台增项主链接携带待确认增项 ID，避免发给主报价', async () => {
  const api = require('../../services/api');
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/workbench/index.js');
  page.setData({
    focus: {
      id: 'o_a98j6', workflowStatus: 'supplement_pending', quoteId: 'q_supp_2',
      precheckReports: [publishedReport({ id: 'r_sup', scope: 'supplement', scopeLabel: '增项检查报告' })],
      quotes: [
        { id: 'q_supp_2', kind: 'supplement', status: 'sent', precheckReportId: 'r_sup' },
        { id: 'q_main', kind: 'main', status: 'sent', precheckReportId: 'r_pre' }
      ]
    },
    perm: { orderRead: true, quoteConfirm: true }
  });
  const original = api.createOwnerLink;
  let request = null;
  api.createOwnerLink = (orderId, scope, quoteId, authorizationId, reportId) => {
    request = { orderId, scope, quoteId, reportId };
    return Promise.resolve({ path: '/pages/owner/quote/index?token=supp', scope: 'quote' });
  };
  try {
    page.goFocus();
    await flush();
    assert.deepEqual(request, { orderId: 'o_a98j6', scope: 'quote', quoteId: 'q_supp_2', reportId: 'r_sup' });
    assert.match(page.data.ownerLinkTitle, /报价单/);
  } finally {
    api.createOwnerLink = original;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('工单详情首屏主动作是车主链接，当面代确认独立且权限收敛', () => {
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/order/detail/index.js');
  page.setData({ currentRoles: ['advisor'], perm: { quoteWrite: true, quoteConfirm: true, orderRead: true } });
  const order = pendingOrder();
  page.applyOrder(order);
  const main = page.data.workflowActions.find((action) => action.key === 'ownerQuote');
  const face = page.data.workflowActions.find((action) => action.key === 'confirmFace');
  assert.equal(main.style, 'primary');
  assert.match(main.label, /发车主确认|车主本人/);
  assert.equal(main.scope, 'quote');
  assert.match(face.label, /当面确认/);

  const staffPage = loadPage('pages/order/detail/index.js', { roles: ['staff'] });
  staffPage.applyOrder(order);
  assert.ok(staffPage.data.workflowActions.some((action) => action.key === 'ownerQuote'), '员工可发送车主确认链接');
  assert.ok(staffPage.data.workflowActions.some((action) => action.key === 'confirmFace'), '员工可当面代车主确认');

  const noRolePage = loadPage('pages/order/detail/index.js', { roles: [] });
  noRolePage.applyOrder(order);
  assert.deepEqual(noRolePage.data.workflowActions, [], '无角色时不暴露任何业务动作');

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/order/detail/index.wxml'), 'utf8');
  assert.match(wxml, /data-key="\{\{item\.key\}\}"/);
  assert.match(wxml, /bindtap="onWorkflowAction"/);
  assert.match(wxml, /发车主确认|发送给车主本人确认|发送车主本人确认/);
});

test('详情页车主主动作调用 owner-link，不再直接导航到 face 页', async () => {
  const api = require('../../services/api');
  const calls = installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/order/detail/index.js');
  page.orderId = 'o_a98j6';
  page.setData({ order: pendingOrder({ precheckReports: [publishedReport()] }), currentRoles: ['advisor'], perm: { orderRead: true, quoteConfirm: true } });
  const original = api.createOwnerLink;
  let ownerRequest = null;
  api.createOwnerLink = (orderId, scope, quoteId, authorizationId, reportId) => {
    ownerRequest = { orderId, scope, quoteId, reportId };
    return Promise.resolve({ path: '/pages/owner/quote/index?token=x', scope: 'quote' });
  };
  try {
    page.onWorkflowAction({ currentTarget: { dataset: { key: 'ownerQuote', quoteId: '' } } });
    await flush();
    assert.equal(calls.navigations.length, 0);
    assert.equal(ownerRequest.reportId, 'r_pre');
    assert.equal(page.data.selectedReportLabel, '预检报告');
    assert.equal(page.data.ownerLink.path, '/pages/owner/quote/index?token=x');
    assert.equal(page.data.ownerLinkTitle, '发送报价给车主');

    page.onWorkflowAction({ currentTarget: { dataset: { key: 'confirmFace', quoteId: 'q_main' } } });
    assert.equal(calls.navigations.length, 1);
    assert.match(calls.navigations[0].url, /mode=face&quoteId=q_main/);
  } finally {
    api.createOwnerLink = original;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('门店代确认必须二次确认，取消时不发写请求', async () => {
  const api = require('../../services/api');
  const calls = installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/confirm/index.js');
  page.setData({
    orderId: 'o_a98j6', quoteId: 'q_main', mode: 'face', submitting: false, confirmed: false,
    quote: { id: 'q_main', kind: 'main', status: 'sent', lines: [] }
  });
  const original = api.confirmQuoteById;
  let writes = 0;
  api.confirmQuoteById = () => { writes += 1; return Promise.resolve({ quotes: [] }); };
  try {
    page.confirm();
    assert.equal(calls.modals.length, 1);
    assert.match(calls.modals[0].content, /门店当面确认/);
    assert.equal(writes, 0);
  } finally {
    api.confirmQuoteById = original;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

function quoteEditPageForSubmit() {
  const page = loadPage('pages/quote/edit/index.js');
  page.setData({
    orderId: 'o_a98j6',
    quoteKind: 'main',
    isSupplement: false,
    readOnly: false,
    submitting: false,
    detectionEnabled: false,
    selectedAuthorizationId: '',
    changeReason: '',
    lines: [{
      name: '小保养', qty: 1, price: 60000, note: '', supplyType: 'service',
      partSource: '', partBrand: '', partModel: '', warranty: '', photoId: ''
    }]
  });
  page.draft = { clear() {}, flush() {}, schedule() {}, markApplied() {} };
  return page;
}

test('报价编辑页发出后直接生成新报价的车主链接，不再只返回详情页', async () => {
  const api = require('../../services/api');
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = quoteEditPageForSubmit();
  const originalSave = api.saveQuote;
  const originalScan = api.scanOrderAlerts;
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  const originalLink = api.createOwnerLink;
  let linkRequest = null;
  api.saveQuote = () => Promise.resolve({
    mainQuote: { id: 'q_new', kind: 'main', status: 'sent' },
    quotes: [{ id: 'q_new', kind: 'main', status: 'sent' }],
    precheckReports: [{ id: 'r1', scope: 'precheck', scopeLabel: '预检报告', publishedAt: 1700000000000 }]
  });
  api.createOwnerLink = (orderId, scope, quoteId) => {
    linkRequest = { orderId, scope, quoteId };
    return Promise.resolve({ path: '/pages/owner/quote/index?token=new', scope: 'quote' });
  };
  try {
    page.submit();
    await flush();
    await flush();
    assert.deepEqual(linkRequest, { orderId: 'o_a98j6', scope: 'quote', quoteId: 'q_new' });
    assert.equal(page.data.quoteOwnerLink.path, '/pages/owner/quote/index?token=new');
    assert.equal(page.data.submitting, false);
    assert.match(page.data.quoteOwnerLinkTitle, /报价单已生成/);
    assert.match(page.data.quoteOwnerLinkTip, /还没发给车主/);
    const share = page.onShareAppMessage();
    assert.equal(share.path, '/pages/owner/quote/index?token=new');
  } finally {
    api.saveQuote = originalSave;
    api.scanOrderAlerts = originalScan;
    api.createOwnerLink = originalLink;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('已事前确认的诊断费不显示重复选择，车主可只提交维修项目决定并接受该费用', async () => {
  const api = require('../../services/api');
  const calls = installWx({
    showModal: (opts) => {
      calls.modals.push(opts);
      if (opts.success) opts.success({ confirm: true });
    }
  });
  const originalDecide = api.decideOwnerQuote;
  let request = null;
  api.decideOwnerQuote = (token, quoteId, payload) => {
    request = { token, quoteId, payload };
    return Promise.resolve({});
  };
  const page = loadPage('pages/owner/quote/index.js');
  page.load = () => {};
  page.setData({
    token: 'owner-token',
    canDecide: true,
    submitting: false,
    agreedText: '¥0.00',
    detail: { quote: { id: 'q_main' } },
    lines: [
      { id: 'l_diag', kind: 'inspection', decision: '', preauthorized: true, amount: 10000 },
      { id: 'l_repair', kind: 'repair', decision: 'defer', decisionNote: '本次先观察', amount: 20000 }
    ]
  });
  try {
    page.recalculate();
    assert.equal(page.data.agreedText, '¥100', '已事前确认的诊断费也计入同意金额');
    page.submit();
    await flush();
    assert.equal(calls.modals.length, 1, '不得因维修项目全部暂缓而提前拦截');
    assert.deepEqual(request, {
      token: 'owner-token',
      quoteId: 'q_main',
      payload: {
        action: 'confirm',
        decisions: [{ lineId: 'l_repair', decision: 'defer', note: '本次先观察' }]
      }
    });
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/owner/quote/index.wxml'), 'utf8');
    assert.match(wxml, /canDecide && !item\.preauthorized/);
  } finally {
    api.decideOwnerQuote = originalDecide;
    delete global.wx;
    delete global.Page;
  }
});

test('未事前确认的诊断/拆检费可改选不做，有同意的维修项目即可提交', async () => {
  const api = require('../../services/api');
  const calls = installWx({
    showModal: (opts) => {
      calls.modals.push(opts);
      if (opts.success) opts.success({ confirm: true });
    }
  });
  const originalDecide = api.decideOwnerQuote;
  let request = null;
  api.decideOwnerQuote = (token, quoteId, payload) => {
    request = { token, quoteId, payload };
    return Promise.resolve({});
  };
  const page = loadPage('pages/owner/quote/index.js');
  page.load = () => {};
  page.setData({
    token: 'owner-token',
    canDecide: true,
    submitting: false,
    detail: { quote: { id: 'q_main' } },
    lines: [
      { id: 'l_diag', kind: 'inspection', decision: 'reject', decisionNote: '暂时不拆检', amount: 10000 },
      { id: 'l_repair', kind: 'repair', decision: 'agree', amount: 20000 }
    ]
  });
  try {
    page.recalculate();
    assert.equal(page.data.agreedText, '¥200', '未同意的诊断费不计入同意金额');
    page.submit();
    await flush();
    assert.equal(calls.modals.length, 1);
    assert.doesNotMatch(calls.modals[0].content, /诊断\/拆检费按页面所列费用约定执行/);
    assert.deepEqual(request, {
      token: 'owner-token',
      quoteId: 'q_main',
      payload: {
        action: 'confirm',
        decisions: [
          { lineId: 'l_diag', decision: 'reject', note: '暂时不拆检' },
          { lineId: 'l_repair', decision: 'agree', note: '' }
        ]
      }
    });
  } finally {
    api.decideOwnerQuote = originalDecide;
    delete global.wx;
    delete global.Page;
  }
});

test('仅诊断结算无 mode 参数时仍按已保存类型恢复，并提交明确报价行依据', async () => {
  const api = require('../../services/api');
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const originalGet = api.getOrder;
  const originalSettle = api.settleOrder;
  let payload = null;
  api.getOrder = () => Promise.resolve({
    id: 'o_diag',
    updatedAt: '2026-12-09T00:00:00Z',
    amounts: { quoteTotal: 20000 },
    quotes: [
      {
        id: 'q1', kind: 'main', status: 'confirmed', version: 1,
        lines: [{ id: 'l1', kind: 'inspection', decision: 'agree', qty: 1, price: 10000, feeTerms: '不修也要付' }]
      },
      {
        id: 'q2', kind: 'main', status: 'confirmed', version: 2,
        lines: [{ id: 'l2', kind: 'inspection', decision: 'agree', qty: 1, price: 20000, feeTerms: '查不出原因不付' }]
      }
    ],
    diagnosticAuthorizations: [],
    settlement: {
      kind: 'diagnosis_only', diagnosisQuoteId: 'q2', diagnosisQuoteLineId: 'l2',
      inspectionDiscount: 0, otherDiscount: 0, paid: 20000,
      note: '车主放弃维修，车辆已复原。'
    }
  });
  api.settleOrder = (orderId, body) => {
    payload = { orderId, body };
    return Promise.resolve({});
  };
  const page = loadPage('pages/settlement/index.js');
  page.draft = { apply() { return false; }, clear() {}, flush() {}, schedule() {} };
  page.onLoad({ id: 'o_diag' });
  await flush();
  try {
    assert.equal(page.data.diagnosisOnly, true);
    assert.equal(page.data.diagnosisCandidateIndex, 1);
    assert.equal(page.data.quoteTotal, 20000);
    assert.match(page.data.diagnosisBasisLabel, /V2/);
    page.submit();
    await flush();
    assert.equal(payload.orderId, 'o_diag');
    assert.equal(payload.body.kind, 'diagnosis_only');
    assert.equal(payload.body.diagnosisQuoteId, 'q2');
    assert.equal(payload.body.diagnosisQuoteLineId, 'l2');
    assert.equal(payload.body.diagnosticAuthorizationId, '');
    // 等待提交成功后的返回计时器，避免测试清理 wx 后发生异步异常。
    await new Promise((resolve) => setTimeout(resolve, 750));
  } finally {
    api.getOrder = originalGet;
    api.settleOrder = originalSettle;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('报价内诊断费确认后详情页允许进入仅诊断收款，pending 事前告知不算依据', () => {
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/order/detail/index.js');
  page.setData({ currentRoles: ['advisor'], perm: { settlementWrite: true } });
  const order = pendingOrder({
    workflowStatus: 'assignment_pending',
    quotes: [{
      id: 'q_main', kind: 'main', status: 'confirmed', version: 1,
      lines: [{ id: 'l_diag', kind: 'inspection', decision: 'agree' }]
    }],
    diagnosticAuthorizations: []
  });
  page.applyOrder(order);
  assert.equal(page.data.canDiagnosisEnd, true);
  page.applyOrder({
    ...order,
    quotes: [],
    diagnosticAuthorizations: [{ id: 'da_pending', status: 'pending' }]
  });
  assert.equal(page.data.canDiagnosisEnd, false);

  // R4 F-01：已确认事前授权但还没有任何报价时，也能直接走仅诊断费结算。
  const beforeQuote = {
    ...order,
    workflowStatus: 'quote_ready',
    mainQuote: null,
    quotes: [],
    diagnosticAuthorizations: [{ id: 'da_confirmed', status: 'confirmed' }]
  };
  page.applyOrder(beforeQuote);
  assert.equal(page.data.canDiagnosisEnd, true);
  page.applyOrder({ ...beforeQuote, workflowStatus: 'ready_to_start', assignedToId: 'u_tech' });
  assert.equal(page.data.canDiagnosisEnd, true, 'R5-F01：已派工未开工也必须保留入口');
  page.applyOrder({ ...beforeQuote, workflowStatus: 'supplement_pending' });
  assert.equal(page.data.canDiagnosisEnd, true, '增项待确认不等于已开工');
  page.applyOrder({ ...beforeQuote, startedAt: 1 });
  assert.equal(page.data.canDiagnosisEnd, false, '已开工必须留给后端拦截，不显示错误入口');
  page.applyOrder({ ...beforeQuote, repairCompletedAt: 1 });
  assert.equal(page.data.canDiagnosisEnd, false);
  page.applyOrder({ ...beforeQuote, qualityStatus: 'passed' });
  assert.equal(page.data.canDiagnosisEnd, false);
});

function settlementNotePage(order, note = '') {
  const page = loadPage('pages/settlement/index.js');
  page.draft = { apply() { return false; }, clear() {}, flush() {}, schedule() {} };
  page.setData({
    order,
    orderId: order.id,
    diagnosisOnly: true,
    diagnosisCandidates: [{
      key: 'authorization:da1', source: 'authorization', authorizationId: 'da1',
      quoteId: '', quoteLineId: '', amount: 10000, label: '事前授权'
    }],
    diagnosisCandidateIndex: 0,
    quoteTotal: 10000,
    inspectionDiscountText: '0.00',
    otherDiscountText: '0.00',
    discountReason: '',
    due: 10000,
    dueText: '100.00',
    paidText: '100.00',
    differenceReason: '',
    paymentMethod: 'wechat',
    note,
    canSettle: true,
    submitting: false
  });
  return page;
}

test('未发出任何报价时仅诊断结算必须填写放弃维修与复原说明，填写后原样提交', async () => {
  const api = require('../../services/api');
  const calls = installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const originalSettle = api.settleOrder;
  const originalGet = api.getOrder;
  let writes = 0;
  let payload = null;
  api.settleOrder = (orderId, body) => {
    writes += 1;
    payload = body;
    return new Promise(() => {});
  };
  const order = { id: 'o_ready', quotes: [], settlement: null };
  api.getOrder = () => Promise.resolve({
    ...order,
    updatedAt: '2026-12-10T00:00:00Z',
    amounts: {},
    diagnosticAuthorizations: [{ id: 'da1', status: 'confirmed', amount: 10000, feeTerms: '不修也要付' }]
  });
  try {
    const page = loadPage('pages/settlement/index.js');
    page.draft = { apply() { return false; }, clear() {}, flush() {}, schedule() {} };
    page.onLoad({ id: 'o_ready', mode: 'diagnosis' });
    await flush();
    assert.equal(page.data.diagnosisNoteRequired, true);
    assert.match(page.data.diagnosisNoteLabel, /必填/);
    page.submit();
    assert.equal(writes, 0, '空说明不能发结算请求');
    assert.match(calls.toasts[0].title, /放弃维修及车辆复原/);

    const explanation = '车主决定本次不维修；已完成检查并复原车辆，约定明日提车。';
    page.setData({ note: explanation });
    page.submit();
    assert.equal(writes, 1);
    assert.equal(payload.note, explanation);
  } finally {
    api.settleOrder = originalSettle;
    api.getOrder = originalGet;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('报价已发出未确认时说明非必填；已确认维修方案后改走仅诊断必须填写', () => {
  const api = require('../../services/api');
  const calls = installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const originalSettle = api.settleOrder;
  const requests = [];
  api.settleOrder = (orderId, body) => {
    requests.push({ orderId, body });
    return new Promise(() => {});
  };
  try {
    const sentOrder = { id: 'o_sent', quotes: [{ id: 'q1', kind: 'main', status: 'sent' }], settlement: null };
    const sentPage = settlementNotePage(sentOrder);
    sentPage.submit();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.note, '');

    const confirmedOrder = { id: 'o_confirmed', quotes: [{ id: 'q2', kind: 'main', status: 'confirmed' }], settlement: null };
    const confirmedPage = settlementNotePage(confirmedOrder);
    confirmedPage.submit();
    assert.equal(requests.length, 1, '已确认主报价且说明为空时不得提交');
    assert.match(calls.toasts[calls.toasts.length - 1].title, /放弃维修及车辆复原/);
    confirmedPage.setData({ note: '双方确认不再维修，车辆已复原并完成交接。' });
    confirmedPage.submit();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].orderId, 'o_confirmed');
    assert.equal(requests[1].body.note, '双方确认不再维修，车辆已复原并完成交接。');
  } finally {
    api.settleOrder = originalSettle;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('报价加载自定义条款时完整回显，保存和发送不丢失自由文本', async () => {
  const api = require('../../services/api');
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const originalGet = api.getOrder;
  const originalSave = api.saveQuote;
  const originalScan = api.scanOrderAlerts;
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  const originalLink = api.createOwnerLink;
  const custom = '拆装前检查卡扣，损坏需双方确认';
  const feeTerms = custom;
  let savedPayload = null;
  api.getOrder = () => Promise.resolve({
    id: 'o_terms', updatedAt: '2026-12-09T00:00:00Z', photos: [], findings: [],
    mainQuote: {
      id: 'q_old', kind: 'main', status: 'sent', diagnosticAuthorizationId: '',
      lines: [
        {
          id: 'l_diag', kind: 'inspection', price: 10000, feeTerms,
          evidence: { photoId: '', note: '拆装前检查卡扣与固定位' },
          proposedScopeSnapshot: { items: [], scopePart: '发动机机舱', risks: '拆装风险' }
        },
        {
          id: 'l_repair', kind: 'repair', name: '更换刹车片', qty: 1, price: 30000,
          supplyType: 'service', evidence: { note: '记录', photoId: '' }
        }
      ]
    },
    quotes: [], supplements: [], diagnosticAuthorizations: []
  });
  api.saveQuote = (orderId, lines) => {
    savedPayload = lines;
    return Promise.resolve({ mainQuote: { id: 'q_new', status: 'sent' }, quotes: [], precheckReports: [{ id: 'r1', scope: 'precheck', scopeLabel: '预检报告', publishedAt: 1700000000000 }] });
  };
  api.createOwnerLink = () => Promise.resolve({ path: '/pages/owner/quote/index?token=x' });
  const page = loadPage('pages/quote/edit/index.js');
  page.onLoad({ id: 'o_terms' });
  await flush();
  try {
    assert.equal(page.data.detectionStandardChecked, false);
    assert.equal(page.data.detectionCustomTerms, custom);
    assert.equal(page.data.detectionCustomOpen, true);
    assert.equal(page.data.detectionNote, '拆装前检查卡扣与固定位');
    assert.equal(page.data.detectionPart, '发动机机舱');
    page.submit();
    await flush();
    assert.ok(savedPayload);
    assert.equal(savedPayload[0].kind, 'inspection');
    assert.equal(savedPayload[0].feeTerms, feeTerms);
    assert.equal(savedPayload[0].scopePart, '发动机机舱');
    assert.equal(savedPayload[0].evidence.note, '拆装前检查卡扣与固定位');
  } finally {
    api.getOrder = originalGet;
    api.saveQuote = originalSave;
    api.scanOrderAlerts = originalScan;
    api.createOwnerLink = originalLink;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('选择匹配的事前授权后，自定义条款完整显示并按原文提交', async () => {
  const api = require('../../services/api');
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const originalSave = api.saveQuote;
  const originalScan = api.scanOrderAlerts;
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  const originalLink = api.createOwnerLink;
  const custom = '卡扣老化损耗由车主承担';
  const feeTerms = custom;
  let inspectionLine = null;
  api.saveQuote = (orderId, lines) => {
    inspectionLine = lines.find((line) => line.kind === 'inspection');
    return Promise.resolve({ mainQuote: { id: 'q_new', status: 'sent' }, quotes: [], precheckReports: [{ id: 'r1', scope: 'precheck', scopeLabel: '预检报告', publishedAt: 1700000000000 }] });
  };
  api.createOwnerLink = () => Promise.resolve({ path: '/pages/owner/quote/index?token=x' });
  const page = quoteEditPageForSubmit();
  page.setData({
    authorizations: [{
      id: 'da1', status: 'confirmed', amount: 10000, feeTerms, scopeReason: '检查漏电'
    }]
  });
  page.toggleDetection({ detail: { value: true } });
  try {
    assert.equal(page.data.detectionStandardChecked, false);
    assert.equal(page.data.detectionCustomTerms, custom);
    assert.equal(page.data.detectionCustomOpen, true);
    assert.equal(page.data.detectionNote, '检查漏电');
    assert.equal(page.data.lockedAuthorizationTerms, feeTerms);
    page.submit();
    await flush();
    assert.equal(inspectionLine.feeTerms, feeTerms);
    assert.equal(inspectionLine.evidence.note, '检查漏电');
  } finally {
    api.saveQuote = originalSave;
    api.scanOrderAlerts = originalScan;
    api.createOwnerLink = originalLink;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('报价编辑页对话确认生成报价但没有链接时锁定页面并明确告知车主还没收到', async () => {
  const api = require('../../services/api');
  const calls = installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = quoteEditPageForSubmit();
  page.setData({
    order: pendingOrder({ photos: [], inspectionItems: [], precheckReports: [publishedReport()] }),
    lines: [],
    photos: []
  });
  const originalGetOrder = api.getOrder;
  const originalDraft = api.agentDraft;
  api.getOrder = () => Promise.resolve(pendingOrder({
    photos: [],
    inspectionItems: [],
    precheckReports: [publishedReport()]
  }));
  api.agentDraft = () => Promise.resolve({ data: {} });
  try {
    page.onAgentActions({
      detail: {
        results: [{
          tool: 'issue_quote',
          ok: true,
          data: { kind: 'main', quoteId: 'q_new', version: 1, totalYuan: 480, ownerLink: null }
        }]
      }
    });
    await flush();
    await flush();
    assert.equal(page.data.readOnly, true, '报价已落库，页面应锁定为只读');
    assert.ok(!page.data.quoteOwnerLink);
    assert.equal(calls.modals.length, 1);
    assert.match(calls.modals[0].title, /报价单已生成，分享入口未生成/);
    assert.match(calls.modals[0].content, /车主还没收到这份报价/);
    calls.modals[0].success({ confirm: true });
    assert.ok(calls.navigations.some((item) => item.navigateBack));
  } finally {
    api.getOrder = originalGetOrder;
    api.agentDraft = originalDraft;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('报价已保存但分享链接失败时明确告知车主还没收到，不恢复成可重复提交', async () => {
  const api = require('../../services/api');
  const calls = installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = quoteEditPageForSubmit();
  const originalSave = api.saveQuote;
  const originalScan = api.scanOrderAlerts;
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  const originalLink = api.createOwnerLink;
  api.saveQuote = () => Promise.resolve({ mainQuote: { id: 'q_new', status: 'sent' }, quotes: [], precheckReports: [{ id: 'r1', scope: 'precheck', scopeLabel: '预检报告', publishedAt: 1700000000000 }] });
  api.createOwnerLink = () => Promise.reject(new Error('link unavailable'));
  try {
    page.submit();
    await flush();
    await flush();
    assert.equal(page.data.submitting, true, '报价已保存后不得允许再次保存发版');
    assert.equal(calls.toasts.length, 0);
    assert.equal(calls.modals.length, 1);
    assert.match(calls.modals[0].title, /报价已保存/);
    assert.match(calls.modals[0].content, /车主还没收到/);
    calls.modals[0].success({ confirm: true });
    assert.ok(calls.navigations.some((item) => item.navigateBack));
  } finally {
    api.saveQuote = originalSave;
    api.scanOrderAlerts = originalScan;
    api.createOwnerLink = originalLink;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('I-1 详情页无报告发报价：不请求链接，弹窗确认后引导去发布报告', async () => {
  const api = require('../../services/api');
  const calls = installWx({
    showModal: (opts) => { calls.modals.push(opts); if (opts.success) opts.success({ confirm: true, cancel: false }); }
  });
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/order/detail/index.js');
  page.orderId = 'o_no_report';
  page.setData({ order: pendingOrder({ precheckReports: [] }), perm: { orderRead: true } });
  const original = api.createOwnerLink;
  let requested = 0;
  api.createOwnerLink = () => { requested += 1; return Promise.resolve({ path: '/should-not' }); };
  try {
    page.onWorkflowAction({ currentTarget: { dataset: { key: 'ownerQuote', quoteId: 'q_main' } } });
    await flush();
    assert.equal(requested, 0, '无报告不得生成报价链接');
    assert.equal(calls.modals.length, 1);
    assert.match(calls.modals[0].title, /请先发布检查报告/);
    assert.equal(calls.navigations.length, 1);
    assert.match(calls.navigations[0].url, /\/pages\/precheck-report\/index\?id=o_no_report/);
  } finally {
    api.createOwnerLink = original;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('I-1 详情页切换附带报告：重新生成链接并携带所选 reportId', async () => {
  const api = require('../../services/api');
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/order/detail/index.js');
  page.orderId = 'o_a98j6';
  const pre = publishedReport();
  const diag = publishedReport({ id: 'r_diag', scope: 'diagnosis', scopeLabel: '深度诊断报告（拆检报告）', version: 2 });
  page.setData({
    order: pendingOrder({ precheckReports: [diag, pre], quotes: [{ id: 'q_main', kind: 'main', status: 'sent', precheckReportId: 'r_pre' }] }),
    ownerLinkScope: 'quote',
    ownerLinkQuoteId: 'q_main'
  });
  const original = api.createOwnerLink;
  const requests = [];
  api.createOwnerLink = (orderId, scope, quoteId, authorizationId, reportId) => {
    requests.push({ scope, quoteId, reportId });
    return Promise.resolve({ path: '/pages/owner/quote/index?token=x' });
  };
  try {
    page.openOwnerLink({ currentTarget: { dataset: { scope: 'quote', quoteId: 'q_main' } } });
    await flush();
    assert.equal(requests[0].reportId, 'r_pre', '优先保留报价已钉住的报告');
    assert.equal(page.data.selectedReportLabel, '预检报告');

    page.onReportChange({ detail: { value: 0 } });
    await flush();
    assert.equal(requests[1].reportId, 'r_diag');
    assert.equal(page.data.selectedReportLabel, '深度诊断报告（拆检报告）');
    assert.equal(page.data.availableReports.length, 2);
  } finally {
    api.createOwnerLink = original;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('报价编辑页的拆检说明随报价单一起提交，不再单独创建事前告知', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.js'), 'utf8');
  assert.doesNotMatch(wxml, /先让车主确认拆检范围与费用/);
  assert.doesNotMatch(wxml, /auth-form/);
  assert.doesNotMatch(wxml, /diagnosisLink/);
  assert.doesNotMatch(js, /api\.diagnose/);
  assert.doesNotMatch(js, /createAuthorization/);
  assert.match(wxml, /bindinput="onDetectionNoteInput"/);
  assert.match(wxml, /bindtap="openDetectionCustom"/);
});

test('I-1 工作台无报告发报价：不请求链接，确认后跳转发布页', async () => {
  const api = require('../../services/api');
  const calls = installWx({
    showModal: (opts) => { calls.modals.push(opts); if (opts.success) opts.success({ confirm: true, cancel: false }); }
  });
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/workbench/index.js');
  page.setData({
    focus: { id: 'o_no_report', workflowStatus: 'quote_pending', quoteId: 'q_main', precheckReports: [], quotes: [] },
    perm: { orderRead: true, quoteConfirm: true }
  });
  const original = api.createOwnerLink;
  let requested = 0;
  api.createOwnerLink = () => { requested += 1; return Promise.resolve({ path: '/should-not' }); };
  try {
    page.goFocus();
    await flush();
    assert.equal(requested, 0);
    assert.equal(calls.modals.length, 1);
    assert.match(calls.navigations[0].url, /\/pages\/precheck-report\/index\?id=o_no_report/);
  } finally {
    api.createOwnerLink = original;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('I-5/F-07 报告页：加载继承 latest.scope 并同步主体徽标，切换范围时同步预览', async () => {
  const api = require('../../services/api');
  const { scopeOptions } = require('../../constants/precheck-report');
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/precheck-report/index.js');
  page.setData({ orderId: 'o_001', canWrite: true });
  const originalReport = api.getPrecheckReport;
  const originalOrder = api.getOrder;
  api.getPrecheckReport = () => Promise.resolve({
    canPublish: true,
    missingHandling: [],
    defaultScope: 'precheck',
    scopeLabel: '预检报告',
    scopeChoices: scopeOptions(),
    latest: publishedReport({ id: 'r_diag', scope: 'diagnosis', scopeLabel: '深度诊断报告（拆检报告）', version: 2 }),
    // 模拟修复前后端差异：即使预览快照仍是推导的 precheck，页面也必须与 latest/选择同步。
    report: { scope: 'precheck', scopeLabel: '预检报告', vehicle: { plate: '浙A·8D2K5' }, groups: [] }
  });
  api.getOrder = () => Promise.resolve({ id: 'o_001', precheckCompletedAt: 1, deliveredAt: null, report: null, cancelledAt: null });
  try {
    page.load();
    await flush();
    await flush();
    assert.equal(page.data.selectedScope, 'diagnosis');
    assert.equal(page.data.report.scope, 'diagnosis');
    assert.equal(page.data.report.scopeLabel, '深度诊断报告（拆检报告）');

    page.onScopeChange({ detail: { value: 0 } });
    assert.equal(page.data.selectedScope, 'precheck');
    assert.equal(page.data.report.scope, 'precheck');
    assert.equal(page.data.report.scopeLabel, '预检报告');
  } finally {
    api.getPrecheckReport = originalReport;
    api.getOrder = originalOrder;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('弹窗按钮不超过微信 4 字限制，避免 showModal 静默失败', () => {
  const pagesDir = path.join(ROOT, 'pages');
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(pagesDir);
  const violations = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/(confirmText|cancelText):\s*['"`]([^'"`]+)['"`]/g)) {
      if ([...match[2]].length > 4) {
        violations.push(`${path.relative(ROOT, file)}: ${match[1]}=${match[2]}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('主报价只确认拆检费、拆检完后待报价：详情主按钮直接去补充报价页', () => {
  const calls = installWx();
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['owner'] }, store: { id: 's_001' }, env: 'api', authMode: 'mock' }
  });
  const page = loadPage('pages/order/detail/index.js');
  page.orderId = 'o_a98j6';
  page.setData({ currentRoles: ['owner'], perm: { quoteWrite: true, orderRead: true } });
  page.applyOrder(pendingOrder({
    workflowStatus: 'supplement_ready',
    workflowLabel: '待报价',
    stage: 'quote',
    startedAt: 1,
    mainQuote: {
      id: 'q_main', kind: 'main', status: 'confirmed', total: 10000,
      lines: [{ id: 'l_da', kind: 'inspection', name: '深度诊断/拆检费', decision: 'agree', priceCents: 10000, qty: 1 }]
    },
    quotes: [{
      id: 'q_main', kind: 'main', status: 'confirmed',
      lines: [{ id: 'l_da', kind: 'inspection', name: '深度诊断/拆检费', decision: 'agree', priceCents: 10000, qty: 1 }]
    }],
    supplements: []
  }));
  assert.equal(page.data.workflowActions[0].key, 'supplement');
  assert.equal(page.data.workflowActions[0].label, '去报价');
  assert.equal(page.data.moreActions.some((action) => action.key === 'workEvidence'), false,
    '还没有可施工项目时不主推施工留证');
  page.onWorkflowAction({ currentTarget: { dataset: { key: 'supplement' } } });
  assert.match(calls.navigations[0].url, /\/pages\/quote\/edit\/index\?id=o_a98j6&kind=supplement$/);
  delete global.wx;
  delete global.getApp;
  delete global.Page;
});

test('报价发出后不再显示接车确认提醒；报价前仍保留', () => {
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/order/detail/index.js');
  page.setData({ currentRoles: ['advisor'], perm: { orderRead: true, settlementWrite: true } });
  try {
    page.applyOrder(pendingOrder({ mainQuote: { id: 'q1', kind: 'main', status: 'sent' } }));
    assert.equal(page.data.showIntakeEntry, false);
    assert.equal(fs.readFileSync(path.join(ROOT, 'pages/order/detail/index.wxml'), 'utf8').includes('wx:if="{{showIntakeEntry}}"'), true);

    page.applyOrder(pendingOrder({ workflowStatus: 'quote_ready', mainQuote: null, quotes: [] }));
    assert.equal(page.data.showIntakeEntry, true);

    page.applyOrder(pendingOrder({ mainQuote: { id: 'q1', kind: 'main', status: 'confirmed' } }));
    assert.equal(page.data.showIntakeEntry, false);

    page.applyOrder(pendingOrder({
      workflowStatus: 'quote_rejected',
      mainQuote: { id: 'q1', kind: 'main', status: 'rejected', issuedAt: 1700000000000 },
      quotes: [{ id: 'q1', kind: 'main', status: 'rejected', issuedAt: 1700000000000 }]
    }));
    assert.equal(page.data.showIntakeEntry, false, '报价拒绝后也不应重新出现接车提醒');
  } finally {
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('报价项目自动匹配检查项照片：临时主图 ID 不阻断，已保存/手选绑定不被覆盖', async () => {
  const api = require('../../services/api');
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const originalGet = api.getOrder;
  const photo = (id, itemId, extra = {}) => ({
    id,
    inspectionItemId: itemId,
    caption: '已确认的检查照片',
    captionStatus: 'confirmed',
    previewUrl: '',
    ...extra
  });
  const order = {
    id: 'o_photo_match',
    updatedAt: '2026-12-10T00:00:00Z',
    photos: [
      photo('p_body', 'i_body'),
      photo('p_body_2', 'i_body'),
      photo('p_brake', 'i_brake'),
      photo('p_pending', 'i_body', { id: 'p_pending', caption: '待配文', captionStatus: 'pending' })
    ],
    findings: [
      { id: 'i_body', title: '车身划痕、漆面与外观件', photoId: 'new_photos_temp_0', note: '漆面破损' },
      { id: 'i_brake', title: '右后刹车片', photoId: 'new_photos_temp_1', note: '厚度不足' },
      { id: 'i_other', title: '后备箱锁扣', photoId: 'missing' }
    ],
    mainQuote: null,
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: []
  };
  api.getOrder = () => Promise.resolve(order);
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_photo_match' });
    await flush();
    assert.deepEqual(page.data.lines, [], '进页不自动铺异常项，手动点带出检测发现');
    page.useFindings();
    assert.equal(page.data.lines.length, 3);
    assert.equal(page.data.lines[0].photoId, 'p_body', '临时 photoId 无效时按 inspectionItemId 选第一张已确认照片');
    assert.equal(page.data.lines[1].photoId, 'p_brake');
    assert.equal(page.data.lines[2].photoId, '', '没有可用照片时保持未选');

    // 新增空行并输入与检查项一致的名称时自动带出照片。
    page.addLine();
    const index = page.data.lines.length - 1;
    page.onLineInput({ currentTarget: { dataset: { index, field: 'name' } }, detail: { value: '右后刹车片' } });
    assert.equal(page.data.lines[index].photoId, 'p_brake');

    // 已保存报价行的真实绑定优先，不被自动匹配覆盖。
    order.mainQuote = {
      id: 'q_saved', kind: 'main', status: 'sent', diagnosticAuthorizationId: '',
      lines: [{ id: 'l_saved', kind: 'repair', name: '车身划痕、漆面与外观件', qty: 1, price: 30000, evidence: { photoId: 'p_body_2', note: '' } }]
    };
    const savedPage = loadPage('pages/quote/edit/index.js');
    savedPage.onLoad({ id: 'o_photo_match' });
    await flush();
    assert.equal(savedPage.data.lines[0].photoId, 'p_body_2');
  } finally {
    api.getOrder = originalGet;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('新增项报价不复制主报价，只带入尚未处理的新发现', async () => {
  const api = require('../../services/api');
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const originalGet = api.getOrder;
  const order = pendingOrder({
    updatedAt: '2026-12-12T00:00:00Z',
    photos: [],
    findings: [
      { id: 'f_old', title: '已在主报价的刹车片', disposition: 'quote' },
      { id: 'f_fixed', title: '已处理的灯泡', disposition: 'repair' },
      { id: 'f_watch', title: '继续观察的轮胎', disposition: 'observe' },
      { id: 'f_new', title: '新发现的半轴渗油', disposition: '', note: '防尘套周围有油迹', photoId: 'p_new' }
    ],
    mainQuote: {
      id: 'q_main', kind: 'main', status: 'confirmed',
      lines: [{ id: 'l_old', kind: 'repair', name: '更换刹车片', qty: 1, price: 18000, evidence: { photoId: '', note: '' } }]
    },
    supplements: [],
    diagnosticAuthorizations: []
  });
  api.getOrder = () => Promise.resolve(order);
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_a98j6', kind: 'supplement' });
    await flush();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['新发现的半轴渗油']);
    assert.equal(page.data.lines[0].note, '防尘套周围有油迹');
    assert.notEqual(page.data.totalText, '¥180');
  } finally {
    api.getOrder = originalGet;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('I-1 工作台切换报告：携带所选 reportId 重新生成链接', async () => {
  const api = require('../../services/api');
  installWx();
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  const page = loadPage('pages/workbench/index.js');
  const pre = publishedReport();
  const diag = publishedReport({ id: 'r_diag', scope: 'diagnosis', scopeLabel: '深度诊断报告（拆检报告）', version: 2 });
  page.setData({
    focus: { id: 'o_a98j6', precheckReports: [diag, pre], quotes: [{ id: 'q_main', kind: 'main', status: 'sent' }] },
    ownerLinkOrderId: 'o_a98j6',
    ownerLinkQuoteId: 'q_main',
    availableReports: [diag, pre],
    perm: { orderRead: true }
  });
  const original = api.createOwnerLink;
  const requests = [];
  api.createOwnerLink = (orderId, scope, quoteId, authorizationId, reportId) => {
    requests.push(reportId);
    return Promise.resolve({ path: '/pages/owner/quote/index?token=x' });
  };
  try {
    page.onReportChange({ detail: { value: 1 } });
    await flush();
    assert.deepEqual(requests, ['r_pre']);
    assert.equal(page.data.selectedReportId, 'r_pre');
  } finally {
    api.createOwnerLink = original;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('维修结算完成后进入下一步交车页，不回退到竣工检验页', async () => {
  const api = require('../../services/api');
  const originalSettle = api.settleOrder;
  const originalGet = api.getOrder;
  api.settleOrder = () => Promise.resolve({});
  const order = {
    id: 'o_repair_next',
    qualityStatus: 'passed',
    finalInspection: { declared: true },
    amounts: { quoteTotal: 30000 },
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', lines: [] }],
    diagnosticAuthorizations: []
  };

  try {
    // 场景一：从竣工检验页进入结算，结算后 redirectTo 交车页
    let calls = installWx();
    global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
    global.getCurrentPages = () => [{ route: 'pages/completion/index' }, { route: 'pages/settlement/index' }];
    api.getOrder = () => Promise.resolve(order);
    const page1 = loadPage('pages/settlement/index.js');
    page1.draft = { apply() { return false; }, clear() {}, flush() {}, schedule() {} };
    page1.onLoad({ id: order.id });
    await flush();
    page1.submit();
    await new Promise((resolve) => setTimeout(resolve, 750));
    assert.deepEqual(calls.navigations, [{ url: '/pages/handover/index?id=o_repair_next' }]);

    // 场景二：从交车页点“去结算”进入，结算后返回原交车页
    calls = installWx();
    global.getCurrentPages = () => [{ route: 'pages/handover/index' }, { route: 'pages/settlement/index' }];
    const page2 = loadPage('pages/settlement/index.js');
    page2.draft = { apply() { return false; }, clear() {}, flush() {}, schedule() {} };
    page2.onLoad({ id: order.id });
    await flush();
    page2.submit();
    await new Promise((resolve) => setTimeout(resolve, 750));
    assert.deepEqual(calls.navigations, [{ navigateBack: true }]);
  } finally {
    api.settleOrder = originalSettle;
    api.getOrder = originalGet;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
    delete global.getCurrentPages;
  }
});
