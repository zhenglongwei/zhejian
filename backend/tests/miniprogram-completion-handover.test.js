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

function installWx(storageSeed = {}) {
  const store = Object.assign({}, storageSeed);
  global.wx = {
    showToast() {},
    showModal() {},
    showLoading() {},
    hideLoading() {},
    navigateBack() {},
    navigateTo() {},
    getWindowInfo() { return { statusBarHeight: 20 }; },
    getStorageSync(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : ''; },
    setStorageSync(key, value) { store[key] = value; },
    removeStorageSync(key) { delete store[key]; },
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
  return store;
}

function allowPermissions() {
  global.getApp = () => ({
    globalData: { user: { id: 'u1', roles: ['owner'] }, store: { id: 's1' }, env: 'api' }
  });
}

function cleanup(page) {
  if (page && page.draft && page.draft.flush) page.draft.flush();
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function completionOrder() {
  return {
    id: 'o1',
    updatedAt: Date.now(),
    qualityStatus: 'passed',
    assignedToName: '陈师傅',
    quotes: [],
    photos: [],
    finalInspection: { declared: false, checks: null, certificateIssued: null }
  };
}

function setupCompletionPage(storeDefault, storageSeed) {
  const api = require('../../services/api');
  const originals = { getOrder: api.getOrder, getStore: api.getStore, saveCompletion: api.saveCompletion };
  const calls = { saved: [] };
  api.getOrder = () => Promise.resolve(completionOrder());
  api.getStore = () => Promise.resolve({ store: { id: 's1', certificateNoteDefault: storeDefault || '' } });
  api.saveCompletion = (orderId, payload) => {
    calls.saved.push(payload);
    return Promise.resolve(completionOrder());
  };
  installWx(storageSeed || {});
  allowPermissions();
  const page = loadPage('pages/completion/index.js');
  return {
    page,
    calls,
    restore: () => Object.assign(api, originals)
  };
}

test('竣工页：选择未签发时自动带出门店级默认说明，店员改写后不再标为默认', async () => {
  const { page, restore } = setupCompletionPage('本店暂无二类以上维修资质，未签发竣工出厂合格证');
  try {
    page.onLoad({ id: 'o1' });
    page.onShow();
    await flush();
    assert.equal(page.data.certificateNoteDefault, '本店暂无二类以上维修资质，未签发竣工出厂合格证');
    assert.equal(page.data.certificateNote, '', '未选择未签发前不预填');

    page.selectCertificateMode({ currentTarget: { dataset: { value: 'no' } } });
    assert.equal(page.data.certificateNote, '本店暂无二类以上维修资质，未签发竣工出厂合格证');
    assert.equal(page.data.certificateNoteSource, 'store');

    page.onInput({ currentTarget: { dataset: { field: 'certificateNote' } }, detail: { value: '本单按实际情况说明' } });
    assert.equal(page.data.certificateNote, '本单按实际情况说明');
    assert.equal(page.data.certificateNoteSource, '', '店员改写后不再标为门店默认');
  } finally {
    restore();
    cleanup(page);
  }
});

test('竣工页：门店没配默认值时退回本机上次留档的说明，门店默认值优先于本机留档', async () => {
  const remembered = '本机上次填写的未签发说明';
  const local = setupCompletionPage('', { 'zj:completion_cert_note': remembered });
  try {
    local.page.onLoad({ id: 'o1' });
    local.page.onShow();
    await flush();
    local.page.selectCertificateMode({ currentTarget: { dataset: { value: 'no' } } });
    assert.equal(local.page.data.certificateNote, remembered);
    assert.equal(local.page.data.certificateNoteSource, 'local');
  } finally {
    local.restore();
    cleanup(local.page);
  }

  const storeFirst = setupCompletionPage('门店默认说明', { 'zj:completion_cert_note': remembered });
  try {
    storeFirst.page.onLoad({ id: 'o1' });
    storeFirst.page.onShow();
    await flush();
    storeFirst.page.selectCertificateMode({ currentTarget: { dataset: { value: 'no' } } });
    assert.equal(storeFirst.page.data.certificateNote, '门店默认说明');
    assert.equal(storeFirst.page.data.certificateNoteSource, 'store');
  } finally {
    storeFirst.restore();
    cleanup(storeFirst.page);
  }
});

function handoverOrder(cleaningConfirmed) {
  return {
    id: 'o1',
    updatedAt: Date.now(),
    plate: '浙A12345',
    model: '朗逸',
    mileage: '10000 km',
    qualityStatus: 'passed',
    settlement: { kind: 'repair', status: 'settled' },
    quotes: [{
      id: 'q1',
      kind: 'main',
      status: 'confirmed',
      lines: [{ id: 'l1', kind: 'repair', name: '更换前刹车片', supplyType: 'parts', decision: 'agree', warranty: '1 年 / 2 万公里' }]
    }],
    supplements: [],
    inspectionItems: [],
    works: [],
    photos: [],
    finalInspection: { declared: true, cleaningConfirmed, checks: { cleaning: cleaningConfirmed } }
  };
}

function setupHandoverPage(cleaningConfirmed) {
  const api = require('../../services/api');
  const originals = { getOrder: api.getOrder, handover: api.handover };
  const calls = { submitted: [] };
  api.getOrder = () => Promise.resolve(handoverOrder(cleaningConfirmed));
  api.handover = (orderId, payload) => {
    calls.submitted.push(payload);
    return Promise.resolve(handoverOrder(cleaningConfirmed));
  };
  installWx();
  allowPermissions();
  const page = loadPage('pages/handover/index.js');
  return { page, calls, restore: () => Object.assign(api, originals) };
}

test('交车页：竣工已确认车容与随车物品时直接引用，不再重复勾选', async () => {
  const { page, restore } = setupHandoverPage(true);
  try {
    page.onLoad({ id: 'o1' });
    await flush();
    assert.equal(page.data.cleaningFromCompletion, true);
    assert.equal(page.data.cleaned, true);

    page.toggleCleaned();
    assert.equal(page.data.cleaned, true, '引用竣工结论时不能取消');

    const errors = page.collectSubmitErrors();
    assert.equal(errors.some((error) => error.key === 'cleaned'), false, '不再要求重复勾选');
  } finally {
    restore();
    cleanup(page);
  }
});

test('交车页：竣工没有确认结论时仍需现场勾选，本地草稿不能改回未确认', async () => {
  const { page, restore } = setupHandoverPage(false);
  try {
    page.onLoad({ id: 'o1' });
    await flush();
    assert.equal(page.data.cleaningFromCompletion, false);
    assert.equal(page.data.cleaned, false);
    assert.equal(page.collectSubmitErrors().some((error) => error.key === 'cleaned'), true);

    page.toggleCleaned();
    assert.equal(page.data.cleaned, true);
    assert.equal(page.collectSubmitErrors().some((error) => error.key === 'cleaned'), false);

    // 引用竣工结论的工单：草稿里存的未确认状态不能覆盖引用结果。
    page.setData({ cleaningFromCompletion: true });
    const applied = page.applyDraftData({ payload: { cleaned: false } });
    assert.equal(page.data.cleaned, true);
    assert.equal(applied, false, '没有需要恢复的其他内容');
  } finally {
    restore();
    cleanup(page);
  }
});
