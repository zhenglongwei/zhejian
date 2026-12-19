const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { planableChecklistItems } = require('../../constants/precheck-plan');

const ROOT = path.resolve(__dirname, '../..');

function installWx() {
  const calls = { toasts: [], sheets: [] };
  global.wx = {
    showToast(options) { calls.toasts.push(options); },
    showActionSheet(options) { calls.sheets.push(options); },
    createSelectorQuery() {
      const query = {
        select() { return this; },
        boundingClientRect() { return this; },
        scrollOffset() { return this; },
        selectViewport() { return this; },
        exec(callback) { callback([{ top: 0 }, { scrollTop: 0 }]); }
      };
      return query;
    }
  };
  return calls;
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

function allowAllPermissions() {
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['owner'] }, store: { id: 's_001' }, authMode: 'mock' }
  });
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function setupPage() {
  allowAllPermissions();
  const page = loadPage('pages/inspect/index.js');
  page.schedulePersistDraft = function () {};
  const built = page.buildChecklist([], false, false, false);
  page.data.checklist = built.checklist;
  page.data.extras = built.extras;
  page.data.photos = [];
  page.data.orderId = 'o1';
  page.refreshGroupSummaries();
  return page;
}

function findItem(page, checklistKey) {
  return page.allItems().find((item) => item.checklistKey === checklistKey);
}

// 与后端 buildPlanView 的字段保持一致
function planView(items, options = {}) {
  const rows = items.map((item) => Object.assign({
    judgmentId: 'aj_' + item.key,
    aiDecision: 'upgrade',
    aiDecisionLabel: '升级为必检',
    reason: '车主反映刹车异响',
    confidence: 'high',
    confidenceLabel: '把握高',
    risk: '',
    riskLabel: '',
    status: 'pending',
    statusLabel: '待确认',
    requiresIndividualReview: false,
    overridden: false,
    decision: '',
    decisionLabel: '按默认',
    decidedByName: '',
    decidedAt: '',
    decisionNote: ''
  }, item));
  return {
    generated: options.generated === undefined ? rows.length > 0 : options.generated,
    stale: !!options.stale,
    canGenerate: options.canGenerate !== false,
    items: rows,
    extras: options.extras || [],
    teardown: options.teardown || null,
    summary: {
      total: 16,
      judged: rows.length,
      pending: rows.filter((row) => row.status === 'pending').length,
      upgrade: rows.filter((row) => row.decision === 'upgrade').length,
      keep: rows.filter((row) => row.decision === 'keep').length,
      hide: rows.filter((row) => row.decision === 'hide').length,
      extrasPending: (options.extras || []).filter((extra) => extra.status === 'pending').length
    }
  };
}

test('小程序端与后端共用同一份可编排清单', () => {
  assert.equal(planableChecklistItems().length, 16);
  const source = fs.readFileSync(path.join(ROOT, 'services/api.js'), 'utf8');
  assert.match(source, /function getPrecheckPlan/);
  assert.match(source, /function generatePrecheckPlan/);
  assert.match(source, /function decidePrecheckPlanItem/);
  assert.match(source, /function decidePrecheckPlan\b/);
  assert.match(source, /getPrecheckPlan,\s*generatePrecheckPlan,\s*decidePrecheckPlanItem,\s*decidePrecheckPlan,/);
  const page = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.js'), 'utf8');
  assert.match(page, /constants\/precheck-plan/);
});

test('编排只出草稿：待确认不改变清单，拍板之后才生效', () => {
  installWx();
  const page = setupPage();
  assert.equal(page.data.progress.requiredTotal, 13);
  assert.equal(page.data.progress.total, 29);

  page.applyPlan(planView([
    { key: 'tire_spare', status: 'pending' },
    { key: 'battery', aiDecision: 'hide', aiDecisionLabel: '隐藏', status: 'pending' }
  ]));
  assert.equal(findItem(page, 'tire_spare').requiredNow, false);
  assert.equal(findItem(page, 'battery').visible, true);
  assert.equal(page.data.progress.requiredTotal, 13);
  assert.equal(page.data.plan.summary.pending, 2);
  assert.equal(page.data.plan.expanded, true, '有待确认项时默认展开');

  page.applyPlan(planView([
    { key: 'tire_spare', status: 'accepted', statusLabel: '已确认', decision: 'upgrade', decisionLabel: '升级为必检', decidedByName: '陈师傅' },
    { key: 'battery', aiDecision: 'hide', aiDecisionLabel: '隐藏', status: 'accepted', statusLabel: '已确认', decision: 'hide', decisionLabel: '隐藏' }
  ]));
  assert.equal(findItem(page, 'tire_spare').requiredNow, true);
  assert.equal(findItem(page, 'battery').visible, false);
  assert.equal(page.data.progress.requiredTotal, 14);
  assert.equal(page.data.progress.total, 28, '隐藏的项不计入进度');
  assert.equal(page.data.visibleCount, 28);
  assert.equal(page.data.plan.summary.upgrade, 1);
  assert.equal(page.data.plan.summary.hide, 1);

  page.setData({ checkFilter: 'unchecked' });
  page.refreshGroupSummaries();
  assert.equal(findItem(page, 'battery').visible, false, '隐藏的项不参与筛选');
  delete global.wx;
});

test('已有检查结果的项不因隐藏而消失，改判与否决回写最新编排', async () => {
  const calls = installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.decidePrecheckPlanItem;
  const sent = [];
  api.decidePrecheckPlanItem = async (orderId, judgmentId, payload) => {
    sent.push({ orderId, judgmentId, payload });
    return {
      judgment: { id: judgmentId, status: 'rejected' },
      plan: planView([{ key: 'battery', aiDecision: 'upgrade', status: 'rejected', statusLabel: '已改判', overridden: true, decision: 'keep', decisionLabel: '保留可选' }])
    };
  };
  try {
    page.applyPlan(planView([{ key: 'battery', status: 'pending' }]));
    findItem(page, 'battery').result = 'normal';
    page.refreshGroupSummaries();
    page.applyPlan(planView([{ key: 'battery', aiDecision: 'hide', aiDecisionLabel: '隐藏', status: 'accepted', statusLabel: '已确认', decision: 'hide', decisionLabel: '隐藏' }]));
    assert.equal(findItem(page, 'battery').visible, true, '已有结果的项不隐藏');

    await page.decidePlanItem({ currentTarget: { dataset: { id: 'aj_battery', action: 'override', decision: 'keep' } } });
    assert.deepEqual(sent[0], { orderId: 'o1', judgmentId: 'aj_battery', payload: { action: 'override', decision: 'keep' } });
    assert.equal(page.data.plan.items[0].statusLabel, '已改判');
    assert.equal(page.data.plan.items[0].decision, 'keep');
    assert.equal(findItem(page, 'battery').requiredNow, false);

    page.openPlanOverride({ currentTarget: { dataset: { id: 'aj_battery', name: '电瓶状态' } } });
    assert.deepEqual(calls.sheets[0].itemList, ['升级为必检', '保留可选', '隐藏']);
  } finally {
    api.decidePrecheckPlanItem = original;
    delete global.wx;
  }
});

test('批量确认只提交可批量确认的判断，采纳的增量项补进清单但不预填结果', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.decidePrecheckPlan;
  let sent = null;
  api.decidePrecheckPlan = async (orderId, payload) => {
    sent = payload;
    return {
      judgments: [],
      plan: planView([{ key: 'tire_spare', status: 'accepted', statusLabel: '已确认', decision: 'upgrade', decisionLabel: '升级为必检' }], {
        extras: [{ judgmentId: 'aj_extra', name: '刹车盘跳动', status: 'accepted', statusLabel: '已确认', accepted: true, inChecklist: true, reason: '异响' }]
      })
    };
  };
  try {
    page.applyPlan(planView([
      { key: 'tire_spare', status: 'pending', requiresIndividualReview: false },
      { key: 'suspension', status: 'pending', requiresIndividualReview: true, risk: 'safety', riskLabel: '涉及安全' }
    ], {
      extras: [{ judgmentId: 'aj_extra', name: '刹车盘跳动', status: 'pending', requiresIndividualReview: false, reason: '异响' }]
    }));
    assert.equal(page.data.plan.batchableCount, 2);
    await page.confirmBatchPlan();
    assert.deepEqual(sent.judgmentIds, ['aj_tire_spare', 'aj_extra']);
    assert.equal(findItem(page, 'tire_spare').requiredNow, true);
    const extra = page.data.extras.find((item) => item.name === '刹车盘跳动');
    assert.ok(extra, '采纳的增量项出现在其他发现里');
    assert.equal(extra.result, '', '增量项只建项目，不预填检查结果');
    assert.equal(page.data.plan.batchableCount, 0);
  } finally {
    api.decidePrecheckPlan = original;
    delete global.wx;
  }
});

test('登记诉求后自动编排一次；AI 不可用时手工流程不受影响', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalGet = api.getPrecheckPlan;
  const originalGenerate = api.generatePrecheckPlan;
  let generated = 0;
  api.getPrecheckPlan = async () => planView([], { generated: false, canGenerate: true });
  api.generatePrecheckPlan = async () => {
    generated += 1;
    return planView([{ key: 'road_brake', status: 'pending' }]);
  };
  try {
    await page.ensurePlan();
    await flush();
    assert.equal(generated, 1);
    assert.equal(page.data.plan.generated, true);

    api.getPrecheckPlan = async () => { throw new Error('AI 编排尚未配置，可按默认清单检查'); };
    await page.ensurePlan();
    assert.equal(page.data.plan.error, 'AI 编排尚未配置，可按默认清单检查');
    assert.equal(page.data.progress.requiredTotal, 13, 'AI 不可用时清单保持默认');
    assert.equal(page.validateCompletion && typeof page.validateCompletion, 'function');
  } finally {
    api.getPrecheckPlan = originalGet;
    api.generatePrecheckPlan = originalGenerate;
    delete global.wx;
  }
});

test('预检已完成或只读时不再发起编排', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalGenerate = api.generatePrecheckPlan;
  let generated = 0;
  api.generatePrecheckPlan = async () => { generated += 1; return planView([]); };
  try {
    page.data.precheckCompleted = true;
    await page.requestPlan(false);
    assert.equal(generated, 0);
    assert.equal(page.planReadOnly(), true);
  } finally {
    api.generatePrecheckPlan = originalGenerate;
    delete global.wx;
  }
});

test('未举升时举升组整组自动记为未检，不再阻塞完成预检', () => {
  installWx();
  const page = setupPage();
  const liftGroup = page.data.checklist.find((group) => group.liftRequired);
  assert.ok(liftGroup.items.length > 0);
  liftGroup.items.forEach((item) => {
    assert.equal(item.result, 'unchecked');
    assert.equal(item.autoUnchecked, true);
    assert.equal(item.liftBlocked, true);
  });
  const blocking = page.allItems().filter((item) => page.isRequiredNow(item) && !item.result);
  assert.ok(!blocking.some((item) => item.liftRequired), '举升组必检项不再阻塞完成预检');

  // 举升后自动记的未检恢复为待检查，由店员逐项填写。
  page.onLiftChange({ detail: { value: true } });
  assert.equal(findItem(page, 'brake_thickness').result, '');
  assert.equal(findItem(page, 'brake_thickness').autoUnchecked, false);

  // 再关掉举升：整组重新记为未检。
  page.onLiftChange({ detail: { value: false } });
  assert.equal(findItem(page, 'brake_thickness').result, 'unchecked');
  assert.equal(findItem(page, 'brake_thickness').autoUnchecked, true);
  delete global.wx;
});

test('店员手动填过的举升项不被举升开关覆盖', () => {
  installWx();
  const page = setupPage();
  const liftGi = page.data.checklist.findIndex((group) => group.liftRequired);
  page.setResult({ currentTarget: { dataset: { list: 'checklist', gi: liftGi, ii: 0, result: 'na' } } });
  page.onItemNoteInput({ currentTarget: { dataset: { list: 'checklist', gi: liftGi, ii: 0 } }, detail: { value: '场地限制' } });
  assert.equal(page.data.checklist[liftGi].items[0].result, 'na');
  assert.equal(page.data.checklist[liftGi].items[0].autoUnchecked, false);

  page.onLiftChange({ detail: { value: true } });
  assert.equal(page.data.checklist[liftGi].items[0].result, 'na', '手动填的不适用不因举升被清空');
  delete global.wx;
});

test('举升组整组不适用入口已移除', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  const source = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.js'), 'utf8');
  assert.doesNotMatch(wxml, /lift-bulk/);
  assert.doesNotMatch(wxml, /fillLiftGroupNa/);
  assert.doesNotMatch(source, /fillLiftGroupNa/);
});
