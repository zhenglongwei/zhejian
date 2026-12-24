const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

function applyPatch(patch) {
  Object.keys(patch).forEach((key) => {
    const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
    let target = this.data;
    for (let i = 0; i < parts.length - 1; i += 1) {
      target[parts[i]] = target[parts[i]] || {};
      target = target[parts[i]];
    }
    target[parts[parts.length - 1]] = patch[key];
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
    applyPatch.call(this, patch);
    if (callback) callback();
  };
  return page;
}

function installWx() {
  const toasts = [];
  global.wx = {
    showToast(options) { toasts.push((options && options.title) || ''); },
    showModal() {},
    showLoading() {},
    hideLoading() {},
    previewImage() {},
    navigateTo() {},
    navigateBack() {},
    pageScrollTo() {},
    getWindowInfo() { return { statusBarHeight: 20 }; },
    getStorageSync() { return ''; },
    setStorageSync() {},
    removeStorageSync() {},
    createSelectorQuery() {
      const query = {
        in() { return query; },
        select() { return query; },
        selectAll() { return query; },
        boundingClientRect() { return query; },
        scrollOffset() { return query; },
        exec(callback) { callback([{ top: 0 }, { scrollTop: 0 }]); }
      };
      return query;
    }
  };
  return toasts;
}

function allowPermissions() {
  global.getApp = () => ({
    globalData: {
      user: { id: 'u1', roles: ['owner'] },
      store: { id: 's1', certificationStatus: 'approved' },
      env: 'api'
    }
  });
}

function cleanup() {
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 30));
}

function progressPayload() {
  return {
    storeName: '辙见测试门店',
    plate: '浙A12345',
    vehicle: '大众 朗逸',
    workflowLabel: '施工中',
    doneCount: 1,
    totalItems: 2,
    workingCount: 1,
    items: [{ id: 'l1', name: '更换前刹车片', status: 'done', statusLabel: '已完成', photos: [] }],
    nodes: [{ key: 'intake', label: '接车', done: true, at: '2026-12-19T01:00:00.000Z' }],
    supplements: []
  };
}

function setupProgressPage(options = {}) {
  const api = require('../../services/api');
  const originals = {
    getOwnerProgress: api.getOwnerProgress,
    getOwnerQa: api.getOwnerQa,
    askOwnerQa: api.askOwnerQa,
    decideOwnerSupplement: api.decideOwnerSupplement
  };
  const calls = { asked: [], listed: 0 };
  api.getOwnerProgress = () => Promise.resolve(progressPayload());
  api.getOwnerQa = () => {
    calls.listed += 1;
    if (options.quickError) return Promise.reject(new Error('问答加载失败'));
    const payload = { orderId: 'o1', items: options.history || [] };
    if (options.quickQuestions) payload.quickQuestions = options.quickQuestions;
    return Promise.resolve(payload);
  };
  api.askOwnerQa = (token, payload) => {
    calls.asked.push({ token, payload });
    if (options.askError) return Promise.reject(new Error('提问未成功，请稍后重试'));
    return Promise.resolve(options.answer || {
      id: 'q1',
      question: payload.question,
      answer: '从本单记录看，这个项目有检测依据。',
      status: 'answered',
      statusLabel: 'AI 已答复',
      handoff: false
    });
  };
  api.decideOwnerSupplement = () => Promise.resolve({});
  const toasts = installWx();
  allowPermissions();
  const page = loadPage('pages/owner/progress/index.js');
  return { page, calls, toasts, restore: () => Object.assign(api, originals) };
}

test('车主进度页：加载历史问答，快捷问题直接提问并把答复置顶', async () => {
  const { page, calls, restore } = setupProgressPage({
    history: [{
      id: 'q0',
      question: '上次问的问题',
      answer: '上次的答复',
      status: 'answered',
      statusLabel: 'AI 已答复',
      handoff: false
    }]
  });
  try {
    page.onLoad({ token: 'owner-token' });
    await flush();
    assert.equal(calls.listed, 1);
    assert.equal(page.data.qaItems.length, 1);
    assert.equal(page.data.qaItems[0].question, '上次问的问题');

    await page.tapQuickQuestion({ currentTarget: { dataset: { question: '这钱值不值？' } } });
    assert.equal(calls.asked.length, 1);
    assert.equal(calls.asked[0].token, 'owner-token');
    assert.equal(calls.asked[0].payload.question, '这钱值不值？');
    assert.equal(page.data.qaAsking, false);
    assert.equal(page.data.qaItems.length, 2);
    assert.equal(page.data.qaItems[0].question, '这钱值不值？');
    assert.equal(page.data.qaItems[0].statusLabel, 'AI 已答复');
    assert.equal(page.data.qaQuestion, '');
  } finally {
    restore();
    cleanup();
  }
});

test('车主进度页：手动输入提问，空问题与失败都不产生脏记录', async () => {
  const { page, calls, restore } = setupProgressPage({ askError: true });
  try {
    page.onLoad({ token: 'owner-token' });
    await flush();

    await page.submitQa();
    assert.equal(calls.asked.length, 0);
    assert.equal(page.data.qaError, '请输入要问的问题');

    page.onQaInput({ detail: { value: '什么时候能取车？' } });
    await page.submitQa();
    assert.equal(calls.asked.length, 1);
    assert.equal(page.data.qaAsking, false);
    assert.equal(page.data.qaItems.length, 0, '失败不写入列表');
    assert.equal(page.data.qaError, '提问未成功，请稍后重试');
  } finally {
    restore();
    cleanup();
  }
});

test('车主进度页：没有访问凭证时不请求问答', async () => {
  const { page, calls, restore } = setupProgressPage();
  try {
    page.onLoad({});
    await flush();
    assert.equal(calls.listed, 0);
  } finally {
    restore();
    cleanup();
  }
});

test('车主进度页：交车阶段使用施工与交车快捷问法，保留历史问答，刷新时同步更新', async () => {
  const history = [{
    id: 'q0',
    question: '这钱值不值？',
    answer: '本单项目已有检测依据。',
    status: 'answered',
    statusLabel: 'AI 已答复',
    handoff: false
  }];
  const quickQuestions = ['施工合不合理？', '实际施工和确认报价一致吗？', '交车时要核对什么？', '项目质保怎么约定？'];
  const { page, calls, restore } = setupProgressPage({ history, quickQuestions });
  try {
    page.onLoad({ token: 'owner-token' });
    await flush();
    assert.equal(calls.listed, 1);
    assert.deepEqual(page.data.qaQuick, quickQuestions);
    assert.equal(page.data.qaPlaceholder, '例如：施工合不合理？');
    assert.equal(page.data.qaItems.length, 1, '早先的问答保留');
    assert.equal(page.data.qaItems[0].question, '这钱值不值？');

    await page.tapQuickQuestion({ currentTarget: { dataset: { question: '施工合不合理？' } } });
    assert.equal(calls.asked.length, 1);
    assert.equal(calls.asked[0].payload.question, '施工合不合理？');
    assert.equal(page.data.qaItems[0].question, '施工合不合理？');

    page.onRefresh();
    await flush();
    assert.equal(calls.listed, 2, '刷新进度同步刷新问答与快捷问法');
    assert.deepEqual(page.data.qaQuick, quickQuestions);
    assert.equal(page.data.qaItems.length, 1, '刷新后以服务端历史为准');
    assert.equal(page.data.qaItems[0].question, '这钱值不值？');
  } finally {
    restore();
    cleanup();
  }
});

test('车主进度页：快捷问法读取失败时不展示过期或跨阶段的决策问法', async () => {
  const { page, calls, restore } = setupProgressPage({ quickError: true });
  try {
    page.onLoad({ token: 'owner-token' });
    await flush();
    assert.equal(calls.listed, 1);
    assert.deepEqual(page.data.qaQuick, []);
    assert.equal(page.data.qaPlaceholder, '例如：输入您想了解的问题');
    assert.equal(page.data.qaError, '');
    assert.equal(page.data.qaItems.length, 0);
  } finally {
    restore();
    cleanup();
  }
});

function setupQuotePage(options = {}) {
  const api = require('../../services/api');
  const originals = {
    getOwnerQuote: api.getOwnerQuote,
    getOwnerQa: api.getOwnerQa,
    askOwnerQa: api.askOwnerQa
  };
  const calls = { asked: [], listed: 0 };
  const quickQuestions = options.quickQuestions || [
    '检测结果和报价对得上吗？',
    '报价里有没有不合理项目？',
    '这个拆检有必要吗？',
    '拆检可能有什么后果？'
  ];
  api.getOwnerQuote = () => Promise.resolve({
    orderId: 'o1',
    plate: '浙A12345',
    vehicle: '大众 朗逸',
    storeName: '辙见测试门店',
    quote: {
      id: 'q1', kind: 'main', status: 'sent', version: 1, total: 30000,
      lines: [
        { id: 'l1', kind: 'repair', name: '更换前刹车片', qty: 1, price: 20000, amount: 20000, feeSplit: { partsFee: 12000, laborFee: 8000 } },
        { id: 'l2', kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 10000, amount: 10000, feeTerms: '拆检不修抵扣拆检费' }
      ]
    },
    precheckReport: null,
    canDecide: true
  });
  api.getOwnerQa = () => {
    calls.listed += 1;
    if (options.quickError) return Promise.reject(new Error('问答加载失败'));
    return Promise.resolve({
      orderId: 'o1',
      stage: 'quote',
      workflowLabel: '报价待车主确认',
      quickQuestions: options.noQuick ? undefined : quickQuestions,
      items: options.history || []
    });
  };
  api.askOwnerQa = (token, payload) => {
    calls.asked.push({ token, payload });
    if (options.askError) return Promise.reject(new Error('提问未成功，请稍后重试'));
    return Promise.resolve({
      id: 'qa1',
      question: payload.question,
      answer: '从本单记录看，拆检费与预检刹车片异常对应。',
      status: 'answered',
      statusLabel: 'AI 已答复',
      handoff: false
    });
  };
  const toasts = installWx();
  allowPermissions();
  const page = loadPage('pages/owner/quote/index.js');
  return { page, calls, toasts, restore: () => Object.assign(api, originals) };
}

test('车主报价确认页：加载阶段快捷问法与历史，点快捷问法或手动输入都能提问并置顶答复', async () => {
  const history = [{
    id: 'q0',
    question: '检测结果和报价对得上吗？',
    answer: '前刹车片更换与刹车片异常对应。',
    status: 'answered',
    statusLabel: 'AI 已答复',
    handoff: false
  }];
  const { page, calls, restore } = setupQuotePage({ history });
  try {
    page.onLoad({ token: 'tk_quote', quoteId: 'q1' });
    await flush();
    assert.equal(calls.listed, 1);
    assert.equal(page.data.loading, false);
    assert.equal(page.data.detail.quote.id, 'q1');
    assert.equal(page.data.canDecide, true);
    assert.deepEqual(page.data.qaQuick, [
      '检测结果和报价对得上吗？',
      '报价里有没有不合理项目？',
      '这个拆检有必要吗？',
      '拆检可能有什么后果？'
    ]);
    assert.equal(page.data.qaPlaceholder, '例如：检测结果和报价对得上吗？');
    assert.equal(page.data.qaItems.length, 1);

    await page.tapQuickQuestion({ currentTarget: { dataset: { question: '这个拆检有必要吗？' } } });
    assert.equal(calls.asked.length, 1);
    assert.equal(calls.asked[0].token, 'tk_quote');
    assert.equal(calls.asked[0].payload.question, '这个拆检有必要吗？');
    assert.equal(page.data.qaItems.length, 2);
    assert.equal(page.data.qaItems[0].question, '这个拆检有必要吗？');
    assert.equal(page.data.qaItems[0].statusLabel, 'AI 已答复');
    assert.equal(page.data.qaQuestion, '');

    await page.submitQa();
    assert.equal(calls.asked.length, 1, '空输入不提交');
    assert.equal(page.data.qaError, '请输入要问的问题');

    page.onQaInput({ detail: { value: '拆检可能有什么后果？' } });
    await page.submitQa();
    assert.equal(calls.asked.length, 2);
    assert.equal(calls.asked[1].payload.question, '拆检可能有什么后果？');
    assert.equal(page.data.qaItems.length, 3);
    assert.equal(page.data.qaItems[0].question, '拆检可能有什么后果？');
    assert.equal(page.data.qaError, '');
  } finally {
    restore();
    cleanup();
  }
});

test('车主报价确认页：提问失败展示错误且不写入列表，快捷问法缺失时保留默认问法', async () => {
  const { page, calls, restore } = setupQuotePage({ askError: true, noQuick: true });
  try {
    page.onLoad({ token: 'tk_quote', quoteId: 'q1' });
    await flush();
    assert.equal(calls.listed, 1);
    assert.deepEqual(page.data.qaQuick, [
      '检测结果和报价对得上吗？',
      '报价里有没有不合理项目？',
      '报价项目都有检测依据吗？',
      '哪些项目可以暂缓或不做？'
    ]);
    page.onQaInput({ detail: { value: '报价里有没有不合理项目？' } });
    await page.submitQa();
    assert.equal(calls.asked.length, 1);
    assert.equal(page.data.qaAsking, false);
    assert.equal(page.data.qaItems.length, 0);
    assert.equal(page.data.qaError, '提问未成功，请稍后重试');
  } finally {
    restore();
    cleanup();
  }
});

test('车主报价确认页：仅有旧版报价加载测试调用 load() 时不请求问答接口', async () => {
  const api = require('../../services/api');
  const originalGetQuote = api.getOwnerQuote;
  const originalGetQa = api.getOwnerQa;
  let qaCalls = 0;
  api.getOwnerQuote = async () => ({
    quote: { id: 'q1', kind: 'main', status: 'sent', version: 1, total: 10000, lines: [] },
    canDecide: true,
    precheckReport: null
  });
  api.getOwnerQa = async () => { qaCalls += 1; return { items: [] }; };
  installWx();
  try {
    const page = loadPage('pages/owner/quote/index.js');
    page.setData({ token: 'tk_quote', quoteId: 'q1' });
    page.load();
    await flush();
    assert.equal(qaCalls, 0);
  } finally {
    api.getOwnerQuote = originalGetQuote;
    api.getOwnerQa = originalGetQa;
    cleanup();
  }
});
