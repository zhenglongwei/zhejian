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
  delete global.Component;
  delete global.wx;
  delete global.getApp;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 30));
}

function loadComponent(relativePath) {
  let definition;
  global.Component = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  require(file);
  const comp = Object.assign({}, definition);
  comp.data = JSON.parse(JSON.stringify(definition.data));
  Object.keys(definition.properties || {}).forEach((key) => {
    comp.data[key] = definition.properties[key].value;
  });
  comp.setData = function setData(patch, callback) {
    applyPatch.call(this, patch);
    if (callback) callback();
  };
  Object.assign(comp, definition.methods);
  return comp;
}

function setupOwnerChat(options = {}) {
  const api = require('../../services/api');
  const originals = { getOwnerQa: api.getOwnerQa, askOwnerQa: api.askOwnerQa };
  const calls = { asked: [], listed: 0 };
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
  const toasts = installWx();
  allowPermissions();
  const chat = loadComponent('components/owner-qa-chat/index.js');
  chat.data.token = 'owner-token';
  return { chat, calls, toasts, restore: () => Object.assign(api, originals) };
}

test('车主悬浮对话：历史问答成气泡线程，快捷问法填入输入框后与手动输入同路发送', async () => {
  const { chat, calls, restore } = setupOwnerChat({
    history: [{
      id: 'q0',
      question: '上次问的问题',
      answer: '上次的答复',
      status: 'answered',
      statusLabel: 'AI 已答复',
      handoff: false,
      askedAt: '2026-12-24T01:00:00.000Z',
      answeredAt: '2026-12-24T01:00:05.000Z'
    }]
  });
  try {
    chat.open();
    await flush();
    assert.equal(calls.listed, 1);
    assert.equal(chat.data.open, true);
    assert.equal(chat.data.messages.length, 2);
    assert.equal(chat.data.messages[0].role, 'user');
    assert.equal(chat.data.messages[0].text, '上次问的问题');
    assert.equal(chat.data.messages[1].role, 'ai');
    assert.equal(chat.data.messages[1].text, '上次的答复');

    await chat.tapQuick({ currentTarget: { dataset: { question: '施工合不合理？' } } });
    assert.equal(calls.asked.length, 1);
    assert.equal(calls.asked[0].token, 'owner-token');
    assert.equal(calls.asked[0].payload.question, '施工合不合理？');
    assert.equal(chat.data.messages.length, 4);
    assert.equal(chat.data.messages[2].role, 'user');
    assert.equal(chat.data.messages[2].text, '施工合不合理？');
    assert.equal(chat.data.messages[3].status, 'done');
    assert.equal(chat.data.messages[3].text, '从本单记录看，这个项目有检测依据。');
    assert.equal(chat.data.text, '');
    assert.equal(chat.data.sending, false);

    chat.onTextInput({ detail: { value: '施工合不合理？' } });
    await chat.send();
    assert.equal(calls.asked.length, 2);
    assert.deepEqual(calls.asked[1].payload, calls.asked[0].payload, '点快捷问法与手动输入走同一条提问路径');
    assert.equal(chat.data.messages.length, 6, '追问与答复留在同一线程');
  } finally {
    restore();
    cleanup();
  }
});

test('车主悬浮对话：空问题不发送，失败气泡保留提问且可重试', async () => {
  const api = require('../../services/api');
  const { chat, calls, toasts, restore } = setupOwnerChat({ askError: true });
  try {
    chat.open();
    await flush();

    await chat.send();
    assert.equal(calls.asked.length, 0);
    assert.equal(chat.data.messages.length, 0);
    assert.ok(toasts.includes('请输入要问的问题'));

    chat.onTextInput({ detail: { value: '什么时候能取车？' } });
    await chat.send();
    assert.equal(calls.asked.length, 1);
    assert.equal(chat.data.sending, false);
    assert.equal(chat.data.messages.length, 2);
    assert.equal(chat.data.messages[0].text, '什么时候能取车？');
    assert.equal(chat.data.messages[1].status, 'error');
    assert.equal(chat.data.messages[1].text, '提问未成功，请稍后重试');

    const failedId = chat.data.messages[1].id;
    await chat.retryMessage({ currentTarget: { dataset: { id: failedId } } });
    assert.equal(calls.asked.length, 2);
    assert.equal(calls.asked[1].payload.question, '什么时候能取车？');
    assert.equal(chat.data.messages.length, 2, '重试替换失败那一问一答，不堆脏记录');

    api.askOwnerQa = (token, payload) => Promise.resolve({
      id: 'q2',
      question: payload.question,
      answer: '竣工检验完成后门店会通知您取车。',
      status: 'answered',
      statusLabel: 'AI 已答复',
      handoff: false
    });
    await chat.retryMessage({ currentTarget: { dataset: { id: chat.data.messages[1].id } } });
    assert.equal(chat.data.messages[1].status, 'done');
    assert.equal(chat.data.messages[1].text, '竣工检验完成后门店会通知您取车。');
  } finally {
    restore();
    cleanup();
  }
});

test('车主悬浮对话：没有访问凭证时不请求历史', async () => {
  const { chat, calls, restore } = setupOwnerChat();
  try {
    chat.data.token = '';
    chat.open();
    await flush();
    assert.equal(calls.listed, 0);
  } finally {
    restore();
    cleanup();
  }
});

test('车主悬浮对话：快捷问法随阶段给出，重开对话以服务端历史为准', async () => {
  const history = [{
    id: 'q0',
    question: '这钱值不值？',
    answer: '本单项目已有检测依据。',
    status: 'answered',
    statusLabel: 'AI 已答复',
    handoff: false
  }];
  const quickQuestions = ['施工合不合理？', '实际施工和确认报价一致吗？', '交车时要核对什么？', '项目质保怎么约定？'];
  const { chat, calls, restore } = setupOwnerChat({ history, quickQuestions });
  try {
    chat.open();
    await flush();
    assert.equal(calls.listed, 1);
    assert.deepEqual(chat.data.quick, quickQuestions);
    assert.equal(chat.data.placeholder, '例如：施工合不合理？');
    assert.equal(chat.data.messages.length, 2);

    chat.close();
    assert.equal(chat.data.open, false);
    chat.open();
    await flush();
    assert.equal(calls.listed, 2);
    assert.equal(chat.data.messages.length, 2, '重开不重复堆本地气泡');
    assert.equal(chat.data.messages[0].text, '这钱值不值？');
  } finally {
    restore();
    cleanup();
  }
});

test('车主悬浮对话：历史加载失败不展示过期快捷问法，可重试加载', async () => {
  const api = require('../../services/api');
  const { chat, calls, restore } = setupOwnerChat({ quickError: true });
  try {
    chat.open();
    await flush();
    assert.equal(calls.listed, 1);
    assert.equal(chat.data.loadError, true);
    assert.deepEqual(chat.data.quick, []);
    assert.equal(chat.data.placeholder, '例如：输入您想了解的问题');
    assert.equal(chat.data.messages.length, 0);

    api.getOwnerQa = () => Promise.resolve({ items: [] });
    await chat.load();
    assert.equal(chat.data.loadError, false);
    assert.equal(chat.data.loading, false);
  } finally {
    restore();
    cleanup();
  }
});

test('车主悬浮对话：壳套用商家对话框形式，快捷问法与输入框同处面板内', () => {
  const fs = require('node:fs');
  const wxml = fs.readFileSync(path.join(ROOT, 'components/owner-qa-chat/index.wxml'), 'utf8');
  assert.match(wxml, /class="agent-fab"/);
  assert.match(wxml, /class="agent-panel"/);
  assert.match(wxml, /class="agent-bar"/);
  assert.match(wxml, /bindtap="tapQuick"/);
  assert.match(wxml, /bindconfirm="send"/);
  assert.match(wxml, /catchtap="retryMessage"/);
  const wxss = fs.readFileSync(path.join(ROOT, 'components/owner-qa-chat/index.wxss'), 'utf8');
  assert.match(wxss, /@import "\.\.\/agent-chat\/index\.wxss"/);
});

test('车主进度页：问答移入悬浮组件，节点内容默认只展开当前节点且可点击折叠', async () => {
  const fs = require('node:fs');
  const json = JSON.parse(fs.readFileSync(path.join(ROOT, 'pages/owner/progress/index.json'), 'utf8'));
  assert.equal(json.usingComponents['owner-qa-chat'], '/components/owner-qa-chat/index');
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/owner/progress/index.wxml'), 'utf8');
  assert.match(wxml, /<owner-qa-chat token="\{\{token\}\}" \/>/);
  assert.match(wxml, /bindtap="toggleNode"/);
  assert.match(wxml, /openNodes\[item\.key\]/);
  assert.doesNotMatch(wxml, /qa-composer|progress-qa/);
  const js = fs.readFileSync(path.join(ROOT, 'pages/owner/progress/index.js'), 'utf8');
  assert.doesNotMatch(js, /askQa|loadQa/);

  const api = require('../../services/api');
  const original = api.getOwnerProgress;
  api.getOwnerProgress = () => Promise.resolve({
    storeName: '辙见测试门店',
    plate: '浙A12345',
    vehicle: '大众 朗逸',
    workflowLabel: '施工中',
    doneCount: 1,
    totalItems: 2,
    workingCount: 1,
    items: [{ id: 'l1', name: '更换前刹车片', status: 'done', statusLabel: '已完成', photos: [] }],
    mainQuote: { id: 'q1', kind: 'main', status: 'confirmed', statusLabel: '车主已同意', total: 22000, lines: [] },
    nodes: [
      { key: 'confirmed', label: '报价确认', done: true, at: '2026-12-19T01:00:00.000Z' },
      { key: 'repair', label: '施工', done: false, active: true, at: null },
      { key: 'settled', label: '结算', done: false, at: null }
    ],
    supplements: []
  });
  installWx();
  allowPermissions();
  try {
    const page = loadPage('pages/owner/progress/index.js');
    page.onLoad({ token: 'owner-token' });
    await flush();
    assert.equal(page.data.openNodes.confirmed, false);
    assert.equal(page.data.openNodes.repair, true, '默认只展开当前节点');
    assert.equal(page.data.openNodes.settled, false);
    assert.equal(page.data.nodes[0].summary, '1 张单据 · 主报价 ¥220');
    assert.equal(page.data.nodes[1].summary, '1/2 项已完成');

    page.toggleNode({ currentTarget: { dataset: { key: 'confirmed' } } });
    assert.equal(page.data.openNodes.confirmed, true);
    page.toggleNode({ currentTarget: { dataset: { key: 'confirmed' } } });
    assert.equal(page.data.openNodes.confirmed, false);

    page.onRefresh();
    await flush();
    assert.equal(page.data.openNodes.repair, true, '刷新保留用户折叠选择');
  } finally {
    api.getOwnerProgress = original;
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
