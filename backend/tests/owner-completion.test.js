const test = require('node:test');
const assert = require('node:assert/strict');
const { completionFacts } = require('../src/services/owner-service');
const {
  assertCompletionPayload,
  normalizeFinalChecks,
  completionCheckDefinitions,
  completionDeclared,
  assertCompletionReady
} = require('../src/domain/evidence');
const { createOwnerToken, verifyOwnerToken } = require('../src/services/owner-access-service');
const prisma = require('../src/lib/prisma');
const workflow = require('../src/services/workflow-service');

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

test('O3 已声明但本单无需签发合格证：仍视为已留档，合格证状态为 null', () => {
  const result = completionFacts(orderFixture({
    certificateIssued: null,
    certificateNo: '',
    certificateNote: '',
    certificateIssuedAt: null,
    roadTestDistanceKm: null
  }));
  assert.equal(result.declared, true);
  assert.equal(result.status, 'declared');
  assert.equal(result.statusLabel, '竣工检验已留档');
  assert.equal(result.certificate.issued, null);
  assert.equal(result.roadTest.distanceKm, null);
  assert.equal(result.roadTest.result, '无异响、不跑偏，制动正常');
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
  assert.throws(() => assertCompletionReady(order), /竣工检验/);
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

test('竣工声明必须完成三项、填写真实路试结论，路试里程与合格证按需登记', () => {
  const valid = {
    checks: { torque: true, roadTest: true, cleaning: true },
    roadTestDistanceKm: 3.5,
    roadTestResult: '路试复核正常',
    certificateIssued: false,
    certificateNote: '本店未取得相关资质'
  };
  assert.doesNotThrow(() => assertCompletionPayload(valid));
  assert.throws(() => assertCompletionPayload({ ...valid, checks: { ...valid.checks, cleaning: false } }), /车内清洁/);
  assert.throws(() => assertCompletionPayload({ ...valid, roadTestResult: '' }), /路试结论/);
  assert.throws(() => assertCompletionPayload({ ...valid, roadTestDistanceKm: -1 }), /0–1000/);
  assert.doesNotThrow(() => assertCompletionPayload({ ...valid, roadTestDistanceKm: '' }));
  const { roadTestDistanceKm, ...withoutDistance } = valid;
  assert.doesNotThrow(() => assertCompletionPayload(withoutDistance));
  assert.doesNotThrow(() => assertCompletionPayload({ ...valid, certificateIssued: null, certificateNote: '' }));
  assert.throws(() => assertCompletionPayload({ ...valid, certificateNote: '' }), /未签发.*说明/);
  assert.throws(() => assertCompletionPayload({ ...valid, certificateIssued: true }), /证号/);
  assert.throws(() => assertCompletionPayload({ ...valid, certificateIssued: true, certificateNo: 'HG-TEST-001' }), /检验员/);
  const normalized = normalizeFinalChecks({ torque: true, roadTest: false, cleaning: true });
  assert.deepEqual(normalized, { torque: true, roadTest: false, cleaning: true });
  assert.equal(completionDeclared(orderFixture()), true);
  assert.equal(completionDeclared(orderFixture({ certificateIssued: null, certificateNote: '' })), true);
});

test('竣工核验按已确认施工项目生成不同方法，并逐项保存，不能只勾一个总开关', () => {
  const line = (id, name) => ({ id, kind: 'repair', name, decision: 'agree' });
  const order = orderFixture({
    quotes: [{
      status: 'confirmed',
      lines: [line('l_brake', '更换前刹车片'), line('l_oil', '更换机油机滤'), line('l_tire', '轮胎动平衡')]
    }]
  });
  const definitions = completionCheckDefinitions(order);
  assert.equal(definitions.mode, 'projects');
  assert.deepEqual(definitions.projects.map((item) => item.methodKey), ['brake', 'oil', 'tire']);
  const payload = {
    checks: { projects: { l_brake: true, l_oil: true }, roadTest: false, cleaning: true },
    roadTestDistanceKm: 0,
    roadTestResult: '厂区内检查，未进行公共道路路试',
    certificateIssued: false,
    certificateNote: '本店未签发'
  };
  assert.throws(() => assertCompletionPayload(payload, order), /轮胎动平衡/);
  payload.checks.projects.l_tire = true;
  assert.doesNotThrow(() => assertCompletionPayload(payload, order));
  const normalized = normalizeFinalChecks(payload.checks, order);
  assert.equal(normalized.projects.length, 3);
  assert.equal(normalized.projects.every((item) => item.checked), true);
  assert.equal(normalized.cleaning, true);

  const facts = completionFacts({ ...order, finalChecks: normalized });
  assert.equal(facts.checkMode, 'projects');
  assert.equal(facts.checks.length, 5);
  assert.equal(facts.passCount, 4, '未实际路试不伪装成已路试');
});

test('没有结构化施工项目的历史工单继续使用原三项自检', () => {
  const order = orderFixture({ quotes: [] });
  assert.equal(completionCheckDefinitions(order).mode, 'standard');
  assert.doesNotThrow(() => assertCompletionPayload({
    checks: { torque: true, roadTest: false, cleaning: true },
    roadTestDistanceKm: 0,
    roadTestResult: '未路试，已说明原因',
    certificateIssued: false,
    certificateNote: '本店未签发'
  }, order));
});

test('竣工重复保存不重复写自检时间轴，但允许补登记合格证', async (t) => {
  const originalTransaction = prisma.$transaction;
  const originalFindFirst = prisma.repairOrder.findFirst;
  const originalUpdate = prisma.repairOrder.update;
  const audits = [];
  const order = orderFixture({
    vehicle: { brand: '大众', model: '朗逸', vin: 'VIN1' },
    storeId: 's1', quotes: [], intakeConfirmations: [], precheckReports: [],
    cases: [], audits: [], assignedTo: { id: 'u_tech', name: '陈师傅' },
    completionDeclaredAt: null, finalChecks: null, roadTestDistanceKm: null, roadTestResult: '',
    certificateIssued: false, certificateNo: '', certificateNote: '待补资料'
  });
  const tx = {
    $queryRaw: async () => [],
    repairOrder: {
      findFirst: async () => order,
      update: async ({ data }) => { Object.assign(order, data); return order; }
    },
    auditTrail: {
      create: async ({ data }) => {
        audits.push(data);
        order.audits.push({ ...data, createdAt: new Date() });
        return data;
      }
    }
  };
  prisma.$transaction = async (callback) => callback(tx);
  prisma.repairOrder.findFirst = async () => order;
  t.after(() => {
    prisma.$transaction = originalTransaction;
    prisma.repairOrder.findFirst = originalFindFirst;
    prisma.repairOrder.update = originalUpdate;
  });
  const auth = { storeId: 's1', employeeId: 'u1', actorName: '自动测试老板' };
  const base = {
    checks: { torque: true, roadTest: false, cleaning: true },
    roadTestDistanceKm: 0,
    roadTestResult: '仅更换灯泡，原地复验，未安排道路试验',
    inspector: '陈师傅',
    certificateIssued: false,
    certificateNo: '',
    certificateNote: '本店未取得相关资质'
  };

  await workflow.saveCompletion('o1', base, auth);
  await workflow.saveCompletion('o1', base, auth);
  assert.equal(audits.filter((item) => item.action === 'completion.declared').length, 1);
  assert.match(audits[0].text, /未路试/);

  await workflow.saveCompletion('o1', {
    ...base,
    checks: { torque: true, roadTest: true, cleaning: true },
    roadTestDistanceKm: 3.5,
    roadTestResult: '补做路试正常',
    certificateIssued: true,
    certificateNo: 'HG-TEST-002',
    certificateNote: ''
  }, auth);
  assert.equal(order.certificateNo, 'HG-TEST-002');
  assert.equal(audits.filter((item) => item.action === 'completion.declared').length, 1);
  assert.equal(audits.filter((item) => item.action === 'completion.certificate_issued').length, 1);
});

function pendingProjectOrder(overrides = {}) {
  const line = (id, name, supplyType = 'parts') => ({ id, kind: 'repair', name, decision: 'agree', supplyType });
  return orderFixture({
    vehicle: { brand: '大众', model: '朗逸', vin: 'VIN1' },
    store: { name: '测试门店' },
    quotes: [{
      id: 'q1', kind: 'main', status: 'confirmed', version: 1,
      lines: [line('l1', '更换前刹车片'), line('l2', '更换机油机滤', 'service')]
    }],
    repairWorks: [
      { id: 'w1', quoteLineId: 'l1', name: '更换前刹车片', completedAt: new Date('2026-12-09T04:00:00Z') },
      { id: 'w2', quoteLineId: 'l2', name: '更换机油机滤', completedAt: new Date('2026-12-09T04:00:00Z') }
    ],
    photos: [],
    intakeConfirmations: [], precheckReports: [], cases: [], audits: [],
    assignedTo: { id: 'u_tech', name: '陈师傅' },
    qualityStatus: 'pending',
    qualityCheckedAt: null,
    qualityChecks: null,
    qualityNote: '',
    finalChecks: null,
    roadTestDistanceKm: null,
    roadTestResult: '',
    completionDeclaredAt: null,
    completionInspector: '',
    certificateIssued: null,
    certificateNo: '',
    certificateNote: '',
    certificateIssuedAt: null,
    certificatePhotoId: null,
    reworkReason: '',
    reworkCount: 0,
    createdAt: new Date('2026-12-09T01:00:00Z'),
    updatedAt: new Date('2026-12-09T01:00:00Z'),
    ...overrides
  });
}

let workflowPrismaOriginals = null;

function mockWorkflowTransaction(t, order) {
  const updates = [];
  const audits = [];
  const photos = [];
  if (!workflowPrismaOriginals) {
    workflowPrismaOriginals = {
      transaction: prisma.$transaction,
      findFirst: prisma.repairOrder.findFirst
    };
    t.after(() => {
      prisma.$transaction = workflowPrismaOriginals.transaction;
      prisma.repairOrder.findFirst = workflowPrismaOriginals.findFirst;
      workflowPrismaOriginals = null;
    });
  }
  const tx = {
    $queryRaw: async () => [],
    repairOrder: {
      findFirst: async () => order,
      update: async ({ data }) => {
        updates.push(data);
        Object.keys(data).forEach((key) => {
          if (key !== 'reworkCount') order[key] = data[key];
        });
        return order;
      }
    },
    photo: {
      create: async ({ data }) => {
        const created = { ...data, createdAt: new Date() };
        photos.push(data);
        order.photos.push(created);
        return created;
      }
    },
    auditTrail: { create: async ({ data }) => { audits.push(data); return data; } }
  };
  prisma.$transaction = async (callback) => callback(tx);
  prisma.repairOrder.findFirst = async () => order;
  return { updates, audits, photos };
}

const WORKFLOW_AUTH = { storeId: 's1', employeeId: 'u1', actorName: '陈师傅' };

test('合并竣工检验：按已确认施工项目逐项通过、照片归属施工项，一次完成声明与留档', async (t) => {
  const order = pendingProjectOrder();
  const mock = mockWorkflowTransaction(t, order);
  await workflow.submitCompletionInspection('o1', {
    passed: true,
    note: '逐项复验正常',
    checks: {
      torque: true, roadTest: false, cleaning: true,
      projects: { l1: true, l2: true }
    },
    projectChecks: [
      { quoteLineId: 'l1', result: 'passed', note: '' },
      { quoteLineId: 'l2', result: 'passed', note: '' }
    ],
    photos: [
      { url: 'storage://merchant-photos/s1/quality/a.jpg', evidenceKind: 'quality', caption: '刹车片检验', quoteLineId: 'l1' },
      { url: 'storage://merchant-photos/s1/quality/b.jpg', evidenceKind: 'quality', caption: '', quoteLineId: 'l2' }
    ],
    roadTestDistanceKm: 0,
    roadTestResult: '本次未安排道路试验，静态检查正常',
    inspector: '陈师傅',
    certificateIssued: false,
    certificateNo: '',
    certificateNote: '本店未签发纸质合格证',
    certificatePhoto: null
  }, WORKFLOW_AUTH);

  assert.equal(mock.updates.length, 1);
  const data = mock.updates[0];
  assert.equal(data.qualityStatus, 'passed');
  assert.equal(data.qualityNote, '逐项复验正常');
  assert.ok(data.qualityCheckedAt instanceof Date);
  assert.deepEqual(
    data.qualityChecks.projectResults.map((item) => [item.quoteLineId, item.result, item.checked, item.name]),
    [
      ['l1', 'passed', true, '更换前刹车片'],
      ['l2', 'passed', true, '更换机油机滤']
    ]
  );
  assert.equal(data.qualityChecks.function.result, 'passed');
  assert.equal(data.qualityChecks.safety.result, 'na');
  assert.equal(data.qualityChecks.leak.result, 'na');
  assert.match(data.qualityChecks.safety.note, /无相关作业/);
  assert.equal(data.finalChecks.mode, 'projects');
  assert.equal(data.finalChecks.cleaning, true);
  assert.equal(data.finalChecks.roadTest, false);
  assert.deepEqual(
    data.finalChecks.projects.map((item) => [item.quoteLineId, item.checked, item.result]),
    [['l1', true, 'passed'], ['l2', true, 'passed']]
  );
  assert.ok(data.completionDeclaredAt instanceof Date);
  assert.equal(data.completionInspector, '陈师傅');
  assert.equal(data.certificateIssued, false);
  assert.equal(data.certificateNote, '本店未签发纸质合格证');
  assert.equal(data.reworkReason, '');
  assert.equal(mock.photos.length, 2);
  assert.deepEqual(
    mock.photos.map((photo) => [photo.stage, photo.evidenceKind, photo.workId, photo.url]),
    [
      ['quality', 'quality', 'w1', 'storage://merchant-photos/s1/quality/a.jpg'],
      ['quality', 'quality', 'w2', 'storage://merchant-photos/s1/quality/b.jpg']
    ]
  );
  assert.equal(mock.audits.length, 1);
  assert.equal(mock.audits[0].action, 'completion.inspected');
  assert.match(mock.audits[0].text, /2 个施工项目逐项检验通过/);
  assert.match(mock.audits[0].text, /未路试/);
  assert.match(mock.audits[0].text, /检验照片 2 张/);
  assert.match(mock.audits[0].text, /未签发合格证：本店未签发纸质合格证/);
});

test('合并竣工检验：已路试可不登记里程，合格证未提按本单无需签发留档', async (t) => {
  const order = pendingProjectOrder();
  const mock = mockWorkflowTransaction(t, order);
  await workflow.submitCompletionInspection('o1', {
    passed: true,
    checks: {
      torque: true, roadTest: true, cleaning: true,
      projects: { l1: true, l2: true }
    },
    projectChecks: [
      { quoteLineId: 'l1', result: 'passed', note: '' },
      { quoteLineId: 'l2', result: 'passed', note: '' }
    ],
    photos: [],
    roadTestResult: '路试制动正常，无异响',
    inspector: '陈师傅'
  }, WORKFLOW_AUTH);

  assert.equal(mock.updates.length, 1);
  const data = mock.updates[0];
  assert.equal(data.qualityStatus, 'passed');
  assert.ok(data.completionDeclaredAt instanceof Date);
  assert.equal(data.roadTestDistanceKm, null);
  assert.equal(data.roadTestResult, '路试制动正常，无异响');
  assert.equal(data.finalChecks.roadTest, true);
  assert.equal(data.certificateIssued, null);
  assert.equal(data.certificateNo, '');
  assert.equal(data.certificateNote, '');
  assert.equal(data.certificatePhotoId, null);
  assert.equal(data.certificateIssuedAt, null);
  assert.match(mock.audits[0].text, /已路试（未登记里程）/);
  assert.match(mock.audits[0].text, /本单无需签发合格证/);
});

test('合并竣工检验：无结构化项目的旧单走标准三检验维度，合格证照随声明留档', async (t) => {
  const order = pendingProjectOrder({ quotes: [], repairWorks: [] });
  const mock = mockWorkflowTransaction(t, order);
  await workflow.submitCompletionInspection('o1', {
    passed: true,
    checks: {
      torque: true, roadTest: false, cleaning: true,
      function: { result: 'passed', note: '' },
      safety: { result: 'passed', note: '' },
      leak: { result: 'na', note: '纯电项目不涉及油液检查' }
    },
    roadTestDistanceKm: 0,
    roadTestResult: '常规保养，未进行公共道路路试',
    inspector: '陈师傅',
    certificateIssued: true,
    certificateNo: 'HG-2026-001',
    certificateNote: '',
    certificatePhoto: { url: 'storage://merchant-photos/s1/completion/cert.jpg', caption: '合格证留档' }
  }, WORKFLOW_AUTH);

  assert.equal(mock.updates.length, 1);
  const data = mock.updates[0];
  assert.equal(data.qualityStatus, 'passed');
  assert.equal(data.qualityChecks.function.result, 'passed');
  assert.equal(data.qualityChecks.safety.result, 'na');
  assert.equal(data.qualityChecks.leak.result, 'na');
  assert.match(data.qualityChecks.leak.note, /无相关作业/);
  assert.equal(data.qualityChecks.projectResults, undefined);
  assert.deepEqual(data.finalChecks, { torque: true, roadTest: false, cleaning: true });
  assert.equal(data.certificateIssued, true);
  assert.equal(data.certificateNo, 'HG-2026-001');
  assert.ok(data.certificatePhotoId);
  assert.equal(mock.photos.length, 1);
  assert.equal(mock.photos[0].stage, 'completion');
  assert.equal(mock.photos[0].evidenceKind, 'certificate');
  assert.equal(mock.photos[0].url, 'storage://merchant-photos/s1/completion/cert.jpg');
  assert.equal(mock.audits[0].action, 'completion.inspected');
  assert.match(mock.audits[0].text, /质量检验合格/);
  assert.match(mock.audits[0].text, /已登记合格证 HG-2026-001/);
});

test('合并竣工检验：项目异常/未执行、缺结果、跨项目照片与合格证声明不合规都被拦下', async (t) => {
  const order = pendingProjectOrder();
  const mock = mockWorkflowTransaction(t, order);
  const base = () => ({
    passed: true,
    checks: {
      torque: true, roadTest: false, cleaning: true,
      projects: { l1: true, l2: true }
    },
    projectChecks: [
      { quoteLineId: 'l1', result: 'passed', note: '' },
      { quoteLineId: 'l2', result: 'passed', note: '' }
    ],
    photos: [],
    roadTestDistanceKm: 0,
    roadTestResult: '本次未安排道路试验，静态检查正常',
    inspector: '陈师傅',
    certificateIssued: false,
    certificateNo: '',
    certificateNote: '本店未签发纸质合格证',
    certificatePhoto: null
  });

  const issue = base();
  issue.projectChecks[1] = { quoteLineId: 'l2', result: 'issue', note: '机油滤清器周边仍渗油，需返工' };
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', issue, WORKFLOW_AUTH),
    /检验结果不是正常，不能按竣工检验合格提交/
  );
  const notChecked = base();
  notChecked.projectChecks[1] = { quoteLineId: 'l2', result: 'not_checked', note: '' };
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', notChecked, WORKFLOW_AUTH),
    /异常或未执行时，请填写实际情况和后续处理/
  );
  const missingResult = base();
  missingResult.projectChecks = [missingResult.projectChecks[0]];
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', missingResult, WORKFLOW_AUTH),
    /请选择「更换机油机滤」的检验结果/
  );
  const crossProjectPhoto = base();
  crossProjectPhoto.photos = [{
    url: 'storage://merchant-photos/s1/quality/c.jpg',
    evidenceKind: 'quality',
    quoteLineId: 'l_unknown'
  }];
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', crossProjectPhoto, WORKFLOW_AUTH),
    /检验照片所属施工项目不在本次检验清单里/
  );
  const missingNote = base();
  missingNote.certificateNote = '';
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', missingNote, WORKFLOW_AUTH),
    /未签发合格证请填写实际情况说明/
  );
  const missingNumber = base();
  missingNumber.certificateIssued = true;
  missingNumber.certificatePhoto = null;
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', missingNumber, WORKFLOW_AUTH),
    /已签发合格证请填写纸质证号/
  );
  assert.equal(mock.updates.length, 0);
  assert.equal(mock.photos.length, 0);
  assert.equal(mock.audits.length, 0);
});

test('合并竣工检验：打回返工清掉完工与合格证状态；已通过旧单只能补录或拒绝再打回', async (t) => {
  const order = pendingProjectOrder();
  const mock = mockWorkflowTransaction(t, order);
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', { passed: false, reason: '  ' }, WORKFLOW_AUTH),
    /打回返工必须填写返工原因/
  );
  assert.equal(mock.updates.length, 0);

  await workflow.submitCompletionInspection('o1', {
    passed: false,
    reason: '刹车异响未解决'
  }, WORKFLOW_AUTH);
  assert.equal(mock.updates.length, 1);
  const rework = mock.updates[0];
  assert.equal(rework.qualityStatus, 'rework');
  assert.equal(rework.repairCompletedAt, null);
  assert.ok(rework.qualityCheckedAt instanceof Date);
  assert.equal(rework.qualityChecks, null);
  assert.equal(rework.finalChecks, null);
  assert.equal(rework.completionDeclaredAt, null);
  assert.equal(rework.certificateIssued, null);
  assert.equal(rework.certificateNo, '');
  assert.equal(rework.certificateNote, '');
  assert.equal(rework.certificatePhotoId, null);
  assert.equal(rework.reworkReason, '刹车异响未解决');
  assert.deepEqual(rework.reworkCount, { increment: 1 });
  assert.equal(mock.audits.length, 1);
  assert.equal(mock.audits[0].action, 'completion.rejected');
  assert.match(mock.audits[0].text, /竣工检验打回返工：刹车异响未解决/);

  // 已通过的旧单：再提交通过走补录声明，打回返工被拒。
  const passedOrder = pendingProjectOrder({
    qualityStatus: 'passed',
    qualityCheckedAt: new Date('2026-12-09T05:00:00Z'),
    qualityChecks: {
      function: { result: 'passed', note: '' },
      safety: { result: 'passed', note: '' },
      leak: { result: 'passed', note: '' },
      projectResults: [
        { quoteLineId: 'l1', name: '更换前刹车片', result: 'passed', note: '', checked: true },
        { quoteLineId: 'l2', name: '更换机油机滤', result: 'passed', note: '', checked: true }
      ]
    }
  });
  const passedMock = mockWorkflowTransaction(t, passedOrder);
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', { passed: false, reason: '想返工' }, WORKFLOW_AUTH),
    /竣工检验已通过，不能打回返工/
  );
  await workflow.submitCompletionInspection('o1', {
    passed: true,
    checks: { torque: true, roadTest: false, cleaning: true, projects: { l1: true, l2: true } },
    roadTestDistanceKm: 0,
    roadTestResult: '补做静态复验，未安排道路试验',
    inspector: '陈师傅',
    certificateIssued: false,
    certificateNo: '',
    certificateNote: '本店未签发纸质合格证',
    certificatePhoto: null
  }, WORKFLOW_AUTH);
  assert.equal(passedMock.updates.length, 1);
  assert.equal(passedMock.updates[0].qualityStatus, undefined, '已通过单不重复写检验流程字段');
  assert.ok(passedMock.updates[0].completionDeclaredAt instanceof Date);
  assert.equal(passedMock.updates[0].finalChecks.mode, 'projects');
  assert.equal(passedMock.audits.length, 1);
  assert.equal(passedMock.audits[0].action, 'completion.declared');
  assert.match(passedMock.audits[0].text, /竣工检验完成/);

  // 状态拦截：未完工、返工中、已签发合格证、已结清。
  const notCompleted = pendingProjectOrder({ repairCompletedAt: null });
  mockWorkflowTransaction(t, notCompleted);
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', { passed: false, reason: '返工' }, WORKFLOW_AUTH),
    /施工完工后才能进行竣工检验/
  );
  const inRework = pendingProjectOrder({ qualityStatus: 'rework' });
  mockWorkflowTransaction(t, inRework);
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', { passed: false, reason: '返工' }, WORKFLOW_AUTH),
    /工单已打回返工/
  );
  const issued = pendingProjectOrder({ certificateIssued: true, certificateNo: 'HG-OLD' });
  mockWorkflowTransaction(t, issued);
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', { passed: false, reason: '返工' }, WORKFLOW_AUTH),
    /已登记签发合格证/
  );
  const settled = pendingProjectOrder({ settlement: { kind: 'repair', status: 'settled' } });
  mockWorkflowTransaction(t, settled);
  await assert.rejects(
    () => workflow.submitCompletionInspection('o1', { passed: true }, WORKFLOW_AUTH),
    /工单已结清/
  );
});

test('completion 凭证映射独立页面并限定用途', () => {
  const link = createOwnerToken({ id: 'o1', storeId: 's1' }, 'completion');
  assert.equal(verifyOwnerToken(link.token).scope, 'completion');
  assert.match(link.path, /^\/pages\/owner\/completion\/index\?token=/);
  const settlement = createOwnerToken({ id: 'o1', storeId: 's1' }, 'settlement');
  assert.equal(verifyOwnerToken(settlement.token).scope, 'settlement');
});
