const test = require('node:test');
const assert = require('node:assert/strict');

// 在打桩模块导出之后再加载 delivery-service（Node test 每个文件独立子进程，互不影响其它测试文件）。
const prisma = require('../src/lib/prisma');
const orderService = require('../src/services/order-service');
const auditService = require('../src/services/audit-service');
const evidenceService = require('../src/services/evidence-service');

let currentOrder = null;
let captured = null;

const fakeTx = {
  deliveryReport: {
    async create({ data }) {
      captured.report = data;
      currentOrder.report = Object.assign({ id: data.id, createdAt: data.deliveredAt }, data);
      return currentOrder.report;
    }
  },
  repairOrder: {
    async update({ data }) {
      currentOrder.deliveredAt = data.deliveredAt;
      return currentOrder;
    }
  },
  publicCase: {
    async findFirst() {
      return currentOrder.existingCase || null;
    },
    async create({ data }) {
      captured.caseData = data;
      const caseRow = { id: data.id, status: 'draft', createdAt: new Date(), updatedAt: new Date() };
      currentOrder.cases = [caseRow];
      return caseRow;
    }
  }
};

prisma.$transaction = async (fn) => fn(fakeTx);
orderService.loadOrder = async () => currentOrder;
auditService.recordAudit = async (tx, data) => {
  captured.audits.push(data);
  return data;
};
evidenceService.appendNodePhotos = async () => [];

const { handover } = require('../src/services/delivery-service');

function makeBackendOrder(overrides = {}) {
  return {
    id: 'o_svc_1',
    storeId: 's_001',
    vehicleId: 'v1',
    plateNumber: '浙A·TEST1',
    ownerRequest: '冷车刹车异响',
    intakeMileage: 42300,
    vehicle: { brand: '大众', model: '朗逸' },
    qualityStatus: 'passed',
    qualityNote: '复检合格',
    repairCompletedAt: new Date('2026-12-20T08:00:00Z'),
    completionDeclaredAt: new Date('2026-12-20T09:00:00Z'),
    certificateIssued: true,
    certificateNo: 'HG2026122001',
    certificatePhotoId: null,
    finalChecks: { mode: 'projects', projects: [{ quoteLineId: 'l1', checked: true }], roadTest: true },
    roadTestDistanceKm: 3,
    roadTestResult: '制动正常，无异响',
    settlement: {
      kind: 'repair',
      status: 'settled',
      quoteTotalCents: 38000,
      dueCents: 38000,
      paidCents: 38000,
      inspectionDiscountCents: 0,
      otherDiscountCents: 0,
      paymentMethod: 'wechat'
    },
    quotes: [{
      id: 'q1',
      kind: 'main',
      status: 'confirmed',
      createdAt: new Date('2026-12-19T08:00:00Z'),
      totalCents: 38000,
      lines: [
        { id: 'l1', kind: 'repair', name: '更换前刹车片', qty: 1, priceCents: 38000, supplyType: 'parts', decision: 'agree', warranty: '1 年 / 2 万公里' }
      ]
    }],
    repairWorks: [{ id: 'w1', quoteLineId: 'l1', name: '更换前刹车片', completedAt: new Date('2026-12-20T07:00:00Z'), oldPartsStatus: 'take', note: '力矩复核完成' }],
    photos: [],
    inspectionItems: [],
    supplements: [],
    teardownItems: [],
    diagnosticAuthorizations: [],
    intakeConfirmations: [],
    ownerQuestions: [],
    audits: [],
    cases: [],
    ...overrides
  };
}

function makePayload(overrides = {}) {
  return {
    oldParts: 'take',
    cleaned: true,
    finalMileage: 42312,
    fuelLevel: '半箱油',
    ownerConfirmed: true,
    pendingConfirmed: true,
    warrantyConfirmed: true,
    warrantyNote: '前刹车片质保 1 年或 2 万公里，首月留意异响',
    note: '备胎已补气',
    sectionsConfirmed: true,
    photos: [{ url: 'https://img.example/delivery-1.jpg', evidenceKind: 'delivery' }],
    ...overrides
  };
}

async function runHandover(order, payload) {
  currentOrder = order;
  captured = { report: null, caseData: null, audits: [] };
  const auth = { storeId: 's_001', actorName: '店长', employeeId: 'u_001' };
  const view = await handover(order.id, payload, auth);
  return { view, saved: captured };
}

test('服务层交车：不传 settled 也按服务端事实写入，客户端篡改的事实段与金额被覆盖', async () => {
  const order = makeBackendOrder();
  const { view, saved } = await runHandover(order, makePayload({
    // 物品核对由交车勾选；settled 不传，按服务端结算状态写入。
    completedItems: '篡改：已完成全车大修',
    reworkQuality: '篡改：零返工',
    unprocessed: '篡改：无未处理',
    settlementNote: '应收 0.01 元，实收 0.01 元',
    warrantyNote: '前刹车片质保 1 年或 2 万公里，首月留意异响'
  }));

  assert.equal(saved.report.settled, true, '落库 settled 恒为服务端结算状态');
  assert.equal(saved.report.cleaned, true, '物品与工具已核对');
  assert.match(saved.report.completedItems, /更换前刹车片/);
  assert.doesNotMatch(saved.report.completedItems, /全车大修/);
  assert.doesNotMatch(saved.report.reworkQuality, /篡改/);
  assert.doesNotMatch(saved.report.unprocessed, /篡改：无未处理/);
  assert.match(saved.report.settlementNote, /380/);
  assert.doesNotMatch(saved.report.settlementNote, /0\.01/);
  assert.equal(saved.report.warrantyNote, '前刹车片质保 1 年或 2 万公里，首月留意异响');
  assert.equal(saved.report.note, '备胎已补气');
  assert.equal(saved.report.aiSectionsUsed.length, 0);

  // 案例草稿同步使用同一套事实：正文四段落在一个 body 段里，交车即可阅读。
  assert.ok(saved.caseData, '维修单交车生成案例草稿');
  const caseSections = saved.caseData.sections.create;
  assert.equal(caseSections.length, 1);
  assert.equal(caseSections[0].sectionKey, 'body');
  assert.match(caseSections[0].body, /更换前刹车片/);
  assert.match(caseSections[0].body, /前刹车片质保 1 年或 2 万公里/);
  assert.ok(saved.caseData.faq.some((entry) => entry.question === '能不能开票？'));

  // 审计留痕记录物品核对已在交车完成，不宣称引用竣工结论。
  assert.doesNotMatch(saved.audits[0].text, /引用竣工检验结论/);

  // 返回给前端的是 toOrderView 视图，含交车记录与报告。
  assert.ok(view.deliveredAt);
  assert.equal(view.report.completedItems, saved.report.completedItems);
});

test('服务层交车：预检未检查项和已确认未完工项都写入报告“本次未处理”段', async () => {
  const order = makeBackendOrder({
    inspectionItems: [{ id: 'i1', name: '后桥油状态', result: 'not_checked', note: '' }],
    quotes: [{
      id: 'q1',
      kind: 'main',
      status: 'confirmed',
      createdAt: new Date('2026-12-19T08:00:00Z'),
      totalCents: 58000,
      lines: [
        { id: 'l1', kind: 'repair', name: '更换前刹车片', qty: 1, priceCents: 38000, supplyType: 'parts', decision: 'agree', warranty: '1 年' },
        { id: 'l2', kind: 'repair', name: '制动油管养护', qty: 1, priceCents: 20000, supplyType: 'service', decision: 'agree', warranty: '半年' }
      ]
    }],
    // l2 没有 completedAt，属于已确认但本次未施工
    repairWorks: [{ id: 'w1', quoteLineId: 'l1', name: '更换前刹车片', completedAt: new Date('2026-12-20T07:00:00Z'), oldPartsStatus: 'take', note: '' }]
  });
  const { saved } = await runHandover(order, makePayload());
  assert.match(saved.report.unprocessed, /后桥油状态（本次未检查）/);
  assert.match(saved.report.unprocessed, /制动油管养护（已确认但本次未施工）/);
});

test('服务层安全闸：结算未结清时客户端传 settled:true 也无法交车', async () => {
  const order = makeBackendOrder({
    settlement: { kind: 'repair', status: 'pending', dueCents: 38000, paidCents: 0 }
  });
  currentOrder = order;
  captured = { report: null, caseData: null, audits: [] };
  await assert.rejects(
    () => handover(order.id, makePayload({ settled: true }), { storeId: 's_001', actorName: '店长' }),
    /收款结清/
  );
  assert.equal(captured.report, null, '未写交车报告');
});

test('服务层交车：仅诊断单不生成案例、不强求质保告知', async () => {
  const order = makeBackendOrder({
    qualityStatus: '',
    completionDeclaredAt: null,
    finalChecks: null,
    settlement: { kind: 'diagnosis_only', status: 'settled', dueCents: 10000, paidCents: 10000, paymentMethod: 'cash' }
  });
  const { saved } = await runHandover(order, makePayload({
    oldParts: 'none',
    cleaned: true,
    warrantyNote: '',
    warrantyConfirmed: false,
    pendingConfirmed: false
  }));
  assert.equal(saved.caseData, null, '仅诊断单不生成维修案例');
  assert.equal(saved.report.warrantyNote, '');
  assert.equal(saved.report.warrantyConfirmed, true);
  assert.equal(saved.report.settled, true);
});
