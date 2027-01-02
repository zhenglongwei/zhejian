const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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

test('车主端不再挂载AI对话：组件、接口与页面入口均已移除', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'components/owner-qa-chat')), false);
  const api = require('../../services/api');
  assert.equal(api.getOwnerQa, undefined);
  assert.equal(api.askOwnerQa, undefined);
  const apiSource = fs.readFileSync(path.join(ROOT, 'services/api.js'), 'utf8');
  assert.doesNotMatch(apiSource, /\/qa\b|getOwnerQa|askOwnerQa/);
  ['pages/owner/quote/index.json', 'pages/owner/progress/index.json'].forEach((file) => {
    const json = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    assert.equal(json.usingComponents['owner-qa-chat'], undefined);
  });
  ['pages/owner/quote/index.wxml', 'pages/owner/progress/index.wxml'].forEach((file) => {
    const wxml = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotMatch(wxml, /owner-qa-chat|tapQuickQuestion/);
  });
});

test('车主进度页：节点内容默认只展开当前节点且可点击折叠', async () => {
  const json = JSON.parse(fs.readFileSync(path.join(ROOT, 'pages/owner/progress/index.json'), 'utf8'));
  assert.equal(json.usingComponents['owner-qa-chat'], undefined);
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/owner/progress/index.wxml'), 'utf8');
  assert.match(wxml, /bindtap="toggleNode"/);
  assert.match(wxml, /openNodes\[item\.key\]/);
  assert.doesNotMatch(wxml, /owner-qa-chat|qa-composer|progress-qa/);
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
    assert.equal(page.data.nodes[0].summary, '1 张单据 · 报价单 ¥220');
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

test('车主报价确认页：不再内嵌或悬浮AI对话，页面正常加载报价', async () => {
  const json = JSON.parse(fs.readFileSync(path.join(ROOT, 'pages/owner/quote/index.json'), 'utf8'));
  assert.equal(json.usingComponents['owner-qa-chat'], undefined);
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/owner/quote/index.wxml'), 'utf8');
  assert.doesNotMatch(wxml, /owner-qa-chat|quote-qa|qa-composer|qa-empty|qa-note|tapQuickQuestion/);
  const js = fs.readFileSync(path.join(ROOT, 'pages/owner/quote/index.js'), 'utf8');
  assert.doesNotMatch(js, /loadQa|askQa|onQaInput|submitQa|getOwnerQa|askOwnerQa/);
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/owner/quote/index.wxss'), 'utf8');
  assert.doesNotMatch(wxss, /owner-qa\.wxss/);

  const api = require('../../services/api');
  const original = api.getOwnerQuote;
  api.getOwnerQuote = async () => ({
    orderId: 'o1',
    plate: '浙A12345',
    quote: { id: 'q1', kind: 'main', status: 'sent', version: 1, total: 10000, lines: [] },
    canDecide: true,
    precheckReport: null
  });
  installWx();
  allowPermissions();
  try {
    const page = loadPage('pages/owner/quote/index.js');
    page.onLoad({ token: 'tk_quote', quoteId: 'q1' });
    await flush();
    assert.equal(page.data.loading, false);
    assert.equal(page.data.detail.quote.id, 'q1');
  } finally {
    api.getOwnerQuote = original;
    cleanup();
  }
});
