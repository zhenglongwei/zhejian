const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

function installWx() {
  const store = {};
  const toasts = [];
  global.wx = {
    getStorageSync: (key) => store[key],
    setStorageSync: (key, value) => { store[key] = value; },
    setStorage: ({ key, data }) => { store[key] = data; return Promise.resolve(); },
    removeStorageSync: (key) => { delete store[key]; },
    showToast: (options) => { toasts.push(options); },
    offNetworkStatusChange: () => {},
    onNetworkStatusChange: () => {}
  };
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['owner'] }, store: { id: 's_001' }, authMode: 'mock' }
  });
  return { store, toasts };
}

function loadInspectPage() {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, 'pages/inspect/index.js');
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    Object.keys(patch).forEach((key) => {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      let target = this.data;
      for (let i = 0; i < parts.length - 1; i += 1) {
        target[parts[i]] = target[parts[i]] || {};
        target = target[parts[i]];
      }
      target[parts[parts.length - 1]] = patch[key];
    });
    if (callback) callback();
  };
  page.restorePendingPhotos = () => 0;
  page.syncAgentScene = () => {};
  page.syncAgentSceneSoon = () => {};
  return page;
}

function cleanup() {
  delete global.wx;
  delete global.Page;
  delete global.getApp;
}

test('回归：本机自动保存诉求/故障条件后同步草稿时间戳，重进预检页勾选与备注不被误判过期丢弃', async () => {
  const { toasts } = installWx();
  const api = require('../../services/api');
  const T0 = '2026-12-25T10:00:00.000Z';
  const T1 = '2026-12-25T10:05:00.000Z';
  const baseOrder = {
    id: 'o_d1', inspectState: 'doing', precheckMode: 'quick', liftDone: false,
    updatedAt: T0, intakeLocked: false, recordsLocked: false,
    inspectionItems: [], photos: []
  };
  const originalGetOrder = api.getOrder;
  const originalUpdateOrder = api.updateOrder;
  const originalGetPlan = api.getPrecheckPlan;
  let serverUpdatedAt = T0;

  api.updateOrder = async (id, payload) => {
    serverUpdatedAt = T1;
    return Object.assign({}, baseOrder, payload, { updatedAt: serverUpdatedAt });
  };
  api.getOrder = async () => Object.assign({}, baseOrder, { demand: '怠速抖动', updatedAt: serverUpdatedAt });
  api.getPrecheckPlan = async () => ({ checks: [], generated: false, canGenerate: true });

  try {
    const page1 = loadInspectPage();
    page1.setData({
      orderId: 'o_d1', perm: { precheckWrite: true, orderRead: true },
      readOnly: false, recordsLocked: false, intakeLocked: false, precheckCompleted: false,
      order: baseOrder, intake: { plate: '浙A12345', mileage: '60000', demand: '' },
      symptomCondition: '', plan: { visible: true, generated: false, loading: false }
    });
    const built1 = page1.buildChecklist([], false, false, false);
    page1.setData({ checklist: built1.checklist, extras: built1.extras, photos: [] });
    const lightItem = page1.data.checklist.flatMap((g) => g.items).find((it) => it.checklistKey === 'light_low_high');
    const gi = page1.data.checklist.findIndex((g) => g.items.some((it) => it.key === lightItem.key));
    const ii = page1.data.checklist[gi].items.findIndex((it) => it.key === lightItem.key);
    page1.setResult({ currentTarget: { dataset: { list: 'checklist', gi, ii, result: 'abnormal' } } });
    page1.onItemBodyPartInput({ currentTarget: { dataset: { list: 'checklist', gi, ii } }, detail: { value: '左前大灯' } });
    page1.onItemNoteInput({ currentTarget: { dataset: { list: 'checklist', gi, ii } }, detail: { value: '近光发暗' } });
    page1.setData({ 'intake.demand': '怠速抖动' });
    page1.flushDraft();

    // 自动保存诉求（例如离开页面 onHide 触发 flushAutoPlan）：服务端 updatedAt 变新为 T1
    await page1.autoSaveAndPlan();
    assert.equal(serverUpdatedAt, T1);
    assert.equal(page1.readDraft().orderUpdatedAt, T1, '本机 updateOrder 后草稿里的服务端时间戳必须同步更新');

    // 模拟离开前最后一次 flushDraft（此前若未同步时间戳，这里会把旧 T0 写进草稿导致重进整份作废）
    page1.flushDraft();

    // 模拟小程序销毁后重新进入预检页
    const page2 = loadInspectPage();
    page2.setData({ orderId: 'o_d1', perm: { precheckWrite: true, orderRead: true }, plan: { visible: true, generated: false, loading: false } });
    await page2.loadOrder('o_d1');
    const light2 = page2.allItems({ includeSwitchHidden: true }).find((it) => it.checklistKey === 'light_low_high');
    assert.equal(light2.result, 'abnormal', '重进后应恢复草稿里未提交服务端的勾选结果');
    assert.equal(light2.note, '近光发暗', '重进后应恢复异常现象说明');
    assert.equal(light2.bodyPart, '左前大灯', '重进后应恢复具体部位');
    assert.ok(toasts.some((t) => t.title === '已恢复上次未保存的预检内容'), '应提示已恢复上次未保存的预检内容');

    if (page1._autoPlanTimer) clearTimeout(page1._autoPlanTimer);
    if (page2._autoPlanTimer) clearTimeout(page2._autoPlanTimer);
  } finally {
    api.getOrder = originalGetOrder;
    api.updateOrder = originalUpdateOrder;
    api.getPrecheckPlan = originalGetPlan;
    cleanup();
  }
});

test('回归：对话框确认采用加查项后，页面未保存勾选与本地照片保留、不重复重传，新加查项正常并入', async () => {
  installWx();
  const api = require('../../services/api');
  const T1 = '2026-12-25T11:00:00.000Z';
  const T2 = '2026-12-25T11:03:00.000Z';
  let serverOrder = {
    id: 'o_d2', inspectState: 'doing', precheckMode: 'quick', liftDone: false,
    updatedAt: T1, intakeLocked: false, recordsLocked: false,
    inspectionItems: [], photos: []
  };
  const originalGetOrder = api.getOrder;
  const originalGetPlan = api.getPrecheckPlan;
  api.getOrder = async () => JSON.parse(JSON.stringify(serverOrder));
  api.getPrecheckPlan = async () => ({ checks: [], generated: false, canGenerate: true });

  try {
    const page = loadInspectPage();
    page.setData({ orderId: 'o_d2', perm: { precheckWrite: true, orderRead: true }, plan: { visible: true, generated: false, loading: false } });
    await page.loadOrder('o_d2');

    // 店员手动勾选一项异常、填备注，并放一张本地正在上传的照片（尚未点保存草稿）
    const lightItem = page.allItems({ includeSwitchHidden: true }).find((it) => it.checklistKey === 'light_low_high');
    const list = 'checklist';
    const gi = page.data.checklist.findIndex((g) => g.items.some((it) => it.key === lightItem.key));
    const ii = page.data.checklist[gi].items.findIndex((it) => it.key === lightItem.key);
    page.setResult({ currentTarget: { dataset: { list, gi, ii, result: 'abnormal' } } });
    page.onItemNoteInput({ currentTarget: { dataset: { list, gi, ii } }, detail: { value: '右前近光灯不亮，待保存' } });
    page.setData({
      photos: [{
        id: 'p_local_1', isNew: true, localPath: 'wxfile://tmp/a.jpg', url: '',
        previewUrl: 'wxfile://tmp/a.jpg', itemKey: lightItem.key, uploading: true
      }]
    });
    // 故意不手动 flushDraft（防抖未到点），靠 onAgentActions 内部强制落盘草稿。

    let restoreCalls = 0;
    page.restorePendingPhotos = () => { restoreCalls += 1; };

    // 对话框里确认采用 AI 加查项：服务端多了一条 inspectionItem 且 updatedAt 变为 T2
    serverOrder = Object.assign({}, serverOrder, {
      updatedAt: T2,
      inspectionItems: [{
        id: 'ins_extra_1', name: '机油压力测试', groupName: '症状检测',
        checklistKey: '', result: '', note: '', handling: ''
      }]
    });

    await page.onAgentActions({ detail: { results: [{ ok: true, tool: 'add_precheck_suggestions' }] } });

    const lightAfter = page.allItems({ includeSwitchHidden: true }).find((it) => it.checklistKey === 'light_low_high');
    assert.equal(lightAfter.result, 'abnormal', '确认加查后未保存的勾选不能被清掉');
    assert.equal(lightAfter.note, '右前近光灯不亮，待保存', '确认加查后未保存的异常备注不能被清掉');
    assert.equal(page.data.photos.length, 1);
    assert.equal(page.data.photos[0].id, 'p_local_1', '本地未上传完的照片应原样保留');
    assert.equal(restoreCalls, 0, '合并加查项不应重新触发本地草稿照片恢复上传，避免重复传图');
    const matched = page.data.extras.filter((it) => it.name === '机油压力测试');
    assert.equal(matched.length, 1, '确认加查落库的新项应并入清单且不重复');
    assert.equal(matched[0].id, 'ins_extra_1');

    const localDraft = page.readDraft();
    assert.ok(localDraft, '本地草稿不应被删除');
    assert.equal(localDraft.orderUpdatedAt, T2, '合并后草稿时间戳同步为服务端最新值');

    if (page._autoPlanTimer) clearTimeout(page._autoPlanTimer);
  } finally {
    api.getOrder = originalGetOrder;
    api.getPrecheckPlan = originalGetPlan;
    cleanup();
  }
});

test('对话框含非加查类写工具（如改判检查项）回执时仍走服务端权威刷新清草稿', async () => {
  installWx();
  const page = loadInspectPage();
  page.data.orderId = 'o_d3';
  let cleared = false;
  let reloaded = false;
  page.clearDraft = () => { cleared = true; };
  page.loadOrder = async () => { reloaded = true; };
  page.ensurePlan = async () => {};
  page.refreshGroupSummaries = () => {};
  await page.onAgentActions({ detail: { results: [{ ok: true, tool: 'update_precheck_item' }] } });
  assert.equal(cleared, true);
  assert.equal(reloaded, true);
  cleanup();
});
