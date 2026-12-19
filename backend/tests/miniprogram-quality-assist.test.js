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
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 20));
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

function prefill(overrides = {}) {
  return Object.assign({
    judgmentId: 'aj_1',
    status: 'pending',
    statusLabel: '待确认',
    result: 'passed',
    resultLabel: '复验正常',
    reason: '依据项目类型与本组施工留证齐全预填为复验正常',
    confidenceLabel: '把握一般',
    riskLabel: '',
    requiresIndividualReview: false
  }, overrides);
}

function assistView(oilOverrides = {}) {
  return {
    orderId: 'o1',
    canAssist: true,
    stage: 'quality',
    visionUsed: false,
    groups: [
      {
        methodKey: 'brake',
        methodLabel: '制动功能与紧固',
        projectNames: '更换前刹车片、更换后刹车片',
        prefill: prefill({ judgmentId: 'aj_brake', riskLabel: '涉及安全', requiresIndividualReview: true })
      },
      {
        methodKey: 'oil',
        methodLabel: '油液液位与渗漏复查',
        projectNames: '更换机油机滤',
        prefill: prefill(Object.assign({ judgmentId: 'aj_oil' }, oilOverrides))
      }
    ],
    counts: { total: 2, pending: 2, accepted: 0, rejected: 0, individual: 1 }
  };
}

function setupPage(view) {
  const api = require('../../services/api');
  const originals = {
    draftQualityAssist: api.draftQualityAssist,
    decideAiJudgments: api.decideAiJudgments,
    decideQualityAssist: api.decideQualityAssist,
    qualityCheck: api.qualityCheck
  };
  const calls = { batch: [], single: [], quality: [] };
  api.draftQualityAssist = () => Promise.resolve(view || assistView());
  api.decideAiJudgments = (orderId, payload) => {
    calls.batch.push(payload);
    return Promise.resolve({ judgments: [] });
  };
  api.decideQualityAssist = (orderId, judgmentId, payload) => {
    calls.single.push({ judgmentId, payload });
    return Promise.resolve({ judgment: {}, assist: view || assistView() });
  };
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

// 打开核验页会清空上一轮照片，本轮照片必须在打开之后再拍。
function addQualityPhoto(page) {
  page.setData({
    qualityPhotos: [{
      clientId: 'q1',
      url: 'storage://merchant-photos/s1/quality/q1.jpg',
      saved: false,
      uploading: false,
      uploadError: false
    }]
  });
}

test('质检核验页：同法项目合并为一行，AI 预填只填未动过的行，提交前先留痕判断处置', async () => {
  installWx();
  allowPermissions();
  const { page, calls, restore } = setupPage();
  try {
    page.openQuality(true);
    assert.equal(page.data.qualityGroups.length, 2, '两条刹车项目合并为一行，机油单独一行');
    assert.deepEqual(page.data.qualityGroups[0].indices, [0, 1]);
    assert.deepEqual(page.data.qualityGroups[1].indices, [2]);
    await flush();
    addQualityPhoto(page);

    assert.equal(page.data.qualityProjectChecks[0].result, 'passed');
    assert.equal(page.data.qualityProjectChecks[1].result, 'passed');
    assert.equal(page.data.qualityProjectChecks[2].result, 'passed');
    assert.equal(page.data.qualityGroups[0].prefill.judgmentId, 'aj_brake');
    assert.equal(page.data.qualityAssistBatchable, true);

    // 一键确认只覆盖可批量确认的判断；涉及安全的必须逐项过目。
    page.confirmAllPrefills();
    assert.equal(page.data.qualityGroups[0].reviewed, false);
    assert.equal(page.data.qualityGroups[1].reviewed, true);
    assert.equal(page.data.qualityAssistBatchable, false);

    page.submitQuality();
    assert.equal(calls.quality.length, 0, '未过目不能提交');
    assert.ok(page.data.formErrors.some((error) => error.key === 'prefill_brake'));
    assert.equal(page.qualityStepForTarget('quality-group-0'), 'checks');

    page.markGroupReviewed({ currentTarget: { dataset: { group: 0 } } });
    page.submitQuality();
    await flush();

    assert.deepEqual(calls.batch.map((payload) => payload.judgmentIds), [['aj_oil']]);
    assert.equal(calls.single.length, 1);
    assert.equal(calls.single[0].judgmentId, 'aj_brake');
    assert.equal(calls.single[0].payload.action, 'accept');
    assert.equal(calls.quality.length, 1);
    assert.deepEqual(calls.quality[0].projectGroups.map((group) => group.methodKey), ['brake', 'oil']);
    assert.equal(calls.quality[0].projectChecks.length, 0);
    assert.equal(calls.quality[0].projectGroups[0].result, 'passed');
  } finally {
    restore();
    cleanup(page);
  }
});

test('逐项改：展开后按项目单独记录，结果不一致不能收回成一行，异常项不能按合格提交', async () => {
  installWx();
  allowPermissions();
  const { page, calls, restore } = setupPage();
  try {
    page.openQuality(true);
    await flush();
    addQualityPhoto(page);

    page.toggleGroupExpand({ currentTarget: { dataset: { group: 0 } } });
    assert.equal(page.data.qualityGroups[0].expanded, true);

    page.setProjectVerify({ currentTarget: { dataset: { index: 1, value: 'issue' } } });
    page.onProjectVerifyNoteInput({
      currentTarget: { dataset: { index: 1 } },
      detail: { value: '后刹车片装配不到位，需返工' }
    });
    assert.equal(page.data.qualityProjectChecks[0].result, 'passed');
    assert.equal(page.data.qualityProjectChecks[1].result, 'issue');
    assert.equal(page.data.qualityProjectChecks[1].note, '后刹车片装配不到位，需返工');

    page.toggleGroupExpand({ currentTarget: { dataset: { group: 0 } } });
    assert.equal(page.data.qualityGroups[0].expanded, true, '结果不一致不能收回成一行');

    page.markGroupReviewed({ currentTarget: { dataset: { group: 0 } } });
    page.submitQuality();
    assert.equal(calls.quality.length, 0);
    assert.ok(page.data.formErrors.some((error) => error.message.includes('复验未正常')));

    // 改回正常后按项目提交；未展开的合并行仍按行提交。
    page.setProjectVerify({ currentTarget: { dataset: { index: 1, value: 'passed' } } });
    page.submitQuality();
    await flush();
    assert.equal(calls.quality.length, 1);
    assert.deepEqual(calls.quality[0].projectChecks.map((item) => item.quoteLineId), ['l1', 'l2']);
    assert.deepEqual(calls.quality[0].projectGroups.map((group) => group.methodKey), ['oil']);
  } finally {
    restore();
    cleanup(page);
  }
});

test('店员改判：与预填不一致的结果在提交时记为改判，并带上店员说明', async () => {
  installWx();
  allowPermissions();
  const view = assistView({ result: '', resultLabel: '未预填', confidenceLabel: '把握低' });
  const { page, calls, restore } = setupPage(view);
  try {
    page.openQuality(true);
    await flush();
    assert.equal(page.data.qualityProjectChecks[2].result, '', '留证不齐不预填核验结果');
    addQualityPhoto(page);

    page.setGroupResult({ currentTarget: { dataset: { group: 1, value: 'passed' } } });
    assert.equal(page.data.qualityProjectChecks[2].result, 'passed');
    assert.equal(page.data.qualityGroups[1].result, 'passed');

    page.markGroupReviewed({ currentTarget: { dataset: { group: 0 } } });
    page.submitQuality();
    await flush();

    assert.equal(calls.batch.length, 0, '预填与结果不一致，不走批量确认');
    const override = calls.single.find((item) => item.judgmentId === 'aj_oil');
    assert.ok(override);
    assert.equal(override.payload.action, 'override');
    assert.equal(override.payload.result, 'passed');
    assert.equal(calls.quality.length, 1);
  } finally {
    restore();
    cleanup(page);
  }
});
