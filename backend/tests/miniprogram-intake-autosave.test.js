const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const api = require('../../services/api');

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

function loadPage() {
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
  page.schedulePersistDraft = () => {};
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

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test('预检登记接车信息后自动存成服务端草稿，退出没点保存也能按车牌找到工单', async () => {
  const page = loadPage();
  const calls = [];
  const original = api.updateOrder;
  api.updateOrder = async (orderId, payload) => {
    calls.push({ orderId, payload });
    return { id: orderId, plate: payload.plate || '浙A·待登记' };
  };
  try {
    page.onFieldInput({
      currentTarget: { dataset: { field: 'intake.plate' } },
      detail: { value: '浙g test1' }
    });
    page.onFieldInput({
      currentTarget: { dataset: { field: 'intake.mileage' } },
      detail: { value: '32000' }
    });
    page.flushAutoSaveIntake();
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].orderId, 'o_new');
    assert.equal(calls[0].payload.draft, true);
    assert.equal(calls[0].payload.plate, '浙G·TEST1');
    assert.equal(calls[0].payload.mileage, '32000');
    assert.equal(page.data.order.plate, '浙G·TEST1');

    // 内容没变时不重复发请求。
    await page.autoSaveIntake();
    assert.equal(calls.length, 1);
  } finally {
    api.updateOrder = original;
    page.cancelAutoSaveIntake();
    delete global.Page;
  }
});

test('离开预检页时把还没到防抖时间的接车草稿立即落库', async () => {
  const page = loadPage();
  const calls = [];
  const original = api.updateOrder;
  api.updateOrder = async (orderId, payload) => {
    calls.push({ orderId, payload });
    return { id: orderId, plate: payload.plate || '浙A·待登记' };
  };
  page.flushAutoPlan = () => {};
  page.flushDraft = () => {};
  try {
    page.data.intake.plate = '浙G·TEST1';
    page.scheduleAutoSaveIntake();
    page.onHide();
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].payload.plate, '浙G·TEST1');
    assert.equal(calls[0].payload.draft, true);
  } finally {
    api.updateOrder = original;
    page.cancelAutoSaveIntake();
    delete global.Page;
  }
});

test('自动草稿不带半截车牌、无效车架号和非数字里程，避免整次保存失败或写脏资料', () => {
  const page = loadPage();
  try {
    page.data.intake.plate = '浙G·TE';
    page.data.intake.vin = 'LSVAM4187C2';
    page.data.intake.mileage = '待定';
    const partial = page.autoSaveIntakePayload();
    assert.equal(partial.draft, true);
    assert.equal('plate' in partial, false);
    assert.equal('vin' in partial, false);
    assert.equal('mileage' in partial, false);

    page.data.intake.plate = '浙G·TEST1';
    page.data.intake.vin = 'LSVAM4187C2184847';
    page.data.intake.mileage = '32000 km';
    const complete = page.autoSaveIntakePayload();
    assert.equal(complete.plate, '浙G·TEST1');
    assert.equal(complete.vin, 'LSVAM4187C2184847');
    assert.equal(complete.mileage, '32000 km');
  } finally {
    delete global.Page;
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
