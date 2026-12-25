const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

function applyPatch(target, patch) {
  Object.keys(patch).forEach((key) => {
    const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
    let node = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
      node[node[parts[i]]] = node[parts[i]] || {};
      node = node[parts[i]];
    }
    node[parts[parts.length - 1]] = patch[key];
  });
}

function loadPage(options) {
  const settings = options || {};
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, 'pages/inspect/index.js');
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  if (!settings.keepDraftPipeline) page.schedulePersistDraft = () => {};
  page.refreshGroupSummaries = () => {};
  page.syncItemPhotos = () => {};
  page.refreshIntakeVehicleMoreSummary = () => {};
  page.data.orderId = 'o_new';
  page.data.order = { id: 'o_new', plate: '浙A·待登记', expectedDeliveryAt: null };
  page.data.intake = Object.assign({}, page.data.intake, {
    plate: '', vin: '', brand: '', model: '', modelYear: '', engineModel: '',
    chassisCode: '', displacement: '', gearbox: '', mileage: '', demand: '',
    ownerName: '', ownerPhone: ''
  });
  return page;
}

function cleanup(page) {
  if (page._draftTimer) clearTimeout(page._draftTimer);
  if (page._agentSceneTimer) clearTimeout(page._agentSceneTimer);
  delete global.Page;
  delete global.wx;
}

test('预检登记车牌只写本地草稿，不再为输入往服务端连接口', () => {
  const store = {};
  const calls = [];
  global.wx = {
    setStorageSync: (key, value) => { store[key] = JSON.parse(JSON.stringify(value)); },
    getStorageSync: (key) => store[key] || '',
    removeStorageSync: (key) => { delete store[key]; },
    setStorage: ({ key, data }) => { store[key] = data; return Promise.resolve(); },
    showToast: () => {}
  };
  const api = require('../../services/api');
  const original = api.updateOrder;
  api.updateOrder = async (orderId, payload) => {
    calls.push({ orderId, payload });
    return { id: orderId, plate: payload.plate || '浙A·待登记' };
  };
  const page = loadPage();
  try {
    page.onFieldInput({
      currentTarget: { dataset: { field: 'intake.plate' } },
      detail: { value: '浙G·TEST1' }
    });
    page.onFieldInput({
      currentTarget: { dataset: { field: 'intake.mileage' } },
      detail: { value: '32000' }
    });
    page.flushDraft();
    assert.equal(calls.length, 0);
    assert.equal(store['zj:inspect_draft_o_new'].intake.plate, '浙G·TEST1');
    assert.equal(store['zj:inspect_draft_o_new'].intake.mileage, '32000');
  } finally {
    api.updateOrder = original;
    cleanup(page);
  }
});

test('列表车牌：服务端已保存的优先，仍是占位车牌时用本地草稿补上', () => {
  const store = {};
  global.wx = {
    setStorageSync: (key, value) => { store[key] = value; },
    getStorageSync: (key) => store[key] || '',
    removeStorageSync: (key) => { delete store[key]; },
    showToast: () => {}
  };
  const { plateOf } = require('../../utils/intake-draft');
  store['zj:inspect_draft_o_1'] = { version: 1, intake: { plate: '浙G·TEST1' } };
  try {
    assert.equal(plateOf({ id: 'o_1', plate: '浙A·待登记' }), '浙G·TEST1');
    assert.equal(plateOf({ id: 'o_2', plate: '浙A·待登记' }), '浙A·待登记');
    assert.equal(plateOf({ id: 'o_1', plate: '浙B·88888' }), '浙B·88888');
  } finally {
    delete global.wx;
  }
});

test('工作台与工单列表按缓存补车牌，未保存的工单也能按车牌找到', () => {
  const workbench = fs.readFileSync(path.join(ROOT, 'pages/workbench/index.js'), 'utf8');
  const orders = fs.readFileSync(path.join(ROOT, 'pages/orders/index.js'), 'utf8');
  assert.match(workbench, /require\('..\/..\/utils\/intake-draft'\)/);
  assert.match(workbench, /plate: plateOf\(focusOrder\)/);
  assert.match(workbench, /plate: plateOf\(order\)/);
  assert.match(orders, /require\('..\/..\/utils\/intake-draft'\)/);
  assert.match(orders, /plate: plateOf\(order\)/);
});

test('车牌连打不逐键重推对话场景：首键同步一次，停手后再合并同步一次', async () => {
  const page = loadPage({ keepDraftPipeline: true });
  const scenePushes = [];
  const originalSetData = page.setData;
  page.setData = function setData(patch, callback) {
    if (Object.prototype.hasOwnProperty.call(patch, 'agentScene')) scenePushes.push(patch.agentScene);
    return originalSetData.call(this, patch, callback);
  };
  try {
    for (let i = 1; i <= 6; i += 1) {
      page.onFieldInput({
        currentTarget: { dataset: { field: 'intake.plate' } },
        detail: { value: `浙G·TEST${i}` }
      });
    }
    assert.equal(scenePushes.length, 1, '连续按键只推了一次场景');

    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(scenePushes.length, 2, '停手后补推一次');
    assert.match(scenePushes[1].summary, /浙G·TEST6/);
  } finally {
    cleanup(page);
  }
});

test('打字中途的本地草稿走异步写盘，不再每 250ms 同步写一大块缓存', async () => {
  const writes = { sync: 0, async: 0, syncBytes: 0 };
  global.wx = {
    setStorageSync: (key, value) => { writes.sync += 1; writes.syncBytes += JSON.stringify(value).length; },
    getStorageSync: () => '',
    removeStorageSync: () => {},
    setStorage: () => { writes.async += 1; return Promise.resolve(); },
    showToast: () => {}
  };
  const page = loadPage({ keepDraftPipeline: true });
  try {
    for (let i = 1; i <= 6; i += 1) {
      page.onFieldInput({
        currentTarget: { dataset: { field: 'intake.plate' } },
        detail: { value: `浙G·TEST${i}` }
      });
    }
    assert.equal(writes.sync, 0, '按键过程中不做同步写盘');

    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(writes.async, 1, '停手后异步落一次盘');

    // 改动没被异步写覆盖前离开页面，仍走同步 flush 保证写进去。
    page.onFieldInput({
      currentTarget: { dataset: { field: 'intake.mileage' } },
      detail: { value: '32000' }
    });
    page.flushDraft();
    assert.equal(writes.sync, 1);
    assert.ok(writes.syncBytes > 0);
  } finally {
    cleanup(page);
  }
});

test('车辆档案一单一条记录：页面只保留车辆抬头与工单卡，不再重复车况摘要和汇总行', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/vehicle/index.wxml'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'pages/vehicle/index.js'), 'utf8');
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/vehicle/index.wxss'), 'utf8');
  assert.doesNotMatch(wxml, /车况摘要|va-digest|上次进店|累计金额/);
  assert.doesNotMatch(js, /digest|lastVisitText/);
  assert.doesNotMatch(wxss, /va-digest/);
  assert.match(wxml, /共 \{\{summary\.orderCount\}\} 次进店/);
  assert.match(wxml, /wx:for="\{\{orders\}\}"[^>]*class="card va-order"/);
});
