const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const api = require('../../services/api');

function installWx() {
  const calls = { toasts: [] };
  global.wx = {
    showToast(options) { calls.toasts.push(options); },
    chooseMedia() {}
  };
  return calls;
}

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

function loadDefinition(relativePath, globalName) {
  let definition;
  global[globalName] = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  require(file);
  return definition;
}

function setupPage() {
  installWx();
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['owner'] }, store: { id: 's_001' }, authMode: 'mock' }
  });
  const definition = loadDefinition('pages/inspect/index.js', 'Page');
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  page.refreshGroupSummaries = () => {};
  page.syncItemPhotos = () => {};
  page.schedulePersistDraft = () => {};
  page.refreshIntakeVehicleMoreSummary = () => {};
  page.decodeVinModel = () => Promise.resolve(null);
  const built = page.buildChecklist([], false, false, false);
  page.data.checklist = built.checklist;
  page.data.extras = built.extras;
  page.data.photos = [];
  page.data.orderId = 'o1';
  page.data.readOnly = false;
  page.data.intakeLocked = false;
  page.data.recordsLocked = false;
  page.data.fuelLevel = '';
  page.data.intake = {
    plate: '', vin: '', brand: '', model: '', modelYear: '', engineModel: '',
    chassisCode: '', displacement: '', gearbox: '', mileage: '', demand: '',
    ownerName: '李四', ownerPhone: ''
  };
  return page;
}

function findItem(page, checklistKey) {
  return page.allItems().find((item) => item.checklistKey === checklistKey);
}

function setupComponent() {
  const wxCalls = installWx();
  const definition = loadDefinition('components/ai-assistant/index.js', 'Component');
  const comp = Object.assign({}, definition.methods);
  comp.data = JSON.parse(JSON.stringify(definition.data));
  comp.data.orderId = 'o1';
  comp.data.node = 'precheck';
  comp.data.context = { items: [{ name: '转向灯', result: '', safety: true }] };
  comp.events = [];
  comp.wxCalls = wxCalls;
  comp.triggerEvent = function triggerEvent(name, detail) { comp.events.push({ name, detail }); };
  comp.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  return comp;
}

const VEHICLE_DRAFT = {
  plate: { value: '浙A12345', confidence: 'high', sourceIndex: 1 },
  vin: { value: 'LSVAM4187C2184847', confidence: 'high', sourceIndex: 1 },
  ownerName: { value: '张三', confidence: 'medium', sourceIndex: 1 },
  mileage: { value: '42300 km', confidence: 'high', sourceIndex: 2 },
  fuelLevel: { value: '半箱油', confidence: 'medium', sourceIndex: 2 }
};

const ASSISTANT_VIEW = {
  node: 'precheck',
  nodeLabel: '预检',
  aiUsed: true,
  model: 'qwen-vl-plus',
  notice: '',
  reply: '行驶证、仪表盘与右前轮照片',
  vehicle: VEHICLE_DRAFT,
  decoded: { brand: '大众', model: '朗逸 2021款', modelYear: '2021', engineModel: 'EA211', chassisCode: '', displacement: '', gearbox: '', source: 'aliyun' },
  checked: [
    { name: '胎纹深度、鼓包与偏磨', result: 'abnormal', bodyPart: '右前轮', note: '胎纹剩 1.5mm；建议尽快复查', confidence: 'high', sourceIndex: 1, safety: true, requiresIndividualReview: true },
    { name: '雨刮与玻璃水', result: 'normal', bodyPart: '', note: '', confidence: 'medium', sourceIndex: 2, safety: false, requiresIndividualReview: false }
  ],
  pending: ['转向灯', '远近光'],
  unclear: [{ index: 2, reason: '仪表反光' }]
};

test('车辆信息草稿只填空白字段，不覆盖已填内容', () => {
  const page = setupPage();
  const applied = page.applyAssistantDraft({ vehicle: VEHICLE_DRAFT, decoded: ASSISTANT_VIEW.decoded, checked: [] }, [], []);
  assert.equal(page.data.intake.plate, '浙A·12345');
  assert.equal(page.data.intake.vin, 'LSVAM4187C2184847');
  assert.equal(page.data.intake.mileage, '42300 km');
  assert.equal(page.data.intake.brand, '大众');
  assert.equal(page.data.intake.model, '朗逸 2021款');
  assert.equal(page.data.intake.modelYear, '2021');
  assert.equal(page.data.intake.engineModel, 'EA211');
  assert.equal(page.data.fuelLevel, '半箱油');
  // 车主姓名已有内容，保持原样。
  assert.equal(page.data.intake.ownerName, '李四');
  assert.deepEqual(applied.fields.sort(), ['brand', 'engineModel', 'fuelLevel', 'mileage', 'model', 'modelYear', 'plate', 'vin']);
  assert.deepEqual(applied.items, []);
});

test('接车信息锁定后不再回填车辆字段与油量', () => {
  const page = setupPage();
  page.data.intakeLocked = true;
  page.data.recordsLocked = true;
  const applied = page.applyAssistantDraft({ vehicle: VEHICLE_DRAFT, decoded: ASSISTANT_VIEW.decoded, checked: [] }, [], []);
  assert.deepEqual(applied.fields, []);
  assert.equal(page.data.intake.plate, '');
  assert.equal(page.data.fuelLevel, '');
});

test('检查项草稿填入空白项，异常项带处理结论并挂上依据照片', () => {
  const page = setupPage();
  const tire = findItem(page, 'tire_tread');
  const light = findItem(page, 'light_low_high');
  const wiper = findItem(page, 'wiper');
  light.result = 'normal';
  const result = {
    vehicle: {},
    decoded: null,
    checked: [
      { name: tire.name, result: 'abnormal', bodyPart: '右前轮', note: '胎纹剩 1.5mm；建议尽快复查', confidence: 'high', sourceIndex: 1 },
      { name: light.name, result: 'abnormal', bodyPart: '左前大灯', note: '不亮', confidence: 'high', sourceIndex: 1 },
      { name: wiper.name, result: 'normal', confidence: 'medium', sourceIndex: 2 }
    ]
  };
  const photos = [{ url: 'storage://a', previewUrl: 'http://a' }, { url: 'storage://b', previewUrl: 'http://b' }];
  const applied = page.applyAssistantDraft(result, [tire.name, light.name, wiper.name], photos);

  assert.deepEqual(applied.items, [tire.name, wiper.name]);
  assert.equal(tire.result, 'abnormal');
  assert.equal(tire.handling, 'now');
  assert.equal(tire.bodyPart, '右前轮');
  assert.equal(tire.note, '胎纹剩 1.5mm；建议尽快复查');
  assert.equal(tire.aiMessage, 'AI 草稿，请核对');
  assert.equal(wiper.result, 'normal');
  // 已有结果的项目不被覆盖。
  assert.equal(light.result, 'normal');
  assert.equal(light.bodyPart, '');

  assert.equal(page.data.photos.length, 1);
  assert.equal(page.data.photos[0].url, 'storage://a');
  assert.equal(page.data.photos[0].itemKey, tire.key);
  assert.equal(page.data.photos[0].caption, '右前轮 · 胎纹剩 1.5mm；建议尽快复查');
  assert.equal(page.data.photos[0].isNew, true);
});

test('锁定项、已填文字项与未举升项不接收草稿', () => {
  const page = setupPage();
  const locked = findItem(page, 'light_turn');
  const noted = findItem(page, 'light_fog');
  const lift = findItem(page, 'brake_thickness');
  locked.locked = true;
  noted.note = '店员已写';
  lift.liftBlocked = true;
  const result = {
    vehicle: {},
    decoded: null,
    checked: [locked.name, noted.name, lift.name].map((name) => ({
      name, result: 'abnormal', bodyPart: '部位', note: '现象', confidence: 'high', sourceIndex: 1
    }))
  };
  const applied = page.applyAssistantDraft(result, [locked.name, noted.name, lift.name], []);
  assert.deepEqual(applied.items, []);
  assert.equal(locked.result, '');
  assert.equal(noted.result, '');
  assert.equal(lift.result, '');
});

test('没有任何空白项时不产生变更', () => {
  const page = setupPage();
  const applied = page.applyAssistantDraft({ vehicle: {}, decoded: null, checked: [] }, [], []);
  assert.deepEqual(applied.fields, []);
  assert.deepEqual(applied.items, []);
  assert.equal(page.data.photos.length, 0);
});

test('采纳与放弃都留痕', async () => {
  const page = setupPage();
  const calls = [];
  const original = api.assistantTrace;
  api.assistantTrace = (orderId, payload) => {
    calls.push({ orderId, payload });
    return Promise.resolve({ recorded: true });
  };
  try {
    const wiper = findItem(page, 'wiper');
    page.onAssistantApply({
      detail: {
        result: { vehicle: {}, decoded: null, checked: [{ name: wiper.name, result: 'normal', confidence: 'medium', sourceIndex: 0 }] },
        itemNames: [wiper.name],
        photos: []
      }
    });
    page.onAssistantDiscard();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    api.assistantTrace = original;
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[0].orderId, 'o1');
  assert.equal(calls[0].payload.action, 'applied');
  assert.deepEqual(calls[0].payload.items, ['雨刮与玻璃水']);
  assert.equal(calls[1].payload.action, 'discarded');
  assert.equal(wiperResult(page), 'normal');
});

test('什么都没填入时不算采纳，不写留痕', () => {
  const page = setupPage();
  const calls = [];
  const original = api.assistantTrace;
  api.assistantTrace = (orderId, payload) => {
    calls.push({ orderId, payload });
    return Promise.resolve({ recorded: true });
  };
  try {
    page.onAssistantApply({
      detail: {
        result: { vehicle: {}, decoded: null, checked: [{ name: '雨刮与玻璃水', result: 'normal', confidence: 'medium', sourceIndex: 0 }] },
        itemNames: [],
        photos: []
      }
    });
  } finally {
    api.assistantTrace = original;
  }
  assert.equal(calls.length, 0);
});

function wiperResult(page) {
  return findItem(page, 'wiper').result;
}

test('打开助手时带上当前清单上下文', () => {
  const page = setupPage();
  const light = findItem(page, 'light_turn');
  light.result = 'abnormal';
  page.onAssistantOpen();
  const items = page.data.assistantContext.items;
  assert.ok(items.length > 0);
  const entry = items.find((item) => item.name === light.name);
  assert.equal(entry.result, 'abnormal');
  assert.equal(entry.safety, true);
  const wiper = items.find((item) => item.name === '雨刮与玻璃水');
  assert.equal(wiper.result, '');
  assert.equal(wiper.safety, false);
});

test('面板展示草稿来源与把握程度，并区分需逐项确认的项目', () => {
  const comp = setupComponent();
  comp.applyResult(ASSISTANT_VIEW, [{ url: 'storage://a', previewUrl: 'http://a' }, { url: 'storage://b', previewUrl: 'http://b' }]);
  const labels = comp.data.vehicleFields.map((field) => field.label);
  assert.deepEqual(labels, ['车牌', '车架号', '车主姓名', '里程', '油量', '车型']);
  assert.equal(comp.data.vehicleFields[0].sourceLabel, '第 1 张照片');
  assert.equal(comp.data.vehicleFields[0].confidenceLabel, '高');
  assert.equal(comp.data.vehicleFields[5].value, '大众 朗逸 2021款');
  assert.equal(comp.data.result.checked[0].sourceLabel, '第 1 张照片');
  assert.equal(comp.data.result.checked[0].confidenceLabel, '高');
  assert.equal(comp.data.pendingText, '转向灯、远近光');
});

test('批量填入只带可批量确认的项目，逐项填入一次一项', () => {
  const comp = setupComponent();
  comp.applyResult(ASSISTANT_VIEW, [{ url: 'storage://a' }, { url: 'storage://b' }]);

  comp.applyItem({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(comp.events.length, 1);
  assert.equal(comp.events[0].name, 'apply');
  assert.deepEqual(comp.events[0].detail.itemNames, ['胎纹深度、鼓包与偏磨']);
  assert.equal(comp.events[0].detail.photos.length, 2);
  assert.equal(comp.data.result.checked[0].applied, true);
  assert.equal(comp.data.open, false);

  comp.data.open = true;
  comp.applyAll();
  assert.equal(comp.events.length, 2);
  assert.deepEqual(comp.events[1].detail.itemNames, ['雨刮与玻璃水']);
  assert.equal(comp.data.open, false);

  comp.data.open = true;
  comp.discard();
  assert.equal(comp.events[2].name, 'discard');
  assert.equal(comp.data.result, null);
  assert.equal(comp.data.open, false);
});

test('识别请求带上节点、照片、文字与清单上下文', async () => {
  const comp = setupComponent();
  const calls = [];
  const original = api.assistantRecognize;
  api.assistantRecognize = (orderId, payload) => {
    calls.push({ orderId, payload });
    return Promise.resolve(ASSISTANT_VIEW);
  };
  comp.data.photos = [{ id: 'p1', url: 'storage://a', previewUrl: 'http://a', uploading: false, uploadError: false }];
  comp.data.text = '仪表盘';
  try {
    comp.recognize();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    api.assistantRecognize = original;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].orderId, 'o1');
  assert.equal(calls[0].payload.node, 'precheck');
  assert.equal(calls[0].payload.text, '仪表盘');
  assert.deepEqual(calls[0].payload.images, [{ url: 'storage://a' }]);
  assert.deepEqual(calls[0].payload.context, { items: [{ name: '转向灯', result: '', safety: true }] });
  assert.equal(comp.data.loading, false);
  assert.equal(comp.data.result.aiUsed, true);
});

test('没有照片也没有文字时不发起识别', () => {
  const comp = setupComponent();
  const calls = [];
  const original = api.assistantRecognize;
  api.assistantRecognize = (orderId, payload) => {
    calls.push({ orderId, payload });
    return Promise.resolve(ASSISTANT_VIEW);
  };
  try {
    comp.recognize();
  } finally {
    api.assistantRecognize = original;
  }
  assert.equal(calls.length, 0);
  assert.equal(comp.data.loading, false);
});

test('识别后追加照片：结果标记为已过期，重新识别后刷新', async () => {
  const comp = setupComponent();
  const originalUpload = api.uploadImage;
  api.uploadImage = () => Promise.resolve({ url: 'storage://new', previewUrl: 'http://new' });
  try {
    comp.applyResult(ASSISTANT_VIEW, [{ url: 'storage://a', previewUrl: 'http://a' }]);
    assert.equal(comp.data.dirty, false);
    comp.addPhoto('/tmp/new.jpg');
    assert.equal(comp.data.photos.length, 1);
    assert.equal(comp.data.dirty, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(comp.data.photos[0].url, 'storage://new');
    assert.equal(comp.data.photos[0].uploading, false);
    assert.equal(comp.data.photoFull, false);

    // 改文字同样标记为已过期；重新识别后恢复。
    comp.onTextInput({ detail: { value: '补一张仪表盘' } });
    assert.equal(comp.data.dirty, true);
    comp.applyResult(ASSISTANT_VIEW, [{ url: 'storage://new', previewUrl: 'http://new' }]);
    assert.equal(comp.data.dirty, false);
    comp.discard();
    assert.equal(comp.data.dirty, false);
  } finally {
    api.uploadImage = originalUpload;
  }
});

test('照片达到上限时提示先删一张再添加', () => {
  const comp = setupComponent();
  comp.data.photos = Array.from({ length: 9 }, (unused, index) => ({
    id: 'p' + index, url: 'storage://' + index, uploading: false, uploadError: false
  }));
  comp.choosePhotos();
  assert.equal(comp.wxCalls.toasts.length, 1);
  assert.match(comp.wxCalls.toasts[0].title, /先删一张再添加/);

  comp.removePhoto({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(comp.data.photos.length, 8);
  assert.equal(comp.data.photoFull, false);
});

test('识别失败时面板提示手工填写，不影响页面流程', async () => {
  const comp = setupComponent();
  const original = api.assistantRecognize;
  api.assistantRecognize = () => Promise.reject(new Error('网络连接异常，请稍后重试'));
  comp.data.text = '行驶证';
  try {
    comp.recognize();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    api.assistantRecognize = original;
  }
  assert.equal(comp.data.result, null);
  assert.match(comp.data.error, /网络/);
  assert.equal(comp.data.loading, false);
});
