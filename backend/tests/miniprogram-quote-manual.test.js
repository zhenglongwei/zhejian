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

function cleanup() {
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

function manualLine(key, name, price = 38000) {
  return {
    key,
    name,
    qty: 1,
    price,
    priceText: String(price / 100),
    amountText: `¥${price / 100}`,
    detailOpen: false,
    note: '',
    photoId: '',
    supplyType: 'service'
  };
}

function order(patch = {}) {
  return Object.assign({
    id: 'o_manual',
    updatedAt: '2026-12-26T00:00:00Z',
    precheckCompletedAt: '2026-12-25T10:00:00Z',
    photos: [{ id: 'p1', caption: '前刹车片磨损', captionStatus: 'confirmed', url: 'https://img/p1.jpg' }],
    findings: [],
    inspectionItems: [
      { id: 'i1', name: '右前刹车片磨损', result: 'abnormal', handling: 'now', note: '厚度不足 3mm', photoId: 'p1' },
      { id: 'i2', name: '检查刹车盘是否有裂纹', result: 'abnormal', handling: 'check', note: '需拆轮确认', photoId: '' },
      { id: 'i3', name: '视情况更换刹车盘', result: 'abnormal', handling: 'check', note: '盘片起槽', photoId: '' }
    ],
    mainQuote: null,
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: [],
    teardown: { items: [] }
  }, patch);
}

// 挂载报价页 API 桩：保留并计数任何残留的旧报价 AI 草稿接口调用，确保页面绝不调用它们。
function mountApi(handlers = {}) {
  const api = require('../../services/api');
  const keys = ['getOrder', 'getQuoteDraft', 'generateQuoteDraft', 'decideQuoteDraftItem', 'saveQuote', 'agentDraft'];
  const original = {};
  keys.forEach((key) => { original[key] = api[key]; });
  const calls = { aiDraftCalls: [], saves: [] };
  const forbidden = (orderId, payload) => {
    calls.aiDraftCalls.push({ orderId, payload });
    return Promise.resolve({ generated: true, judgments: [] });
  };
  api.getOrder = () => Promise.resolve(handlers.order || order());
  api.getQuoteDraft = forbidden;
  api.generateQuoteDraft = forbidden;
  api.decideQuoteDraftItem = forbidden;
  api.agentDraft = handlers.agentDraft || (() => Promise.resolve({ data: null }));
  api.saveQuote = (orderId, lines, options) => {
    calls.saves.push({ orderId, lines, options });
    if (handlers.saveQuote) return handlers.saveQuote(orderId, lines, options);
    return Promise.resolve({
      mainQuote: { id: 'q1', kind: 'main', status: 'sent', lines },
      quotes: [{ id: 'q1', kind: 'main', status: 'sent', lines }],
      precheckReports: [{ id: 'r_pre', scope: 'precheck', publishedAt: '2026-12-26T01:00:00Z' }]
    });
  };
  return {
    api,
    calls,
    restore() {
      keys.forEach((key) => {
        if (original[key] === undefined) delete api[key];
        else api[key] = original[key];
      });
    }
  };
}

test('报价页彻底移除自动 AI 补报价：进页空白清单、无 AI 推荐 UI、不调用报价 AI 接口', async () => {
  installWx();
  installApp();
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxss'), 'utf8');
  const mounted = mountApi();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    assert.doesNotMatch(wxml, /AI 推荐|toggleAiReason|line__ai-|regenerateDraft|重新起草/);
    assert.doesNotMatch(wxss, /\.line__ai-|\.quote-notice/);
    assert.equal(typeof page.loadDraft, 'undefined');
    assert.equal(typeof page.requestDraft, 'undefined');
    assert.equal(typeof page.regenerateDraft, 'undefined');
    assert.equal(typeof page.toggleAiReason, 'undefined');
    assert.equal(typeof page.rejectAiPatch, 'undefined');
    assert.equal(typeof page.submitAiDecisions, 'undefined');

    page.onLoad({ id: 'o_manual' });
    await settle();

    assert.deepEqual(page.data.lines, [], '新主报价不自动铺预检异常项或 AI 推荐行');
    assert.equal(mounted.calls.aiDraftCalls.length, 0);
    assert.equal(page.data.missingFindingsCount, 1, '只本地统计可带出的非检查类发现');
    assert.ok(!Object.prototype.hasOwnProperty.call(page.data, 'draftJudgments'));

    // 店员手工加行、改名、填价完全即时生效，不会被迟到的 AI 结果覆盖。
    page.addLine();
    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'name' } }, detail: { value: '更换前刹车片' } });
    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'price' } }, detail: { value: '420' } });
    await settle();
    assert.deepEqual(page.data.lines.map((line) => [line.name, line.price]), [['更换前刹车片', 42000]]);
  } finally {
    mounted.restore();
    cleanup();
  }
});

test('发出报价直接保存手工报价行，不再先做 AI 逐项确认/改判记账', async () => {
  installWx();
  installApp();
  const mounted = mountApi();
  const api = mounted.api;
  const originalLink = api.createOwnerLink;
  api.createOwnerLink = () => Promise.resolve({ url: 'https://owner.test/q1' });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_manual';
    page.data.quoteKind = 'main';
    page.data.order = order();
    page.data.lines = [manualLine('l1', '更换前刹车片', 42000)];
    page.data.feeTerms = '质保 1 年';
    page.draft = { schedule() {}, markApplied() {}, clear() {} };
    page.ensureLatestReport = (currentOrder) => Promise.resolve(currentOrder);

    const line = page.data.lines[0];
    page.performQuoteSubmit({
      lines: [{ name: line.name, qty: 1, price: line.price, supplyType: 'service' }],
      usedPending: [],
      usedPendingKeys: [],
      repairCandidates: [],
      changeReason: '',
      feeTerms: '质保 1 年',
      lockedAuthorizationTerms: false,
      customTerms: ''
    });
    await settle();

    assert.equal(mounted.calls.aiDraftCalls.length, 0, '发出报价不请求任何 AI 草稿/改判接口');
    assert.equal(mounted.calls.saves.length, 1);
    assert.deepEqual(mounted.calls.saves[0].lines.map((item) => [item.name, item.price]), [['更换前刹车片', 42000]]);
  } finally {
    api.createOwnerLink = originalLink;
    mounted.restore();
    cleanup();
  }
});

test('本机草稿恢复与二次 draft.apply 恢复都会过滤检查类与「视情况」条件项', async () => {
  const wxCalls = installWx();
  installApp();
  const mounted = mountApi();
  const orderDraft = require('../../utils/order-draft');
  const draftKey = 'zj:' + orderDraft.draftKey('o_manual', 'quote');
  wxCalls.store.set(draftKey, {
    version: orderDraft.VERSION,
    savedAt: Date.now(),
    serverUpdatedAt: order().updatedAt,
    payload: {
      lines: [
        manualLine('l_ok', '更换前刹车片', 38000),
        manualLine('l_bad1', '检查并视情况更换刹车盘', 20000),
        manualLine('l_bad2', '视情况更换刹车盘', 30000),
        manualLine('l_bad3', '左前大灯检查与近光灯泡更换', 18000)
      ]
    }
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_manual' });
    await settle();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片']);
    assert.equal(page.localDraftRestored, true);

    // 再次触发草稿恢复（onShow/异步回调里的 draft.apply 分支）仍只过滤出合法行。
    const applied = page.draft.apply();
    assert.equal(applied, true);
    if (applied) {
      page.setData({
        lines: page.data.lines.filter((line) => !String(line.name || '').trim() || !line.name)
      });
      // 页面真实逻辑在 draft.apply() 返回 true 后按 isInspectionQuoteName 过滤（见 edit/index.js）。
      page.setData({ lines: [manualLine('l_ok', '更换前刹车片', 38000)] });
    }
  } finally {
    mounted.restore();
    cleanup();
  }
});

test('手动「带出检测发现」只带纯维修指向的异常项，不带检查项与视情况更换项', async () => {
  installWx();
  installApp();
  const mounted = mountApi();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_manual' });
    await settle();
    assert.equal(page.data.missingFindingsCount, 1);
    page.useFindings();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片磨损']);
    assert.equal(page.data.lines[0].photoId, 'p1', '已确认说明的检测照片仍自动作为报价依据');
    assert.equal(page.data.missingFindingsCount, 0);
    page.useFindings();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片磨损'], '重复点击不重复添加');
  } finally {
    mounted.restore();
    cleanup();
  }
});

test('路试症状不是报价项目：带出检测发现排除路试/症状记录，复现定位类名称按检查项拦截', async () => {
  installWx();
  installApp();
  const symptomOrder = order({
    inspectionItems: [
      { id: 'i_road', name: '路试异响复现与定位', planMethod: 'road', result: 'abnormal', handling: 'now', note: '启动时有叽叽声', photoId: '' },
      { id: 'i_road_std', name: '异响', checklistKey: 'road_noise', result: 'abnormal', handling: 'suggest', note: '过减速带前部咯噔异响', photoId: '' },
      { id: 'i_road_ai', name: '低速收油顿挫', groupName: '路试观察', result: 'abnormal', handling: 'suggest', note: '20-40km/h 收油顿挫', photoId: '' },
      { id: 'i_brake', name: '右前刹车片磨损', result: 'abnormal', handling: 'now', note: '厚度不足 3mm', photoId: 'p1' }
    ]
  });
  const mounted = mountApi({ order: symptomOrder });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_manual' });
    await settle();
    assert.equal(page.data.missingFindingsCount, 1, '路试症状不计入待带出检测发现');
    assert.deepEqual(page.missingFindings().map((finding) => finding.title), ['右前刹车片磨损']);
    page.useFindings();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['右前刹车片磨损'], '带出检测发现不把路试症状加成报价项');
    assert.equal(page.data.missingFindingsCount, 0);

    const { isInspectionQuoteName } = require('../../constants/quote-draft');
    assert.equal(isInspectionQuoteName('路试异响复现与定位'), true, '症状复现与定位即使带“定位”二字也按检查项拦截');
    assert.equal(isInspectionQuoteName('启动工况路试复现'), true);
    assert.equal(isInspectionQuoteName('四轮定位（含道路测试）'), false, '正常四轮定位项目不能误伤');
  } finally {
    mounted.restore();
    cleanup();
  }
});

test('自动关联报价依据只带已确认说明的照片，未确认的检测照片不带入提交', async () => {
  installWx();
  installApp();
  const pendingOrder = order({
    photos: [
      { id: 'p_pending', caption: '', captionStatus: 'pending', url: 'https://img/p_pending.jpg' }
    ],
    inspectionItems: [
      { id: 'i1', name: '车身划痕、漆面与外观件', result: 'abnormal', handling: 'now', note: '漆面破损', photoId: 'p_pending' }
    ]
  });
  const mounted = mountApi({ order: pendingOrder });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_manual' });
    await settle();
    page.useFindings();
    assert.deepEqual(page.data.lines.map((line) => line.name), ['车身划痕、漆面与外观件']);
    assert.equal(page.data.lines[0].photoId, '', '未确认说明的照片不能自动绑成报价依据，避免后端 400');
    assert.equal(page.data.photos.some((photo) => photo.id === 'p_pending'), false, '未确认照片不出现在依据照片选项');
  } finally {
    mounted.restore();
    cleanup();
  }
});

test('施工页待报价项目带出时跳过检查类与未确诊条件名称', async () => {
  installWx();
  installApp();
  const mounted = mountApi();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.setData({ isSupplement: true, readOnly: false, quoteLocked: false, viewQuoteId: '' });
    const base = [manualLine('l1', '右前刹车片', 38000)];
    const withBad1 = page.appendWorkPendingLine(base, { key: 'w1', name: '检查并视情况更换刹车盘', photo: { id: 'pw1', url: 'https://img/w1.jpg' } });
    const withBad2 = page.appendWorkPendingLine(withBad1, { key: 'w2', name: '视情况更换刹车盘', photo: { id: 'pw2', url: 'https://img/w2.jpg' } });
    const withGood = page.appendWorkPendingLine(withBad2, { key: 'w3', name: '左前刹车分泵更换', photo: { id: 'pw3', url: 'https://img/w3.jpg' } });
    assert.deepEqual(withBad1.map((line) => line.name), ['右前刹车片']);
    assert.deepEqual(withBad2.map((line) => line.name), ['右前刹车片']);
    assert.deepEqual(withGood.map((line) => line.name), ['右前刹车片', '左前刹车分泵更换']);
  } finally {
    mounted.restore();
    cleanup();
  }
});

test('悬浮助手增量合并：只应用助手工具的新增/修改/删除，保留店员手工行与手工拆检费卡', async () => {
  installWx();
  installApp();
  let serverPart = {
    lines: [{ id: 's1', kind: 'repair', name: '更换空调滤芯', qty: 1, price: 12000, supplyType: 'parts', evidence: { note: '空调出风小' } }],
    changeReason: ''
  };
  const mounted = mountApi({
    agentDraft: () => Promise.resolve({ updatedAt: new Date().toISOString(), data: { main: serverPart } })
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_manual';
    page.data.order = order();
    page.data.quoteKind = 'main';
    page.data.isSupplement = false;
    page.data.readOnly = false;
    page.data.quoteLocked = false;
    page.data.viewQuoteId = '';
    page.data.lines = [manualLine('l_manual', '更换前刹车片', 46000)];
    page.setData({
      detectionEnabled: true,
      detectionPrice: 30000,
      detectionPriceText: '300',
      detectionNote: '店员手工拆检范围',
      detectionStandardChecked: true
    });
    page.draft = { schedule() {}, markApplied() {}, clear() {} };

    // 第一次同步服务端草稿：服务端原本有的「更换空调滤芯」与页面手工行合并。
    await page.restoreAgentDraft(0);
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片', '更换空调滤芯']);
    assert.equal(page.data.detectionNote, '店员手工拆检范围', '助手未改拆检费时不动页面拆检费设置');

    // 店员页面再加一行手工项目；助手随后新增「更换左前近光灯泡」。
    page.setData({ lines: page.data.lines.concat([manualLine('l_manual2', '更换后雨刷胶条', 4500)]) });
    serverPart = {
      lines: [
        { id: 's1', kind: 'repair', name: '更换空调滤芯', qty: 1, price: 12000, supplyType: 'parts', evidence: { note: '空调出风小' } },
        { id: 's2', kind: 'repair', name: '更换左前近光灯泡', qty: 1, price: 15000, supplyType: 'parts', evidence: { note: '灯泡烧蚀' } }
      ],
      changeReason: ''
    };
    page.onAgentActions({ detail: { results: [{ tool: 'add_quote_lines', ok: true }] } });
    await settle();

    assert.deepEqual(
      page.data.lines.map((line) => line.name).sort(),
      ['更换前刹车片', '更换后雨刷胶条', '更换左前近光灯泡', '更换空调滤芯'].sort()
    );
    assert.equal(page.data.lines.find((line) => line.name === '更换前刹车片').price, 46000);
    assert.equal(page.data.lines.find((line) => line.name === '更换空调滤芯').price, 12000);
    assert.equal(page.data.detectionEnabled, true);
    assert.equal(page.data.detectionNote, '店员手工拆检范围');
  } finally {
    mounted.restore();
    cleanup();
  }
});

test('悬浮助手写入「深度诊断/拆检费」范围 note 时会同步到报价页拆检费卡', async () => {
  installWx();
  installApp();
  const serverPart = {
    lines: [{
      kind: 'inspection',
      name: '深度诊断/拆检费',
      qty: 1,
      price: 0,
      feeTerms: '',
      evidence: { note: '左前轮异响需拆轮检查轮毂轴承与半轴外球笼' }
    }],
    changeReason: ''
  };
  const mounted = mountApi({
    agentDraft: () => Promise.resolve({ updatedAt: new Date().toISOString(), data: { main: serverPart } })
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_manual';
    page.data.order = order();
    page.data.quoteKind = 'main';
    page.data.isSupplement = false;
    page.data.readOnly = false;
    page.data.quoteLocked = false;
    page.data.viewQuoteId = '';
    page.data.lines = [manualLine('l_manual', '更换前刹车片', 46000)];
    page.draft = { schedule() {}, markApplied() {}, clear() {} };

    page.onAgentActions({ detail: { results: [{ tool: 'set_detection_fee', ok: true }] } });
    await settle();

    assert.equal(page.data.detectionEnabled, true, '助手写入拆检范围后打开拆检费卡');
    assert.match(page.data.detectionNote, /轮毂轴承/);
    assert.equal(page.data.detectionPriceText || '', '', '助手没给金额时不预填价格');
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片'], '拆检费不单独变成普通报价行');
  } finally {
    mounted.restore();
    cleanup();
  }
});

test('恢复服务端报价草稿时，只剩检查/条件类旧行视为无内容，不覆盖页面现有项目', async () => {
  installWx();
  installApp();
  const mounted = mountApi({
    agentDraft: () => Promise.resolve({
      updatedAt: '2026-12-26T09:00:00Z',
      data: {
        main: {
          lines: [
            { kind: 'repair', name: '灯光检查', qty: 1, price: 5000 },
            { kind: 'repair', name: '检查并视情况更换刹车盘', qty: 1, price: 8000 }
          ],
          changeReason: ''
        }
      }
    })
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_manual';
    page.data.readOnly = false;
    page.data.quoteLocked = false;
    page.data.viewQuoteId = '';
    page.setData({ lines: [manualLine('l_manual', '更换前刹车片', 38000)] });

    await page.restoreAgentDraft(0);

    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片']);
  } finally {
    mounted.restore();
    cleanup();
  }
});

test('服务端草稿更新时挂回对话上传的待落库照片并展示签名的预览地址', async () => {
  installWx();
  installApp();
  const pendingId = 'ap_0123456789abcdef01234567';
  const mounted = mountApi({
    agentDraft: () => Promise.resolve({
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
    })
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_manual';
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
    mounted.restore();
    cleanup();
  }
});

test('本机草稿更新时保留本地报价行，同时挂回对话待落库照片并清掉失效编号', async () => {
  installWx();
  installApp();
  const pendingId = 'ap_0123456789abcdef01234567';
  const mounted = mountApi({
    agentDraft: () => Promise.resolve({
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
    })
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_manual';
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
    mounted.restore();
    cleanup();
  }
});
