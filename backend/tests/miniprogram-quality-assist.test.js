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

function installWx() {
  const calls = { toasts: [] };
  global.wx = {
    showToast(options) { calls.toasts.push(options); },
    showLoading() {},
    hideLoading() {},
    createSelectorQuery() {
      const query = {
        in() { return query; },
        select() { return query; },
        boundingClientRect() { return query; },
        scrollOffset() { return query; },
        exec(callback) { callback([{ top: 0 }, { scrollTop: 0 }, { top: 0 }]); }
      };
      return query;
    }
  };
  return calls;
}

function allowPermissions() {
  global.getApp = () => ({
    globalData: { user: { id: 'u1', roles: ['owner'] }, store: { id: 's1' }, env: 'api' }
  });
}

function cleanup(page) {
  if (page && page.__sheetFocusTimer) clearTimeout(page.__sheetFocusTimer);
  if (page && page.__formErrorFocusTimer) clearTimeout(page.__formErrorFocusTimer);
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

function orderFixture() {
  return {
    id: 'o1',
    qualityStatus: 'pending',
    photos: [],
    works: [],
    quotes: [{
      id: 'q1',
      status: 'confirmed',
      lines: [
        { id: 'l1', kind: 'repair', name: '更换前刹车片', supplyType: 'parts', decision: 'agree' },
        { id: 'l2', kind: 'repair', name: '更换后刹车片', supplyType: 'parts', decision: 'agree' },
        { id: 'l3', kind: 'repair', name: '更换机油机滤', supplyType: 'parts', decision: 'agree' }
      ]
    }]
  };
}

function setupPage() {
  const api = require('../../services/api');
  const originals = { qualityCheck: api.qualityCheck };
  const calls = { quality: [] };
  // 提交后不返回，避免页面继续走整单刷新。
  api.qualityCheck = (orderId, payload) => {
    calls.quality.push(payload);
    return new Promise(() => {});
  };
  const page = loadPage('pages/order/detail/index.js');
  page.orderId = 'o1';
  page.setData({ order: orderFixture() });
  return { page, calls, restore: () => Object.assign(api, originals) };
}

// 打开核验页会清空上一轮照片，本轮照片必须在打开之后再选；照片可选，挂到对应施工项。
function addQualityPhoto(page, projectIndex = 0) {
  const item = page.data.qualityProjectChecks[projectIndex];
  page.setData({
    [`qualityProjectChecks[${projectIndex}].photos`]: (item.photos || []).concat([{
      clientId: `q${projectIndex + 1}`,
      url: `storage://merchant-photos/s1/quality/q${projectIndex + 1}.jpg`,
      saved: false,
      uploading: false,
      uploadError: false
    }])
  });
}

test('质检核验页：每个施工项单独一行，结果全部由店员点选，未点选不能提交', () => {
  installWx();
  allowPermissions();
  const { page, calls, restore } = setupPage();
  try {
    page.openQuality(true);
    assert.equal(page.data.qualityProjectChecks.length, 3, '三个施工项逐个列出');
    assert.deepEqual(page.data.qualityProjectChecks.map((item) => item.quoteLineId), ['l1', 'l2', 'l3']);
    assert.equal(page.data.qualityProjectChecks.every((item) => item.result === ''), true, '不自动预填核验结果');

    page.submitQuality();
    assert.equal(calls.quality.length, 0, '未点选不能提交');
    assert.ok(page.data.formErrors.some((error) => error.key === 'project_l1' && error.target === 'quality-project-0'));
    assert.ok(page.data.formErrors.some((error) => error.key === 'project_l2' && error.target === 'quality-project-1'));
    assert.ok(page.data.formErrors.some((error) => error.key === 'project_l3' && error.target === 'quality-project-2'));

    page.setAllProjectsPassed();
    assert.equal(page.data.qualityProjectChecks.every((item) => item.result === 'passed'), true);
    page.setData({
      'qualityProjectChecks[1].photos': [{ clientId: 'q_up', url: '', uploading: true, uploadError: false }]
    });
    page.submitQuality();
    assert.equal(calls.quality.length, 0, '照片上传中不能提交');
    assert.ok(page.data.formErrors.some((error) => error.key === 'qualityUploading' && error.target === 'quality-project-1'));
    page.setData({ 'qualityProjectChecks[1].photos': [] });
    page.submitQuality();
    assert.equal(calls.quality.length, 1);
    assert.deepEqual(calls.quality[0].projectChecks.map((item) => item.quoteLineId), ['l1', 'l2', 'l3']);
    assert.equal(calls.quality[0].projectChecks.every((item) => item.result === 'passed'), true);
    assert.deepEqual(calls.quality[0].photos, [], '照片选填，没有照片也能提交');
  } finally {
    restore();
    cleanup(page);
  }
});

test('质检核验页：异常项填原因后不能按合格提交，改回正常后按项目提交', () => {
  installWx();
  allowPermissions();
  const { page, calls, restore } = setupPage();
  try {
    page.openQuality(true);

    page.setProjectVerify({ currentTarget: { dataset: { index: 0, value: 'passed' } } });
    page.setProjectVerify({ currentTarget: { dataset: { index: 1, value: 'issue' } } });
    page.onProjectVerifyNoteInput({
      currentTarget: { dataset: { index: 1 } },
      detail: { value: '后刹车片装配不到位，需返工' }
    });
    assert.equal(page.data.qualityProjectChecks[0].result, 'passed');
    assert.equal(page.data.qualityProjectChecks[1].result, 'issue');
    assert.equal(page.data.qualityProjectChecks[1].note, '后刹车片装配不到位，需返工');

    page.submitQuality();
    assert.equal(calls.quality.length, 0);
    assert.ok(page.data.formErrors.some((error) => error.message.includes('复验未正常')));
    assert.ok(page.data.formErrors.some((error) => error.key === 'project_l3'));

    page.setProjectVerify({ currentTarget: { dataset: { index: 1, value: 'passed' } } });
    assert.equal(page.data.qualityProjectChecks[1].note, '');
    page.setProjectVerify({ currentTarget: { dataset: { index: 2, value: 'passed' } } });
    addQualityPhoto(page, 1);
    page.submitQuality();
    assert.equal(calls.quality.length, 1);
    assert.deepEqual(calls.quality[0].projectChecks.map((item) => item.quoteLineId), ['l1', 'l2', 'l3']);
    assert.equal(calls.quality[0].projectChecks.every((item) => item.result === 'passed'), true);
    assert.deepEqual(calls.quality[0].photos, [{
      url: 'storage://merchant-photos/s1/quality/q2.jpg',
      evidenceKind: 'quality',
      caption: '',
      quoteLineId: 'l2'
    }], '照片随所属施工项目提交');
  } finally {
    restore();
    cleanup(page);
  }
});
