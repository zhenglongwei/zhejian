const test = require('node:test');
const assert = require('node:assert/strict');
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

function installWx(storageSeed = {}) {
  const store = Object.assign({}, storageSeed);
  global.wx = {
    showToast() {},
    showModal() {},
    showLoading() {},
    hideLoading() {},
    navigateBack() {},
    navigateTo() {},
    getWindowInfo() { return { statusBarHeight: 20 }; },
    getStorageSync(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : ''; },
    setStorageSync(key, value) { store[key] = value; },
    removeStorageSync(key) { delete store[key]; },
    createSelectorQuery() {
      const query = {
        in() { return query; },
        select() { return query; },
        selectAll() { return query; },
        selectViewport() { return query; },
        boundingClientRect() { return query; },
        scrollOffset() { return query; },
        exec(callback) { callback([{ top: 0 }, { scrollTop: 0 }]); }
      };
      return query;
    },
    pageScrollTo() {},
    chooseMedia(options) {
      if (options && typeof options.success === 'function') {
        options.success({ tempFiles: [{ tempFilePath: 'wxfile://tmp/quality-check.jpg' }] });
      }
    }
  };
  return store;
}

function allowPermissions() {
  global.getApp = () => ({
    globalData: { user: { id: 'u1', roles: ['owner'] }, store: { id: 's1' }, env: 'api' }
  });
}

function cleanup(page) {
  if (page && page.draft && page.draft.flush) page.draft.flush();
  if (page && page.__formErrorFocusTimer) clearTimeout(page.__formErrorFocusTimer);
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function completionOrder() {
  return {
    id: 'o1',
    updatedAt: Date.now(),
    qualityStatus: 'passed',
    assignedToName: '陈师傅',
    quotes: [],
    photos: [],
    finalInspection: { declared: false, checks: null, certificateIssued: null }
  };
}

const UPLOADED_QUALITY_URL = 'storage://merchant-photos/s1/quality/uploaded.jpg';

function setupCompletionPage(storageSeed, options = {}) {
  const api = require('../../services/api');
  const originals = {
    getOrder: api.getOrder,
    getStore: api.getStore,
    saveCompletion: api.saveCompletion,
    submitCompletionInspection: api.submitCompletionInspection,
    uploadImage: api.uploadImage
  };
  const calls = { saved: [], inspected: [], uploads: [] };
  const order = options.order || completionOrder();
  api.getOrder = () => Promise.resolve(order);
  api.saveCompletion = (orderId, payload) => {
    calls.saved.push(payload);
    return Promise.resolve(completionOrder());
  };
  api.submitCompletionInspection = (orderId, payload) => {
    calls.inspected.push(payload);
    return Promise.resolve(Object.assign({}, order, {
      qualityStatus: 'passed',
      finalInspection: { declared: true, checks: payload.checks, certificateIssued: payload.certificateIssued }
    }));
  };
  api.uploadImage = (filePath, kind) => {
    calls.uploads.push({ filePath, kind });
    return Promise.resolve({ url: UPLOADED_QUALITY_URL, previewUrl: UPLOADED_QUALITY_URL });
  };
  installWx(storageSeed || {});
  allowPermissions();
  const page = loadPage('pages/completion/index.js');
  return {
    page,
    calls,
    restore: () => Object.assign(api, originals)
  };
}

test('竣工页：未签发时带出本机上次留档的说明，店员改写后不再标为默认', async () => {
  const remembered = '本机上次填写的未签发说明';
  const { page, restore } = setupCompletionPage({ 'zj:completion_cert_note': remembered });
  try {
    page.onLoad({ id: 'o1' });
    page.onShow();
    await flush();
    assert.equal(page.data.certificateNote, '', '未选择未签发前不预填');

    page.selectCertificateMode({ currentTarget: { dataset: { value: 'no' } } });
    assert.equal(page.data.certificateNote, remembered);

    page.onInput({ currentTarget: { dataset: { field: 'certificateNote' } }, detail: { value: '本单按实际情况说明' } });
    assert.equal(page.data.certificateNote, '本单按实际情况说明');
  } finally {
    restore();
    cleanup(page);
  }
});

function pendingProjectOrder(overrides = {}) {
  return Object.assign({
    id: 'o1',
    updatedAt: Date.now(),
    qualityStatus: 'pending',
    repairCompletedAt: Date.now(),
    assignedToName: '陈师傅',
    quotes: [{
      id: 'q1',
      kind: 'main',
      status: 'confirmed',
      lines: [
        { id: 'l1', kind: 'repair', name: '更换前刹车片', supplyType: 'parts', decision: 'agree' },
        { id: 'l2', kind: 'repair', name: '更换机油机滤', supplyType: 'service', decision: 'agree' }
      ]
    }],
    works: [{ id: 'w1', quoteLineId: 'l1' }, { id: 'w2', quoteLineId: 'l2' }],
    photos: [],
    qualityChecks: null,
    finalInspection: { declared: false, checks: null, certificateIssued: null }
  }, overrides);
}

test('竣工检验页：待检验按施工项目逐项点选，异常项不通过，补正后一次提交合并检验与声明', async () => {
  const { page, calls, restore } = setupCompletionPage({}, { order: pendingProjectOrder() });
  try {
    page.onLoad({ id: 'o1' });
    page.onShow();
    await flush();
    assert.equal(page.data.checkMode, 'projects');
    assert.equal(page.data.readOnly, false);
    assert.equal(page.data.blockedReason, '');
    assert.deepEqual(page.data.projectChecks.map((item) => [item.quoteLineId, item.result, item.checked]), [
      ['l1', '', false],
      ['l2', '', false]
    ]);
    assert.equal(page.data.qualityDims.length, 0, '项目制不再同时要求三检验维度');

    page.submit();
    assert.equal(calls.inspected.length, 0, '未选择检验结果不能提交');
    assert.ok(page.data.formErrors.some((error) => error.key === 'project_l1' && error.message === '请选择「更换前刹车片」的检验结果'));

    page.setProjectResult({ currentTarget: { dataset: { index: 0, value: 'passed' } } });
    page.setProjectResult({ currentTarget: { dataset: { index: 1, value: 'issue' } } });
    page.toggleNoRoadTest();
    page.selectCertificateMode({ currentTarget: { dataset: { value: 'no' } } });
    page.onInput({ currentTarget: { dataset: { field: 'certificateNote' } }, detail: { value: '本店未签发纸质合格证' } });
    assert.equal(page.data.confirmedProjectCount, 1);
    assert.equal(page.data.roadTestDistance, '0');
    assert.equal(page.data.roadTestResult, '本次未安排道路试验');

    page.submit();
    assert.equal(calls.inspected.length, 0);
    assert.ok(page.data.formErrors.some((error) => error.key === 'project_l2' && /实际情况和后续处理/.test(error.message)));

    page.onProjectNoteInput({
      currentTarget: { dataset: { index: 1 } },
      detail: { value: '机油滤清器周边渗油，需返工' }
    });
    page.submit();
    assert.equal(calls.inspected.length, 0);
    assert.ok(page.data.formErrors.some((error) => error.key === 'project_l2' && /尚未检验正常/.test(error.message)));

    page.setProjectResult({ currentTarget: { dataset: { index: 1, value: 'passed' } } });
    assert.equal(page.data.projectChecks[1].note, '', '改回正常后清掉异常说明');
    page.chooseProjectPhoto({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    assert.equal(calls.uploads.length, 1);
    assert.equal(calls.uploads[0].kind, 'quality');
    assert.equal(page.data.projectChecks[0].photos.length, 1);
    assert.equal(page.data.projectChecks[0].photos[0].url, UPLOADED_QUALITY_URL);
    assert.equal(page.data.projectChecks[1].photos.length, 0, '检验照片按项目选填');

    page.submit();
    assert.equal(calls.inspected.length, 1);
    assert.equal(calls.saved.length, 0);
    const payload = calls.inspected[0];
    assert.equal(payload.passed, true);
    assert.equal(payload.checks.projects.l1, true);
    assert.equal(payload.checks.projects.l2, true);
    assert.equal(payload.checks.roadTest, false);
    assert.equal(payload.roadTestDistanceKm, 0);
    assert.equal(payload.roadTestResult, '本次未安排道路试验');
    assert.equal(payload.inspector, '陈师傅');
    assert.equal(payload.certificateIssued, false);
    assert.equal(payload.certificateNote, '本店未签发纸质合格证');
    assert.deepEqual(payload.projectChecks, [
      { quoteLineId: 'l1', result: 'passed', note: '' },
      { quoteLineId: 'l2', result: 'passed', note: '' }
    ]);
    assert.deepEqual(payload.photos, [{
      url: UPLOADED_QUALITY_URL,
      evidenceKind: 'quality',
      caption: '',
      quoteLineId: 'l1'
    }]);
    await flush();
    assert.equal(page.data.declared, true);
    assert.equal(page.data.readOnly, true);
    assert.equal(page.data.order.qualityStatus, 'passed');
  } finally {
    restore();
    cleanup(page);
  }
});

test('竣工页：已勾选实际路试时里程可留空，合格证默认本单无需签发', async () => {
  const { page, calls, restore } = setupCompletionPage({}, { order: pendingProjectOrder() });
  try {
    page.onLoad({ id: 'o1' });
    page.onShow();
    await flush();
    assert.equal(page.data.certificateMode, 'na', '普通维修默认本单无需签发合格证');
    page.setProjectResult({ currentTarget: { dataset: { index: 0, value: 'passed' } } });
    page.setProjectResult({ currentTarget: { dataset: { index: 1, value: 'passed' } } });
    page.toggleNoRoadTest();
    assert.equal(page.data.roadTestDistance, '0');
    page.toggleRoadTest();
    assert.equal(page.data.roadTestChecked, true);
    assert.equal(page.data.roadTestDistance, '', '改勾已实际路试后清掉自动填的 0');
    assert.equal(page.data.roadTestResult, '', '改勾已实际路试后清掉自动带出的未路试原因');
    page.onInput({ currentTarget: { dataset: { field: 'roadTestResult' } }, detail: { value: '路试制动正常，无异响' } });
    assert.deepEqual(page.assistantGaps(), []);
    page.submit();
    await flush();
    assert.equal(calls.inspected.length, 1);
    const payload = calls.inspected[0];
    assert.equal(payload.checks.roadTest, true);
    assert.equal(payload.roadTestDistanceKm, null);
    assert.equal(payload.certificateIssued, null);
    assert.equal(payload.certificateNo, '');
    assert.equal(payload.certificateNote, '');
  } finally {
    restore();
    cleanup(page);
  }
});

test('竣工页：已路试且有里程时，路试结论填「一切正常」可直接提交', async () => {
  const { page, calls, restore } = setupCompletionPage({}, { order: pendingProjectOrder() });
  try {
    page.onLoad({ id: 'o1' });
    page.onShow();
    await flush();
    page.setProjectResult({ currentTarget: { dataset: { index: 0, value: 'passed' } } });
    page.setProjectResult({ currentTarget: { dataset: { index: 1, value: 'passed' } } });
    page.toggleRoadTest();
    page.onInput({ currentTarget: { dataset: { field: 'roadTestDistance' } }, detail: { value: '3' } });
    page.onInput({ currentTarget: { dataset: { field: 'roadTestResult' } }, detail: { value: '一切正常' } });

    assert.deepEqual(page.assistantGaps(), []);
    page.submit();
    await flush();

    assert.equal(calls.inspected.length, 1);
    assert.equal(calls.inspected[0].roadTestResult, '一切正常');
    assert.equal(calls.inspected[0].roadTestDistanceKm, 3);
    assert.equal(calls.inspected[0].checks.roadTest, true);
  } finally {
    restore();
    cleanup(page);
  }
});

test('竣工页：已勾选实际路试时里程填 0 不拦截，标准模式同样接受', async () => {
  const { page, calls, restore } = setupCompletionPage({}, { order: completionOrder() });
  try {
    page.onLoad({ id: 'o1' });
    page.onShow();
    await flush();
    page.toggleCheck({ currentTarget: { dataset: { index: 0 } } });
    page.toggleCheck({ currentTarget: { dataset: { index: 1 } } });
    page.onInput({ currentTarget: { dataset: { field: 'roadTestDistance' } }, detail: { value: '0' } });
    page.onInput({ currentTarget: { dataset: { field: 'roadTestResult' } }, detail: { value: '路试制动正常，无异响' } });
    page.submit();
    await flush();
    assert.equal(calls.saved.length, 1);
    assert.equal(calls.saved[0].checks.roadTest, true);
    assert.equal(calls.saved[0].roadTestDistanceKm, 0);
    assert.equal(calls.saved[0].certificateIssued, null);
    assert.equal(calls.saved[0].certificateNo, '');
    assert.equal(calls.saved[0].certificateNote, '');
  } finally {
    restore();
    cleanup(page);
  }
});

test('竣工检验页：打回返工必须填写原因，调用合并接口后刷新状态', async () => {
  const { page, calls, restore } = setupCompletionPage({}, { order: pendingProjectOrder() });
  try {
    page.onLoad({ id: 'o1' });
    page.onShow();
    await flush();
    page.openRework();
    assert.equal(page.data.reworkOpen, true);

    page.submitRework();
    assert.equal(calls.inspected.length, 0);
    assert.equal(page.data.reworkOpen, true);
    assert.ok(page.data.formErrors.some((error) => error.key === 'reworkReason' && error.message === '请填写返工原因，便于施工人员处理'));

    page.onReworkReasonInput({ detail: { value: '刹车异响未解决，需返工检查' } });
    page.submitRework();
    assert.equal(calls.inspected.length, 1);
    assert.deepEqual(calls.inspected[0], { passed: false, reason: '刹车异响未解决，需返工检查' });
    await flush();
    assert.equal(page.data.reworkOpen, false);
    assert.equal(page.data.reworkSubmitting, false);
  } finally {
    restore();
    cleanup(page);
  }
});

test('竣工检验页：未完工与返工中只读拦截，旧已通过工单只走补录声明', async () => {
  const waiting = setupCompletionPage({}, { order: pendingProjectOrder({ repairCompletedAt: null }) });
  try {
    waiting.page.onLoad({ id: 'o1' });
    waiting.page.onShow();
    await flush();
    assert.equal(waiting.page.data.readOnly, true);
    assert.equal(waiting.page.data.blockedReason, '请先完成施工并提交完工，再进行竣工检验。');
    waiting.page.openRework();
    assert.equal(waiting.page.data.reworkOpen, false);
    waiting.page.submit();
    assert.equal(waiting.calls.inspected.length, 0);
    assert.equal(waiting.calls.saved.length, 0);
    assert.ok(waiting.page.assistantGaps().some((gap) => gap.blocking && /尚未完工/.test(gap.text)));
  } finally {
    waiting.restore();
    cleanup(waiting.page);
  }

  const rework = setupCompletionPage({}, {
    order: pendingProjectOrder({ qualityStatus: 'rework', reworkReason: '刹车异响未解决', repairCompletedAt: null })
  });
  try {
    rework.page.onLoad({ id: 'o1' });
    rework.page.onShow();
    await flush();
    assert.equal(rework.page.data.readOnly, true);
    assert.equal(rework.page.data.blockedReason, '竣工检验已打回返工：刹车异响未解决');
    rework.page.openRework();
    assert.equal(rework.page.data.reworkOpen, false);
    rework.page.submit();
    assert.equal(rework.calls.inspected.length, 0);
    assert.ok(rework.page.assistantGaps().some((gap) => gap.blocking && /已打回返工/.test(gap.text)));
  } finally {
    rework.restore();
    cleanup(rework.page);
  }

  const legacy = setupCompletionPage({}, { order: completionOrder() });
  try {
    legacy.page.onLoad({ id: 'o1' });
    legacy.page.onShow();
    await flush();
    assert.equal(legacy.page.data.checkMode, 'standard');
    assert.equal(legacy.page.data.qualityDims.length, 0, '旧已通过工单不再重复检验');
    assert.equal(legacy.page.data.readOnly, false);
    legacy.page.toggleCheck({ currentTarget: { dataset: { index: 0 } } });
    legacy.page.toggleNoRoadTest();
    legacy.page.selectCertificateMode({ currentTarget: { dataset: { value: 'no' } } });
    legacy.page.onInput({ currentTarget: { dataset: { field: 'certificateNote' } }, detail: { value: '本店未签发纸质合格证' } });
    legacy.page.submit();
    assert.equal(legacy.calls.inspected.length, 0);
    assert.equal(legacy.calls.saved.length, 1);
    assert.deepEqual(legacy.calls.saved[0].checks, { torque: true, roadTest: false });
    assert.equal(legacy.calls.saved[0].certificateIssued, false);
    await flush();
    assert.equal(legacy.page.data.declared, true);
  } finally {
    legacy.restore();
    cleanup(legacy.page);
  }
});

function handoverOrder() {
  return {
    id: 'o1',
    updatedAt: Date.now(),
    plate: '浙A12345',
    model: '朗逸',
    mileage: '10000 km',
    qualityStatus: 'passed',
    settlement: { kind: 'repair', status: 'settled' },
    quotes: [{
      id: 'q1',
      kind: 'main',
      status: 'confirmed',
      lines: [{ id: 'l1', kind: 'repair', name: '更换前刹车片', supplyType: 'parts', decision: 'agree', warranty: '1 年 / 2 万公里' }]
    }],
    supplements: [],
    inspectionItems: [],
    works: [],
    photos: [],
    finalInspection: { declared: true, checks: {} }
  };
}

function setupHandoverPage() {
  const api = require('../../services/api');
  const originals = { getOrder: api.getOrder, handover: api.handover };
  const calls = { submitted: [] };
  api.getOrder = () => Promise.resolve(handoverOrder());
  api.handover = (orderId, payload) => {
    calls.submitted.push(payload);
    return Promise.resolve(handoverOrder());
  };
  installWx();
  allowPermissions();
  const page = loadPage('pages/handover/index.js');
  return { page, calls, restore: () => Object.assign(api, originals) };
}

test('交车页：物品与工具核对默认未勾选，需现场勾选后才能提交', async () => {
  const { page, restore } = setupHandoverPage();
  try {
    page.onLoad({ id: 'o1' });
    await flush();
    assert.equal(page.data.cleaned, false);
    assert.equal(page.collectSubmitErrors().some((error) => error.key === 'cleaned'), true);

    page.toggleCleaned();
    assert.equal(page.data.cleaned, true);
    assert.equal(page.collectSubmitErrors().some((error) => error.key === 'cleaned'), false);
  } finally {
    restore();
    cleanup(page);
  }
});

test('交车页：车内外清洁为选填，可勾选也可不勾', async () => {
  const { page, restore } = setupHandoverPage();
  try {
    page.onLoad({ id: 'o1' });
    await flush();
    assert.equal(page.data.cleaningDone, false);
    page.toggleCleaningDone();
    assert.equal(page.data.cleaningDone, true);
    page.toggleCleaningDone();
    assert.equal(page.data.cleaningDone, false);
  } finally {
    restore();
    cleanup(page);
  }
});
