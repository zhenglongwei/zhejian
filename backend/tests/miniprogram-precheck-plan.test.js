const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CHECK_METHODS } = require('../../constants/precheck-plan');

const ROOT = path.resolve(__dirname, '../..');

function installWx() {
  const calls = { toasts: [], sheets: [] };
  global.wx = {
    showToast(options) { calls.toasts.push(options); },
    showActionSheet(options) { calls.sheets.push(options); },
    navigateTo(options) { calls.navigateTo = options; },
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

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
function planView(checks, options = {}) {
  const rows = checks.map((check) => Object.assign({
    judgmentId: 'aj_' + check.name,
    name: check.name,
    why: '启动时底盘异响可能来自启动机或支架松动',
    method: 'visual',
    methodLabel: '目视 / 听诊',
    requiresTeardown: false,
    part: '',
    teardownReason: '',
    lookFor: '',
    risks: '',
    reason: '启动时底盘异响可能来自启动机或支架松动',
    confidence: 'high',
    confidenceLabel: '把握高',
    risk: '',
    riskLabel: '',
    status: 'pending',
    statusLabel: '待确认',
    requiresIndividualReview: false,
    overridden: false,
    landed: false,
    inChecklist: false,
    teardownItemId: '',
    decidedByName: '',
    decidedAt: '',
    decisionNote: ''
  }, check));
  return {
    generated: options.generated === undefined ? rows.length > 0 : options.generated,
    stale: !!options.stale,
    canGenerate: options.canGenerate !== false,
    empty: !!options.empty,
    message: options.message || '',
    checks: rows,
    teardownItems: options.teardownItems || [],
    summary: {
      total: rows.length,
      pending: rows.filter((row) => row.status === 'pending').length,
      landed: rows.filter((row) => row.landed).length,
      rejected: 0,
      teardown: rows.filter((row) => row.requiresTeardown).length
    }
  };
}

const TEARDOWN_ITEM = {
  id: 't1',
  part: '变速箱与发动机连接处',
  reason: '不拆看不到连接处间隙',
  inspectTarget: '连接螺栓是否松动、垫片是否缺失',
  result: '',
  resultLabel: '待拆检',
  finding: '',
  authorizationId: '',
  authorizationStatus: '',
  authorizationStatusLabel: '未发起授权',
  recordable: false
};

test('小程序端与后端共用同一份症状检测口径', () => {
  assert.deepEqual(CHECK_METHODS, ['visual', 'lift', 'road', 'teardown']);
  const source = fs.readFileSync(path.join(ROOT, 'services/api.js'), 'utf8');
  assert.match(source, /function getPrecheckPlan/);
  assert.match(source, /function generatePrecheckPlan/);
  assert.match(source, /function decidePrecheckPlanItem/);
  assert.match(source, /function decidePrecheckPlan\b/);
  assert.match(source, /getPrecheckPlan,\s*generatePrecheckPlan,\s*decidePrecheckPlanItem,\s*decidePrecheckPlan,/);
  const page = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.js'), 'utf8');
  assert.match(page, /constants\/precheck-plan/);
});

test('建议只出草稿：待确认不进清单，拍板之后才进入同一份清单', () => {
  installWx();
  const page = setupPage();
  assert.equal(page.data.progress.requiredTotal, 13);
  assert.equal(page.data.progress.total, 29);

  page.applyPlan(planView([{ name: '启动机与发动机支架紧固' }]));
  assert.equal(page.data.extras.length, 0, '待确认的建议不改变清单');
  assert.equal(page.data.plan.checks.length, 1);
  assert.equal(page.data.plan.expanded, true, '有待确认项时默认展开');

  const landed = planView([{
    name: '启动机与发动机支架紧固',
    status: 'accepted',
    statusLabel: '已确认',
    landed: true,
    inChecklist: true
  }]);
  page.applyPlan(landed);
  page.addPlanChecks(landed);
  const added = page.data.extras.find((item) => item.name === '启动机与发动机支架紧固');
  assert.ok(added, '确认后的检测项出现在同一份清单里');
  assert.equal(added.groupName, '症状检测');
  assert.equal(added.result, '', '只建项目，不预填检查结果');
  assert.equal(page.data.extrasMeta.title, '症状检测');
  delete global.wx;
});

test('需拆检的项进入同一份清单并标待车主授权，未授权不能记录结果', () => {
  installWx();
  const page = setupPage();
  page.applyPlan(planView([{
    name: '变速箱与发动机连接处',
    method: 'teardown',
    methodLabel: '需拆检',
    requiresTeardown: true,
    part: '变速箱与发动机连接处',
    teardownReason: '不拆看不到连接处间隙',
    lookFor: '连接螺栓是否松动、垫片是否缺失',
    risks: '拆装可能损坏密封垫',
    risk: 'price',
    riskLabel: '涉及价格',
    requiresIndividualReview: true
  }], { teardownItems: [TEARDOWN_ITEM] }));
  assert.equal(page.data.plan.teardownItems.length, 1);
  assert.equal(page.data.plan.teardownItems[0].recordable, false);
  assert.equal(page.data.plan.batchableCount, 0, '需拆检的项必须逐项过目');

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.match(wxml, /需拆检 · 待车主授权/);
  assert.match(wxml, /未获车主授权，不能拆检、不能记录结果/);
  assert.match(wxml, /拆哪些部位/);
  assert.match(wxml, /为什么必须拆/);
  assert.match(wxml, /拆完看什么/);
  delete global.wx;
});

test('改判走表单：店员版本提交给后端，AI 原判断保留', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.decidePrecheckPlanItem;
  const sent = [];
  api.decidePrecheckPlanItem = async (orderId, judgmentId, payload) => {
    sent.push({ orderId, judgmentId, payload });
    return {
      judgment: { id: judgmentId, status: 'rejected' },
      plan: planView([{
        name: '启动机紧固（举升复查）',
        method: 'lift',
        methodLabel: '举升检查',
        status: 'rejected',
        statusLabel: '已改判',
        overridden: true,
        landed: true,
        inChecklist: true
      }])
    };
  };
  try {
    page.applyPlan(planView([{ name: '启动机紧固' }]));
    page.openPlanOverride({ currentTarget: { dataset: { id: 'aj_启动机紧固' } } });
    assert.equal(page.data.planOverride.visible, true);
    assert.equal(page.data.planOverride.name, '启动机紧固');

    page.onPlanOverrideInput({ currentTarget: { dataset: { field: 'name' } }, detail: { value: '启动机紧固（举升复查）' } });
    page.onPlanOverrideMethod({ detail: { value: 1 } });
    await page.submitPlanOverride();

    assert.equal(sent[0].payload.action, 'override');
    assert.equal(sent[0].payload.name, '启动机紧固（举升复查）');
    assert.equal(sent[0].payload.method, 'lift');
    assert.equal(page.data.planOverride.visible, false);
    assert.equal(page.data.plan.checks[0].statusLabel, '已改判');
    assert.ok(page.data.extras.find((item) => item.name === '启动机紧固（举升复查）'));
  } finally {
    api.decidePrecheckPlanItem = original;
    delete global.wx;
  }
});

test('批量确认只提交可批量确认的判断', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.decidePrecheckPlan;
  let sent = null;
  api.decidePrecheckPlan = async (orderId, payload) => {
    sent = payload;
    return {
      judgments: [],
      plan: planView([{ name: '启动机紧固', status: 'accepted', statusLabel: '已确认', landed: true, inChecklist: true }])
    };
  };
  try {
    page.applyPlan(planView([
      { name: '启动机紧固', requiresIndividualReview: false },
      {
        name: '变速箱与发动机连接处',
        method: 'teardown',
        methodLabel: '需拆检',
        requiresTeardown: true,
        risk: 'price',
        requiresIndividualReview: true
      }
    ]));
    assert.equal(page.data.plan.batchableCount, 1);
    await page.confirmBatchPlan();
    assert.deepEqual(sent.judgmentIds, ['aj_启动机紧固']);
    assert.equal(page.data.plan.batchableCount, 0);
    assert.ok(page.data.extras.find((item) => item.name === '启动机紧固'));
  } finally {
    api.decidePrecheckPlan = original;
    delete global.wx;
  }
});

test('诉求停止输入后自动保存并立即编排；变更后自动重排一次', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalUpdate = api.updateOrder;
  const originalGenerate = api.generatePrecheckPlan;
  const saved = [];
  let generated = 0;
  api.updateOrder = async (orderId, patch) => { saved.push(patch); return {}; };
  api.generatePrecheckPlan = async () => { generated += 1; return planView([{ name: '启动机紧固' }]); };
  try {
    page.setData({ 'intake.demand': '启动时底盘异响', symptomCondition: '冷车启动时' });
    page.scheduleAutoPlan();
    await wait(1400);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].demand, '启动时底盘异响');
    assert.equal(saved[0].symptomCondition, '冷车启动时');
    assert.equal(saved[0].draft, true);
    assert.equal(generated, 1, '停止输入后立即编排，不必先点存草稿');
    assert.equal(page.data.plan.generated, true);

    // 内容没变不重复保存、不重复编排。
    page.scheduleAutoPlan();
    await wait(1400);
    assert.equal(saved.length, 1);
    assert.equal(generated, 1);

    // 诉求变更后自动重排一次。
    page.setData({ 'intake.demand': '启动时底盘异响，伴随方向盘抖动' });
    page.scheduleAutoPlan();
    await wait(1400);
    assert.equal(saved.length, 2);
    assert.equal(generated, 2);
  } finally {
    api.updateOrder = originalUpdate;
    api.generatePrecheckPlan = originalGenerate;
    delete global.wx;
  }
});

test('登记诉求后进入页面自动编排一次；AI 不可用时手工流程不受影响', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalGet = api.getPrecheckPlan;
  const originalGenerate = api.generatePrecheckPlan;
  let generated = 0;
  api.getPrecheckPlan = async () => planView([], { generated: false, canGenerate: true });
  api.generatePrecheckPlan = async () => {
    generated += 1;
    return planView([{ name: '启动机紧固' }]);
  };
  try {
    await page.ensurePlan();
    await flush();
    assert.equal(generated, 1);
    assert.equal(page.data.plan.generated, true);

    api.getPrecheckPlan = async () => { throw new Error('AI 检测清单尚未配置，可按默认清单检查'); };
    await page.ensurePlan();
    assert.equal(page.data.plan.error, 'AI 检测清单尚未配置，可按默认清单检查');
    assert.equal(page.data.progress.requiredTotal, 13, 'AI 不可用时清单保持预检固定项');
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
