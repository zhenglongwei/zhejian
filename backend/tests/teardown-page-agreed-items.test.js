const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const teardownService = require('../src/services/teardown-service');
const { teardownScopeSummary } = require('../src/domain/teardown');

function item(id, part, extra = {}) {
  return Object.assign({
    id,
    part,
    reason: part + '异响需拆开确认',
    inspectTarget: '查看内部磨损情况',
    authorizationId: '',
    result: '',
    source: 'symptom',
    sourceItemName: '制动异响',
    sortOrder: 0,
    createdAt: new Date('2023-11-01T00:00:00Z'),
    updatedAt: new Date('2023-11-01T00:00:00Z')
  }, extra);
}

function auth(id, status, extra = {}) {
  return Object.assign({
    id,
    kind: 'disassembly',
    status,
    amountCents: 10000,
    feeTerms: '拆检费 100 元，维修时抵扣',
    risks: '拆装可能损伤卡扣',
    scopeReason: '异响排查',
    createdAt: new Date('2026-12-26T02:00:00Z')
  }, extra);
}

function quote(id, status, kind, version, lines, extra = {}) {
  return Object.assign({
    id,
    kind: kind || 'main',
    status,
    version,
    totalCents: 80000,
    createdAt: new Date(1700000000000 + version * 10000),
    confirmedAt: status === 'confirmed' ? new Date(1700000000000 + version * 10000) : null,
    issuedAt: new Date(1700000000000 + version * 10000),
    lines
  }, extra);
}

function inspectionLine(id, itemIds, decision = 'agree') {
  return {
    id,
    kind: 'inspection',
    name: '深度诊断/拆检费',
    priceCents: 10000,
    qty: 1,
    decision,
    feeTerms: '拆检费 100 元，维修时抵扣',
    proposedScopeSnapshot: { items: itemIds.map((itemId) => ({ itemId, part: '部位' + itemId })) }
  };
}

function repairLine(id) {
  return { id, kind: 'repair', name: '更换左前刹车片', priceCents: 80000, qty: 1, decision: 'agree' };
}

function fixtureOrder() {
  return {
    id: 'o_multi',
    storeId: 's1',
    plateNumber: '浙A·AI231',
    vehicle: { brand: '测试', model: '轿车' },
    precheckCompletedAt: new Date('2026-12-26T02:00:00Z'),
    photos: [],
    inspectionItems: [],
    teardownReports: [],
    teardownItems: [
      item('ti_q1', '左前制动盘（报价一同意）', { authorizationId: 'da_q1' }),
      item('ti_q2', '左前轮轴承（报价二同意）'),
      item('ti_legacy', '左前转向节（已确认报价快照未绑授权）'),
      item('ti_direct', '右前制动卡钳（独立授权已同意）', { authorizationId: 'da_direct' }),
      item('ti_recorded', '右前轮毂（已记录留证）', { authorizationId: 'da_cancelled', result: 'normal' }),
      item('ti_orphan1', '左前制动总成（孤儿草稿）'),
      item('ti_orphan2', '左前刹车分泵（孤儿手工草稿）', { source: 'manual' }),
      item('ti_void_only', '半轴球笼（仅旧作废报价）'),
      item('ti_sent_only', '下摆臂球头（仅待确认报价）'),
      item('ti_rejected', '方向机防尘套（车主拒绝行）'),
      item('ti_pending', '发动机机脚胶（待确认授权）', { authorizationId: 'da_pending' })
    ],
    diagnosticAuthorizations: [
      auth('da_q1', 'confirmed', { confirmedAt: new Date('2026-12-26T03:00:00Z') }),
      auth('da_direct', 'confirmed', { confirmedAt: new Date('2026-12-26T03:10:00Z') }),
      auth('da_pending', 'pending'),
      auth('da_cancelled', 'cancelled')
    ],
    quotes: [
      quote('q_v1', 'void', 'main', 1, [repairLine('r1'), inspectionLine('i_v1', ['ti_void_only', 'ti_orphan1'], 'agree')]),
      quote('q_sent', 'sent', 'main', 2, [repairLine('r2'), inspectionLine('i_sent', ['ti_sent_only'], 'agree')]),
      // 第一份已确认报价：同意部分拆检部位 + 另一确认报价拒绝拆检行（报价单不止一份）
      quote('q_c1', 'confirmed', 'main', 3, [repairLine('r3'), inspectionLine('i_c1', ['ti_q1', 'ti_legacy'], 'agree')], { diagnosticAuthorizationId: 'da_q1' }),
      quote('q_c2', 'confirmed', 'supplement', 4, [inspectionLine('i_c2', ['ti_q2'], 'agree')]),
      quote('q_c3', 'confirmed', 'main', 5, [repairLine('r5'), inspectionLine('i_c3', ['ti_rejected'], 'reject')])
    ]
  };
}

test('buildView：agreedItems 取多份已确认报价同意拆检范围并集+已确认授权+已留证，排除孤儿与未同意项', () => {
  const order = fixtureOrder();
  const view = teardownService.buildView(order, [], { signedPhotos: false });
  const agreedIds = view.agreedItems.map((entry) => entry.id).sort();
  assert.deepEqual(agreedIds, ['ti_direct', 'ti_legacy', 'ti_q1', 'ti_q2', 'ti_recorded'].sort());

  const legacyView = view.agreedItems.find((entry) => entry.id === 'ti_legacy');
  assert.equal(legacyView.inConfirmedQuote, true);
  assert.equal(legacyView.authorizationStatusLabel, '车主已同意（报价）');
  const q1View = view.agreedItems.find((entry) => entry.id === 'ti_q1');
  assert.equal(q1View.authorizationStatusLabel, '车主已同意');

  // 未同意部位不进拆检页 agreedItems
  for (const excluded of ['ti_orphan1', 'ti_orphan2', 'ti_void_only', 'ti_sent_only', 'ti_rejected', 'ti_pending']) {
    assert.equal(view.agreedItems.some((entry) => entry.id === excluded), false, excluded + ' 不应出现在车主已同意拆检项');
  }

  // 历史残留候选（早于报价发出且未被有效报价引用）不进候选池；最新报价后新登记的候选才保留
  const candidateIds = view.candidateItems.map((entry) => entry.id);
  assert.equal(candidateIds.includes('ti_orphan1'), false);
  assert.equal(candidateIds.includes('ti_orphan2'), false);
  assert.ok(!candidateIds.includes('ti_pending'));
  assert.ok(!candidateIds.includes('ti_q1'));

  // 兼容 AI 工具等旧调用方：原始 items 保持全量；详情汇总与拆检页多报价并集口径一致
  assert.equal(view.items.length, order.teardownItems.length);
  const summary = teardownScopeSummary(order);
  // 4 个已授权/报价同意项 + 1 个历史已记录但授权已作废的部位（计入 total/recorded，不计授权数）+ 1 个 pending 授权部位
  assert.deepEqual(summary, { total: 6, authorized: 4, pending: 1, recorded: 1, reportVersion: 0 });
});

function loadTeardownPage() {
  global.getApp = () => ({ globalData: { user: { id: 'u1', roles: ['owner'] }, store: { id: 's1' }, authMode: 'mock' } });
  global.wx = {
    showToast() {}, navigateTo() {}, redirectTo() {}, navigateBack() {},
    setClipboardData() {}, createSelectorQuery() { return { in() { return this; }, select() { return this; }, boundingClientRect() { return this; }, exec(cb) { cb([]); } }; }
  };
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.resolve(ROOT, 'pages/teardown/index.js');
  delete require.cache[require.resolve(file)];
  require(file);
  delete global.Page;
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.data.orderId = 'o_multi';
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
  require(path.resolve(ROOT, 'constants/permissions')).refreshPermissions(page);
  return page;
}

test('pages/teardown/index：上方只显示车主已同意拆检项，候选区供勾选授权与修改删除', () => {
  const page = loadTeardownPage();
  try {
    const view = teardownService.buildView(fixtureOrder(), [], { signedPhotos: false });
    page.applyView(view);

    assert.deepEqual(page.data.items.map((row) => row.id).sort(), ['ti_direct', 'ti_legacy', 'ti_q1', 'ti_q2', 'ti_recorded'].sort());
    assert.equal(page.data.items.some((row) => row.part.includes('孤儿')), false);
    assert.ok(page.data.authRows.every((row) => !row.authorizationId && row.editable));
    assert.equal(page.data.authRows.some((row) => row.id === 'ti_orphan1'), false);
    // 已列入待确认报价快照锁定的部位不进入发起授权勾选
    assert.equal(page.data.authRows.some((row) => row.id === 'ti_sent_only'), false);
    // 记录结果只针对已同意且有已确认授权的部位
    assert.deepEqual(page.data.recordRows.map((row) => row.id).sort(), ['ti_direct', 'ti_q1']);

    // 当前报价后新登记的候选仍出现在发起授权候选区，可直接修改
    const freshCandidate = item('ti_fresh', '左前摆臂（本轮新登记候选）', { createdAt: new Date('2027-01-01T00:00:00Z'), updatedAt: new Date('2027-01-01T00:00:00Z') });
    const freshOrder = fixtureOrder();
    freshOrder.teardownItems.push(freshCandidate);
    page.applyView(teardownService.buildView(freshOrder, [], { signedPhotos: false }));
    assert.ok(page.data.authRows.some((row) => row.id === 'ti_fresh'));
    page.openItemForm({ currentTarget: { dataset: { id: 'ti_fresh' } } });
    assert.equal(page.data.itemForm.visible, true);
    assert.equal(page.data.itemForm.id, 'ti_fresh');
    assert.equal(page.data.itemForm.part, '左前摆臂（本轮新登记候选）');

    // AI 场景摘要基于已同意部位，不把孤儿部位拼进“已同意”描述
    const scene = page.buildAgentScene(page.data.view);
    assert.match(scene.summary, /车主已同意 5 个拆检部位/);
    assert.ok(!scene.summary.includes('孤儿'));
    assert.equal(page.data.view.items.length, 5);
  } finally {
    delete global.wx;
    delete global.getApp;
  }
});

test('pages/teardown/index：兼容无 agreedItems 字段的旧返回兜底，模板卡片与候选操作齐备', () => {
  const page = loadTeardownPage();
  try {
    page.applyView({
      orderId: 'o_legacy',
      items: [item('ti_a', '左前刹车盘', { authorizationId: 'da_a', authorizationStatus: 'confirmed' })],
      counts: { total: 1, unbound: 0, authorized: 1, pending: 0, missingResult: 1 }
    });
    assert.equal(page.data.items.length, 1);
    assert.equal(page.data.items[0].authorizationStatusLabel, '车主已同意');
  } finally {
    delete global.wx;
    delete global.getApp;
  }

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/teardown/index.wxml'), 'utf8');
  assert.match(wxml, /id="teardown-hero"/);
  assert.match(wxml, /车主已同意拆检/);
  assert.match(wxml, /还没有已同意拆检/);
  assert.match(wxml, /bindtap="heroAction"/);
  assert.match(wxml, /catchtap="openItemForm"/);
  assert.match(wxml, /catchtap="removeItem"/);
  assert.match(wxml, /activeTab === 'record'/);
  assert.doesNotMatch(wxml, /拆检清单草稿/);
});
