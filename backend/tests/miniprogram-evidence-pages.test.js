const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createPhotoUploadQueue } = require('../../utils/photo-upload-queue');

function loadPage(relativePath) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.resolve(__dirname, '../..', relativePath);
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
  return page;
}

test('报价提交必须明确项目是否含配件，并携带配件身份', async () => {
  const api = require('../../services/api');
  const app = { globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } };
  global.getApp = () => app;
  const toasts = [];
  global.wx = { showToast: (options) => toasts.push(options.title), navigateBack() {} };
  const page = loadPage('pages/quote/edit/index.js');
  let savedPayload = null;
  const originalSave = api.saveQuote;
  const originalOwnerLink = api.createOwnerLink;
  const originalScan = api.scanOrderAlerts;
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { fn(); return 0; };
  api.saveQuote = (orderId, lines) => {
    savedPayload = lines;
    return Promise.resolve({
      mainQuote: { id: 'q1', kind: 'main', status: 'sent' },
      quotes: [],
      precheckReports: [{ id: 'r1', scope: 'precheck', scopeLabel: '预检报告', publishedAt: 1700000000000 }]
    });
  };
  api.createOwnerLink = () => Promise.resolve({ path: '/pages/owner/quote/index?token=test', scope: 'quote' });
  try {
    page.setData({
      orderId: 'o1',
      readOnly: false,
      submitting: false,
      detectionEnabled: false,
      lines: [{
        name: '刹车片更换', qty: 1, price: 38000, note: '', supplyType: '',
        partSource: '', partBrand: '', partModel: '', warranty: ''
      }]
    });
    page.submit();
    assert.match(toasts[toasts.length - 1], /是否含配件/);
    assert.equal(savedPayload, null);

    page.setData({ 'lines[0].supplyType': 'parts' });
    page.submit();
    assert.match(toasts[toasts.length - 1], /配件来源/);
    page.setData({
      'lines[0].partSource': 'store',
      'lines[0].partBrand': '博世',
      'lines[0].partModel': 'UI-001'
    });
    page.submit();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(savedPayload[0].supplyType, 'parts');
    assert.equal(savedPayload[0].partBrand, '博世');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(savedPayload[0].partModel, 'UI-001');
  } finally {
    api.saveQuote = originalSave;
    api.createOwnerLink = originalOwnerLink;
    api.scanOrderAlerts = originalScan;
    global.setTimeout = originalSetTimeout;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('施工页按配件项目计算旧件去向、新件和完工缺项', () => {
  const page = loadPage('pages/work-evidence/index.js');
  const line = {
    id: 'l1', name: '刹车片更换', qty: 1, supplyType: 'parts',
    partSource: 'store', partBrand: '博世', partModel: 'P1', warranty: ''
  };
  const order = { quotes: [], works: [], photos: [], qualityStatus: 'repairing' };
  order.photos = [
    { id: 'pre1', stage: 'inspect', workId: '', evidenceKind: '', url: 'precheck.jpg' },
    { id: 'pre2', stage: 'intake', url: 'intake.jpg' }
  ];
  const empty = page.makeItem(order, line, true);
  assert.equal(empty.missing.includes('施工说明'), true);
  assert.equal(empty.missing.includes('完工 / 新件标识'), true);
  assert.equal(empty.missing.includes('新件照'), false);
  assert.ok(empty.missing.includes('旧件去向'));
  assert.equal(empty.groups.reduce((count, group) => count + group.photos.length, 0), 0,
    '未建施工记录时不得把预检空归属照片带入项目');
  order.photos = [];

  order.works = [{
    id: 'w1', quoteLineId: 'l1', note: '已更换', completedAt: Date.now(),
    oldPartsStatus: 'take', oldPartsNote: ''
  }];
  order.photos = [
    { id: 'p1', workId: 'w1', evidenceKind: 'finish', url: 'finish.jpg' },
    { id: 'p2', workId: 'w1', evidenceKind: 'new_part', url: 'new.jpg' },
    { id: 'p3', workId: 'w1', evidenceKind: 'old_part', url: 'old.jpg' }
  ];
  const complete = page.makeItem(order, line, true);
  assert.deepEqual(complete.missing, []);
  assert.equal(complete.editable, false);
  order.qualityStatus = 'rework';
  order.repairCompletedAt = null;
  assert.equal(page.makeItem(order, line, true).editable, true);
  delete global.Page;
});

test('工单详情与施工页口径一致：空白说明必须补齐，无旧件和检查图引用均已处理', () => {
  const page = loadPage('pages/order/detail/index.js');
  const line = { id: 'l1', kind: 'repair', name: '刹车片更换', supplyType: 'parts', decision: 'agree' };
  const order = {
    quotes: [{ id: 'q1', status: 'confirmed', createdAt: new Date('2026-12-17T00:00:00Z'), lines: [line] }],
    works: [{
      id: 'w1', quoteLineId: 'l1', note: '', completedAt: Date.now(),
      oldPartsStatus: 'not_applicable', oldPartsNote: '', oldPartPhotoIds: []
    }],
    photos: [
      { id: 'finish', workId: 'w1', evidenceKind: 'finish', url: 'finish.jpg' },
      { id: 'new', workId: 'w1', evidenceKind: 'new_part', url: 'new.jpg' }
    ]
  };
  const notApplicable = page.buildEvidenceViews(order).workItems[0];
  assert.deepEqual(notApplicable.missing, ['施工说明'], '空白说明仍需补填');

  order.works[0].note = '已更换';
  const filled = page.buildEvidenceViews(order).workItems[0];
  assert.deepEqual(filled.missing, [], '填写说明且无旧件时不再误报');

  order.works[0].oldPartsStatus = 'keep';
  order.works[0].oldPartPhotoIds = ['p_inspect'];
  order.photos.push({ id: 'p_inspect', stage: 'inspect', url: 'inspect.jpg', captionStatus: 'confirmed' });
  const referenced = page.buildEvidenceViews(order).workItems[0];
  assert.deepEqual(referenced.missing, [], '检查照片引用可作为旧件依据');

  order.works[0].oldPartPhotoIds = [];
  const missing = page.buildEvidenceViews(order).workItems[0];
  assert.deepEqual(missing.missing, ['旧件依据'], '只有去向但没有旧件照片时仍提示补依据');
  delete global.Page;
});

test('工单详情质检照片按施工项目归属展示，未关联施工项目的照片仍列在本轮质检照片', () => {
  const page = loadPage('pages/order/detail/index.js');
  const line = (id, name) => ({ id, kind: 'repair', name, supplyType: 'service', decision: 'agree' });
  const order = {
    quotes: [{ id: 'q1', status: 'confirmed', createdAt: 1, lines: [line('l1', '更换刹车片'), line('l2', '清理异物')] }],
    works: [
      { id: 'w1', quoteLineId: 'l1', note: '已更换', completedAt: 1 },
      { id: 'w2', quoteLineId: 'l2', note: '已清理', completedAt: 1 }
    ],
    qualityChecks: {
      projectResults: [
        { quoteLineId: 'l1', name: '更换刹车片', result: 'passed', note: '' },
        { quoteLineId: 'l2', name: '清理异物', result: 'not_checked', note: '暂不处理' }
      ]
    },
    photos: [
      { id: 'p1', stage: 'quality', evidenceKind: 'quality', workId: 'w1', url: 'q1.jpg' },
      { id: 'p2', stage: 'quality', evidenceKind: 'quality', workId: 'w2', url: 'q2.jpg' },
      { id: 'p3', stage: 'quality', evidenceKind: 'quality', workId: null, url: 'q3.jpg' }
    ],
    inspectionItems: []
  };
  const views = page.buildEvidenceViews(order);
  assert.deepEqual(views.qualityCheckViews.map((item) => item.photos.map((photo) => photo.id)), [['p1'], ['p2']]);
  assert.deepEqual(views.qualityStagePhotos.map((photo) => photo.id), ['p3']);
  delete global.Page;
});

function flushPromises() {
  return new Promise((resolve) => setImmediate(resolve));
}

function setupWorkPage(api, uploadImage) {
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['technician'] }, env: 'api' } });
  global.wx = { showToast() {} };
  const page = loadPage('pages/work-evidence/index.js');
  page.onLoad({ id: 'o1' });
  const line = { id: 'l1', name: '刹车片更换', qty: 1, supplyType: 'parts' };
  const item = page.makeItem({ quotes: [], works: [], photos: [], qualityStatus: 'repairing' }, line, true);
  page.setData({
    orderId: 'o1',
    items: [item],
    canWrite: true
  });
  api.uploadImage = uploadImage;
  return page;
}

test('施工页连续两批选图不会互相覆盖，乱序上传响应只更新对应照片', async () => {
  const api = require('../../services/api');
  const originalUpload = api.uploadImage;
  const pending = [];
  const page = setupWorkPage(api, (filePath) => new Promise((resolve, reject) => pending.push({ filePath, resolve, reject })));
  let chooseCallback;
  global.wx.chooseMedia = (options) => { chooseCallback = options.success; };
  const event = { currentTarget: { dataset: { index: 0, kind: 'work_result' } } };

  try {
    page.choosePhoto(event);
    chooseCallback({ tempFiles: [{ tempFilePath: 'a1.jpg' }, { tempFilePath: 'a2.jpg' }] });
    page.choosePhoto(event);
    chooseCallback({ tempFiles: [{ tempFilePath: 'b1.jpg' }] });
    await flushPromises();
    let photos = page.data.items[0].groups.find((group) => group.kind === 'work_result').photos;
    assert.equal(photos.length, 3);
    assert.deepEqual(photos.map((photo) => photo.localPath), ['a1.jpg', 'a2.jpg', 'b1.jpg']);
    assert.equal(pending.length, 3, '队列应同时上传前三张');

    const b = pending.find((job) => job.filePath === 'b1.jpg');
    b.resolve({ url: 'https://img.test/b1.jpg' });
    await flushPromises();
    photos = page.data.items[0].groups.find((group) => group.kind === 'work_result').photos;
    assert.equal(photos.length, 3);
    assert.equal(photos.find((photo) => photo.localPath === 'b1.jpg').url, 'https://img.test/b1.jpg');
    assert.equal(photos.filter((photo) => photo.url).length, 1);

    pending.find((job) => job.filePath === 'a2.jpg').resolve({ url: 'https://img.test/a2.jpg' });
    pending.find((job) => job.filePath === 'a1.jpg').resolve({ url: 'https://img.test/a1.jpg' });
    await flushPromises();
    photos = page.data.items[0].groups.find((group) => group.kind === 'work_result').photos;
    assert.equal(photos.filter((photo) => photo.url).length, 3);
    assert.ok(photos.every((photo) => !photo.uploading));
  } finally {
    page.onUnload();
    api.uploadImage = originalUpload;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('施工页失败可重试，删除排队图片后不会被迟到响应加回', async () => {
  const api = require('../../services/api');
  const originalUpload = api.uploadImage;
  let attempts = 0;
  let firstReject;
  const page = setupWorkPage(api, (filePath) => {
    attempts += 1;
    if (filePath === 'bad.jpg' && attempts === 1) {
      return new Promise((resolve, reject) => { firstReject = reject; });
    }
    return Promise.resolve({ url: `https://img.test/${filePath}` });
  });
  let chooseCallback;
  global.wx.chooseMedia = (options) => { chooseCallback = options.success; };
  const event = { currentTarget: { dataset: { index: 0, kind: 'work_result' } } };
  try {
    page.choosePhoto(event);
    chooseCallback({ tempFiles: [{ tempFilePath: 'bad.jpg' }] });
    await flushPromises();
    firstReject(new Error('network'));
    await flushPromises();
    let photo = page.data.items[0].groups.find((group) => group.kind === 'work_result').photos[0];
    assert.equal(photo.uploadError, true);

    page.retryUpload({ currentTarget: { dataset: { itemIndex: 0, kind: 'work_result', photoId: photo.clientId } } });
    await flushPromises();
    photo = page.data.items[0].groups.find((group) => group.kind === 'work_result').photos[0];
    assert.equal(photo.uploadError, false);
    assert.equal(photo.url, 'https://img.test/bad.jpg');
    assert.equal(attempts, 2);

    page.choosePhoto(event);
    chooseCallback({ tempFiles: [{ tempFilePath: 'queued.jpg' }] });
    // 正在进行的任务结束后，排队任务才启动；先删除应取消排队。
    const queued = page.data.items[0].groups.find((group) => group.kind === 'work_result').photos
      .find((entry) => entry.localPath === 'queued.jpg');
    page.removePhoto({ currentTarget: { dataset: { itemIndex: 0, kind: 'work_result', photoId: queued.clientId } } });
    await flushPromises();
    await flushPromises();
    const paths = page.data.items[0].groups.find((group) => group.kind === 'work_result').photos.map((entry) => entry.localPath);
    assert.ok(!paths.includes('queued.jpg'));
  } finally {
    page.onUnload();
    api.uploadImage = originalUpload;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('上传队列限制并发且同一照片不会重复入队', async () => {
  let active = 0;
  let maxActive = 0;
  const jobs = [];
  const queue = createPhotoUploadQueue((job) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise((resolve) => jobs.push({ job, resolve })).finally(() => { active -= 1; });
  }, 2);
  assert.equal(queue.enqueue('a', { value: 1 }), true);
  assert.equal(queue.enqueue('a', { value: 2 }), false);
  queue.enqueue('b', {});
  queue.enqueue('c', {});
  await flushPromises();
  assert.equal(jobs.length, 2);
  jobs.shift().resolve();
  await flushPromises();
  assert.equal(jobs.length, 2);
  assert.equal(maxActive, 2);
  queue.clear();
});

test('交车页连续选择车况和里程照片不会互相覆盖，提交保留用途且防止重复提交', async () => {
  const api = require('../../services/api');
  const originalUpload = api.uploadImage;
  const originalHandover = api.handover;
  const originalScan = api.scanOrderAlerts;
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api' } });
  global.wx = { showToast() {}, showLoading() {}, hideLoading() {}, showModal() {} };
  const page = loadPage('pages/handover/index.js');
  page._photoQueue = createPhotoUploadQueue((job) => page.runUpload(job), 3);
  page.setData({
    delivered: false,
    submitting: false,
    formUnlocked: true,
    activeGroup: 'vehicle',
    photos: [],
    diagnosisOnly: false,
    cleaned: true,
    settled: true,
    finalMileage: '32000',
    ownerConfirmed: true,
    pendingConfirmed: true,
    warrantyConfirmed: true,
    warrantyNote: '按实际配件质保，异常及时回店',
    oldParts: 'keep'
  });
  api.uploadImage = (filePath) => Promise.resolve({ url: `https://img.test/${filePath}` });
  let chooseCallback;
  global.wx.chooseMedia = (options) => { chooseCallback = options.success; };
  let handoverCalls = 0;
  let handoverPayload = null;
  api.handover = (orderId, payload) => {
    handoverCalls += 1;
    handoverPayload = payload;
    return new Promise(() => {});
  };
  try {
    page.choosePhoto({ currentTarget: { dataset: { kind: 'delivery' } } });
    chooseCallback({ tempFiles: [{ tempFilePath: 'car1.jpg' }, { tempFilePath: 'car2.jpg' }] });
    page.choosePhoto({ currentTarget: { dataset: { kind: 'dashboard' } } });
    chooseCallback({ tempFiles: [{ tempFilePath: 'dash1.jpg' }] });
    await flushPromises();
    assert.equal(page.data.photos.length, 3);
    assert.deepEqual(page.data.photos.map((photo) => photo.evidenceKind), ['delivery', 'delivery', 'dashboard']);
    assert.ok(page.data.photos.every((photo) => !!photo.url && !photo.uploading));

    page.submit();
    page.submit();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(handoverCalls, 1);
    assert.deepEqual(handoverPayload.photos.map((photo) => photo.evidenceKind), ['delivery', 'delivery', 'dashboard']);
  } finally {
    page.onUnload();
    api.uploadImage = originalUpload;
    api.handover = originalHandover;
    api.scanOrderAlerts = originalScan;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('320px 窄屏照片网格、里程行和长文案具备收缩约束', () => {
  const fs = require('node:fs');
  const workCss = fs.readFileSync(path.resolve(__dirname, '../../pages/work-evidence/index.wxss'), 'utf8');
  const handoverCss = fs.readFileSync(path.resolve(__dirname, '../../pages/handover/index.wxss'), 'utf8');
  const handoverWxml = fs.readFileSync(path.resolve(__dirname, '../../pages/handover/index.wxml'), 'utf8');

  for (const css of [workCss, handoverCss]) {
    assert.match(css, /grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
    assert.match(css, /padding-bottom:\s*100%/);
    assert.match(css, /min-width:\s*0/);
  }
  assert.match(handoverCss, /\.handover-field-row\s*\{[^}]*display:\s*flex/s);
  assert.match(handoverCss, /\.handover-field-label\s*\{[^}]*flex:\s*0 0 82px/s);
  assert.match(handoverCss, /\.handover-field-input\s*\{[^}]*width:\s*0;[^}]*min-width:\s*0/s);
  assert.match(handoverCss, /\.check-row > text\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere/s);
  assert.match(handoverWxml, /class="input handover-field-input"/);

  // 320 - 页面左右 28 - 卡片左右 32 - 边框 2 = 258px 内容宽。
  const cardContent = 320 - 28 - 32 - 2;
  const photoWidth = (cardContent - 20) / 3;
  const mileageInput = cardContent - 82 - 20 - 18;
  assert.ok(photoWidth >= 78, `照片列宽异常：${photoWidth}`);
  assert.ok(mileageInput >= 130, `里程输入框过窄：${mileageInput}`);
});

test('交车页汇总混合旧件并列出拒绝增项和遗留观察', () => {
  const page = loadPage('pages/handover/index.js');
  const order = {
    inspectionItems: [{ id: 'i1', name: '空调滤芯', result: 'abnormal', handling: 'observe', note: '下次更换' }],
    supplements: [{ id: 'q1', status: 'rejected', reason: '本次不修', lines: [{ id: 'l2', name: '刹车油' }] }],
    quotes: [{
      status: 'confirmed',
      lines: [{ id: 'l1', kind: 'repair', supplyType: 'parts' }, { id: 'l2', kind: 'repair', supplyType: 'parts' }]
    }],
    works: [
      { quoteLineId: 'l1', oldPartsStatus: 'take' },
      { quoteLineId: 'l2', oldPartsStatus: 'keep' }
    ]
  };
  assert.equal(page.deriveOldParts(order).value, 'mixed');
  assert.equal(page.buildPendingItems(order).length, 2);
  delete global.Page;
});

test('工单详情只汇总预检关键异常，完整清单仍有明确入口', () => {
  const fs = require('node:fs');
  const page = loadPage('pages/order/detail/index.js');
  const items = [
    { id: 'i1', name: '刹车片', result: 'abnormal', handlingLabel: '现在必须做', bodyPart: '左前', note: '3mm' },
    { id: 'i2', name: '轮胎', result: 'abnormal', handlingLabel: '可以再等等', bodyPart: '', note: '' },
    { id: 'i3', name: '电瓶', result: 'abnormal', handlingLabel: '暂时不用管', bodyPart: '', note: '' },
    { id: 'i4', name: '灯光', result: 'abnormal', handlingLabel: '可以再等等', bodyPart: '', note: '' },
    { id: 'i5', name: '机油', result: 'normal' },
    { id: 'i6', name: '备胎', result: 'na' }
  ];
  const summary = page.buildInspectSummary(items);
  assert.equal(summary.total, 6);
  assert.equal(summary.abnormal, 4);
  assert.equal(summary.normal, 1);
  assert.equal(summary.na, 1);
  assert.equal(summary.unchecked, 0);
  assert.equal(summary.keyFindings.length, 3);
  assert.equal(summary.remainingAbnormal, 1);
  assert.equal(summary.keyFindings[0].findingText, '左前 · 3mm');

  const wxml = fs.readFileSync(path.resolve(__dirname, '../../pages/order/detail/index.wxml'), 'utf8');
  assert.match(wxml, /inspectSummary\.keyFindings/);
  assert.match(wxml, /bindtap="goInspect"/);
  assert.doesNotMatch(wxml, /wx:for="\{\{order\.inspectionItems\}\}"/, '不得在工单页逐条展开全部检查项');
  assert.doesNotMatch(wxml, /预检结果|预检与车况基线|施工留证|质检验证/, '预检、施工、质检各自只保留一张卡片');
  delete global.Page;
});

test('已交车工单仍可进入完整预检只读档案', () => {
  const navigations = [];
  global.getApp = () => ({ globalData: { user: { id: 'u1', roles: ['owner'] }, store: { id: 's1' } } });
  global.wx = {
    showToast() {},
    navigateTo(options) { navigations.push(options); }
  };
  const page = loadPage('pages/order/detail/index.js');
  page.orderId = 'o1';
  page.data.order = { deliveredAt: 1, cancelledAt: null };
  page.data.perm = { orderRead: true, precheckWrite: false };
  page.goInspect();
  assert.equal(navigations.length, 1);
  assert.match(navigations[0].url, /\/pages\/inspect\/index\?id=o1/);
  delete global.Page;
  delete global.wx;
  delete global.getApp;
});
