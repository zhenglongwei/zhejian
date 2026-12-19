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
    editable: true,
    contentVersion: 3,
    title: '朗逸刹车异响',
    vehicle: '大众 朗逸',
    summary: '',
    questionSlug: '',
    questionTitle: '',
    serviceName: '前刹车片更换',
    symptom: '',
    solution: '',
    qualityScore: 80,
    qualityThreshold: 70,
    reviewStatus: 'unreviewed',
    amounts: { mainQuoteCents: 38000, supplementCents: 0, totalCents: 38000, agreedItemCount: 1 },
    sections: [
      { key: 'intake', title: '接车与诉求', body: '系统按本单事实自动整理的接车与诉求说明，内容较长。', sortOrder: 1, source: 'generated' },
      { key: 'repair', title: '施工过程', body: '店员自己写的施工过程说明。', sortOrder: 2, source: 'manual' }
    ],
    images: [{
      id: 'img1',
      sourcePhotoId: 'p1',
      excluded: false,
      publicKey: '',
      publicUrl: '',
      maskRegions: [],
      hasPublicCopy: false,
      sectionKey: 'repair',
      reviewStatus: 'unreviewed',
      contentVersion: 3
    }],
    evidenceGroups: []
  }, overrides);
}

function setupPage(options = {}) {
  const api = require('../../services/api');
  const originals = {
    getCase: api.getCase,
    getLatestCaseReview: api.getLatestCaseReview,
    updateCase: api.updateCase,
    maskCaseImage: api.maskCaseImage,
    detectCaseImagePlates: api.detectCaseImagePlates,
    markCaseSectionReviewed: api.markCaseSectionReviewed
  };
  const calls = { detect: [], reviewed: [], updated: [] };
  const item = options.item || caseItem();
  api.getCase = () => Promise.resolve(item);
  api.getLatestCaseReview = () => Promise.resolve(null);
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
  api.markCaseSectionReviewed = (id, sectionKey) => {
    calls.reviewed.push(sectionKey);
    const updated = JSON.parse(JSON.stringify(item));
    const section = updated.sections.find((entry) => entry.key === sectionKey);
    if (section) {
      section.reviewedAt = Date.now();
      section.reviewedByName = '测试老板';
    }
    return Promise.resolve({ item: updated });
  };
  const toasts = installWx();
  allowPermissions();
  const page = loadPage('pages/case/detail/index.js');
  return { page, calls, toasts, restore: () => Object.assign(api, originals) };
}

test('案例页：自动生成的段落默认折叠并标「待核对」，人工段落保持展开', async () => {
  const { page, restore } = setupPage();
  try {
    page.onLoad({ id: 'c1' });
    await flush();
    const [generated, manual] = page.data.formSections;
    assert.equal(generated.collapsed, true);
    assert.equal(generated.label, '自动生成 · 待核对');
    assert.equal(generated.reviewed, false);
    assert.ok(generated.preview.length <= 41);
    assert.equal(manual.collapsed, false);
    assert.equal(manual.label, '人工修改');

    page.toggleSectionCollapse({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.formSections[0].collapsed, false);
    page.toggleSectionCollapse({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.formSections[0].collapsed, true);
  } finally {
    restore();
    cleanup();
  }
});

test('案例页：店员标记核对后写「自动生成，已核对」，内容与版本不变', async () => {
  const { page, calls, restore } = setupPage();
  try {
    page.onLoad({ id: 'c1' });
    await flush();
    assert.equal(page.data.dirty, false);
    await page.markSectionReviewed({ currentTarget: { dataset: { index: 0 } } });
    assert.deepEqual(calls.reviewed, ['intake']);
    const section = page.data.formSections[0];
    assert.equal(section.reviewed, true);
    assert.equal(section.label, '自动生成，已核对');
    assert.equal(section.reviewedByName, '测试老板');
    assert.equal(page.data.dirty, false, '标记核对不算内容修改');
  } finally {
    restore();
    cleanup();
  }
});

test('案例页：有未保存修改时不能标记核对，避免核对到旧内容', async () => {
  const { page, calls, toasts, restore } = setupPage();
  try {
    page.onLoad({ id: 'c1' });
    await flush();
    page.onSectionInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '店员改过的内容' } });
    assert.equal(page.data.dirty, true);
    await page.markSectionReviewed({ currentTarget: { dataset: { index: 0 } } });
    assert.deepEqual(calls.reviewed, []);
    assert.ok(toasts.some((title) => title.includes('请先保存')));
    assert.equal(page.data.formSections[0].reviewed, false);
  } finally {
    restore();
    cleanup();
  }
});

test('案例页：人工段落不出现核对动作', async () => {
  const { page, calls, restore } = setupPage();
  try {
    page.onLoad({ id: 'c1' });
    await flush();
    await page.markSectionReviewed({ currentTarget: { dataset: { index: 1 } } });
    assert.deepEqual(calls.reviewed, []);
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
    await page.openMask({ currentTarget: { dataset: { source: 'p1' } } });
    await flush();
    assert.equal(calls.detect.length, 1);
    assert.equal(calls.detect[0].imageId, 'img1');
    assert.equal(page.data.maskVisible, true);
    assert.equal(page.data.maskAutoDetecting, false);
    assert.equal(page.data.maskRegions.length, 1);
    assert.equal(page.data.maskRegionStyles.length, 1);
    assert.match(page.data.maskAutoHint, /自动识别/);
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
        publicKey: '',
        maskRegions: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.2, type: 'solid', color: '#20242b' }],
        hasPublicCopy: false,
        sectionKey: 'repair',
        reviewStatus: 'unreviewed',
        contentVersion: 3
      }]
    })
  });
  try {
    withRegions.page.onLoad({ id: 'c1' });
    await flush();
    await withRegions.page.openMask({ currentTarget: { dataset: { source: 'p1' } } });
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
    await failed.page.openMask({ currentTarget: { dataset: { source: 'p1' } } });
    await flush();
    assert.equal(failed.page.data.maskAutoDetecting, false);
    assert.equal(failed.page.data.maskRegions.length, 0);
    assert.match(failed.page.data.maskAutoHint, /手动框选/);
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
    const opening = page.openMask({ currentTarget: { dataset: { source: 'p1' } } });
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
