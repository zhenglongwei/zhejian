const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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
  const calls = { scrolls: [], modals: [], queries: [] };
  global.wx = {
    showToast() {},
    pageScrollTo(options) { calls.scrolls.push(options); },
    showModal(options) { calls.modals.push(options); },
    createSelectorQuery() {
      const query = {
        in() { return query; },
        select(selector) { query.selected = selector; return query; },
        selectViewport() { return query; },
        boundingClientRect() { return query; },
        scrollOffset() { return query; },
        exec(callback) {
          calls.queries.push(query.selected);
          callback([
            { top: 200, width: 100 },
            { scrollTop: 400, width: 260 },
            { top: 260 }
          ]);
        }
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
  if (page && page.onUnload) page.onUnload();
  if (page && page.__sheetFocusTimer) clearTimeout(page.__sheetFocusTimer);
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

test('AI 识图填入含待补充占位的内容时聚焦说明，占位不能完工；改成实际内容后解除', async () => {
  const calls = installWx();
  allowPermissions();
  const page = loadPage('pages/work-evidence/index.js');
  const api = require('../../services/api');
  const originalWorkAi = api.workAi;
  api.workAi = async () => ({
    note: '已完成刹车片更换，制动效果待补充',
    unclear: false,
    message: ''
  });
  try {
    const item = page.makeItem({ quotes: [], works: [], photos: [] }, {
      id: 'l1', name: '刹车片更换', supplyType: 'service'
    }, true);
    item.groups = item.groups.map((group) => ({
      ...group,
      photos: group.kind === 'finish' ? [{
        clientId: 'p1', id: '', url: 'storage://merchant-photos/s_001/repair/new.jpg',
        saved: false, uploading: false, uploadError: false
      }] : group.photos
    }));
    page.setData({ orderId: 'o1', items: [item], fieldErrors: {}, formErrors: [] });
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await new Promise((resolve) => setTimeout(resolve, 110));

    assert.equal(page.data.items[0].note, '已完成刹车片更换，制动效果待补充');
    assert.equal(page.data.items[0].noteAiState, 'error');
    assert.equal(page.data.noteFocus, 0);
    assert.match(page.data.fieldErrors.work_0_note, /待补充/);
    assert.ok(calls.scrolls.length >= 1);
    assert.equal(page.validateWorkItem(0, true), false);

    page.onNoteInput({
      currentTarget: { dataset: { index: 0 } },
      detail: { value: '已完成刹车片更换并路试，制动正常，无待补充事项' }
    });
    assert.equal(page.data.fieldErrors.work_0_note, '');
    assert.equal('actionBasis' in page.data.items[0], false, '施工项不再生成处理依据字段');
    assert.equal(page.validateWorkItem(0, true), true, '填好施工说明即可完工，无需处理依据');
    page.setData({ 'items[0].actionBasis': '' });
    assert.equal(page.validateWorkItem(0, true), true, '即使残留空处理依据也不拦截完工');
  } finally {
    api.workAi = originalWorkAi;
    cleanup(page);
  }
});

test('施工说明占位规则不误伤否定描述，正常说明仍可保存', () => {
  installWx();
  allowPermissions();
  const page = loadPage('pages/work-evidence/index.js');
  try {
    const item = page.makeItem({ quotes: [], works: [], photos: [] }, {
      id: 'l1', name: '常规保养', supplyType: 'service'
    }, true);
    page.setData({ items: [item], fieldErrors: {}, formErrors: [] });
    ['无待补充事项，已路试正常', '无需等待确认，验证完成', '无等待验证项目', '没有待填写内容'].forEach((note) => {
      page.setData({ 'items[0].note': note });
      assert.equal(page.validateWorkItem(0, true), true, note);
    });
    page.setData({ 'items[0].note': '已安装，等待验证' });
    assert.equal(page.validateWorkItem(0, true), false);
  } finally {
    cleanup(page);
  }
});

test('交车定位错误时直接滚动到常驻可见字段，模板已移除折叠分组与段导航', async () => {
  const calls = installWx();
  allowPermissions();
  const page = loadPage('pages/handover/index.js');
  try {
    const order = { id: 'o1', quotes: [], works: [], photos: [], inspectionItems: [], supplements: [] };
    page.setData({
      order, orderId: 'o1', delivered: false, formUnlocked: true, navOffset: 68
    });
    page.locateFormError({
      detail: {
        key: 'ownerConfirmed',
        target: 'handover-owner-confirm',
        message: '请确认车主已现场核对'
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.ok(calls.scrolls.length > 0 || calls.queries.some((selector) => selector.includes('handover-owner-confirm')));

    const wxml = fs.readFileSync(path.join(ROOT, 'pages/handover/index.wxml'), 'utf8');
    assert.doesNotMatch(wxml, /handover-group-nav|handover-section-nav|reportSections|showSubmitConfirm/);
    assert.match(wxml, /handover-owner-confirm/);
  } finally {
    cleanup(page);
  }
});

test('质检步骤可切换；定位隐藏的不适用原因前先切到核验项；其余记正常不覆盖已点选结果', async () => {
  installWx();
  allowPermissions();
  const page = loadPage('pages/order/detail/index.js');
  try {
    page.openQuality(true);
    assert.equal(page.data.qualityStep, 'checks');
    page.jumpQualityStep({ currentTarget: { dataset: { step: 'photos' } } });
    assert.equal(page.data.qualityStep, 'checks', '照片区已并入核验步骤，不再有独立页签');
    page.locateFormError({
      detail: { key: 'na_function', target: 'quality-na-function' }
    });
    assert.equal(page.data.qualityStep, 'checks');
    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.equal(page.qualityStepForTarget('quality-project-0'), 'checks');
    assert.equal(page.qualityStepForTarget('quality-photos'), 'checks');
    assert.equal(page.qualityStepForTarget('quality-note'), 'note');

    page.data.qualityProjectChecks = [
      { quoteLineId: 'l1', name: '更换灯泡', result: '', note: '' },
      { quoteLineId: 'l2', name: '灯罩修复', result: 'issue', note: '需返工' },
      { quoteLineId: 'l3', name: '密封圈', result: '', note: '' }
    ];
    page.setAllProjectsPassed();
    assert.equal(page.data.qualityProjectChecks[0].result, 'passed');
    assert.equal(page.data.qualityProjectChecks[1].result, 'issue');
    assert.equal(page.data.qualityProjectChecks[1].note, '需返工');
    assert.equal(page.data.qualityProjectChecks[2].result, 'passed');
  } finally {
    cleanup(page);
  }
});

test('工单详情当前进度只留主按钮，其余收进更多；时间轴默认 3 条；节点照片并入对应卡片', () => {
  installWx();
  allowPermissions();
  const page = loadPage('pages/order/detail/index.js');
  const now = Date.now();
  const order = {
    id: 'o1', plate: '浙A·JY03', brand: '大众', model: '朗逸',
    workflowStatus: 'repairing', stage: 'repair', precheckCompletedAt: 1, startedAt: 1,
    mainQuote: { id: 'q1', kind: 'main', status: 'confirmed', total: 18000, lines: [] },
    quotes: [{
      id: 'q1', kind: 'main', status: 'confirmed',
      lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', supplyType: 'parts', decision: 'agree' }]
    }],
    works: [{ quoteLineId: 'l1', completedAt: 1, note: '已更换' }],
    photos: [
      { id: 'p1', stage: 'repair', url: 'https://x/p1.jpg' },
      { id: 'p2', stage: 'quality', url: 'https://x/p2.jpg' },
      { id: 'p3', stage: 'delivery', url: 'https://x/p3.jpg' },
      { id: 'p4', stage: 'inspect', url: 'https://x/p4.jpg' }
    ],
    inspectionItems: [],
    supplements: [],
    diagnosticAuthorizations: [],
    amounts: {},
    timeline: [5, 4, 3, 2, 1].map((n) => ({ at: now - n * 60000, text: '事件' + n, operator: '店员' }))
  };
  try {
    page.applyOrder(order);
    assert.equal(page.data.workflowActions[0].key, 'workEvidence');
    assert.deepEqual(page.data.moreActions.map((action) => action.key), ['complete', 'supplement']);
    assert.equal(page.data.moreActionsOpen, false);
    page.toggleMoreActions();
    assert.equal(page.data.moreActionsOpen, true);

    assert.equal(page.data.timelineTotal, 5);
    assert.equal(page.data.timelineView.length, 3);
    page.toggleTimeline();
    assert.equal(page.data.timelineView.length, 5);
    page.toggleTimeline();
    assert.equal(page.data.timelineView.length, 3);

    assert.equal(page.data.repairPhotos.length, 1);
    assert.equal(page.data.qualityStagePhotos.length, 1);
    assert.equal(page.data.deliveryPhotos.length, 1);
    assert.equal(page.data.precheckPhotos.length, 1);
  } finally {
    cleanup(page);
  }
});

test('竣工核验未出结论（quality_pending）允许新增增项；核验通过后冻结增项入口', () => {
  installWx();
  allowPermissions();
  const page = loadPage('pages/order/detail/index.js');
  const base = {
    id: 'o1', precheckCompletedAt: 1,
    mainQuote: { id: 'q1', kind: 'main', status: 'confirmed', total: 18000, lines: [] },
    quotes: [{
      id: 'q1', kind: 'main', status: 'confirmed',
      lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', supplyType: 'parts', decision: 'agree' }]
    }],
    works: [], photos: [], inspectionItems: [], supplements: [],
    diagnosticAuthorizations: [], amounts: {}, timeline: []
  };
  try {
    // 已送检但结论未出：quality_pending 仍放出增项入口
    page.applyOrder({ ...base, workflowStatus: 'quality_pending', qualityStatus: 'pending' });
    assert.ok(
      page.data.workflowActions.some((action) => action.key === 'supplement'),
      '竣工核验未通过时详情页应保留新增增项入口'
    );

    // 核验通过后的各节点：增项入口冻结
    ['completion_pending', 'settlement_pending', 'paid'].forEach((status) => {
      page.applyOrder({ ...base, workflowStatus: status, qualityStatus: 'passed' });
      assert.equal(
        page.data.workflowActions.some((action) => action.key === 'supplement'),
        false,
        `${status} 核验通过后不应再出现新增增项入口`
      );
    });
  } finally {
    cleanup(page);
  }
});

test('工作台优先处理卡只留一个主按钮并写下一步动作；空待办压成一行', async () => {
  installWx();
  allowPermissions();
  const api = require('../../services/api');
  const original = { listTodo: api.listTodo, getOverview: api.getOverview, listAppointments: api.listAppointments };
  api.listTodo = () => Promise.resolve({
    items: [{
      id: 'o_1', plate: '浙A·JY03', brand: '大众', model: '朗逸', mileage: '42000 km',
      workflowStatus: 'quality_pending', precheckCompletedAt: 1
    }],
    truncated: false
  });
  api.getOverview = () => Promise.resolve({
    activeCount: 1, doneToday: 2, truncated: false,
    counts: { confirm: 0, quote: 0, repair: 1, settlement: 0 }
  });
  api.listAppointments = () => Promise.resolve({ appointments: [] });
  try {
    const page = loadPage('pages/workbench/index.js');
    page.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(page.data.focus.primaryText, '竣工检验');
    assert.equal(page.data.todo.length, 0);
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/workbench/index.wxml'), 'utf8');
    assert.match(wxml, /class="wb-focus__detail" bindtap="goFocusOrder">查看详情/);
    assert.match(wxml, /wb-todo-empty/);
    assert.match(wxml, /owner-link-detail/);
    assert.doesNotMatch(wxml, /TODAY/);
  } finally {
    Object.assign(api, original);
    cleanup();
  }
});

test('长店名仅在标题实际溢出时可点击查看完整名称，右侧操作区保留', () => {
  const calls = installWx();
  let definition;
  global.Component = (config) => { definition = config; };
  const file = path.join(ROOT, 'components/nav-bar/index.js');
  delete require.cache[require.resolve(file)];
  require(file);
  const component = Object.assign({}, definition.methods);
  component.data = { title: '很长很长的门店名称', titleOverflow: false };
  component.setData = function setData(patch) { applyPatch.call(component, patch); };
  component.measureTitle();
  assert.equal(component.data.titleOverflow, true);
  component.showFullTitle();
  assert.equal(calls.modals[0].content, component.data.title);

  component.data.titleOverflow = false;
  component.showFullTitle();
  assert.equal(calls.modals.length, 1);
  const wxss = fs.readFileSync(path.join(ROOT, 'components/nav-bar/index.wxss'), 'utf8');
  assert.match(wxss, /\.nav-bar__right[\s\S]*max-width:\s*38%/);
  assert.match(wxss, /\.nav-bar__title[\s\S]*text-overflow:\s*ellipsis/);
  delete global.Component;
  cleanup();
});

test('工单详情的预检照片不再展示挂在非异常项上的旧检查照片', () => {
  installWx();
  allowPermissions();
  const page = loadPage('pages/order/detail/index.js');
  const now = Date.now();
  const order = {
    id: 'o1', plate: '浙A·JY03', brand: '大众', model: '朗逸',
    workflowStatus: 'repairing', stage: 'repair', precheckCompletedAt: 1, startedAt: 1,
    mainQuote: { id: 'q1', kind: 'main', status: 'confirmed', total: 18000, lines: [] },
    quotes: [{
      id: 'q1', kind: 'main', status: 'confirmed',
      lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', supplyType: 'parts', decision: 'agree' }]
    }],
    works: [{ quoteLineId: 'l1', completedAt: 1, note: '已更换' }],
    photos: [
      { id: 'p_noise', stage: 'inspect', url: 'https://x/noise.jpg', inspectionItemId: 'i_noise' },
      { id: 'p_bias', stage: 'inspect', url: 'https://x/noise.jpg', inspectionItemId: 'i_bias' },
      { id: 'p_free', stage: 'inspect', url: 'https://x/free.jpg', inspectionItemId: '' },
      { id: 'p_intake', stage: 'intake', url: 'https://x/intake.jpg', inspectionItemId: 'i_bias' }
    ],
    inspectionItems: [
      { id: 'i_noise', name: '异响', result: 'abnormal' },
      { id: 'i_bias', name: '跑偏', result: 'normal' }
    ],
    supplements: [],
    diagnosticAuthorizations: [],
    amounts: {},
    timeline: [3, 2, 1].map((n) => ({ at: now - n * 60000, text: '事件' + n, operator: '店员' }))
  };
  try {
    page.applyOrder(order);
    assert.deepEqual(page.data.precheckPhotos.map((photo) => photo.id), ['p_noise', 'p_free', 'p_intake']);
  } finally {
    cleanup(page);
  }
});
