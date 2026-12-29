const test = require('node:test');
const assert = require('node:assert');
const prisma = require('../src/lib/prisma');
const { toOrderView, toOrderSummaryView } = require('../src/domain/view');
const orders = require('../src/services/order-service');

function photo(index, stage) {
  return {
    id: `p_${index}`,
    url: `storage://merchant-photos/s1/photos/${index}.jpg`,
    caption: `第 ${index} 张检查照片说明，记录了渗油与复紧情况`,
    captionStatus: 'confirmed',
    stage,
    sortOrder: index
  };
}

function quoteLine(index) {
  return {
    id: `l_${index}`,
    kind: 'repair',
    name: `维修项目 ${index}`,
    qty: 1,
    priceCents: 12000,
    decision: 'agree',
    decidedAt: Date.now(),
    supplyType: 'parts',
    partBrand: '原厂配套',
    partModel: 'OEM-3340',
    warranty: '12 个月'
  };
}

function quote(overrides) {
  return Object.assign({
    id: 'q_main',
    kind: 'main',
    status: 'confirmed',
    version: 1,
    totalCents: 48000,
    precheckReportId: 'pr_1',
    createdAt: new Date('2026-12-20T10:00:00Z'),
    issuedAt: new Date('2026-12-20T10:00:00Z'),
    confirmedAt: new Date('2026-12-20T11:00:00Z'),
    lines: [quoteLine(1), quoteLine(2), quoteLine(3), quoteLine(4)]
  }, overrides);
}

function baseOrder(overrides) {
  const photos = [];
  for (let index = 1; index <= 18; index += 1) photos.push(photo(index, index <= 10 ? 'inspect' : 'repair'));
  return Object.assign({
    id: 'o_1',
    storeId: 's1',
    vehicleId: 'v_1',
    plateNumber: '浙A12345',
    ownerName: '张先生',
    intakeMileage: 86432,
    ownerRequest: '过减速带异响',
    createdAt: new Date('2026-12-20T09:00:00Z'),
    precheckCompletedAt: new Date('2026-12-20T09:30:00Z'),
    quotes: [quote()],
    vehicle: { brand: '大众', model: '迈腾' },
    assignedTo: { name: '王师傅' },
    assignedToId: 'e_1',
    startedAt: new Date('2026-12-20T12:00:00Z'),
    photos,
    inspectionItems: [],
    repairWorks: [],
    audits: Array.from({ length: 40 }, (_, index) => ({
      id: `a_${index}`,
      createdAt: new Date(Date.now() - index * 60000),
      action: 'quote.updated',
      text: `更新报价 ${index}`,
      actorName: '王师傅',
      channel: 'merchant'
    })),
    precheckReports: [{ id: 'pr_1', version: 1, scope: 'precheck', publishedAt: new Date('2026-12-20T09:40:00Z') }],
    diagnosticAuthorizations: [],
    teardownItems: [],
    teardownReports: [],
    cases: [],
    settlement: {
      kind: 'repair',
      status: 'settled',
      dueCents: 48000,
      paidCents: 48000,
      inspectionDiscountCents: 0,
      otherDiscountCents: 0,
      quoteTotalCents: 48000
    }
  }, overrides);
}

// 摘要与详情必须共用同一套口径：状态、金额、交车与取消标记不能各算一套。
test('列表摘要与详情视图的状态和金额完全一致', () => {
  const cases = [
    ['预检中', baseOrder({ precheckCompletedAt: null, quotes: [], assignedToId: null, startedAt: null, settlement: null })],
    ['待报价', baseOrder({ quotes: [], settlement: null, assignedToId: null, startedAt: null })],
    ['报价待确认', baseOrder({ quotes: [quote({ status: 'sent', confirmedAt: null })], settlement: null, assignedToId: null, startedAt: null })],
    ['待派工', baseOrder({ settlement: null, assignedToId: null, startedAt: null, assignedTo: null })],
    ['施工中', baseOrder({ settlement: null })],
    ['待竣工检验', baseOrder({ repairCompletedAt: new Date('2026-12-20T15:00:00Z'), qualityStatus: 'pending', settlement: null })],
    ['待结算', baseOrder({ repairCompletedAt: new Date('2026-12-20T15:00:00Z'), qualityStatus: 'passed', completionDeclaredAt: new Date('2026-12-20T16:00:00Z'), settlement: { kind: 'repair', status: 'pending', dueCents: 48000, paidCents: 0 } })],
    ['已交车归档', baseOrder({ deliveredAt: new Date('2026-12-21T09:00:00Z'), report: { id: 'r_1' } })],
    ['已结束', baseOrder({ cancelledAt: new Date('2026-12-21T09:00:00Z'), cancelReason: '车主放弃' })]
  ];
  cases.forEach(([label, order]) => {
    const full = toOrderView(order);
    const summary = toOrderSummaryView(order);
    assert.equal(summary.stage, full.stage, `${label} 阶段一致`);
    assert.equal(summary.workflowStatus, full.workflowStatus, `${label} 流程状态一致`);
    assert.equal(summary.workflowLabel, full.workflowLabel, `${label} 流程文案一致`);
    assert.equal(summary.amounts.due, full.amounts.due, `${label} 应收一致`);
    assert.equal(summary.amounts.paid, full.amounts.paid, `${label} 实收一致`);
    assert.equal(summary.amounts.settled, full.amounts.settled, `${label} 结清标记一致`);
    assert.equal(summary.deliveredAt, full.deliveredAt, `${label} 交车时间一致`);
    assert.equal(summary.cancelledAt, full.cancelledAt, `${label} 取消时间一致`);
    assert.equal(summary.mainQuote && summary.mainQuote.total, full.mainQuote && full.mainQuote.total, `${label} 主报价金额一致`);
  });
});

test('摘要不带照片、报价行与操作记录，体积远小于详情', () => {
  const order = baseOrder();
  const full = toOrderView(order);
  const summary = toOrderSummaryView(order);
  assert.equal(summary.photos, undefined);
  assert.equal(summary.timeline, undefined);
  assert.equal(summary.inspectionItems, undefined);
  assert.equal(summary.mainQuote.lines, undefined);
  assert.equal(summary.photoCount, 18);
  assert.equal(summary.quoteCount, 1);
  const fullBytes = Buffer.byteLength(JSON.stringify(full), 'utf8');
  const summaryBytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
  assert.ok(summaryBytes * 10 < fullBytes, `摘要 ${summaryBytes}B 应远小于详情 ${fullBytes}B`);
});

function stubList(rows) {
  const calls = [];
  const originalFindMany = prisma.repairOrder.findMany;
  const originalCount = prisma.repairOrder.count;
  prisma.repairOrder.findMany = async (args) => {
    calls.push(args);
    let list = rows.slice();
    if (args.where && args.where.deliveredAt === null) {
      list = list.filter((row) => !row.deliveredAt && !row.cancelledAt);
    }
    if (args.cursor && args.cursor.id) {
      const index = list.findIndex((row) => row.id === args.cursor.id);
      list = index >= 0 ? list.slice(index + 1) : list;
    }
    return list.slice(0, args.take || list.length);
  };
  prisma.repairOrder.count = async () => 3;
  return {
    calls,
    restore() {
      prisma.repairOrder.findMany = originalFindMany;
      prisma.repairOrder.count = originalCount;
    }
  };
}

test('全部与已交车按 createdAt 游标分页，活跃 tab 保持内存过滤口径', async () => {
  const rows = [
    baseOrder({ id: 'o_new', createdAt: new Date('2026-12-22T09:00:00Z') }),
    baseOrder({ id: 'o_mid', createdAt: new Date('2026-12-21T09:00:00Z') }),
    baseOrder({ id: 'o_old', createdAt: new Date('2026-12-20T09:00:00Z') }),
    baseOrder({
      id: 'o_blank',
      createdAt: new Date('2026-12-23T09:00:00Z'),
      precheckCompletedAt: null,
      quotes: [],
      startedAt: null,
      assignedToId: null,
      assignedTo: null,
      settlement: null
    })
  ];
  const stub = stubList(rows);
  try {
    const first = await orders.listOrders('s1', 'all', { limit: 2 });
    assert.equal(first.items.length, 2);
    assert.equal(first.nextCursor, 'o_mid');
    assert.deepEqual(stub.calls[0].where, { storeId: 's1' }, '全部 tab 不带行过滤，交给游标分页');

    const second = await orders.listOrders('s1', 'all', { cursor: first.nextCursor, limit: 2 });
    assert.equal(second.items.length, 2);
    assert.equal(second.nextCursor, '', '最后一页不再给游标');
    assert.deepEqual(stub.calls[1].cursor, { id: 'o_mid' });

    await orders.listOrders('s1', 'done', {});
    assert.ok(stub.calls[2].where.OR, '已交车在 SQL 侧按 deliveredAt/cancelledAt 过滤');

    // 待报价：活跃单里仅空白单（没有已发报价）命中，口径与 matchesFilter 一致
    const pending = await orders.listOrders('s1', 'quote', {});
    assert.deepEqual(pending.items.map((item) => item.id), ['o_blank']);
    assert.equal(stub.calls[3].where.deliveredAt, null, '活跃 tab 只在未交车未取消集合内过滤');
    assert.equal(pending.nextCursor, '');
  } finally {
    stub.restore();
  }
});

test('工作台概览只返回计数与今日交车，不返回整店历史', async () => {
  const rows = [
    baseOrder({ id: 'o_a', settlement: null }),
    baseOrder({ id: 'o_b', quotes: [quote({ status: 'sent', confirmedAt: null })], settlement: null, assignedToId: null, startedAt: null, assignedTo: null })
  ];
  const stub = stubList(rows);
  try {
    const result = await orders.overview('s1');
    assert.equal(result.activeCount, 2);
    assert.equal(result.doneToday, 3);
    assert.equal(result.counts.confirm, 1);
    assert.equal(result.items, undefined, '概览不夹带工单列表');
  } finally {
    stub.restore();
  }
});
