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
    decideQuoteDraftItem: api.decideQuoteDraftItem,
    saveQuote: api.saveQuote,
    createOwnerLink: api.createOwnerLink
  };
  const calls = { getDraft: 0, generate: [], decide: [], saves: [], links: [] };
  const events = [];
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
    calls.decide.push({ orderId, judgmentId, payload });
    events.push(`decide:${judgmentId}:${payload.action}`);
    return handlers.decide
      ? handlers.decide(judgmentId, payload)
      : Promise.resolve({ judgment: null, draft: draftView({ judgments: [judgment({ status: 'accepted', statusLabel: '已确认' })] }) });
  };
  api.saveQuote = (orderId, lines, options) => {
    calls.saves.push({ orderId, lines: JSON.parse(JSON.stringify(lines)), options });
    events.push('save');
    return handlers.save ? handlers.save(orderId, lines, options) : Promise.resolve(orderData);
  };
  api.createOwnerLink = (...args) => {
    calls.links.push(args);
    return handlers.createOwnerLink
      ? handlers.createOwnerLink(...args)
      : Promise.resolve({ path: '/pages/owner/quote/index?token=test', quoteId: args[2] || '' });
  };
  return {
    calls,
    events,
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

test('打开报价页自动起草；AI 推荐直接写进报价单并标出 AI 推荐，推荐理由默认收起、金额留空', async () => {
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
    assert.equal(page.data.linesPreparing, false, '草稿到达后结束等待占位');
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片'], 'AI 推荐直接进入报价单，不再单独成块');
    const line = page.data.lines[0];
    assert.equal(line.ai.judgmentId, 'aj1');
    assert.equal(line.ai.status, 'pending');
    assert.equal(line.ai.open, false, '推荐理由默认收起');
    assert.equal(line.ai.name, '更换前刹车片');
    assert.equal(line.ai.basis, '预检发现磨损接近极限');
    assert.equal(line.ai.partAdvice, '品牌件，规格以门店常用件为准');
    assert.equal(line.ai.laborAdvice, '拆卸更换并调整');
    assert.match(line.ai.priceHintText, /本店历史 2 次/);
    assert.equal(line.ai.sourceLabel, '预检异常项');
    assert.equal(line.ai.sourceItemName, '右前刹车片');
    assert.equal(line.price, 0, 'AI 不定价：金额由门店填写');
    assert.equal(line.priceText, '');
    assert.equal(line.amountText, '¥0');
    assert.equal(line.photoId, 'p1');
    assert.equal(line.findingTitle, '右前刹车片');
    assert.deepEqual(Object.keys(line.draftHint).sort(), ['basis', 'laborAdvice', 'partAdvice', 'priceHintText']);
    assert.equal(line.draftHint.partAdvice, '品牌件，规格以门店常用件为准');
    assert.match(line.draftHint.priceHintText, /本店历史 2 次/);
    assert.equal(page.data.draftJudgments.length, 1);
    assert.match(page.data.draftJudgments[0].priceHintText, /本店历史 2 次/);
    assert.equal(page.data.draftPendingCount, 1);
    assert.equal(page.data.missingFindingsCount, 0, '来源检测发现已算带入');
    assert.equal(api.calls.decide.length, 0, '只进入报价单，不立刻提交确认或否决');

    page.toggleAiReason({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines[0].ai.open, true, '点 AI 推荐展开推荐理由');
    page.toggleAiReason({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines[0].ai.open, false);

    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'price' } }, detail: { value: '460' } });
    assert.equal(page.data.lines[0].price, 46000);
    assert.equal(page.data.lines[0].priceText, '460');
    assert.equal(page.data.lines[0].amountText, '¥460');
    assert.equal(page.data.lines[0].ai.status, 'pending', '填金额不改 AI 状态，发出前才逐项记账');
    assert.equal(api.calls.decide.length, 0);
    assert.equal(typeof page.decideDraft, 'undefined');
  } finally {
    api.restore();
    cleanup();
  }
});

test('删掉 AI 推荐直接记为否决，不再提示补入同一发现；报价页不提供批量确认', async () => {
  const wxCalls = installWx();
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
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片']);

    page.removeLine({ currentTarget: { dataset: { index: 0 } } });
    await settle();

    assert.deepEqual(api.calls.decide.map((item) => ({ judgmentId: item.judgmentId, payload: item.payload })), [
      { judgmentId: 'aj1', payload: { action: 'reject' } }
    ], '删除即否决这条 AI 推荐');
    assert.deepEqual(page.data.lines.map((line) => line.name), [], '报价单不再有这条推荐');
    assert.equal(page.data.draftJudgments[0].status, 'rejected');
    assert.equal(page.data.draftPendingCount, 0);
    assert.equal(page.data.missingFindingsCount, 0, '店员删掉的 AI 推荐不再当成漏掉的检测发现');
    page.useFindings();
    assert.deepEqual(page.data.lines.map((line) => line.name), [], '不能把刚删掉的推荐再补回来');
    assert.match(wxCalls.toasts[wxCalls.toasts.length - 1].title, /没有可带出的检测发现/);
    assert.equal(typeof page.decideDrafts, 'undefined', '不提供批量确认入口');
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
    assert.ok(!/全部确认|批量确认/.test(wxml), '页面不提供批量确认按钮');
    assert.ok(!/AI 建议/.test(wxml), '不再单独列 AI 建议块');
  } finally {
    api.restore();
    cleanup();
  }
});

test('首次进入起草中只显示占位，AI 推荐到达后直接进报价单', async () => {
  installWx();
  installApp();
  let resolveGenerate;
  const api = withApi(order(), {
    generate: () => new Promise((resolve) => { resolveGenerate = resolve; })
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    assert.equal(page.data.linesPreparing, true, '起草中显示占位');
    assert.match(page.data.linesPreparingText, /正在按 1 条检测发现起草报价项目/);
    assert.deepEqual(page.data.lines.map((line) => line.name), [], '等待 AI 时不先铺平铺检测发现');
    assert.equal(page.data.draftJudgments.length, 0, '草稿未返回前不显示推荐');

    resolveGenerate(draftView());
    await settle();

    assert.equal(page.data.linesPreparing, false);
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片'], 'AI 推荐到达后直接进报价单');
    assert.equal(page.data.lines.length, 1);
    assert.equal(page.data.lines[0].ai.status, 'pending');
    assert.equal(page.data.lines[0].ai.open, false);
    assert.equal(page.data.draftJudgments.length, 1);
    assert.equal(page.data.draftPendingCount, 1);
    assert.equal(api.calls.decide.length, 0);
  } finally {
    api.restore();
    cleanup();
  }
});

test('等待起草时手工填写的内容不被后到的 AI 推荐覆盖', async () => {
  installWx();
  installApp();
  let resolveGenerate;
  const api = withApi(order(), {
    generate: () => new Promise((resolve) => { resolveGenerate = resolve; })
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    page.addLine();
    page.onLineInput({
      currentTarget: { dataset: { index: 0, field: 'name' } },
      detail: { value: '车主指定：四轮定位' }
    });
    page.onLineInput({
      currentTarget: { dataset: { index: 0, field: 'price' } },
      detail: { value: '200' }
    });

    resolveGenerate(draftView());
    await settle();

    assert.deepEqual(page.data.lines.map((line) => line.name), ['车主指定：四轮定位', '更换前刹车片'], '已有手工内容原样保留，AI 推荐追加在后');
    assert.equal(page.data.lines[0].ai, undefined);
    assert.equal(page.data.lines[0].price, 20000, '手工填的金额保留');
    assert.equal(page.data.lines[1].ai.status, 'pending');
    assert.equal(page.data.draftJudgments.length, 1);
  } finally {
    api.restore();
    cleanup();
  }
});

test('首次起草失败只兜底一次；重新起草后 AI 推荐按来源发现原地升级，不出现相似两条', async () => {
  installWx();
  installApp();
  let attempts = 0;
  const api = withApi(order(), {
    generate: () => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error('AI 报价草稿尚未配置，可手工填写或带出检测发现'));
      return Promise.resolve(draftView());
    }
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    assert.equal(page.data.linesPreparing, false);
    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片'], '失败后才按检测发现兜底');
    assert.equal(page.data.lines[0].findingTitle, '右前刹车片');
    assert.match(page.data.draftMessage, /AI 草稿暂不可用/);
    assert.equal(page.data.draftJudgments.length, 0);

    page.onLineInput({
      currentTarget: { dataset: { index: 0, field: 'price' } },
      detail: { value: '120' }
    });
    page.regenerateDraft();
    await settle();

    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片'], '按来源检测发现原地升级，不新增相似第二条');
    assert.equal(page.data.lines.length, 1);
    const upgraded = page.data.lines[0];
    assert.equal(upgraded.note, '厚度不足', '原有依据保留');
    assert.equal(upgraded.photoId, 'p1');
    assert.equal(upgraded.price, 12000, '店员已填金额保留');
    assert.equal(upgraded.priceText, '120');
    assert.equal(upgraded.findingTitle, '右前刹车片');
    assert.equal(upgraded.draftHint.partAdvice, '品牌件，规格以门店常用件为准');
    assert.equal(upgraded.ai.status, 'pending');
    assert.equal(upgraded.ai.name, '更换前刹车片');
    assert.equal(page.data.draftJudgments.length, 1);
    assert.equal(page.data.draftPendingCount, 1);
    assert.equal(page.data.draftMessage, '');
    assert.equal(page.data.missingFindingsCount, 0);
  } finally {
    api.restore();
    cleanup();
  }
});

test('发出报价前逐项记录 AI 推荐处置：名称没改记确认，改了名称记改判', async () => {
  installWx();
  installApp();
  const view = draftView({
    judgments: [
      judgment(),
      judgment({
        judgmentId: 'aj2',
        name: '四轮定位',
        partAdvice: '仅前轮定位',
        laborAdvice: '',
        basis: '方向盘跑偏',
        sourceItemName: '四轮定位',
        photoId: '',
        priceHint: null
      })
    ],
    findings: [
      { id: 'i1', source: 'precheck', sourceLabel: '预检异常项', name: '右前刹车片', note: '厚度不足', photoId: 'p1' },
      { id: 'i2', source: 'precheck', sourceLabel: '预检异常项', name: '四轮定位', note: '方向盘跑偏', photoId: '' }
    ],
    counts: { total: 2, pending: 2, accepted: 0, rejected: 0 }
  });
  const api = withApi(order({
    precheckReports: [{ id: 'r_pre', scope: 'precheck', publishedAt: '2026-12-18T01:00:00Z' }]
  }), {
    generate: () => Promise.resolve(view)
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片', '四轮定位']);

    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'service' } } });
    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'price' } }, detail: { value: '460' } });
    page.setLineSupply({ currentTarget: { dataset: { index: 1, value: 'service' } } });
    page.onLineInput({ currentTarget: { dataset: { index: 1, field: 'price' } }, detail: { value: '200' } });
    page.onLineInput({ currentTarget: { dataset: { index: 1, field: 'name' } }, detail: { value: '四轮定位（含道路测试）' } });

    page.submit();
    await settle();

    assert.equal(api.calls.saves.length, 1, '报价照常保存');
    assert.deepEqual(api.calls.decide.map((item) => ({ judgmentId: item.judgmentId, payload: item.payload })), [
      { judgmentId: 'aj1', payload: { action: 'accept' } },
      {
        judgmentId: 'aj2',
        payload: {
          action: 'override',
          name: '四轮定位（含道路测试）',
          partAdvice: '仅前轮定位',
          laborAdvice: ''
        }
      }
    ]);
    assert.ok(api.events.indexOf('decide:aj1:accept') >= 0 && api.events.indexOf('decide:aj1:accept') < api.events.indexOf('save'));
    assert.ok(api.events.indexOf('decide:aj2:override') >= 0 && api.events.indexOf('decide:aj2:override') < api.events.indexOf('save'), '先逐项记账再保存报价');
    assert.deepEqual(api.calls.saves[0].lines.map((line) => line.name), ['更换前刹车片', '四轮定位（含道路测试）']);
    assert.deepEqual(api.calls.saves[0].lines.map((line) => line.price), [46000, 20000]);
    assert.equal(page.data.lines[0].ai.status, 'accepted');
    assert.equal(page.data.lines[1].ai.status, 'overridden');
    assert.equal(page.data.draftJudgments[0].status, 'accepted');
    assert.equal(page.data.draftJudgments[1].status, 'rejected');
    assert.equal(page.data.draftJudgments[1].overridden, true);
    assert.equal(page.data.draftJudgments[1].override.name, '四轮定位（含道路测试）');
    assert.equal(page.data.draftPendingCount, 0);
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

test('AI 草稿里的检测/检查类推荐会被隐藏，也不占待确认数', async () => {
  installWx();
  installApp();
  const api = withApi(order({
    inspectionItems: [
      { id: 'i_check', name: '灯光检查', result: 'abnormal', handling: 'now', note: '大灯偏暗', photoId: 'p1' },
      { id: 'i1', name: '右前刹车片', result: 'abnormal', handling: 'now', note: '厚度不足', photoId: 'p1' }
    ]
  }), {
    generate: () => Promise.resolve(draftView({
      judgments: [
        judgment({ judgmentId: 'aj_check', name: '灯光检查', sourceItemName: '灯光检查', basis: '大灯偏暗' }),
        judgment()
      ],
      findings: [
        { id: 'i_check', source: 'precheck', sourceLabel: '预检异常项', name: '灯光检查', note: '大灯偏暗', photoId: 'p1' },
        { id: 'i1', source: 'precheck', sourceLabel: '预检异常项', name: '右前刹车片', note: '厚度不足', photoId: 'p1' }
      ],
      counts: { total: 2, pending: 2, accepted: 0, rejected: 0 }
    }))
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片']);
    assert.deepEqual(page.data.draftJudgments.map((item) => item.name), ['更换前刹车片']);
    assert.equal(page.data.draftPendingCount, 1);
    assert.equal(page.data.missingFindingsCount, 0);
  } finally {
    api.restore();
    cleanup();
  }
});

test('AI 草稿只剩检测/检查类项时不展示空白推荐，按可报价发现兜底，手工仍可添加', async () => {
  installWx();
  installApp();
  const api = withApi(order({
    inspectionItems: [
      { id: 'i_check', name: '灯光检查', result: 'abnormal', handling: 'now', note: '大灯偏暗', photoId: 'p1' }
    ]
  }), {
    generate: () => Promise.resolve(draftView({
      judgments: [judgment({ judgmentId: 'aj_check', name: '灯光检查', sourceItemName: '灯光检查', basis: '大灯偏暗' })],
      findings: [{ id: 'i_check', source: 'precheck', sourceLabel: '预检异常项', name: '灯光检查', note: '大灯偏暗', photoId: 'p1' }],
      counts: { total: 1, pending: 1, accepted: 0, rejected: 0 }
    }))
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    assert.deepEqual(page.data.lines, [], '检测/检查类草稿不铺成空白报价行');
    assert.deepEqual(page.data.draftJudgments, []);
    assert.equal(page.data.draftPendingCount, 0);
    assert.equal(page.data.linesPreparing, false);
    assert.match(page.data.linesEmptyHint, /暂无可报价的维修项目/);
    assert.match(page.data.draftMessage, /可手工添加项目/);

    page.addLine();
    assert.equal(page.data.lines.length, 1, '手工新增项目照常可用');
  } finally {
    api.restore();
    cleanup();
  }
});

test('AI 草稿失败时兜底只带出可报价发现，检测/检查类发现不铺成报价行', async () => {
  installWx();
  installApp();
  const api = withApi(order({
    inspectionItems: [
      { id: 'i_check', name: '灯光检查', result: 'abnormal', handling: 'now', note: '大灯偏暗', photoId: 'p1' },
      { id: 'i1', name: '右前刹车片', result: 'abnormal', handling: 'now', note: '厚度不足', photoId: 'p1' }
    ]
  }), {
    getDraft: () => Promise.reject(new Error('AI 报价草稿尚未配置'))
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft' });
    await settle();

    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片']);
    assert.match(page.data.draftMessage, /已按检测发现带出/);
    assert.equal(page.data.missingFindingsCount, 0);
  } finally {
    api.restore();
    cleanup();
  }
});

test('增项报价带入发现时排除检测/检查类标题', async () => {
  installWx();
  installApp();
  const api = withApi(order({
    findings: [
      { id: 'f1', title: '灯光检查', severity: 'minor', advice: '大灯偏暗', note: '亮度不足', photoId: 'p1' },
      { id: 'f2', title: '右前刹车片', severity: 'major', advice: '需处理，已与车主说明', note: '厚度不足', photoId: 'p1' }
    ]
  }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_draft', kind: 'supplement' });
    await settle();

    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片']);
    assert.equal(page.data.missingFindingsCount, 0);
  } finally {
    api.restore();
    cleanup();
  }
});

test('报价页兜底对话：检测/检查类新行不加入、不能改名成检测项，金额改动仍落地', () => {
  installWx();
  const page = loadPage('pages/quote/edit/index.js');
  const { createApplier, emptyUndo } = require('../../utils/assistant-draft');
  try {
    page.data.order = order();
    const line = {
      key: 'l1',
      name: '更换前刹车片',
      qty: 1,
      price: 68000,
      priceText: '680.00',
      amountText: '¥680',
      detailOpen: false,
      note: '磨损到极限',
      photoId: '',
      supplyType: 'parts',
      partSource: 'store',
      partBrand: '博世',
      partModel: 'BP1',
      warranty: '',
      feeSplitEnabled: false,
      feeSplitExpanded: false,
      partsFeeText: '',
      laborFeeText: '',
      otherFeeText: '',
      feeSplitNote: '',
      splitTotalText: '',
      splitDiffText: '',
      splitMatched: false
    };
    const lines = [line];
    page.data.lines = lines;
    const applier = createApplier();
    const undo = emptyUndo();
    const receipts = [];

    page.applyAssistantDraftLines(applier, undo, receipts, lines, {
      lines: [
        { name: '灯光检查', amountText: '50', note: '大灯偏暗', supplyType: 'service' },
        { name: '左前大灯检查与近光灯泡更换', amountText: '180', note: '灯罩老化', supplyType: 'parts' }
      ],
      corrections: [
        { lineKey: 'l1', name: '更换前刹车片', nextName: '拆检正时罩盖', amountText: '700', reason: '改名并改价' }
      ]
    });

    assert.deepEqual(lines.map((item) => item.name), ['更换前刹车片', '左前大灯检查与近光灯泡更换']);
    assert.equal(lines[0].price, 70000, '不能改名成检测项，但金额改动仍落地');
    assert.equal(lines[0].priceText, '700.00');
    assert.equal(lines[1].price, 18000);
    const summary = applier.summary();
    assert.match(summary.skippedText, /灯光检查（检测\/检查类项目不能列入报价单/);
    assert.match(summary.skippedText, /拆检正时罩盖（检测\/检查类项目不能列入报价单，未改名）/);
    assert.equal(receipts.length, 1);
  } finally {
    cleanup();
  }
});

test('恢复服务端报价草稿时，只剩检测/检查类旧行视为无内容，不覆盖页面现有项目', async () => {
  installWx();
  installApp();
  const api = require('../../services/api');
  const originalAgentDraft = api.agentDraft;
  api.agentDraft = () => Promise.resolve({
    updatedAt: '2026-12-23T09:00:00Z',
    data: {
      main: {
        lines: [{ kind: 'repair', name: '灯光检查', qty: 1, price: 5000 }],
        changeReason: ''
      }
    }
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_draft';
    page.data.readOnly = false;
    page.data.quoteLocked = false;
    page.data.viewQuoteId = '';
    page.setData({ lines: [{ key: 'l_manual', name: '更换前刹车片', note: '', photoId: '' }] });

    await page.restoreAgentDraft(0);

    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片']);
  } finally {
    api.agentDraft = originalAgentDraft;
    cleanup();
  }
});

test('服务端草稿更新时挂回对话上传的待落库照片并展示签名的预览地址', async () => {
  installWx();
  installApp();
  const api = require('../../services/api');
  const originalAgentDraft = api.agentDraft;
  const pendingId = 'ap_0123456789abcdef01234567';
  api.agentDraft = () => Promise.resolve({
    updatedAt: '2026-12-24T09:00:00Z',
    data: {
      main: {
        lines: [{
          id: 'dl_disc',
          kind: 'repair',
          name: '更换前刹车盘',
          qty: 1,
          price: 60000,
          supplyType: 'service',
          evidence: {
            photoId: pendingId,
            note: '拆下后发现起槽',
            photoUrl: 'storage://merchant-photos/s1/quote/2026/12/24/disc.jpg',
            photoCaption: '旧刹车盘磨损起槽',
            photoPreviewUrl: 'https://img/signed/disc.jpg'
          }
        }],
        changeReason: ''
      }
    }
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_draft';
    page.data.order = order();
    page.data.readOnly = false;
    page.data.quoteLocked = false;
    page.data.viewQuoteId = '';
    page.setData({
      photos: [{ id: 'p1', url: 'https://img/p1.jpg', previewUrl: 'https://img/p1.jpg', caption: '前刹车片磨损', captionStatus: 'confirmed' }]
    });

    await page.restoreAgentDraft(0);

    assert.equal(page.data.lines[0].name, '更换前刹车盘');
    assert.equal(page.data.lines[0].photoId, pendingId);
    const pending = page.data.photos.find((photo) => photo.id === pendingId);
    assert.ok(pending);
    assert.equal(pending.previewUrl, 'https://img/signed/disc.jpg');
    assert.equal(pending.caption, '旧刹车盘磨损起槽');
    assert.equal(pending.pending, true);
    assert.equal(pending.agentPending, true);
    assert.ok(page.data.photos.find((photo) => photo.id === 'p1'), '已有检查照片仍保留');
  } finally {
    api.agentDraft = originalAgentDraft;
    cleanup();
  }
});

test('本机草稿更新时保留本地报价行，同时挂回对话待落库照片并清掉失效编号', async () => {
  installWx();
  installApp();
  const api = require('../../services/api');
  const originalAgentDraft = api.agentDraft;
  const pendingId = 'ap_0123456789abcdef01234567';
  api.agentDraft = () => Promise.resolve({
    updatedAt: '2026-12-23T09:00:00Z',
    data: {
      main: {
        lines: [{
          id: 'dl_disc',
          kind: 'repair',
          name: '服务端旧名字',
          qty: 1,
          price: 50000,
          supplyType: 'service',
          evidence: {
            photoId: pendingId,
            note: '拆下后发现起槽',
            photoUrl: 'storage://merchant-photos/s1/quote/2026/12/24/disc.jpg',
            photoCaption: '旧刹车盘磨损起槽',
            photoPreviewUrl: 'https://img/signed/disc.jpg'
          }
        }],
        changeReason: ''
      }
    }
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_draft';
    page.data.order = order();
    page.data.readOnly = false;
    page.data.quoteLocked = false;
    page.data.viewQuoteId = '';
    page.setData({
      lines: [
        { key: 'l_local', name: '本地保留项目', qty: 1, price: 70000, photoId: pendingId, note: '本地改过' },
        { key: 'l_stale', name: '已换掉照片项目', qty: 1, price: 20000, photoId: 'ap_fedcba9876543210fedcba98', note: '' }
      ],
      photos: [{ id: 'p1', url: 'https://img/p1.jpg', previewUrl: 'https://img/p1.jpg', caption: '前刹车片磨损', captionStatus: 'confirmed' }]
    });

    await page.restoreAgentDraft(Date.parse('2026-12-24T00:00:00Z'));

    assert.deepEqual(page.data.lines.map((line) => line.name), ['本地保留项目', '已换掉照片项目']);
    assert.equal(page.data.lines[0].photoId, pendingId);
    assert.equal(page.data.lines[1].photoId, '', '服务端草稿里已没有的照片编号被清掉');
    const pending = page.data.photos.find((photo) => photo.id === pendingId);
    assert.ok(pending && pending.agentPending);
    assert.equal(pending.previewUrl, 'https://img/signed/disc.jpg');
    assert.equal(page.data.photos.find((photo) => photo.id === 'ap_fedcba9876543210fedcba98'), undefined);
  } finally {
    api.agentDraft = originalAgentDraft;
    cleanup();
  }
});
