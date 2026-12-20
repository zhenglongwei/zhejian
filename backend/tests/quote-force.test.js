const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const quotes = require('../src/services/quote-service');
const quoteDraft = require('../src/services/quote-draft-service');
const { precheckGaps } = require('../src/domain/precheck');
const { quoteSchema } = require('../src/schemas/order');
const { quoteDraftSchema } = require('../src/schemas/quote-draft');

const AUTH = { storeId: 's1', employeeId: 'u_chen', actorName: '陈师傅', name: '陈师傅' };

function line(overrides = {}) {
  return Object.assign({
    kind: 'repair',
    name: '更换前刹车片',
    qty: 1,
    price: 38000,
    supplyType: 'service',
    partSource: '',
    partBrand: '',
    partModel: '',
    warranty: '',
    evidence: { photoId: '', note: '' }
  }, overrides);
}

// 预检未完成的工单：必检项没确认、异常项缺照片与说明、拆检未获车主授权、举升组未举升、车主诉求未填。
function incompleteOrder(overrides = {}) {
  return Object.assign({
    id: 'o1', storeId: 's1', plateNumber: '浙A12345', ownerName: '张三', ownerPhone: '13800000000',
    ownerRequest: '', intakeMileage: 68000, inspectState: 'doing', intakeLocked: false,
    precheckCompletedAt: null, precheckMode: 'quick', liftDone: false, qualityStatus: '',
    cancelledAt: null, deliveredAt: null, report: null, settlement: null, assignedTo: null,
    startedAt: null, repairCompletedAt: null,
    createdAt: new Date('2026-12-19T00:00:00Z'), updatedAt: new Date('2026-12-19T00:00:00Z'),
    vehicle: {
      vin: '', brand: '大众', model: '朗逸', modelYear: '', engineModel: '',
      chassisCode: '', displacement: '', gearbox: ''
    },
    quotes: [],
    photos: [],
    inspectionItems: [
      { id: 'i1', name: '远近光', checklistKey: 'light_low_high', result: '', handling: '', bodyPart: '', note: '', photoId: '' },
      { id: 'i2', name: '胎纹深度、鼓包与偏磨', checklistKey: 'tire_tread', result: 'abnormal', handling: 'now', bodyPart: '右前轮', note: '', photoId: '' }
    ],
    repairWorks: [], precheckReports: [],
    diagnosticAuthorizations: [{ id: 'da1', kind: 'disassembly', status: 'pending', amountCents: 20000 }],
    teardownItems: [{ id: 't1', part: '前刹车分泵', result: '', finding: '', photoId: '', authorizationId: 'da1' }],
    teardownReports: [], cases: [], audits: [], intakeConfirmations: []
  }, overrides);
}

function mockQuoteWrite(t, order) {
  const created = [];
  const audits = [];
  const originalTransaction = prisma.$transaction;
  const originalFindFirst = prisma.repairOrder.findFirst;
  t.after(() => {
    prisma.$transaction = originalTransaction;
    prisma.repairOrder.findFirst = originalFindFirst;
  });
  prisma.repairOrder.findFirst = async () => order;
  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    repairOrder: { findFirst: async () => order, update: async () => ({}) },
    repairQuote: {
      create: async ({ data }) => { created.push(data); return data; },
      update: async () => ({})
    },
    auditTrail: { create: async ({ data }) => { audits.push(data); return data; } }
  });
  return { created, audits };
}

test.after(async () => {
  await prisma.$disconnect();
});

test('预检未完成时不带强行标记仍被拦住', async (t) => {
  const { created, audits } = mockQuoteWrite(t, incompleteOrder());
  await assert.rejects(
    () => quotes.saveAndIssue('o1', { kind: 'main', lines: [line()] }, AUTH),
    /请先完成预检/
  );
  assert.equal(created.length, 0);
  assert.equal(audits.length, 0);
});

test('店员选择仍然报价时放行：报价单留标记、审计写明当时缺哪些项', async (t) => {
  const { created, audits } = mockQuoteWrite(t, incompleteOrder());
  await quotes.saveAndIssue('o1', { kind: 'main', forceWithoutPrecheck: true, lines: [line()] }, AUTH);

  assert.equal(created.length, 1, '强行报价已发出');
  const mark = created[0].changeReason;
  assert.match(mark, /预检未完成强行报价/);
  assert.match(mark, /必检项未完成/);
  assert.match(mark, /异常项缺照片或说明/);
  assert.match(mark, /需拆检的项未获车主授权/);
  assert.match(mark, /举升组未举升/);
  assert.match(mark, /车主诉求未填/);

  const forced = audits.find((audit) => audit.action === 'quote.forced_without_precheck');
  assert.ok(forced, '审计里留下强行报价动作');
  assert.match(forced.text, /预检未完成强行报价/);
  assert.match(forced.text, /必检项未完成/);
  assert.match(forced.text, /异常项缺照片或说明/);
  assert.ok(audits.some((audit) => audit.action === 'quote.issued'));
});

test('预检已完成时不需要强行标记，也不留强行痕迹', async (t) => {
  const order = incompleteOrder({
    precheckCompletedAt: new Date('2026-12-19T01:00:00Z'),
    ownerRequest: '刹车异响'
  });
  const { created, audits } = mockQuoteWrite(t, order);
  await quotes.saveAndIssue('o1', { kind: 'main', lines: [line()] }, AUTH);
  assert.equal(created[0].changeReason, '');
  assert.equal(audits.some((audit) => audit.action === 'quote.forced_without_precheck'), false);
});

test('强行报价的标记接在增项原因之后，店员填写的原因不被覆盖', async (t) => {
  const order = incompleteOrder({
    photos: [{
      id: 'p1', url: 'storage://p1', caption: '前刹车片磨损',
      captionStatus: 'confirmed', inspectionItemId: 'i2'
    }],
    quotes: [{
      id: 'q_main', kind: 'main', version: 1, status: 'confirmed',
      issuedAt: new Date('2026-12-19T01:00:00Z'), createdAt: new Date('2026-12-19T01:00:00Z')
    }]
  });
  const { created } = mockQuoteWrite(t, order);
  await quotes.saveAndIssue('o1', {
    kind: 'supplement',
    changeReason: '拆检发现新的渗漏点',
    forceWithoutPrecheck: true,
    lines: [line({ name: '追加项目', evidence: { photoId: 'p1', note: '依据' } })]
  }, AUTH);

  assert.match(created[0].changeReason, /^拆检发现新的渗漏点｜预检未完成强行报价/);
});

test('报价发出时把本次未检查清单固化进这一版报价，不再随预检变化', async (t) => {
  const order = incompleteOrder();
  const { created } = mockQuoteWrite(t, order);
  await quotes.saveAndIssue('o1', { kind: 'main', forceWithoutPrecheck: true, lines: [line()] }, AUTH);

  const snapshot = created[0].uncheckedSnapshot;
  assert.ok(Array.isArray(snapshot), '报价单上固化了未检查清单');
  assert.deepEqual(snapshot, quotes.uncheckedSnapshotOf(order));
  assert.ok(snapshot.some((item) => item.name === '远近光' && item.reason === '本次未检查'));
  // 未举升时底盘项如实写清原因，车主看得到。
  assert.ok(snapshot.some((item) => /未举升/.test(item.reason)));
  // 已记录结论的异常项不进入未检查清单。
  assert.ok(!snapshot.some((item) => item.name === '胎纹深度、鼓包与偏磨'));
});

test('报价与报价草稿的入参接受强行报价标记', () => {
  const base = { lines: [{ name: '更换前刹车片', qty: 1, price: 38000, supplyType: 'service' }] };
  assert.equal(quoteSchema.parse(base).forceWithoutPrecheck, false);
  assert.equal(quoteSchema.parse(Object.assign({ forceWithoutPrecheck: true }, base)).forceWithoutPrecheck, true);
  assert.equal(quoteDraftSchema.parse({}).forceWithoutPrecheck, false);
  assert.equal(quoteDraftSchema.parse({ forceWithoutPrecheck: true }).forceWithoutPrecheck, true);
});

test('预检缺口盘点按完成预检的口径列出缺什么，拆检与举升缺口不挡完成预检', () => {
  const gaps = precheckGaps(incompleteOrder());
  const text = gaps.map((gap) => gap.text).join('；');
  assert.match(text, /必检项未完成/);
  assert.match(text, /异常项缺照片或说明/);
  assert.match(text, /需拆检的项未获车主授权/);
  assert.match(text, /举升组未举升/);
  assert.match(text, /车主诉求未填/);
  assert.equal(gaps.find((gap) => /未获车主授权/.test(gap.text)).blocking, false);
  assert.equal(gaps.find((gap) => /举升组未举升/.test(gap.text)).blocking, false);
  assert.equal(gaps.find((gap) => /必检项未完成/.test(gap.text)).blocking, true);
});

test('报价草稿：预检未完成默认拦住，带强行标记放行并留痕', async () => {
  const order = incompleteOrder();
  const audits = [];
  const db = {
    repairOrder: { findFirst: async () => order },
    aiJudgment: { findMany: async () => [] },
    auditTrail: { create: async ({ data }) => { audits.push(data); return data; } }
  };
  const options = {
    client: db,
    aiConfig: { baseUrl: 'https://ai.test', apiKey: 'k', model: 'qwen-plus', timeoutMs: 1000 },
    fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"lines":[]}' } }] }) })
  };

  await assert.rejects(() => quoteDraft.draftQuote('o1', {}, AUTH, options), /请先完成预检/);
  assert.equal(audits.length, 0);

  const view = await quoteDraft.draftQuote('o1', { forceWithoutPrecheck: true }, AUTH, options);
  assert.equal(view.empty, true);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, 'quote.draft_forced_without_precheck');
  assert.match(audits[0].text, /预检未完成强行报价/);
  assert.match(audits[0].text, /必检项未完成/);
});
