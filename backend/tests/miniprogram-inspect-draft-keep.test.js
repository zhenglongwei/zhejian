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

test('对话框含非加查类写工具（如改判检查项）回执时保留页面未保存草稿，只合并服务端改动字段', async () => {
  installWx();
  const page = loadInspectPage();
  page.data.orderId = 'o_d3';
  page.data.order = {
    liftDone: false,
    inspectionItems: [
      { id: 'i1', name: '正时皮带', result: '', note: '', handling: '', bodyPart: '' },
      { id: 'i2', name: '机油', result: '', note: '', handling: '', bodyPart: '' }
    ]
  };
  let cleared = false;
  let loadOptions = null;
  page.clearDraft = () => { cleared = true; };
  page.data.checklist = [{
    items: [
      { id: 'i1', name: '正时皮带', key: 'kt', result: 'abnormal', note: '店员未保存备注', handling: '', bodyPart: '' },
      { id: 'i2', name: '机油', key: 'ko', result: '', note: '另一项未保存勾选', handling: '', bodyPart: '' }
    ]
  }];
  page.loadOrder = async (orderId, options) => {
    loadOptions = options;
    // 服务端只有 i1 被 AI 改判为 replace/加备注，i2 未变
    page.data.order = {
      liftDone: true,
      inspectionItems: [
        { id: 'i1', name: '正时皮带', result: 'replace', note: 'AI 写入备注', handling: '', bodyPart: '' },
        { id: 'i2', name: '机油', result: '', note: '', handling: '', bodyPart: '' }
      ]
    };
  };
  page.ensurePlan = async () => {};
  page.refreshGroupSummaries = () => {};
  page.syncItemPhotos = () => {};
  page.flushDraft = () => {};
  await page.onAgentActions({ detail: { results: [{ ok: true, tool: 'update_precheck_item' }] } });
  assert.equal(cleared, false, '不能整份清草稿');
  assert.equal(loadOptions.keepLocalDraft, true, '加载后应保留页面草稿');
  const items = page.data.checklist[0].items;
  assert.equal(items[0].result, 'replace', 'AI 真正改动的字段应回写页面');
  assert.equal(items[0].note, 'AI 写入备注');
  assert.equal(items[1].note, '另一项未保存勾选', '页面其它未保存内容原样保留');
  assert.equal(page.data.liftDone, true, 'AI 举升状态变更应回写页面');
  cleanup();
});

test('回归：已上传成功但未点「保存」到工单的照片写入本地草稿，退出重进不丢图', async () => {
  const { store } = installWx();
  const api = require('../../services/api');
  const T0 = '2026-12-25T10:00:00.000Z';
  const baseOrder = {
    id: 'o_photo1', inspectState: 'doing', precheckMode: 'quick', liftDone: false,
    plateNumber: '浙A11111', updatedAt: T0, intakeLocked: false, recordsLocked: false,
    inspectionItems: [], photos: []
  };
  const originalGetOrder = api.getOrder;
  const originalGetPlan = api.getPrecheckPlan;
  api.getOrder = async () => JSON.parse(JSON.stringify(Object.assign({}, baseOrder, {
    plate: '浙A11111', photos: []
  })));
  api.getPrecheckPlan = async () => ({ checks: [], generated: false, canGenerate: true });

  try {
    const page1 = loadInspectPage();
    page1.setData({
      orderId: 'o_photo1', perm: { precheckWrite: true, orderRead: true },
      readOnly: false, recordsLocked: false, intakeLocked: false, precheckCompleted: false,
      order: baseOrder, intake: { plate: '浙A11111' }, plan: { visible: true, generated: false, loading: false }
    });
    // 模拟已上传成功（有 url，本地临时文件已被上传器删除）但尚未保存到工单的照片
    page1.setData({
      photos: [{
        id: 'p_local_1', url: 'https://cdn.example.com/inspect/eng_bay_1.jpg', key: 'inspect/eng_bay_1.jpg',
        previewUrl: 'https://cdn.example.com/inspect/eng_bay_1.jpg', localPath: '',
        stage: 'inspect', itemKey: 'fluid_leak', bodyPart: '发动机舱', caption: '气门室盖渗油',
        hasCaption: true, captionStatus: 'done', uploading: false
      }]
    });
    page1._lastDraftSignature = null;
    page1.flushDraft();
    const storage = require('../../utils/storage');
    const savedDraft = page1.readDraft();
    assert.equal(savedDraft.draftPhotos.length, 1, '已上传照片必须进入本地草稿');

    // 退出重进：服务端 photos 仍为空，本地草稿应把照片补回来
    const page2 = loadInspectPage();
    page2.setData({ orderId: 'o_photo1', perm: { precheckWrite: true, orderRead: true }, plan: { visible: true, generated: false, loading: false } });
    await page2.loadOrder('o_photo1');
    assert.equal(page2.data.photos.length, 1, '重进后已上传但未保存到工单的照片不能丢');
    assert.equal(page2.data.photos[0].url, 'https://cdn.example.com/inspect/eng_bay_1.jpg');
    assert.equal(page2.data.photos[0].bodyPart, '发动机舱');
  } finally {
    api.getOrder = originalGetOrder;
    api.getPrecheckPlan = originalGetPlan;
    cleanup();
  }
});

test('回归：车牌号和车架号失焦立即落盘，重进恢复；即使服务端时间戳变新也不丢本地非空车牌/车架号', async () => {
  const { store } = installWx();
  const api = require('../../services/api');
  const T0 = '2026-12-25T10:00:00.000Z';
  const T1 = '2026-12-25T10:01:00.000Z'; // 服务端时间戳比草稿新（如离开时自动保存推进）
  const serverOrder = {
    id: 'o_plate1', inspectState: 'doing', precheckMode: 'quick', liftDone: false,
    updatedAt: T1, intakeLocked: false, recordsLocked: false, inspectionItems: [], photos: []
  };
  const originalGetOrder = api.getOrder;
  const originalGetPlan = api.getPrecheckPlan;
  const originalUpdateOrder = api.updateOrder;
  api.getOrder = async () => Object.assign({}, serverOrder, {
    plate: '浙A·待登记', vin: '', updatedAt: T1
  });
  api.getPrecheckPlan = async () => ({ checks: [], generated: false, canGenerate: true });
  api.updateOrder = async (id, payload) => Object.assign({}, serverOrder, payload, { updatedAt: T1 });

  try {
    const page1 = loadInspectPage();
    page1.setData({
      orderId: 'o_plate1', perm: { precheckWrite: true, orderRead: true },
      readOnly: false, recordsLocked: false, intakeLocked: false, precheckCompleted: false,
      order: serverOrder, intake: { plate: '', vin: '' }, plan: { visible: true, generated: false, loading: false }
    });
    // 模拟手输车牌和车架号后立即失焦（不走 800ms 异步防抖）
    page1.onFieldInput({ currentTarget: { dataset: { field: 'intake.plate' } }, detail: { value: '浙A66B88' } });
    page1.onFieldInput({ currentTarget: { dataset: { field: 'intake.vin' } }, detail: { value: 'LVSFD49B8PA123456' } });
    page1.onFieldBlur();
    const storage = require('../../utils/storage');
    assert.ok(page1.readDraft(), '失焦时必须同步写入本地缓存（不等防抖）');

    // 把草稿里的 orderUpdatedAt 改成比服务端旧，验证不会因为时间戳差丢失车牌/车架号
    const raw = page1.readDraft();
    raw.orderUpdatedAt = T0;
    storage.set(page1.draftKey(), raw);

    const page2 = loadInspectPage();
    page2.setData({ orderId: 'o_plate1', perm: { precheckWrite: true, orderRead: true }, plan: { visible: true, generated: false, loading: false } });
    await page2.loadOrder('o_plate1');
    assert.equal(page2.data.intake.plate, '浙A66B88', '重进后车牌号必须从本地缓存恢复');
    assert.equal(page2.data.intake.vin, 'LVSFD49B8PA123456', '重进后车架号必须从本地缓存恢复');

    // keepLocalDraft 原地合并场景：本页新改的车牌也不能被服务端旧车牌冲掉
    page2.setData({ 'intake.plate': '浙B99999' });
    await page2.loadOrder('o_plate1', { keepLocalDraft: true });
    assert.equal(page2.data.intake.plate, '浙B99999', 'keepLocalDraft 合并后本页新改车牌不被服务端覆盖');
  } finally {
    api.getOrder = originalGetOrder;
    api.getPrecheckPlan = originalGetPlan;
    api.updateOrder = originalUpdateOrder;
    cleanup();
  }
});

test('回归：页面已卸载时 autoSaveAndPlan 返回仍同步草稿时间戳，不触发销毁页 setData', async () => {
  installWx();
  const api = require('../../services/api');
  const T0 = '2026-12-25T10:00:00.000Z';
  const T1 = '2026-12-25T10:10:00.000Z';
  const baseOrder = {
    id: 'o_unload1', inspectState: 'doing', updatedAt: T0, inspectionItems: [], photos: []
  };
  const originalUpdateOrder = api.updateOrder;
  api.updateOrder = async (id, payload) => Object.assign({}, baseOrder, payload, { updatedAt: T1 });
  try {
    const page = loadInspectPage();
    page.setData({
      orderId: 'o_unload1', order: baseOrder,
      intake: { plate: '浙A12345', mileage: '60000', demand: '怠速抖动' }
    });
    page.flushDraft();
    page._aiUnloaded = true;
    page.setData = () => { throw new Error('setData on unloaded page'); };
    await page.autoSaveAndPlan();
    assert.equal(page.readDraft().orderUpdatedAt, T1, '卸载后草稿时间戳仍须同步为最新服务端 updatedAt');
  } finally {
    api.updateOrder = originalUpdateOrder;
    cleanup();
  }
});

test('回归：跨设备打开 v2 工单，服务器已存油量/里程/仪表照必须恢复；空草稿不得抹掉服务器油量', async () => {
  const { store } = installWx();
  const api = require('../../services/api');
  const storage = require('../../utils/storage');
  const T0 = '2026-12-28T11:28:53.714Z';
  const serverOrder = {
    id: 'o_x1', inspectState: 'doing', precheckMode: 'quick', precheckSchemaVersion: 2, liftDone: false,
    updatedAt: T0, intakeLocked: false, recordsLocked: false, inspectionItems: [],
    plate: '浙A·A98J6', vin: '', brand: '丰田', model: '凯美瑞', mileage: '14,444 km', demand: '冷车抖动',
    fuelLevel: '1/2', fuelType: 'petrol', belongings: '', symptomCondition: '',
    photos: [
      { id: 'ph_odo', url: 'storage://merchant-photos/s_001/photos/odo.jpg', previewUrl: 'https://cdn/odo.jpg', stage: 'intake', evidenceKind: 'odometer', inspectionItemId: '', bodyPart: '', caption: '进店里程表留证' },
      { id: 'ph_fuel', url: 'storage://merchant-photos/s_001/photos/fuel.jpg', previewUrl: 'https://cdn/fuel.jpg', stage: 'intake', evidenceKind: 'fuel_level', inspectionItemId: '', bodyPart: '', caption: '进店油量表留证' },
      { id: 'ph_plate', url: 'storage://merchant-photos/s_001/photos/plate.jpg', previewUrl: 'https://cdn/plate.jpg', stage: 'intake', evidenceKind: 'plate', inspectionItemId: '', bodyPart: '', caption: '车牌留证' }
    ],
    pendingPhotos: []
  };
  const origGetOrder = api.getOrder, origGetPlan = api.getPrecheckPlan, origUpdate = api.updateOrder, origGetVD = api.getVehicleDetection;
  api.getOrder = async () => JSON.parse(JSON.stringify(serverOrder));
  api.getPrecheckPlan = async () => ({ checks: [], generated: false, canGenerate: true });
  api.updateOrder = async (id, payload) => Object.assign({}, serverOrder, payload, { updatedAt: T0 });
  api.getVehicleDetection = async () => ({ session: null });
  try {
    // 场景1：无本地草稿（手机存服务器后，电脑首次打开）
    const page = loadInspectPage();
    page.setData({ orderId: 'o_x1', perm: { precheckWrite: true, orderRead: true }, plan: { visible: true, generated: false, loading: false } });
    await page.loadOrder('o_x1');
    assert.equal(page.data.fuelLevel, '1/2', '无草稿时服务器油量必须恢复');
    assert.equal(page.data.intake.mileage, '14,444 km', '里程恢复');
    assert.equal(page.data.hasOdometerPhoto, true, '里程表留证恢复');
    assert.equal(page.data.hasFuelPhoto, true, '油量表留证恢复');
    assert.deepEqual(page.data.photos.map((p) => p.evidenceKind).sort(), ['fuel_level', 'odometer', 'plate'], '三张证据照恢复');

    // 场景2：电脑端有一份空油量的旧草稿，orderUpdatedAt 比服务器新（或缺失）
    const pageA = loadInspectPage();
    pageA.setData({ orderId: 'o_x1', perm: { precheckWrite: true, orderRead: true }, intake: { plate: '浙A·A98J6', mileage: '14,444 km', demand: '冷车抖动' }, fuelLevel: '', order: serverOrder, plan: { visible: true, generated: false, loading: false } });
    const builtA = pageA.buildChecklist([], false, false, false, 2);
    pageA.setData({ checklist: builtA.checklist, extras: builtA.extras, photos: [] });
    pageA._lastDraftSignature = null;
    pageA.flushDraft();
    const raw = pageA.readDraft();
    if (raw) { raw.orderUpdatedAt = '2026-12-28T12:00:00.000Z'; raw.fuelLevel = ''; storage.set(pageA.draftKey(), raw); }
    const page2 = loadInspectPage();
    page2.setData({ orderId: 'o_x1', perm: { precheckWrite: true, orderRead: true }, plan: { visible: true, generated: false, loading: false } });
    await page2.loadOrder('o_x1');
    assert.equal(page2.data.fuelLevel, '1/2', '空草稿（即使时间戳较新）不得抹掉服务器已有油量');
    assert.equal(page2.data.hasOdometerPhoto, true, '仪表照不受空草稿影响');
    assert.equal(page2.data.hasFuelPhoto, true);
  } finally {
    api.getOrder = origGetOrder; api.getPrecheckPlan = origGetPlan; api.updateOrder = origUpdate; api.getVehicleDetection = origGetVD;
    cleanup();
  }
  assert.ok(true);
});

test('回归：M0 真实视图（同 url 里程/油量照）无缓存恢复，照片格与油量齐全', async () => {
  installWx();
  const api = require('../../services/api');
  const view = {
    id: 'o_a753b011', inspectState: 'doing', precheckSchemaVersion: 2, precheckMode: 'quick', liftDone: false,
    updatedAt: '2026-12-28T11:28:53.714Z', intakeLocked: false, recordsLocked: false, inspectionItems: [],
    plate: '浙A·A98J6', vin: 'LVGBL80E7EG002236', brand: '丰田', model: '雷凌 2014款', modelYear: '2014',
    mileage: '14,444 km', demand: '冷车抖动', fuelLevel: '1/2', fuelType: 'petrol',
    photos: [
      { id: 'p_plate', url: 'storage://merchant-photos/s_001/photos/6', previewUrl: 'https://staging/x6.jpg', stage: 'intake', evidenceKind: 'plate', inspectionItemId: '', bodyPart: '', caption: '车牌' },
      { id: 'p_odo', url: 'storage://merchant-photos/s_001/photos/3', previewUrl: 'https://staging/x3.jpg', stage: 'intake', evidenceKind: 'odometer', inspectionItemId: '', bodyPart: '', caption: '里程表' },
      { id: 'p_fuel', url: 'storage://merchant-photos/s_001/photos/3', previewUrl: 'https://staging/x3.jpg', stage: 'intake', evidenceKind: 'fuel_level', inspectionItemId: '', bodyPart: '', caption: '油量表' },
      { id: 'p_insp', url: 'storage://merchant-photos/s_001/photos/2', previewUrl: 'https://staging/x2.jpg', stage: 'inspect', evidenceKind: '', inspectionItemId: 'i_x', bodyPart: '', caption: '' },
      { id: 'p_bel', url: 'storage://merchant-photos/s_001/photos/9', previewUrl: 'https://staging/x9.jpg', stage: 'intake', evidenceKind: 'belongings', inspectionItemId: '', bodyPart: '', caption: '随车物品' }
    ],
    pendingPhotos: []
  };
  const oG = api.getOrder, oP = api.getPrecheckPlan, oU = api.updateOrder, oV = api.getVehicleDetection;
  api.getOrder = async () => JSON.parse(JSON.stringify(view));
  api.getPrecheckPlan = async () => ({ checks: [], generated: false, canGenerate: true });
  api.updateOrder = async (id, p) => Object.assign({}, view, p);
  api.getVehicleDetection = async () => ({ session: null });
  try {
    const page = loadInspectPage();
    page.setData({ orderId: 'o_a753b011', perm: { precheckWrite: true, orderRead: true }, plan: { visible: true, generated: false, loading: false } });
    await page.loadOrder('o_a753b011');
    assert.equal(page.data.fuelLevel, '1/2');
    assert.equal(page.data.photos.length, 5);
    assert.ok(page.data.plateSlot, '车牌照片格恢复');
    assert.ok(page.data.mileageSlot, '里程表照片格恢复');
    assert.ok(page.data.fuelSlot, '油量表照片格恢复');
    assert.equal(page.data.hasOdometerPhoto, true);
    assert.equal(page.data.hasFuelPhoto, true);
  } finally { api.getOrder=oG; api.getPrecheckPlan=oP; api.updateOrder=oU; api.getVehicleDetection=oV; cleanup(); }
});

test('回归：下一步/存草稿落库成功后必须清掉本地缓存，重进以服务器数据为准', async () => {
  installWx();
  const api = require('../../services/api');
  const T0 = '2026-12-28T11:00:00.000Z';
  const T1 = '2026-12-28T11:28:53.714Z';
  const serverOrder = {
    id: 'o_clr', inspectState: 'doing', precheckSchemaVersion: 2, precheckMode: 'quick', liftDone: false,
    updatedAt: T1, intakeLocked: false, recordsLocked: false, inspectionItems: [],
    plate: '浙A·A98J6', mileage: '14,444 km', demand: '冷车抖动', fuelLevel: '1/2', fuelType: 'petrol',
    photos: [{ id: 'ph_odo', url: 'storage://x/odo.jpg', previewUrl: 'https://cdn/odo.jpg', stage: 'intake', evidenceKind: 'odometer', inspectionItemId: '', bodyPart: '', caption: '进店里程表留证' }],
    pendingPhotos: []
  };
  const origGetOrder = api.getOrder, origUpdate = api.updateOrder, origGetPlan = api.getPrecheckPlan, origGetVD = api.getVehicleDetection;
  api.getOrder = async () => JSON.parse(JSON.stringify(serverOrder));
  api.updateOrder = async (id, payload) => Object.assign({}, serverOrder, payload, { updatedAt: T1 });
  api.getPrecheckPlan = async () => ({ checks: [], generated: false, canGenerate: true });
  api.getVehicleDetection = async () => ({ session: null });
  try {
    const page = loadInspectPage();
    page.setData({
      orderId: 'o_clr', perm: { precheckWrite: true, orderRead: true },
      readOnly: false, recordsLocked: false, intakeLocked: false, precheckCompleted: false,
      order: Object.assign({}, serverOrder, { updatedAt: T0 }),
      intake: { plate: '浙A·A98J6', mileage: '14,444 km', demand: '冷车抖动' }, fuelLevel: '1/2',
      isVehicleSchemaV2: true, precheckSchemaVersion: 2, plan: { visible: true, generated: false, loading: false }
    });
    const built = page.buildChecklist([], false, false, false, 2);
    page.setData({ checklist: built.checklist, extras: built.extras, photos: [{ id: 'ph_odo', url: 'storage://x/odo.jpg', previewUrl: 'https://cdn/odo.jpg', stage: 'intake', evidenceKind: 'odometer', uploading: false, uploadError: false }] });
    page.waitUploads = async () => {};
    page.hasIntakeDraftContent = () => true;
    page.ensurePlan = () => {};
    page._lastDraftSignature = null;
    page.flushDraft();
    assert.ok(page.readDraft(), '落库前本地有缓存');
    await page.persistStepDraft();
    assert.equal(page.readDraft(), null, '下一步/存草稿落库成功后本地缓存必须清掉');
    const page2 = loadInspectPage();
    page2.setData({ orderId: 'o_clr', perm: { precheckWrite: true, orderRead: true }, plan: { visible: true, generated: false, loading: false } });
    await page2.loadOrder('o_clr');
    assert.equal(page2.data.fuelLevel, '1/2', '重进油量来自服务器');
    assert.equal(page2.data.hasOdometerPhoto, true, '重进里程表留证来自服务器');
  } finally {
    api.getOrder = origGetOrder; api.updateOrder = origUpdate; api.getPrecheckPlan = origGetPlan; api.getVehicleDetection = origGetVD;
    cleanup();
  }
});

test('端到端：手机填照片+油量→下一步落库清缓存→另一设备全新加载，照片与油量完整恢复', async () => {
  installWx();
  const api = require('../../services/api');
  // 内存假服务器：updateOrder 写入、getOrder 读出，模拟真实往返
  const store = {
    id: 'o_e2e', inspectState: 'doing', precheckSchemaVersion: 2, precheckMode: 'quick', liftDone: false,
    updatedAt: '2026-12-28T11:00:00.000Z', intakeLocked: false, recordsLocked: false, inspectionItems: [],
    plate: '浙A·待登记', vin: '', brand: '', model: '', mileage: '', demand: '', fuelLevel: '', fuelType: 'petrol',
    photos: [], pendingPhotos: []
  };
  let seq = 0;
  const origGetOrder = api.getOrder, origUpdate = api.updateOrder, origGetPlan = api.getPrecheckPlan, origGetVD = api.getVehicleDetection;
  api.getOrder = async () => {
    const v = JSON.parse(JSON.stringify(store));
    v.mileage = v.mileage ? Number(String(v.mileage).replace(/[^\d]/g, '')).toLocaleString('en-US') + ' km' : '';
    return v;
  };
  api.updateOrder = async (id, payload) => {
    if (payload.draft === true) {
      ['plate', 'vin', 'brand', 'model', 'modelYear', 'mileage', 'demand'].forEach((k) => { if (payload[k] !== undefined) store[k] = payload[k]; });
    } else {
      if (payload.fuelLevel !== undefined) store.fuelLevel = payload.fuelLevel;
      if (Array.isArray(payload.photos)) {
        store.photos = payload.photos.filter((p) => p.url).map((p) => Object.assign({ id: 'ph_' + (++seq), previewUrl: 'https://cdn/' + seq + '.jpg', inspectionItemId: '' }, p));
      }
    }
    store.updatedAt = '2026-12-28T11:30:00.000Z';
    return JSON.parse(JSON.stringify(store));
  };
  api.getPrecheckPlan = async () => ({ checks: [], generated: false, canGenerate: true });
  api.getVehicleDetection = async () => ({ session: null });
  try {
    // 设备A（手机）：填写并上传照片
    const phone = loadInspectPage();
    phone.setData({
      orderId: 'o_e2e', perm: { precheckWrite: true, orderRead: true }, readOnly: false, recordsLocked: false,
      intakeLocked: false, precheckCompleted: false, order: JSON.parse(JSON.stringify(store)),
      intake: { plate: '浙A·A98J6', vin: 'LVGBL80E7EG002236', brand: '丰田', model: '雷凌', mileage: '14444', demand: '冷车抖动' },
      fuelLevel: '1/2', isVehicleSchemaV2: true, precheckSchemaVersion: 2, plan: { visible: true, generated: false, loading: false }
    });
    const built = phone.buildChecklist([], false, false, false, 2);
    phone.setData({
      checklist: built.checklist, extras: built.extras,
      photos: [
        { id: 'l1', url: 'storage://x/odo.jpg', previewUrl: 'wxfile://odo', stage: 'intake', evidenceKind: 'odometer', uploading: false, uploadError: false, isNew: true },
        { id: 'l2', url: 'storage://x/fuel.jpg', previewUrl: 'wxfile://fuel', stage: 'intake', evidenceKind: 'fuel_level', uploading: false, uploadError: false, isNew: true },
        { id: 'l3', url: 'storage://x/plate.jpg', previewUrl: 'wxfile://plate', stage: 'intake', evidenceKind: 'plate', uploading: false, uploadError: false, isNew: true }
      ]
    });
    phone.waitUploads = async () => {};
    phone.hasIntakeDraftContent = () => true;
    phone.ensurePlan = () => {};
    // 点「下一步」：落库 + 清缓存
    await phone.persistStepDraft();
    assert.equal(phone.readDraft(), null, '落库后缓存清空');
    assert.equal(store.fuelLevel, '1/2', '油量已写服务器');
    assert.equal(store.photos.length, 3, '三张照片已写服务器');

    // 设备B（电脑）：全新、无本地缓存，加载同一单
    const pc = loadInspectPage();
    pc.setData({ orderId: 'o_e2e', perm: { precheckWrite: true, orderRead: true }, plan: { visible: true, generated: false, loading: false } });
    await pc.loadOrder('o_e2e');
    assert.equal(pc.data.fuelLevel, '1/2', '电脑端油量恢复');
    assert.equal(pc.data.intake.mileage, '14,444 km', '电脑端里程恢复');
    assert.ok(pc.data.plateSlot && pc.data.mileageSlot && pc.data.fuelSlot, '电脑端三个照片格恢复');
    assert.equal(pc.data.hasOdometerPhoto, true);
    assert.equal(pc.data.hasFuelPhoto, true);
  } finally {
    api.getOrder = origGetOrder; api.updateOrder = origUpdate; api.getPrecheckPlan = origGetPlan; api.getVehicleDetection = origGetVD;
    cleanup();
  }
});

test('环检随车物品：连续勾选多个物品与「贵重物品已带走」时用分号隔开，不会读成所有物品均已带走', () => {
  installWx();
  try {
    const page = loadInspectPage();
    page.schedulePersistDraft = () => {};
    const tap = (index) => page.toggleBelonging({ currentTarget: { dataset: { index } } });
    for (let i = 0; i < 6; i += 1) tap(i);
    assert.equal(page.data.belongings, '随车工具、备胎、三角警示牌、灭火器、儿童座椅；贵重物品已带走');
    const restored = page.belongingOptionsFromText(page.data.belongings);
    assert.deepEqual(restored.filter((o) => o.selected).map((o) => o.label),
      ['随车工具', '备胎', '三角警示牌', '灭火器', '儿童座椅', '贵重物品已带走'], '重进页面能还原全部勾选');
    tap(5);
    assert.equal(page.data.belongings, '随车工具、备胎、三角警示牌、灭火器、儿童座椅');
    for (let i = 0; i < 5; i += 1) tap(i);
    assert.equal(page.data.belongings, '');
    tap(5);
    assert.equal(page.data.belongings, '贵重物品已带走', '只选贵重物品已带走时没有多余分隔符');
  } finally {
    cleanup();
  }
});
