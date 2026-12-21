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
    setClipboardData() {},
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

function order(patch = {}) {
  return Object.assign({
    id: 'o_draft',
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
  }, patch);
}

function judgment(overrides = {}) {
  return Object.assign({
    judgmentId: 'aj1',
    name: '更换前刹车片',
    partAdvice: '品牌件，规格以门店常用件为准',
    laborAdvice: '拆卸更换并调整',
    source: 'precheck',
    sourceLabel: '预检异常项',
    sourceItemName: '右前刹车片',
    basis: '预检发现磨损接近极限',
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
    photoId: 'p1',
    priceHint: { minCents: 38000, maxCents: 42000, avgCents: 40000, lastCents: 42000, sampleCount: 2 }
  }, overrides);
}

function draftView(overrides = {}) {
  return Object.assign({
    orderId: 'o_draft',
    canDraft: true,
    generated: true,
    stale: false,
    judgments: [judgment()],
    findings: [{ id: 'i1', source: 'precheck', sourceLabel: '预检异常项', name: '右前刹车片', note: '厚度不足', photoId: 'p1' }],
    counts: { total: 1, pending: 1, accepted: 0, rejected: 0 }
  }, overrides);
}

function withApi(orderData, handlers = {}) {
  const api = require('../../services/api');
  const original = {
    getOrder: api.getOrder,
    getQuoteDraft: api.getQuoteDraft,
    generateQuoteDraft: api.generateQuoteDraft,
    decideQuoteDraftItem: api.decideQuoteDraftItem
  };
  const calls = { getDraft: 0, generate: [], decide: [] };
  api.getOrder = () => Promise.resolve(orderData);
  api.getQuoteDraft = () => {
    calls.getDraft += 1;
    return handlers.getDraft ? handlers.getDraft() : Promise.resolve(draftView({ generated: false, judgments: [] }));
  };
  api.generateQuoteDraft = (orderId, payload) => {
    calls.generate.push(payload);
    return handlers.generate ? handlers.generate(payload) : Promise.resolve(draftView());
  };
  api.decideQuoteDraftItem = (orderId, judgmentId, payload) => {
    calls.decide.push({ judgmentId, payload });
    return handlers.decide
      ? handlers.decide(judgmentId, payload)
      : Promise.resolve({ judgment: null, draft: draftView({ judgments: [judgment({ status: 'accepted', statusLabel: '已确认' })] }) });
  };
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
}

test('打开报价页自动起草；草稿逐项确认后才进入表单，金额留空由门店填写', async () => {
  installWx();
  installApp();
  const api = withApi(order());
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    assert.equal(api.calls.getDraft, 1, '打开页面读取草稿');
    assert.equal(api.calls.generate.length, 1, '还没有草稿时自动起草一次');
    assert.deepEqual(api.calls.generate[0], { force: false });
    assert.equal(page.data.draftJudgments.length, 1);
    assert.equal(page.data.draftJudgments[0].name, '更换前刹车片');
    assert.equal(page.data.draftJudgments[0].requiresIndividualReview, true);
    assert.match(page.data.draftJudgments[0].priceHintText, /本店历史 2 次/);
    assert.equal(page.data.draftJudgments[0].photoUrl, 'https://img/p1.jpg');
    // 草稿不进入表单：只有店员确认之后才加入。
    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片']);

    page.decideDraft({ currentTarget: { dataset: { judgmentId: 'aj1', action: 'accept' } } });
    await settle();

    assert.deepEqual(api.calls.decide.map((item) => item.payload.action), ['accept']);
    const adopted = page.data.lines.find((line) => line.name === '更换前刹车片');
    assert.ok(adopted, '确认后草稿进入报价表单');
    assert.equal(adopted.price, 0, 'AI 不定价：金额由门店填写');
    assert.equal(adopted.priceText, '');
    assert.equal(adopted.photoId, 'p1');
    assert.equal(adopted.draftHint.partAdvice, '品牌件，规格以门店常用件为准');
    assert.match(adopted.draftHint.priceHintText, /本店历史 2 次/);
    assert.equal(page.data.draftJudgments[0].status, 'accepted');
  } finally {
    api.restore();
    cleanup();
  }
});

test('否决的草稿不进入报价；报价草稿不提供批量确认', async () => {
  installWx();
  installApp();
  const api = withApi(order(), {
    decide: () => Promise.resolve({
      judgment: null,
      draft: draftView({ judgments: [judgment({ status: 'rejected', statusLabel: '已否决' })] })
    })
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    page.decideDraft({ currentTarget: { dataset: { judgmentId: 'aj1', action: 'reject' } } });
    await settle();

    assert.deepEqual(api.calls.decide.map((item) => item.payload.action), ['reject']);
    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片'], '否决的草稿不进入报价');
    assert.equal(page.data.draftJudgments[0].status, 'rejected');
    assert.equal(typeof page.decideDrafts, 'undefined', '不提供批量确认入口');
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
    assert.ok(!/全部确认|批量确认/.test(wxml), '页面不提供批量确认按钮');
  } finally {
    api.restore();
    cleanup();
  }
});

test('改判记录店员自己的处置并以店员版本进入报价', async () => {
  installWx();
  installApp();
  const api = withApi(order(), {
    decide: (judgmentId, payload) => Promise.resolve({
      judgment: null,
      draft: draftView({
        judgments: [judgment({ status: 'rejected', statusLabel: '已改判', overridden: true, override: { name: payload.name } })]
      })
    })
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    page.decideDraft({ currentTarget: { dataset: { judgmentId: 'aj1', action: 'override' } } });
    assert.equal(page.data.showDraftOverride, true);
    page.onDraftOverrideInput({ currentTarget: { dataset: { field: 'name' } }, detail: { value: '更换前刹车片（含刹车盘打磨）' } });
    page.onDraftOverrideInput({ currentTarget: { dataset: { field: 'laborAdvice' } }, detail: { value: '拆卸更换并打磨刹车盘' } });
    page.confirmDraftOverride();
    await settle();

    const decided = api.calls.decide[0];
    assert.equal(decided.payload.action, 'override');
    assert.equal(decided.payload.name, '更换前刹车片（含刹车盘打磨）');
    const adopted = page.data.lines.find((line) => line.name === '更换前刹车片（含刹车盘打磨）');
    assert.ok(adopted);
    assert.equal(adopted.draftHint.laborAdvice, '拆卸更换并打磨刹车盘');
    assert.equal(adopted.price, 0);
  } finally {
    api.restore();
    cleanup();
  }
});

test('已有草稿时提示还有 N 条检测发现未带入，一键补入', async () => {
  installWx();
  installApp();
  const api = withApi(order(), {
    getDraft: () => Promise.resolve(draftView({
      generated: true,
      judgments: [],
      findings: [
        { id: 'i1', source: 'precheck', sourceLabel: '预检异常项', name: '右前刹车片', note: '厚度不足', photoId: 'p1' },
        { id: 't1', source: 'teardown', sourceLabel: '拆检结论', name: '前刹车分泵', note: '活塞卡滞', photoId: 'p2' }
      ]
    }))
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    assert.equal(api.calls.generate.length, 0, '已有草稿时不重复起草');
    assert.equal(page.data.missingFindingsCount, 1, '拆检结论还没进报价');
    page.useFindings();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片', '前刹车分泵']);
    assert.equal(page.data.lines[1].note, '活塞卡滞');
    assert.equal(page.data.missingFindingsCount, 0);
  } finally {
    api.restore();
    cleanup();
  }
});

test('AI 不可用时手工流程不受影响', async () => {
  installWx();
  installApp();
  const api = withApi(order(), {
    getDraft: () => Promise.reject(new Error('AI 报价草稿尚未配置，可手工填写或带出检测发现'))
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    assert.match(page.data.draftMessage, /AI 草稿暂不可用/);
    assert.equal(page.data.draftJudgments.length, 0);
    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片'], '预检异常项照常带出');
    page.addLine();
    assert.equal(page.data.lines.length, 2, '手工新增项目照常可用');
  } finally {
    api.restore();
    cleanup();
  }
});

test('增项报价不请求报价草稿', async () => {
  installWx();
  installApp();
  const api = withApi(order());
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft', kind: 'supplement' });
    await settle();
    assert.equal(api.calls.getDraft, 0);
    assert.equal(api.calls.generate.length, 0);
  } finally {
    api.restore();
    cleanup();
  }
});

test('增项报价带入已授权拆检异常结论，仍不请求报价草稿', async () => {
  installWx();
  installApp();
  const api = withApi(order({
    findings: [{
      id: 'i1', title: '右前刹车片', severity: 'major', advice: '需处理，已与车主说明', note: '厚度不足', photoId: 'p1'
    }],
    teardownFindings: [{
      id: 't1', source: 'teardown', title: '刹车卡钳导向销及防尘套', note: '导向销锈蚀卡滞', photoId: 'p2'
    }]
  }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft', kind: 'supplement' });
    await settle();

    assert.equal(api.calls.getDraft, 0, '增项报价不请求报价草稿');
    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片', '刹车卡钳导向销及防尘套']);
    assert.equal(page.data.lines[1].note, '导向销锈蚀卡滞');
    assert.equal(page.data.missingFindingsCount, 0);

    page.setData({ lines: page.data.lines.slice(0, 1) }, () => page.recalc());
    assert.equal(page.data.missingFindingsCount, 1, '删掉后仍可从检测发现补回');
    page.useFindings();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片', '刹车卡钳导向销及防尘套']);
  } finally {
    api.restore();
    cleanup();
  }
});
