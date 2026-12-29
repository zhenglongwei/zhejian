const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CHECK_METHODS } = require('../../constants/precheck-plan');
const { precheckChecklistStats } = require('../../constants/precheck-checklist');

const ROOT = path.resolve(__dirname, '../..');

function installWx() {
  const calls = { toasts: [], sheets: [] };
  global.wx = {
    showToast(options) { calls.toasts.push(options); },
    pageScrollTo() {},
    showActionSheet(options) { calls.sheets.push(options); },
    navigateTo(options) { calls.navigateTo = options; },
    createSelectorQuery() {
      const query = {
        in() { return this; },
        select() { return this; },
        selectAll() { return this; },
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
    diagnosis: options.diagnosis !== undefined ? options.diagnosis : null,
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
  assert.doesNotMatch(wxml, /catchtap="toggleFixedHint"/, 'AI 说明按钮已随页面内嵌 AI 一并移除');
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

test('预检页移除内嵌编排卡片与说明按钮，保留异常项 AI 识图入口与右下角悬浮对话框', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.doesNotMatch(wxml, /plan-card/, '内嵌 AI 检测建议卡片已删除');
  assert.doesNotMatch(wxml, /AI 检测建议/);
  assert.doesNotMatch(wxml, /manualDiagnose|onAiAssistToggle/);
  assert.match(wxml, /bindtap="recognizeItem"/, '异常证据区保留 AI 识图填单入口');
  assert.doesNotMatch(wxml, /catchtap="recognizeUnboundPhoto"/);
  assert.doesNotMatch(wxml, /toggleFixedHint|toggleAiReason/);
  assert.doesNotMatch(wxml, /AI 写说明/);
  assert.match(wxml, /<agent-chat[\s\S]*?bind:agentactions="onAgentActions"/, '保留悬浮 AI 助手入口');

  const clean = wxml.replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  const tagPattern = /<\/?([a-zA-Z][\w-]*)(?:\s[^<>]*?)?\/?>/g;
  let match;
  while ((match = tagPattern.exec(clean))) {
    const token = match[0];
    const name = match[1];
    if (token.startsWith('<!') || token.endsWith('/>')) continue;
    if (token.startsWith('</')) assert.equal(stack.pop(), name, '闭合标签 ' + name + ' 不匹配');
    else stack.push(name);
  }
  assert.deepEqual(stack, [], '清理后 WXML 标签配平');
});

test('AI 建议未确认采用时不自动进入预检页清单；确认落库后出现在清单且标 AI 推荐、理由收起', () => {
  installWx();
  const page = setupPage();
  const plan = planView([{ name: '启动机与发动机支架紧固' }]);
  page.applyPlan(plan);

  assert.equal(page.data.extras.length, 0, '未在对话框确认采用的 AI 建议不自动出现在预检页清单');

  // 店员在对话框点击「采用并加入清单」落库（或模拟 loadOrder 已带出待检项）后，清单项交互正常。
  page.addPlanChecks(plan);
  const added = page.data.extras.find((item) => item.name === '启动机与发动机支架紧固');
  assert.ok(added, '采用后的检查项出现在同一份清单里');
  assert.equal(added.groupName, '症状检测');
  assert.equal(added.result, '', '只建项目，不预填检查结果');
  assert.equal(added.aiJudgmentId, 'aj_启动机与发动机支架紧固');
  assert.equal(added.aiReason, '启动时底盘异响可能来自启动机或支架松动');
  assert.equal(added.aiBeyondFixed, '固定项没有查启动机与支架');
  assert.equal(added.aiExpanded, false, '理由默认收起');
  assert.equal(page.data.extrasMeta.title, '症状检测');

  page.toggleAiReason({ currentTarget: { dataset: { list: 'extras', index: 0 } } });
  assert.equal(page.data.extras[0].aiExpanded, true);
  page.toggleAiReason({ currentTarget: { dataset: { list: 'extras', index: 0 } } });
  assert.equal(page.data.extras[0].aiExpanded, false);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.match(wxml, /AI 推荐/);
  assert.doesNotMatch(wxml, /catchtap="toggleAiReason"/);
  assert.match(wxml, /check-item__remove/);
  assert.match(wxml, /catchtap="removePlanItem"/);
  delete global.wx;
});

test('AI 未授权建议拆检项不自动出现在预检页；已发起车主授权的拆检项照常展示', () => {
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
  // 仅 AI 建议、未发起授权：不自动展示在预检页
  page.applyPlan(planView([check], { teardownItems: [Object.assign({}, TEARDOWN_ITEM, { source: 'symptom' })] }));
  assert.equal(page.data.plan.teardownItems.length, 0, 'AI 未采用拆检建议不自动冒出在预检页');
  assert.equal(page.data.extras.length, 0);

  // 已发起车主授权（或手动添加）：照常展示并标明授权状态
  page.applyPlan(planView([check], {
    teardownItems: [Object.assign({}, TEARDOWN_ITEM, { authorizationId: 'da_1', authorizationStatus: 'pending', authorizationStatusLabel: '待车主确认' })]
  }));
  assert.equal(page.data.plan.teardownItems.length, 1, '已发起授权的拆检项正常展示');
  assert.equal(page.data.plan.teardownItems[0].recordable, false);
  assert.equal(page.data.plan.teardownItems[0].aiJudgmentId, 'aj_变速箱与发动机连接处');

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

test('路试组常驻显示：未判断或不需要时为选检，需要时升级为必做', () => {
  installWx();
  const page = setupPage();
  const roadIndex = page.data.checklist.findIndex((group) => group.group === 'road');
  assert.equal(page.data.checklist[roadIndex].hidden, false, '路试组常驻显示');
  assert.equal(page.allItems().filter((item) => item.roadItem).length, 4);
  assert.equal(page.data.progress.requiredTotal, precheckChecklistStats('quick').required);
  assert.equal(page.data.progress.total, precheckChecklistStats('quick').total);

  page.applyPlan(planView([], {
    roadTest: { decided: true, required: false, reason: '诉求与行驶表现无关', confidenceLabel: '把握高' }
  }));
  assert.equal(page.data.checklist[roadIndex].hidden, false);
  const roadItemsOptional = page.allItems().filter((item) => item.roadItem);
  assert.equal(roadItemsOptional.length, 4);
  assert.equal(roadItemsOptional.every((item) => !item.requiredNow), true, '不需要路试时保持选检');

  page.applyPlan(planView([], {
    roadTest: { decided: true, required: true, reason: '异响与行驶状态有关', confidenceLabel: '把握一般' }
  }));
  assert.equal(page.data.checklist[roadIndex].hidden, false);
  const roadItems = page.allItems().filter((item) => item.roadItem);
  assert.equal(roadItems.length, 4);
  assert.equal(roadItems.every((item) => item.requiredNow), true, '需要路试时整组升级为必做');
  assert.equal(page.data.progress.total, precheckChecklistStats('quick').total);
  delete global.wx;
});

test('40 类新清单在预检页：快速 13 必检，完整 32 必检，新增选检不阻塞完成', async () => {
  installWx();
  try {
    const page = setupPage();
    assert.deepEqual(
      Object.fromEntries(page.data.checklist.map((group) => [group.group, group.items.length])),
      { exterior: 13, cabin: 14, road: 4, lift: 9 }
    );
    assert.equal(page.data.progress.total, 40);
    assert.equal(page.data.progress.requiredTotal, 13);

    page.data.precheckMode = 'full';
    page.refreshGroupSummaries();
    assert.equal(page.data.progress.requiredTotal, 32);
    assert.equal(findItem(page, 'window_lock').requiredNow, true);
    assert.equal(findItem(page, 'horn').requiredNow, false);
    assert.equal(findItem(page, 'alternator_charge').requiredNow, false);

    assert.equal(page.validateCompletion(), false);
    const failedKeys = page.data.formErrors.map((error) => error.itemKey);
    ['c_window_lock', 'c_wheel_bolt', 'c_glass_damage', 'c_ac_cooling', 'c_cabin_filter', 'c_coolant_hose', 'c_brake_handbrake']
      .forEach((key) => assert.ok(failedKeys.includes(key), `${key} 应在完整必检缺口中`));
    assert.ok(!failedKeys.includes('c_horn'), '选检喇叭空白不进完成阻塞');

    page.data.formErrors.forEach((error) => {
      const ref = page.itemRefs().find((entry) => entry.item.key === error.itemKey);
      if (ref && error.kind === 'required') ref.item.result = 'normal';
    });
    page.refreshGroupSummaries();
    assert.equal(page.validateCompletion(), true, '新增必检确认、选检留空时可完成');
    await wait(180);
  } finally {
    delete global.wx;
  }
});

test('页面内任何操作都不自动调 AI 生成：打字与记异常只保存草稿/标更新', async () => {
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
    page.setData({ 'intake.demand': '启动时底盘异响' });
    page.scheduleAutoPlan();
    page.flushAutoPlan();
    await flush();
    await flush();
    assert.equal(saved.length, 1, '打字只触发自动保存草稿');
    assert.equal(generated, 0, '打字保存不触发 AI');

    fillFirstGroupsRequired(page);
    page.schedulePlanAfterFindingsChange();
    page.setData({ 'intake.demand': '启动时底盘异响，伴随抖动' });
    page.scheduleAutoPlan();
    page.flushAutoPlan();
    await flush();
    await flush();
    assert.equal(saved.length, 2, '诉求变更后自动保存最新草稿');
    assert.equal(generated, 0, '页面任何自动流程都不调 generatePrecheckPlan，诊断统一走 AI 助手对话框');
    assert.equal(page._generateTimer, undefined, '无后台重排定时器');
  } finally {
    api.updateOrder = originalUpdate;
    api.generatePrecheckPlan = originalGenerate;
    if (page._autoPlanTimer) clearTimeout(page._autoPlanTimer);
    delete global.wx;
  }
});

test('店员在对话框确认采用后落库，onAgentActions 刷新带入新项且不再调 AI；未采用建议不混入', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalGet = api.getPrecheckPlan;
  const originalGenerate = api.generatePrecheckPlan;
  const originalLoadOrder = page.loadOrder;
  let generated = 0;
  // 模拟确认后服务端已把「右前下摆臂球头间隙」写入 inspectionItem，loadOrder 重建 extras 带出。
  page.loadOrder = async () => {
    page.setData({
      extras: [{
        key: 'i_adopted_1', name: '右前下摆臂球头间隙', groupName: '症状检测',
        result: '', note: '', handling: '', aiJudgmentId: 'aj_adopt_1'
      }]
    });
  };
  api.getPrecheckPlan = async () => planView([
    { name: '右前下摆臂球头间隙' },
    { name: '店员没点采用的项' }
  ], {
    generated: true,
    diagnosis: { symptomSummary: '过坎异响', directions: [], roadTestAdvice: { suggested: true, reason: '确认异响工况' } }
  });
  api.generatePrecheckPlan = async () => { generated += 1; return planView([]); };
  try {
    await page.onAgentActions({ detail: { results: [{ ok: true, tool: 'add_precheck_suggestions' }] } });
    assert.equal(generated, 0, '对话框已确认落库，页面只读拉取不再调 AI 生成');
    const names = page.data.extras.map((item) => item.name);
    assert.deepEqual(names, ['右前下摆臂球头间隙'], '只保留确认采用已落库的项，未点采用的 AI 建议不混入清单');
    assert.ok(!page.data.extras[0].aiJudgmentId || page.data.extras.length === 1, '不重复添加同一项');
  } finally {
    api.getPrecheckPlan = originalGet;
    api.generatePrecheckPlan = originalGenerate;
    page.loadOrder = originalLoadOrder;
    delete global.wx;
  }
});

test('进入页面 ensurePlan 只读拉取已有建议项，不自动跑 AI；接口不可用时静默不影响手工清单', async () => {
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
    assert.equal(generated, 0, '刚进页面只拉已有结果不调 AI');
    fillFirstGroupsRequired(page);
    page.schedulePlanAfterFindingsChange();
    await page.ensurePlan();
    await flush();
    assert.equal(generated, 0, '环车机舱填齐后也不自动调 AI');

    api.getPrecheckPlan = async () => { throw new Error('AI 暂不可用'); };
    await page.ensurePlan();
    assert.equal(page.data.plan.error, '', '不再在页面弹 AI 错误提示');
    assert.equal(page.data.progress.requiredTotal, 13, 'AI 不可用时预置固定清单不受影响');
  } finally {
    api.getPrecheckPlan = originalGet;
    api.generatePrecheckPlan = originalGenerate;
    delete global.wx;
  }
});

function fillFirstGroupsRequired(page) {
  page.data.checklist.forEach((group) => {
    if (group.group !== 'exterior' && group.group !== 'cabin') return;
    group.items.forEach((item) => {
      if (!item.hidden && !item.liftBlocked && page.isRequiredNow(item)) item.result = 'normal';
    });
  });
  page.refreshGroupSummaries();
}

test('已确认采用入清单的建议项在历史开关关闭时照常展示与提交，不丢已填记录', () => {
  installWx();
  const page = setupPage();
  page.data.aiAssistEnabled = false;
  page.data.order = { aiAssistEnabled: false };
  page.applyPlan(planView([{ name: '启动机与发动机支架紧固' }]));
  page.addPlanChecks(page.data.plan);
  const aiExtra = page.data.extras.find((item) => item.name === '启动机与发动机支架紧固');
  assert.ok(aiExtra);
  aiExtra.result = 'abnormal';
  aiExtra.bodyPart = '右前发动机支架';
  aiExtra.note = '胶套开裂渗油';
  aiExtra.handling = 'now';
  page.refreshGroupSummaries();

  assert.equal(page.aiAssistEnabled(), true);
  assert.equal(page.allItems().some((item) => item.name === aiExtra.name), true, '建议项不被隐藏开关过滤');
  const submitted = page.inspectionItemsPayload();
  const kept = submitted.find((item) => item.name === aiExtra.name);
  assert.ok(kept && kept.note === '胶套开裂渗油');
  delete global.wx;
});

test('对话框回执全部失败时提示原因且不触发页面重载，部分成功时正常刷新', async () => {
  installWx();
  const wxCalls = { toasts: [] };
  global.wx.showToast = (o) => { wxCalls.toasts.push(o); };
  const page = setupPage();
  let loaded = 0;
  page.loadOrder = async () => { loaded += 1; };
  await page.onAgentActions({ detail: { results: [{ ok: false, tool: 'add_precheck_suggestions', error: '当前状态不能追加检查项' }] } });
  assert.equal(loaded, 0);
  assert.ok(wxCalls.toasts.some((t) => /不能追加/.test(t.title)));
  await page.onAgentActions({ detail: { results: [{ ok: false, error: 'bad' }, { ok: true, tool: 'update_precheck_item' }] } });
  assert.equal(loaded, 1);
  delete global.wx;
});

test('预检已完成或锁单时 planReadOnly 为 true，requestPlan 不发起诊断', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalGenerate = api.generatePrecheckPlan;
  let generated = 0;
  api.generatePrecheckPlan = async () => { generated += 1; return planView([]); };
  try {
    page.data.precheckCompleted = true;
    await page.requestPlan(true);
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

test('路试插队到举升前：按 itemKey 寻址不受分组位置变化影响，路试未强制时为常驻选检', () => {
  installWx();
  const page = setupPage();
  // 初始物理顺序即 车外 → 舱内 → 路试(常驻选检) → 举升。
  assert.deepEqual(page.data.checklist.map((g) => g.group), ['exterior', 'cabin', 'road', 'lift']);
  const roadGroupInit = page.data.checklist.find((g) => g.group === 'road');
  assert.equal(roadGroupInit.hidden, false);

  // AI 判定需要路试：applyPlan 后 syncChecklistOrder 保持 车外 → 舱内 → 路试 → 举升，且路试位于举升前、必检。
  page.applyPlan(planView([], { roadTest: { decided: true, required: true, reason: '制动异响需路试', confidenceLabel: '把握高' } }));
  const orderAfter = page.data.checklist.map((g) => g.group);
  const roadGi = orderAfter.indexOf('road');
  const liftGi = orderAfter.indexOf('lift');
  assert.ok(roadGi > 1 && roadGi < liftGi, '路试显示时排在举升前');
  const roadGroup = page.data.checklist[roadGi];
  assert.equal(roadGroup.hidden, false);
  assert.equal(roadGroup.items[0].requiredNow, true);

  // 模拟路试显示前后的旧下标：旧 gi 指向路试，但插队后传入 itemKey，结果/说明/部位必须写到路试项。
  const roadKey = roadGroup.items[0].key;
  page.setResult({ currentTarget: { dataset: { list: 'checklist', gi: liftGi, ii: 0, itemKey: roadKey, result: 'abnormal' } } });
  page.onItemNoteInput({ currentTarget: { dataset: { list: 'checklist', gi: liftGi, ii: 0, itemKey: roadKey } }, detail: { value: '60km/h 轻踩制动方向盘抖，建议检查制动盘' } });
  assert.equal(roadGroup.items[0].result, 'abnormal');
  assert.match(roadGroup.items[0].note, /方向盘抖/);
  // 举升组未被串改（仍受未举升闸门保护，可继续记 unchecked）。
  assert.equal(page.data.checklist[liftGi].items[0].note || '', '');

  // AI 判定不需要路试：路试组保持常驻选检，不增加必检缺口，已填结果不丢。
  page.applyPlan(planView([], { roadTest: { decided: true, required: false, reason: '', confidenceLabel: '' } }));
  const roadGroupOptional = page.data.checklist.find((g) => g.group === 'road');
  assert.equal(roadGroupOptional.hidden, false);
  assert.equal(roadGroupOptional.items[0].requiredNow, false, '可选路试不强制必检');
  assert.equal(roadGroupOptional.items[0].result, 'abnormal', '重排/开关显示不丢已填结果');
  delete global.wx;
});

test('诊断数据契约：方向标签不标价（供对话框/车主报告使用），页面不再渲染内嵌诊断卡', () => {
  installWx();
  const page = setupPage();
  page.applyPlan(planView([], {
    diagnosis: {
      symptomSummary: '车主反映低速过坎右前方异响，机舱检查见右前摆臂胶套渗油',
      directions: [
        { title: '下摆臂衬套/球头', rationale: '低速过坎异响且胶套渗油', action: 'disassembly', actionText: '拆解右前下摆臂检查球头间隙', confidence: 'high', located: false },
        { title: '机油压力/电路', rationale: '若伴随亮灯需读故障码', action: 'instrument', actionText: '用诊断仪读故障码与油压数据流', confidence: 'medium', located: true }
      ],
      roadTestAdvice: { suggested: true, reason: '路试确认异响出现的颠簸类型' },
      needMoreInfo: { needed: false },
      repairAdvice: '若确认球头间隙超限，建议更换下摆臂总成'
    }
  }));
  const d = page.data.plan.diagnosis;
  assert.ok(d);
  assert.equal(d.directions[0].actionLabel, '拆检 · 需车主授权');
  assert.equal(d.directions[1].actionLabel, '上仪器检测 · 不拆件');
  assert.doesNotMatch(JSON.stringify(d), /[¥￥]\s*\d/);

  const order = page.data.checklist.map((g) => g.group);
  assert.ok(order.indexOf('road') < order.indexOf('lift'));
  const road = page.data.checklist.find((g) => g.group === 'road');
  assert.equal(road.hidden, false);
  assert.equal(road.items[0].requiredNow, false);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.doesNotMatch(wxml, /plan-diag__dir/);
  delete global.wx;
});

test('症状笼统引导：给方向同时引导补路试或补描述，均不强制，补描述会展开时间条件折叠区', () => {
  installWx();
  const page = setupPage();
  page.applyPlan(planView([], {
    diagnosis: {
      symptomSummary: '车主只说“开着不舒服”',
      directions: [{ title: '行驶系/制动系统', rationale: '描述过于笼统', action: 'road_test', actionText: '平直路面 40-60km/h 匀速与轻制动各试一次' }],
      roadTestAdvice: { suggested: true, reason: '需路试明确是跑偏、抖动还是异响' },
      needMoreInfo: { needed: true, askText: '“不舒服”可能是跑偏、抖动或异响，建议做一次可选路试或补充出现速度/工况' }
    }
  }));
  assert.equal(page.data.plan.diagnosis.needMoreInfo.needed, true);
  const road = page.data.checklist.find((g) => g.group === 'road');
  assert.equal(road.hidden, false);
  assert.equal(road.items[0].requiredNow, false, '建议路试未标必检时仍选检');
  page.setData({ intakeMoreExpanded: false });
  page.onGoSupplementSymptom();
  assert.equal(page.data.intakeMoreExpanded, true);
  assert.equal(page.data.intakeExpanded, true);
  const liftGi = page.data.checklist.findIndex((g) => g.group === 'lift');
  page.setData({ [`checklist[${liftGi}].collapsed`]: true });
  page.onGoLiftGroup();
  assert.equal(page.data.checklist[liftGi].collapsed, false, '去看举升项会展开举升组并允许往下查');

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/inspect/index.wxml'), 'utf8');
  assert.doesNotMatch(wxml, /去路试（可选）/);
  assert.doesNotMatch(wxml, /去看举升项/);
  assert.doesNotMatch(wxml, /补充症状描述/);
  assert.doesNotMatch(wxml, /onGoSupplementSymptom/);
  delete global.wx;
});

test('诊断后新记异常绝不自动触发 AI 重跑；手动路试开关可露出可选路试组', async () => {
  installWx();
  const api = require('../../services/api');
  const page = setupPage();
  const originalGenerate = api.generatePrecheckPlan;
  let genCalls = 0;
  api.generatePrecheckPlan = async () => { genCalls += 1; return planView([]); };
  try {
    page.applyPlan(planView([], {
      diagnosis: { symptomSummary: '初步判断右前异响', directions: [{ title: '悬挂胶套', rationale: '初报', action: 'instrument', actionText: '检查胶套' }], roadTestAdvice: { suggested: false }, needMoreInfo: { needed: false } }
    }));
    const cabinItem = page.data.checklist.find((g) => g.group === 'cabin').items.find((i) => !i.hidden);
    page.setResult({ currentTarget: { dataset: { list: 'checklist', gi: 1, ii: page.data.checklist[1].items.indexOf(cabinItem), itemKey: cabinItem.key, result: 'abnormal' } } });
    await flush();
    assert.equal(genCalls, 0, '新记异常不自动发起后台 AI 生成');
    assert.equal(page._generateTimer, undefined, '不自动发起后台生成定时器');
    page.onGoRoadTest();
    const road = page.data.checklist.find((g) => g.group === 'road');
    assert.equal(road.hidden, false);
    assert.equal(road.items[0].requiredNow, false, '手动去路试不强制必检');
  } finally {
    api.generatePrecheckPlan = originalGenerate;
    delete global.wx;
  }
});

test('预检页拆检区过滤未授权的症状推导旧建议（兼容 sourceLabel），不误伤已授权项', () => {
  installWx();
  try {
    const page = setupPage();
    page.data.extras = [{ id: 'i1', name: '底盘悬挂衬套检查', result: '', key: 'i1' }];
    page.applyPlan(planView([], {
      teardownItems: [
        { id: 't_old', part: '飞轮壳盖板', result: '', authorizationId: '', sourceLabel: '症状推导' },
        { id: 't_src', part: '油底壳', result: '', authorizationId: '', source: 'symptom', sourceLabel: '症状推导' },
        { id: 't_ok', part: '变速箱油底壳', result: '', authorizationId: 'auth_1', source: 'symptom', sourceLabel: '症状推导' }
      ]
    }));
    assert.equal(page.data.extras.length, 1, '已落库 extras 保留');
    assert.deepEqual(page.data.plan.teardownItems.map((item) => item.id), ['t_ok'], '未授权旧症状推导拆检项被隐藏');
  } finally {
    delete global.wx;
  }
});