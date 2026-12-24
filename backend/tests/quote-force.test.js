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
  const createdPhotos = [];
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
    photo: {
      create: async ({ data }) => { createdPhotos.push(data); return data; }
    },
    auditTrail: { create: async ({ data }) => { audits.push(data); return data; } }
  });
  return { created, audits, createdPhotos };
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

test('报价入参接受施工页新建项目的待报价照片，默认空数组并限制最多 20 张', () => {
  const base = { lines: [{ name: '更换刹车油', qty: 1, price: 18000, supplyType: 'service' }] };
  const photo = {
    clientId: 'pending_1',
    url: 'storage://merchant-photos/s1/repair/pending-1.jpg',
    caption: '刹车油壶液位偏低'
  };
  assert.deepEqual(quoteSchema.parse(base).pendingPhotos, []);
  assert.deepEqual(quoteSchema.parse(Object.assign({ pendingPhotos: [photo] }, base)).pendingPhotos, [photo]);
  assert.throws(() => quoteSchema.parse(Object.assign({
    pendingPhotos: Array.from({ length: 21 }, (_, index) => Object.assign({}, photo, { clientId: `pending_${index}` }))
  }, base)));
});

test('增项报价把引用的待报价照片落成已确认施工照并改绑依据', async (t) => {
  const order = incompleteOrder({
    precheckCompletedAt: new Date('2026-12-19T01:00:00Z'),
    ownerRequest: '换油时发现油底壳渗油',
    photos: [{
      id: 'p_existing', url: 'storage://merchant-photos/s1/repair/existing.jpg',
      caption: '旧有施工照', captionStatus: 'confirmed', stage: 'repair', sortOrder: 2
    }],
    quotes: [{
      id: 'q_main', kind: 'main', version: 1, status: 'confirmed',
      issuedAt: new Date('2026-12-19T01:00:00Z'), createdAt: new Date('2026-12-19T01:00:00Z')
    }]
  });
  const { created, createdPhotos } = mockQuoteWrite(t, order);
  await quotes.saveAndIssue('o1', {
    kind: 'supplement',
    changeReason: '拆检发现油底壳渗油',
    pendingPhotos: [
      { clientId: 'pending_1', url: 'storage://merchant-photos/s1/repair/pending-1.jpg', caption: '油底壳表面渗油' },
      { clientId: 'pending_2', url: 'storage://merchant-photos/s1/repair/pending-2.jpg', caption: '没有引用到的照片' }
    ],
    lines: [line({ name: '更换油底壳密封垫', evidence: { photoId: 'pending_1', note: '现场可见渗油' } })]
  }, AUTH);

  assert.equal(created.length, 1, '增项报价已发出');
  assert.equal(createdPhotos.length, 1, '只为报价行实际引用的待报价照片建档');
  const materialized = createdPhotos[0];
  assert.match(materialized.id, /^p_/);
  assert.equal(materialized.orderId, 'o1');
  assert.equal(materialized.url, 'storage://merchant-photos/s1/repair/pending-1.jpg');
  assert.equal(materialized.caption, '油底壳表面渗油');
  assert.equal(materialized.captionSource, 'manual');
  assert.equal(materialized.captionStatus, 'confirmed');
  assert.equal(materialized.stage, 'repair');
  assert.equal(materialized.sortOrder, 3);
  assert.equal(created[0].lines.create[0].evidencePhotoId, materialized.id, '报价行依据改绑到已保存的照片');
  assert.equal(created[0].lines.create[0].name, '更换油底壳密封垫');
});

test('待报价照片未上传成功、跨店或缺少说明时发不出去，也不落照片', async (t) => {
  const order = incompleteOrder({
    precheckCompletedAt: new Date('2026-12-19T01:00:00Z'),
    ownerRequest: '换油时发现油底壳渗油',
    quotes: [{
      id: 'q_main', kind: 'main', version: 1, status: 'confirmed',
      issuedAt: new Date('2026-12-19T01:00:00Z'), createdAt: new Date('2026-12-19T01:00:00Z')
    }]
  });
  const { created, createdPhotos } = mockQuoteWrite(t, order);
  const basePayload = (pendingPhoto) => ({
    kind: 'supplement',
    changeReason: '拆检发现油底壳渗油',
    pendingPhotos: [pendingPhoto],
    lines: [line({ name: '更换油底壳密封垫', evidence: { photoId: 'pending_1', note: '现场可见渗油' } })]
  });

  await assert.rejects(
    () => quotes.saveAndIssue('o1', basePayload({
      clientId: 'pending_1', url: 'https://example.com/pending.jpg', caption: '油底壳表面渗油'
    }), AUTH),
    /待报价照片尚未上传成功/
  );
  await assert.rejects(
    () => quotes.saveAndIssue('o1', basePayload({
      clientId: 'pending_1', url: 'storage://merchant-photos/other/repair/pending.jpg', caption: '油底壳表面渗油'
    }), AUTH),
    /图片不存在/
  );
  await assert.rejects(
    () => quotes.saveAndIssue('o1', basePayload({
      clientId: 'pending_1', url: 'storage://merchant-photos/s1/repair/pending.jpg', caption: '待配文'
    }), AUTH),
    /待报价照片缺少说明/
  );
  await assert.rejects(
    () => quotes.saveAndIssue('o1', {
      kind: 'supplement',
      changeReason: '拆检发现油底壳渗油',
      pendingPhotos: [
        { clientId: 'pending_1', url: 'storage://merchant-photos/s1/repair/pending.jpg', caption: '油底壳表面渗油' },
        { clientId: 'pending_1', url: 'storage://merchant-photos/s1/repair/pending-2.jpg', caption: '重复标识' }
      ],
      lines: [line({ name: '更换油底壳密封垫', evidence: { photoId: 'pending_1', note: '现场可见渗油' } })]
    }, AUTH),
    /待报价照片重复/
  );

  assert.equal(created.length, 0);
  assert.equal(createdPhotos.length, 0);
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
