const test = require('node:test');
const assert = require('node:assert/strict');

const {
  assertCompletionPayload,
  normalizeFinalChecks
} = require('../src/domain/evidence');
const { assertHandover } = require('../src/domain/rules');

function standardOrder(overrides = {}) {
  return Object.assign({
    quotes: [],
    repairWorks: [],
    photos: [],
    intakeMileage: 10000,
    qualityStatus: 'passed',
    qualityChecks: null
  }, overrides);
}

function repairOrder(overrides = {}) {
  return standardOrder(Object.assign({
    quotes: [{
      id: 'q1',
      kind: 'main',
      status: 'confirmed',
      createdAt: new Date('2026-12-19T08:00:00Z'),
      lines: [{ id: 'l1', kind: 'repair', name: '更换前刹车片', supplyType: 'parts', decision: 'agree' }]
    }]
  }, overrides));
}

function handoverOrder(overrides = {}) {
  return repairOrder(Object.assign({
    settlement: { kind: 'repair', status: 'settled' },
    completionDeclaredAt: new Date('2026-12-19T09:00:00Z'),
    certificateIssued: false,
    finalChecks: { mode: 'projects', projects: [{ quoteLineId: 'l1', checked: true }], roadTest: false }
  }, overrides));
}

function handoverPayload(overrides = {}) {
  return Object.assign({
    oldParts: 'take',
    cleaned: false,
    settled: true,
    finalMileage: 10200,
    ownerConfirmed: true,
    pendingConfirmed: true,
    warrantyConfirmed: true,
    warrantyNote: '刹车片质保 1 年 / 2 万公里',
    sectionsConfirmed: true,
    photos: [{ url: 'storage://merchant-photos/s1/delivery/a.jpg', evidenceKind: 'delivery' }]
  }, overrides);
}

test('本次未路试：里程 0 + 未路试原因即可留档，不强制勾选路试', () => {
  const payload = {
    checks: { torque: true, roadTest: false, projects: {} },
    roadTestDistanceKm: 0,
    roadTestResult: '本次未安排道路试验',
    certificateIssued: false,
    certificateNote: '本店暂无二类以上维修资质'
  };
  assert.doesNotThrow(() => assertCompletionPayload(payload, standardOrder()));
  const checks = normalizeFinalChecks(payload.checks, standardOrder());
  assert.equal(checks.roadTest, false);
});

test('本次未路试：项目模式下同样允许未路试，竣工不再要求车容物品确认', () => {
  const order = repairOrder();
  const payload = {
    checks: { projects: { l1: true }, roadTest: false },
    roadTestDistanceKm: 0,
    roadTestResult: '本次未安排道路试验',
    certificateIssued: false,
    certificateNote: '本店暂无二类以上维修资质'
  };
 assert.doesNotThrow(() => assertCompletionPayload(payload, order));
});

test('有路试里程却没勾选路试按不如实记录拦截，已路试可留空或填 0', () => {
  const base = {
    checks: { torque: true, roadTest: false, projects: {} },
    roadTestResult: '路试正常',
    certificateIssued: false,
    certificateNote: '未签发'
  };
  assert.throws(
    () => assertCompletionPayload(Object.assign({}, base, { roadTestDistanceKm: 3 }), standardOrder()),
    /有路试里程时请确认路试/
  );
  assert.doesNotThrow(() => assertCompletionPayload(Object.assign({}, base, {
    checks: { torque: true, roadTest: true, projects: {} },
    roadTestDistanceKm: 0
  }), standardOrder()));
  const blank = Object.assign({}, base, { checks: { torque: true, roadTest: true, projects: {} } });
  delete blank.roadTestDistanceKm;
  assert.doesNotThrow(() => assertCompletionPayload(blank, standardOrder()));
});

test('交车：物品与工具核对必须在交车勾选，不引用竣工结论', () => {
  const order = handoverOrder();
  assert.throws(() => assertHandover(order, handoverPayload({ cleaned: false })), /工具无遗留|随车物品/);
  assert.doesNotThrow(() => assertHandover(order, handoverPayload({ cleaned: true, settled: false })));
});

test('交车：未勾物品核对不能提交，勾选后通过', () => {
  const order = handoverOrder({
    finalChecks: { mode: 'projects', projects: [{ quoteLineId: 'l1', checked: true }], roadTest: false }
  });
  assert.throws(() => assertHandover(order, handoverPayload({ cleaned: false })), /工具无遗留|随车物品/);
  assert.doesNotThrow(() => assertHandover(order, handoverPayload({ cleaned: true, settled: false })));
});

test('未做竣工声明：不能进入交车，仍需先完成竣工留档', () => {
  const historical = handoverOrder({ completionDeclaredAt: null, certificateIssued: null, finalChecks: null });
  assert.throws(() => assertHandover(historical, handoverPayload({ cleaned: false })), /竣工检验/);
});

test('仅诊断/拆检单没有竣工环节：复原与物品交接仍需现场确认', () => {
  const order = repairOrder({
    settlement: { kind: 'diagnosis_only', status: 'settled' },
    qualityStatus: '',
    completionDeclaredAt: null,
    certificateIssued: null,
    finalChecks: null
  });
  const payload = handoverPayload({ oldParts: 'none', cleaned: false });
  assert.throws(() => assertHandover(order, payload), /车辆已复原/);
  assert.doesNotThrow(() => assertHandover(order, Object.assign({}, payload, { cleaned: true })));
});
