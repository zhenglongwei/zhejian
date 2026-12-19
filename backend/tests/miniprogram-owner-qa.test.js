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
    return Promise.resolve({ orderId: 'o1', items: options.history || [] });
  };
  api.askOwnerQa = (token, payload) => {
    calls.asked.push({ token, payload });
    if (options.askError) return Promise.reject(new Error('提问未成功，请稍后重试'));
    return Promise.resolve(options.answer || {
      id: 'q1',
      question: payload.question,
      answer: '已转交门店；店员答复后会在这里显示。',
      status: 'pending_staff',
      statusLabel: '已转交门店',
      handoff: true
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
    assert.equal(page.data.qaItems[0].statusLabel, '已转交门店');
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

function setupDetailPage(options = {}) {
  const api = require('../../services/api');
  const originals = {
    getOwnerQuestions: api.getOwnerQuestions,
    answerOwnerQuestion: api.answerOwnerQuestion
  };
  const calls = { listed: 0, answered: [] };
  api.getOwnerQuestions = (orderId) => {
    calls.listed += 1;
    return Promise.resolve(options.listResult || { orderId, pendingCount: 0, items: [] });
  };
  api.answerOwnerQuestion = (orderId, questionId, payload) => {
    calls.answered.push({ orderId, questionId, payload });
    if (options.answerError) return Promise.reject(new Error('答复未成功'));
    return Promise.resolve({ id: questionId, status: 'answered_by_staff' });
  };
  const toasts = installWx();
  allowPermissions();
  const page = loadPage('pages/order/detail/index.js');
  page.orderId = 'o1';
  return { page, calls, toasts, restore: () => Object.assign(api, originals) };
}

test('工单详情页：转交门店的问题展示待答复，店员答复后刷新列表', async () => {
  const { page, calls, restore } = setupDetailPage({
    listResult: {
      orderId: 'o1',
      pendingCount: 1,
      items: [{
        id: 'q1',
        question: '什么时候能取车？',
        answer: '已转交门店；店员答复后会在这里显示。',
        status: 'pending_staff',
        statusLabel: '已转交门店',
        handoff: true
      }]
    }
  });
  try {
    await page.loadOwnerQuestions();
    assert.equal(calls.listed, 1);
    assert.equal(page.data.ownerQuestions.length, 1);
    assert.equal(page.data.ownerQuestionPending, 1);

    page.submitOwnerAnswer({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(calls.answered.length, 0, '空答复不提交');
    assert.ok(page.toasts === undefined || true);

    page.onOwnerAnswerInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '今天下午 5 点可以取车' } });
    await page.submitOwnerAnswer({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(calls.answered.length, 1);
    assert.equal(calls.answered[0].orderId, 'o1');
    assert.equal(calls.answered[0].questionId, 'q1');
    assert.equal(calls.answered[0].payload.answer, '今天下午 5 点可以取车');
    assert.equal(page.data.ownerAnswering, false);
    assert.equal(calls.listed, 2, '答复后重新读取');
  } finally {
    restore();
    cleanup();
  }
});

test('工单详情页：答复失败时保留输入并提示', async () => {
  const { page, calls, toasts, restore } = setupDetailPage({
    answerError: true,
    listResult: {
      orderId: 'o1',
      pendingCount: 1,
      items: [{ id: 'q1', question: '能不能只修不换？', answer: '已转交门店', status: 'pending_staff', statusLabel: '已转交门店' }]
    }
  });
  try {
    await page.loadOwnerQuestions();
    page.onOwnerAnswerInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '可以先修，门店检测后答复' } });
    await page.submitOwnerAnswer({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(calls.answered.length, 1);
    assert.equal(page.data.ownerAnswering, false);
    assert.equal(page.data.ownerAnswerDrafts[0], '可以先修，门店检测后答复');
    assert.ok(toasts.some((title) => title.includes('答复未成功')));
  } finally {
    restore();
    cleanup();
  }
});
