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
    purpose: '启动时底盘异响可能来自启动机或支架松动',
    beyondFixed: '固定项没有查启动机与支架',
    relatedFixedItemKey: '',
    relatedFixedItemName: '',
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
    status: 'accepted',
    statusLabel: '已确认',
    requiresIndividualReview: false,
    overridden: false,
    deleted: false,
    inChecklist: true,
    teardownItemId: '',
    decidedByName: '陈师傅',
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
    fixedHints: options.fixedHints || [],
    legacyCollapsedNames: options.legacyCollapsedNames || [],
    roadTest: options.roadTest || { decided: false, required: false, reason: '', confidenceLabel: '' },
    teardownItems: options.teardownItems || [],
    summary: {
      total: rows.length,
      pending: 0,
      landed: rows.filter((row) => !row.deleted).length,
      rejected: rows.filter((row) => row.deleted).length,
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
  assert.match(source, /function removePrecheckPlanItem/);
  assert.match(source, /getPrecheckPlan,\s*generatePrecheckPlan,\s*removePrecheckPlanItem,/);
  const page = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.js'), 'utf8');
  assert.match(page, /constants\/precheck-plan/);
});

test('固定项同部位的加强建议写在固定项标题下方，不另开项目', () => {
  installWx();
  const page = setupPage();
  const plan = planView([], {
    generated: true,
    fixedHints: [{
      fixedItemKey: 'brake_thickness',
      fixedItemName: '刹车片/刹车盘厚度',
      text: '启动后轻踩刹车静止听异响；举升重点看片端面、背板、消音片',
      judgmentId: 'aj_hint_brake',
      confidence: 'medium',
      confidenceLabel: '把握一般'
    }]
  });
  page.applyPlan(plan);

  assert.equal(page.data.extras.length, 0, '固定项已有同一部位时不另开检测项');
  const brake = findItem(page, 'brake_thickness');
  assert.equal(brake.aiHint, '启动后轻踩刹车静止听异响；举升重点看片端面、背板、消音片');
  assert.equal(brake.aiHintExpanded, false, 'AI 说明默认收起');
  assert.equal(findItem(page, 'suspension').aiHint, '');
  assert.equal(page.data.plan.fixedHints.length, 1);

  let gi = -1;
  let ii = -1;
  page.data.checklist.forEach((group, groupIndex) => {
    const itemIndex = group.items.findIndex((item) => item.checklistKey === 'brake_thickness');
    if (itemIndex >= 0) { gi = groupIndex; ii = itemIndex; }
  });
  page.toggleFixedHint({ currentTarget: { dataset: { list: 'checklist', gi, index: ii } } });
  assert.equal(findItem(page, 'brake_thickness').aiHintExpanded, true, '点击「AI 说明」才展开检测方法');
  page.toggleFixedHint({ currentTarget: { dataset: { list: 'checklist', gi, index: ii } } });
  assert.equal(findItem(page, 'brake_thickness').aiHintExpanded, false);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.match(wxml, /catchtap="toggleFixedHint"/);
  assert.match(wxml, /AI 说明/);
  assert.match(wxml, /检测方法：\{\{item\.aiHint\}\}/);
  assert.doesNotMatch(wxml, /待举升/);
  delete global.wx;
});

test('旧版同部位症状检测项不再显示：读取时折回固定项提示并隐藏重复项', () => {
  installWx();
  const page = setupPage();
  const built = page.buildChecklist([
    { id: 'i_old', name: '启动后轻踩刹车静止听异响', groupName: '症状检测', result: '', state: '', disposition: '' }
  ], false, false, false);
  page.data.extras = built.extras;
  assert.equal(page.data.extras.length, 1, '模拟旧数据里已持久化的重复检测项');
  const plan = planView([], {
    generated: true,
    legacyCollapsedNames: ['启动后轻踩刹车静止听异响'],
    fixedHints: [{
      fixedItemKey: 'brake_thickness',
      fixedItemName: '刹车片/刹车盘厚度',
      text: '启动后轻踩刹车静止听异响',
      judgmentId: 'aj_legacy_brake',
      confidence: 'medium',
      confidenceLabel: '把握一般'
    }]
  });
  page.applyPlan(plan);

  assert.equal(page.data.extras.length, 0, '旧版重复检测项自动隐藏');
  assert.equal(findItem(page, 'brake_thickness').aiHint, '启动后轻踩刹车静止听异响');
  delete global.wx;
});

test('AI 推荐项直接进入同一份清单，标注 AI 推荐，理由默认收起', () => {
  installWx();
  const page = setupPage();
  const plan = planView([{ name: '启动机与发动机支架紧固' }]);
  page.applyPlan(plan);

  const added = page.data.extras.find((item) => item.name === '启动机与发动机支架紧固');
  assert.ok(added, 'AI 推荐项直接出现在同一份清单里');
  assert.equal(added.groupName, '症状检测');
  assert.equal(added.result, '', '只建项目，不预填检查结果');
  assert.equal(added.aiJudgmentId, 'aj_启动机与发动机支架紧固');
  assert.equal(added.aiReason, '启动时底盘异响可能来自启动机或支架松动');
  assert.equal(added.aiBeyondFixed, '固定项没有查启动机与支架');
  assert.equal(added.aiExpanded, false, '理由默认收起');
  assert.equal(page.data.extrasMeta.title, '症状检测');

  // 点击「为什么查」才展开整段理由。
  page.toggleAiReason({ currentTarget: { dataset: { list: 'extras', index: 0 } } });
  assert.equal(page.data.extras[0].aiExpanded, true);
  page.toggleAiReason({ currentTarget: { dataset: { list: 'extras', index: 0 } } });
  assert.equal(page.data.extras[0].aiExpanded, false);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.match(wxml, /AI 推荐/);
  assert.match(wxml, /为什么查/);
  assert.match(wxml, /check-item__remove/);
  assert.match(wxml, /catchtap="removePlanItem"/);
  delete global.wx;
});

test('需拆检的项进入同一份清单并标待车主授权，未授权不能记录结果', () => {
  installWx();
  const page = setupPage();
  const check = {
    name: '变速箱与发动机连接处',
    method: 'teardown',
    methodLabel: '需拆检',
    requiresTeardown: true,
    part: '变速箱与发动机连接处',
    teardownReason: '不拆看不到连接处间隙',
    lookFor: '连接螺栓是否松动、垫片是否缺失',
    risks: '拆装可能损坏密封垫',
    inChecklist: false,
    teardownItemId: 't1'
  };
  page.applyPlan(planView([check], { teardownItems: [TEARDOWN_ITEM] }));
  assert.equal(page.data.plan.teardownItems.length, 1);
  assert.equal(page.data.plan.teardownItems[0].recordable, false);
  assert.equal(page.data.plan.teardownItems[0].aiJudgmentId, 'aj_变速箱与发动机连接处');
  assert.equal(page.data.plan.teardownItems[0].aiExpanded, false);
  assert.equal(page.data.extras.length, 0, '拆检项不进入普通检查项');

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.match(wxml, /需拆检 · 待车主授权/);
  assert.match(wxml, /未获车主授权，不能拆检、不能记录结果/);
  delete global.wx;
});

test('删除 AI 推荐项：清单同步移除，服务端留痕', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.removePrecheckPlanItem;
  const sent = [];
  api.removePrecheckPlanItem = async (orderId, judgmentId) => {
    sent.push({ orderId, judgmentId });
    return planView([{ name: '启动机紧固' }, { name: '底盘护板', deleted: true, inChecklist: false }]);
  };
  try {
    const plan = planView([{ name: '启动机紧固' }, { name: '底盘护板' }]);
    page.applyPlan(plan);
    page.addPlanChecks(plan);
    assert.equal(page.data.extras.length, 2);

    await page.removePlanItem({ currentTarget: { dataset: { judgmentId: 'aj_底盘护板' } } });
    assert.deepEqual(sent, [{ orderId: 'o1', judgmentId: 'aj_底盘护板' }]);
    assert.deepEqual(page.data.extras.map((item) => item.name), ['启动机紧固']);
    assert.equal(page.data.plan.checks.find((check) => check.name === '底盘护板').deleted, true);
  } finally {
    api.removePrecheckPlanItem = original;
    delete global.wx;
  }
});

test('路试由诉求决定：未判断或不需要时整组移除，需要时升级为必做', () => {
  installWx();
  const page = setupPage();
  const roadIndex = page.data.checklist.findIndex((group) => group.group === 'road');
  assert.equal(page.data.checklist[roadIndex].hidden, true, '未判断时本次不安排路试');
  assert.equal(page.allItems().some((item) => item.roadItem), false);
  assert.equal(page.data.progress.requiredTotal, 13);
  assert.equal(page.data.progress.total, 25);

  page.applyPlan(planView([], {
    roadTest: { decided: true, required: false, reason: '诉求与行驶表现无关', confidenceLabel: '把握高' }
  }));
  assert.equal(page.data.checklist[roadIndex].hidden, true);
  assert.equal(page.allItems().some((item) => item.roadItem), false);

  page.applyPlan(planView([], {
    roadTest: { decided: true, required: true, reason: '异响与行驶状态有关', confidenceLabel: '把握一般' }
  }));
  assert.equal(page.data.checklist[roadIndex].hidden, false);
  const roadItems = page.allItems().filter((item) => item.roadItem);
  assert.equal(roadItems.length, 4);
  assert.equal(roadItems.every((item) => item.requiredNow), true, '需要路试时整组升级为必做');
  assert.equal(page.data.progress.total, 29);
  delete global.wx;
});

test('停止输入 3 秒后才编排；输入慢不会反复触发；内容没变不重复编排', async () => {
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
    // 诉求太短不编排。
    page.setData({ 'intake.demand': '异响' });
    page.scheduleAutoPlan();
    await wait(3300);
    assert.equal(saved.length, 1, '诉求照常自动保存');
    assert.equal(generated, 0);

    // 输入慢、间隔长：连续几次输入只触发一次编排。
    page.setData({ 'intake.demand': '启动时底盘异响' });
    page.scheduleAutoPlan();
    await wait(800);
    page.setData({ 'intake.demand': '启动时底盘异响，' });
    page.scheduleAutoPlan();
    await wait(800);
    page.setData({ 'intake.demand': '启动时底盘异响，冷车明显' });
    page.scheduleAutoPlan();
    assert.equal(generated, 0, '还在输入，不触发编排');
    await wait(3300);
    assert.equal(saved.length, 2);
    assert.equal(generated, 1);
    assert.equal(page.data.plan.generated, true);

    // 同样的内容不重复保存、不重复编排。
    page.scheduleAutoPlan();
    await wait(3300);
    assert.equal(saved.length, 2);
    assert.equal(generated, 1);

    // 两次自动编排至少间隔 30 秒：诉求变更先保存，编排排队等待。
    page.setData({ 'intake.demand': '启动时底盘异响，伴随方向盘抖动' });
    page.scheduleAutoPlan();
    await wait(3300);
    assert.equal(saved.length, 3);
    assert.equal(generated, 1, '间隔内不重复分析');
    assert.ok(page._generateTimer, '编排排队等待间隔结束');
  } finally {
    api.updateOrder = originalUpdate;
    api.generatePrecheckPlan = originalGenerate;
    if (page._generateTimer) clearTimeout(page._generateTimer);
    delete global.wx;
  }
});

test('手动重新编排不受间隔限制', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const original = api.generatePrecheckPlan;
  const forces = [];
  api.generatePrecheckPlan = async (orderId, payload) => {
    forces.push(payload && payload.force);
    return planView([{ name: '启动机紧固' }]);
  };
  try {
    page.regeneratePlan();
    await flush();
    assert.deepEqual(forces, [true]);
    assert.equal(page.data.plan.generated, true);
  } finally {
    api.generatePrecheckPlan = original;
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
