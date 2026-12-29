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
  const calls = { modals: [], toasts: [], navigations: [] };
  const storage = {};
  global.wx = {
    getWindowInfo: () => ({ statusBarHeight: 20 }),
    getSystemInfoSync: () => ({ statusBarHeight: 20 }),
    getStorageSync: (key) => storage[key] || '',
    setStorageSync: (key, value) => { storage[key] = value; },
    removeStorageSync: (key) => { delete storage[key]; },
    showToast(options) { calls.toasts.push(options); },
    showModal(options) { calls.modals.push(options); },
    navigateTo(options) { calls.navigations.push(options.url); },
    navigateBack() {},
    redirectTo() {},
    switchTab() {}
  };
  return calls;
}

function allowPermissions() {
  global.getApp = () => ({
    globalData: { user: { id: 'u1', roles: ['owner'] }, store: { id: 's1' }, env: 'api' }
  });
}

function cleanup(page) {
  if (page && page.onUnload) page.onUnload();
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

function makeOrder(overrides) {
  return {
    id: 'o1',
    updatedAt: Date.now(),
    plate: '浙A12345',
    model: '朗逸',
    mileage: '42,300 km',
    qualityStatus: 'passed',
    completionDeclaredAt: 1700000000000,
    roadTestDistanceKm: 4,
    roadTestResult: '制动正常',
    qualityNote: '',
    reworkCount: 0,
    settlement: {
      kind: 'repair',
      status: 'settled',
      due: 68000,
      paid: 68000,
      inspectionDiscount: 0,
      otherDiscount: 0,
      paymentMethod: 'wechat'
    },
    quotes: [{
      id: 'q1',
      kind: 'main',
      status: 'confirmed',
      lines: [
        { id: 'l1', kind: 'repair', name: '更换前刹车片', supplyType: 'parts', decision: 'agree', warranty: '1 年 / 2 万公里' },
        { id: 'l2', kind: 'repair', name: '刹车油更换', supplyType: 'service', decision: 'defer', decisionNote: '车主本次先不做' },
        { id: 'l3', kind: 'repair', name: '四轮定位', supplyType: 'service', decision: 'agree', warranty: '' }
      ]
    }],
    supplements: [{ id: 's1', kind: 'supplement', status: 'rejected', reason: '价格再考虑', lines: [{ id: 'sl1', name: '发动机线束修复' }] }],
    inspectionItems: [{ id: 'i1', name: '右后轮胎磨损', result: 'abnormal', handling: 'observe', note: '暂不影响安全' }],
    uncheckedProgress: {
      items: [
        { id: 'u1', name: '后桥油检查', status: 'unchecked', statusLabel: '未检查' },
        { id: 'u2', name: '备胎气压', status: 'done', statusLabel: '已补检' }
      ]
    },
    works: [{ id: 'w1', quoteLineId: 'l1', name: '更换前刹车片', completedAt: Date.now(), oldPartsStatus: 'take', note: '力矩复核完成' }],
    photos: [],
    finalInspection: { declared: true, roadTestDistanceKm: 4, roadTestResult: '制动正常' },
    ...overrides
  };
}

async function setupPage(order, apiOverrides) {
  const api = require('../../services/api');
  const originals = { getOrder: api.getOrder, handover: api.handover, scanOrderAlerts: api.scanOrderAlerts };
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  const calls = { submitted: [] };
  api.getOrder = () => Promise.resolve(order);
  api.handover = (orderId, payload) => {
    calls.submitted.push(payload);
    const next = Object.assign({}, order, {
      deliveredAt: Date.now(),
      caseDraftId: 'case-1',
      report: Object.assign({
        oldParts: payload.oldParts,
        cleaned: payload.cleaned,
        finalMileage: payload.finalMileage,
        warrantyNote: payload.warrantyNote,
        completedItems: '· 更换前刹车片：力矩复核完成',
        reworkQuality: '竣工检验：已记录竣工检验通过',
        unprocessed: '· 刹车油更换（车主暂缓）：车主本次先不做',
        settlementNote: '应收 680.00 元，实收 680.00 元，支付方式：wechat。',
        note: payload.note,
        recordedByName: '店长'
      }, apiOverrides && apiOverrides.report)
    });
    return Promise.resolve(next);
  };
  if (apiOverrides) Object.assign(api, apiOverrides);
  const wxCalls = installWx();
  allowPermissions();
  const page = loadPage('pages/handover/index.js');
  page.onLoad({ id: order.id });
  await flush();
  return {
    page,
    calls,
    wxCalls,
    restore() {
      Object.assign(api, originals);
      cleanup(page);
    }
  };
}

test('交车里程不预填进店里程、质保自动带出；旧件与未处理清单只读合并', async () => {
  const { page, restore } = await setupPage(makeOrder());
  try {
    assert.equal(page.data.finalMileage, '', '不再把进店里程预填成交车里程');
    assert.equal(page.data.intakeMileage, '42300');
    assert.match(page.data.mileageHint, /42300/);
    assert.match(page.data.warrantyNote, /更换前刹车片：1 年 \/ 2 万公里/);

    const names = page.data.unhandledItems.map((item) => item.name);
    assert.ok(names.includes('后桥油检查'), '包含预检未检查项');
    assert.ok(!names.includes('备胎气压'), '已补检完成的项不再列入未处理清单');
    assert.ok(names.includes('右后轮胎磨损'));
    assert.ok(names.includes('刹车油更换'));
    assert.ok(names.includes('四轮定位'), '已确认但未完工项目进入清单');
    assert.ok(names.includes('发动机线束修复'), '被拒补充报价进入清单');
    assert.equal(new Set(page.data.unhandledItems.map((item) => `${item.name}::${item.statusText}`)).size, names.length, '清单不重复');

    assert.equal(page.data.oldParts, 'take', '旧件去向按施工登记派生');
  } finally {
    restore();
  }
});

test('未处理清单只要求一次确认；去掉结算勾选和逐段确认后错误项大幅收敛', async () => {
  const { page, restore } = await setupPage(makeOrder());
  try {
    let errors = page.collectSubmitErrors();
    assert.ok(errors.some((error) => error.key === 'pendingConfirmed'), '有未处理项时需确认已说明');
    assert.ok(!errors.some((error) => error.key === 'settled'), '不再要求勾选维修结算已完成');
    assert.ok(errors.some((error) => error.key === 'cleaned'), '物品核对需在交车现场勾选');
    assert.ok(!errors.some((error) => String(error.key).startsWith('section_')), '不再要求逐段确认报告');

    page.togglePendingConfirmed();
    assert.equal(page.data.pendingConfirmed, true);

    // 清空未处理清单后，未勾选 pendingConfirmed 也不再拦截。
    page.setData({ unhandledItems: [] });
    page.togglePendingConfirmed();
    assert.equal(page.data.pendingConfirmed, false);
    errors = page.collectSubmitErrors();
    assert.ok(!errors.some((error) => error.key === 'pendingConfirmed'));

    // 交车里程低于进店里程仍拦截，提示清楚。
    page.setData({ finalMileage: '40000' });
    assert.ok(page.collectSubmitErrors().some((error) => error.key === 'finalMileage'));
  } finally {
    restore();
  }
});

test('旧件选择按钮已失效：即使篡改 data.oldParts，提交也按施工派生值发送且不弹二次确认', async () => {
  const { page, calls, wxCalls, restore } = await setupPage(makeOrder());
  try {
    // 填齐唯一需要手工录入的交车里程、质保勾选与照片、车主确认。
    page.setData({
      finalMileage: '42305',
      warrantyConfirmed: true,
      pendingConfirmed: true,
      ownerConfirmed: true,
      photos: [{ clientId: 'p1', url: 'https://x/d.jpg', previewUrl: 'https://x/d.jpg', evidenceKind: 'delivery', uploading: false, uploadError: false }],
      cleaned: true,
      oldParts: 'keep' // 模拟旧页面缓存/篡改值
    }, () => page.refreshSubmitState());
    assert.equal(page.collectSubmitErrors().length, 0);
    assert.equal(page.data.canSubmitHandover, true);

    page.requestSubmit();
    await flush();
    assert.equal(wxCalls.modals.length, 0, '提交直接走确认，不再弹第二次汇总弹窗');
    assert.equal(calls.submitted.length, 1);
    assert.equal(calls.submitted[0].oldParts, 'take', '服务端派生的 take 不被 data.oldParts=keep 覆盖');
    assert.equal(page.data.delivered, true);
    assert.equal(page.data.caseId, 'case-1');
    assert.equal(page.data.reportPreviewSections[0].body, '· 更换前刹车片：力矩复核完成', '归档后报告预览直接用服务端报告');
  } finally {
    restore();
  }
});

test('报告预览自动拼装事实段，质保可改且联动预览；未填齐时直接定位不弹窗', async () => {
  const { page, calls, wxCalls, restore } = await setupPage(makeOrder());
  try {
    assert.equal(page.data.reportPreviewSections.length, 5);
    assert.match(page.data.reportPreviewSections[0].body, /更换前刹车片/);
    assert.match(page.data.reportPreviewSections[2].body, /刹车油更换/);
    assert.match(page.data.reportPreviewSections[4].body, /应收 680\.00 元，实收 680\.00 元/);

    page.onFieldInput({ currentTarget: { dataset: { field: 'warrantyNote' } }, detail: { value: '刹车片质保一年，其余按门店政策' } });
    assert.match(page.data.reportPreviewSections[3].body, /刹车片质保一年/);

    page.requestSubmit();
    assert.equal(calls.submitted.length, 0, '校验未过不提交');
    assert.equal(wxCalls.modals.length, 0);
    assert.equal(page.data.formErrorVisible, true);
  } finally {
    restore();
  }
});

test('模板已移除旧分组、逐段编辑、结算与质保双勾选和二次弹窗；仅诊断单简化显示', async () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/handover/index.wxml'), 'utf8');
  assert.doesNotMatch(wxml, /reportSections|confirmReportSection|toggleSettled|bindtap="setOldParts|showSubmitConfirm|handover-group-nav|handover-section-nav/);
  assert.match(wxml, /id="handover-pending-confirm"/);
  assert.match(wxml, /id="handover-warranty-confirm"/);
  assert.match(wxml, /id="handover-owner-confirm"/);
  assert.match(wxml, /bindtap="toggleReportPreview"/);

  const diagnosisOrder = makeOrder({
    settlement: { kind: 'diagnosis_only', status: 'settled', due: 20000, paid: 20000, paymentMethod: 'cash' },
    qualityStatus: '',
    completionDeclaredAt: null,
    finalInspection: null,
    inspectionItems: []
  });
  const { page, restore } = await setupPage(diagnosisOrder);
  try {
    assert.equal(page.data.diagnosisOnly, true);
    assert.equal(page.data.warrantyNote, '');
    assert.ok(!page.collectSubmitErrors().some((error) => ['warrantyNote', 'warrantyConfirmed', 'cleaned'].includes(error.key)));
  } finally {
    restore();
  }
});
