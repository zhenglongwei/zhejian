const test = require('node:test');
const assert = require('node:assert/strict');

const prisma = require('../src/lib/prisma');
const teardownDomain = require('../src/domain/teardown');
const teardownService = require('../src/services/teardown-service');
const quoteService = require('../src/services/quote-service');

const AUTH = { storeId: 's1', employeeId: 'e1', name: '店员', actorName: '店员' };
const T0 = new Date('2026-12-23T04:44:00Z');
const ISSUE1 = new Date('2026-12-26T10:31:00Z');
const ISSUE2 = new Date('2026-12-26T15:06:00Z');

function mkItem(id, part, extra = {}) {
  return Object.assign({
    id, part, partKey: '', side: '',
    reason: '异响需拆开确认', inspectTarget: '查看磨损', source: 'manual', sourceItemName: '',
    authorizationId: '', result: '', finding: '', photoId: '', sortOrder: 0,
    createdAt: T0, updatedAt: T0
  }, extra);
}

test('staleUnboundTeardownItemIds：只认早于最近报价发出且未被有效报价/授权/留证引用的旧候选', () => {
  const order = {
    id: 'o1',
    photos: [{ id: 'p1', teardownItemId: 'ti_has_photo' }],
    teardownItems: [
      mkItem('ti_old_orphan', '左前刹车分泵'),
      mkItem('ti_sent_snap', '左前卡钳', {}),
      mkItem('ti_confirmed_agree', '左前刹车盘', {}),
      mkItem('ti_confirmed_reject', '右前刹车盘', {}),
      mkItem('ti_after_issue', '新登记候选', { updatedAt: new Date('2026-12-27T01:00:00Z'), createdAt: new Date('2026-12-27T01:00:00Z') }),
      mkItem('ti_bound_pending', '待确认授权部位', { authorizationId: 'da_p' }),
      mkItem('ti_recorded', '已记录部位', { result: 'normal' }),
      mkItem('ti_has_photo', '有照片部位', { photoId: 'p1' })
    ],
    diagnosticAuthorizations: [],
    quotes: [
      { id: 'qv1', status: 'void', issuedAt: ISSUE1, lines: [{ kind: 'inspection', decision: '', proposedScopeSnapshot: { items: [{ itemId: 'ti_old_orphan' }] } }] },
      { id: 'qs', status: 'sent', issuedAt: ISSUE1, lines: [{ kind: 'inspection', decision: '', proposedScopeSnapshot: { items: [{ itemId: 'ti_sent_snap' }] } }] },
      { id: 'qc', status: 'confirmed', issuedAt: ISSUE2, lines: [{ kind: 'inspection', decision: 'agree', proposedScopeSnapshot: { items: [{ itemId: 'ti_confirmed_agree' }] } }] },
      { id: 'qcr', status: 'confirmed', issuedAt: ISSUE2, lines: [{ kind: 'inspection', decision: 'reject', proposedScopeSnapshot: { items: [{ itemId: 'ti_confirmed_reject' }] } }] }
    ]
  };
  assert.deepEqual(teardownDomain.staleUnboundTeardownItemIds(order), ['ti_old_orphan', 'ti_confirmed_reject']);
  // 从未发出过报价（无 issuedAt）时，不误判任何手工登记候选
  assert.deepEqual(teardownDomain.staleUnboundTeardownItemIds({ teardownItems: order.teardownItems, quotes: [] }), []);
});

function installOrderMocks(t, order, extraTx = {}) {
  const origTx = prisma.$transaction;
  const origFindFirst = prisma.repairOrder.findFirst;
  const origAiFind = prisma.aiJudgment.findMany;
  t.after(() => {
    prisma.$transaction = origTx;
    prisma.repairOrder.findFirst = origFindFirst;
    prisma.aiJudgment.findMany = origAiFind;
  });
  prisma.repairOrder.findFirst = async () => order;
  prisma.aiJudgment.findMany = async () => [];
  const audits = [];
  const tx = Object.assign({
    $queryRaw: async () => [],
    repairOrder: prisma.repairOrder,
    aiJudgment: prisma.aiJudgment,
    teardownItem: {
      async delete({ where }) {
        const idx = order.teardownItems.findIndex((item) => item.id === where.id);
        if (idx >= 0) order.teardownItems.splice(idx, 1);
        return { id: where.id };
      }
    },
    auditTrail: { async create({ data }) { audits.push(data); return data; } }
  }, extraTx);
  prisma.$transaction = async (fn) => fn(tx);
  return { tx, audits };
}

test('报价确认拒绝拆检行：旧候选不绑定授权也不进入任何候选视图，但报价后新登记候选保留', async (t) => {
  const order = {
    id: 'o1', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A·AI231',
    vehicle: { brand: '测试', model: '轿车' }, ownerName: '车主', ownerPhone: '13800000000',
    intakeMileage: 10000, ownerRequest: '异响', intakeAt: T0, createdAt: T0, updatedAt: ISSUE2,
    precheckCompletedAt: T0, precheckMode: 'quick', inspectState: 'done',
    inspectionItems: [], photos: [], repairWorks: [], settlement: null, report: null, precheckReports: [],
    diagnosticAuthorizations: [], teardownReports: [], cancelledAt: null, deliveredAt: null,
    teardownItems: [
      mkItem('ti_rej', '左前制动器', { updatedAt: T0, createdAt: T0 }),
      mkItem('ti_fresh', '右前卡钳（报价后新登记）', { updatedAt: new Date('2026-12-26T16:00:00Z'), createdAt: new Date('2026-12-26T16:00:00Z') })
    ],
    quotes: [{
      id: 'q1', orderId: 'o1', kind: 'main', status: 'sent', version: 1, totalCents: 90000,
      issuedAt: ISSUE1, createdAt: ISSUE1, updatedAt: ISSUE1, confirmedAt: null, diagnosticAuthorizationId: null,
      changeReason: '', precheckReportId: null, uncheckedSnapshot: null, uncheckedAck: null,
      lines: [
        { id: 'l_i', kind: 'inspection', name: '深度诊断/拆检费', priceCents: 10000, qty: 1, decision: '', feeTerms: '拆检费 100 元', proposedScopeSnapshot: { items: [{ itemId: 'ti_rej', part: '左前制动器', inspectTarget: '查看磨损' }] } },
        { id: 'r1', kind: 'repair', name: '更换左前刹车片', priceCents: 80000, qty: 1, decision: '', proposedScopeSnapshot: null }
      ]
    }]
  };
  const quote = order.quotes[0];
  const { audits } = installOrderMocks(t, order, {
    quoteLine: { async update({ where, data }) { const line = quote.lines.find((l) => l.id === where.id); Object.assign(line, data); return line; } },
    repairQuote: { async update({ where, data }) { Object.assign(quote, data); return quote; } }
  });

  await quoteService.confirmQuoteById('o1', 'q1', AUTH, {
    channel: 'owner_link',
    decisions: [{ lineId: 'l_i', decision: 'reject' }, { lineId: 'r1', decision: 'agree' }]
  });

  const rejRow = order.teardownItems.find((item) => item.id === 'ti_rej');
  assert.ok(rejRow, '存量行保留在库中不物理删除');
  assert.equal(rejRow.authorizationId, '', '被拒绝部位绝不绑定授权');
  assert.equal(order.teardownItems.some((item) => item.id === 'ti_fresh'), true, '报价发出后新登记的候选保留');
  // 拆检页候选与已同意列表中均不再出现被拒绝部位
  const view = teardownService.buildView(order, [], { signedPhotos: false });
  assert.equal(view.agreedItems.some((i) => i.id === 'ti_rej'), false);
  assert.equal(view.candidateItems.some((i) => i.id === 'ti_rej'), false);
  assert.deepEqual(view.candidateItems.map((i) => i.id), ['ti_fresh']);
});

test('saveItems：历史残留候选不阻塞同名新登记，且候选池只显示新登记项', async (t) => {
  const order = {
    id: 'o1', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A·AI231',
    vehicle: { brand: '测试', model: '轿车' }, ownerName: '车主', ownerPhone: '13800000000',
    intakeMileage: 10000, ownerRequest: '异响', intakeAt: T0, createdAt: T0, updatedAt: ISSUE2,
    precheckCompletedAt: T0, precheckMode: 'quick', inspectState: 'done',
    inspectionItems: [], photos: [], repairWorks: [], settlement: null, report: null, precheckReports: [],
    diagnosticAuthorizations: [], teardownReports: [], cancelledAt: null, deliveredAt: null,
    teardownItems: [
      mkItem('ti_old', '左前刹车分泵', { partKey: '', updatedAt: T0, createdAt: T0 })
    ],
    quotes: [{
      id: 'qc', kind: 'main', status: 'confirmed', issuedAt: ISSUE2, createdAt: ISSUE2,
      lines: [{ kind: 'repair', name: '换刹车片', decision: 'agree' }]
    }]
  };
  installOrderMocks(t, order, {
    teardownItem: {
      async delete({ where }) {
        const idx = order.teardownItems.findIndex((item) => item.id === where.id);
        if (idx >= 0) order.teardownItems.splice(idx, 1);
      },
      async create({ data }) { order.teardownItems.push(Object.assign({ createdAt: new Date('2026-12-27T02:00:00Z'), updatedAt: new Date('2026-12-27T02:00:00Z') }, data)); },
      async update({ where, data }) {
        const target = order.teardownItems.find((item) => item.id === where.id);
        if (target) Object.assign(target, data);
      },
      async aggregate() { return { _max: { sortOrder: 0 } }; }
    }
  });

  const view = await teardownService.saveItems('o1', {
    items: [{
      part: '左前刹车分泵',
      reason: '车主同意前需重新核实分泵渗漏',
      inspectTarget: '确认分泵是否渗漏',
      source: 'manual',
      nonTeardownBasis: {
        doubt: '左前刹车分泵：确认渗漏',
        checks: [{ status: 'not_done', reasonCode: 'cannot_observe_target' }]
      }
    }]
  }, AUTH);

  const orphans = order.teardownItems.filter((item) => item.id === 'ti_old');
  assert.equal(orphans.length, 1, 'ti_old 历史存量行保留在库中不删除');
  assert.equal(order.teardownItems.length, 2, '新增一条新记录而非覆盖旧行');
  assert.equal(view.candidateItems.length, 1, '候选池只显示本次新登记项，隐藏 ti_old 残留');
  assert.equal(view.candidateItems[0].part, '左前刹车分泵');
  assert.equal(view.candidateItems[0].reason, '车主同意前需重新核实分泵渗漏');
});
