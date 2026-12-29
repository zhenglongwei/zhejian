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

function installWx(initialStorage) {
  const storage = Object.assign({}, initialStorage || {});
  const toasts = [];
  global.wx = {
    getWindowInfo: () => ({ statusBarHeight: 20 }),
    getSystemInfoSync: () => ({ statusBarHeight: 20 }),
    getStorageSync: (key) => (Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : ''),
    setStorageSync: (key, value) => { storage[key] = value; },
    removeStorageSync: (key) => { delete storage[key]; },
    showToast(options) { toasts.push(options.title); },
    showModal() {},
    navigateTo() {},
    navigateBack() {}
  };
  return { storage, toasts };
}

function allowPermissions() {
  global.getApp = () => ({
    globalData: { user: { id: 'u1', roles: ['owner'] }, store: { id: 's1' }, env: 'api' }
  });
}

function makeOrder(overrides) {
  return Object.assign({
    id: 'o1',
    updatedAt: Date.now(),
    plate: '浙A12345',
    model: '朗逸',
    mileage: '42300 km',
    qualityStatus: 'passed',
    completionDeclaredAt: Date.now(),
    settlement: { kind: 'repair', status: 'settled' },
    quotes: [{ id: 'q1', status: 'confirmed', lines: [{ id: 'l1', kind: 'repair', name: '换机油', supplyType: 'service', decision: 'agree', warranty: '3 个月 / 5000 公里' }] }],
    works: [{ id: 'w1', quoteLineId: 'l1', completedAt: Date.now(), oldPartsStatus: 'not_applicable' }],
    photos: [],
    supplements: [],
    inspectionItems: [],
    finalInspection: { declared: true }
  }, overrides || {});
}

async function setupPage(order, options) {
  const api = require('../../services/api');
  const originals = {
    getOrder: api.getOrder,
    draftDeliveryReport: api.draftDeliveryReport,
    suggestDeliveryReport: api.suggestDeliveryReport
  };
  const aiDraftCalls = { full: 0, section: 0 };
  api.getOrder = () => Promise.resolve(order);
  api.draftDeliveryReport = () => { aiDraftCalls.full += 1; return Promise.resolve({ sections: [] }); };
  api.suggestDeliveryReport = () => { aiDraftCalls.section += 1; return Promise.resolve({ text: '' }); };
  const wxState = installWx(options && options.storage);
  allowPermissions();
  const page = loadPage('pages/handover/index.js');
  page.onLoad({ id: order.id });
  await new Promise((resolve) => setTimeout(resolve, 30));
  return {
    page,
    wxState,
    aiDraftCalls,
    restore() {
      Object.assign(api, originals);
      if (page.onUnload) page.onUnload();
    }
  };
}

test('进入交车页不再自动调用报告起草接口，也不产生待逐段确认的段落状态', async () => {
  const { page, aiDraftCalls, restore } = await setupPage(makeOrder());
  try {
    assert.equal(aiDraftCalls.full, 0, '不再自动调用全文起草接口');
    assert.equal(aiDraftCalls.section, 0, '不再自动调用单段起草接口');
    assert.equal('reportSections' in page.data, false);
    assert.match(page.data.warrantyNote, /3 个月 \/ 5000 公里/, '质保文字按报价直接带出，无需 AI 起草');
    assert.equal(page.data.finalMileage, '', '里程不自动起草也不预填进店里程');
  } finally {
    restore();
  }
});

test('旧草稿兼容：只恢复文字字段与照片；事实段与旧件不被草稿篡改', async () => {
  const page = loadPage('pages/handover/index.js');
  const wxState = installWx();
  allowPermissions();
  page.data = Object.assign(page.data, {
    orderId: 'o1',
    delivered: false,
    cleaned: true,
    oldParts: 'take',
    warrantyNote: '',
    order: makeOrder()
  });

  const applied = page.applyDraftData({
    payload: {
      oldParts: 'keep',
      cleaned: false,
      settled: false,
      warrantyNote: '机油格质保三个月',
      finalMileage: '42320',
      note: '旧件已当面交付',
      sections: [{ key: 'completed', value: '旧草稿手写的已完成项目', confirmed: true }],
      photos: [{ url: 'https://img/1.jpg', evidenceKind: 'delivery', clientId: 'p1' }]
    }
  });
  assert.equal(applied, true);
  assert.equal(page.data.oldParts, 'take');
  assert.equal(page.data.cleaned, false);
  assert.equal(page.data.warrantyNote, '机油格质保三个月');
  assert.equal(page.data.finalMileage, '42320');
  assert.equal(page.data.note, '旧件已当面交付');
  assert.equal(page.data.photos.length, 1);
  assert.equal('reportSections' in page.data, false);

  // 再次用相同内容恢复：没有变化时返回 false，不空刷。
  const second = page.applyDraftData({
    payload: {
      warrantyNote: '机油格质保三个月',
      finalMileage: '42320',
      note: '旧件已当面交付',
      photos: [{ url: 'https://img/1.jpg', evidenceKind: 'delivery', clientId: 'p1' }]
    }
  });
  assert.equal(second, false);
  assert.ok(wxState.storage, 'wx 环境已就绪');
});

test('旧草稿只有 sections 数组时仍能找回质保文字，但不带入段落确认状态', async () => {
  const page = loadPage('pages/handover/index.js');
  installWx();
  allowPermissions();
  page.data.warrantyNote = '';
  page.applyDraftData({
    payload: {
      sections: [
        { key: 'completed', value: '已换机油', confirmed: true },
        { key: 'warranty', value: '机油机滤质保 5000 公里', confirmed: true }
      ]
    }
  });
  assert.equal(page.data.warrantyNote, '机油机滤质保 5000 公里');
  assert.equal(page.data.warrantyConfirmed, false, '草稿里的已确认标记也不代勾告知确认');
});

test('本地草稿跨重进完整恢复里程、质保、补充说明与照片并给出提示', async () => {
  const storage = require('../../utils/storage');
  // 先用干净的 storage 状态读取：storage.set 内部走 wx.setStorageSync，需先装好 wx mock。
  installWx();
  const payload = {
    warrantyNote: '保养后质保 3 个月',
    finalMileage: '42318',
    fuelLevel: '7/8 箱',
    note: '轮胎气已补',
    cleaned: true,
    pendingConfirmed: true,
    warrantyConfirmed: true,
    ownerConfirmed: true,
    photos: [{ url: 'https://img/d1.jpg', evidenceKind: 'delivery', clientId: 'c1', saved: false, uploadError: false }]
  };
  const draftRecord = {
    version: 2,
    savedAt: Date.now(),
    serverUpdatedAt: null,
    payload
  };
  // 从 storage 模块反推 wx 实际写入的键，保证前缀一致。
  const captured = {};
  const probeWx = { getStorageSync: () => '', setStorageSync: (key, value) => { captured[key] = value; }, removeStorageSync() {} };
  const prevWx = global.wx;
  global.wx = probeWx;
  storage.set('order_draft_handover_o1', draftRecord);
  global.wx = prevWx;
  const realKey = Object.keys(captured)[0];
  const initialStorage = {};
  initialStorage[realKey] = draftRecord;

  const { page, wxState, restore } = await setupPage(makeOrder(), { storage: initialStorage });
  try {
    assert.equal(page.data.warrantyNote, payload.warrantyNote);
    assert.equal(page.data.finalMileage, payload.finalMileage);
    assert.equal(page.data.fuelLevel, payload.fuelLevel);
    assert.equal(page.data.note, payload.note);
    assert.equal(page.data.photos.length, 1);
    assert.ok(wxState.toasts.includes('已恢复上次未提交的交车信息'));
  } finally {
    restore();
  }
});
