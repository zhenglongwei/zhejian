const test = require('node:test');
const assert = require('node:assert/strict');
const { progressFacts } = require('../src/services/owner-service');
const { createOwnerToken, verifyOwnerToken } = require('../src/services/owner-access-service');

function line(id, quoteId, extra = {}) {
  return {
    id, quoteId, kind: 'repair', name: id, qty: 1, priceCents: 10000,
    decision: 'agree', evidencePhotoId: '', evidenceNote: '', ...extra
  };
}

function orderFixture() {
  const main = {
    id: 'q_main', kind: 'main', status: 'confirmed', version: 1, totalCents: 20000,
    confirmedAt: new Date('2026-12-09T01:00:00Z'), createdAt: new Date('2026-12-09T01:00:00Z'),
    lines: [line('l_main', 'q_main')]
  };
  const oldSupplement = {
    id: 'q_s1', kind: 'supplement', status: 'rejected', version: 1, totalCents: 10000,
    changeReason: '', rejectionReason: '暂不处理', createdAt: new Date('2026-12-09T02:00:00Z'),
    lines: [line('l_s1', 'q_s1', { decision: 'reject', evidencePhotoId: 'p_evidence_old' })]
  };
  const pending = {
    id: 'q_s2', kind: 'supplement', status: 'sent', version: 2, totalCents: 20000,
    changeReason: '拆检发现新的渗漏点', createdAt: new Date('2026-12-09T03:00:00Z'), issuedAt: new Date('2026-12-09T03:00:00Z'),
    lines: [
      line('l_s2a', 'q_s2', { evidencePhotoId: 'p_evidence_new', evidenceNote: '渗漏照片' }),
      line('l_s2b', 'q_s2', { priceCents: 10000 })
    ]
  };
  return {
    id: 'o1', storeId: 's1', plateNumber: '浙A12345', ownerName: '不应返回', ownerPhone: '13800000000',
    vehicle: { brand: '大众', model: '朗逸' }, store: { name: '测试门店' },
    quotes: [main, oldSupplement, pending],
    repairWorks: [{
      id: 'w1', quoteLineId: 'l_main', name: 'l_main', note: '已完成复紧',
      completedAt: new Date('2026-12-09T04:00:00Z')
    }],
    photos: [
      { id: 'p_work', workId: 'w1', stage: 'repair', evidenceKind: 'torque', caption: '扭矩标记', url: 'storage://s1/work.jpg', createdAt: new Date('2026-12-09T04:00:00Z') },
      { id: 'p_evidence_new', workId: null, stage: 'inspect', evidenceKind: 'before', caption: '渗漏点', url: 'storage://s1/evidence.jpg', createdAt: new Date('2026-12-09T03:00:00Z') },
      { id: 'p_evidence_old', workId: null, stage: 'inspect', evidenceKind: 'before', caption: '旧增项依据', url: 'storage://s1/old.jpg' },
      { id: 'p_other', workId: 'other', stage: 'repair', evidenceKind: 'finish', caption: '其他项目', url: 'storage://s1/other.jpg' }
    ],
    inspectionItems: [], audits: [], cases: [], diagnosticAuthorizations: [],
    startedAt: new Date('2026-12-09T02:30:00Z'), qualityStatus: '', qualityChecks: null,
    settlement: null, report: null, deliveredAt: null, cancelledAt: null,
    assignedTo: { id: 'e1', name: '内部技师' }, createdAt: new Date('2026-12-09T00:00:00Z')
  };
}

test('O2 只展示已同意项目，并按真实完工记录生成逐项状态和照片', () => {
  const order = orderFixture();
  const result = progressFacts(order);
  assert.equal(result.items.length, 1, '待确认和已拒绝增项不进入施工列表');
  assert.equal(result.items[0].status, 'done');
  assert.equal(result.items[0].statusLabel, '已完成');
  assert.equal(result.items[0].photos.length, 1);
  assert.equal(result.items[0].photos[0].label, '扭矩标记');
  assert.equal(result.doneCount, 1);
  assert.equal(result.totalItems, 1);
  assert.equal(result.assignedToName, '内部技师');
  assert.equal(JSON.stringify(result).includes('13800000000'), false);
});

test('O2 变更单显示真实改价次序、原因、证据和历史缺失提示', () => {
  const result = progressFacts(orderFixture());
  assert.equal(result.supplements.length, 2);
  assert.equal(result.supplements[0].changeNo, 1);
  assert.equal(result.supplements[0].reasonMissing, true);
  assert.equal(result.supplements[1].changeNo, 2);
  assert.equal(result.supplements[1].reason, '拆检发现新的渗漏点');
  assert.equal(result.pendingSupplement.id, 'q_s2');
  assert.equal(result.pendingSupplement.evidence.length, 1);
  assert.equal(result.pendingSupplement.evidence[0].id, 'p_evidence_new');
  assert.equal(result.canDecideSupplement, true);
});

test('未开工但已有施工记录为施工中；未建记录为待开工', () => {
  const order = orderFixture();
  order.repairWorks[0].completedAt = null;
  const working = progressFacts(order);
  assert.equal(working.items[0].status, 'working');
  order.startedAt = null;
  order.repairWorks = [];
  const waiting = progressFacts(order);
  assert.equal(waiting.items[0].status, 'waiting');
});

test('progress 与 quote/report token 用途隔离', () => {
  const order = { id: 'o1', storeId: 's1' };
  const progress = createOwnerToken(order, 'progress');
  assert.equal(verifyOwnerToken(progress.token).scope, 'progress');
  assert.match(progress.path, /^\/pages\/owner\/progress\/index\?token=/);
  const quote = createOwnerToken(order, 'quote', 'q1');
  assert.equal(verifyOwnerToken(quote.token).quoteId, 'q1');
  const report = createOwnerToken(order, 'report');
  assert.equal(verifyOwnerToken(report.token).scope, 'report');
});
