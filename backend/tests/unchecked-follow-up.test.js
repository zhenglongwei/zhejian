const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const quoteService = require('../src/services/quote-service');
const ownerService = require('../src/services/owner-service');
const ownerAccess = require('../src/services/owner-access-service');
const { uncheckedProgressOf, uncheckedFollowUpView } = require('../src/domain/unchecked-follow-up');

function baseOrder(overrides = {}) {
  return Object.assign({
    id: 'o1', storeId: 's1', plateNumber: '浙A12345',
    vehicle: { brand: '大众', model: '朗逸', vin: 'VIN1' },
    store: { name: '测试店', phone: '0571-88888888' },
    ownerRequest: '刹车异响', intakeMileage: 68000,
    precheckCompletedAt: new Date('2026-12-18T00:00:00Z'),
    precheckMode: 'quick', liftDone: true,
    inspectionItems: [],
    photos: [], quotes: [], intakeConfirmations: [], repairWorks: [], cases: [], audits: [],
    diagnosticAuthorizations: [], teardownItems: [], teardownReports: [], precheckReports: [],
    settlement: null, report: null, deliveredAt: null, cancelledAt: null, startedAt: null,
    repairCompletedAt: null, qualityStatus: '', createdAt: new Date(), updatedAt: new Date()
  }, overrides);
}

function mockOrderPersistence(t, order) {
  const originalTransaction = prisma.$transaction;
  const originalFindFirst = prisma.repairOrder.findFirst;
  t.after(() => {
    prisma.$transaction = originalTransaction;
    prisma.repairOrder.findFirst = originalFindFirst;
  });
  prisma.repairOrder.findFirst = async () => order;
  return prisma;
}

test('补检进度按预检页真实补录的结论计算：未检查不算完成', () => {
  const progress = uncheckedProgressOf(
    [
      { name: '远近光', groupName: '车外环检', reason: '本次未检查' },
      { name: '后备箱随车工具', groupName: '车外环检', reason: '车主不在场' },
      { name: '刹车片厚度', groupName: '举升底盘', reason: '未举升' }
    ],
    [
      { name: '远近光', result: 'normal', note: '' },
      { name: '后备箱随车工具', result: 'unchecked', note: '车主不在场' },
      { name: '刹车片厚度', result: 'abnormal', bodyPart: '左前刹车片', note: '剩余约 3mm' }
    ]
  );
  assert.equal(progress.total, 3);
  assert.equal(progress.done, 2);
  assert.equal(progress.pending, 1);
  assert.equal(progress.percent, 67);
  const byName = (name) => progress.items.find((item) => item.name === name);
  assert.equal(byName('远近光').status, 'done');
  assert.equal(byName('远近光').resultLabel, '正常');
  assert.match(byName('远近光').conclusion, /未发现异常/);
  // 已明确记为「未检查」的项仍算待补检，不能因为有一条记录就算完成。
  assert.equal(byName('后备箱随车工具').status, 'pending');
  assert.equal(byName('后备箱随车工具').resultLabel, '');
  assert.equal(byName('刹车片厚度').status, 'done');
  assert.equal(byName('刹车片厚度').resultLabel, '异常');
  assert.match(byName('刹车片厚度').conclusion, /左前刹车片/);
});

test('车主要求补检后门店安排补检：记录说明并留痕，不伪造完成', async (t) => {
  const quote = {
    id: 'q1', kind: 'main', status: 'sent', version: 1, totalCents: 20000,
    issuedAt: new Date('2026-12-18T04:00:00Z'), createdAt: new Date('2026-12-18T04:00:00Z'),
    uncheckedSnapshot: [
      { name: '远近光', groupName: '车外环检', reason: '本次未检查' },
      { name: '刹车片厚度', groupName: '举升底盘', reason: '未举升' }
    ],
    uncheckedAck: {
      status: 'requested', note: '希望补查底盘', itemCount: 2, at: '2026-12-18T05:00:00.000Z'
    },
    lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', qty: 1, priceCents: 20000 }]
  };
  const order = baseOrder({
    quotes: [quote],
    inspectionItems: [
      { id: 'i1', name: '远近光', groupName: '车外环检', result: '', note: '' },
      { id: 'i2', name: '刹车片厚度', groupName: '举升底盘', result: 'normal', note: '' }
    ]
  });
  mockOrderPersistence(t, order);
  const audits = [];
  const updates = [];
  const originalTransaction = prisma.$transaction;
  t.after(() => { prisma.$transaction = originalTransaction; });
  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    repairOrder: {
      findFirst: async () => order,
      async update({ data }) {
        updates.push(data);
        Object.assign(order, data);
        return order;
      }
    },
    auditTrail: { async create({ data }) { audits.push(data); return data; } }
  });

  const view = await quoteService.planUncheckedFollowUp(
    'o1',
    { note: '已约周六上午到店补查' },
    { storeId: 's1', employeeId: 'e1', actorName: '陈师傅' }
  );

  assert.equal(updates.length, 1);
  assert.equal(view.uncheckedFollowUp.status, 'planned');
  assert.equal(view.uncheckedFollowUp.statusLabel, '门店已安排补检');
  assert.equal(view.uncheckedFollowUp.note, '已约周六上午到店补查');
  assert.equal(view.uncheckedFollowUp.byName, '陈师傅');
  // 进度按真实预检记录计算：远近光还没有结论，只有刹车片算已补检。
  assert.equal(view.uncheckedProgress.total, 2);
  assert.equal(view.uncheckedProgress.done, 1);
  assert.equal(view.uncheckedProgress.pending, 1);
  assert.equal(view.uncheckedAckStatus, 'requested');
  assert.match(audits[0].text, /安排补检本次未检查的 1 项/);
  assert.match(audits[0].text, /远近光/);
  assert.match(audits[0].text, /已约周六上午到店补查/);

  // 车主没有要求补检时不允许代签安排，避免变成门店自说自话。
  quote.uncheckedAck = { status: 'acknowledged', note: '', itemCount: 2, at: '2026-12-18T05:00:00.000Z' };
  await assert.rejects(
    () => quoteService.planUncheckedFollowUp('o1', {}, { storeId: 's1', employeeId: 'e1', actorName: '陈师傅' }),
    /车主还没有要求补检/
  );
});

test('车主报价页同步看到已安排补检、进度与已补检结论', async (t) => {
  const quote = {
    id: 'q1', kind: 'main', status: 'sent', version: 1, totalCents: 20000,
    issuedAt: new Date('2026-12-18T04:00:00Z'), createdAt: new Date('2026-12-18T04:00:00Z'),
    uncheckedSnapshot: [{ name: '远近光', groupName: '车外环检', reason: '本次未检查' }],
    uncheckedAck: { status: 'requested', note: '', itemCount: 1, at: '2026-12-18T05:00:00.000Z' },
    lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', qty: 1, priceCents: 20000 }]
  };
  const order = baseOrder({
    quotes: [quote],
    uncheckedFollowUp: {
      status: 'planned', quoteId: 'q1', note: '周六上午补检', byName: '陈师傅', at: '2026-12-18T06:00:00.000Z'
    },
    inspectionItems: [
      { id: 'i1', name: '远近光', groupName: '车外环检', result: 'normal', note: '' }
    ]
  });
  mockOrderPersistence(t, order);
  const token = ownerAccess.createOwnerToken(order, 'quote', 'q1').token;

  const detail = await ownerService.getQuote(token, '');
  assert.equal(detail.uncheckedFollowUp.statusLabel, '门店已安排补检');
  assert.equal(detail.uncheckedFollowUp.note, '周六上午补检');
  assert.equal(detail.uncheckedProgress.total, 1);
  assert.equal(detail.uncheckedProgress.done, 1);
  assert.equal(detail.uncheckedProgress.items[0].statusLabel, '已补检');
  assert.equal(detail.uncheckedProgress.items[0].resultLabel, '正常');
});

test('没有安排补检时不虚构补检记录', () => {
  assert.equal(uncheckedFollowUpView(null), null);
  assert.equal(uncheckedFollowUpView({ status: 'done' }), null);
});
