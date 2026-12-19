const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

function setDataImpl(patch, callback) {
  Object.keys(patch).forEach((key) => {
    const parts = key.replace(/\[(\d+)]/g, '.$1').split('.');
    let target = this.data;
    for (let index = 0; index < parts.length - 1; index += 1) {
      target[parts[index]] = target[parts[index]] || {};
      target = target[parts[index]];
    }
    target[parts[parts.length - 1]] = patch[key];
  });
  if (callback) callback();
}

function loadPage(relativePath) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = setDataImpl;
  return page;
}

function loadComponent(relativePath, props = {}) {
  let definition;
  global.Component = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  require(file);
  const instance = Object.assign({}, definition.methods);
  instance.data = JSON.parse(JSON.stringify(definition.data));
  Object.keys(definition.properties || {}).forEach((key) => {
    const property = definition.properties[key];
    instance.data[key] = Object.prototype.hasOwnProperty.call(props, key) ? props[key] : property.value;
  });
  instance.setData = setDataImpl;
  instance.events = [];
  instance.triggerEvent = (name, detail) => { instance.events.push({ name, detail }); };
  return instance;
}

function installWx() {
  const store = new Map();
  const calls = { toasts: [] };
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
    setClipboardData() {}
  };
  return calls;
}

function installApp(roles = ['staff']) {
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles }, env: 'api' } });
}

async function settle() {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function alert(overrides = {}) {
  return Object.assign({
    judgmentId: 'aj1',
    persisted: true,
    type: 'price_outlier',
    typeLabel: '价格异常',
    stage: 'quote',
    stageLabel: '报价',
    targetKey: '空调滤芯更换',
    targetName: '空调滤芯更换',
    title: '「空调滤芯更换」报价低于本店历史均价',
    detail: '本次 60.00 元；本店历史同项目均价 120.00 元（2 次）',
    reason: '本次报价比本店历史均价低 50%；是否调整由门店决定，AI 不定价',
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
    decisionNote: '',
    createdAt: ''
  }, overrides);
}

function alertsView(alerts, overrides = {}) {
  return Object.assign({
    orderId: 'o_alert',
    scannedAt: '2026-12-18T00:00:00Z',
    aiUsed: false,
    alerts,
    history: [],
    counts: {
      total: alerts.length,
      pending: alerts.filter((item) => item.status === 'pending').length,
      accepted: 0,
      rejected: 0,
      batchable: alerts.filter((item) => item.status === 'pending' && !item.requiresIndividualReview).length
    }
  }, overrides);
}

function withApi(handlers = {}) {
  const api = require('../../services/api');
  const original = {
    scanOrderAlerts: api.scanOrderAlerts,
    decideAiJudgment: api.decideAiJudgment,
    decideAiJudgments: api.decideAiJudgments,
    getOrder: api.getOrder,
    getQuoteDraft: api.getQuoteDraft,
    generateQuoteDraft: api.generateQuoteDraft
  };
  const calls = { scans: [], decides: [], batches: [] };
  api.scanOrderAlerts = (orderId, payload) => {
    calls.scans.push(payload);
    return handlers.scan ? handlers.scan(payload) : Promise.resolve(alertsView([alert()]));
  };
  api.decideAiJudgment = (orderId, judgmentId, payload) => {
    calls.decides.push({ judgmentId, payload });
    return handlers.decide
      ? handlers.decide(judgmentId, payload)
      : Promise.resolve({ id: judgmentId, status: payload.action === 'accept' ? 'accepted' : 'rejected' });
  };
  api.decideAiJudgments = (orderId, payload) => {
    calls.batches.push(payload);
    return handlers.batch ? handlers.batch(payload) : Promise.resolve({ judgments: [] });
  };
  if (handlers.order) api.getOrder = () => Promise.resolve(handlers.order);
  if (handlers.draft) {
    api.getQuoteDraft = () => Promise.resolve(handlers.draft);
    api.generateQuoteDraft = () => Promise.resolve(handlers.draft);
  }
  return {
    calls,
    restore() {
      Object.assign(api, original);
    }
  };
}

function cleanup() {
  delete global.wx;
  delete global.getApp;
  delete global.Page;
  delete global.Component;
}

test('预警面板展示依据；逐项确认与否决都留痕并重新检查', async () => {
  installWx();
  installApp();
  const api = withApi();
  const panel = loadComponent('components/ai-alerts/index.js', { orderId: 'o_alert' });
  try {
    await panel.scan({ quote: { kind: 'main', lines: [] } });
    assert.equal(panel.data.alerts.length, 1);
    assert.equal(panel.data.alerts[0].typeLabel, '价格异常');
    assert.equal(panel.data.alerts[0].riskLabel, '涉及价格');
    assert.equal(panel.data.alerts[0].requiresIndividualReview, true);
    assert.match(panel.data.alerts[0].reason, /AI 不定价/);
    assert.deepEqual(api.calls.scans[0], { quote: { kind: 'main', lines: [] } });

    panel.onNoteInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '车主认可现价' } });
    panel.decide({ currentTarget: { dataset: { judgmentId: 'aj1', action: 'accept' } } });
    await settle();

    assert.deepEqual(api.calls.decides[0], {
      judgmentId: 'aj1',
      payload: { action: 'accept', note: '车主认可现价' }
    });
    assert.equal(api.calls.scans.length, 2, '决定之后重新检查');

    panel.decide({ currentTarget: { dataset: { judgmentId: 'aj1', action: 'reject' } } });
    await settle();
    assert.equal(api.calls.decides[1].payload.action, 'reject');
    assert.equal(api.calls.decides[1].payload.note, '');

    panel.requestRescan();
    assert.deepEqual(panel.events.map((item) => item.name), ['rescan']);
  } finally {
    api.restore();
    cleanup();
  }
});

test('批量确认只提交可批量项；涉及价格与把握低的预警必须逐项确认', async () => {
  installWx();
  installApp();
  const view = alertsView([
    alert({ judgmentId: 'aj1' }),
    alert({
      judgmentId: 'aj2', type: 'missing_item', typeLabel: '漏项', targetName: '前刹车分泵',
      title: '检测异常「前刹车分泵」没有进报价', risk: '', riskLabel: '',
      confidence: 'low', confidenceLabel: '把握低', requiresIndividualReview: true
    }),
    alert({
      judgmentId: 'aj3', type: 'mileage_anomaly', typeLabel: '里程异常', stage: 'handover', stageLabel: '交车',
      targetKey: 'final_mileage', targetName: 'final_mileage', title: '交车里程仍填着进店里程 68000 km',
      risk: '', riskLabel: '', requiresIndividualReview: false
    })
  ]);
  const api = withApi({ scan: () => Promise.resolve(view) });
  const panel = loadComponent('components/ai-alerts/index.js', { orderId: 'o_alert' });
  try {
    await panel.scan({});
    assert.equal(panel.data.counts.batchable, 1);

    panel.decideBatch();
    await settle();
    assert.deepEqual(api.calls.batches[0], { judgmentIds: ['aj3'], action: 'accept' });

    panel.decide({ currentTarget: { dataset: { judgmentId: 'aj1', action: 'reject' } } });
    await settle();
    assert.equal(api.calls.decides[0].judgmentId, 'aj1');

    const wxml = fs.readFileSync(path.join(ROOT, 'components/ai-alerts/index.wxml'), 'utf8');
    assert.match(wxml, /需逐项确认/);
    assert.match(wxml, /批量确认 \{\{counts\.batchable\}\} 条可批量预警/);
  } finally {
    api.restore();
    cleanup();
  }
});

test('预警接口异常时只提示不影响手工流程；只读或无权限时不提供确认与否决', async () => {
  installWx();
  installApp();
  const api = withApi({ scan: () => Promise.reject(new Error('预警服务暂时不可用')) });
  try {
    const panel = loadComponent('components/ai-alerts/index.js', { orderId: 'o_alert' });
    await panel.scan({});
    assert.match(panel.data.message, /预警服务暂时不可用/);
    assert.equal(panel.data.loading, false);
    assert.deepEqual(panel.data.alerts, []);

    const readOnlyPanel = loadComponent('components/ai-alerts/index.js', { orderId: 'o_alert', readOnly: true });
    await readOnlyPanel.scan({});
    readOnlyPanel.decide({ currentTarget: { dataset: { judgmentId: 'aj1', action: 'accept' } } });
    readOnlyPanel.decideBatch();
    await settle();
    assert.equal(api.calls.decides.length, 0);
    assert.equal(api.calls.batches.length, 0);

    installApp([]);
    const denied = loadComponent('components/ai-alerts/index.js', { orderId: 'o_alert' });
    await denied.scan({});
    denied.decide({ currentTarget: { dataset: { judgmentId: 'aj1', action: 'accept' } } });
    await settle();
    assert.equal(api.calls.decides.length, 0, '无权限不能确认或否决');
  } finally {
    api.restore();
    cleanup();
  }
});

test('报价页打开与增删项目后按当前报价行重新检查预警', async () => {
  installWx();
  installApp();
  const order = {
    id: 'o_alert',
    updatedAt: '2026-12-18T00:00:00Z',
    photos: [{ id: 'p1', caption: '前刹车片磨损', captionStatus: 'confirmed', url: 'https://img/p1.jpg' }],
    findings: [],
    inspectionItems: [
      { id: 'i1', name: '右前刹车片', result: 'abnormal', handling: 'now', note: '厚度不足', photoId: 'p1' }
    ],
    mainQuote: null,
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: [],
    teardown: { items: [] }
  };
  const draft = {
    orderId: 'o_alert', canDraft: true, generated: true, stale: false,
    judgments: [], findings: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0 }
  };
  const api = withApi({ order, draft });
  const page = loadPage('pages/quote/edit/index.js');
  const scans = [];
  page.selectComponent = () => ({ scan: (payload) => scans.push(payload) });
  try {
    page.onLoad({ id: 'o_alert' });
    await settle();

    assert.equal(scans.length, 1, '打开报价页就检查一次');
    assert.equal(scans[0].quote.kind, 'main');
    assert.deepEqual(scans[0].quote.lines.map((line) => line.name), ['右前刹车片']);
    assert.equal(scans[0].quote.lines[0].photoId, 'p1');

    page.addLine();
    assert.equal(scans.length, 2, '新增项目后重新检查');

    page.onAlertsRescan();
    assert.equal(scans.length, 3, '面板的重新检查由页面提供最新报价行');

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
    assert.match(wxml, /<ai-alerts id="ai-alerts" order-id="\{\{orderId\}\}" read-only="\{\{readOnly\}\}"/);
    assert.ok(!/全部确认|批量确认/.test(wxml), '报价页本身不提供批量确认入口，批量入口只在预警面板里');
  } finally {
    api.restore();
    cleanup();
  }
});

test('交车页按当前填写的交车里程检查预警', () => {
  installWx();
  installApp();
  const page = loadPage('pages/handover/index.js');
  const scans = [];
  page.selectComponent = () => ({ scan: (payload) => scans.push(payload) });
  try {
    page.setData({ orderId: 'o_alert', finalMileage: '42000', intakeMileage: '42000' });
    page.scanAlerts();
    assert.deepEqual(scans[0], { finalMileage: '42000' });

    page.setData({ finalMileage: '42680' });
    page.onAlertsRescan();
    assert.deepEqual(scans[1], { finalMileage: '42680' });

    page.scheduleAlertScan();
    assert.ok(page.alertScanTimer, '里程输入后稍后自动检查');
    clearTimeout(page.alertScanTimer);

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/handover/index.wxml'), 'utf8');
    assert.match(wxml, /<ai-alerts id="ai-alerts" order-id="\{\{orderId\}\}" read-only="\{\{delivered\}\}"/);
  } finally {
    cleanup();
  }
});
