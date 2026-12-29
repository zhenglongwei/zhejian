const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const api = require(path.join(ROOT, 'services/api'));
const { intakeSchema, inspectionSchema } = require('../src/schemas/order');
const { ringChecklistItems, VEHICLE_RING_ITEM_KEYS } = require('../../constants/vehicle-precheck');

function installWx(extra = {}) {
  const calls = { toasts: [], modals: [], navigations: [] };
  const store = Object.create(null);
  global.wx = Object.assign({
    showToast(options) { calls.toasts.push(options); },
    pageScrollTo() {},
    showModal(options) { calls.modals.push(options); },
    showActionSheet(options) { calls.sheets = calls.sheets || []; calls.sheets.push(options); },
    navigateTo(options) { calls.navigations.push(options); },
    chooseMedia(options) { calls.chooseMedia = options; },
    getStorageSync(key) { return store[key] === undefined ? '' : store[key]; },
    setStorageSync(key, value) { store[key] = value; },
    removeStorageSync(key) { delete store[key]; },
    createSelectorQuery() {
      const query = {
        in() { return this; },
        select() { return this; },
        selectAll() { return this; },
        boundingClientRect() { return this; },
        scrollOffset() { return this; },
        selectViewport() { return this; },
        exec(callback) { callback([{ top: 0, height: 40 }, { scrollTop: 0 }]); }
      };
      return query;
    }
  }, extra);
  global.wx._calls = calls;
  global.wx._store = store;
  return calls;
}

function loadPage(relFile = 'pages/inspect/index.js') {
  let definition;
  global.Page = (config) => { definition = config; };
  global.getApp = () => ({ globalData: { user: { id: 'u1', roles: ['owner'] }, store: { id: 's1' }, authMode: 'mock' } });
  const file = path.join(ROOT, relFile);
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    Object.keys(patch || {}).forEach((key) => {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      let target = this.data;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (target[parts[i]] === undefined || target[parts[i]] === null) target[parts[i]] = {};
        target = target[parts[i]];
      }
      target[parts[parts.length - 1]] = patch[key];
    });
    if (callback) callback();
  };
  page.schedulePersistDraft = function () {};
  page.syncAgentScene = function () {};
  page.flushDraft = function () {};
  page._vehicleDetectTimer = null;
  return page;
}

function setupV2Page() {
  installWx();
  const page = loadPage();
  const built = page.buildChecklist([], false, false, false, 2);
  page.setData({
    orderId: 'o_v2',
    isVehicleSchemaV2: true,
    precheckSchemaVersion: 2,
    v2Step: 1,
    activeWorkspace: 'intake',
    checklist: built.checklist,
    extras: built.extras,
    extrasMeta: built.extrasMeta,
    photos: [],
    liftDone: false,
    fuelType: 'petrol',
    fuelTypeLabel: '汽油',
    fuelLevel: '',
    intake: {
      plate: '浙A12345', vin: '', brand: '丰田', model: '凯美瑞', modelYear: '2022',
      engineModel: 'M20C', chassisCode: '', displacement: '2.0L', gearbox: 'CVT',
      mileage: '80000', demand: '冷车抖动', ownerName: '', ownerPhone: ''
    },
    order: { expectedDeliveryAt: null },
    intakeLocked: false,
    recordsLocked: false,
    readOnly: false,
    precheckCompleted: false
  });
  page.refreshGroupSummaries();
  // 翻页落库（persistStepDraft）走 mock：导航用例不打真实网络，同时保留真实落库逻辑供契约校验
  page._updateCalls = [];
  page.waitUploads = async function () {};
  page.hasIntakeDraftContent = function () { return true; };
  page.applySavedOrder = function () {};
  page.ensurePlan = function () {};
  api.updateOrder = async function (orderId, payload) {
    page._updateCalls.push({ orderId, payload });
    return Object.assign({ id: orderId, updatedAt: '2026-12-28T00:00:00.000Z' }, payload);
  };
  return page;
}

function mockSession(overrides = {}) {
  return {
    id: 'aj_s1', status: 'pending', mode: 'fault', analysis: '从冷车抖动出发，优先排查点火与进气系统，再结合里程检查机脚胶。', summary: '凯美瑞冷车抖动定向',
    facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞', mileage: 80000, demand: '冷车抖动' },
    review: { applied: true, label: '异模型交叉复核已完成' },
    deepSuggestions: [
      { key: 'deep1', name: '缸内内窥镜观察', part: '气缸', method: 'instrument', methodLabel: '仪器检测', guideText: '内窥镜经火花塞孔观察缸壁', purpose: '评估积碳与拉缸风险', estimatedTime: '30分钟' }
    ],
    items: [
      { key: 'vp_k1', name: '点火线圈外观与插头', part: '点火线圈', group: 'engine_bay', groupName: '机舱检查', method: 'visual', methodLabel: '目视', angle: 'safety', angleLabel: '安全', guideText: '目视胶套有无裂纹与漏电痕迹', purpose: '排除缺火抖动', reason: '冷车抖动指向点火', core: true, selected: true },
      { key: 'vp_k2', name: '下摆臂衬套举升外观', part: '下摆臂衬套', group: 'lift', groupName: '举升底盘', method: 'lift', methodLabel: '举升检查', angle: 'life', angleLabel: '寿命', guideText: '举升后目视胶套有无开裂', reason: '8万公里橡胶件老化高发', core: false, selected: true }
    ],
    ...overrides
  };
}

test('三页 WXML 契约：步骤条、三页按钮、无“环车接车”字样、无“更多车辆信息”折叠，绑定方法均存在', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.ok(!wxml.includes('环车接车'), '页面源码不再出现生造词“环车接车”');
  assert.match(wxml, /bindtap="goV2Step"/);
  assert.match(wxml, /bindtap="nextFromStep1"/);
  assert.match(wxml, /bindtap="nextFromStep2"/);
  assert.match(wxml, /bindtap="adoptVehicleSession"/);
  assert.match(wxml, /bindtap="manualGenerateVehicleDetection"/);
  assert.match(wxml, /bindtap="addFreeDeepSuggestion"/);
  assert.match(wxml, /bindtap="chargeDeepSuggestion"/);
  assert.match(wxml, /bindtap="markRingAllNormal"/);
  assert.match(wxml, /data-kind="dashboard"/);
  assert.match(wxml, /(bindtap|catchtap)="toggleVehicleItemRequired"/);

  // 第 1 页 v2 块：车牌/VIN/里程/油量电量均为「拍照格 + 手填框」双通道；里程/油量共用一张仪表照；症状描述排最后
  const v2FormStart = wxml.indexOf('第 1 页：车牌 / 车架号 / 里程 / 油量电量均为');
  const v2FormEnd = wxml.indexOf('第 2 页：环检留证');
  assert.ok(v2FormStart > 0 && v2FormEnd > v2FormStart);
  const v2FormSlice = wxml.slice(v2FormStart, v2FormEnd);
  assert.ok(!v2FormSlice.includes('更多车辆信息') && !v2FormSlice.includes('toggleIntakeVehicleMore'));
  assert.ok(!v2FormSlice.includes('chooseFuelType') && !v2FormSlice.includes('fuelTypeOptions'), '第 1 页不再出现能源类型手选 chips');
  assert.ok(v2FormSlice.includes('data-field="intake.mileage"') && v2FormSlice.includes('data-field="fuelLevel"'), '里程/油量电量各有手工输入框，识别后可编辑');
  assert.ok(!v2FormSlice.includes('data-kind="odometer"') && !v2FormSlice.includes('data-kind="fuel_level"'), '仪表拍照不拆三个按钮');
  assert.ok(!v2FormSlice.includes('v2-photo-checks') && !v2FormSlice.includes('v2-evidence-card--pending'), '第 1 页不再展示双勾状态与橙色警示框');
  assert.ok(v2FormSlice.includes('id="field-v2-evidence"'), '仪表留证定位锚点保留');
  assert.ok(v2FormSlice.includes('data-slot="mileage"') && v2FormSlice.includes('data-slot="fuel"'), '里程格按里程表、油表格按油量表留证；同屏照读出两项时升级为仪表照抵两项');
  assert.ok(!v2FormSlice.includes('里程和油量在同一屏时拍一张就够'), '仪表组不再保留说明性长句');
  assert.ok(v2FormSlice.includes('data-slot="plate"') && v2FormSlice.includes('data-slot="vin"') && v2FormSlice.includes('v2-pf-slot'), '车牌/VIN 用独立拍照格 + 手填框，拍照即识别回填');
  assert.ok(!v2FormSlice.includes('v2-scan-icon') && !v2FormSlice.includes('scan-action--link'), '不再用内嵌相机图标/悬空文字链');
  assert.ok(v2FormSlice.includes('v2-three-grid') && !v2FormSlice.includes('bindtap="decodeVinModel"'), '品牌/车型/年款一行三等分，VIN 自动解析不放多余按钮');
  assert.ok(v2FormSlice.includes('intake.engineModel') && v2FormSlice.includes('intake.displacement') && v2FormSlice.includes('intake.gearbox') && v2FormSlice.includes('intake.chassisCode'), '发动机/排量/变速箱/底盘代号直接展示在登记页（VIN 自动带出可改），不藏折叠');
  assert.ok(wxml.includes('去确认外观、玻璃与仪表灯') && !wxml.includes('去确认外观留证与仪表双照'), '第 1 步底部副标题不再残留仪表双照字样');
  assert.ok(v2FormSlice.lastIndexOf('id="field-intake-demand"') > v2FormSlice.lastIndexOf('data-field="fuelLevel"'), '症状描述（车主诉求）排在全部车辆信息登记完之后');

  // 项目文案规则：功能已由样式/交互体现的说明性文案一律删除
  assert.ok(!wxml.includes('是否收费由门店定') && !wxml.includes('都必须先取得车主授权') && !wxml.includes('常规预检免费')
    && !wxml.includes('完成后返回工单') && !wxml.includes('勾选后点采用才写入') && !wxml.includes('通常需 30–90 秒'),
    'AI 页冗余说明文案已删除，改由样式/交互引导');
  assert.ok(wxml.includes('id="v2-vehicle-checklist"'), '正式车辆清单有采纳后定位锚点');
  assert.ok(wxml.includes('{{meterEvidenceText}}'), '仪表留证提示用精确文案字段');

  const page = setupV2Page();
  ['goV2Step', 'goStep1', 'goStep2', 'goStep3', 'nextFromStep1', 'nextFromStep2', 'enterVehicleStep3',
    'switchWorkspace', 'adoptVehicleSession', 'manualGenerateVehicleDetection', 'chooseFuelType',
    'toggleVehicleCandidateSelect', 'toggleVehicleCandidateCore', 'rejectVehicleSession', 'markRingAllNormal',
    'addFreeDeepSuggestion', 'chargeDeepSuggestion',
    'toggleVehicleItemRequired', 'removeVehiclePlanItem', 'addIntakeEvidencePhoto',
    'onFieldPhotoTap', 'captureFieldPhoto', 'previewSlotPhotos', 'ingestVehiclePhoto'].forEach((name) => {
    assert.equal(typeof page[name], 'function', `${name} 必须在 Page 实例上存在`);
  });
});

test('v1 buildChecklist 保持 40 项不变；v2 只有一个环检留证组（3 项）+ 4 个空车辆组（step=3）', () => {
  const page = loadPage();
  const v1 = page.buildChecklist([], false, false, false);
  assert.equal(v1.checklist.reduce((sum, g) => sum + g.items.length, 0), 40);
  assert.equal(v1.checklist.some((g) => g.workspace), false);

  const v2 = page.buildChecklist([], false, false, false, 2);
  assert.equal(v2.checklist.reduce((sum, g) => sum + g.items.length, 0), 3, '环检固定 3 项，删掉车门开合固定项');
  assert.equal(v2.checklist.filter((g) => g.isRingGroup).length, 1, '环检只合成一张卡，不拆环车/舱内两块');
  assert.equal(v2.checklist[0].group, 'ring_evidence');
  assert.equal(v2.checklist[0].step, 2);
  assert.deepEqual(v2.checklist[0].items.map((it) => it.checklistKey), ['body_parts', 'glass_damage', 'fault_light']);
  assert.deepEqual(v2.checklist.filter((g) => g.workspace === 'vehicle').map((g) => g.group), ['engine_bay', 'cabin', 'road', 'lift']);
  assert.ok(v2.checklist.filter((g) => g.workspace === 'vehicle').every((g) => g.step === 3));
});

test('第 3 页前置校验：能源类型 unknown 不拦（交给 AI 推断并回写），缺诉求时退回第 1 页且不调用 AI', async () => {
  const page = setupV2Page();
  let genCalls = 0;
  const origGen = api.generateVehicleDetection;
  api.generateVehicleDetection = async () => { genCalls += 1; return mockSession({ facts: { fuelType: 'phev', fuelTypeLabel: '插混', brand: '丰田', model: '凯美瑞', mileage: 80000, demand: '冷车抖动' } }); };
  try {
    page.setData({ fuelType: 'unknown', fuelTypeLabel: '未确认' });
    await page.goStep3();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(page.data.v2Step, 3, '能源未确认不再拦进第 3 页');
    assert.equal(genCalls, 1);
    assert.equal(page.data.fuelType, 'phev', 'AI 推断出的能源类型自动回填到页面，用于展示与重跑比较');
    assert.equal(page.data.fuelTypeLabel, '插混/增程（有外接充电口）');

    // 回到第 1 页清空诉求，再去第 3 页：必须拦截且不新增请求
    page.setData({ 'intake.demand': '   ' });
    await page.goStep3();
    assert.equal(page.data.v2Step, 1);
    assert.equal(genCalls, 1);

    // 完整信息进入第 3 页：首次触发一次模型，等待结果期间 vehicleGenerating=true（结果未出前页面为等待态）
    page.setData({ fuelType: 'petrol', 'intake.demand': '冷车抖动' });
    let resolveGen;
    api.generateVehicleDetection = async () => { genCalls += 1; return new Promise((resolve) => { resolveGen = resolve; }); };
    const p = page.nextFromStep2();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(page.data.v2Step, 3);
    assert.equal(page.data.vehicleGenerating, true, '进入第 3 页先处于等待态，结果出来后再加载视图');
    resolveGen(mockSession());
    await p;
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(page.data.vehicleGenerating, false);
    assert.equal(page.data.vehicleSession.mode, 'fault');
    assert.match(page.data.vehicleSession.analysis, /冷车抖动/);
    assert.equal(page.data.vehicleCandidates.length, 2);
    assert.equal(page.data.vehicleDeepList.length, 1);
    assert.equal(genCalls, 2, '补全信息后再次进入第 3 页触发第 2 次模型生成');
  } finally {
    api.generateVehicleDetection = origGen;
  }
});

test('重跑规则：打字过程绝不自动触发；进第 3 页时里程差 200 或改油量不重跑，≥10%/诉求/能源/环检异常变化才重跑', async () => {
  const page = setupV2Page();
  const genPayloads = [];
  const origGen = api.generateVehicleDetection;
  api.generateVehicleDetection = async (orderId, payload) => {
    genPayloads.push(payload);
    return mockSession({
      id: 'aj_' + genPayloads.length,
      facts: Object.assign({}, payload.facts, { mileage: 80000 })
    });
  };
  try {
    // 打字输入本身（等 120ms）绝不触发模型
    page.onFieldInput({ currentTarget: { dataset: { field: 'intake.mileage' } }, detail: { value: '80050' } });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(genPayloads.length, 0, '打字过程不触发模型请求');

    // 首次进第 3 页：触发 1 次
    await page.enterVehicleStep3();
    assert.equal(genPayloads.length, 1);

    // 回第 1 页把里程改小（80000 → 80150）并改油量，再回第 3 页：不重跑
    page.setData({ 'intake.mileage': '80150', fuelLevel: '三分之一箱' });
    page.goStep1();
    await page.goStep3();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(genPayloads.length, 1, '里程差 150 km 与改油量都不触发重跑');

    // 里程涨超过 10%（当前 80050 → 89000）：重跑，且携带最新里程
    page.setData({ 'intake.mileage': '89000' });
    page.goStep1();
    await page.goStep3();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(genPayloads.length, 2, '里程变化 ≥10% 触发重跑');
    assert.equal(genPayloads[1].facts.mileage, '89000', '重跑时传给模型的是最新里程');

    // 只改诉求文字：重跑
    page.setData({ 'intake.demand': '高速刹车抖动' });
    page.goStep1();
    await page.goStep3();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(genPayloads.length, 3, '诉求变化触发重跑');
  } finally {
    api.generateVehicleDetection = origGen;
  }
});

test('翻页前先落库（A 口径）：下一步先 updateOrder 草稿落库、成功才切页；落库失败停留当前页并提示重试', async () => {
  const page = setupV2Page();
  // 仪表留证已拍齐（同屏照），排除第 1 页留证拦截，专测落库口径
  page.setData({ photos: [{ id: 'pd', url: 'u.jpg', uploading: false, uploadError: false, stage: 'intake', evidenceKind: 'dashboard' }] });
  const origUpdate = api.updateOrder;
  const origGen = api.generateVehicleDetection;
  api.generateVehicleDetection = async () => mockSession();
  try {
    // 第 1 -> 2 页：先落库（接车资料带 draft:true，不改工单状态），成功后才切页
    page._updateCalls.length = 0;
    page.nextFromStep1();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(page._updateCalls.length >= 1, '翻页前调用 updateOrder 落库');
    assert.ok(page._updateCalls.some((c) => c.payload && c.payload.draft === true), '接车资料按草稿口径落库');
    assert.equal(page.data.v2Step, 2, '落库成功后才切到第 2 页');

    // 第 2 -> 3 页：同样先落库再切页
    page._updateCalls.length = 0;
    const entered = await page.nextFromStep2();
    assert.ok(page._updateCalls.length >= 1, '进 AI 检测页前也先落库');
    assert.equal(entered, true);
    assert.equal(page.data.v2Step, 3);

    // 第 1 -> 2 页落库失败：停留第 1 页，不切页，给重试提示
    page.goStep1();
    api.updateOrder = async () => { throw new Error('网络异常'); };
    page.nextFromStep1();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(page.data.v2Step, 1, '落库失败停留第 1 页，不进下一页');
    assert.ok(wx._calls.toasts.some((t) => /保存失败/.test(t.title || '')), '失败给出重试提示');

    // 第 2 -> 3 页落库失败：停留第 2 页
    api.updateOrder = origUpdate;
    page.nextFromStep1();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(page.data.v2Step, 2);
    api.updateOrder = async () => { throw new Error('网络异常'); };
    const ok = await page.nextFromStep2();
    assert.equal(ok, false);
    assert.equal(page.data.v2Step, 2, '进第 3 页落库失败停留第 2 页');
  } finally {
    api.updateOrder = origUpdate;
    api.generateVehicleDetection = origGen;
  }
});

test('AI 页留证文案精确到缺哪张；采纳后正式清单仍在；步骤条可直接回看 AI 页不重跑', async () => {
  const page = setupV2Page();
  // 只拍里程表，油量未拍但交叉识别填了油量文字：精确提示油量表未拍，而非笼统“仪表照片未拍”
  page.setData({ photos: [{ id: 'pm', url: 'u.jpg', uploading: false, uploadError: false, stage: 'intake', evidenceKind: 'odometer' }], fuelLevel: '半箱油' });
  page.refreshGroupSummaries();
  assert.equal(page.data.meterEvidenceText, '油量表未拍（必拍）');
  // 一张同屏仪表照抵两张：不再提示未拍
  page.setData({ photos: [{ id: 'pd', url: 'u.jpg', uploading: false, uploadError: false, stage: 'intake', evidenceKind: 'dashboard' }] });
  page.refreshGroupSummaries();
  assert.equal(page.data.meterEvidenceText, '仪表照片已留证');

  // 采纳后正式清单数据仍在（vehicleItemCount>0），候选清空
  const session = mockSession();
  page.applyVehicleSession(session);
  const origAdopt = api.adoptVehicleDetection;
  api.adoptVehicleDetection = async () => ({ adoptedCount: 2, deletedCount: 0, session: { ...session, status: 'accepted', items: session.items.map((it) => ({ ...it, result: '', handling: '' })) } });
  page.saveAll = async () => ({});
  try { await page.adoptVehicleSession(); } finally { api.adoptVehicleDetection = origAdopt; }
  assert.ok(page.data.vehicleItemCount > 0, '采纳后正式车辆清单仍在页面数据中，不会消失');
  assert.equal(page.data.vehicleCandidates.length, 0);

  // 步骤条直接回看 AI 页：已有结果时即时切页，不触发落库/重跑
  page.setData({ v2Step: 1 });
  page._updateCalls.length = 0;
  let genCalls = 0;
  const origGen = api.generateVehicleDetection;
  api.generateVehicleDetection = async () => { genCalls += 1; return mockSession(); };
  try {
    page.goV2Step({ currentTarget: { dataset: { step: 3 } } });
    assert.equal(page.data.v2Step, 3, '步骤条点 AI 检测直接回看');
    assert.equal(page._updateCalls.length, 0, '回看不重复落库');
    assert.equal(genCalls, 0, '回看不重跑模型');
  } finally { api.generateVehicleDetection = origGen; }
});

test('adoptVehicleSession 只写勾选选中项、保留环检本地勾选、举升项不可设核心；载荷通过后端 Zod', async () => {
  const page = setupV2Page();
  const ringFirstGi = page.data.checklist.findIndex((g) => g.isRingGroup);
  page.setData({
    [`checklist[${ringFirstGi}].items[0].result`]: 'abnormal',
    [`checklist[${ringFirstGi}].items[0].handling`]: 'now',
    [`checklist[${ringFirstGi}].items[0].bodyPart`]: '右前翼子板',
    [`checklist[${ringFirstGi}].items[0].note`]: '约8cm划痕'
  });

  const session = mockSession();
  page.applyVehicleSession(session);
  // 取消勾选第 2 项，只采用第 1 项；同时把第 1 项 core 切掉再测 coreKeys
  page.toggleVehicleCandidateSelect({ currentTarget: { dataset: { key: 'vp_k2' } } });
  assert.equal(page.data.vehicleCandidateSelectedCount, 1);
  page.toggleVehicleCandidateCore({ currentTarget: { dataset: { key: 'vp_k1' } } });
  assert.equal(page.data.vehicleCandidates[0].core, false);
  page.toggleVehicleCandidateCore({ currentTarget: { dataset: { key: 'vp_k2' } } });
  assert.equal(page.data.vehicleSession.items[1].core, false, '举升项禁止设为必查核心');

  let adoptCall = null;
  const origAdopt = api.adoptVehicleDetection;
  const origGen = api.generatePrecheckPlan;
  api.adoptVehicleDetection = async (orderId, payload) => {
    adoptCall = { orderId, payload };
    return {
      adoptedCount: 1, deletedCount: 0,
      session: {
        ...session, status: 'accepted',
        items: session.items.slice(0, 1).map((it) => ({ ...it, core: false, planRequired: false, planGuide: it.guideText, planReason: it.reason, result: '', handling: '' }))
      }
    };
  };
  api.generatePrecheckPlan = async () => { throw new Error('v2 不应调用旧清单计划'); };
  page.saveAll = async () => ({});

  try {
    await page.adoptVehicleSession();
  } finally {
    api.adoptVehicleDetection = origAdopt;
    api.generatePrecheckPlan = origGen;
  }

  assert.ok(adoptCall);
  assert.deepEqual(adoptCall.payload.items.map((i) => i.key), ['vp_k1']);
  assert.deepEqual(adoptCall.payload.coreKeys, []);

  const ringFirst = page.data.checklist.find((g) => g.isRingGroup).items[0];
  assert.equal(ringFirst.result, 'abnormal', '采用 AI 清单不能覆盖环检本地已选结果');
  assert.equal(ringFirst.note, '约8cm划痕');

  const adoptedItems = page.data.checklist.filter((g) => g.workspace === 'vehicle').flatMap((g) => g.items);
  assert.equal(adoptedItems.length, 1);
  assert.equal(adoptedItems[0].planRequired, false);
  assert.equal(page.data.vehicleCandidates.length, 0, '全部候选已采用后不重复出现在待采用列表');

  const itemsPayload = page.inspectionItemsPayload();
  const intakePayload = page.intakePayload();
  assert.doesNotThrow(() => inspectionSchema.parse({
    items: itemsPayload, photos: [], fuelLevel: page.data.fuelLevel, liftDone: false, precheckMode: 'quick'
  }));
  assert.doesNotThrow(() => intakeSchema.parse({ ...intakePayload, draft: true }));
});

test('非拆件深度诊断：免费直接调 adopt appendOnly 加入且不清理原有正式项；收费写范围缓存并跳报价，报价只预填范围不预填金额', async () => {
  const page = setupV2Page();
  const session = mockSession({ items: [] });
  page.applyVehicleSession(session);
  // 预置一项已采用正式项，确认免费加深度诊断后仍存在
  const existing = { id: 'ii_1', name: '点火线圈外观与插头', checklistKey: 'vp_k1', planSource: 'ai_vehicle', planRequired: true, result: 'normal' };
  let adoptPayload = null;
  const origAdopt = api.adoptVehicleDetection;
  const origGetOrder = api.getOrder;
  api.adoptVehicleDetection = async (orderId, payload) => {
    adoptPayload = payload;
    return { adoptedCount: 1, deletedCount: 0, session: { ...session, status: 'accepted', items: [] } };
  };
  api.getOrder = async () => ({
    id: 'o_v2',
    inspectionItems: [existing, {
      id: 'ii_2', name: '缸内内窥镜观察', checklistKey: 'deep_key_1', planSource: 'ai_vehicle', planRequired: true,
      planMethod: 'instrument', planGuide: '内窥镜经火花塞孔观察缸壁', planReason: '评估积碳与拉缸风险', result: ''
    }]
  });
  try {
    await page.addFreeDeepSuggestion({ currentTarget: { dataset: { name: '缸内内窥镜观察' } } });
  } finally {
    api.adoptVehicleDetection = origAdopt;
    api.getOrder = origGetOrder;
  }
  assert.deepEqual(adoptPayload.deepNames, ['缸内内窥镜观察']);
  assert.equal(adoptPayload.appendOnly, true);
  assert.deepEqual(adoptPayload.items, []);
  const names = page.data.checklist.filter((g) => g.workspace === 'vehicle').flatMap((g) => g.items).map((it) => it.name);
  assert.ok(names.includes('点火线圈外观与插头') && names.includes('缸内内窥镜观察'));

  // 收费做：写入本地一次性缓存并跳报价
  page.setData({ vehicleDeepList: session.deepSuggestions });
  page.chargeDeepSuggestion({ currentTarget: { dataset: { name: '缸内内窥镜观察' } } });
  const cached = global.wx.getStorageSync('zj:zhejian_deep_advice_o_v2');
  assert.ok(cached && /内窥镜/.test(cached.note));
  assert.equal(global.wx._calls.navigations[0].url, '/pages/quote/edit/index?id=o_v2');

  // 报价页 applyDeepAdviceFromPrecheck：开启深度诊断费并写范围说明，绝不写金额
  const quotePage = loadPage('pages/quote/edit/index.js');
  quotePage.setData({ orderId: 'o_v2', isSupplement: false, readOnly: false, detectionEnabled: false, detectionNote: '', detectionPriceText: '', detectionPrice: 0 });
  quotePage.applyDeepAdviceFromPrecheck();
  assert.equal(quotePage.data.detectionEnabled, true);
  assert.ok(quotePage.data.detectionNote.includes('内窥镜'));
  assert.equal(quotePage.data.detectionPriceText, '', '金额必须留给门店填写，不得由 AI 或前端预填');
});

test('v2 仪表留证改在第 1 页确认时精确拦截；validateCompletion 不再卡仪表照；强行报价缺双照仍拦截', async () => {
  const page = setupV2Page();
  assert.equal(page.validateIntake(), true, '油量文字为空但车型里程诉求齐全时 validateIntake 直接通过');

  page.data.checklist.find((g) => g.isRingGroup).items.forEach((item) => { item.result = 'normal'; });
  const ringItem = page.data.checklist[0].items[0];
  ringItem.result = 'abnormal';
  ringItem.handling = 'now';
  ringItem.bodyPart = '前保险杠';
  ringItem.note = '细微划痕';

  // 仪表照属第 1 页责任：完成预检不再就此拦截
  page.setData({ fuelLevel: '半箱油', v2Step: 3 });
  assert.equal(page.validateCompletion(), true, '仪表照不再卡完成预检');

  // 第 1 页确认（下一步）缺照片必须拦截并定位仪表区
  page.setData({ v2Step: 1, photos: [] });
  page.goStep2();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(page.data.v2Step, 1, '缺仪表照在第 1 页确认时拦截，不进环检');
  assert.ok(page.data.formErrorGroups.some((g) => g.kind === 'intake_evidence'));

  // 上传中不算拍齐
  page.setData({ photos: [{ id: 'p0', url: 'u0.jpg', uploading: true, uploadError: false, stage: 'intake', evidenceKind: 'dashboard' }] });
  assert.equal(page.validateIntakeEvidence(), false, '上传中的照片不算已拍齐');

  // 一张同显仪表照已上传成功：第 1 页确认放行并切到第 2 页
  page.setData({ photos: [{ id: 'p1', url: 'u1.jpg', uploading: false, stage: 'intake', evidenceKind: 'dashboard', uploadError: false }], fuelLevel: '' });
  page.refreshGroupSummaries();
  assert.equal(page.validateIntakeEvidence(), true, '一张同显仪表照已上传成功即通过');
  page.goStep2();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(page.data.v2Step, 2, '仪表照拍齐后第 1 页确认放行');

  // 完成校验仍卡 AI 核心项未确认
  page.setData({ v2Step: 3 });
  const groups = page.data.checklist.filter((g) => g.workspace === 'vehicle');
  const vGroup = groups[0];
  vGroup.items.push(Object.assign({}, ringItem, {
    key: 'c_vp_core', checklistKey: 'vp_core', name: '点火高压线漏电检查', vehiclePlanItem: true, vehicleRing: false,
    planSource: 'ai_vehicle', planRequired: true, planMethod: 'visual', result: '', note: '', handling: '', bodyPart: ''
  }));
  vGroup.items.push(Object.assign({}, ringItem, {
    key: 'c_vp_opt', checklistKey: 'vp_opt', name: '副驾化妆镜灯检查', vehiclePlanItem: true, vehicleRing: false,
    planSource: 'ai_vehicle', planRequired: false, planMethod: 'visual', result: '', note: '', handling: '', bodyPart: ''
  }));
  page.refreshGroupSummaries();
  assert.equal(page.validateCompletion(), false, 'AI 核心项未确认必须拦截');
  vGroup.items[vGroup.items.length - 2].result = 'normal';
  assert.equal(page.validateCompletion(), true, '非重点采用项留空不拦完成');

  // 强行报价缺双照仍拦截（报价留证独立口径）
  page.setData({ photos: [], fuelLevel: '满箱油' });
  let pushed = null;
  page.pushAssistantApplied = (msgId, payload) => { pushed = payload; };
  let saveAllCount = 0;
  page.saveAll = async () => { saveAllCount += 1; return {}; };
  await page.onAssistantAdvance({ detail: { messageId: 'msg_1', action: 'force' } });
  assert.ok(pushed && pushed.advance && pushed.advance.status === 'blocked', '强行报价只填油量文字不拍照仍被拦截');
  assert.equal(saveAllCount, 0);

  pushed = null;
  page.setData({ photos: [{ id: 'p1', url: 'u1.jpg', uploading: false, stage: 'intake', evidenceKind: 'dashboard', uploadError: false }], fuelLevel: '' });
  await page.onAssistantAdvance({ detail: { messageId: 'msg_2', action: 'force' } });
  assert.equal(saveAllCount, 1, '强行报价有双照即可放行，不再强求油量文字');
  assert.ok(pushed && pushed.advance.status === 'done' && /force=1/.test(pushed.advance.quoteUrl));
});

test('仪表照片上传成功后自动调 OCR 回填里程与油量参考值，重复 localPath 并发不重复调', async () => {
  const page = setupV2Page();
  page.setData({ 'intake.mileage': '', fuelLevel: '' });
  const origUpload = api.uploadImage;
  const origOcr = api.recognizeVehicleImage;
  let ocrCalls = 0;
  let ocrFields = null;
  api.uploadImage = async () => ({ url: 'https://oss.example/dash.jpg', key: 'k1', id: 'p_ocr', previewUrl: 'https://oss.example/dash.jpg' });
  api.recognizeVehicleImage = async (filePath, type, fields) => {
    ocrCalls += 1;
    ocrFields = fields;
    await new Promise((r) => setTimeout(r, 20));
    return { type: 'dashboard', mileage: 76543, fuelLevel: '3/4箱' };
  };
  const photo = { id: 'photo_d1', localPath: 'wxfile://dash1.jpg', stage: 'intake', evidenceKind: 'dashboard', uploading: true, uploadError: false };
  try {
    page.setData({ photos: [photo] });
    const t = page.startPhotoUpload('photos', photo);
    await t;
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(ocrFields, ['mileage', 'fuelLevel'], '两项都缺时同时识别两项');
    assert.equal(page.data.intake.mileage, '76543', 'OCR 里程自动写入 mileage 供 AI 分析');
    assert.equal(page.data.fuelLevel, '3/4箱', 'OCR 油量自动写入参考展示值');
    assert.equal(page.data.dashboardRecognizing, false);
    assert.equal(ocrCalls, 1);
  } finally {
    api.uploadImage = origUpload;
    api.recognizeVehicleImage = origOcr;
  }
});

test('拍摄按钮 odometer / fuel_level 走 intake 阶段队列上传；环检固定 3 项不含 body_doors', () => {
  const page = setupV2Page();
  const captured = [];
  page.queueUploads = (listKey, files, stage, options) => captured.push({ listKey, stage, kind: options.evidenceKind, bodyPart: options.bodyPart });
  global.wx.chooseMedia = (opts) => opts.success({ tempFiles: [{ tempFilePath: 'file://local/1.jpg' }] });
  page.addIntakeEvidencePhoto({ currentTarget: { dataset: { kind: 'odometer' } } });
  page.addIntakeEvidencePhoto({ currentTarget: { dataset: { kind: 'fuel_level' } } });
  assert.deepEqual(captured.map((c) => [c.listKey, c.stage, c.kind]), [
    ['photos', 'intake', 'odometer'],
    ['photos', 'intake', 'fuel_level']
  ]);
  assert.equal(VEHICLE_RING_ITEM_KEYS.length, 3);
  assert.equal(ringChecklistItems().length, 3);
  assert.ok(!VEHICLE_RING_ITEM_KEYS.includes('body_doors'));
});

test('v2 拍照区不放手填：里程数字为空也能过 validateIntake / 第 3 页前置 / 完成校验；仪表 dashboard 一次只拍 1 张且 OCR 失败静默不弹窗', async () => {
  const page = setupV2Page();
  page.setData({ 'intake.mileage': '', fuelLevel: '' });
  assert.equal(page.validateIntake(), true, 'v2 里程数字为空不再卡 validateIntake');
  assert.equal(page.step3PrereqCheck().ok, true, 'v2 里程数字为空不再卡第 3 页前置');

  page.data.checklist.find((g) => g.isRingGroup).items.forEach((item) => { item.result = 'normal'; });
  page.setData({ photos: [{ id: 'p1', url: 'u1.jpg', uploading: false, stage: 'intake', evidenceKind: 'dashboard', uploadError: false }] });
  page.refreshGroupSummaries();
  assert.equal(page.validateCompletion(), true, '有一张已上传仪表照但里程数字为空，完成校验通过');

  let mediaOpts = null;
  page.queueUploads = () => {};
  global.wx.chooseMedia = (opts) => { mediaOpts = opts; };
  page.addIntakeEvidencePhoto({ currentTarget: { dataset: { kind: 'dashboard' } } });
  assert.equal(mediaOpts && mediaOpts.count, 1, '拍仪表一次只拍 1 张');

  const origOcr = api.recognizeVehicleImage;
  api.recognizeVehicleImage = async () => { throw Object.assign(new Error('未识别'), { status: 422 }); };
  try {
    page.recognizeDashboardReadings('dashboard', 'wxfile://blur.jpg');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(global.wx._calls.toasts.length, 0, 'OCR 失败不弹任何提示打扰店员');
    assert.equal(page.data.photos.length, 1, '照片原样保留');
    assert.equal(page.data.intake.mileage, '', '未识别出不乱写里程');
  } finally {
    api.recognizeVehicleImage = origOcr;
  }
});

test('v1 口径不受影响：缺进店里程时 validateIntake 仍拦截', () => {
  const page = setupV2Page();
  page.setData({ isVehicleSchemaV2: false, 'intake.mileage': '' });
  assert.equal(page.validateIntake(), false);
});

test('里程格按里程表、油表格按油量表留证，一次各拍 1 张', () => {
  const page = setupV2Page();
  const kinds = [];
  const origAdd = page.addIntakeEvidencePhoto;
  page.addIntakeEvidencePhoto = (e) => { kinds.push(e.currentTarget.dataset.kind); };
  page.captureFieldPhoto('mileage');
  page.captureFieldPhoto('fuel');
  assert.deepEqual(kinds, ['odometer', 'fuel_level']);
  page.addIntakeEvidencePhoto = origAdd;
  let mediaOpts = null;
  page.queueUploads = () => {};
  global.wx.chooseMedia = (opts) => { mediaOpts = opts; };
  page.addIntakeEvidencePhoto({ currentTarget: { dataset: { kind: 'odometer' } } });
  assert.equal(mediaOpts && mediaOpts.count, 1, '里程表一次只拍 1 张');
  page.addIntakeEvidencePhoto({ currentTarget: { dataset: { kind: 'fuel_level' } } });
  assert.equal(mediaOpts && mediaOpts.count, 1, '油量表一次只拍 1 张');
});

test('里程/油量交叉识别：任一仪表照同时读出两项即回填两框，并升级为同屏仪表照抵两项留证', async () => {
  const page = setupV2Page();
  page.setData({ 'intake.mileage': '', fuelLevel: '' });
  const origOcr = api.recognizeVehicleImage;
  try {
    // 从里程格上传里程表照，OCR 同时读出里程与油量 → 两框都填、照片升级为 dashboard
    page.setData({ photos: [{ id: 'p_odo', localPath: 'wxfile://odo.jpg', url: 'https://x/odo.jpg', evidenceKind: 'odometer', stage: 'intake', uploading: false, uploadError: false, caption: '进店里程表留证', bodyPart: '里程表' }] });
    api.recognizeVehicleImage = async (filePath, type) => ({ type, mileage: 68500, fuelLevel: '半箱油' });
    page.recognizeDashboardReadings('odometer', 'wxfile://odo.jpg');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(page.data.intake.mileage, '68500', '里程框回填');
    assert.equal(page.data.fuelLevel, '半箱油', '油量框同时回填');
    assert.equal(page.data.photos[0].evidenceKind, 'dashboard', '同屏读出两项升级为仪表照');
    page.refreshGroupSummaries();
    assert.ok(page.data.mileageSlot && page.data.fuelSlot, '两个照片格都显示这张同屏照');
    assert.equal(page.data.hasOdometerPhoto, true, '里程表留证成立');
    assert.equal(page.data.hasFuelPhoto, true, '油量表留证成立');

    // 只读出里程时：不升级、不写油量
    page.setData({ 'intake.mileage': '', fuelLevel: '', photos: [{ id: 'p_odo2', localPath: 'wxfile://odo2.jpg', url: 'https://x/odo2.jpg', evidenceKind: 'odometer', stage: 'intake', uploading: false, uploadError: false }] });
    api.recognizeVehicleImage = async () => ({ mileage: 70000 });
    page.recognizeDashboardReadings('odometer', 'wxfile://odo2.jpg');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(page.data.intake.mileage, '70000');
    assert.equal(page.data.fuelLevel, '', '没读出油量不写');
    assert.equal(page.data.photos[0].evidenceKind, 'odometer', '只读出一项不升级');
  } finally {
    api.recognizeVehicleImage = origOcr;
  }
});

test('已识别出里程后再上传油量表照：只识别缺的油量、只标记新图为识别中、不覆盖已有里程', async () => {
  const page = setupV2Page();
  page.setData({ 'intake.mileage': '', fuelLevel: '', photos: [] });
  const origOcr = api.recognizeVehicleImage;
  const calls = [];
  let resolveSecond;
  api.recognizeVehicleImage = (filePath, type, fields) => {
    calls.push({ filePath, type, fields });
    if (filePath === 'wxfile://odo.jpg') return Promise.resolve({ type, mileage: 68500 });
    return new Promise((resolve) => { resolveSecond = resolve; });
  };
  try {
    page.setData({ photos: [{ id: 'p_odo', localPath: 'wxfile://odo.jpg', url: 'https://x/odo.jpg', evidenceKind: 'odometer', stage: 'intake', uploading: false, uploadError: false }] });
    page.recognizeDashboardReadings('odometer', 'wxfile://odo.jpg');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(page.data.intake.mileage, '68500');
    assert.deepEqual(calls[0].fields, ['mileage', 'fuelLevel'], '第一张两项都缺时同时识别');
    assert.equal(page.data.dashboardRecognizing, false);

    page.setData({ photos: page.data.photos.concat([{ id: 'p_fuel', localPath: 'wxfile://fuel.jpg', url: 'https://x/fuel.jpg', evidenceKind: 'fuel_level', stage: 'intake', uploading: false, uploadError: false }]) });
    page.recognizeDashboardReadings('fuel_level', 'wxfile://fuel.jpg');
    assert.deepEqual(calls[1].fields, ['fuelLevel'], '第二张只识别缺的油量');
    assert.equal(page.data.dashboardRecognizing, true);
    assert.equal(page.data.mileageSlot.recognizing, false, '已识别完的里程表照不再显示识别中');
    assert.equal(page.data.fuelSlot.recognizing, true, '只给新拍的油量表照显示识别中');
    assert.equal(page.data.dashboardRecognizingText, '正在自动读取油量…');

    resolveSecond({ type: 'fuel_level', mileage: 70000, fuelLevel: '半箱油' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(page.data.intake.mileage, '68500', '已有里程不被第二次 OCR 覆盖');
    assert.equal(page.data.fuelLevel, '半箱油');
    assert.equal(page.data.photos.find((p) => p.id === 'p_odo').evidenceKind, 'odometer');
    assert.equal(page.data.photos.find((p) => p.id === 'p_fuel').evidenceKind, 'fuel_level', '只补油量的新图不升级为同屏照');
    assert.equal(page.data.dashboardRecognizing, false);
    assert.equal(page.data.fuelSlot.recognizing, false);

    // 两项都已有时再拍只作留证，不再调 OCR、不显示识别中
    page.setData({ photos: page.data.photos.concat([{ id: 'p_odo2', localPath: 'wxfile://odo2.jpg', url: 'https://x/odo2.jpg', evidenceKind: 'odometer', stage: 'intake', uploading: false, uploadError: false }]) });
    page.recognizeDashboardReadings('odometer', 'wxfile://odo2.jpg');
    assert.equal(calls.length, 2, '两项都不缺时不再调 OCR');
    assert.equal(page.data.dashboardRecognizing, false);
  } finally {
    api.recognizeVehicleImage = origOcr;
  }
});

test('深度诊断免费做（appendOnly）：主候选未采用时不消失，已采用时正式清单只增不减', async () => {
  // 场景A：主候选尚未采用就点「免费做」——候选卡不得整张消失，深度项落入正式清单
  {
    const page = setupV2Page();
    const session = mockSession();
    page.applyVehicleSession(session);
    assert.equal(page.data.vehicleCandidates.length, 2, '采用前有两项主候选');
    const origAdopt = api.adoptVehicleDetection, origGetOrder = api.getOrder;
    api.adoptVehicleDetection = async () => ({ adoptedCount: 1, deletedCount: 0, session: { ...session, status: 'accepted', items: session.items.concat([{ key: 'deep1', name: '缸内内窥镜观察', group: 'cabin', groupName: '深度诊断', method: 'instrument', core: true }]) } });
    api.getOrder = async () => ({ id: 'o_v2', inspectionItems: [{ id: 'ii_d', name: '缸内内窥镜观察', checklistKey: 'deep1', planSource: 'ai_vehicle', planRequired: true, planMethod: 'instrument', result: '' }] });
    try { await page.addFreeDeepSuggestion({ currentTarget: { dataset: { name: '缸内内窥镜观察' } } }); }
    finally { api.adoptVehicleDetection = origAdopt; api.getOrder = origGetOrder; }
    assert.equal(page.data.vehicleCandidates.length, 2, '免费做后主候选仍保留，可继续采用');
    const namesA = page.data.checklist.filter((g) => g.workspace === 'vehicle').flatMap((g) => g.items).map((it) => it.name);
    assert.ok(namesA.includes('缸内内窥镜观察'), '深度项已落入正式清单');
  }
  // 场景B：先采用主候选再「免费做」——正式清单只增不减
  {
    const page = setupV2Page();
    const session = mockSession();
    page.applyVehicleSession(session);
    const origAdopt = api.adoptVehicleDetection, origGetOrder = api.getOrder;
    api.adoptVehicleDetection = async (oid, payload) => {
      if (payload.appendOnly) return { adoptedCount: 1, deletedCount: 0, session: { ...session, status: 'accepted', items: session.items.concat([{ key: 'deep1', name: '缸内内窥镜观察', group: 'cabin', groupName: '深度诊断', method: 'instrument', core: true }]) } };
      return { adoptedCount: 2, deletedCount: 0, session: { ...session, status: 'accepted', items: session.items } };
    };
    api.getOrder = async () => ({ id: 'o_v2', inspectionItems: [
      { id: 'ii_1', name: '点火线圈外观与插头', checklistKey: 'vp_k1', groupName: '机舱检查', planSource: 'ai_vehicle', planRequired: true, planMethod: 'visual', result: '' },
      { id: 'ii_2', name: '下摆臂衬套举升外观', checklistKey: 'vp_k2', groupName: '举升底盘', planSource: 'ai_vehicle', planRequired: false, planMethod: 'lift', result: '' },
      { id: 'ii_d', name: '缸内内窥镜观察', checklistKey: 'deep1', groupName: '深度诊断', planSource: 'ai_vehicle', planRequired: true, planMethod: 'instrument', result: '' }
    ] });
    try {
      await page.adoptVehicleSession();
      await page.addFreeDeepSuggestion({ currentTarget: { dataset: { name: '缸内内窥镜观察' } } });
    } finally { api.adoptVehicleDetection = origAdopt; api.getOrder = origGetOrder; }
    assert.equal(page.data.vehicleItemCount, 3, '正式清单 = 2 主项 + 1 深度项');
    const namesB = page.data.checklist.filter((g) => g.workspace === 'vehicle').flatMap((g) => g.items).map((it) => it.name);
    assert.ok(namesB.includes('点火线圈外观与插头') && namesB.includes('下摆臂衬套举升外观') && namesB.includes('缸内内窥镜观察'), '原有主项不丢失');
    assert.equal(page.data.vehicleCandidates.length, 0, '主候选已全部采用，候选卡清空');
  }
});

test('采用 AI 后追加的深度项落入各自分组，分组内序号连续不跳号（重载与采用后构建两条路径）', () => {
  const page = setupV2Page();
  const saved = [
    { name: '车身划痕、漆面与外观件', checklistKey: 'body_parts', groupName: '环检留证', planSource: '', result: 'abnormal' },
    { name: '点火线圈外观与插头', checklistKey: 'vp_k1', groupName: '机舱检查', planSource: 'ai_vehicle', planRequired: true, planMethod: 'visual', result: '' },
    { name: '灯光与喇叭功能检查', checklistKey: 'vp_k9', groupName: '车内与功能', planSource: 'ai_vehicle', planRequired: true, planMethod: 'function', result: '' },
    { name: '轮胎磨损与老化检查', checklistKey: 'vp_l1', groupName: '举升底盘', planSource: 'ai_vehicle', planRequired: false, planMethod: 'lift', result: '' },
    // 深度诊断「免费做」后追加在末尾、但按 planGroup 落进前面的分组
    { name: '冷却系统打压测试', checklistKey: 'vp_d1', groupName: '车内与功能', planSource: 'ai_vehicle', planRequired: true, planMethod: 'instrument', result: '' },
    { name: '四轮定位仪测量', checklistKey: 'vp_d2', groupName: '举升底盘', planSource: 'ai_vehicle', planRequired: false, planMethod: 'lift', result: '' }
  ];
  const seqOf = (groups) => groups.filter((g) => g.workspace === 'vehicle' && g.items.length)
    .map((g) => g.groupName + ':' + g.items.map((it) => it.seq).join(','));
  const reloaded = page.buildChecklist(saved, false, false, false, 2).checklist;
  assert.deepEqual(seqOf(reloaded), ['机舱检查:01', '车内与功能:01,02', '举升底盘:01,02']);
  page.setData({ checklist: reloaded, liftDone: false });
  const afterAdopt = page.buildVehicleGroupsFromSaved(saved.filter((it) => it.planSource === 'ai_vehicle'));
  assert.deepEqual(seqOf(afterAdopt), ['机舱检查:01', '车内与功能:01,02', '举升底盘:01,02']);
});

test('移除某项后同组序号重排连续', () => {
  const page = setupV2Page();
  const saved = [
    { name: '冷却系统打压测试', checklistKey: 'vp_d1', groupName: '车内与功能', planSource: 'ai_vehicle', planRequired: true, planMethod: 'instrument', result: '' },
    { name: '四轮定位仪测量', checklistKey: 'vp_d2', groupName: '举升底盘', planSource: 'ai_vehicle', planRequired: false, planMethod: 'lift', result: '' },
    { name: '轮胎磨损与老化检查', checklistKey: 'vp_l1', groupName: '举升底盘', planSource: 'ai_vehicle', planRequired: false, planMethod: 'lift', result: '' }
  ];
  const built = page.buildChecklist(saved, false, false, false, 2);
  page.setData({ checklist: built.checklist, liftDone: false });
  const gi = page.data.checklist.findIndex((g) => g.group === 'lift' && g.workspace === 'vehicle');
  const target = page.data.checklist[gi].items[0];
  page.removeVehiclePlanItem({ currentTarget: { dataset: { itemKey: target.key } } });
  assert.deepEqual(page.data.checklist[gi].items.map((it) => it.seq), ['01']);
});

test('固定基线：候选卡分「标准检查项」与「本车增补」，基线默认勾选但归门店决策可取消/改核心；正式清单带标准项标记', () => {
  const page = setupV2Page();
  const base = mockSession();
  const session = mockSession({
    items: [
      { key: 'vb_lights', name: '灯光与喇叭功能', group: 'cabin', groupName: '车内与功能', method: 'function', methodLabel: '功能操作', angle: 'safety', angleLabel: '安全', guideText: '依次打开各灯并鸣笛', purpose: '排查失效', reason: '年检必备', core: true, baseline: true },
      { key: 'vb_tires', name: '轮胎磨损与胎压', group: 'lift', groupName: '举升底盘', method: 'lift', methodLabel: '举升检查', angle: 'safety', angleLabel: '安全', guideText: '看胎压胎纹', purpose: '排查爆胎', reason: '安全底线', core: false, baseline: true }
    ].concat(base.items)
  });
  page.applyVehicleSession(session);
  assert.equal(page.data.vehicleBaselineList.length, 2, '基线单独成组');
  assert.equal(page.data.vehicleAiList.length, 2, 'AI 增补单独成组');
  assert.equal(page.data.vehicleCandidates.length, 4, '合并候选仍包含全部');
  // 基线默认勾选，但门店可取消勾选、可切换重点必查（举升项仍不可标核心）
  page.toggleVehicleCandidateSelect({ currentTarget: { dataset: { key: 'vb_lights' } } });
  assert.equal(page.data.vehicleSession.items.find((i) => i.key === 'vb_lights').selected, false, '基线可取消勾选');
  assert.equal(page.data.vehicleCandidateSelectedCount, 3, '取消勾选后采用计数同步');
  page.toggleVehicleCandidateCore({ currentTarget: { dataset: { key: 'vb_lights' } } });
  assert.equal(page.data.vehicleSession.items.find((i) => i.key === 'vb_lights').core, false, '基线核心可手改');
  page.toggleVehicleCandidateCore({ currentTarget: { dataset: { key: 'vb_tires' } } });
  assert.equal(page.data.vehicleSession.items.find((i) => i.key === 'vb_tires').core, false, '举升基线仍不可标重点必查');
  // 正式清单视图带 isBaseline
  const built = page.buildChecklist([
    { name: '轮胎磨损与胎压', checklistKey: 'vb_tires', groupName: '举升底盘', planSource: 'ai_vehicle', planRequired: false, planMethod: 'lift', baseline: true, result: '' }
  ], false, false, false, 2);
  const lift = built.checklist.find((g) => g.group === 'lift' && g.workspace === 'vehicle');
  assert.equal(lift.items[0].isBaseline, true);
  assert.equal(lift.items[0].seq, '01');
  // WXML/WXSS 有对应结构与样式
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxss'), 'utf8');
  assert.match(wxml, /vehicleBaselineList/);
  assert.match(wxml, /vehicleAiList/);
  assert.match(wxml, /check-badge--base/);
  assert.match(wxss, /\.v2-cand-sec/);
  assert.match(wxss, /\.check-badge--base/);
  // 环检仪表故障灯取证照片格带「通电后拍」提示
  assert.match(wxml, /checklistKey === 'fault_light'[\s\S]{0,80}通电后拍/);
  assert.match(wxss, /\.check-field__hint/);
});

test('固定基线重载：落库只有 checklistKey=vb_*、无 baseline 字段也识别标准项，正式清单可改核心/可移除', () => {
  const page = setupV2Page();
  const saved = [
    { name: '灯光与喇叭功能', checklistKey: 'vb_lights', planSource: 'ai_vehicle', planRequired: true, planMethod: 'function', result: '' },
    { name: '轮胎磨损与胎压', checklistKey: 'vb_tires', planSource: 'ai_vehicle', planRequired: false, planMethod: 'lift', result: '' },
    { name: '气门室盖渗油观察', checklistKey: 'vp_abc123', planSource: 'ai_vehicle', planRequired: true, planMethod: 'visual', result: '' }
  ];
  const built = page.buildChecklist(saved, false, false, false, 2);
  const all = [];
  built.checklist.forEach((g) => (g.items || []).forEach((it) => all.push(it)));
  const light = all.find((it) => it.checklistKey === 'vb_lights');
  const tire = all.find((it) => it.checklistKey === 'vb_tires');
  const ai = all.find((it) => it.checklistKey === 'vp_abc123');
  assert.equal(light.isBaseline, true, '重载按 vb_ key 识别标准项');
  assert.equal(tire.isBaseline, true);
  assert.equal(ai.isBaseline, false, 'AI 增补不是标准项');
  page.setData({ checklist: built.checklist });
  // 模拟点击：基线在正式清单里同样归门店决策，可取消重点必查、可移除
  const gi = built.checklist.findIndex((g) => (g.items || []).some((it) => it.key === light.key));
  const ii = built.checklist[gi].items.findIndex((it) => it.key === light.key);
  page.toggleVehicleItemRequired({ currentTarget: { dataset: { itemKey: light.key } } });
  assert.equal(page.data.checklist[gi].items[ii].planRequired, false, '基线可取消重点必查');
  page.setData({ checklist: built.checklist });
  page.removeVehiclePlanItem({ currentTarget: { dataset: { itemKey: light.key } } });
  assert.equal(gi >= 0, true);
  const remain = [];
  page.data.checklist.forEach((g) => (g.items || []).forEach((it) => remain.push(it.key)));
  assert.equal(remain.includes(light.key), false, '基线可从正式清单移除');
});

test('AI 检测页顶部摘要里程单位只显示一次：不带单位补 km，已带 km 或重复 km 不叠加', () => {
  const page = setupV2Page();
  page.setData({ 'intake.mileage': '80,536 km km' });
  page.refreshGroupSummaries();
  assert.equal(page.data.mileageSummaryText, '80,536 km', '重复单位归一为一个 km');
  page.onFieldInput({ currentTarget: { dataset: { field: 'intake.mileage' } }, detail: { value: '80536' } });
  assert.equal(page.data.mileageSummaryText, '80536 km', '手输纯数字补一个 km');
  page.onFieldInput({ currentTarget: { dataset: { field: 'intake.mileage' } }, detail: { value: '1.2万公里' } });
  assert.equal(page.data.mileageSummaryText, '1.2万 km', '中文单位换成 km，不拼接两个单位');
  page.setData({ 'intake.mileage': '' });
  page.refreshGroupSummaries();
  assert.equal(page.data.mileageSummaryText, '', '空里程不显示单位');
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.equal(/\{\{intake\.mileage\}\}\s*km/.test(wxml), false, '摘要不再硬拼 km');
});
