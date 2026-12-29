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
    getOrderAlerts: api.getOrderAlerts,
    scanMarketPrices: api.scanMarketPrices,
    scanOrderAlerts: api.scanOrderAlerts,
    decideAiJudgment: api.decideAiJudgment,
    decideAiJudgments: api.decideAiJudgments,
    getOrder: api.getOrder,
    getQuoteDraft: api.getQuoteDraft,
    generateQuoteDraft: api.generateQuoteDraft
  };
  const calls = { scans: [], marketScans: [], decides: [], batches: [] };
  api.scanMarketPrices = (orderId, payload) => {
    calls.marketScans.push({ orderId, payload });
    if (handlers.marketScan) return handlers.marketScan(orderId, payload);
    return Promise.resolve(Object.assign(alertsView([]), { marketMessage: '已联网核对 1 个项目' }));
  };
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
    state: calls,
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
    assert.deepEqual(panel.events.filter((item) => item.name === 'rescan').map((item) => item.name), ['rescan']);
    panel.stopNudge();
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

test('报价页平时进页面与增删改不自动扫描，手动点重新检查才扫描当前报价行', async () => {
  const api = require('../../services/api');
  const { state, restore } = withApi();
  installWx();
  installApp(['advisor']);
  let page;
  try {
    page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_alert' });
    await settle();
    assert.equal(state.scans.length, 0, '进入报价页不自动扫描预警');

    page.setData({ lines: [{ name: '右前刹车片', price: 38000, note: '异响', photoId: 'p1', qty: 1, supplyType: 'service' }] });
    await settle();
    page.addLine();
    await settle();
    assert.equal(state.scans.length, 0, '加入项目与手工新增行时不自动扫描');

    page.selectComponent = () => ({ scan: (payload) => { state.scans.push(payload); } });
    page.onAlertsRescan();
    await settle();
    assert.equal(state.scans.length, 1, '抽屉手动「重新检查」触发一次扫描');
    const last = state.scans[state.scans.length - 1];
    assert.ok(last.quote.lines.some((line) => line.name === '右前刹车片' && line.price === 38000 && line.photoId === 'p1'), '按当前编辑行扫描');

    page.setData({ readOnly: true });
    state.scans.length = 0;
    page.onAlertsRescan();
    await settle();
    assert.equal(state.scans.length, 0, '已发出只读报价页不重新扫描');
  } finally {
    restore();
    cleanup();
  }
});

test('AI 预警默认收起：按待处理条数同步角标、新预警短时抖动、点击展开底部抽屉', async () => {
  installWx();
  installApp();
  const views = [
    alertsView([alert({ judgmentId: 'aj1' })]),
    alertsView([alert({ judgmentId: 'aj1' })]),
    alertsView([
      alert({ judgmentId: 'aj1' }),
      alert({ judgmentId: 'aj2', title: '检测异常「异响」没有进报价' })
    ])
  ];
  let index = 0;
  const api = withApi({ scan: () => Promise.resolve(views[Math.min(index++, views.length - 1)]) });
  const panel = loadComponent('components/ai-alerts/index.js', { orderId: 'o_alert' });
  const stateEvents = () => panel.events.filter((item) => item.name === 'alertstate').map((item) => item.detail);
  try {
    assert.equal(panel.data.open, false, '初始默认收起，不遮挡页面表单');

    await panel.scan({ finalMileage: '42000' });
    let last = stateEvents().slice(-1)[0];
    assert.deepEqual(last, { pending: 1, loading: false, hasError: false, nudge: true }, '首次发现待处理预警短时抖动');
    assert.equal(panel.data.nudge, true);

    panel.openPanel();
    assert.equal(panel.data.open, true);
    assert.equal(panel.data.nudge, false, '店员点开查看后立刻停止抖动');
    assert.equal(stateEvents().slice(-1)[0].nudge, false);

    panel.closePanel();
    assert.equal(panel.data.open, false);

    await panel.scan({ finalMileage: '42000' });
    assert.equal(panel.data.nudge, false, '同一批预警重新检查不重复抖动');
    await panel.scan({ finalMileage: '42000' });
    assert.equal(panel.data.nudge, true, '新出现的预警再次短时提醒');
    panel.stopNudge();
  } finally {
    panel.stopNudge();
    api.restore();
    cleanup();
  }
});

test('角标按 counts.pending 判断而非 alerts 长度；接口失败区分于“无预警”；抽屉打开时不抖动', async () => {
  installWx();
  installApp();
  const decidedView = alertsView([alert({ judgmentId: 'aj1', status: 'accepted' })], {
    counts: { total: 1, pending: 0, accepted: 1, rejected: 0, batchable: 0 }
  });
  const api = withApi({ scan: () => Promise.resolve(decidedView) });
  const panel = loadComponent('components/ai-alerts/index.js', { orderId: 'o_alert' });
  try {
    await panel.scan({});
    const stateEvents = panel.events.filter((item) => item.name === 'alertstate');
    const last = stateEvents[stateEvents.length - 1].detail;
    assert.equal(panel.data.alerts.length, 1);
    assert.equal(last.pending, 0, '当前项已处理时即使 alerts 非空，角标也恢复无待办');
    assert.equal(last.nudge, false);
    panel.stopNudge();
  } finally {
    api.restore();
  }

  api.restore();
  const failingApi = withApi({ scan: () => Promise.reject(new Error('网络超时')) });
  const errorPanel = loadComponent('components/ai-alerts/index.js', { orderId: 'o_alert' });
  try {
    await errorPanel.scan({});
    const stateEvents = errorPanel.events.filter((item) => item.name === 'alertstate');
    const last = stateEvents[stateEvents.length - 1].detail;
    assert.deepEqual(last, { pending: 0, loading: false, hasError: true, nudge: false }, '扫描失败必须输出错误态，不能伪装成无预警');
  } finally {
    failingApi.restore();
  }

  installApp();
  const pendingApi = withApi({ scan: () => Promise.resolve(alertsView([alert({ judgmentId: 'new_1' })])) });
  const openPanel = loadComponent('components/ai-alerts/index.js', { orderId: 'o_alert' });
  try {
    openPanel.openPanel();
    await openPanel.scan({});
    assert.equal(openPanel.data.nudge, false, '抽屉已打开时新扫描结果不抖动后台图标');
  } finally {
    openPanel.stopNudge();
    pendingApi.restore();
    cleanup();
  }
});

test('报价页与交车页将预警面板接入导航栏右侧入口，竣工检验页不新增预警', () => {
  installWx();
  installApp();
  try {
    for (const rel of ['pages/quote/edit/index.js', 'pages/handover/index.js']) {
      const page = loadPage(rel);
      let opened = 0;
      page.selectComponent = (selector) => (selector === '#ai-alerts' ? { openPanel: () => { opened += 1; } } : null);
      page.openAiAlerts();
      assert.equal(opened, 1);
      page.onAlertState({ detail: { pending: 3, loading: false, hasError: false, nudge: true } });
      assert.deepEqual(
        [page.data.alertPending, page.data.alertLoading, page.data.alertError, page.data.alertNudge],
        [3, false, false, true]
      );

      const wxml = fs.readFileSync(path.join(ROOT, rel.replace(/\.js$/, '.wxml')), 'utf8');
      assert.match(wxml, /slot="right" class="ai-alert-entry/);
      assert.match(wxml, /bindtap="openAiAlerts"/);
      assert.match(wxml, /bind:alertstate="onAlertState"/);
    }
    const completionWxml = fs.readFileSync(path.join(ROOT, 'pages/completion/index.wxml'), 'utf8');
    assert.ok(!completionWxml.includes('<ai-alerts'), '竣工检验页保持不加 AI 预警');
    const panelWxml = fs.readFileSync(path.join(ROOT, 'components/ai-alerts/index.wxml'), 'utf8');
    assert.ok(!panelWxml.includes('AI 主动盯着这一单'), '抽屉内删除冗余解释文案');
  } finally {
    cleanup();
  }
});

test('抽屉「查市场价」手动触发、卡片只含价格事实与理由结论、失败只提示抽屉不污染全局角标', async () => {
  installWx();
  installApp();
  global.wx.showToast = () => {};
  const marketView = alertsView([alert({
    judgmentId: 'aj_market_1',
    type: 'price_above_market',
    typeLabel: '价格偏高参考',
    title: '「更换前刹车片」报价偏高',
    risk: 'price',
    riskLabel: '涉及价格',
    requiresIndividualReview: true
  })], { marketMessage: 'AI 参考均价已核对（模型估算）' });
  marketView.alerts[0].market = {
    priceText: '¥880',
    rangeText: '¥680–¥780',
    typicalText: '¥730',
    abovePct: 21,
    tierLabel: '原厂件含工时',
    supportLevel: 'weak',
    supportLabel: '理由偏弱',
    supportSummary: '未写具体型号，少电子复位',
    highEndChannel: '4S店',
    highEndPriceText: '¥980'
  };
  const api = withApi({
    marketScan: (orderId, payload) => {
      if (payload && payload.failOnce) return Promise.reject(new Error('查价网络超时'));
      return Promise.resolve(marketView);
    }
  });
  const panel = loadComponent('components/ai-alerts/index.js', { orderId: 'o_market' });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    assert.equal(panel.data.marketCheck, true);
    panel.openPanel();
    panel.onMarketScanTap();
    assert.equal(panel.events.slice(-1)[0].name, 'marketscan');

    const freshPayload = { quote: { kind: 'main', lines: [{ name: '更换前刹车片', price: 88000, partBrand: '博世' }] } };
    await panel.scanMarket(freshPayload);
    assert.deepEqual(api.calls.marketScans[0], { orderId: 'o_market', payload: freshPayload });
    assert.equal(panel.data.alerts[0].market.rangeText, '¥680–¥780');
    assert.equal(panel.data.alerts[0].market.supportLabel, '理由偏弱');
    assert.equal(panel.data.marketMessage, 'AI 参考均价已核对（模型估算）');
    assert.equal(typeof panel.copyTalkScript, 'undefined', '组件不再提供车主话术复制');

    await panel.scanMarket({ failOnce: true });
    assert.equal(panel.data.marketMessage, '查价网络超时');
    assert.equal(panel.data.hasError, false, '查价失败不把右上角普通预警标记打成扫描失败');

    // 页面 onMarketScan 传当前最新报价 payload
    let received = null;
    page.setData({ orderId: 'o_market', lines: [{ name: '更换前刹车片', price: 88000, partBrand: '博世', partModel: 'X1' }] });
    page.selectComponent = () => ({ scanMarket: (payload) => { received = payload; } });
    page.onMarketScan();
    assert.equal(received.quote.lines[0].partBrand, '博世');
    assert.equal(received.quote.lines[0].partModel, 'X1');

    const wxml = fs.readFileSync(path.join(ROOT, 'components/ai-alerts/index.wxml'), 'utf8');
    assert.match(wxml, /查市场价/);
    assert.match(wxml, /marketCheck/);
    assert.doesNotMatch(wxml, /复制话术|talkScript|ai-alerts-actions|说明（选填）/);
    assert.ok(!wxml.includes('checkPoints'), '模板已移除核对清单');
    assert.ok(wxml.includes('supportSummary') && wxml.includes('highEndPriceText'), '模板保留理由结论与高端参考');
  } finally {
    api.restore();
    cleanup();
  }
});

test('交车页平时进页面与填里程不自动扫描，手动重查携带最新里程', async () => {
  const api = require('../../services/api');
  const { state, restore } = withApi();
  installWx();
  installApp(['advisor']);
  let page;
  try {
    page = loadPage('pages/handover/index.js');
    page.onLoad({ id: 'o_alert' });
    await settle();
    assert.equal(state.scans.length, 0, '进入交车页不自动扫描预警');

    page.onFieldInput({ currentTarget: { dataset: { field: 'finalMileage' } }, detail: { value: '68000' } });
    await new Promise((resolve) => setTimeout(resolve, 480));
    assert.equal(state.scans.length, 0, '修改交车里程不再触发防抖自动扫描');
    assert.ok(!page.alertScanTimer, '不再排定自动扫描定时器');

    page.selectComponent = () => ({ scan: (payload) => { state.scans.push(payload); } });
    page.onAlertsRescan();
    assert.deepEqual(state.scans[state.scans.length - 1], { finalMileage: '68000' }, '手动扫描携带最新交车里程');
  } finally {
    restore();
    cleanup();
  }
});

function quotePageWithBrakePad() {
  const page = loadPage('pages/quote/edit/index.js');
  page.setData({
    orderId: 'o_alert',
    quoteKind: 'main',
    isSupplement: false,
    readOnly: false,
    submitting: false,
    detectionEnabled: false,
    selectedAuthorizationId: '',
    changeReason: '',
    lines: [{
      name: '前刹车片', qty: 1, price: 80000, note: '', supplyType: 'service',
      partSource: '', partBrand: '', partModel: '', warranty: '', photoId: ''
    }]
  });
  page.draft = { clear() {}, flush() {}, schedule() {}, markApplied() {} };
  return page;
}

test('报价点提交才跑带市场价的 AI 预检：800 元刹车片无 pending 直接发，有 pending 交店员决定', async () => {
  const api = require('../../services/api');
  const { state, restore } = withApi({
    scan: () => Promise.resolve(alertsView([]))
  });
  installWx();
  installApp(['advisor']);
  const originalSave = api.saveQuote;
  const originalLink = api.createOwnerLink;
  let saveCalls = 0;
  let linkCalls = 0;
  api.saveQuote = () => {
    saveCalls += 1;
    return Promise.resolve({
      mainQuote: { id: 'q_800', kind: 'main', status: 'sent' },
      quotes: [{ id: 'q_800', kind: 'main', status: 'sent' }],
      precheckReports: [{ id: 'r1', scope: 'precheck', scopeLabel: '预检报告', publishedAt: 1700000000000 }]
    });
  };
  api.createOwnerLink = () => { linkCalls += 1; return Promise.resolve({ path: '/pages/owner/quote/index?token=x' }); };
  try {
    const page = quotePageWithBrakePad();
    const panelCalls = { present: 0, close: 0 };
    page.selectComponent = () => ({
      applyView() {},
      notifyState() {},
      presentReview() { panelCalls.present += 1; },
      closePanel() { panelCalls.close += 1; }
    });

    assert.equal(state.scans.length, 0, '进入编辑不触发扫描');
    page.submit();
    await settle();
    assert.equal(state.scans.length, 1, '提交时跑一次预检');
    assert.equal(state.scans[0].includeMarket, true, '提交预检必须携带 includeMarket:true');
    assert.ok(state.scans[0].quote.lines.some((line) => line.name === '前刹车片' && line.price === 80000), '800 元（80000 分）原样传给后端');
    assert.equal(saveCalls, 1, '无 pending 自动保存报价');
    assert.equal(linkCalls, 1, '无 pending 直接生成车主链接');

    // 有 pending：不保存、不硬拦，打开抽屉由店员决定
    saveCalls = 0; linkCalls = 0; state.scans.length = 0;
    page.alertApprovedKey = '';
    page.setData({ submitting: false, quoteOwnerLink: null });
    const handlers = { scan: () => Promise.resolve(alertsView([alert({ type: 'price_above_market', title: '「前刹车片」高于市场区间', detail: '市场区间 ¥450–¥780' })])) };
    const { api: api2 } = (function() { return { api: require('../../services/api') }; })();
    const originalScan2 = api2.scanOrderAlerts;
    api2.scanOrderAlerts = (id, payload) => { state.scans.push(payload); return handlers.scan(payload); };
    try {
      page.submit();
      await settle();
      assert.equal(saveCalls, 0, '有 pending 时先不发给车主');
      assert.equal(panelCalls.present, 1, '调用面板 presentReview 展示问题明细');
      assert.equal(page.data.alertReviewMode, true, '抽屉进入复核模式');
      assert.equal(page.data.submitting, false);

      // 店员点「仍要发给车主」：指纹未变，不再重复跑预检直接发
      page.onAlertReviewProceed();
      await settle();
      assert.equal(saveCalls, 1, '点继续后保存报价');
      assert.equal(linkCalls, 1, '点继续后生成车主链接');
      assert.equal(state.scans.length, 1, '内容未改时「仍要发」不重复跑预检');

      // 店员改了价格再提交：必须重新预检
      saveCalls = 0; linkCalls = 0;
      page.setData({
        submitting: false,
        quoteOwnerLink: null,
        lines: [Object.assign({}, page.data.lines[0], { price: 90000 })]
      });
      page.submit();
      await settle();
      assert.equal(state.scans.length, 2, '改价后再次提交重新跑预检');
      assert.equal(saveCalls, 0, '改价后仍有 pending 仍需店员决定');
    } finally {
      api2.scanOrderAlerts = originalScan2;
    }
  } finally {
    api.saveQuote = originalSave;
    api.createOwnerLink = originalLink;
    restore();
    cleanup();
  }
});

test('报价 AI 预检接口失败时不硬卡手工流程，弹窗确认后才直接发送', async () => {
  const api = require('../../services/api');
  const { state, restore } = withApi({
    scan: () => Promise.reject(new Error('AI 服务繁忙'))
  });
  const wxCalls = installWx();
  installApp(['advisor']);
  let modalOpts = null;
  wx.showModal = (opts) => { modalOpts = opts; };
  const originalSave = api.saveQuote;
  let saveCalls = 0;
  api.saveQuote = () => {
    saveCalls += 1;
    return Promise.resolve({
      mainQuote: { id: 'q_800', kind: 'main', status: 'sent' },
      quotes: [{ id: 'q_800', kind: 'main', status: 'sent' }],
      precheckReports: [{ id: 'r1' }]
    });
  };
  const originalLink = api.createOwnerLink;
  api.createOwnerLink = () => Promise.resolve({ path: '/pages/owner/quote/index?token=x' });
  try {
    const page = quotePageWithBrakePad();
    page.selectComponent = () => ({ applyView() {}, notifyState() {} });
    page.submit();
    await settle();
    assert.equal(state.scans.length, 1);
    assert.equal(saveCalls, 0, '接口失败且店员未确认前不发送');
    assert.equal(modalOpts.confirmText, '直接发送');
    assert.ok([...modalOpts.cancelText].length <= 4, '取消按钮文案不超过 4 字');
    modalOpts.success({ confirm: true });
    await settle();
    assert.equal(saveCalls, 1, '店员确认后直接发送');
  } finally {
    api.saveQuote = originalSave;
    api.createOwnerLink = originalLink;
    restore();
    cleanup();
  }
});

test('交车页点确认交车才跑预警：有 pending 暂不交车，点继续后执行交车', async () => {
  const api = require('../../services/api');
  const { state, restore } = withApi();
  installWx();
  installApp(['advisor']);
  const originalHandover = api.handover;
  let handoverCalls = 0;
  api.handover = () => {
    handoverCalls += 1;
    return Promise.resolve({ id: 'o_alert', report: null });
  };
  try {
    const page = loadPage('pages/handover/index.js');
    page.setData({ orderId: 'o_alert', finalMileage: '68000', formUnlocked: true, submitting: false });
    page.validateBeforeSubmit = () => true;
    page.deriveOldParts = () => ({ value: 'none' });
    page.buildReportPreviewSections = () => [];
    const panelCalls = { present: 0 };
    page.selectComponent = () => ({
      applyView() {},
      notifyState() {},
      presentReview() { panelCalls.present += 1; },
      closePanel() {}
    });

    page.submit();
    await settle();
    assert.equal(state.scans.length, 1, '确认交车时触发一次扫描');
    assert.deepEqual(state.scans[0], { finalMileage: '68000' });
    assert.equal(handoverCalls, 0, '有 pending 时先不交车');
    assert.equal(panelCalls.present, 1, '展示预警明细给店员');
    assert.equal(page.data.alertReviewMode, true);

    page.onAlertReviewProceed();
    await settle();
    assert.equal(handoverCalls, 1, '店员点「仍要确认交车」后执行交车');
  } finally {
    api.handover = originalHandover;
    restore();
    cleanup();
  }
});
