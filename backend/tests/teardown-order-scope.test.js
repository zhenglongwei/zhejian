const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const teardownDomain = require('../src/domain/teardown');
const { toOrderView } = require('../src/domain/view');
const { workflowOf } = require('../src/domain/workflow');
const ownerService = require('../src/services/owner-service');

function loadDetailPage() {
  global.getApp = () => ({ globalData: { user: { id: 'u1', roles: ['boss'] }, env: 'api' } });
  global.wx = global.wx || { showToast() {}, navigateTo() {}, navigateBack() {} };
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.resolve(__dirname, '../../pages/order/detail/index.js');
  delete require.cache[require.resolve(file)];
  require(file);
  delete global.Page;
  return definition;
}

function baseOrder(overrides = {}) {
  return {
    id: 'o_scope', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A·AI231',
    vehicle: { brand: '测试', model: '轿车', vin: '' }, ownerName: '车主', ownerPhone: '13800000000',
    intakeMileage: 50000, ownerRequest: '左前轮异响', intakeAt: new Date('2026-12-26T01:00:00Z'),
    createdAt: new Date('2026-12-26T01:00:00Z'), updatedAt: new Date('2026-12-26T01:00:00Z'),
    precheckCompletedAt: new Date('2026-12-26T02:00:00Z'), precheckMode: 'quick', inspectState: 'done',
    inspectionItems: [], photos: [], repairWorks: [], settlement: null, report: null,
    precheckReports: [], diagnosticAuthorizations: [], teardownItems: [], teardownReports: [],
    quotes: [],
    ...overrides
  };
}

function quote(id, status, version, lines, extra = {}) {
  return {
    id, kind: 'main', status, version, totalCents: 80000,
    createdAt: new Date(1700000000000 + version * 10000),
    confirmedAt: status === 'confirmed' ? new Date(1700000000000 + version * 10000) : null,
    lines: lines || [],
    ...extra
  };
}

function repairLine(id, priceCents = 80000, decision = 'agree') {
  return { id, kind: 'repair', name: '更换左前刹车片', priceCents, qty: 1, decision };
}

function inspectionLine(id, itemIds, decision = 'agree', priceCents = 10000) {
  return {
    id, kind: 'inspection', name: '深度诊断/拆检费', priceCents, qty: 1, decision, feeTerms: '检测费可抵扣',
    proposedScopeSnapshot: { items: itemIds.map((itemId) => ({ itemId, part: '部位' + itemId })) }
  };
}

test('发过带拆检报价但最终确认报价不含拆检、无授权：详情页拆检阶段与汇总均清零，孤儿部位不显示', () => {
  const order = baseOrder({
    teardownItems: [
      { id: 't1', part: '左前制动总成', authorizationId: '', result: '' },
      { id: 't2', part: '左前制动器', authorizationId: '', result: '' },
      { id: 't3', part: '左前刹车分泵', authorizationId: '', result: '' }
    ],
    quotes: [
      quote('q_v1', 'void', 1, [repairLine('l1'), inspectionLine('l_i1', ['t1', 't2', 't3'], 'pending')]),
      quote('q_v2', 'confirmed', 2, [repairLine('l2')])
    ]
  });
  const view = toOrderView(order);
  assert.equal(view.teardown.active, false, '孤儿候选部位不再激活拆检阶段');
  assert.deepEqual(view.teardown.summary, { total: 0, authorized: 0, pending: 0, recorded: 0, reportVersion: 0 });
  assert.equal(workflowOf(order).status !== 'teardown_pending', true);
  assert.equal(ownerService.progressFacts(order).nodes.some((node) => node.key === 'teardown'), false);

  // 前端详情页直接使用后端汇总，不拿本地 items 凑数
  const detailPage = loadDetailPage();
  assert.deepEqual(detailPage.buildTeardownSummary(view), {
    total: 0, authorized: 0, pending: 0, recorded: 0, reportVersion: 0
  });
});

test('车主在已确认报价中拒绝拆检费但同意维修：拒绝的拆检范围不计入授权或待拆', () => {
  const order = baseOrder({
    startedAt: null,
    teardownItems: [
      { id: 't1', part: '左前制动器', authorizationId: '', result: '' },
      { id: 't2', part: '左前分泵', authorizationId: '', result: '' }
    ],
    quotes: [quote('q_rej_insp', 'confirmed', 2, [
      inspectionLine('l_i', ['t1', 't2'], 'reject', 20000),
      repairLine('l_r', 80000, 'agree')
    ])]
  });
  const view = toOrderView(order);
  assert.equal(view.teardown.active, false);
  assert.equal(view.teardown.summary.authorized, 0);
  assert.equal(workflowOf(order).status !== 'teardown_pending', true);
});

test('报价快照只列部分部位时，只计列明部位；额外孤儿候选不并入', () => {
  const order = baseOrder({
    teardownItems: [
      { id: 't1', part: '部位A', authorizationId: 'da_quote', result: '' },
      { id: 't_extra', part: '部位B（孤儿）', authorizationId: '', result: '' }
    ],
    diagnosticAuthorizations: [{ id: 'da_quote', kind: 'disassembly', status: 'confirmed', amountCents: 20000 }],
    quotes: [quote('q1', 'confirmed', 1, [
      inspectionLine('l_i', ['t1'], 'agree', 20000),
      repairLine('l_r')
    ], { diagnosticAuthorizationId: 'da_quote' })]
  });
  const summary = teardownDomain.teardownScopeSummary(order);
  assert.equal(summary.authorized, 1);
  assert.equal(summary.total, 1, '不在报价快照与授权中的额外孤儿部位不并入');
  assert.equal(toOrderView(order).teardown.active, true);
});

test('车主独立授权状态变化（待确认→已确认→作废）直接驱动汇总，不依赖缓存', () => {
  const make = (status) => baseOrder({
    teardownItems: [{ id: 't1', part: '刹车分泵', authorizationId: 'da1', result: '' }],
    diagnosticAuthorizations: [{ id: 'da1', kind: 'disassembly', status, amountCents: 10000 }],
    quotes: [quote('q1', 'confirmed', 1, [repairLine('l_r')])]
  });
  const pendingView = toOrderView(make('pending')).teardown;
  assert.equal(pendingView.active, false);
  assert.deepEqual([pendingView.summary.total, pendingView.summary.authorized, pendingView.summary.pending], [1, 0, 1]);

  const confirmedView = toOrderView(make('confirmed')).teardown;
  assert.equal(confirmedView.active, true);
  assert.deepEqual([confirmedView.summary.authorized, confirmedView.summary.pending], [1, 0]);

  const cancelledView = toOrderView(make('cancelled')).teardown;
  assert.equal(cancelledView.active, false);
  assert.equal(cancelledView.summary.total, 0, '已作废授权的部位不再计入有效拆检范围');
});

test('confirmedMainQuote 取最新确认版本而非数组第一条', () => {
  const older = quote('q_old', 'confirmed', 1, [repairLine('l_old')]);
  const newer = quote('q_new', 'confirmed', 3, [repairLine('l_new')]);
  const { confirmedMainQuote } = require('../src/domain/workflow');
  assert.equal(confirmedMainQuote(baseOrder({ quotes: [newer, older] })).id, 'q_new');
});
