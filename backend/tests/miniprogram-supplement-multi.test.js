// 方案 A（允许多次增项）的小程序侧口径：
//   1. 最新一版增项已被车主确认 → 进入「新建增项」模式：可编辑、不复制已确认项目、提示已有已同意增项；
//   2. 带 quoteId 进入 → 「查看某一版增项」只读模式；
//   3. 草稿按「主报价 / 编辑现有增项 / 新建增项 / 查看」分开存，避免上一版内容串进新一版；
//   4. 详情页不展示作废的中间版本，已确认 / 已拒绝的增项提供「查看」入口。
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

function installWx() {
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
    setClipboardData() {}
  };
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

function supplementQuote(overrides = {}) {
  return Object.assign({
    id: 'q_sup1',
    kind: 'supplement',
    version: 1,
    status: 'confirmed',
    total: 26000,
    changeReason: 'E2E：拆下后发现刹车盘磨损超差，建议同步更换',
    lines: [{
      kind: 'repair',
      name: '前刹车盘更换',
      qty: 1,
      price: 26000,
      feeTerms: '',
      supplyType: 'service',
      partSource: '',
      partBrand: '',
      partModel: '',
      warranty: '',
      evidence: { note: 'E2E：增项一', photoId: 'p1' }
    }]
  }, overrides);
}

function order(patch = {}) {
  return Object.assign({
    id: 'o_sup',
    plate: '浙A·S1A09',
    model: '测试车型',
    updatedAt: '2026-12-20T00:00:00Z',
    workflowStatus: 'repairing',
    stage: 'repair',
    photos: [{ id: 'p1', caption: '过程照', captionStatus: 'confirmed', url: 'https://img/p1.jpg' }],
    findings: [],
    inspectionItems: [],
    mainQuote: {
      id: 'q_main',
      kind: 'main',
      status: 'confirmed',
      total: 38000,
      lines: [{ kind: 'repair', name: '右前翼子板补漆', qty: 1, price: 38000 }]
    },
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: [],
    teardown: { items: [] }
  }, patch);
}

function withApi(orderData, handlers = {}) {
  const api = require('../../services/api');
  const original = {
    getOrder: api.getOrder,
    getRecentFeeTerms: api.getRecentFeeTerms,
    getCommonParts: api.getCommonParts,
    getQuoteDraft: api.getQuoteDraft,
    saveQuote: api.saveQuote,
    createOwnerLink: api.createOwnerLink,
    publishPrecheckReport: api.publishPrecheckReport,
    agentDraft: api.agentDraft,
    scanOrderAlerts: api.scanOrderAlerts
  };
  const calls = { getDraft: 0, saves: [], links: [] };
  let currentOrder = orderData;
  api.getOrder = () => Promise.resolve(currentOrder);
  api.getRecentFeeTerms = () => Promise.resolve({ terms: [] });
  api.getCommonParts = () => Promise.resolve({ parts: [] });
  api.getQuoteDraft = () => {
    calls.getDraft += 1;
    return Promise.resolve({ orderId: orderData.id, canDraft: false, generated: false, stale: false, judgments: [], findings: [], counts: {} });
  };
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  api.saveQuote = (orderId, lines, options) => {
    calls.saves.push({ orderId, lines: JSON.parse(JSON.stringify(lines)), options });
    if (handlers.saveQuote) return handlers.saveQuote(orderId, lines, options);
    return Promise.resolve(currentOrder);
  };
  api.createOwnerLink = (...args) => {
    calls.links.push(args);
    if (handlers.createOwnerLink) return handlers.createOwnerLink(...args);
    return Promise.resolve({ path: '/pages/owner/quote/index?token=test', quoteId: args[2] || '' });
  };
  api.publishPrecheckReport = () => Promise.resolve({ ok: true });
  api.agentDraft = () => (handlers.agentDraft ? handlers.agentDraft() : Promise.resolve({ data: {} }));
  return {
    calls,
    setOrder(next) { currentOrder = next; },
    restore() { Object.assign(api, original); }
  };
}

function cleanup() {
  delete global.wx;
  delete global.getApp;
  delete global.Page;
}

test('最新一版增项已被车主确认：进入「新建增项」，可编辑且不复制已确认项目', async () => {
  installWx();
  installApp();
  const sup = supplementQuote();
  const api = withApi(order({ supplements: [sup], quotes: [sup] }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_sup', kind: 'supplement' });
    await settle();

    assert.equal(page.data.supplementNew, true, '进入新建增项模式');
    assert.equal(page.data.readOnly, false, '新建增项不锁页面');
    assert.equal(page.data.quoteLocked, false);
    assert.equal(page.data.viewQuoteId, '');
    assert.equal(page.data.confirmedSupplements.length, 1);
    assert.equal(page.data.confirmedSupplements[0].id, 'q_sup1');
    assert.equal(page.data.confirmedSupplementTotalText, '¥260');
    // 已确认增项的项目不能被复制进新一版，否则会重复收费。
    assert.deepEqual(page.data.lines.map((line) => line.name), []);
    assert.equal('changeReason' in page.data, false, '报价页不再保留增项原因字段');
    assert.equal(api.calls.getDraft, 0, '增项页不请求主报价草稿');
  } finally {
    api.restore();
    cleanup();
  }
});

test('带 quoteId 进入：只读查看某一版增项，显示该版明细', async () => {
  installWx();
  installApp();
  const sup = supplementQuote();
  const api = withApi(order({ supplements: [sup], quotes: [sup] }));
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_sup', kind: 'supplement', quoteId: 'q_sup1' });
    await settle();

    assert.equal(page.data.viewQuoteId, 'q_sup1');
    assert.equal(page.data.viewQuoteVersion, 1);
    assert.equal(page.data.supplementNew, false);
    assert.equal(page.data.quoteLocked, true, '查看模式整页只读');
    assert.equal(page.data.readOnly, true);
    assert.deepEqual(page.data.lines.map((line) => line.name), ['前刹车盘更换']);
    assert.equal('changeReason' in page.data, false, '只读页也不再展示历史增项原因');

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
    assert.doesNotMatch(wxml, /增项原因|changeReason/);
    assert.match(wxml, /data-action="new"/, '只读页提供「新建增项」入口');
    assert.match(wxml, /bindtap="startNewSupplement"/);
    assert.match(wxml, /bindtap="openSupplementView"/);
  } finally {
    api.restore();
    cleanup();
  }
});

test('草稿按「主报价 / 编辑现有增项 / 新建增项 / 查看」分开存', async () => {
  installWx();
  installApp();
  const orderDraft = require('../../utils/order-draft');
  const originalCreate = orderDraft.create;
  const nodes = [];
  orderDraft.create = (targetPage, options) => {
    nodes.push(options.node);
    return {
      apply: () => false,
      clear() {},
      schedule() {},
      flush() {},
      read: () => null,
      shouldUse: () => false,
      markApplied() {}
    };
  };
  const confirmed = supplementQuote();
  const sent = supplementQuote({ id: 'q_sup2', version: 2, status: 'sent' });
  const api = withApi(order({ supplements: [confirmed], quotes: [confirmed] }));
  try {
    let page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_sup', kind: 'supplement' });
    await settle();

    page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_sup', kind: 'supplement', quoteId: 'q_sup1' });
    await settle();

    api.restore();
    const api2 = withApi(order({ supplements: [sent], quotes: [sent] }));
    page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_sup', kind: 'supplement' });
    await settle();

    page = loadPage('pages/quote/edit/index.js');
    page.onLoad({ id: 'o_sup' });
    await settle();

    assert.deepEqual(nodes, ['quote-supplement-new', 'quote-supplement-view', 'quote-supplement', 'quote']);
    api2.restore();
  } finally {
    orderDraft.create = originalCreate;
    api.restore();
    cleanup();
  }
});

test('详情页：不展示作废的中间版本，已确认 / 已拒绝的增项给「查看」入口', async () => {
  const calls = installWx();
  installApp();
  const page = loadPage('pages/order/detail/index.js');
  const voided = supplementQuote({ id: 'q_sup0', version: 0, status: 'void' });
  const confirmed = supplementQuote();
  const rejected = supplementQuote({ id: 'q_sup2', version: 2, status: 'rejected', total: 8000 });
  try {
    page.orderId = 'o_sup';
    page.setData({ currentRoles: ['advisor'], perm: { orderRead: true, quoteRead: true } });
    page.applyOrder(order({ supplements: [voided, confirmed, rejected], quotes: [voided, confirmed, rejected] }));

    assert.deepEqual(page.data.supplements.map((quote) => quote.id), ['q_sup1', 'q_sup2'], '作废版本不展示');

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/order/detail/index.wxml'), 'utf8');
    assert.match(wxml, /class="supplement-share supplement-view"/);
    assert.match(wxml, /bindtap="openSupplementDetail"/);

    page.openSupplementDetail({ currentTarget: { dataset: { quoteId: 'q_sup1' } } });
    assert.equal(calls.navigations.length, 1);
    assert.match(calls.navigations[0].url, /\/pages\/quote\/edit\/index\?id=o_sup&kind=supplement&quoteId=q_sup1/);
  } finally {
    cleanup();
  }
});

test('施工页新项目带入增项报价：草稿恢复后仍回填，发出只提交用到的临时照片并在成功后清掉已用项', async () => {
  installWx();
  installApp();
  const workPendingQuote = require('../../utils/work-pending-quote');
  const orderDraft = require('../../utils/order-draft');
  const storage = require('../../utils/storage');
  const oil = workPendingQuote.fromTray({
    description: '举升机旁准备更换的刹车油瓶',
    suggestedName: '更换刹车油',
    clientId: 'c_oil',
    url: 'storage://merchant-photos/s1/repair/oil.jpg',
    previewUrl: 'https://img/oil.jpg',
    caption: '举升机旁准备更换的刹车油瓶'
  });
  const throttle = workPendingQuote.fromTray({
    description: '节气门积碳明显',
    suggestedName: '清洗节气门',
    clientId: 'c_thr',
    url: 'storage://merchant-photos/s1/repair/throttle.jpg',
    previewUrl: 'https://img/throttle.jpg',
    caption: '节气门积碳明显'
  });
  workPendingQuote.add('o_sup', oil);
  workPendingQuote.add('o_sup', throttle);
  const base = order({
    supplements: [],
    quotes: [],
    precheckReports: [{ id: 'r_pre', scope: 'precheck', scopeLabel: '预检报告', publishedAt: '2026-12-20T00:00:00Z' }]
  });
  // 上一次退出时已在本机存了另一条报价行：恢复后应保留它，并把施工页带来的新项目重新补回。
  storage.set(orderDraft.draftKey('o_sup', 'quote-supplement'), {
    version: orderDraft.VERSION,
    savedAt: Date.now(),
    serverUpdatedAt: base.updatedAt,
    payload: {
      lines: [{
        key: 'l_other', name: '四轮定位', qty: 1, price: 20000, priceText: '200.00',
        note: '', photoId: '', supplyType: 'service', partSource: '', partBrand: '',
        partModel: '', warranty: '', feeSplitEnabled: false
      }]
    }
  });
  const issued = supplementQuote({
    id: 'q_sup_new',
    version: 1,
    status: 'sent',
    total: 18000,
    changeReason: '拆下后发现刹车油需要更换',
    lines: [{
      kind: 'repair', name: '更换刹车油', qty: 1, price: 18000,
      supplyType: 'service', evidence: { note: '', photoId: 'p_new' }
    }]
  });
  const api = withApi(base, {
    saveQuote: () => Promise.resolve(Object.assign({}, base, { supplements: [issued], quotes: [issued] }))
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_sup', kind: 'supplement', workKey: oil.key });
    await settle();

    assert.equal(page.localDraftRestored, true, '恢复了本机草稿');
    assert.equal(page.data.workKey, oil.key);
    assert.deepEqual(page.data.lines.map((line) => line.name), ['四轮定位', '更换刹车油']);
    const pendingLine = page.data.lines.find((line) => line.name === '更换刹车油');
    assert.equal(pendingLine.photoId, oil.key);
    assert.equal(pendingLine.note, '举升机旁准备更换的刹车油瓶');
    const pendingPhoto = page.data.photos.find((photo) => photo.id === oil.key);
    assert.ok(pendingPhoto, '临时照片出现在增项现场照片选项里');
    assert.equal(pendingPhoto.pending, true);
    assert.equal(pendingPhoto.caption, '举升机旁准备更换的刹车油瓶');
    assert.ok(page.data.photos.find((photo) => photo.id === throttle.key), '未带入报价行的待报价项目照片也可见可选');

    const pendingIndex = page.data.lines.findIndex((line) => line.name === '更换刹车油');
    page.onLineInput({ currentTarget: { dataset: { index: pendingIndex, field: 'price' } }, detail: { value: '180' } });
    page.setLineSupply({ currentTarget: { dataset: { index: pendingIndex, value: 'service' } } });
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'service' } } });

    page.submit();
    await settle();

    assert.equal(api.calls.saves.length, 1);
    const saved = api.calls.saves[0];
    assert.equal(saved.options.kind, 'supplement');
    assert.equal('changeReason' in saved.options, false, '增项报价不再提交增项原因');
    assert.deepEqual(saved.options.pendingPhotos, [{
      clientId: oil.key,
      url: 'storage://merchant-photos/s1/repair/oil.jpg',
      caption: '举升机旁准备更换的刹车油瓶'
    }], '只提交本单确实引用到的临时照片');
    const savedPendingLine = saved.lines.find((line) => line.name === '更换刹车油');
    assert.equal(savedPendingLine.evidence.photoId, oil.key);
    assert.equal(savedPendingLine.evidence.note, '举升机旁准备更换的刹车油瓶');

    const remaining = workPendingQuote.list('o_sup');
    assert.deepEqual(remaining.map((item) => item.key), [throttle.key], '已用项清掉，未用项保留');
    assert.ok(page.data.photos.find((photo) => photo.id === throttle.key), '页面保留未用项的临时照片');
    assert.equal(page.data.photos.find((photo) => photo.id === oil.key), undefined);
    assert.equal(page.data.workKey, '');
    assert.equal(page.selectedWorkPending, null);
  } finally {
    api.restore();
    cleanup();
  }
});

test('对话框中新上传的照片随增项草稿回到报价页，发出时作为待落库照片提交并清掉', async () => {
  installWx();
  installApp();
  const pendingId = 'ap_0123456789abcdef01234567';
  const photoUrl = 'storage://merchant-photos/s1/quote/2026/12/24/disc.jpg';
  const base = order({ supplements: [], quotes: [] });
  const issued = supplementQuote({
    id: 'q_sup_disc',
    status: 'sent',
    total: 60000,
    changeReason: '拆下后发现刹车盘磨损超差',
    lines: [{
      kind: 'repair', name: '更换前刹车盘', qty: 1, price: 60000,
      supplyType: 'service', evidence: { note: '拆下后发现起槽', photoId: 'p_new' }
    }]
  });
  const api = withApi(base, {
    agentDraft: () => Promise.resolve({
      updatedAt: '2026-12-24T09:00:00Z',
      data: {
        supplement: {
          changeReason: '拆下后发现刹车盘磨损超差',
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
              photoUrl,
              photoCaption: '旧刹车盘磨损起槽',
              photoPreviewUrl: 'https://img/signed/disc.jpg'
            }
          }]
        }
      }
    }),
    saveQuote: () => Promise.resolve(Object.assign({}, base, { supplements: [issued], quotes: [issued] }))
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_sup', kind: 'supplement' });
    await settle();

    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车盘']);
    assert.equal(page.data.lines[0].photoId, pendingId);
    assert.equal(page.data.lines[0].note, '拆下后发现起槽');
    assert.equal('changeReason' in page.data, false, '服务端草稿里的旧增项原因也不在报价页展示');
    const pendingPhoto = page.data.photos.find((photo) => photo.id === pendingId);
    assert.ok(pendingPhoto, '对话照片出现在增项现场照片选项里');
    assert.equal(pendingPhoto.url, photoUrl);
    assert.equal(pendingPhoto.previewUrl, 'https://img/signed/disc.jpg');
    assert.equal(pendingPhoto.caption, '旧刹车盘磨损起槽');
    assert.equal(pendingPhoto.pending, true);
    assert.equal(pendingPhoto.agentPending, true);

    page.submit();
    await settle();

    assert.equal(api.calls.saves.length, 1);
    const saved = api.calls.saves[0];
    assert.equal(saved.options.kind, 'supplement');
    assert.deepEqual(saved.options.pendingPhotos, [{
      clientId: pendingId,
      url: photoUrl,
      caption: '旧刹车盘磨损起槽'
    }]);
    assert.equal(saved.lines[0].evidence.photoId, pendingId);
    assert.equal(page.data.photos.find((photo) => photo.id === pendingId), undefined, '保存成功后清掉已落库的临时照片');
  } finally {
    api.restore();
    cleanup();
  }
});

test('增项报价发出失败时保留施工页待报价项目与临时照片', async () => {
  installWx();
  installApp();
  const workPendingQuote = require('../../utils/work-pending-quote');
  const oil = workPendingQuote.fromTray({
    description: '举升机旁准备更换的刹车油瓶',
    suggestedName: '更换刹车油',
    clientId: 'c_oil',
    url: 'storage://merchant-photos/s1/repair/oil.jpg',
    previewUrl: 'https://img/oil.jpg',
    caption: '举升机旁准备更换的刹车油瓶'
  });
  workPendingQuote.add('o_sup', oil);
  const base = order({ supplements: [], quotes: [] });
  const api = withApi(base, {
    saveQuote: () => Promise.reject(new Error('保存失败'))
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_sup', kind: 'supplement', workKey: oil.key });
    await settle();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换刹车油']);
    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'price' } }, detail: { value: '180' } });
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'service' } } });

    page.submit();
    await settle();

    assert.equal(api.calls.saves.length, 1);
    assert.equal(workPendingQuote.list('o_sup').length, 1, '保存失败不清本地待报价项目');
    assert.ok(page.data.photos.find((photo) => photo.id === oil.key && photo.pending), '临时照片仍留在页面');
    assert.equal(page.data.workKey, oil.key);
    assert.equal(page.data.submitting, false);
  } finally {
    api.restore();
    cleanup();
  }
});

test('从拆检进入增项报价：自动带出拆检项目，报价页不再展示或要求增项原因', async () => {
  installWx();
  installApp();
  const base = order({
    supplements: [],
    quotes: [],
    photos: [
      { id: 'p1', caption: '过程照', captionStatus: 'confirmed', url: 'https://img/p1.jpg' },
      { id: 'p_t', caption: '启动机碳刷磨损', captionStatus: 'confirmed', url: 'https://img/pt.jpg' }
    ],
    teardownFindings: [{
      id: 't1',
      source: 'teardown',
      title: '启动机',
      note: '碳刷磨损严重，启动无力',
      photoId: 'p_t'
    }]
  });
  const api = withApi(base);
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_sup', kind: 'supplement' });
    await settle();

    assert.deepEqual(page.data.lines.map((line) => line.name), ['启动机']);
    assert.equal(page.data.lines[0].findingTitle, '启动机');
    assert.equal(page.data.lines[0].photoId, 'p_t', '自动关联拆检异常的依据照片');
    assert.equal('changeReason' in page.data, false);
    assert.equal(page.data.missingFindingsCount, 0, '拆检发现已自动带入，不再提示未带入');
    assert.equal(page.buildQuoteValidation().rules.some((rule) => rule.key === 'supplementPhoto'), false, '增项报价不再强制关联现场照片');
    assert.equal(page.buildQuoteValidation().rules.some((rule) => rule.key === 'changeReason'), false, '不再校验增项原因');

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
    assert.doesNotMatch(wxml, /主报价保持不变；这里的新项目经车主同意后，才计入施工和结算/);
    assert.doesNotMatch(wxml, /为什么需要增项|必填，至少 2 字|supplement-reason-tip|supplement-reason-count/);
    assert.doesNotMatch(wxml, /card-title">增项原因<\/view>|quote-change-reason|changeReason/);
  } finally {
    api.restore();
    cleanup();
  }
});

test('拆检部位名含“检测”被检查类规则拦下时，用拆检现象作报价项目并保留依据照片', async () => {
  installWx();
  installApp();
  const base = order({
    supplements: [],
    quotes: [],
    photos: [
      { id: 'p1', caption: '过程照', captionStatus: 'confirmed', url: 'https://img/p1.jpg' },
      { id: 'p_t', caption: '皮带弹力不足', captionStatus: 'confirmed', url: 'https://img/pt.jpg' }
    ],
    teardownFindings: [{
      id: 't_w',
      source: 'teardown',
      title: '外表和仪器检测都没',
      note: '皮带弹力不足，老化',
      photoId: 'p_t'
    }]
  });
  const api = withApi(base);
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_sup', kind: 'supplement' });
    await settle();

    assert.deepEqual(page.data.lines.map((line) => line.name), ['皮带弹力不足，老化'],
      '检查类规则把部位名拦下时，改用拆检现象，不能把拆检发现整条丢掉');
    assert.equal(page.data.lines[0].findingTitle, '外表和仪器检测都没');
    assert.equal(page.data.lines[0].findingSource, 'teardown');
    assert.equal(page.data.lines[0].findingId, 't_w');
    assert.equal(page.data.lines[0].photoId, 'p_t');
    assert.equal(page.data.missingFindingsCount, 0);

    page.removeLine({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.missingFindingsCount, 1, '删掉后拆检发现还能通过补带入口找回');
    page.useFindings();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['皮带弹力不足，老化']);
    assert.equal(page.data.missingFindingsCount, 0);
  } finally {
    api.restore();
    cleanup();
  }
});

test('拆检接口未返回 teardownFindings 时，仍从拆检异常项兜底带出项目', async () => {
  installWx();
  installApp();
  const base = order({
    supplements: [],
    quotes: [],
    teardownFindings: [],
    teardown: {
      items: [{ id: 't2', part: '刹车分泵', result: 'abnormal', authorizationId: 'a1' }]
    },
    diagnosticAuthorizations: [{ id: 'a1', kind: 'disassembly', status: 'confirmed' }]
  });
  const api = withApi(base);
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_sup', kind: 'supplement' });
    await settle();

    assert.deepEqual(page.data.lines.map((line) => line.name), ['刹车分泵']);
    assert.equal('changeReason' in page.data, false);
  } finally {
    api.restore();
    cleanup();
  }
});
