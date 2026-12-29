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
    showToast(options) { toasts.push(options && options.title || ''); },
    showModal() {},
    showLoading() {},
    hideLoading() {},
    previewImage() {},
    navigateTo() {},
    navigateBack() {},
    nextTick(callback) { if (callback) callback(); },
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
        exec(callback) { callback([{ top: 0, left: 0, width: 300, height: 200 }, { scrollTop: 0 }]); }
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
      env: 'api',
      apiBase: 'https://api.test'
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

function caseItem(overrides = {}) {
  return Object.assign({
    id: 'c1',
    status: 'draft',
    displayStatus: 'needs_edit',
    templateVersion: 2,
    contentVersion: 3,
    title: '朗逸刹车异响',
    vehicle: '大众 朗逸',
    modelYear: '2021',
    mileageText: '约 8 万公里',
    bodyText: '「故障现象」\n冷车刹车异响。\n\n「检测过程」\n前刹车片厚度不足。',
    bodyNodes: [
      { title: '故障现象', text: '冷车刹车异响。' },
      { title: '检测过程', text: '前刹车片厚度不足。' }
    ],
    faq: [{ key: 'faq_0', question: '能不能开票？', answer: '可以开票。', fixed: true }],
    publishBlockers: [],
    storeProfile: { name: '测试门店', city: '杭州市' },
    images: [{
      id: 'img1',
      sourcePhotoId: 'p1',
      excluded: false,
      needsMask: true,
      publicKey: '',
      publicPreviewUrl: '',
      maskRegions: [],
      hasPublicCopy: false,
      caption: '',
      sortOrder: 0,
      contentVersion: 3
    }],
    evidenceGroups: []
  }, overrides);
}

function setupPage(options = {}) {
  const api = require('../../services/api');
  const originals = {
    getCase: api.getCase,
    updateCase: api.updateCase,
    maskCaseImage: api.maskCaseImage,
    detectCaseImagePlates: api.detectCaseImagePlates
  };
  const calls = { detect: [], updated: [] };
  const item = options.item || caseItem();
  api.getCase = () => Promise.resolve(item);
  api.updateCase = (id, payload) => {
    calls.updated.push(payload);
    return Promise.resolve(item);
  };
  api.maskCaseImage = () => Promise.resolve({ item });
  api.detectCaseImagePlates = (id, imageId, payload) => {
    calls.detect.push({ id, imageId, payload });
    if (options.detectError) return Promise.reject(new Error('识别失败'));
    return Promise.resolve(options.detectResult || {
      detected: true,
      regions: [{ x: 0.2, y: 0.4, width: 0.3, height: 0.12, type: 'solid', color: '#20242b' }],
      notice: '已自动识别车牌位置，请核对后保存；可调整或撤销'
    });
  };
  const toasts = installWx();
  allowPermissions();
  const page = loadPage('pages/case/detail/index.js');
  return { page, calls, toasts, restore: () => Object.assign(api, originals) };
}

test('案例页：正文只读，不再有段落编辑与人工核对入口', async () => {
  const { page, restore } = setupPage();
  try {
    page.onLoad({ id: 'c1' });
    await flush();
    assert.equal(page.data.bodyNodes.length, 2);
    assert.equal(page.data.bodyNodes[0].title, '故障现象');
    assert.equal(typeof page.onSectionInput, 'undefined');
    assert.equal(typeof page.markSectionReviewed, 'undefined');
    assert.equal(page.data.faq.length, 1);
    assert.equal(page.data.faq[0].fixed, true);
  } finally {
    restore();
    cleanup();
  }
});

test('案例页：打开打码弹窗自动识别车牌并填入候选区域', async () => {
  const { page, calls, restore } = setupPage();
  try {
    page.onLoad({ id: 'c1' });
    await flush();
    await page.openMask({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    assert.equal(calls.detect.length, 1);
    assert.equal(calls.detect[0].imageId, 'img1');
    assert.equal(page.data.maskVisible, true);
    assert.equal(page.data.maskAutoDetecting, false);
    assert.equal(page.data.maskRegions.length, 1);
    assert.equal(page.data.maskRegionStyles.length, 1);
    assert.match(page.data.maskAutoHint, /车牌/);
  } finally {
    restore();
    cleanup();
  }
});

test('案例页：已有打码区域不再自动识别，识别失败退回手动框选', async () => {
  const withRegions = setupPage({
    item: caseItem({
      images: [{
        id: 'img1',
        sourcePhotoId: 'p1',
        excluded: false,
        needsMask: true,
        publicPreviewUrl: '',
        maskRegions: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.2, type: 'solid', color: '#20242b' }],
        hasPublicCopy: false,
        caption: '',
        sortOrder: 0,
        contentVersion: 3
      }]
    })
  });
  try {
    withRegions.page.onLoad({ id: 'c1' });
    await flush();
    await withRegions.page.openMask({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    assert.equal(withRegions.calls.detect.length, 0, '已有区域时不重复识别');
    assert.equal(withRegions.page.data.maskRegions.length, 1);
  } finally {
    withRegions.restore();
    cleanup();
  }

  const failed = setupPage({ detectError: true });
  try {
    failed.page.onLoad({ id: 'c1' });
    await flush();
    await failed.page.openMask({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    assert.equal(failed.page.data.maskAutoDetecting, false);
    assert.equal(failed.page.data.maskRegions.length, 0);
    assert.match(failed.page.data.maskAutoHint, /自己框/);
  } finally {
    failed.restore();
    cleanup();
  }
});

test('案例页：关闭弹窗后迟到的识别结果不写入', async () => {
  let resolveDetect = null;
  const { page, restore } = setupPage();
  const api = require('../../services/api');
  api.detectCaseImagePlates = () => new Promise((resolve) => { resolveDetect = resolve; });
  try {
    page.onLoad({ id: 'c1' });
    await flush();
    const opening = page.openMask({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    page.closeMask();
    resolveDetect({
      detected: true,
      regions: [{ x: 0.2, y: 0.4, width: 0.3, height: 0.12, type: 'solid', color: '#20242b' }]
    });
    await opening;
    await flush();
    assert.equal(page.data.maskVisible, false);
    assert.equal(page.data.maskRegions.length, 0);
  } finally {
    restore();
    cleanup();
  }
});
