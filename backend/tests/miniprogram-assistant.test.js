const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const api = require('../../services/api');
const { checklistItems } = require('../../constants/precheck-plan');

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
  page.autoSaveAndPlan = () => {};
  page.applyPlan = (view) => { page.landedPlan = view; };
  // 对话框来源的诉求：存进接车单、编排落地都由对话框这次结果驱动。
  const apiCalls = { updateOrder: [], generatePrecheckPlan: [] };
  page.apiCalls = apiCalls;
  api.updateOrder = (orderId, payload) => {
    apiCalls.updateOrder.push({ orderId, payload });
    return Promise.resolve({});
  };
  api.generatePrecheckPlan = (orderId, payload) => {
    apiCalls.generatePrecheckPlan.push({ orderId, payload });
    const plan = (payload && payload.plan) || {};
    return Promise.resolve({
      checks: (plan.checks || []).map((check, index) => Object.assign({}, check, {
        judgmentId: 'j' + index,
        requiresTeardown: check.method === 'teardown'
      })),
      teardownItems: [],
      fixedHints: (plan.hints || []).map((hint, index) => Object.assign({
        judgmentId: 'h' + index,
        fixedItemName: (checklistItems().find((entry) => entry.key === hint.fixedItemKey) || {}).name || '',
        confidence: 'medium',
        confidenceLabel: '把握一般'
      }, hint)),
      roadTest: plan.roadTest
        ? { decided: true, required: !!plan.roadTest.required, reason: plan.roadTest.reason || '' }
        : { decided: false, required: false, reason: '' },
      summary: {}
    });
  };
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
  comp.definition = definition;
  comp.triggerEvent = function triggerEvent(name, detail) { comp.events.push({ name, detail }); };
  comp.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  return comp;
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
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
  applicable: true,
  model: 'qwen-vl-plus',
  notice: '',
  reply: '铭牌和仪表盘都看清了。',
  details: [
    { label: '车架号', text: '已抄录 LSVAM4187C2184847' },
    { label: '仪表盘', text: '里程 42300 公里' }
  ],
  vehicle: VEHICLE_DRAFT,
  decoded: { brand: '大众', model: '朗逸 2021款', modelYear: '2021', engineModel: 'EA211', chassisCode: '', displacement: '', gearbox: '', source: 'aliyun' },
  checked: [
    { name: '胎纹深度、鼓包与偏磨', result: 'abnormal', bodyPart: '右前轮', note: '胎纹剩 1.5mm；建议尽快复查', confidence: 'high', sourceIndex: 1, safety: true, requiresIndividualReview: true },
    { name: '雨刮与玻璃水', result: 'normal', bodyPart: '', note: '', confidence: 'medium', sourceIndex: 2, safety: false, requiresIndividualReview: false }
  ],
  pending: ['转向灯', '远近光'],
  unclear: []
};

async function withRecognize(view, run) {
  const calls = [];
  const original = api.assistantRecognize;
  api.assistantRecognize = (orderId, payload) => {
    calls.push({ orderId, payload });
    return typeof view === 'function' ? view(payload) : Promise.resolve(view);
  };
  try {
    await run(calls);
  } finally {
    api.assistantRecognize = original;
  }
}

test('发送后形成一问一答，并把可应用的内容交给页面直接应用', async () => {
  const comp = setupComponent();
  comp.data.attachments = [{ id: 'a1', url: 'storage://a', previewUrl: 'http://a', uploading: false, uploadError: false }];
  comp.data.text = '行驶证和仪表盘';
  await withRecognize(ASSISTANT_VIEW, async (calls) => {
    comp.send();
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].orderId, 'o1');
    assert.equal(calls[0].payload.node, 'precheck');
    assert.equal(calls[0].payload.text, '行驶证和仪表盘');
    assert.deepEqual(calls[0].payload.images, [{ url: 'storage://a' }]);
    assert.deepEqual(calls[0].payload.context, { items: [{ name: '转向灯', result: '', safety: true }] });
    // 之前的对话由服务端读取，前端只带这一次的消息编号。
    assert.equal(calls[0].payload.history, undefined);
    assert.equal(calls[0].payload.userMessageId, comp.data.messages[0].id);
    assert.equal(calls[0].payload.replyMessageId, comp.data.messages[1].id);
  });

  assert.equal(comp.data.messages.length, 2);
  assert.equal(comp.data.messages[0].role, 'user');
  assert.equal(comp.data.messages[0].text, '行驶证和仪表盘');
  assert.equal(comp.data.messages[0].photos.length, 1);
  assert.equal(comp.data.messages[1].role, 'ai');
  assert.equal(comp.data.messages[1].status, 'done');
  assert.equal(comp.data.messages[1].text, ASSISTANT_VIEW.reply);
  assert.deepEqual(comp.data.messages[1].details, ASSISTANT_VIEW.details);
  assert.equal(comp.data.attachments.length, 0);
  assert.equal(comp.data.text, '');
  assert.equal(comp.data.sending, false);

  const applyEvent = comp.events.find((event) => event.name === 'apply');
  assert.ok(applyEvent);
  assert.equal(applyEvent.detail.messageId, comp.data.messages[1].id);
  assert.deepEqual(applyEvent.detail.photos, [{ url: 'storage://a', previewUrl: 'http://a' }]);
  assert.equal(applyEvent.detail.result, ASSISTANT_VIEW);
});

test('打开对话时加载服务端保存的对话，页面应用结果回到对应的回复里', async () => {
  const comp = setupComponent();
  const calls = [];
  const original = api.assistantMessages;
  api.assistantMessages = (orderId, node) => {
    calls.push({ orderId, node });
    return Promise.resolve({
      messages: [
        { id: 'm_1', role: 'user', text: '铭牌', photos: [{ url: 'storage://a', previewUrl: 'http://a' }], createdAt: '2026-12-19T01:00:00.000Z' },
        {
          id: 'm_2',
          role: 'ai',
          text: '已填入页面。',
          details: [{ label: '车架号', text: '已抄录' }],
          applied: { fieldsText: '车架号 LSVAM4187C2184847', itemsText: '', reviewText: '', evidenceText: '', skippedText: '' },
          createdAt: '2026-12-19T01:00:05.000Z'
        }
      ]
    });
  };
  try {
    comp.open();
    await flush();
  } finally {
    api.assistantMessages = original;
  }

  assert.deepEqual(calls, [{ orderId: 'o1', node: 'precheck' }]);
  assert.equal(comp.data.open, true);
  assert.equal(comp.data.nodeLabel, '预检');
  assert.equal(comp.data.loading, false);
  assert.equal(comp.events.filter((event) => event.name === 'open').length, 1);
  assert.deepEqual(comp.data.messages.map((message) => message.id), ['m_1', 'm_2']);
  assert.equal(comp.data.messages[0].showTime, true);
  // 5 秒内的两条消息不重复显示时间。
  assert.equal(comp.data.messages[1].showTime, false);
  assert.equal(comp.data.messages[0].photos[0].previewUrl, 'http://a');
  assert.deepEqual(comp.data.messages[1].details, [{ label: '车架号', text: '已抄录' }]);
  assert.equal(comp.data.messages[1].applied.fieldsText, '车架号 LSVAM4187C2184847');

  comp.definition.properties.applied.observer.call(comp, {
    seq: 1,
    messageId: 'm_2',
    fieldsText: '车牌 浙A·12345',
    itemsText: '',
    reviewText: '',
    evidenceText: '',
    skippedText: ''
  });
  assert.equal(comp.data.messages[1].applied.fieldsText, '车牌 浙A·12345');

  // 对不上消息的结果直接忽略。
  comp.definition.properties.applied.observer.call(comp, { seq: 2, messageId: 'm_unknown', fieldsText: '车牌 粤B12345' });
  assert.equal(comp.data.messages[1].applied.fieldsText, '车牌 浙A·12345');
});

test('对话加载失败时给出重试入口，不装作没有历史', async () => {
  const comp = setupComponent();
  const original = api.assistantMessages;
  let attempt = 0;
  api.assistantMessages = () => {
    attempt += 1;
    return attempt === 1
      ? Promise.reject(new Error('网络异常'))
      : Promise.resolve({ messages: [{ id: 'm_1', role: 'user', text: '铭牌' }] });
  };
  try {
    comp.open();
    await flush();
    assert.equal(comp.data.loadError, true);
    assert.equal(comp.data.loading, false);
    assert.equal(comp.data.messages.length, 0);

    comp.loadMessages();
    await flush();
    assert.equal(comp.data.loadError, false);
    assert.deepEqual(comp.data.messages.map((message) => message.id), ['m_1']);
  } finally {
    api.assistantMessages = original;
  }
});

test('照片还在上传时点发送会排队，传完后自动发出', async () => {
  const comp = setupComponent();
  let release;
  const originalUpload = api.uploadImage;
  api.uploadImage = () => new Promise((resolve) => { release = () => resolve({ url: 'storage://new', previewUrl: 'http://new' }); });
  comp.addAttachment('/tmp/new.jpg');
  assert.equal(comp.data.attachments[0].uploading, true);

  comp.data.text = '铭牌';
  comp.send();
  // 记下这次发送要求，既不拦截也不提示。
  assert.equal(comp.data.queued, true);
  assert.equal(comp.data.messages.length, 0);
  assert.deepEqual(comp.wxCalls.toasts, []);

  await withRecognize(ASSISTANT_VIEW, async (calls) => {
    try {
      release();
      await flush();
      await flush();
      assert.equal(comp.data.queued, false);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].payload.images, [{ url: 'storage://new' }]);
      assert.equal(comp.data.messages.length, 2);
      assert.equal(comp.data.messages[1].status, 'done');
    } finally {
      api.uploadImage = originalUpload;
    }
  });
});

test('没有内容或照片全部上传失败时不发送', () => {
  const comp = setupComponent();
  comp.send();
  assert.equal(comp.data.messages.length, 0);
  assert.match(comp.wxCalls.toasts[0].title, /请先选择照片或输入文字/);

  comp.data.attachments = [{ id: 'a1', uploading: false, uploadError: true }];
  comp.send();
  assert.match(comp.wxCalls.toasts[1].title, /上传失败/);
  assert.equal(comp.data.messages.length, 0);
});

test('与修车流程无关时只在对话里说明，不交给页面应用', async () => {
  const comp = setupComponent();
  comp.data.text = '午饭照片';
  await withRecognize({
    aiUsed: true,
    applicable: false,
    reply: '这张是午饭照片，和修车流程无关，我没有填到页面上。',
    details: []
  }, async () => {
    comp.send();
    await flush();
  });
  const reply = comp.data.messages[1];
  assert.equal(reply.status, 'done');
  assert.equal(reply.applicable, false);
  assert.match(reply.text, /无关/);
  assert.equal(comp.events.filter((event) => event.name === 'apply').length, 0);
});

test('AI 不可用或请求失败时在对话里提示手工填写，不影响页面', async () => {
  const unavailable = setupComponent();
  unavailable.data.text = '行驶证';
  await withRecognize({ aiUsed: false, applicable: false, notice: 'AI 暂不可用，请手工填写' }, async () => {
    unavailable.send();
    await flush();
  });
  assert.equal(unavailable.data.messages[1].status, 'error');
  assert.match(unavailable.data.messages[1].text, /手工填写/);
  assert.equal(unavailable.events.filter((event) => event.name === 'apply').length, 0);

  const failed = setupComponent();
  failed.data.text = '行驶证';
  const original = api.assistantRecognize;
  api.assistantRecognize = () => Promise.reject(new Error('网络连接异常，请稍后重试'));
  try {
    failed.send();
    await flush();
  } finally {
    api.assistantRecognize = original;
  }
  assert.equal(failed.data.messages[1].status, 'error');
  assert.match(failed.data.messages[1].text, /网络/);
  assert.equal(failed.data.sending, false);
});

test('附件可删除，满 9 张时提示先删一张', async () => {
  const comp = setupComponent();
  const originalUpload = api.uploadImage;
  api.uploadImage = () => Promise.resolve({ url: 'storage://new', previewUrl: 'http://new' });
  try {
    comp.addAttachment('/tmp/new.jpg');
    assert.equal(comp.data.attachments.length, 1);
    assert.equal(comp.data.attachments[0].uploading, true);
    await flush();
    assert.equal(comp.data.attachments[0].url, 'storage://new');
    assert.equal(comp.data.attachments[0].uploading, false);

    comp.removeAttachment({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(comp.data.attachments.length, 0);
  } finally {
    api.uploadImage = originalUpload;
  }

  comp.data.attachments = Array.from({ length: 9 }, (unused, index) => ({
    id: 'p' + index, url: 'storage://' + index, uploading: false, uploadError: false
  }));
  comp.choosePhotos();
  assert.match(comp.wxCalls.toasts[comp.wxCalls.toasts.length - 1].title, /先删一张再添加/);
});

test('AI 直接应用：空白字段与检查项全部填入，留证与安全项重点标记', async () => {
  const page = setupPage();
  const applied = await page.applyAssistantDraft(
    { vehicle: VEHICLE_DRAFT, decoded: ASSISTANT_VIEW.decoded, checked: ASSISTANT_VIEW.checked },
    [{ url: 'storage://a', previewUrl: 'http://a' }, { url: 'storage://b', previewUrl: 'http://b' }]
  );

  assert.equal(page.data.intake.plate, '浙A·12345');
  assert.equal(page.data.intake.vin, 'LSVAM4187C2184847');
  assert.equal(page.data.intake.mileage, '42300 km');
  assert.equal(page.data.intake.brand, '大众');
  assert.equal(page.data.intake.model, '朗逸 2021款');
  assert.equal(page.data.fuelLevel, '半箱油');
  // 车主姓名与页面已有内容不一致：不覆盖，交给店员选择。
  assert.equal(page.data.intake.ownerName, '李四');
  assert.equal(applied.conflicts.length, 1);
  assert.equal(applied.conflicts[0].kind, 'field');
  assert.equal(applied.conflicts[0].field, 'intake.ownerName');
  assert.equal(applied.conflicts[0].status, 'pending');
  assert.equal(applied.conflicts[0].currentText, '原来的车主姓名是「李四」');
  assert.equal(applied.conflicts[0].nextText, '按照您上传的照片识别，车主姓名是「张三」');

  const tire = findItem(page, 'tire_tread');
  const wiper = findItem(page, 'wiper');
  assert.equal(tire.result, 'abnormal');
  assert.equal(tire.handling, 'now');
  assert.equal(tire.bodyPart, '右前轮');
  assert.equal(tire.aiReview, 'both');
  assert.equal(wiper.result, 'normal');
  assert.equal(wiper.aiReview, '');

  assert.deepEqual(applied.fields, ['车牌', '车架号', '里程', '品牌', '车型', '年款', '发动机型号', '油量']);
  assert.deepEqual(applied.items, ['胎纹深度、鼓包与偏磨', '雨刮与玻璃水']);
  assert.match(applied.summary.fieldsText, /车牌 浙A·12345/);
  assert.match(applied.summary.itemsText, /胎纹深度、鼓包与偏磨（右前轮，异常）/);
  assert.match(applied.summary.itemsText, /雨刮与玻璃水（正常）/);
  assert.match(applied.summary.reviewText, /胎纹深度、鼓包与偏磨（安全项、需留证）/);
  assert.match(applied.summary.evidenceText, /进店里程 \/ 油量/);

  // 仪表照片挂为进店留证，异常项挂上依据照片。
  const dashboard = page.data.photos.find((photo) => photo.evidenceKind === 'dashboard');
  assert.ok(dashboard);
  assert.equal(dashboard.url, 'storage://b');
  assert.ok(page.data.photos.some((photo) => photo.itemKey === tire.key && photo.url === 'storage://a'));
});

test('已锁定与未举升的项目不改；已有结论不一致时交给店员选择', async () => {
  const page = setupPage();
  const light = findItem(page, 'light_low_high');
  const turn = findItem(page, 'light_turn');
  const brake = findItem(page, 'brake_thickness');
  light.result = 'normal';
  turn.locked = true;
  brake.liftBlocked = true;
  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [light.name, turn.name, brake.name].map((name) => ({
      name, result: 'abnormal', bodyPart: '部位', note: '现象', confidence: 'high', sourceIndex: 1
    }))
  }, []);
  assert.equal(light.result, 'normal');
  assert.equal(turn.result, '');
  assert.equal(brake.result, 'unchecked', '未举升的举升组自动记为未检');
  assert.deepEqual(applied.items, []);
  assert.match(applied.summary.skippedText, /转向灯（已锁定）/);
  assert.match(applied.summary.skippedText, /刹车片\/刹车盘厚度（未举升）/);
  assert.equal(applied.conflicts.length, 1);
  assert.equal(applied.conflicts[0].kind, 'item');
  assert.equal(applied.conflicts[0].label, '远近光');
  assert.equal(applied.conflicts[0].checklistKey, 'light_low_high');
  assert.equal(applied.conflicts[0].status, 'pending');
  assert.equal(applied.conflicts[0].currentText, '原来的检测结论是「正常」');
  assert.equal(applied.conflicts[0].nextText, '按照您上传的照片分析，结论是「异常」，部位「部位」，说明「现象」');
});

test('举升联动：说出举升组项目的发现时自动勾选举升并记录，回执告知且可撤回', async () => {
  const page = setupPage();
  const suspension = findItem(page, 'suspension');
  const brake = findItem(page, 'brake_thickness');
  assert.equal(page.data.liftDone, false);
  assert.equal(suspension.liftBlocked, true);
  assert.equal(suspension.result, 'unchecked');
  assert.equal(suspension.autoUnchecked, true);

  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    liftState: 'lifted',
    checked: [{
      checklistKey: 'suspension',
      name: suspension.name,
      result: 'abnormal',
      bodyPart: '前摆臂胶套',
      note: '胶套有些松动',
      confidence: 'high',
      sourceIndex: 0
    }]
  }, []);

  assert.equal(page.data.liftDone, true);
  assert.equal(suspension.liftBlocked, false);
  assert.equal(suspension.autoUnchecked, false);
  assert.equal(suspension.result, 'abnormal');
  assert.equal(suspension.bodyPart, '前摆臂胶套');
  assert.equal(suspension.note, '胶套有些松动');
  // 其他举升组项目一并解除阻断，等待逐项检查。
  assert.equal(brake.liftBlocked, false);
  assert.equal(brake.autoUnchecked, false);
  assert.equal(brake.result, '');
  assert.deepEqual(applied.items, [suspension.name]);
  assert.equal(applied.summary.liftText, '已勾选举升');
  assert.equal(applied.summary.undo.lift.value, false);
  assert.equal(applied.summary.undoable, true);
  // 进度里不再出现举升待做，给出明确下一步。
  assert.match(applied.summary.progressText, /还不能完成预检/);
  assert.match(applied.summary.progressText, /下一步：先检查「远近光」/);
  assert.doesNotMatch(applied.summary.progressText, /需举升|举升组未举升/);

  // 撤回后举升与检查项都回到原样。
  const undone = await page.undoAssistantApply('');
  assert.equal(undone.done, true);
  assert.ok(undone.names.includes('举升'));
  assert.equal(page.data.liftDone, false);
  assert.equal(suspension.result, 'unchecked');
  assert.equal(suspension.liftBlocked, true);
  assert.equal(suspension.bodyPart, '');
  assert.equal(suspension.note, '');
  assert.equal(brake.result, 'unchecked');
  assert.equal(brake.liftBlocked, true);
});

test('举升联动：明确说没举升时取消举升，举升组已记结论回退未检查并告知', async () => {
  const page = setupPage();
  const built = page.buildChecklist([], true, false, false);
  page.data.checklist = built.checklist;
  page.data.extras = built.extras;
  page.data.liftDone = true;
  const suspension = findItem(page, 'suspension');
  Object.assign(suspension, {
    result: 'abnormal',
    handling: 'suggest',
    handlingLabel: '建议处理',
    bodyPart: '前摆臂胶套',
    note: '胶套有些松动',
    aiApplied: true,
    aiReview: 'both',
    autoUnchecked: false
  });
  const brake = findItem(page, 'brake_thickness');
  brake.result = 'normal';
  const oilPan = findItem(page, 'oil_pan');
  assert.equal(oilPan.result, '');

  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    liftState: 'not_lifted',
    checked: [{
      checklistKey: 'suspension',
      name: suspension.name,
      result: 'abnormal',
      bodyPart: '前摆臂胶套',
      note: '胶套有些松动',
      confidence: 'high',
      sourceIndex: 0
    }]
  }, []);

  assert.equal(page.data.liftDone, false);
  assert.equal(suspension.result, 'unchecked');
  assert.equal(suspension.autoUnchecked, true);
  assert.equal(suspension.liftBlocked, true);
  assert.equal(suspension.handling, '');
  assert.equal(suspension.bodyPart, '');
  assert.equal(suspension.note, '');
  assert.equal(suspension.aiApplied, false);
  assert.equal(brake.result, 'unchecked');
  assert.equal(brake.autoUnchecked, true);
  assert.equal(brake.liftBlocked, true);
  assert.equal(oilPan.result, 'unchecked');
  assert.equal(oilPan.liftBlocked, true);
  assert.deepEqual(applied.items, []);
  assert.equal(applied.summary.skippedText, '');
  assert.match(applied.summary.liftText, /已取消举升/);
  assert.match(applied.summary.liftText, /悬挂、球头、摆臂胶套.*已改回未检查/);
  assert.equal(applied.summary.undo.lift.value, true);
  assert.equal(applied.summary.undoable, true);

  // 撤回恢复举升状态与原来的结论。
  const undone = await page.undoAssistantApply('');
  assert.equal(undone.done, true);
  assert.ok(undone.names.includes('举升'));
  assert.match(undone.names.join('、'), /悬挂、球头、摆臂胶套/);
  assert.equal(page.data.liftDone, true);
  assert.equal(suspension.result, 'abnormal');
  assert.equal(suspension.liftBlocked, false);
  assert.equal(suspension.bodyPart, '前摆臂胶套');
  assert.equal(suspension.note, '胶套有些松动');
  assert.equal(brake.result, 'normal');
  assert.equal(oilPan.result, '');
});

test('举升联动：举升状态没变化时不产生举升回执，也不占撤回快照', async () => {
  const page = setupPage();
  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    liftState: 'not_lifted',
    checked: []
  }, []);
  assert.equal(page.data.liftDone, false);
  assert.equal(applied.summary.liftText, '');
  assert.equal(applied.summary.undo, undefined);
  assert.equal(applied.summary.undoable, undefined);
});

test('下一步与结论待明确写进应用结果', async () => {
  const page = setupPage();
  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [],
    nextSteps: [{
      name: '发动机渗油',
      kind: 'teardown',
      text: '需拆检才能确定：拆发动机油底壳，看密封垫（已生成拆检项，待车主授权）'
    }],
    unclear: ['转向灯']
  }, []);
  assert.match(applied.summary.nextText, /「发动机渗油」需拆检才能确定：拆发动机油底壳/);
  assert.match(applied.summary.unclearText, /「转向灯」只写了需要进一步检测/);
});

test('结论一致时只补空白的部位与说明，不算冲突', async () => {
  const page = setupPage();
  const light = findItem(page, 'light_low_high');
  light.result = 'normal';
  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [{ name: '远近光', result: 'normal', bodyPart: '左前大灯', note: '近光正常', confidence: 'high', sourceIndex: 1 }]
  }, []);
  assert.equal(applied.conflicts.length, 0);
  assert.deepEqual(applied.items, []);
  assert.equal(light.bodyPart, '左前大灯');
  assert.equal(light.note, '近光正常');
});

test('按清单编号对应检查项：文字不一致也算同一项', async () => {
  const page = setupPage();
  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [{
      checklistKey: 'body_parts',
      name: '划痕',
      result: 'abnormal',
      bodyPart: '右前翼子板',
      note: '约 10cm 划痕',
      confidence: 'high',
      sourceIndex: 1
    }]
  }, [{ url: 'storage://a', previewUrl: 'http://a' }]);
  const body = findItem(page, 'body_parts');
  assert.equal(body.result, 'abnormal');
  assert.equal(body.bodyPart, '右前翼子板');
  assert.deepEqual(applied.items, ['车身划痕、漆面与外观件']);
  assert.equal(page.data.extras.length, 0);
});

test('清单之外的发现另建症状检测项，标注 AI 推荐并可删除', async () => {
  const page = setupPage();
  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [],
    custom: [{
      name: '发动机烧机油',
      result: 'abnormal',
      bodyPart: '发动机',
      note: '排气管有蓝烟',
      confidence: 'medium',
      sourceIndex: 1
    }]
  }, [{ url: 'storage://a', previewUrl: 'http://a' }]);

  const extra = page.data.extras.find((item) => item.name === '发动机烧机油');
  assert.ok(extra);
  assert.equal(extra.groupName, '症状检测');
  assert.equal(extra.result, 'abnormal');
  assert.equal(extra.bodyPart, '发动机');
  assert.equal(extra.aiAssistant, true);
  assert.deepEqual(applied.custom, ['发动机烧机油']);
  assert.match(applied.summary.customText, /发动机烧机油（发动机，异常）/);
  assert.ok(page.data.photos.some((photo) => photo.itemKey === extra.key && photo.url === 'storage://a'));

  page.removeAssistantItem({ currentTarget: { dataset: { itemKey: extra.key } } });
  assert.equal(page.data.extras.some((item) => item.name === '发动机烧机油'), false);
  assert.equal(page.data.photos.some((photo) => photo.itemKey === extra.key), false);

  // 删除后本次不再加回。
  await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [],
    custom: [{ name: '发动机烧机油', result: 'abnormal', confidence: 'medium', sourceIndex: 1 }]
  }, []);
  assert.equal(page.data.extras.some((item) => item.name === '发动机烧机油'), false);
});

test('对话框里说的诉求与故障条件填进接车单，编排由对话框这次结果落地，不再走页面自动编排', async () => {
  const page = setupPage();
  let autoPlanned = 0;
  page.autoSaveAndPlan = () => { autoPlanned += 1; };
  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [],
    intake: { demand: '刹车时有异响', symptomCondition: '冷车启动时' },
    plan: {
      checks: [{ name: '冷车启动时检查发动机异响', purpose: '确认异响来源', beyondFixed: '固定项只查静止状态', method: 'visual' }],
      roadTest: { required: false, reason: '异响只在冷车启动时出现' }
    }
  }, []);
  assert.equal(page.data.intake.demand, '刹车时有异响');
  assert.equal(page.data.symptomCondition, '冷车启动时');
  assert.deepEqual(applied.fields, ['车主诉求', '故障出现时间与条件']);
  assert.match(applied.summary.fieldsText, /车主诉求 刹车时有异响/);
  assert.match(applied.summary.fieldsText, /故障出现时间与条件 冷车启动时/);
  assert.equal(autoPlanned, 0, '对话框来源的诉求不再触发页面「AI 检测建议」');
  assert.equal(page.apiCalls.updateOrder.length, 1);
  assert.equal(page.apiCalls.updateOrder[0].payload.demand, '刹车时有异响');
  assert.equal(page.apiCalls.generatePrecheckPlan.length, 1);
  assert.equal(page.apiCalls.generatePrecheckPlan[0].payload.plan.checks[0].name, '冷车启动时检查发动机异响');
  assert.ok(page.landedPlan);
  assert.match(applied.summary.planText, /已编排 1 项：冷车启动时检查发动机异响/);
  assert.doesNotMatch(applied.summary.planText, /路试/);
});

test('对话框只给固定项加强提示时随编排落地并回执，不新建检查项', async () => {
  const page = setupPage();
  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [],
    plan: {
      checks: [],
      hints: [{ fixedItemKey: 'brake_thickness', text: '冷车轻踩刹车听异响时重点复看', confidence: 'high' }],
      roadTest: null
    }
  }, []);
  assert.equal(page.apiCalls.generatePrecheckPlan.length, 1);
  assert.deepEqual(page.apiCalls.generatePrecheckPlan[0].payload.plan.hints.map((hint) => hint.fixedItemKey), ['brake_thickness']);
  assert.equal(page.landedPlan.fixedHints.length, 1);
  assert.equal(page.landedPlan.fixedHints[0].fixedItemKey, 'brake_thickness');
  assert.equal(page.landedPlan.fixedHints[0].text, '冷车轻踩刹车听异响时重点复看');
  assert.equal(applied.summary.planText, '已在「刹车片/刹车盘厚度」下加提示');
  assert.deepEqual(applied.summary.plan.hints.map((hint) => hint.fixedItemKey), ['brake_thickness']);
});

test('已有编排不在对话里重复回执', async () => {
  const page = setupPage();
  const existing = [
    { name: '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套', deleted: false },
    { name: '路试中分段测试：匀速20km/h、40km/h、60km/h巡航及收油滑行时监听底盘异响频率与位置', deleted: false }
  ];
  page.data.plan.checks = existing;
  page.data.plan.roadTest = { decided: true, required: true, reason: '底盘异响' };
  page.data.extras = existing.map((check, index) => ({ name: check.name, aiJudgmentId: 'aj' + index }));
  const original = api.generatePrecheckPlan;
  api.generatePrecheckPlan = () => Promise.resolve({
    checks: existing,
    teardownItems: [],
    roadTest: { decided: true, required: true, reason: '底盘异响' },
    summary: {}
  });
  try {
    const applied = await page.applyAssistantDraft({
      vehicle: {},
      decoded: null,
      checked: [],
      plan: {
        checks: [{ name: '举升检查底盘悬挂胶套及球头', purpose: '确认松动', beyondFixed: '固定项不含举升间隙检查', method: 'lift' }],
        roadTest: { required: true, reason: '底盘异响' }
      }
    }, []);
    assert.equal(applied.summary.planText, '', '旧编排与已定路试不重复回显');
  } finally {
    api.generatePrecheckPlan = original;
  }
});

test('新编排只回执前两项并截断过长名称，本轮才需要路试时一并回执', async () => {
  const page = setupPage();
  const original = api.generatePrecheckPlan;
  api.generatePrecheckPlan = () => Promise.resolve({
    checks: [
      { name: '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套', deleted: false },
      { name: '路试中分段测试：匀速20km/h、40km/h、60km/h巡航及收油滑行时监听底盘异响频率与位置', deleted: false },
      { name: '举升检查底盘悬挂胶套及球头', deleted: false }
    ],
    teardownItems: [],
    roadTest: { decided: true, required: true, reason: '底盘异响' },
    summary: {}
  });
  try {
    const applied = await page.applyAssistantDraft({
      vehicle: {},
      decoded: null,
      checked: [],
      plan: {
        checks: [{ name: '举升检查底盘悬挂胶套及球头', purpose: '确认松动', beyondFixed: '固定项不含举升间隙检查', method: 'lift' }],
        roadTest: { required: true, reason: '底盘异响' }
      }
    }, []);
    assert.match(applied.summary.planText, /^已编排 3 项：/);
    assert.match(applied.summary.planText, /等；并安排路试$/);
    assert.ok(applied.summary.planText.length < 80, `编排回执过长：${applied.summary.planText}`);
  } finally {
    api.generatePrecheckPlan = original;
  }
});

test('先落地这次编排出来的检测项，再把结论挂上去', async () => {
  const page = setupPage();
  page.applyPlan = (view) => {
    page.landedPlan = view;
    page.data.extras = page.data.extras.concat([{
      key: 'plan_1',
      name: '冷车启动时检查发动机异响',
      groupName: '症状检测',
      checklistKey: '',
      result: '',
      handling: '',
      handlingLabel: '',
      handlingDescription: '',
      note: '',
      bodyPart: '',
      safety: false,
      liftBlocked: false,
      locked: false,
      defaultAction: 'suggest',
      aiState: 'idle',
      aiApplied: false,
      aiReview: '',
      aiJudgmentId: 'j0',
      aiAssistant: false
    }]);
  };
  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [{
      name: '冷车启动时检查发动机异响',
      result: 'abnormal',
      bodyPart: '发动机舱',
      note: '启动瞬间有哒哒声',
      confidence: 'high',
      sourceIndex: 1
    }],
    intake: { demand: '冷车启动时有异响' },
    plan: {
      checks: [{ name: '冷车启动时检查发动机异响', purpose: '确认异响来源', beyondFixed: '固定项只查静止状态', method: 'visual' }],
      roadTest: null
    }
  }, [{ url: 'storage://a', previewUrl: 'http://a' }]);

  const landed = page.data.extras.find((item) => item.name === '冷车启动时检查发动机异响');
  assert.equal(landed.result, 'abnormal');
  assert.equal(landed.bodyPart, '发动机舱');
  assert.deepEqual(applied.items, ['冷车启动时检查发动机异响']);
  // 结论挂到了编排出来的项目上，不再另建清单外发现。
  assert.deepEqual(applied.custom, []);
  assert.equal(page.data.extras.length, 1);
});

test('诉求与页面已有内容不一致时，采用新结论后才落地编排', async () => {
  const page = setupPage();
  const original = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: false });
  try {
    page.data.intake.demand = '常规保养';
    await page.onAssistantApply({
      detail: {
        messageId: 'm1',
        result: {
          vehicle: {},
          decoded: null,
          checked: [],
          intake: { demand: '冷车启动时有异响' },
          plan: {
            checks: [{ name: '冷车启动时检查发动机异响', purpose: '确认异响来源', beyondFixed: '固定项只查静止状态', method: 'visual' }],
            roadTest: null
          }
        },
        photos: []
      }
    });
    assert.equal(page.data.intake.demand, '常规保养');
    assert.equal(page.apiCalls.generatePrecheckPlan.length, 0, '待店员选择前不落地编排');
    const conflict = page.data.assistantApplied.conflicts[0];
    assert.equal(conflict.field, 'intake.demand');

    await page.onAssistantResolve({ detail: { messageId: 'm1', conflictId: conflict.id, decision: 'accept' } });
    assert.equal(page.data.intake.demand, '冷车启动时有异响');
    assert.equal(page.apiCalls.updateOrder.length, 1);
    assert.equal(page.apiCalls.generatePrecheckPlan.length, 1);
    assert.equal(page.data.assistantApplied.conflicts[0].status, 'accepted');
  } finally {
    api.assistantTrace = original;
  }
});

test('结论不一致时由店员选择：采用新结论写回页面，保留原结论不动', async () => {
  const page = setupPage();
  const calls = [];
  const original = api.assistantTrace;
  api.assistantTrace = (orderId, payload) => {
    calls.push({ orderId, payload });
    return Promise.resolve({ recorded: false });
  };
  try {
    const light = findItem(page, 'light_low_high');
    light.result = 'normal';
    await page.onAssistantApply({
      detail: {
        messageId: 'm1',
        result: {
          vehicle: {},
          decoded: null,
          checked: [{ name: '远近光', result: 'abnormal', bodyPart: '左前大灯', note: '近光不亮', confidence: 'high', sourceIndex: 1 }]
        },
        photos: [{ url: 'storage://a', previewUrl: 'http://a' }]
      }
    });
    assert.equal(light.result, 'normal');
    const conflict = page.data.assistantApplied.conflicts[0];
    assert.equal(conflict.status, 'pending');

    await page.onAssistantResolve({ detail: { messageId: 'm1', conflictId: conflict.id, decision: 'accept' } });
    assert.equal(light.result, 'abnormal');
    assert.equal(light.bodyPart, '左前大灯');
    assert.equal(light.note, '近光不亮');
    assert.equal(page.data.assistantApplied.conflicts[0].status, 'accepted');
    assert.ok(page.data.photos.some((photo) => photo.itemKey === light.key && photo.url === 'storage://a'));

    const wiper = findItem(page, 'wiper');
    wiper.result = 'normal';
    await page.onAssistantApply({
      detail: {
        messageId: 'm2',
        result: {
          vehicle: {},
          decoded: null,
          checked: [{ name: '雨刮与玻璃水', result: 'abnormal', bodyPart: '主驾雨刮', note: '刮不干净', confidence: 'high', sourceIndex: 0 }]
        },
        photos: []
      }
    });
    const second = page.data.assistantApplied.conflicts[0];
    await page.onAssistantResolve({ detail: { messageId: 'm2', conflictId: second.id, decision: 'keep' } });
    assert.equal(wiper.result, 'normal');
    assert.equal(page.data.assistantApplied.conflicts[0].status, 'kept');
    // 每条回复各存一次应用结果，选择后再存一次。
    assert.equal(calls.length, 4);
  } finally {
    api.assistantTrace = original;
  }
});

test('对话加载后把待选择的冲突接回页面', async () => {
  const page = setupPage();
  const light = findItem(page, 'light_low_high');
  light.result = 'normal';
  page.onAssistantLoaded({
    detail: {
      messages: [{
        id: 'm1',
        applied: {
          fieldsText: '',
          itemsText: '',
          conflicts: [{
            id: 'c1',
            kind: 'item',
            label: '远近光',
            currentText: '正常',
            nextText: '异常 · 左前大灯',
            status: 'pending',
            checklistKey: 'light_low_high',
            name: '远近光',
            result: 'abnormal',
            bodyPart: '左前大灯',
            note: '近光不亮',
            photoUrl: '',
            photoPreviewUrl: ''
          }]
        }
      }]
    }
  });
  await page.onAssistantResolve({ detail: { messageId: 'm1', conflictId: 'c1', decision: 'accept' } });
  assert.equal(light.result, 'abnormal');
  assert.equal(page.data.assistantApplied.messageId, 'm1');
  assert.equal(page.data.assistantApplied.conflicts[0].status, 'accepted');
});

test('接车信息锁定时车辆字段不再改动', async () => {
  const page = setupPage();
  page.data.intakeLocked = true;
  page.data.recordsLocked = true;
  const applied = await page.applyAssistantDraft({ vehicle: VEHICLE_DRAFT, decoded: ASSISTANT_VIEW.decoded, checked: [] }, []);
  assert.deepEqual(applied.fields, []);
  assert.equal(page.data.intake.plate, '');
  assert.equal(page.data.fuelLevel, '');
  assert.match(applied.summary.skippedText, /车牌（接车信息已锁定）/);
});

test('应用结果回到对话，并连同结果一起存回服务端', async () => {
  const page = setupPage();
  const calls = [];
  const original = api.assistantTrace;
  api.assistantTrace = (orderId, payload) => {
    calls.push({ orderId, payload });
    return Promise.resolve({ recorded: true });
  };
  try {
    await page.onAssistantApply({
      detail: {
        messageId: 'm1',
        result: { vehicle: VEHICLE_DRAFT, decoded: null, checked: ASSISTANT_VIEW.checked },
        photos: [{ url: 'storage://a', previewUrl: 'http://a' }, { url: 'storage://b', previewUrl: 'http://b' }]
      }
    });
    assert.equal(page.data.assistantApplied.seq, 1);
    assert.equal(page.data.assistantApplied.messageId, 'm1');
    assert.match(page.data.assistantApplied.fieldsText, /车牌 浙A·12345/);
    assert.match(page.data.assistantApplied.reviewText, /安全项、需留证/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].orderId, 'o1');
    assert.equal(calls[0].payload.messageId, 'm1');
    assert.equal(calls[0].payload.fields[0], '车牌');
    assert.deepEqual(calls[0].payload.items, ['胎纹深度、鼓包与偏磨', '雨刮与玻璃水']);
    assert.equal(calls[0].payload.summary.fieldsText, page.data.assistantApplied.fieldsText);
    assert.equal(calls[0].payload.summary.reviewText, page.data.assistantApplied.reviewText);

    // 没有任何可应用内容时也要把结果存回这条回复，下次打开仍能看到。
    await page.onAssistantApply({ detail: { messageId: 'm2', result: { vehicle: {}, decoded: null, checked: [] }, photos: [] } });
    assert.equal(page.data.assistantApplied.seq, 2);
    assert.equal(page.data.assistantApplied.messageId, 'm2');
    assert.equal(page.data.assistantApplied.fieldsText, '');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].payload.messageId, 'm2');
    assert.deepEqual(calls[1].payload.fields, []);
    assert.deepEqual(calls[1].payload.items, []);
  } finally {
    api.assistantTrace = original;
  }
});

test('店员动手修改后，AI 的重点标记随之取消', async () => {
  const page = setupPage();
  await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [{ name: '转向灯', result: 'normal', confidence: 'high', sourceIndex: 0 }]
  }, []);
  const turn = findItem(page, 'light_turn');
  assert.equal(turn.aiReview, 'safety');
  const ref = page.itemRefs().find((entry) => entry.item === turn);
  const matched = ref.path.match(/checklist\[(\d+)\]\.items\[(\d+)\]/);
  page.setResult({
    currentTarget: { dataset: { list: 'checklist', gi: Number(matched[1]), ii: Number(matched[2]), result: 'abnormal' } }
  });
  assert.equal(turn.result, 'abnormal');
  assert.equal(turn.aiReview, '');
});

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
  assert.equal(entry.checklistKey, 'light_turn');
  const wiper = items.find((item) => item.name === '雨刮与玻璃水');
  assert.equal(wiper.result, '');
  assert.equal(wiper.safety, false);
  assert.equal(wiper.checklistKey, 'wiper');
  assert.equal(wiper.liftRequired, false);
  assert.equal(page.data.assistantContext.liftDone, false);
  const suspension = items.find((item) => item.checklistKey === 'suspension');
  assert.equal(suspension.liftRequired, true);
});

test('应用结果里的冲突条目带上所属消息编号，旧对话补齐默认字段', async () => {
  const comp = setupComponent();
  const original = api.assistantMessages;
  api.assistantMessages = () => Promise.resolve({
    messages: [{
      id: 'm_2',
      role: 'ai',
      text: '已填入页面。',
      applied: { fieldsText: '车牌 浙A·12345', itemsText: '', reviewText: '', evidenceText: '', skippedText: '' }
    }]
  });
  try {
    comp.open();
    await flush();
  } finally {
    api.assistantMessages = original;
  }
  assert.deepEqual(comp.data.messages[0].applied.conflicts, []);
  assert.equal(comp.data.messages[0].applied.customText, '');
  assert.equal(comp.data.messages[0].applied.liftText, '');
  // 页面据此接回每条回复的应用结果。
  const loaded = comp.events.find((event) => event.name === 'loaded');
  assert.ok(loaded);
  assert.equal(loaded.detail.messages[0].id, 'm_2');

  comp.definition.properties.applied.observer.call(comp, {
    seq: 1,
    messageId: 'm_2',
    fieldsText: '',
    itemsText: '',
    conflicts: [{ id: 'c1', kind: 'item', label: '远近光', currentText: '正常', nextText: '异常 · 左前大灯', status: 'pending' }]
  });
  const applied = comp.data.messages[0].applied;
  assert.equal(applied.conflicts.length, 1);
  assert.equal(applied.conflicts[0].messageId, 'm_2');
});

test('冲突条目由店员选择，交给页面写回或保留', () => {
  const comp = setupComponent();
  comp.resolveConflict({ currentTarget: { dataset: { messageId: 'm_2', conflictId: 'c1', decision: 'accept' } } });
  comp.resolveConflict({ currentTarget: { dataset: { messageId: 'm_2', conflictId: 'c2', decision: 'keep' } } });
  const events = comp.events.filter((event) => event.name === 'resolve');
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].detail, { messageId: 'm_2', conflictId: 'c1', decision: 'accept' });
  assert.deepEqual(events[1].detail, { messageId: 'm_2', conflictId: 'c2', decision: 'keep' });
});

test('进度、推荐报价与进入报价的按钮由应用结果驱动，店员的选择交回页面', () => {
  const comp = setupComponent();
  comp.data.messages = [{ id: 'm_2', role: 'ai', applied: null }];
  comp.attachApplied({
    seq: 1,
    messageId: 'm_2',
    progressText: '这次记录 1 项检查结果。还缺：必检项未完成 2 项。还不能完成预检：必检项未完成 2 项',
    quoteText: '更换前刹车片（依据：预检异常 · 刹车片厚度；磨损接近极限）',
    advance: { status: 'blocked', choices: ['continue', 'force'], hint: '预检还没满足完成条件' }
  });

  const applied = comp.data.messages[0].applied;
  assert.match(applied.progressText, /必检项未完成/);
  assert.match(applied.quoteText, /更换前刹车片/);
  assert.equal(applied.advance.status, 'blocked');
  assert.deepEqual(applied.advance.choices.map((choice) => choice.action), ['continue', 'force']);
  assert.deepEqual(applied.advance.choices.map((choice) => choice.label), ['继续预检', '仍然报价']);

  comp.chooseAdvance({ currentTarget: { dataset: { messageId: 'm_2', action: 'continue' } } });
  comp.chooseAdvance({ currentTarget: { dataset: { messageId: 'm_2', action: 'force' } } });
  comp.chooseAdvance({ currentTarget: { dataset: { messageId: 'm_2', action: 'quote' } } });
  // 认不出的动作不交给页面。
  comp.chooseAdvance({ currentTarget: { dataset: { messageId: 'm_2', action: 'unknown' } } });
  const events = comp.events.filter((event) => event.name === 'advance');
  assert.deepEqual(events.map((event) => event.detail), [
    { messageId: 'm_2', action: 'continue' },
    { messageId: 'm_2', action: 'force' },
    { messageId: 'm_2', action: 'quote' }
  ]);

  // 推进之后给出报价页入口，报价仍由店员自己进去确认。
  const navigated = [];
  global.wx.navigateTo = (options) => { navigated.push(options); };
  comp.attachApplied({
    seq: 2,
    messageId: 'm_2',
    advance: { status: 'done', choices: [], quoteUrl: '/pages/quote/edit/index?id=o1' }
  });
  assert.equal(comp.data.messages[0].applied.advance.choices.length, 0);
  comp.openQuotePage({ currentTarget: { dataset: { url: '/pages/quote/edit/index?id=o1' } } });
  assert.deepEqual(navigated, [{ url: '/pages/quote/edit/index?id=o1' }]);

  // 旧应用结果没有这些字段时补默认值，不渲染按钮。
  comp.attachApplied({ seq: 3, messageId: 'm_2', fieldsText: '车牌 浙A·12345' });
  assert.equal(comp.data.messages[0].applied.progressText, '');
  assert.equal(comp.data.messages[0].applied.liftText, '');
  assert.equal(comp.data.messages[0].applied.quoteText, '');
  assert.equal(comp.data.messages[0].applied.advance, null);
});

test('每次应用后盘点进度：这次做了什么、还缺什么、为什么还不能完成预检', async () => {
  const page = setupPage();
  page.data.plan.teardownItems = [{ part: '前刹车分泵', result: '', authorizationStatus: 'pending' }];
  const applied = await page.applyAssistantDraft(
    { vehicle: VEHICLE_DRAFT, decoded: null, checked: ASSISTANT_VIEW.checked },
    [{ url: 'storage://a', previewUrl: 'http://a' }, { url: 'storage://b', previewUrl: 'http://b' }]
  );

  // 默认只给简短结论和一个明确下一步，不把全部缺口长列出来，也不重复进度里的结论。
  assert.match(applied.summary.progressText, /这次/);
  assert.match(applied.summary.progressText, /记录 2 项检查结果/);
  assert.match(applied.summary.progressText, /还不能完成预检：必检项未完成 \d+ 项、车主诉求未填/);
  assert.match(applied.summary.progressText, /下一步：先检查「[^」]+」/);
  assert.doesNotMatch(applied.summary.progressText, /还缺：/);
  assert.doesNotMatch(applied.summary.progressText, /这次没有可填入的内容/);
  assert.doesNotMatch(applied.summary.progressText, /需拆检的项未获车主授权/);
  assert.doesNotMatch(applied.summary.progressText, /举升组未举升/);
  // 文案里不用「AI / 页面」这类标签区分来源。
  assert.doesNotMatch(applied.summary.progressText, /AI|页面/);
  assert.equal(applied.summary.advance.status, 'blocked');
  assert.deepEqual(applied.summary.advance.choices, ['quote']);
  assert.equal(applied.summary.advance.hint, '');

  // 异常项没写部位与说明、接车信息没填时也要点名，并给出最该先做的一步。
  page.data.intake.plate = '';
  page.data.intake.mileage = '';
  const missing = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [{ name: '刹车灯', result: 'abnormal', bodyPart: '', note: '', confidence: 'high', sourceIndex: 0 }]
  }, []);
  assert.match(missing.summary.progressText, /异常项证据不全/);
  assert.match(missing.summary.progressText, /车牌、进店里程、车主诉求未填/);
  assert.match(missing.summary.progressText, /下一步：给「刹车灯」补/);

  // 已有「下一步」条时进度不再重复同一条下一步。
  const followed = setupPage();
  const withNext = await followed.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [{ name: '刹车灯', result: 'abnormal', bodyPart: '左后', note: '灯泡不亮', confidence: 'high', sourceIndex: 0 }],
    nextSteps: [{ name: '刹车灯', text: '还需补拍照片：正后方清晰特写' }]
  }, []);
  assert.match(withNext.summary.nextText, /还需补拍照片/);
  assert.match(withNext.summary.progressText, /还不能完成预检/);
  assert.doesNotMatch(withNext.summary.progressText, /下一步：/);

  // 店员主动问还缺什么时才展开完整缺口。
  const asked = await page.applyAssistantDraft({ vehicle: {}, decoded: null, checked: [], intent: 'ask' }, []);
  assert.match(asked.summary.progressText, /还缺：/);
  assert.match(asked.summary.progressText, /必检项未完成/);
  assert.match(asked.summary.progressText, /异常项证据不全/);
  assert.match(asked.summary.progressText, /需拆检的项未获车主授权/);
  assert.match(asked.summary.progressText, /举升组未举升/);
  assert.match(asked.summary.progressText, /车主诉求未填/);
  assert.match(asked.summary.progressText, /还不能完成预检/);
  assert.match(asked.summary.advance.hint, /预检还没满足完成条件/);

  // 只剩非常少的待做项时直接点名。
  const few = setupPage();
  satisfyPrecheck(few);
  findItem(few, 'light_turn').result = '';
  const almost = few.assistantProgress();
  assert.match(almost.text, /必检项未完成 1 项（转向灯）/);
  assert.equal(almost.advance.status, 'blocked');
});

function satisfyPrecheck(page) {
  page.data.intake.plate = '浙A·12345';
  page.data.intake.mileage = '42300 km';
  page.data.intake.demand = '刹车时有异响';
  page.allItems().forEach((item) => {
    if (item.result) return;
    item.result = item.liftBlocked ? 'unchecked' : 'normal';
  });
}

test('进入报价先按完成预检校验：不通过时列明缺什么，并给出继续预检与仍然报价', async () => {
  const page = setupPage();
  const toasts = [];
  const saveCalls = [];
  const draftCalls = [];
  const originalTrace = api.assistantTrace;
  const originalDraft = api.generateQuoteDraft;
  global.wx.showToast = (options) => { toasts.push(options); };
  page.saveAll = (patch) => { saveCalls.push(patch); return Promise.resolve({}); };
  page.clearDraft = () => {};
  api.assistantTrace = () => Promise.resolve({ recorded: false });
  api.generateQuoteDraft = (orderId, payload) => {
    draftCalls.push({ orderId, payload });
    return Promise.resolve({ judgments: [] });
  };
  try {
    await page.onAssistantAdvance({ detail: { messageId: 'm1', action: 'quote' } });
    const blocked = page.data.assistantApplied;
    assert.equal(blocked.advance.status, 'blocked');
    assert.deepEqual(blocked.advance.choices, ['continue', 'force']);
    assert.match(blocked.progressText, /还不能完成预检/);
    assert.match(blocked.progressText, /必检项未完成/);
    assert.equal(draftCalls.length, 0, '校验不通过时不起草推荐报价');
    assert.equal(saveCalls.length, 0, '校验不通过时不做完成预检');

    // 继续预检：只提示，不改状态。
    const before = JSON.stringify(page.data.assistantApplied);
    await page.onAssistantAdvance({ detail: { messageId: 'm1', action: 'continue' } });
    assert.equal(JSON.stringify(page.data.assistantApplied), before);
    assert.equal(saveCalls.length, 0);
    assert.match(toasts[toasts.length - 1].title, /继续预检/);

    // 仍然报价：放行起草推荐报价单，不补做预检，报价页带强行标记。
    await page.onAssistantAdvance({ detail: { messageId: 'm1', action: 'force' } });
    assert.equal(saveCalls.length, 0);
    assert.equal(draftCalls.length, 1);
    assert.deepEqual(draftCalls[0].payload, { forceWithoutPrecheck: true });
    const forced = page.data.assistantApplied;
    assert.equal(forced.advance.status, 'done');
    assert.match(forced.advance.hint, /仍然报价/);
    assert.equal(forced.advance.quoteUrl, '/pages/quote/edit/index?id=o1&force=1');
  } finally {
    api.assistantTrace = originalTrace;
    api.generateQuoteDraft = originalDraft;
  }
});

test('满足完成条件时确认后完成预检、推进到报价并给出推荐报价单', async () => {
  const page = setupPage();
  satisfyPrecheck(page);
  const saveCalls = [];
  const draftCalls = [];
  const originalTrace = api.assistantTrace;
  const originalDraft = api.generateQuoteDraft;
  page.saveAll = (patch) => { saveCalls.push(patch); return Promise.resolve({}); };
  page.clearDraft = () => {};
  api.assistantTrace = () => Promise.resolve({ recorded: false });
  api.generateQuoteDraft = (orderId, payload) => {
    draftCalls.push({ orderId, payload });
    return Promise.resolve({
      judgments: [{
        name: '更换前刹车片',
        sourceLabel: '预检异常',
        sourceItemName: '刹车片厚度',
        basis: '磨损接近极限',
        status: 'pending'
      }]
    });
  };
  try {
    await page.onAssistantAdvance({ detail: { messageId: 'm1', action: 'quote' } });
    assert.equal(saveCalls.length, 1);
    assert.equal(saveCalls[0].complete, true);
    assert.equal(saveCalls[0].inspectState, 'done');
    assert.equal(page.data.precheckCompleted, true);
    assert.deepEqual(draftCalls[0].payload, {});

    const summary = page.data.assistantApplied;
    assert.match(summary.quoteText, /更换前刹车片（依据：预检异常 · 刹车片厚度；磨损接近极限）/);
    assert.match(summary.progressText, /预检已满足完成条件/);
    assert.equal(summary.advance.status, 'done');
    assert.equal(summary.advance.quoteUrl, '/pages/quote/edit/index?id=o1');
  } finally {
    api.assistantTrace = originalTrace;
    api.generateQuoteDraft = originalDraft;
  }
});

// ---------- 各节点通用：进度盘点、进入下一步与推进 ----------
// 页面桩：同一套写法加载各节点页面，data 按用例需要直接铺好。
function setupAssistantPage(relativePath, data) {
  installWx();
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['owner'] }, store: { id: 's_001' }, authMode: 'mock' }
  });
  const definition = loadDefinition(relativePath, 'Page');
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  page.calls = [];
  page.toasts = [];
  global.wx.showToast = (options) => page.toasts.push(options);
  Object.assign(page.data, data || {});
  page.orderId = page.data.orderId || '';
  return page;
}

// 未通过的节点不提供任何绕过按钮，只留「继续补齐」。
function assertNoBypass(page) {
  const advance = page.data.assistantApplied && page.data.assistantApplied.advance;
  if (!advance) return;
  assert.ok(!advance.choices.includes('force'), '不提供仍然提交');
  assert.ok(!advance.choices.includes('quote'), '不提供进入报价');
}

function workItem(overrides) {
  return Object.assign({
    quoteLineId: 'l1',
    name: '更换前刹车片',
    note: '',
    actionBasis: '',
    actionBasisNote: '',
    needsActionBasis: false,
    requiresFinish: true,
    supplyType: 'service',
    oldPartsStatus: '',
    oldPartPhotoIds: [],
    completedAt: 0,
    editable: true,
    locked: false,
    saving: false,
    auditMissing: [],
    photoChecks: [],
    visionMessage: '',
    groups: [
      { kind: 'finish', label: '完工照', required: true, photos: [] },
      { kind: 'new_part', photos: [] },
      { kind: 'old_part', photos: [] }
    ]
  }, overrides);
}

test('组件：按钮文案优先用页面给的标签，下一步入口既能用 nextUrl 也兼容 quoteUrl', () => {
  const comp = setupComponent();
  comp.data.node = 'work';
  comp.data.messages = [{ id: 'm_1', role: 'ai', applied: null }];
  comp.attachApplied({
    seq: 1,
    messageId: 'm_1',
    progressText: '施工已全部完工，可以提交质检',
    advance: {
      status: 'ready',
      choices: ['next', 'continue'],
      nextLabel: '提交质检',
      continueLabel: '继续施工',
      nextUrl: '/pages/handover/index?id=o1',
      nextUrlLabel: '去交车页'
    }
  });
  let applied = comp.data.messages[0].applied;
  assert.deepEqual(applied.advance.choices.map((choice) => choice.action), ['next', 'continue']);
  assert.deepEqual(applied.advance.choices.map((choice) => choice.label), ['提交质检', '继续施工']);
  assert.equal(applied.advance.choices[0].primary, true);
  assert.equal(applied.advance.nextUrl, '/pages/handover/index?id=o1');
  assert.equal(applied.advance.nextLabel, '去交车页');

  // 没有给标签时用通用默认：进入下一步、继续补齐。
  comp.attachApplied({ seq: 2, messageId: 'm_1', advance: { status: 'blocked', choices: ['next', 'continue'] } });
  applied = comp.data.messages[0].applied;
  assert.deepEqual(applied.advance.choices.map((choice) => choice.label), ['进入下一步', '继续补齐']);
  assert.equal(applied.advance.nextUrl, '');
  assert.equal(applied.advance.nextLabel, '进入下一步');

  // 预检沿用原按钮文案：继续预检、仍然报价。
  comp.data.node = 'precheck';
  comp.attachApplied({ seq: 3, messageId: 'm_1', advance: { status: 'blocked', choices: ['continue', 'force'] } });
  applied = comp.data.messages[0].applied;
  assert.deepEqual(applied.advance.choices.map((choice) => choice.label), ['继续预检', '仍然报价']);

  // 老写法的 quoteUrl 仍按同一入口跳转，文案保持原文案。
  comp.attachApplied({ seq: 4, messageId: 'm_1', advance: { status: 'done', choices: [], quoteUrl: '/pages/quote/edit/index?id=o1' } });
  applied = comp.data.messages[0].applied;
  assert.equal(applied.advance.nextUrl, '/pages/quote/edit/index?id=o1');
  assert.equal(applied.advance.nextLabel, '去报价页确认');

  const navigated = [];
  global.wx.navigateTo = (options) => { navigated.push(options); };
  comp.openQuotePage({ currentTarget: { dataset: { url: applied.advance.nextUrl } } });
  assert.deepEqual(navigated, [{ url: '/pages/quote/edit/index?id=o1' }]);

  // next 也交回页面处理，认不出的动作依旧不交。
  comp.chooseAdvance({ currentTarget: { dataset: { messageId: 'm_1', action: 'next' } } });
  comp.chooseAdvance({ currentTarget: { dataset: { messageId: 'm_1', action: 'bypass' } } });
  assert.deepEqual(comp.events.filter((event) => event.name === 'advance').map((event) => event.detail.action), ['next']);
});

test('施工页：盘点未完工与缺留证的项目，补齐后给出进入下一步并调用原有的提交质检', async () => {
  const originalTrace = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: false });
  const page = setupAssistantPage('pages/work-evidence/index.js', {
    orderId: 'o1',
    canWrite: true,
    locked: false,
    order: { id: 'o1', qualityStatus: 'rework', qualityCheckedAt: 0 },
    items: [workItem(), workItem({ quoteLineId: 'l2', name: '更换空滤', supplyType: 'parts' })]
  });
  try {
    const gaps = page.assistantGaps();
    const text = gaps.map((gap) => gap.text).join('；');
    assert.ok(gaps.every((gap) => gap.blocking));
    assert.match(text, /未完工 2 项/);
    assert.match(text, /缺施工说明、完工照/);
    // 配件项目还要旧件去向。
    assert.match(text, /旧件去向/);

    let progress = page.assistantProgress({ fields: 0, items: 1, custom: 0, photos: 1 });
    assert.match(progress.text, /这次更新 1 项施工记录/);
    assert.match(progress.text, /还不能提交竣工检验/);
    assert.equal(progress.advance.status, 'blocked');
    assert.deepEqual(progress.advance.choices, ['continue']);

    // 不满足时推进：只列出缺口，不提交。
    page.submitForQuality = () => { page.calls.push('submit'); page.setData({ completing: true }); };
    await page.onAssistantAdvance({ detail: { messageId: 'm1', action: 'next' } });
    assert.equal(page.calls.length, 0, '缺口未补齐时不提交质检');
    assert.equal(page.data.assistantApplied.advance.status, 'blocked');
    assert.deepEqual(page.data.assistantApplied.advance.choices, ['continue']);
    assert.match(page.data.assistantApplied.progressText, /未完工/);

    // 继续补齐：只提示，不改状态。
    const before = JSON.stringify(page.data.assistantApplied);
    await page.onAssistantAdvance({ detail: { messageId: 'm1', action: 'continue' } });
    assert.equal(JSON.stringify(page.data.assistantApplied), before);
    assertNoBypass(page);
    assert.match(page.toasts[page.toasts.length - 1].title, /继续施工/);

    // 全部完工：出现进入下一步，推进时调用页面原有的提交竣工检验。
    page.data.items = [
      workItem({ completedAt: Date.now(), requiresFinish: false, note: '已更换前刹车片并复检' }),
      workItem({ quoteLineId: 'l2', name: '更换空滤', completedAt: Date.now(), requiresFinish: false, note: '已更换空滤' })
    ];
    progress = page.assistantProgress();
    assert.deepEqual(progress.blocking, []);
    assert.equal(progress.advance.status, 'ready');
    assert.deepEqual(progress.advance.choices, ['next']);
    assert.equal(progress.advance.nextLabel, '提交竣工检验');
    assert.match(progress.advance.hint, /可以提交竣工检验/);

    await page.onAssistantAdvance({ detail: { messageId: 'm2', action: 'next' } });
    assert.deepEqual(page.calls, ['submit']);
    assert.equal(page.data.assistantApplied.advance.status, 'done');
    assert.match(page.data.assistantApplied.advance.hint, /已提交竣工检验/);
  } finally {
    api.assistantTrace = originalTrace;
  }
});

test('质检页：有问题或未核验时只给继续补齐，全部合格才提交并进入竣工', async () => {
  const originalTrace = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: false });
  const page = setupAssistantPage('pages/order/detail/index.js', {
    orderId: 'o1',
    order: { id: 'o1', qualityStatus: 'pending' },
    showQuality: true,
    qualityPassed: true,
    qualityLegacyMode: false,
    qualityPhotos: [],
    qualityChecks: [],
    qualityProjectChecks: [
      { quoteLineId: 'l1', name: '更换前刹车片', result: '', note: '', photos: [] },
      { quoteLineId: 'l2', name: '更换空滤', result: '', note: '', photos: [] }
    ]
  });
  try {
    let gaps = page.assistantGaps();
    assert.match(gaps.map((gap) => gap.text).join('；'), /复验结果未选择 2 项（更换前刹车片、更换空滤）/);
    assert.equal(page.assistantProgress().advance.choices.join(), 'continue');

    // 有问题的项不能推进到竣工，缺口写清哪几项、怎么处理。
    page.data.qualityProjectChecks[0].result = 'issue';
    page.data.qualityProjectChecks[1].result = 'passed';
    gaps = page.assistantGaps();
    const issueText = gaps.map((gap) => gap.text).join('；');
    assert.match(issueText, /复验未通过 1 项（更换前刹车片）：需返工后重新质检/);
    assert.match(issueText, /异常项未写实际情况与处理 1 项（更换前刹车片）/);
    assert.equal(page.assistantProgress().advance.status, 'blocked');

    // 不合格模式（退回返工）时不提醒进入竣工。
    page.data.qualityPassed = false;
    assert.match(page.assistantGaps()[0].text, /退回返工/);
    page.data.qualityPassed = true;

    // 全部合格：给出进入下一步，推进时调用页面原有的质检提交。
    page.data.qualityProjectChecks[0].note = '已返工并复验';
    page.data.qualityProjectChecks[0].result = 'passed';
    gaps = page.assistantGaps();
    assert.deepEqual(gaps, []);
    const progress = page.assistantProgress({ fields: 0, items: 2, custom: 0, photos: 1 });
    assert.match(progress.text, /质检已全部合格/);
    assert.equal(progress.advance.status, 'ready');
    assert.deepEqual(progress.advance.choices, ['next']);
    assert.equal(progress.advance.nextLabel, '提交质检进入竣工');

    page.submitQuality = () => { page.calls.push('quality'); page.setData({ showQuality: false }); };
    await page.onAssistantAdvance({ detail: { messageId: 'm1', action: 'next' } });
    assert.deepEqual(page.calls, ['quality']);
    assert.equal(page.data.assistantApplied.advance.status, 'done');
    assert.match(page.data.assistantApplied.advance.hint, /进入竣工/);
    assert.equal(page.data.assistantApplied.advance.nextUrl, '/pages/completion/index?id=o1');
    assertNoBypass(page);

    // 已经质检合格：再次要求推进时如实说已合格并给出竣工入口。
    page.data.order.qualityStatus = 'passed';
    await page.onAssistantAdvance({ detail: { messageId: 'm2', action: 'next' } });
    assert.equal(page.calls.length, 1, '已合格不重复提交');
    assert.equal(page.data.assistantApplied.advance.status, 'done');
    assert.equal(page.data.assistantApplied.advance.nextUrl, '/pages/completion/index?id=o1');
  } finally {
    api.assistantTrace = originalTrace;
  }
});

test('竣工页：未确认核验项、路试与合格证时列明缺口，补齐后提交并给出交车入口', async () => {
  const originalTrace = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: false });
  const page = setupAssistantPage('pages/completion/index.js', {
    orderId: 'o1',
    canWrite: true,
    readOnly: false,
    declared: false,
    order: { id: 'o1', qualityStatus: 'passed' },
    checkMode: 'standard',
    checks: [
      { key: 'torque', label: '扭矩复紧', checked: false },
      { key: 'roadTest', label: '路试', checked: false },
      { key: 'cleaning', label: '车内清洁', checked: false }
    ],
    roadTestDistance: '',
    roadTestResult: '',
    roadTestChecked: false,
    certificateMode: '',
    certificateNo: '',
    inspector: '',
    certificateNote: ''
  });
  try {
    const text = page.assistantGaps().map((gap) => gap.text).join('；');
    assert.match(text, /核验项未确认 2 项（扭矩复紧、车内清洁）/);
    assert.match(text, /路试里程未填/);
    assert.match(text, /路试结论未填/);
    assert.equal(page.assistantGaps().some((gap) => /合格证/.test(gap.text)), false);
    assert.equal(page.assistantProgress().advance.choices.join(), 'continue');

    // 旧质检没通过不再单独拦住：同一页可直接完成竣工检验和声明。
    page.data.order.qualityStatus = 'pending';
    page.data.order.repairCompletedAt = Date.now();
    assert.equal(page.assistantGaps().some((gap) => /质检|竣工检验/.test(gap.text)), false);
    page.data.order.qualityStatus = 'passed';

    // 已签发还要证号与质检员姓名，未签发要写原因。
    page.data.checks = [
      { key: 'torque', label: '扭矩复紧', checked: true },
      { key: 'roadTest', label: '路试', checked: false },
      { key: 'cleaning', label: '车内清洁', checked: true }
    ];
    page.data.roadTestDistance = '0';
    page.data.roadTestResult = '本次未安排道路试验';
    page.data.certificateMode = 'na';
    assert.deepEqual(page.assistantGaps(), []);
    page.data.certificateMode = 'yes';
    assert.deepEqual(page.assistantGaps().map((gap) => gap.text), ['合格证证号未填', '检验员姓名未填']);

    page.data.certificateMode = 'no';
    page.data.certificateNote = '';
    assert.deepEqual(page.assistantGaps().map((gap) => gap.text), ['本店未签发合格证，未签发说明未填']);

    page.data.certificateNote = '本店未签发竣工出厂合格证';
    assert.deepEqual(page.assistantGaps(), []);
    const progress = page.assistantProgress({ fields: 1, items: 2, custom: 0, photos: 0 });
    assert.match(progress.text, /竣工已满足提交条件/);
    assert.equal(progress.advance.status, 'ready');
    assert.deepEqual(progress.advance.choices, ['next']);
    assert.equal(progress.advance.nextLabel, '提交竣工进入结算');

    page.submit = () => { page.calls.push('completion'); page.setData({ submitting: true }); };
    await page.onAssistantAdvance({ detail: { messageId: 'm1', action: 'next' } });
    assert.deepEqual(page.calls, ['completion']);
    assert.equal(page.data.assistantApplied.advance.status, 'done');
    // 竣工之后先结算、再交车：下一步是结算页。
    assert.match(page.data.assistantApplied.advance.hint, /竣工已完成，可以进入结算/);
    assert.equal(page.data.assistantApplied.advance.nextUrl, '/pages/settlement/index?id=o1');
    assert.equal(page.data.assistantApplied.advance.nextUrlLabel, '去结算');
    assertNoBypass(page);

    page.data.submitting = false;
    page.data.declared = true;
    await page.onAssistantAdvance({ detail: { messageId: 'm2', action: 'next' } });
    assert.equal(page.calls.length, 1, '已留档不重复提交');
    assert.equal(page.data.assistantApplied.advance.status, 'done');
  } finally {
    api.assistantTrace = originalTrace;
  }
});

test('交车页：按本页交车校验列缺口，补齐后确认交车并给出案例入口', async () => {
  const originalTrace = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: false });
  const page = setupAssistantPage('pages/handover/index.js', {
    orderId: 'o1',
    canHandover: true,
    delivered: false,
    formUnlocked: true,
    readiness: { ready: true, items: [] },
    diagnosisOnly: false,
    reportSections: [],
    pendingItems: [],
    pendingConfirmed: true,
    warrantyConfirmed: false,
    photos: [],
    finalMileage: '',
    intakeMileage: '',
    cleaned: false,
    cleaningFromCompletion: false,
    settled: false,
    ownerConfirmed: false
  });
  try {
    const text = page.assistantGaps().map((gap) => gap.text).join('；');
    assert.match(text, /质保告知：请确认已向车主告知质保与后续事项/);
    assert.match(text, /交接照片：请至少拍一张车况或交接照/);
    assert.match(text, /交车里程：请填写交车里程/);
    assert.match(text, /费用结清：请确认维修结算已完成/);
    assert.match(text, /车主现场确认/);
    assert.equal(page.assistantProgress().advance.choices.join(), 'continue');

    // 交车准备没做完时表单还没解锁，先列出准备事项。
    page.data.formUnlocked = false;
    page.data.readiness = {
      ready: false,
      items: [
        { key: 'quality', label: '质检合格', done: false },
        { key: 'settlement', label: '维修结算已结清', done: false },
        { key: 'quote', label: '车主已确认主报价', done: true }
      ]
    };
    assert.deepEqual(page.assistantGaps().map((gap) => gap.text), [
      '交车准备未完成 2 项（质检合格、维修结算已结清）：请先在工单里补齐'
    ]);
    page.data.formUnlocked = true;
    page.data.readiness = { ready: true, items: [] };

    // 报告段未确认也要点名。
    page.data.reportSections = [
      { key: 'repair', field: 'repairSummary', title: '维修说明', value: '', required: true, confirmed: false }
    ];
    assert.match(page.assistantGaps().map((gap) => gap.text).join('；'), /维修说明：请填写本段内容/);
    page.data.reportSections = [];

    // 全部补齐：给出进入下一步，推进时调用页面原有的交车提交。
    Object.assign(page.data, {
      warrantyConfirmed: true,
      photos: [{ clientId: 'p1', url: 'storage://p1', evidenceKind: 'delivery', uploading: false, uploadError: false }],
      finalMileage: '12000',
      intakeMileage: '11800',
      cleaned: true,
      settled: true,
      ownerConfirmed: true
    });
    assert.deepEqual(page.assistantGaps(), []);
    const progress = page.assistantProgress({ fields: 2, items: 3, custom: 0, photos: 1 });
    assert.match(progress.text, /交车资料已齐全/);
    assert.deepEqual(progress.advance.choices, ['next']);
    assert.equal(progress.advance.nextLabel, '确认交车');

    page.submit = () => { page.calls.push('handover'); page.setData({ submitting: true }); };
    await page.onAssistantAdvance({ detail: { messageId: 'm1', action: 'next' } });
    assert.deepEqual(page.calls, ['handover']);
    assert.equal(page.data.assistantApplied.advance.status, 'done');
    // 交车是结算之后的一步：交完只剩案例，没有案例草稿就回工单。
    assert.equal(page.data.assistantApplied.advance.nextUrl, '/pages/order/detail/index?id=o1');
    assert.equal(page.data.assistantApplied.advance.nextUrlLabel, '回工单');
    page.setData({ caseId: 'c1' });
    assert.deepEqual(page.assistantDoneLink(), {
      nextUrl: '/pages/case/detail/index?id=c1',
      nextUrlLabel: '去看案例'
    });
    assertNoBypass(page);
  } finally {
    api.assistantTrace = originalTrace;
  }
});

test('案例页：标题概述与段落未填时列缺口，补齐后保存并送审', async () => {
  const originalTrace = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: false });
  const page = setupAssistantPage('pages/case/detail/index.js', {
    id: 'c1',
    item: { status: 'draft', orderId: 'o1', summarySaveRequired: false },
    canEdit: true,
    reviewPassed: false,
    reviewing: false,
    dirty: false,
    missingCopyCount: 0,
    form: {
      title: '', summary: '', questionSlug: '', questionTitle: '',
      serviceName: '', symptom: '', solution: ''
    },
    formSections: [
      { key: 'repair', title: '施工过程', body: '', generated: true, reviewed: false }
    ]
  });
  try {
    const text = page.assistantGaps().map((gap) => gap.text).join('；');
    assert.match(text, /标题、一句话概述、服务项目、故障现象、解决方案还没内容/);
    assert.match(text, /案例段落没内容 1 段（施工过程）/);
    assert.match(text, /自动生成段落还没标核对 1 段（施工过程）/);
    assert.equal(page.assistantProgress().advance.choices.join(), 'continue');

    // 已公开的案例只读，先撤回再送审。
    page.data.item = { status: 'published', orderId: 'o1' };
    assert.deepEqual(page.assistantGaps().map((gap) => gap.text), ['案例已公开：公开稿只读，需撤回后才能再送审']);
    page.data.item = { status: 'draft', orderId: 'o1' };

    // 文案齐全：未核对段落只提醒，不挡送审。
    page.data.form = {
      title: '刹车异响一次解决',
      summary: '右前刹车片磨到极限，更换后异响消失',
      questionSlug: '',
      questionTitle: '',
      serviceName: '更换前刹车片',
      symptom: '刹车时有金属摩擦声',
      solution: '更换前刹车片并复验'
    };
    page.data.formSections = [
      { key: 'repair', title: '施工过程', body: '拆检右前轮，更换刹车片', generated: true, reviewed: false }
    ];
    const gaps = page.assistantGaps();
    assert.deepEqual(gaps.filter((gap) => gap.blocking), []);
    assert.match(gaps.map((gap) => gap.text).join('；'), /建议核对后再送审/);
    const progress = page.assistantProgress({ fields: 5, items: 1, custom: 0, photos: 0 });
    assert.match(progress.text, /案例文案已齐全/);
    assert.equal(progress.advance.status, 'ready');
    assert.deepEqual(progress.advance.choices, ['next']);
    assert.equal(progress.advance.nextLabel, '保存并送审');

    page.startReview = () => { page.calls.push('review'); page.setData({ actionErrors: [] }); return Promise.resolve(); };
    await page.onAssistantAdvance({ detail: { messageId: 'm1', action: 'next' } });
    assert.deepEqual(page.calls, ['review']);
    assert.equal(page.data.assistantApplied.advance.status, 'done');
    assert.match(page.data.assistantApplied.advance.hint, /已保存并送审/);
    assertNoBypass(page);

    // 送审有检测问题时如实回报，仍只给继续补齐。
    page.startReview = () => {
      page.setData({ actionErrors: ['标题：含有夸大表述'] });
      return Promise.resolve();
    };
    await page.onAssistantAdvance({ detail: { messageId: 'm2', action: 'next' } });
    assert.equal(page.data.assistantApplied.advance.status, 'blocked');
    assert.match(page.data.assistantApplied.advance.hint, /送审没通过：标题：含有夸大表述/);
    assert.deepEqual(page.data.assistantApplied.advance.choices, ['continue']);
  } finally {
    api.assistantTrace = originalTrace;
  }
});


test('改判：店员纠正已有记录时直接改并给出回执，撤回后恢复原样', async () => {
  const page = setupPage();
  const body = findItem(page, 'body_parts');
  body.result = 'abnormal';
  body.bodyPart = '右前翼子板';
  body.note = '约 10cm 划痕';
  body.handling = 'suggest';

  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [],
    corrections: [{
      checklistKey: 'body_parts',
      name: '车身划痕、漆面与外观件',
      result: 'abnormal',
      bodyPart: '右前翼子板',
      note: '有泥渍，可清洗掉，不是划痕',
      reason: '店员说不是划痕，是泥渍',
      confidence: 'high',
      sourceIndex: 0
    }]
  }, [], 'm_fix');

  assert.equal(body.result, 'abnormal');
  assert.equal(body.note, '有泥渍，可清洗掉，不是划痕');
  assert.equal(applied.summary.corrections.length, 1);
  const receipt = applied.summary.corrections[0];
  assert.equal(receipt.kind, 'correct');
  assert.equal(receipt.label, '车身划痕、漆面与外观件');
  assert.match(receipt.currentText, /约 10cm 划痕/);
  assert.match(receipt.nextText, /泥渍/);
  assert.match(receipt.reason, /泥渍/);
  assert.equal(applied.summary.undoable, true);
  // 同一项已经在更正里处理过，不再重复计入这次记录。
  assert.deepEqual(applied.items, []);

  // 撤回：按快照回到改动前的记录，回执换成已撤回。
  const originalTrace = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: true });
  try {
    page.assistantSummaries = { m_fix: Object.assign({ messageId: 'm_fix' }, applied.summary) };
    const outcome = await page.undoAssistantApply('m_fix');
    assert.equal(outcome.done, true);
    assert.deepEqual(outcome.names, ['车身划痕、漆面与外观件']);
    assert.equal(body.note, '约 10cm 划痕');
    assert.equal(page.assistantSummaries.m_fix.undoable, false);
    assert.match(page.assistantSummaries.m_fix.undoneText, /已撤回/);
  } finally {
    api.assistantTrace = originalTrace;
  }
});

test('删除：清掉已有记录、去掉 AI 推荐项，撤回可恢复', async () => {
  const page = setupPage();
  const wiper = findItem(page, 'wiper');
  wiper.result = 'abnormal';
  wiper.note = '喷水无力';
  wiper.handling = 'now';
  await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [],
    custom: [{ name: '发动机烧机油', result: 'abnormal', bodyPart: '发动机', note: '排气管有蓝烟', sourceIndex: 0 }]
  }, [], 'm_add');
  assert.ok(page.data.extras.some((item) => item.name === '发动机烧机油'));

  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [],
    removals: [
      { checklistKey: 'wiper', name: '雨刮与玻璃水', reason: '店员说不是雨刮的问题' },
      { name: '发动机烧机油', reason: '店员说不是烧机油' }
    ]
  }, [], 'm_remove');

  assert.equal(wiper.result, '');
  assert.equal(wiper.note, '');
  assert.equal(page.data.extras.some((item) => item.name === '发动机烧机油'), false);
  assert.equal(applied.summary.corrections.length, 2);
  assert.deepEqual(applied.summary.corrections.map((entry) => entry.kind), ['remove', 'remove']);
  assert.equal(applied.summary.undoable, true);

  const originalTrace = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: true });
  try {
    page.assistantSummaries = { m_remove: Object.assign({ messageId: 'm_remove' }, applied.summary) };
    await page.undoAssistantApply('m_remove');
    assert.equal(wiper.result, 'abnormal');
    assert.equal(wiper.note, '喷水无力');
    const restored = page.data.extras.find((item) => item.name === '发动机烧机油');
    assert.ok(restored);
    assert.equal(restored.result, 'abnormal');
  } finally {
    api.assistantTrace = originalTrace;
  }
});

test('店员说撤销时按上一次应用的快照恢复，本次回复只说明撤回结果', async () => {
  const page = setupPage();
  const originalTrace = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: true });
  try {
    await page.onAssistantApply({
      detail: {
        messageId: 'm1',
        result: { vehicle: {}, decoded: null, checked: [{ name: '转向灯', result: 'normal', sourceIndex: 0 }] },
        photos: []
      }
    });
    assert.equal(findItem(page, 'light_turn').result, 'normal');
    assert.equal(page.assistantSummaries.m1.undoable, true);

    await page.onAssistantApply({
      detail: { messageId: 'm2', result: { vehicle: {}, decoded: null, checked: [], corrections: [], intent: 'undo' }, photos: [] }
    });
    assert.equal(findItem(page, 'light_turn').result, '');
    assert.equal(page.assistantSummaries.m1.undoable, false);
    assert.match(page.data.assistantApplied.undoneText, /已撤回上一次改动/);
  } finally {
    api.assistantTrace = originalTrace;
  }
});

test('店员说「全部好了」：未记录必检项按口述记正常并标来源，已有异常不覆盖，可撤回', async () => {
  const page = setupPage();
  page.data.intake.demand = '常规保养';
  const body = findItem(page, 'body_parts');
  const turn = findItem(page, 'light_turn');
  const lift = findItem(page, 'brake_thickness');
  body.result = 'abnormal';
  body.bodyPart = '右前翼子板';
  body.note = '右前翼子板约 10cm 划痕';

  const trace = stubAssistantTrace();
  try {
    const applied = await page.applyAssistantDraft({
      vehicle: {},
      decoded: null,
      checked: [],
      claimComplete: { claimed: true, reason: '店员说其他全部正常' }
    }, [], 'm_all');

    // 未记录的非举升必检项按口述记为正常，已有异常结论不覆盖，未举升项目不代记。
    const oralItems = page.allItems().filter((item) => item.oral);
    assert.equal(oralItems.length, 11);
    assert.ok(oralItems.every((item) => item.result === 'normal'));
    assert.equal(turn.result, 'normal');
    assert.equal(turn.oral, true);
    // 口述代记不是照片核验：不再叠「安全项请确认」。
    assert.equal(turn.aiReview, '');
    assert.equal(body.result, 'abnormal');
    assert.equal(body.oral, false);
    assert.equal(lift.result, 'unchecked');
    assert.equal(lift.oral, false);
    assert.match(applied.summary.oralText, /^其余 11 项按您说的记为正常：/);
    assert.match(applied.summary.oralText, /含 6 项安全项/);
    assert.deepEqual(applied.summary.gaps, []);
    // 口述来源跟着本地草稿一起保存，重新进入页面仍是「按口述记正常」。
    const draft = page.serializeDraft();
    assert.equal(draft.items.find((item) => item.checklistKey === 'light_turn').oral, true);

    // 撤回后回到未记录的空白状态，已有异常保留。
    page.assistantSummaries = { m_all: Object.assign({ messageId: 'm_all', seq: 1 }, applied.summary) };
    const outcome = await page.undoAssistantApply('m_all');
    assert.equal(outcome.done, true);
    assert.equal(turn.result, '');
    assert.equal(turn.oral, false);
    assert.equal(body.result, 'abnormal');
  } finally {
    trace.restore();
  }
});

test('口述全部正常不覆盖 AI 已要求补拍的项目，其余未记录项照常按口述记正常', async () => {
  const page = setupPage();
  const trace = stubAssistantTrace();
  try {
    // 第一轮：AI 指出划痕需补拍，结论待定。
    await page.applyAssistantDraft({
      vehicle: {},
      decoded: null,
      checked: [],
      nextSteps: [{ name: '车身划痕、漆面与外观件', kind: 'photo', text: '还需补拍照片：车身右侧划痕' }]
    }, [], 'm_photo');
    // 第二轮：店员说其他全部正常，需补拍的划痕不能顺手标成正常。
    const applied = await page.applyAssistantDraft({
      vehicle: {},
      decoded: null,
      checked: [],
      claimComplete: { claimed: true, reason: '店员说其他全部正常' }
    }, [], 'm_all');
    const body = findItem(page, 'body_parts');
    const turn = findItem(page, 'light_turn');
    assert.equal(body.result, '');
    assert.equal(body.oral, false);
    assert.equal(turn.result, 'normal');
    assert.equal(turn.oral, true);
    const oralItems = page.allItems().filter((item) => item.oral);
    assert.equal(oralItems.length, 11);
    assert.match(applied.summary.oralText, /^其余 11 项按您说的记为正常：/);
  } finally {
    trace.restore();
  }
});

test('未记录项逐项处置：选未检从缺口里去掉并记原值，现在去检测只定位不改记录', async () => {
  const page = setupPage();
  const gap = { key: 'c_light_turn', checklistKey: 'light_turn', name: '转向灯' };
  const trace = stubAssistantTrace();
  try {
    page.assistantSummaries = {
      m_all: { messageId: 'm_all', gaps: [gap], undoable: false }
    };
    await page.onAssistantGap({
      detail: { messageId: 'm_all', checklistKey: gap.checklistKey, name: gap.name, action: 'unchecked' }
    });
    const item = findItem(page, 'light_turn');
    assert.equal(item.result, 'unchecked');
    assert.equal(item.oral, false);
    assert.equal(page.assistantSummaries.m_all.gaps.some((entry) => entry.name === gap.name), false);
    // 处置过程也在这条回复里可撤回。
    assert.equal(page.assistantSummaries.m_all.undoable, true);
    assert.ok(page.assistantSummaries.m_all.undo.items.some((entry) => entry.name === gap.name));

    // 现在去检测：只定位与高亮，不改记录。
    const located = [];
    page.locateItem = (entry) => located.push(entry.key);
    page.assistantSummaries.m_all.gaps = [{ key: 'c_light_fog', checklistKey: 'light_fog', name: '雾灯' }];
    await page.onAssistantGap({
      detail: { messageId: 'm_all', checklistKey: 'light_fog', name: '雾灯', action: 'inspect' }
    });
    assert.deepEqual(located, ['c_light_fog']);
    assert.equal(findItem(page, 'light_fog').result, '');
  } finally {
    trace.restore();
  }
});

test('追问：诉求空着时给两个选项，点「记为车主诉求」写进接车单并可撤回，点「只是检查发现」只留回执', async () => {
  const page = setupPage();
  const trace = stubAssistantTrace();
  try {
    const applied = await page.applyAssistantDraft({
      vehicle: {},
      decoded: null,
      checked: [],
      ask: { kind: 'demand', question: '划痕是车主来修的吗？', value: '车身划痕', acceptLabel: '', rejectLabel: '' }
    }, [], 'm_ask');
    assert.equal(page.data.intake.demand, '');
    assert.equal(applied.summary.ask.status, 'pending');
    assert.equal(applied.summary.ask.question, '划痕是车主来修的吗？');
    assert.equal(applied.summary.ask.value, '车身划痕');
    assert.equal(applied.summary.ask.acceptLabel, '记为车主诉求');
    assert.equal(applied.summary.ask.rejectLabel, '只是检查发现');

    page.assistantSummaries = { m_ask: Object.assign({ messageId: 'm_ask', seq: 1 }, applied.summary) };
    page.assistantUndo = {};
    await page.onAssistantAnswer({
      detail: { messageId: 'm_ask', askId: 'a1', decision: 'accept' }
    });
    assert.equal(page.data.intake.demand, '车身划痕');
    assert.equal(page.apiCalls.updateOrder[0].payload.demand, '车身划痕');
    assert.equal(page.assistantSummaries.m_ask.ask.status, 'accepted');
    assert.match(page.assistantSummaries.m_ask.ask.acceptedText, /车身划痕/);
    assert.match(page.assistantSummaries.m_ask.fieldsText, /车主诉求 车身划痕/);
    assert.equal(page.assistantSummaries.m_ask.undoable, true);
    assert.ok(page.assistantSummaries.m_ask.undo.fields.some((entry) => entry.path === 'intake.demand' && entry.value === ''));
    assert.ok(trace.calls.some((call) => call.payload.event === 'update' && call.payload.summary.ask.status === 'accepted'));

    // 再点一次不重复写入。
    const before = page.apiCalls.updateOrder.length;
    await page.onAssistantAnswer({ detail: { messageId: 'm_ask', decision: 'accept' } });
    assert.equal(page.apiCalls.updateOrder.length, before);

    // 撤回：诉求回到空白。
    const outcome = await page.undoAssistantApply('m_ask');
    assert.equal(outcome.done, true);
    assert.equal(page.data.intake.demand, '');
  } finally {
    trace.restore();
  }
});

test('追问的拒绝、已有诉求与锁定：拒绝只留回执，已有诉求不覆盖，锁定后不能填', async () => {
  const trace = stubAssistantTrace();
  try {
    const rejected = setupPage();
    const filled = setupPage();
    const locked = setupPage();
    const ready = setupPage();
    const toasts = [];
    global.wx.showToast = (options) => { toasts.push(options); };
    const first = await rejected.applyAssistantDraft({
      vehicle: {},
      decoded: null,
      checked: [],
      ask: { kind: 'demand', question: '划痕是车主来修的吗？', value: '车身划痕' }
    }, [], 'm_r');
    rejected.assistantSummaries = { m_r: Object.assign({ messageId: 'm_r', seq: 1 }, first.summary) };
    await rejected.onAssistantAnswer({ detail: { messageId: 'm_r', decision: 'reject' } });
    assert.equal(rejected.data.intake.demand, '');
    assert.equal(rejected.assistantSummaries.m_r.ask.status, 'rejected');
    assert.equal(rejected.assistantSummaries.m_r.ask.rejectedText, '好，只按检查发现记，不算车主诉求');
    assert.notEqual(rejected.assistantSummaries.m_r.undoable, true);

    // 追问给出后才填了别的诉求：不覆盖，选项仍待处理。
    const second = await filled.applyAssistantDraft({
      vehicle: {},
      decoded: null,
      checked: [],
      ask: { kind: 'demand', question: '划痕是车主来修的吗？', value: '车身划痕' }
    }, [], 'm_f');
    filled.assistantSummaries = { m_f: Object.assign({ messageId: 'm_f', seq: 1 }, second.summary) };
    filled.data.intake.demand = '常规保养';
    await filled.onAssistantAnswer({ detail: { messageId: 'm_f', decision: 'accept' } });
    assert.equal(filled.data.intake.demand, '常规保养');
    assert.equal(filled.assistantSummaries.m_f.ask.status, 'pending');
    assert.equal(toasts.pop().title, '车主诉求已经填过了');

    // 接车信息已锁定：不能填。
    const third = await locked.applyAssistantDraft({
      vehicle: {},
      decoded: null,
      checked: [],
      ask: { kind: 'demand', question: '划痕是车主来修的吗？', value: '车身划痕' }
    }, [], 'm_l');
    locked.assistantSummaries = { m_l: Object.assign({ messageId: 'm_l', seq: 1 }, third.summary) };
    locked.data.intakeLocked = true;
    await locked.onAssistantAnswer({ detail: { messageId: 'm_l', decision: 'accept' } });
    assert.equal(locked.data.intake.demand, '');
    assert.equal(locked.assistantSummaries.m_l.ask.status, 'pending');
    assert.equal(toasts.pop().title, '接车信息已锁定，不能修改');

    // 诉求已经填过：这次不再给追问。
    ready.data.intake.demand = '刹车异响';
    const fourth = await ready.applyAssistantDraft({
      vehicle: {},
      decoded: null,
      checked: [],
      ask: { kind: 'demand', question: '划痕是车主来修的吗？', value: '车身划痕' }
    }, [], 'm_ok');
    assert.equal(fourth.summary.ask, undefined);
  } finally {
    trace.restore();
  }
});

test('组件把撤回与逐项处置的选择交回页面，回执与缺口补默认值', () => {
  const comp = setupComponent();
  comp.data.messages = [{ id: 'm_2', role: 'ai', applied: null }];
  comp.attachApplied({
    seq: 1,
    messageId: 'm_2',
    corrections: [{ id: 'f1', label: '车身划痕', currentText: '原来的检测结论是「异常」', nextText: '现在的检测结论是「异常」，说明「泥渍」' }],
    gaps: [{ key: 'c_light_turn', checklistKey: 'light_turn', name: '转向灯' }],
    undoable: true
  });
  const applied = comp.data.messages[0].applied;
  assert.equal(applied.corrections[0].messageId, 'm_2');
  assert.equal(applied.corrections[0].kind, 'correct');
  assert.equal(applied.gaps[0].messageId, 'm_2');
  assert.equal(applied.undoable, true);
  assert.equal(applied.undoneText, '');

  comp.undoApplied({ currentTarget: { dataset: { messageId: 'm_2' } } });
  comp.undoApplied({ currentTarget: { dataset: {} } });
  comp.chooseGap({
    currentTarget: {
      dataset: { messageId: 'm_2', itemKey: 'c_light_turn', checklistKey: 'light_turn', name: '转向灯', action: 'normal' }
    }
  });
  comp.chooseGap({ currentTarget: { dataset: { messageId: 'm_2', action: 'unknown' } } });

  assert.deepEqual(comp.events.filter((event) => event.name === 'undo').map((event) => event.detail), [{ messageId: 'm_2' }]);
  assert.deepEqual(comp.events.filter((event) => event.name === 'gap').map((event) => event.detail), [{
    messageId: 'm_2',
    itemKey: 'c_light_turn',
    checklistKey: 'light_turn',
    name: '转向灯',
    action: 'normal'
  }]);

  // 旧对话没有这些字段时补默认值，不渲染回执与缺口。
  comp.attachApplied({ seq: 2, messageId: 'm_2', fieldsText: '车牌 浙A·12345' });
  assert.deepEqual(comp.data.messages[0].applied.corrections, []);
  assert.deepEqual(comp.data.messages[0].applied.gaps, []);
  assert.equal(comp.data.messages[0].applied.undoable, false);
});

test('组件带上跨节点对话记录：列表、点开某节点历史、返回与退出都能复位', async () => {
  const comp = setupComponent();
  const originalThreads = api.assistantThreads;
  const originalMessages = api.assistantMessages;
  const threadQueries = [];
  api.assistantMessages = (orderId, node) => Promise.resolve({
    messages: node === 'quote'
      ? [{
        id: 'm_q1',
        role: 'ai',
        text: '报价已起草。',
        applied: {
          oralText: '其余 2 项按您说的记为正常',
          ask: { question: '划痕是车主来修的吗？', value: '车身划痕' }
        },
        createdAt: '2026-12-22T02:00:00Z'
      }]
      : []
  });
  api.assistantThreads = (orderId) => {
    threadQueries.push(orderId);
    return Promise.resolve({
      threads: [
        { node: 'precheck', label: '预检', count: 2 },
        { node: 'quote', label: '报价', count: 1 },
        { node: 'work', label: '施工', count: 0 }
      ]
    });
  };
  try {
    comp.open();
    await flush();
    assert.equal(comp.data.open, true);
    assert.equal(comp.data.headSub, '预检 · 发照片或写一句话');
    assert.equal(comp.data.historyOpen, false);

    comp.toggleHistory();
    assert.equal(comp.data.historyOpen, true);
    assert.equal(comp.data.headSub, '各节点的对话记录');
    assert.equal(comp.data.threadsLoading, true);
    await flush();
    assert.deepEqual(threadQueries, ['o1']);
    assert.deepEqual(comp.data.threads.map((row) => row.node), ['precheck', 'quote', 'work']);
    assert.equal(comp.data.threads[0].metaText, '2 条对话');
    assert.equal(comp.data.threads[2].metaText, '暂无对话');
    assert.equal(comp.data.threadsLoading, false);

    // 点当前节点直接回当前对话，不读历史。
    comp.openThread({ currentTarget: { dataset: { node: 'precheck' } } });
    assert.equal(comp.data.historyOpen, false);
    assert.equal(comp.data.viewingHistory, false);
    assert.equal(comp.data.headSub, '预检 · 发照片或写一句话');

    comp.toggleHistory();
    await flush();
    comp.openThread({ currentTarget: { dataset: { node: 'quote' } } });
    assert.equal(comp.data.viewingHistory, true);
    assert.equal(comp.data.historyNode, 'quote');
    assert.equal(comp.data.historyLabel, '报价');
    assert.equal(comp.data.headSub, '报价 · 对话记录');
    await flush();
    assert.equal(comp.data.historyMessages.length, 1);
    // 历史里的追问与口述回执都带默认值，但不触发 loaded 接回页面。
    const applied = comp.data.historyMessages[0].applied;
    assert.equal(applied.oralText, '其余 2 项按您说的记为正常');
    assert.equal(applied.ask.status, 'pending');
    assert.equal(applied.ask.acceptLabel, '记为车主诉求');
    assert.equal(applied.ask.rejectLabel, '只是检查发现');
    assert.equal(comp.events.filter((event) => event.name === 'loaded').length, 1);

    comp.backToThreads();
    assert.equal(comp.data.viewingHistory, false);
    assert.equal(comp.data.headSub, '各节点的对话记录');
    assert.deepEqual(comp.data.historyMessages, []);

    comp.toggleHistory();
    assert.equal(comp.data.historyOpen, false);
    assert.equal(comp.data.headSub, '预检 · 发照片或写一句话');
  } finally {
    api.assistantThreads = originalThreads;
    api.assistantMessages = originalMessages;
  }
});

test('对话记录列表加载失败可重试，追问选项把选择交回页面', async () => {
  const comp = setupComponent();
  const originalThreads = api.assistantThreads;
  let fail = true;
  api.assistantThreads = () => (fail
    ? Promise.reject(new Error('offline'))
    : Promise.resolve({ threads: [{ node: 'precheck', label: '预检', count: 1 }] }));
  try {
    comp.toggleHistory();
    await flush();
    assert.equal(comp.data.threadsError, true);
    fail = false;
    comp.loadThreads();
    await flush();
    assert.equal(comp.data.threadsError, false);
    assert.equal(comp.data.threads[0].metaText, '1 条对话');
  } finally {
    api.assistantThreads = originalThreads;
  }

  comp.data.messages = [{ id: 'm_3', role: 'ai', applied: null }];
  comp.attachApplied({
    seq: 5,
    messageId: 'm_3',
    oralText: '其余 3 项按您说的记为正常（含 1 项安全项）',
    ask: { question: '划痕是车主来修的吗？', value: '车身划痕', acceptLabel: '', rejectLabel: '' }
  });
  const applied = comp.data.messages[0].applied;
  assert.equal(applied.oralText, '其余 3 项按您说的记为正常（含 1 项安全项）');
  assert.equal(applied.ask.id, 'a1');
  assert.equal(applied.ask.kind, 'demand');
  assert.equal(applied.ask.status, 'pending');
  assert.equal(applied.ask.acceptLabel, '记为车主诉求');
  assert.equal(applied.ask.rejectLabel, '只是检查发现');

  comp.answerAsk({ currentTarget: { dataset: { messageId: 'm_3', askId: 'a1', decision: 'accept' } } });
  comp.answerAsk({ currentTarget: { dataset: { messageId: 'm_3', askId: 'a1', decision: 'reject' } } });
  comp.answerAsk({ currentTarget: { dataset: { messageId: 'm_3', askId: 'a1', decision: 'whatever' } } });
  comp.answerAsk({ currentTarget: { dataset: { decision: 'accept' } } });
  assert.deepEqual(comp.events.filter((event) => event.name === 'answer').map((event) => event.detail), [
    { messageId: 'm_3', askId: 'a1', decision: 'accept' },
    { messageId: 'm_3', askId: 'a1', decision: 'reject' },
    { messageId: 'm_3', askId: 'a1', decision: 'accept' }
  ]);

  // 追问缺问句或内容时不渲染；旧对话没有 oralText 与 ask 时补空值。
  comp.attachApplied({ seq: 6, messageId: 'm_3', ask: { question: '', value: '车身划痕' } });
  assert.equal(comp.data.messages[0].applied.ask, null);
  assert.equal(comp.data.messages[0].applied.oralText, '');
});

test('改判与撤回受锁定与未举升拦截：已锁定不改、未举升不改、接车锁定后不能撤回', async () => {
  const page = setupPage();
  const turn = findItem(page, 'light_turn');
  const brake = findItem(page, 'brake_thickness');
  turn.locked = true;
  turn.result = 'normal';
  brake.result = 'unchecked';
  brake.liftBlocked = true;

  const applied = await page.applyAssistantDraft({
    vehicle: {},
    decoded: null,
    checked: [],
    corrections: [
      { checklistKey: 'light_turn', name: '转向灯', result: 'abnormal', note: '左后不亮' },
      { checklistKey: 'brake_thickness', name: '刹车片/刹车盘厚度', result: 'abnormal', note: '磨损到极限' }
    ]
  }, [], 'm_locked');

  assert.equal(turn.result, 'normal');
  assert.equal(brake.result, 'unchecked');
  assert.match(applied.summary.skippedText, /转向灯（已锁定，未改）/);
  assert.match(applied.summary.skippedText, /刹车片\/刹车盘厚度（未举升，未改）/);
  assert.deepEqual(applied.summary.corrections, []);

  // 接车信息锁定后不能撤回。
  page.assistantSummaries = {
    m_locked: {
      messageId: 'm_locked',
      undoable: true,
      undo: { fields: [{ path: 'intake.plate', value: '' }], items: [], extrasAdded: [], extrasRemoved: [], photoUrls: [] }
    }
  };
  page.data.intakeLocked = true;
  const originalTrace = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: true });
  try {
    const outcome = await page.undoAssistantApply('m_locked');
    assert.equal(outcome.done, false);
    assert.match(outcome.reason, /锁定/);
  } finally {
    api.assistantTrace = originalTrace;
  }
});

test('接车信息被改判也能撤回：采用新结论先记原值，撤回后回到原值', async () => {
  const page = setupPage();
  page.data.intake.plate = '浙A·11111';

  const applied = await page.applyAssistantDraft({
    vehicle: { plate: { value: '浙A·22222', confidence: 'high', sourceIndex: 0 } },
    decoded: null,
    checked: []
  }, [], 'm_plate');
  const conflict = (applied.conflicts || []).find((entry) => entry.kind === 'field' && entry.field === 'intake.plate');
  assert.ok(conflict, '车牌不一致应生成待选');
  assert.equal(page.data.intake.plate, '浙A·11111', '未确认前不能直接改');
  assert.notEqual(applied.summary.undoable, true, '只是待选，还没有改动');

  page.assistantSummaries = { m_plate: Object.assign({ messageId: 'm_plate' }, applied.summary) };
  page.assistantConflicts = { m_plate: applied.conflicts };
  const originalTrace = api.assistantTrace;
  api.assistantTrace = () => Promise.resolve({ recorded: true });
  try {
    await page.onAssistantResolve({
      detail: { messageId: 'm_plate', conflictId: conflict.id, decision: 'accept' }
    });
    assert.equal(page.data.intake.plate, '浙A·22222');
    assert.equal(page.assistantSummaries.m_plate.undoable, true);

    const outcome = await page.undoAssistantApply('m_plate');
    assert.equal(outcome.done, true);
    assert.equal(page.data.intake.plate, '浙A·11111');
    assert.equal(page.assistantSummaries.m_plate.undoable, false);
    // 回执写中文名，店员一眼看出撤回的是车牌。
    assert.match(page.assistantSummaries.m_plate.undoneText, /车牌/);
  } finally {
    api.assistantTrace = originalTrace;
  }
});

// ---------- 第五批：五个节点统一「撤回、改判、删除」 ----------
function stubAssistantTrace() {
  const original = api.assistantTrace;
  const calls = [];
  api.assistantTrace = (orderId, payload) => {
    calls.push({ orderId, payload });
    return Promise.resolve({ recorded: true });
  };
  return {
    calls,
    restore() { api.assistantTrace = original; }
  };
}

function workNodeData() {
  return {
    orderId: 'o1',
    canWrite: true,
    locked: false,
    order: { id: 'o1', qualityStatus: 'rework', qualityCheckedAt: 0 },
    items: [workItem(), workItem({ quoteLineId: 'l2', name: '更换空滤', supplyType: 'parts' })]
  };
}

test('施工页：说错后撤回施工记录与新增照片复原；改判只动被点名项、删除只清被点名项', async () => {
  const trace = stubAssistantTrace();
  try {
    const page = setupAssistantPage('pages/work-evidence/index.js', workNodeData());
    await page.onAssistantApply({
      detail: {
        messageId: 'm1',
        result: {
          items: [{
            checklistKey: 'l1',
            name: '更换前刹车片',
            note: '换好了',
            actionBasis: 'confirmed_fault',
            station: '二工位'
          }],
          photos: [{ sourceIndex: 1, checklistKey: 'l1', kind: 'finish' }]
        },
        photos: [{ url: 'storage://ai1', previewUrl: 'storage://ai1' }]
      }
    });
    assert.equal(page.data.items[0].note, '换好了');
    assert.equal(page.data.items[0].actionBasis, 'confirmed_fault');
    assert.equal(page.data.items[0].actionBasisLabel, '检测确认故障');
    assert.equal(page.data.items[0].station, '二工位');
    assert.equal(page.data.items[0].groups[0].photos.length, 1);
    assert.equal(page.data.items[0].groups[0].photos[0].isNew, true);
    assert.equal(page.data.items[0].groups[0].photos[0].url, 'storage://ai1');
    assert.equal(page.data.items[1].note, '');
    assert.equal(page.assistantSummaries.m1.undoable, true);
    assert.ok(page.assistantSummaries.m1.undo.photoUrls.includes('storage://ai1'));

    // 店员点「撤回这次改动」：施工记录与这次挂上的照片一起复原。
    await page.onAssistantUndo({ detail: { messageId: 'm1' } });
    assert.equal(page.data.items[0].note, '');
    assert.equal(page.data.items[0].actionBasis, '');
    assert.equal(page.data.items[0].actionBasisLabel, '');
    assert.equal(page.data.items[0].station, '');
    assert.equal(page.data.items[0].groups[0].photos.length, 0);
    assert.equal(page.assistantSummaries.m1.undoable, false);
    assert.match(page.assistantSummaries.m1.undoneText, /已撤回：更换前刹车片/);
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'undo');
    assert.equal(page.toasts[page.toasts.length - 1].title, '已撤回这次改动');

    // 再撤一次：拒绝并说明已经撤回过。
    const again = await page.undoAssistantApply('m1');
    assert.equal(again.done, false);
    assert.match(again.reason, /已经撤回过了/);

    // 改判：只改被点名的施工项说明，同一项其它字段与另一项都不动。
    Object.assign(page.data.items[0], {
      note: '换了前刹车片',
      actionBasis: 'owner_request',
      actionBasisLabel: '车主要求更换 / 升级',
      station: '一工位'
    });
    page.data.items[1].note = '换了空滤';
    page.data.items[1].oldPartsStatus = 'take';
    await page.onAssistantApply({
      detail: {
        messageId: 'm2',
        result: {
          corrections: [{
            checklistKey: 'l1',
            name: '更换前刹车片',
            note: '更换右前刹车片并复紧',
            reason: '实际只换了右前'
          }]
        }
      }
    });
    assert.equal(page.data.items[0].note, '更换右前刹车片并复紧');
    assert.equal(page.data.items[0].actionBasis, 'owner_request');
    assert.equal(page.data.items[0].station, '一工位');
    assert.equal(page.data.items[1].note, '换了空滤');
    assert.equal(page.data.items[1].oldPartsStatus, 'take');
    const receipt = page.assistantSummaries.m2.corrections[0];
    assert.equal(receipt.kind, 'correct');
    assert.equal(receipt.label, '更换前刹车片');
    assert.match(receipt.currentText, /换了前刹车片/);
    assert.match(receipt.nextText, /更换右前刹车片并复紧/);
    assert.match(receipt.reason, /只换了右前/);

    // 撤回改判：回到改判前的记录，其它字段仍在。
    await page.undoAssistantApply('m2');
    assert.equal(page.data.items[0].note, '换了前刹车片');
    assert.equal(page.data.items[0].actionBasis, 'owner_request');
    assert.equal(page.data.items[0].station, '一工位');

    // 删除误加项：只清空被点名那一项的施工记录，另一项不变。
    await page.onAssistantApply({
      detail: {
        messageId: 'm3',
        result: { removals: [{ checklistKey: 'l2', name: '更换空滤', reason: '空滤没换' }] }
      }
    });
    assert.equal(page.data.items[1].note, '');
    assert.equal(page.data.items[1].oldPartsStatus, '');
    assert.equal(page.data.items[0].note, '换了前刹车片');
    assert.equal(page.assistantSummaries.m3.corrections[0].kind, 'remove');
    await page.undoAssistantApply('m3');
    assert.equal(page.data.items[1].note, '换了空滤');
    assert.equal(page.data.items[1].oldPartsStatus, 'take');

    // 锁定后不能撤回；普通回写按 update 记，不重复记审计。
    page.data.items[0].note = '待撤回的说明';
    await page.onAssistantApply({
      detail: {
        messageId: 'm4',
        result: {
          corrections: [{ checklistKey: 'l1', name: '更换前刹车片', note: '改后的说明', reason: '修正' }]
        }
      }
    });
    page.data.locked = true;
    const blocked = await page.undoAssistantApply('m4');
    assert.equal(blocked.done, false);
    assert.match(blocked.reason, /当前不能修改施工记录，不能撤回/);
    page.data.locked = false;
    page.pushAssistantApplied('m_push', { skippedText: '这次没有可推进的内容' });
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'update');
  } finally {
    trace.restore();
  }
});

function qualityNodeData() {
  return {
    orderId: 'o1',
    order: { id: 'o1', qualityStatus: 'pending' },
    showQuality: true,
    qualityPassed: true,
    qualityLegacyMode: false,
    qualityNote: '',
    qualityPhotos: [],
    qualityChecks: [],
    qualityProjectChecks: [
      {
        quoteLineId: 'l1', name: '更换前刹车片', result: '', note: '',
        photos: [{ clientId: 'q1', url: 'storage://q', uploading: false, uploadError: false }]
      },
      { quoteLineId: 'l2', name: '更换空滤', result: '', note: '', photos: [] }
    ]
  };
}

test('质检页：说错后撤回结论与照片复原；改判只动被点名项，采纳待选也可撤回', async () => {
  const trace = stubAssistantTrace();
  try {
    const page = setupAssistantPage('pages/order/detail/index.js', qualityNodeData());
    await page.onAssistantApply({
      detail: {
        messageId: 'm1',
        result: {
          items: [
            { checklistKey: 'l1', name: '更换前刹车片', status: 'passed' },
            { checklistKey: 'l2', name: '更换空滤', status: 'passed' }
          ],
          photos: [{ sourceIndex: 1, key: 'l1', name: '更换前刹车片', kind: 'quality' }]
        },
        photos: [{ url: 'storage://q2', previewUrl: 'storage://q2' }]
      }
    });
    assert.equal(page.data.qualityProjectChecks[0].result, 'passed');
    assert.equal(page.data.qualityProjectChecks[1].result, 'passed');
    assert.equal(page.data.qualityProjectChecks[0].photos.length, 2);
    assert.equal(page.data.qualityProjectChecks[0].photos[1].isNew, true);
    assert.equal(page.data.qualityProjectChecks[1].photos.length, 0);
    assert.equal(page.assistantSummaries.m1.undoable, true);
    assert.equal(page.assistantSummaries.m1.undo.items.length, 2);
    assert.deepEqual(page.assistantSummaries.m1.undo.photoUrls, ['storage://q2']);

    const undone = await page.undoAssistantApply('m1');
    assert.equal(undone.done, true);
    assert.equal(page.data.qualityProjectChecks[0].result, '');
    assert.equal(page.data.qualityProjectChecks[1].result, '');
    assert.equal(page.data.qualityProjectChecks[0].photos.length, 1);
    assert.equal(page.data.qualityProjectChecks[0].photos[0].url, 'storage://q');
    assert.equal(page.assistantSummaries.m1.undoable, false);
    assert.match(page.assistantSummaries.m1.undoneText, /已撤回：更换前刹车片、更换空滤/);
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'undo');

    // 改判与删除：只动被点名项，改判为通过会清掉旧的问题描述。
    page.data.qualityProjectChecks[0].result = 'issue';
    page.data.qualityProjectChecks[0].note = '刹车有异响';
    page.data.qualityProjectChecks[1].result = 'passed';
    await page.onAssistantApply({
      detail: {
        messageId: 'm2',
        result: {
          corrections: [{ checklistKey: 'l1', name: '更换前刹车片', status: 'passed', reason: '异响来自旧刹车盘' }],
          removals: [{ checklistKey: 'l2', name: '更换空滤', reason: '没换空滤' }]
        }
      }
    });
    assert.equal(page.data.qualityProjectChecks[0].result, 'passed');
    assert.equal(page.data.qualityProjectChecks[0].note, '');
    assert.equal(page.data.qualityProjectChecks[1].result, '');
    assert.equal(page.data.qualityProjectChecks[1].note, '');
    const receipts = page.assistantSummaries.m2.corrections;
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].kind, 'correct');
    assert.match(receipts[0].currentText, /异常 \/ 返工/);
    assert.match(receipts[0].currentText, /刹车有异响/);
    assert.match(receipts[0].nextText, /正常/);
    assert.equal(receipts[1].kind, 'remove');
    await page.undoAssistantApply('m2');
    assert.equal(page.data.qualityProjectChecks[0].result, 'issue');
    assert.equal(page.data.qualityProjectChecks[0].note, '刹车有异响');
    assert.equal(page.data.qualityProjectChecks[1].result, 'passed');

    // 与页面不一致的结论先待选；采纳新结论后撤回要回到原结论。
    await page.onAssistantApply({
      detail: {
        messageId: 'm3',
        result: { items: [{ checklistKey: 'l1', name: '更换前刹车片', status: 'passed' }] }
      }
    });
    assert.equal(page.data.qualityProjectChecks[0].result, 'issue', '待选确认前不覆盖原结论');
    const conflict = page.assistantConflicts.m3[0];
    assert.ok(conflict);
    assert.notEqual(page.assistantSummaries.m3.undoable, true);
    await page.onAssistantResolve({ detail: { messageId: 'm3', conflictId: conflict.id, decision: 'accept' } });
    assert.equal(page.data.qualityProjectChecks[0].result, 'passed');
    assert.equal(page.assistantSummaries.m3.undoable, true);
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'update');
    await page.undoAssistantApply('m3');
    assert.equal(page.data.qualityProjectChecks[0].result, 'issue');
    assert.equal(page.data.qualityProjectChecks[0].note, '刹车有异响');

    // 一句话撤回只撤最近一次；不在质检填写中时不能撤回。
    await page.onAssistantApply({
      detail: {
        messageId: 'm4',
        result: {
          corrections: [{ checklistKey: 'l2', name: '更换空滤', status: 'issue', note: '滤芯装反了', reason: '质检发现' }]
        }
      }
    });
    assert.equal(page.data.qualityProjectChecks[1].result, 'issue');
    page.data.showQuality = false;
    const blocked = await page.undoAssistantApply('m4');
    assert.equal(blocked.done, false);
    assert.match(blocked.reason, /当前不在质检填写中，不能撤回/);
    page.data.showQuality = true;
    await page.onAssistantApply({ detail: { messageId: 'm5', result: { intent: 'undo' } } });
    assert.equal(page.data.qualityProjectChecks[1].result, 'passed');
    assert.match(page.assistantSummaries.m5.undoneText, /已撤回上一次改动：更换空滤/);
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'undo');
  } finally {
    trace.restore();
  }
});

function completionNodeData(overrides) {
  return Object.assign({
    orderId: 'o1',
    canWrite: true,
    readOnly: false,
    declared: false,
    order: { id: 'o1', qualityStatus: 'passed' },
    checkMode: 'standard',
    checks: [
      { key: 'torque', label: '扭矩复紧', checked: false },
      { key: 'roadTest', label: '路试', checked: false },
      { key: 'cleaning', label: '车内清洁', checked: false }
    ],
    projectChecks: [],
    confirmedProjectCount: 0,
    roadTestDistance: '',
    roadTestResult: '',
    roadTestChecked: false,
    noRoadTest: false,
    cleaningChecked: false,
    certificateMode: '',
    certificateNo: '',
    inspector: '',
    certificateNote: '',
    certificateNoteSource: '',
    certificatePhoto: null
  }, overrides || {});
}

test('竣工页：说错后撤回字段联动与合格证照片复原；改判只动被点名项，重新进入后一句话也能撤回', async () => {
  const trace = stubAssistantTrace();
  try {
    const page = setupAssistantPage('pages/completion/index.js', completionNodeData());
    await page.onAssistantApply({
      detail: {
        messageId: 'm1',
        result: {
          fields: [
            { key: 'roadTestDistance', value: '12' },
            { key: 'roadTestResult', value: '路试正常无异响' },
            { key: 'certificateMode', value: 'yes' },
            { key: 'certificateNo', value: 'H-2026-001' },
            { key: 'inspector', value: '王师傅' }
          ]
        },
        photos: [{ url: 'storage://cert1', previewUrl: 'storage://cert1' }]
      }
    });
    assert.equal(page.data.roadTestDistance, '12');
    assert.equal(page.data.roadTestChecked, true);
    assert.equal(page.data.noRoadTest, false);
    assert.equal(page.data.roadTestResult, '路试正常无异响');
    assert.equal(page.data.certificateMode, 'yes');
    assert.equal(page.data.certificateNo, 'H-2026-001');
    assert.equal(page.data.inspector, '王师傅');
    assert.equal(page.data.certificatePhoto.url, 'storage://cert1');
    assert.equal(page.data.certificatePhoto.isNew, true);
    assert.equal(page.assistantSummaries.m1.undoable, true);
    assert.deepEqual(page.assistantSummaries.m1.undo.photoUrls, ['storage://cert1']);
    assert.ok(page.assistantSummaries.m1.undo.fields.some((entry) => entry.path === 'roadTestChecked' && entry.value === 'false'));

    const undone = await page.undoAssistantApply('m1');
    assert.equal(undone.done, true);
    assert.equal(page.data.roadTestDistance, '');
    assert.equal(page.data.roadTestChecked, false);
    assert.equal(page.data.noRoadTest, false);
    assert.equal(page.data.roadTestResult, '');
    assert.equal(page.data.certificateMode, '');
    assert.equal(page.data.certificateNo, '');
    assert.equal(page.data.inspector, '');
    assert.equal(page.data.certificatePhoto, null);
    assert.equal(page.assistantSummaries.m1.undoable, false);
    assert.match(page.assistantSummaries.m1.undoneText, /已撤回：路试\/合格证信息、合格证照片/);
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'undo');

    // 改判：只动被点名的字段与核验项，其余保持原样。
    Object.assign(page.data, {
      inspector: '王师傅',
      roadTestResult: '路试正常无异响',
      roadTestDistance: '0',
      roadTestChecked: false,
      noRoadTest: true,
      certificateMode: 'no',
      certificateNote: '本店未签发',
      certificateNoteSource: 'manual',
      checks: [
        { key: 'torque', label: '扭矩复紧', checked: true },
        { key: 'roadTest', label: '路试', checked: false },
        { key: 'cleaning', label: '车内清洁', checked: false }
      ],
      cleaningChecked: false
    });
    await page.onAssistantApply({
      detail: {
        messageId: 'm2',
        result: {
          corrections: [
            { kind: 'field', key: 'inspector', value: '李师傅', reason: '写错人名' },
            { kind: 'item', checklistKey: 'cleaning', name: '车内清洁', status: 'pass', reason: '已清洁' }
          ]
        }
      }
    });
    assert.equal(page.data.inspector, '李师傅');
    assert.equal(page.data.roadTestResult, '路试正常无异响');
    assert.equal(page.data.checks[0].checked, true);
    assert.equal(page.data.checks[1].checked, false);
    assert.equal(page.data.checks[2].checked, true);
    assert.equal(page.data.cleaningChecked, true);
    const receipts = page.assistantSummaries.m2.corrections;
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].label, '核验人');
    assert.match(receipts[0].currentText, /王师傅/);
    assert.match(receipts[0].nextText, /李师傅/);
    assert.match(receipts[0].reason, /写错人名/);
    assert.equal(receipts[1].label, '车内清洁');
    assert.match(receipts[1].currentText, /未确认/);
    assert.match(receipts[1].nextText, /核验通过/);
    await page.undoAssistantApply('m2');
    assert.equal(page.data.inspector, '王师傅');
    assert.equal(page.data.checks[2].checked, false);
    assert.equal(page.data.cleaningChecked, false);
    assert.equal(page.data.roadTestResult, '路试正常无异响');

    // 删除：清空误填字段与误确认的核验项，其余字段不动。
    await page.onAssistantApply({
      detail: {
        messageId: 'm3',
        result: {
          removals: [
            { kind: 'field', key: 'inspector', reason: '不是本人核验' },
            { kind: 'item', checklistKey: 'torque', name: '扭矩复紧', reason: '没做' }
          ]
        }
      }
    });
    assert.equal(page.data.inspector, '');
    assert.equal(page.data.checks[0].checked, false);
    assert.equal(page.data.checks[2].checked, false);
    assert.equal(page.data.roadTestResult, '路试正常无异响');
    assert.equal(page.data.certificateNote, '本店未签发');
    const removals = page.assistantSummaries.m3.corrections;
    assert.equal(removals.length, 2);
    assert.equal(removals[0].kind, 'remove');
    assert.equal(removals[0].label, '核验人');
    assert.equal(removals[1].kind, 'remove');
    assert.equal(removals[1].label, '扭矩复紧');
    await page.undoAssistantApply('m3');
    assert.equal(page.data.inspector, '王师傅');
    assert.equal(page.data.checks[0].checked, true);

    // 逐项目核验：确认项目并记说明，撤回后项目数与说明一起复原。
    page.data.projectChecks = [{ quoteLineId: 'l1', name: '更换前刹车片', checked: false, note: '' }];
    await page.onAssistantApply({
      detail: {
        messageId: 'm4',
        result: { items: [{ checklistKey: 'l1', name: '更换前刹车片', status: 'pass', note: '已复紧' }] }
      }
    });
    assert.equal(page.data.projectChecks[0].checked, true);
    assert.equal(page.data.projectChecks[0].note, '已复紧');
    assert.equal(page.data.confirmedProjectCount, 1);
    await page.undoAssistantApply('m4');
    assert.equal(page.data.projectChecks[0].checked, false);
    assert.equal(page.data.projectChecks[0].note, '');
    assert.equal(page.data.confirmedProjectCount, 0);

    // 重新进入竣工页：快照随回复恢复，一句「撤回」把上次改动还原；只读时不能撤回。
    const page2 = setupAssistantPage('pages/completion/index.js', completionNodeData());
    await page2.onAssistantApply({ detail: { messageId: 'm_keep', result: { fields: [{ key: 'inspector', value: '张师傅' }] } } });
    assert.equal(page2.data.inspector, '张师傅');
    const kept = JSON.parse(JSON.stringify(page2.assistantSummaries.m_keep));
    const page3 = setupAssistantPage('pages/completion/index.js', completionNodeData({ inspector: '张师傅' }));
    page3.onAssistantLoaded({ detail: { messages: [{ id: 'm_keep', applied: kept }] } });
    assert.equal(page3.latestUndoableMessage(), 'm_keep');
    assert.deepEqual(page3.assistantUndo.m_keep.fields, [{ path: 'inspector', value: '' }]);
    await page3.onAssistantApply({ detail: { messageId: 'm_undo', result: { intent: 'undo' } } });
    assert.equal(page3.data.inspector, '');
    assert.match(page3.assistantSummaries.m_undo.undoneText, /已撤回上一次改动：/);
    assert.equal(page3.assistantSummaries.m_keep.undoable, false);
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'undo');
    page3.data.readOnly = true;
    const blocked = await page3.undoAssistantApply('m_keep');
    assert.equal(blocked.done, false);
    assert.match(blocked.reason, /当前不能修改竣工记录，不能撤回/);
  } finally {
    trace.restore();
  }
});

function handoverNodeData(overrides) {
  return Object.assign({
    orderId: 'o1',
    canHandover: true,
    delivered: false,
    formUnlocked: true,
    readiness: { ready: true, items: [] },
    diagnosisOnly: false,
    reportSections: [
      { key: 'repair', field: 'repairSummary', title: '维修说明', shortTitle: '维修', value: '', required: true, confirmed: false, usedAi: false, message: '', echo: '', error: false },
      { key: 'warranty', field: 'warrantySummary', title: '质保提示', shortTitle: '质保', value: '', required: false, confirmed: false, usedAi: false, message: '', echo: '', error: false }
    ],
    pendingItems: [],
    pendingConfirmed: true,
    warrantyConfirmed: false,
    photos: [],
    finalMileage: '',
    fuelLevel: '',
    intakeMileage: '',
    warrantyNote: '',
    cleaned: false,
    cleaningFromCompletion: false,
    settled: false,
    ownerConfirmed: false
  }, overrides || {});
}

test('交车页：说错后撤回报告段、里程油量与照片复原；改判只动被点名段，采纳待选也可撤回', async () => {
  const trace = stubAssistantTrace();
  try {
    const page = setupAssistantPage('pages/handover/index.js', handoverNodeData());
    const context = page.buildAssistantContext();
    assert.deepEqual(context.fields.map((field) => field.key), ['repairSummary', 'warrantySummary', 'finalMileage', 'fuelLevel']);
    page.refreshSubmitState();
    assert.match(page.data.agentScene.summary, /报告 0\/2 段已核对，必填未填：维修/);

    await page.onAssistantApply({
      detail: {
        messageId: 'm1',
        result: {
          fields: [
            { key: 'repairSummary', value: '更换前刹车片并复检' },
            { key: 'warrantySummary', value: '刹车片质保一年' },
            { key: 'finalMileage', value: '12000' },
            { key: 'fuelLevel', value: '半箱' }
          ]
        },
        photos: [{ url: 'storage://h1', previewUrl: 'storage://h1' }]
      }
    });
    assert.equal(page.data.reportSections[0].value, '更换前刹车片并复检');
    assert.equal(page.data.reportSections[0].confirmed, true);
    assert.equal(page.data.reportSections[0].usedAi, true);
    assert.equal(page.data.reportSections[1].value, '刹车片质保一年');
    assert.equal(page.data.warrantyNote, '刹车片质保一年');
    assert.equal(page.data.finalMileage, '12000');
    assert.equal(page.data.fuelLevel, '半箱');
    assert.equal(page.data.reportRequiredCount, 1);
    assert.equal(page.data.reportConfirmedCount, 1);
    assert.equal(page.data.reportSections[0].echo, '对话框已填入本段，请核对');
    assert.match(page.data.agentScene.summary, /报告 2\/2 段已核对/);
    assert.equal(page.data.photos.length, 1);
    assert.equal(page.data.photos[0].isNew, true);
    assert.equal(page.assistantSummaries.m1.undoable, true);
    assert.deepEqual(page.assistantSummaries.m1.undo.photoUrls, ['storage://h1']);

    const undone = await page.undoAssistantApply('m1');
    assert.equal(undone.done, true);
    assert.equal(page.data.reportSections[0].value, '');
    assert.equal(page.data.reportSections[0].echo, '');
    assert.equal(page.data.reportSections[0].confirmed, false);
    assert.equal(page.data.reportSections[0].usedAi, false);
    assert.equal(page.data.reportSections[1].value, '');
    assert.equal(page.data.warrantyNote, '');
    assert.equal(page.data.finalMileage, '');
    assert.equal(page.data.fuelLevel, '');
    assert.equal(page.data.reportConfirmedCount, 0);
    assert.equal(page.data.photos.length, 0);
    assert.equal(page.assistantSummaries.m1.undoable, false);
    assert.match(page.assistantSummaries.m1.undoneText, /已撤回：/);
    assert.match(page.assistantSummaries.m1.undoneText, /维修说明/);
    assert.match(page.assistantSummaries.m1.undoneText, /1 张交车照片/);
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'undo');

    // 改判：只动被点名的报告段与里程，其它段保持原样。
    page.data.reportSections[0].value = '换了前刹车片';
    page.data.reportSections[0].confirmed = true;
    page.data.reportSections[1].value = '质保一年';
    page.data.reportSections[1].confirmed = true;
    page.data.warrantyNote = '质保一年';
    page.data.finalMileage = '12000';
    page.data.intakeMileage = '11800';
    await page.onAssistantApply({
      detail: {
        messageId: 'm2',
        result: {
          corrections: [
            { key: 'repairSummary', value: '更换右前刹车片并复检', reason: '只换了右前' },
            { key: 'finalMileage', value: '12050', reason: '抄错了' }
          ]
        }
      }
    });
    assert.equal(page.data.reportSections[0].value, '更换右前刹车片并复检');
    assert.equal(page.data.reportSections[0].message, '已按你的更正改为新内容，请核对后确认本段');
    assert.equal(page.data.reportSections[1].value, '质保一年');
    assert.equal(page.data.reportSections[1].confirmed, true);
    assert.equal(page.data.warrantyNote, '质保一年');
    assert.equal(page.data.finalMileage, '12050');
    const receipts = page.assistantSummaries.m2.corrections;
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].label, '维修说明');
    assert.match(receipts[0].currentText, /换了前刹车片/);
    assert.match(receipts[0].nextText, /更换右前刹车片并复检/);
    assert.match(receipts[0].reason, /只换了右前/);
    assert.equal(receipts[1].label, '交车里程');
    assert.match(receipts[1].currentText, /12000/);
    assert.match(receipts[1].nextText, /12050/);
    await page.undoAssistantApply('m2');
    assert.equal(page.data.reportSections[0].value, '换了前刹车片');
    assert.equal(page.data.reportSections[0].confirmed, true);
    assert.equal(page.data.finalMileage, '12000');

    // 删除：只清空被点名的报告段与油量，其它段不动。
    page.data.fuelLevel = '半箱';
    await page.onAssistantApply({
      detail: {
        messageId: 'm3',
        result: {
          removals: [
            { key: 'repairSummary', reason: '没换刹车片' },
            { key: 'fuelLevel', reason: '不记油量' }
          ]
        }
      }
    });
    assert.equal(page.data.reportSections[0].value, '');
    assert.equal(page.data.reportSections[0].confirmed, false);
    assert.equal(page.data.reportSections[1].value, '质保一年');
    assert.equal(page.data.fuelLevel, '');
    assert.equal(page.data.finalMileage, '12000');
    const removals = page.assistantSummaries.m3.corrections;
    assert.equal(removals.length, 2);
    assert.equal(removals[0].kind, 'remove');
    assert.equal(removals[0].label, '维修说明');
    assert.equal(removals[1].kind, 'remove');
    assert.equal(removals[1].label, '交车油量');
    await page.undoAssistantApply('m3');
    assert.equal(page.data.reportSections[0].value, '换了前刹车片');
    assert.equal(page.data.reportSections[0].confirmed, true);
    assert.equal(page.data.fuelLevel, '半箱');

    // 与页面不一致的报告段先待选；采纳新内容后撤回回到原内容。
    await page.onAssistantApply({
      detail: {
        messageId: 'm4',
        result: { fields: [{ key: 'repairSummary', value: '更换前刹车片，路试正常' }] }
      }
    });
    assert.equal(page.data.reportSections[0].value, '换了前刹车片', '待选确认前不覆盖原内容');
    const conflict = page.assistantConflicts.m4[0];
    assert.ok(conflict);
    assert.notEqual(page.assistantSummaries.m4.undoable, true);
    await page.onAssistantResolve({ detail: { messageId: 'm4', conflictId: conflict.id, decision: 'accept' } });
    assert.equal(page.data.reportSections[0].value, '更换前刹车片，路试正常');
    assert.equal(page.data.reportSections[0].confirmed, true);
    assert.equal(page.data.reportSections[0].message, '已采用新内容，请核对后确认本段');
    assert.equal(page.assistantSummaries.m4.undoable, true);
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'update');
    await page.undoAssistantApply('m4');
    assert.equal(page.data.reportSections[0].value, '换了前刹车片');
    assert.equal(page.data.reportSections[0].confirmed, true);
    assert.equal(page.assistantSummaries.m4.undoable, false);

    // 已交车不能撤回。
    page.data.delivered = true;
    const blocked = await page.undoAssistantApply('m4');
    assert.equal(blocked.done, false);
    assert.match(blocked.reason, /当前不能修改交车记录，不能撤回/);
  } finally {
    trace.restore();
  }
});

function caseNodeData(overrides) {
  return Object.assign({
    id: 'c1',
    item: { status: 'draft', orderId: 'o1', summarySaveRequired: false, editable: true },
    canEdit: true,
    perm: { casePublish: true, caseRead: true },
    reviewPassed: false,
    reviewing: false,
    dirty: false,
    missingCopyCount: 0,
    form: {
      title: '',
      summary: '',
      questionSlug: '',
      questionTitle: '',
      serviceName: '',
      symptom: '',
      solution: ''
    },
    formSections: [
      { key: 'repair', title: '施工过程', body: '', generated: true, reviewed: true, label: 'AI 生成', preview: '' }
    ],
    imageCandidates: []
  }, overrides || {});
}

test('案例页：说错后撤回文案与段落标记复原；改判只动被点名项，删除只清被点名项', async () => {
  const trace = stubAssistantTrace();
  try {
    const page = setupAssistantPage('pages/case/detail/index.js', caseNodeData());
    const context = page.buildAssistantContext();
    assert.ok(context.fields.some((field) => field.key === 'section.repair' && field.label === '施工过程'));

    await page.onAssistantApply({
      detail: {
        messageId: 'm1',
        result: {
          fields: [
            { key: 'title', value: '刹车异响一次解决' },
            { key: 'section.repair', value: '拆检右前轮更换刹车片' }
          ]
        },
        photos: [{ url: 'storage://case1' }]
      }
    });
    assert.equal(page.data.form.title, '刹车异响一次解决');
    assert.equal(page.data.formSections[0].body, '拆检右前轮更换刹车片');
    assert.equal(page.data.formSections[0].generated, false);
    assert.equal(page.data.formSections[0].reviewed, false);
    assert.equal(page.data.formSections[0].label, '人工修改');
    assert.equal(page.data.canEdit, true);
    assert.match(page.assistantSummaries.m1.skippedText, /案例图片由工单证据生成，本次照片未接入案例/);
    assert.equal(page.assistantSummaries.m1.undoable, true);
    assert.ok(page.assistantSummaries.m1.undo.fields.some((entry) => entry.path === 'section.repair.generated' && entry.value === 'true'));

    const undone = await page.undoAssistantApply('m1');
    assert.equal(undone.done, true);
    assert.equal(page.data.form.title, '');
    assert.equal(page.data.formSections[0].body, '');
    assert.equal(page.data.formSections[0].generated, true);
    assert.equal(page.data.formSections[0].reviewed, true);
    assert.equal(page.data.formSections[0].label, 'AI 生成');
    assert.match(page.assistantSummaries.m1.undoneText, /已撤回：标题、施工过程/);
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'undo');

    // 改判：只动被点名的标题与段落，其它文案保持原样。
    page.data.form.title = '旧标题';
    page.data.form.summary = '旧概述';
    page.data.formSections[0].body = '旧的施工过程';
    page.data.formSections[0].generated = true;
    page.data.formSections[0].reviewed = false;
    page.data.formSections[0].label = 'AI 生成';
    await page.onAssistantApply({
      detail: {
        messageId: 'm2',
        result: {
          corrections: [
            { key: 'title', value: '新标题', reason: '更准确' },
            { key: 'section.repair', value: '新的施工过程', reason: '补充步骤' }
          ]
        }
      }
    });
    assert.equal(page.data.form.title, '新标题');
    assert.equal(page.data.form.summary, '旧概述');
    assert.equal(page.data.formSections[0].body, '新的施工过程');
    assert.equal(page.data.formSections[0].generated, false);
    assert.equal(page.data.formSections[0].label, '人工修改');
    const receipts = page.assistantSummaries.m2.corrections;
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].label, '标题');
    assert.match(receipts[0].currentText, /旧标题/);
    assert.match(receipts[0].nextText, /新标题/);
    assert.match(receipts[0].reason, /更准确/);
    assert.equal(receipts[1].label, '施工过程');
    await page.undoAssistantApply('m2');
    assert.equal(page.data.form.title, '旧标题');
    assert.equal(page.data.formSections[0].body, '旧的施工过程');
    assert.equal(page.data.formSections[0].generated, true);
    assert.equal(page.data.formSections[0].reviewed, false);
    assert.equal(page.data.formSections[0].label, 'AI 生成');

    // 删除：只清空被点名的概述与段落，标题不动。
    await page.onAssistantApply({
      detail: {
        messageId: 'm3',
        result: {
          removals: [
            { key: 'summary', reason: '写得不合适' },
            { key: 'section.repair', reason: '要重写' }
          ]
        }
      }
    });
    assert.equal(page.data.form.summary, '');
    assert.equal(page.data.form.title, '旧标题');
    assert.equal(page.data.formSections[0].body, '');
    assert.equal(page.assistantSummaries.m3.corrections[0].kind, 'remove');
    assert.equal(page.assistantSummaries.m3.corrections[1].kind, 'remove');
    await page.undoAssistantApply('m3');
    assert.equal(page.data.form.summary, '旧概述');
    assert.equal(page.data.formSections[0].body, '旧的施工过程');
    assert.equal(page.data.formSections[0].generated, true);
    assert.equal(page.data.formSections[0].label, 'AI 生成');

    // 一句话撤回只撤最近一次。
    page.data.form.serviceName = '更换前刹车片';
    await page.onAssistantApply({
      detail: {
        messageId: 'm4',
        result: { corrections: [{ key: 'serviceName', value: '更换前刹车片总成', reason: '写全名称' }] }
      }
    });
    assert.equal(page.data.form.serviceName, '更换前刹车片总成');
    await page.onAssistantApply({ detail: { messageId: 'm5', result: { intent: 'undo' } } });
    assert.equal(page.data.form.serviceName, '更换前刹车片');
    assert.match(page.assistantSummaries.m5.undoneText, /已撤回上一次改动：服务项目/);
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'undo');

    // 重新进入案例页：撤回快照随回复恢复；没有编辑权限时不能撤回。
    const reloaded = setupAssistantPage('pages/case/detail/index.js', caseNodeData());
    reloaded.onAssistantLoaded({
      detail: {
        messages: [{
          id: 'm_prev',
          applied: {
            undoable: true,
            undo: { fields: [{ path: 'form.title', value: '' }], items: [], extrasAdded: [], extrasRemoved: [], photoUrls: [] }
          }
        }]
      }
    });
    assert.equal(reloaded.latestUndoableMessage(), 'm_prev');
    assert.deepEqual(reloaded.assistantUndo.m_prev.fields, [{ path: 'form.title', value: '' }]);
    reloaded.data.form.title = '写错的标题';
    const restored = await reloaded.undoAssistantApply('m_prev');
    assert.equal(restored.done, true);
    assert.equal(reloaded.data.form.title, '');
    assert.equal(trace.calls[trace.calls.length - 1].payload.event, 'undo');
    reloaded.data.canEdit = false;
    const blocked = await reloaded.undoAssistantApply('m_prev');
    assert.equal(blocked.done, false);
    assert.match(blocked.reason, /当前角色不能修改案例，不能撤回/);
  } finally {
    trace.restore();
  }
});

test('各节点页面在应用与撤回后都会刷新对话上下文，连续对话能看到页面当前值', async () => {
  const trace = stubAssistantTrace();
  try {
    const inspect = setupPage();
    inspect.onAssistantOpen();
    assert.equal(
      inspect.data.assistantContext.fields.find((field) => field.key === 'intake.demand').value,
      ''
    );
    // 追问落地「记为车主诉求」后，下一次发消息就该带上已填的诉求。
    await inspect.onAssistantApply({
      detail: {
        messageId: 'm_ask',
        result: {
          ask: { kind: 'demand', question: '划痕是车主来修的吗？', value: '车身划痕' }
        }
      }
    });
    await inspect.onAssistantAnswer({ detail: { messageId: 'm_ask', askId: 'a1', decision: 'accept' } });
    assert.equal(inspect.data.intake.demand, '车身划痕');
    assert.equal(
      inspect.data.assistantContext.fields.find((field) => field.key === 'intake.demand').value,
      '车身划痕'
    );
    // 口述落项与撤回后，上下文里的检查项结论同步变化。
    await inspect.onAssistantApply({
      detail: {
        messageId: 'm_oral',
        result: { claimComplete: { claimed: true, reason: '店员说其他全部正常' } }
      }
    });
    assert.equal(
      inspect.data.assistantContext.items.find((item) => item.checklistKey === 'light_turn').result,
      'normal'
    );
    await inspect.undoAssistantApply('m_oral');
    assert.equal(
      inspect.data.assistantContext.items.find((item) => item.checklistKey === 'light_turn').result,
      ''
    );

    const work = setupAssistantPage('pages/work-evidence/index.js', workNodeData());
    work.onAssistantOpen();
    await work.onAssistantApply({
      detail: { messageId: 'm1', result: { items: [{ checklistKey: 'l1', name: '更换前刹车片', note: '换好了' }] } }
    });
    assert.equal(work.data.assistantContext.items.find((item) => item.checklistKey === 'l1').note, '换好了');
    await work.undoAssistantApply('m1');
    assert.equal(work.data.assistantContext.items.find((item) => item.checklistKey === 'l1').note, '');

    const quality = setupAssistantPage('pages/order/detail/index.js', qualityNodeData());
    quality.onAssistantOpen();
    await quality.onAssistantApply({
      detail: { messageId: 'm1', result: { items: [{ checklistKey: 'l1', name: '更换前刹车片', status: 'passed' }] } }
    });
    assert.equal(quality.data.assistantContext.items.find((item) => item.checklistKey === 'l1').status, 'passed');
    await quality.undoAssistantApply('m1');
    assert.equal(quality.data.assistantContext.items.find((item) => item.checklistKey === 'l1').status, '');

    const completion = setupAssistantPage('pages/completion/index.js', completionNodeData());
    completion.onAssistantOpen();
    await completion.onAssistantApply({
      detail: { messageId: 'm1', result: { fields: [{ key: 'inspector', value: '李师傅' }] } }
    });
    assert.equal(completion.data.assistantContext.fields.find((field) => field.key === 'inspector').value, '李师傅');
    await completion.undoAssistantApply('m1');
    assert.equal(completion.data.assistantContext.fields.find((field) => field.key === 'inspector').value, '');

    const handover = setupAssistantPage('pages/handover/index.js', handoverNodeData());
    handover.onAssistantOpen();
    await handover.onAssistantApply({
      detail: { messageId: 'm1', result: { fields: [{ key: 'repairSummary', value: '更换机油机滤' }] } }
    });
    assert.equal(handover.data.assistantContext.fields.find((field) => field.key === 'repairSummary').value, '更换机油机滤');
    await handover.undoAssistantApply('m1');
    assert.equal(handover.data.assistantContext.fields.find((field) => field.key === 'repairSummary').value, '');

    const casePage = setupAssistantPage('pages/case/detail/index.js', caseNodeData());
    casePage.onAssistantOpen();
    await casePage.onAssistantApply({
      detail: { messageId: 'm1', result: { fields: [{ key: 'title', value: '新标题' }] } }
    });
    assert.equal(casePage.data.assistantContext.fields.find((field) => field.key === 'title').value, '新标题');
    await casePage.undoAssistantApply('m1');
    assert.equal(casePage.data.assistantContext.fields.find((field) => field.key === 'title').value, '');
  } finally {
    trace.restore();
  }
});
