const test = require('node:test');
const assert = require('node:assert/strict');
const { completionFacts } = require('../src/services/owner-service');
const {
  assertCompletionPayload,
  normalizeFinalChecks,
  completionDeclared,
  assertCompletionReady
} = require('../src/domain/evidence');
const { createOwnerToken, verifyOwnerToken } = require('../src/services/owner-access-service');

function orderFixture(extra = {}) {
  return {
    id: 'o1', storeId: 's1', plateNumber: '浙A12345',
    vehicle: { brand: '大众', model: '朗逸' }, store: { name: '测试门店' },
    quotes: [], repairWorks: [{ id: 'w1', completedAt: new Date('2026-12-09T04:00:00Z') }],
    photos: [], diagnosticAuthorizations: [], inspections: [],
    qualityStatus: 'passed', qualityCheckedAt: new Date('2026-12-09T05:00:00Z'),
    qualityChecks: {
      function: { result: 'passed', note: '路试正常' },
      safety: { result: 'passed', note: '' },
      leak: { result: 'na', note: '本项目不涉及油液' }
    },
    qualityNote: '复检通过', settlement: null, report: null,
    deliveredAt: null, cancelledAt: null, precheckCompletedAt: new Date(),
    startedAt: new Date(), repairCompletedAt: new Date(),
    finalChecks: { torque: true, roadTest: true, cleaning: true },
    roadTestDistanceKm: 3.5, roadTestResult: '无异响、不跑偏，制动正常',
    completionDeclaredAt: new Date('2026-12-09T05:20:00Z'),
    completionInspector: '陈师傅', certificateIssued: false,
    certificateNo: '', certificateNote: '本店暂无二类以上资质，未签发',
    certificateIssuedAt: null, certificatePhotoId: null,
    ...extra
  };
}

test('O3 已声明时展示真实三项自检、路试、质检和未签发原因', () => {
  const result = completionFacts(orderFixture());
  assert.equal(result.declared, true);
  assert.equal(result.status, 'declared');
  assert.equal(result.passCount, 3);
  assert.deepEqual(result.checks.map((item) => item.passed), [true, true, true]);
  assert.equal(result.roadTest.distanceKm, 3.5);
  assert.match(result.roadTest.result, /无异响/);
  assert.equal(result.qualityChecks[2].resultLabel, '不适用（已说明）');
  assert.equal(result.certificate.issued, false);
  assert.match(result.certificate.note, /二类以上资质/);
  assert.equal(result.completedWorkCount, 1);
});

test('O3 未声明时不伪造通过项和合格证状态', () => {
  const order = orderFixture({
    completionDeclaredAt: null,
    finalChecks: null,
    roadTestDistanceKm: null,
    roadTestResult: '',
    certificateIssued: null,
    certificateNote: ''
  });
  const result = completionFacts(order);
  assert.equal(result.declared, false);
  assert.equal(result.status, 'pending_declaration');
  assert.equal(result.passCount, 0);
  assert.equal(result.checks.every((item) => item.passed === false), true);
  assert.equal(result.certificate.issued, null);
  assert.equal(result.roadTest.distanceKm, null);
  assert.throws(() => assertCompletionReady(order), /竣工自检/);
});

test('历史已交车但没有新版声明时明确标识为历史缺失', () => {
  const result = completionFacts(orderFixture({
    deliveredAt: new Date('2026-12-09T07:00:00Z'),
    completionDeclaredAt: null, finalChecks: null, certificateIssued: null
  }));
  assert.equal(result.status, 'historical_missing');
  assert.match(result.statusLabel, /历史交车工单/);
  assert.equal(result.declared, false);
});

test('O3 返工状态展示真实原因，不显示已有合格声明', () => {
  const order = orderFixture({
    qualityStatus: 'rework', reworkReason: '路试仍有轻微异响',
    qualityChecks: null, qualityNote: '', qualityCheckedAt: new Date('2026-12-09T05:00:00Z'),
    photos: [{ id: 'old_quality', stage: 'quality', evidenceKind: 'quality', url: 'storage://s1/old.jpg' }],
    completionDeclaredAt: null, finalChecks: null, certificateIssued: null
  });
  const result = completionFacts(order);
  assert.equal(result.status, 'rework');
  assert.equal(result.reworkReason, '路试仍有轻微异响');
  assert.equal(result.declared, false);
  assert.equal(result.qualityCheckedAt, null);
  assert.equal(result.photos.length, 0, '旧一轮质检照片不在返工中作为当前结果展示');
});

test('竣工声明必须完成三项、填写真实路试和合格证有/无', () => {
  const valid = {
    checks: { torque: true, roadTest: true, cleaning: true },
    roadTestDistanceKm: 0,
    roadTestResult: '场内复核正常',
    certificateIssued: false,
    certificateNote: '本店未取得相关资质'
  };
  assert.doesNotThrow(() => assertCompletionPayload(valid));
  assert.throws(() => assertCompletionPayload({ ...valid, checks: { ...valid.checks, cleaning: false } }), /车内清洁/);
  assert.throws(() => assertCompletionPayload({ ...valid, roadTestResult: '' }), /路试结论/);
  assert.throws(() => assertCompletionPayload({ ...valid, roadTestDistanceKm: -1 }), /0–1000/);
  assert.throws(() => assertCompletionPayload({ ...valid, roadTestDistanceKm: '' }), /0–1000/);
  assert.throws(() => assertCompletionPayload({ ...valid, certificateNote: '' }), /未签发.*说明/);
  assert.throws(() => assertCompletionPayload({ ...valid, certificateIssued: true }), /证号/);
  assert.throws(() => assertCompletionPayload({ ...valid, certificateIssued: true, certificateNo: 'HG-TEST-001' }), /质检员/);
  const normalized = normalizeFinalChecks({ torque: true, roadTest: false, cleaning: true });
  assert.deepEqual(normalized, { torque: true, roadTest: false, cleaning: true });
  assert.equal(completionDeclared(orderFixture()), true);
});

test('completion 凭证映射独立页面并限定用途', () => {
  const link = createOwnerToken({ id: 'o1', storeId: 's1' }, 'completion');
  assert.equal(verifyOwnerToken(link.token).scope, 'completion');
  assert.match(link.path, /^\/pages\/owner\/completion\/index\?token=/);
  const settlement = createOwnerToken({ id: 'o1', storeId: 's1' }, 'settlement');
  assert.equal(verifyOwnerToken(settlement.token).scope, 'settlement');
});
