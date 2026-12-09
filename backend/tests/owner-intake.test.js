const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildIntakeSnapshot,
  hashSnapshot,
  intakeReadiness,
  compareConfirmedIntake
} = require('../src/domain/intake-confirmation');
const { intakeFacts } = require('../src/services/owner-service');
const { createOwnerToken, verifyOwnerToken } = require('../src/services/owner-access-service');

function orderFixture(extra = {}) {
  return {
    id: 'o1', storeId: 's1', plateNumber: '浙A12345',
    vehicle: { brand: '大众', model: '朗逸', vin: 'LSVAM4187C2184847' },
    store: { name: '测试门店', phone: '0571-88888888' },
    intakeMileage: 42300, ownerRequest: '冷车刹车异响', fuelLevel: '半箱油',
    belongings: '随车工具、脚垫', expectedDeliveryAt: null, createdAt: new Date('2026-12-09T01:00:00Z'),
    photos: [
      { id: 'p1', stage: 'intake', url: 'storage://s1/front.jpg', caption: '左前车况', bodyPart: '左前', evidenceKind: '', sortOrder: 1, createdAt: new Date() },
      { id: 'p2', stage: 'intake', url: 'storage://s1/dash.jpg', caption: '里程仪表', bodyPart: '', evidenceKind: 'dashboard', sortOrder: 2, createdAt: new Date() },
      { id: 'p3', stage: 'inspect', url: 'storage://s1/chassis.jpg', caption: '底盘检查', bodyPart: '', evidenceKind: '', sortOrder: 3, createdAt: new Date() }
    ],
    diagnosticAuthorizations: [{
      id: 'da1', kind: 'deep_diagnosis', amountCents: 10000, feeTerms: '不维修可抵扣',
      status: 'confirmed', confirmedAt: new Date('2026-12-09T01:20:00Z'),
      confirmedByName: '车主本人', confirmChannel: 'face', createdAt: new Date('2026-12-09T01:20:00Z')
    }],
    intakeConfirmations: [], quotes: [], repairWorks: [], audits: [], cases: [],
    inspectionItems: [], settlement: null, report: null,
    startedAt: null, assignedToId: null, repairCompletedAt: null,
    qualityStatus: '', deliveredAt: null, cancelledAt: null, precheckCompletedAt: null,
    ...extra
  };
}

test('O0 接车事实只含接车照片、真实里程物品和已有授权，不泄露车主手机号', () => {
  const order = orderFixture({ ownerPhone: '13800000000' });
  const result = intakeFacts(order);
  assert.equal(result.status, 'pending');
  assert.equal(result.canConfirm, true);
  assert.equal(result.photos.length, 2, '检测阶段照片不进入接车基线');
  assert.equal(result.authorizations.length, 1);
  assert.equal(result.intake.mileage, 42300);
  assert.equal(JSON.stringify(result).includes('13800000000'), false);
  assert.match(result.notice, /报价/);
  assert.ok(result.currentHash.length === 64);
});

test('车牌、里程和诉求缺失时不能确认', () => {
  const order = orderFixture({ plateNumber: '', intakeMileage: 0, ownerRequest: '' });
  const readiness = intakeReadiness(order);
  assert.deepEqual(readiness.missing, ['车牌', '进店里程', '车主诉求']);
  const result = intakeFacts(order);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.canConfirm, false);
});

test('确认后核心资料、原照片或授权变化要求重新核对；新增检测照片不影响', () => {
  const order = orderFixture();
  const snapshot = buildIntakeSnapshot(order);
  order.intakeConfirmations = [{
    id: 'ic1', revision: 1, snapshot, snapshotHash: hashSnapshot(snapshot),
    confirmedByName: '车主本人（专属链接）', createdAt: new Date('2026-12-09T02:00:00Z')
  }];
  assert.equal(intakeFacts(order).status, 'confirmed');
  assert.equal(intakeFacts(order).canConfirm, false);

  order.photos.push({ id: 'p4', stage: 'inspect', url: 'storage://s1/new-inspect.jpg' });
  assert.equal(compareConfirmedIntake(order, snapshot).changed, false);

  order.fuelLevel = '电量 60%';
  let result = intakeFacts(order);
  assert.equal(result.status, 'changed');
  assert.equal(result.changed.coreChanged, true);
  assert.equal(result.canConfirm, true);

  order.fuelLevel = '半箱油';
  order.diagnosticAuthorizations[0].amountCents = 12000;
  result = intakeFacts(order);
  assert.equal(result.changed.authorizationChanged, true);

  order.diagnosticAuthorizations[0].amountCents = 10000;
  order.photos[0].caption = '左前新增划痕说明';
  result = intakeFacts(order);
  assert.equal(result.changed.changedPhotoIds[0], 'p1');
});

test('新增接车照片也要求重新确认，其他阶段追加照片不算变更', () => {
  const order = orderFixture();
  const snapshot = buildIntakeSnapshot(order);
  order.intakeConfirmations = [{ revision: 1, snapshot, createdAt: new Date() }];
  order.photos.push({ id: 'p5', stage: 'intake', url: 'storage://s1/added.jpg' });
  const comparison = compareConfirmedIntake(order, snapshot);
  assert.equal(comparison.addedPhotoCount, 1);
  assert.equal(comparison.changed, true);
});

test('已开工、已派工或已结束的历史单只读，不能倒签接车确认', () => {
  const started = intakeFacts(orderFixture({ startedAt: new Date() }));
  assert.equal(started.status, 'historical_missing');
  assert.equal(started.readOnly, true);
  assert.equal(started.canConfirm, false);
  const delivered = intakeFacts(orderFixture({ deliveredAt: new Date(), report: {} }));
  assert.equal(delivered.status, 'historical_missing');
  const confirmedThenDelivered = intakeFacts(orderFixture({
    deliveredAt: new Date(), report: {},
    intakeConfirmations: [{
      revision: 1, snapshot: buildIntakeSnapshot(orderFixture({ fuelLevel: '不同的历史油量' })),
      createdAt: new Date()
    }]
  }));
  assert.equal(confirmedThenDelivered.status, 'changed');
  assert.equal(confirmedThenDelivered.canConfirm, false, '已交车即使资料变化也不能重新确认');
});

test('快照哈希对字段顺序稳定，车辆 VIN 来自车辆档案', () => {
  const order = orderFixture();
  const first = buildIntakeSnapshot(order);
  const second = buildIntakeSnapshot({ ...order, photos: order.photos.slice().reverse() });
  assert.equal(hashSnapshot(first), hashSnapshot(second), '照片按留档顺序排序，输入数组顺序不影响哈希');
  assert.equal(first.core.vin, 'LSVAM4187C2184847');
  assert.equal(first.authorizations[0].amountCents, 10000);
});

test('intake 凭证独立映射，不能与其他车主 scope 混用', () => {
  const link = createOwnerToken({ id: 'o1', storeId: 's1' }, 'intake');
  assert.equal(verifyOwnerToken(link.token).scope, 'intake');
  assert.match(link.path, /^\/pages\/owner\/intake\/index\?token=/);
  const quote = createOwnerToken({ id: 'o1', storeId: 's1' }, 'quote', 'q1');
  assert.equal(verifyOwnerToken(quote.token).quoteId, 'q1');
});
