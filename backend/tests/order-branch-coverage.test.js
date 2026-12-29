const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const prisma = require('../src/lib/prisma');
const config = require('../src/config');
const workflow = require('../src/services/workflow-service');
const delivery = require('../src/services/delivery-service');
const ownerService = require('../src/services/owner-service');
const ownerAccess = require('../src/services/owner-access-service');
const { validateFeeSplits } = require('../src/services/quote-service');
const storage = require('../src/services/storage-service');
const { parse: parseSchema, settlementSchema, quoteSchema, handoverSchema } = require('../src/schemas/order');
const { assertQuoteLines, assertHandover } = require('../src/domain/rules');
const { agreedQuoteTotal } = require('../src/domain/owner-decisions');
const { workMissingEvidence, linePartInfo } = require('../src/domain/evidence');

const AUTH = { storeId: 's1', employeeId: 'u1', actorName: '陈师傅', name: '陈师傅' };

function makeOrder(extra = {}) {
  const now = new Date('2026-12-14T03:00:00Z');
  return {
    id: 'o_branch',
    storeId: 's1',
    plateNumber: '浙A12345',
    ownerRequest: '检查并维修',
    vehicle: { brand: '大众', model: '朗逸', vin: 'VIN-BRANCH' },
    store: { name: '测试门店', address: '测试路 1 号', phone: '0571-88888888' },
    quotes: [],
    repairWorks: [],
    photos: [],
    diagnosticAuthorizations: [],
    intakeConfirmations: [],
    precheckReports: [],
    inspectionItems: [],
    cases: [],
    audits: [],
    settlement: null,
    report: null,
    deliveredAt: null,
    cancelledAt: null,
    startedAt: null,
    repairCompletedAt: null,
    qualityStatus: '',
    precheckCompletedAt: now,
    intakeMileage: 10000,
    createdAt: now,
    updatedAt: now,
    ...extra
  };
}

function quoteLine(id, extra = {}) {
  return {
    id,
    kind: 'repair',
    name: id,
    qty: 1,
    priceCents: 20000,
    decision: 'agree',
    supplyType: 'service',
    ...extra
  };
}

function confirmedRepairQuote() {
  return {
    id: 'q_main',
    kind: 'main',
    version: 1,
    status: 'confirmed',
    createdAt: new Date('2026-12-14T02:00:00Z'),
    lines: [
      quoteLine('l_repair', { name: '更换刹车片', priceCents: 20000 }),
      quoteLine('l_inspection', { name: '深度诊断/拆检费', kind: 'inspection', priceCents: 10000 }),
      quoteLine('l_defer', { name: '暂缓项目', priceCents: 5000, decision: 'defer' }),
      quoteLine('l_reject', { name: '拒绝项目', priceCents: 5000, decision: 'reject' })
    ]
  };
}

function mockPersistence(t, order) {
  const originalTransaction = prisma.$transaction;
  const originalFindFirst = prisma.repairOrder.findFirst;
  const audits = [];
  const tx = {
    $queryRaw: async () => [],
    repairOrder: {
      findFirst: async () => order,
      update: async ({ data }) => {
        Object.assign(order, data);
        return order;
      }
    },
    auditTrail: {
      create: async ({ data }) => {
        audits.push(data);
        order.audits.push({ ...data, createdAt: new Date() });
        return data;
      }
    }
  };
  prisma.repairOrder.findFirst = async () => order;
  prisma.$transaction = async (callback) => callback(tx);
  t.after(() => {
    prisma.$transaction = originalTransaction;
    prisma.repairOrder.findFirst = originalFindFirst;
  });
  return { tx, audits };
}

function installSettlement(tx, order) {
  let upserts = 0;
  tx.settlement = {
    async upsert({ create, update }) {
      upserts += 1;
      const record = order.settlement ? { ...order.settlement, ...update } : { ...create };
      order.settlement = record;
      return record;
    },
    async update({ data }) {
      Object.assign(order.settlement, data);
      return order.settlement;
    }
  };
  return () => upserts;
}

function settlementInput(extra = {}) {
  return parseSchema(settlementSchema, {
    kind: 'repair',
    paid: 30000,
    paymentMethod: 'cash',
    confirmSettled: true,
    ...extra
  });
}

function diagnosisHandoverInput(extra = {}) {
  return parseSchema(handoverSchema, {
    oldParts: 'none',
    cleaned: true,
    settled: true,
    ownerConfirmed: true,
    finalMileage: 10080,
    sectionsConfirmed: true,
    photos: [{ url: 'https://example.com/delivery.jpg', evidenceKind: 'delivery' }],
    ...extra
  });
}

test('诊断/拆检费未结清不能直接结束或交车，结清后走复原提车而非取消', async (t) => {
  const authorization = {
    id: 'da1',
    kind: 'disassembly',
    amountCents: 10000,
    feeTerms: '不修也要付',
    scopeReason: '拆解检查漏电',
    status: 'confirmed',
    confirmChannel: 'staff_recorded',
    confirmedAt: new Date('2026-12-14T02:30:00Z')
  };
  const order = makeOrder({ diagnosticAuthorizations: [authorization] });
  const { tx } = mockPersistence(t, order);
  installSettlement(tx, order);
  const endInput = { reason: '车主放弃维修', endType: 'abandoned', settlementMode: 'none' };

  await assert.rejects(() => workflow.endWithoutRepair('o_branch', {
    ...endInput,
    settlementMode: 'diagnosis_only'
  }, AUTH), /请在结算页完成诊断\/拆检费收款/);
  await assert.rejects(() => workflow.endWithoutRepair('o_branch', endInput, AUTH), /请先在结算页/);
  assert.equal(order.cancelledAt, null);
  assert.throws(() => assertHandover(order, diagnosisHandoverInput()), /车主确认主报价后才能交车/);

  await workflow.settle('o_branch', settlementInput({
    kind: 'diagnosis_only',
    diagnosticAuthorizationId: 'da1',
    paid: 0,
    paymentMethod: 'cash',
    confirmSettled: false,
    differenceReason: '车主稍后到店付款',
    note: '车主放弃维修，车辆已复原'
  }), AUTH);
  assert.equal(order.settlement.status, 'pending');
  assert.equal(order.settlement.quoteTotalCents, 10000);
  assert.throws(() => assertHandover(order, diagnosisHandoverInput()), /收款结清后才能交车/);
  await assert.rejects(() => workflow.endWithoutRepair('o_branch', endInput, AUTH), /请先在结算页/);

  await workflow.settle('o_branch', settlementInput({
    kind: 'diagnosis_only',
    diagnosticAuthorizationId: 'da1',
    paid: 10000,
    paymentMethod: 'alipay',
    note: '车主放弃维修，车辆已复原'
  }), AUTH);
  assert.equal(order.settlement.status, 'settled');
  assert.equal(order.settlement.dueCents, 10000);
  assert.equal(order.settlement.paidCents, 10000);
  assert.equal(order.settlement.paymentMethod, 'alipay');

  await assert.rejects(() => workflow.endWithoutRepair('o_branch', endInput, AUTH), /复原提车，不要直接结束/);
  assert.throws(
    () => assertHandover(order, diagnosisHandoverInput({ ownerConfirmed: false })),
    /车主已现场核对复原/
  );
  assert.doesNotThrow(() => assertHandover(order, diagnosisHandoverInput()));
});

for (const method of ['cash', 'wechat', 'alipay']) {
  test(`${method} 仅记录收款方式与金额：同意项计费，暂缓/拒绝项不计，结清后禁止重复结算`, async (t) => {
    const order = makeOrder({
      quotes: [confirmedRepairQuote()],
      qualityStatus: 'passed',
      repairCompletedAt: new Date('2026-12-14T02:50:00Z'),
      completionDeclaredAt: new Date('2026-12-14T02:55:00Z'),
      certificateIssued: false
    });
    const { tx, audits } = mockPersistence(t, order);
    const upsertCount = installSettlement(tx, order);

    await assert.rejects(() => workflow.settle('o_branch', settlementInput({
      paid: 29999,
      paymentMethod: method
    }), AUTH), /实收与应收不一致时必须填写差异原因/);
    await assert.rejects(() => workflow.settle('o_branch', settlementInput({
      paid: 29999,
      paymentMethod: method,
      differenceReason: '零头线下协商减免'
    }), AUTH), /未足额收款时不能确认结清/);
    assert.equal(order.settlement, null, '失败事务不落结算单');

    order.completionDeclaredAt = null;
    order.certificateIssued = null;
    await assert.rejects(
      () => workflow.settle('o_branch', settlementInput({ paid: 30000, paymentMethod: method }), AUTH),
      /竣工检验/
    );
    assert.equal(order.settlement, null, '未完成竣工检验不能生成结算单');
    order.completionDeclaredAt = new Date('2026-12-14T02:55:00Z');
    order.certificateIssued = false;

    await workflow.settle('o_branch', settlementInput({ method, paymentMethod: method }), AUTH);
    assert.equal(order.settlement.status, 'settled');
    assert.equal(order.settlement.quoteTotalCents, 30000, '20000 维修 + 10000 诊断，不含两个 5000');
    assert.equal(order.settlement.dueCents, 30000);
    assert.equal(order.settlement.paidCents, 30000);
    assert.equal(order.settlement.paymentMethod, method);
    assert.equal(order.settlement.receivedByName, '陈师傅');

    await assert.rejects(
      () => workflow.settle('o_branch', settlementInput({ paid: 0, paymentMethod: method }), AUTH),
      /已结清，不能重复结算/
    );
    assert.equal(upsertCount(), 1);
    assert.equal(audits.filter((item) => item.action === 'settlement.repair').length, 1);
    assert.equal(order.settlement.paidCents, 30000);
  });
}

test('待收款告知不改实收和结清状态，重复告知与结清后告知均有边界', async (t) => {
  const order = makeOrder({
    quotes: [confirmedRepairQuote()],
    settlement: {
      id: 'st_pending',
      kind: 'repair',
      status: 'pending',
      quoteTotalCents: 30000,
      dueCents: 30000,
      paidCents: 0,
      paymentMethod: 'wechat',
      ownerPaymentNotifiedAt: null,
      ownerPaymentNote: ''
    }
  });
  const { tx, audits } = mockPersistence(t, order);
  tx.settlement = {
    async update({ data }) {
      Object.assign(order.settlement, data);
      return order.settlement;
    }
  };
  const token = ownerAccess.createOwnerToken(order, 'settlement').token;

  await ownerService.notifyOwnerPayment(token, { note: '已在前台扫码' });
  const notifiedAt = order.settlement.ownerPaymentNotifiedAt;
  assert.ok(notifiedAt instanceof Date);
  assert.equal(order.settlement.paidCents, 0);
  assert.equal(order.settlement.status, 'pending');
  await ownerService.notifyOwnerPayment(token, { note: '重复点击' });
  assert.equal(order.settlement.ownerPaymentNotifiedAt, notifiedAt);
  assert.equal(audits.filter((item) => item.action === 'settlement.owner_paid_notice').length, 1);

  order.settlement.status = 'settled';
  await assert.rejects(() => ownerService.notifyOwnerPayment(token, {}), /无需重复告知/);
});

test('结算输入拒绝负数实收和未支持支付方式；系统没有退款记账接口', () => {
  assert.throws(() => parseSchema(settlementSchema, settlementInput({ paid: -1 })));
  assert.throws(() => parseSchema(settlementSchema, settlementInput({ paymentMethod: 'unknown' })));
  assert.equal(typeof workflow.refund, 'undefined');
  assert.equal(typeof workflow.refundSettlement, 'undefined');
});

test('可选费用拆分必须合计等于项目金额；车主自带件配件费为 0；未拆分不校验', () => {
  const base = partsQuotePayload('store');
  const valid = parseSchema(quoteSchema, {
    ...base,
    lines: [{ ...base.lines[0], partsFee: 8000, laborFee: 4000, otherFee: 345, feeSplitNote: '配件与工时分别列示' }]
  });
  assert.equal(valid.lines[0].partsFee, 8000);
  assert.equal(valid.lines[0].laborFee, 4000);
  assert.equal(valid.lines[0].otherFee, 345);
  assert.doesNotThrow(() => validateFeeSplits(valid.lines));

  const mismatch = parseSchema(quoteSchema, {
    ...base,
    lines: [{ ...base.lines[0], partsFee: 8000, laborFee: 1000 }]
  });
  assert.throws(() => validateFeeSplits(mismatch.lines), /合计必须等于项目金额 123\.45 元/);

  const customer = parseSchema(quoteSchema, {
    ...base,
    lines: [{ ...base.lines[0], partSource: 'customer', partsFee: 1, laborFee: 12344 }]
  });
  assert.throws(() => validateFeeSplits(customer.lines), /车主自带件.*配件 \/ 材料费不能大于 0/);

  const customerValid = parseSchema(quoteSchema, {
    ...base,
    lines: [{ ...base.lines[0], partSource: 'customer', partsFee: 0, laborFee: 12000, otherFee: 345 }]
  });
  assert.doesNotThrow(() => validateFeeSplits(customerValid.lines));

  const legacy = parseSchema(quoteSchema, base);
  assert.equal(legacy.lines[0].partsFee, undefined);
  assert.equal(legacy.lines[0].feeSplitNote, '');
  assert.doesNotThrow(() => validateFeeSplits(legacy.lines));
  assert.doesNotThrow(() => validateFeeSplits([
    { name: '历史检测费', kind: 'inspection', qty: 1, price: 10000 }
  ]));
});

function partsQuotePayload(source) {
  return {
    kind: 'main',
    lines: [{
      kind: 'repair',
      name: '更换刹车片',
      qty: 1,
      price: 12345,
      supplyType: 'parts',
      partSource: source,
      partBrand: source === 'other' ? '通用品牌' : '博世',
      partModel: 'P-001',
      warranty: '按门店约定'
    }]
  };
}

for (const source of ['store', 'customer', 'other']) {
  const label = { store: '门店提供', customer: '车主自带', other: '其他来源' }[source];
  test(`${label}：报价金额、车主账单与施工/旧件要求一致，不因来源免除留证`, () => {
    const payload = parseSchema(quoteSchema, partsQuotePayload(source));
    assert.doesNotThrow(() => assertQuoteLines(payload.lines, []));
    const line = {
      ...payload.lines[0],
      priceCents: payload.lines[0].price,
      decision: 'agree'
    };
    const quote = {
      id: `q_${source}`,
      kind: 'main',
      status: 'confirmed',
      lines: [
        line,
        { ...line, id: 'l_defer', decision: 'defer', priceCents: 99900 },
        { ...line, id: 'l_reject', decision: 'reject', priceCents: 99900 }
      ]
    };
    assert.equal(agreedQuoteTotal(quote), 12345);
    assert.equal(linePartInfo(line).partSource, source);

    const missing = workMissingEvidence(line, null, []);
    assert.match(missing.join(','), /完工 \/ 新件标识/);
    assert.match(missing.join(','), /旧件去向/);
    const work = {
      note: '已更换并完成制动测试',
      completedAt: new Date(),
      oldPartsStatus: 'take'
    };
    const photos = [
      { evidenceKind: 'finish', url: 'https://example.com/finish.jpg' },
      { evidenceKind: 'new_part', url: 'https://example.com/new.jpg' },
      { evidenceKind: 'old_part', url: 'https://example.com/old.jpg' }
    ];
    assert.deepEqual(workMissingEvidence(line, work, photos), []);

    const order = makeOrder({
      quotes: [quote],
      repairWorks: [{ ...work, id: 'w1', quoteLineId: line.id }]
    });
    const facts = ownerService.settlementFacts(order);
    assert.equal(facts.items.length, 1);
    assert.equal(facts.items[0].amount, 12345);
    assert.equal(facts.items[0].partSource, label);
    assert.equal(facts.unprocessed.length, 2);
    assert.equal(facts.amounts.due, 12345);
  });
}

test('配件来源只接受门店、车主自带、其他来源或空值，非法来源在入口拒绝', () => {
  assert.throws(() => parseSchema(quoteSchema, partsQuotePayload('supplier_unknown')));
});

test('店员现场确认只写 merchant_proxy 与 ownerConfirmed，不冒充车主在线签名', async (t) => {
  const order = makeOrder({
    diagnosticAuthorizations: [{ id: 'da1', amountCents: 10000, status: 'confirmed' }],
    settlement: {
      id: 'st_diag',
      kind: 'diagnosis_only',
      status: 'settled',
      quoteTotalCents: 10000,
      dueCents: 10000,
      paidCents: 10000,
      paymentMethod: 'cash'
    }
  });
  const { tx, audits } = mockPersistence(t, order);
  tx.photo = {
    async create({ data }) {
      const photo = { ...data };
      order.photos.push(photo);
      return photo;
    }
  };
  tx.deliveryReport = {
    async create({ data }) {
      order.report = { ...data };
      return order.report;
    }
  };

  await delivery.handover('o_branch', diagnosisHandoverInput(), AUTH);
  assert.equal(order.report.ownerConfirmed, true);
  assert.equal(order.report.ownerSignedAt, undefined);
  assert.equal(order.report.ownerSignatureUrl, undefined);
  assert.equal(order.report.recordedByName, '陈师傅');
  assert.equal(audits[0].channel, 'merchant_proxy');
  assert.match(audits[0].text, /店员陈师傅现场记录车主提车确认/);

  const facts = ownerService.reportFacts(order);
  assert.equal(facts.ownerConfirmed, true);
  assert.equal(facts.ownerSignedAt, null);
  assert.equal(facts.ownerSignatureUrl, '');
  assert.equal(facts.canConfirm, true, '店员代记不替代后续车主专属链接最终确认');
});

function signableOrder(extra = {}) {
  return makeOrder({
    settlement: {
      id: 'st1',
      kind: 'repair',
      status: 'settled',
      quoteTotalCents: 30000,
      dueCents: 30000,
      paidCents: 30000,
      paymentMethod: 'wechat'
    },
    deliveredAt: new Date('2026-12-14T04:00:00Z'),
    report: { id: 'r1', ownerSignedAt: null, ownerSignatureUrl: '', ownerSignName: '' },
    ...extra
  });
}

test('车主最终确认校验链接有效期、scope、阅读确认和结清交车前提，不需要签名图片', async (t) => {
  const order = signableOrder();
  mockPersistence(t, order);
  const originalSave = storage.saveImage;
  let saves = 0;
  storage.saveImage = async () => {
    saves += 1;
    throw new Error('最终确认不应保存签名图片');
  };
  t.after(() => { storage.saveImage = originalSave; });
  const token = ownerAccess.createOwnerToken(order, 'report').token;

  await assert.rejects(
    () => ownerService.confirmOwnerReport(token, { confirmed: false }),
    (error) => error.status === 400 && /请先阅读并确认/.test(error.message)
  );
  assert.equal(saves, 0);

  const validPayload = jwt.decode(token);
  delete validPayload.iat;
  delete validPayload.exp;
  delete validPayload.nbf;
  delete validPayload.iss;
  delete validPayload.aud;
  const secret = config.jwtSecret || 'zhejian-local-owner-link-secret';
  const expired = jwt.sign(validPayload, secret, {
    issuer: 'zhejian-owner', audience: 'owner-link', expiresIn: -1, algorithm: 'HS256'
  });
  await assert.rejects(
    () => ownerService.confirmOwnerReport(expired, { confirmed: true }),
    (error) => error.status === 401 && /链接已失效/.test(error.message)
  );

  const settlementToken = ownerAccess.createOwnerToken(order, 'settlement').token;
  await assert.rejects(
    () => ownerService.confirmOwnerReport(settlementToken, { confirmed: true }),
    (error) => error.status === 403 && /该链接不能打开此内容/.test(error.message)
  );

  const unsettled = signableOrder({
    deliveredAt: null,
    settlement: { ...order.settlement, status: 'pending' }
  });
  const unsettledToken = ownerAccess.createOwnerToken(unsettled, 'report').token;
  prisma.repairOrder.findFirst = async () => unsettled;
  await assert.rejects(
    () => ownerService.confirmOwnerReport(unsettledToken, { confirmed: true }),
    /车辆交付且费用结清后才能确认/
  );
  assert.equal(saves, 0);
});

test('车主最终确认只记录确认时间和渠道，不生成签名图，重复提交不重复写审计', async (t) => {
  const order = signableOrder({
    report: {
      id: 'r1', ownerConfirmed: true, ownerSignedAt: null,
      ownerSignatureUrl: '', ownerSignName: '', recordedByName: '陈师傅'
    }
  });
  const { tx, audits } = mockPersistence(t, order);
  const originalSave = storage.saveImage;
  let saves = 0;
  let updates = 0;
  storage.saveImage = async () => { saves += 1; };
  tx.deliveryReport = {
    async findUnique() {
      return order.report;
    },
    async update({ data }) {
      updates += 1;
      Object.assign(order.report, data);
      return order.report;
    }
  };
  t.after(() => { storage.saveImage = originalSave; });
  const token = ownerAccess.createOwnerToken(order, 'report').token;

  const result = await ownerService.confirmOwnerReport(token, {
    confirmed: 'true',
    name: '  王车主  '
  });
  assert.equal(saves, 0);
  assert.equal(updates, 1);
  assert.equal(order.report.ownerConfirmed, true);
  assert.equal(order.report.ownerSignName, '王车主');
  assert.ok(order.report.ownerSignedAt instanceof Date);
  assert.equal(result.report.canConfirm, false);
  assert.equal(result.report.ownerSignatureUrl, '');
  assert.equal(audits[0].action, 'delivery.owner_confirmed');
  assert.equal(audits[0].channel, 'owner_link');
  assert.match(audits[0].text, /最终确认交车/);
  assert.doesNotMatch(audits[0].text, /手写签名|签名图片/);

  await ownerService.confirmOwnerReport(token, {});
  assert.equal(saves, 0);
  assert.equal(updates, 1);
  assert.equal(audits.length, 1);

  // 旧版 multipart 接口保留兼容，但同样不再要求或生成签名图片。
  const legacyOrder = signableOrder();
  prisma.repairOrder.findFirst = async () => legacyOrder;
  const legacyTx = {
    $queryRaw: async () => [],
    deliveryReport: {
      async findUnique() { return legacyOrder.report; },
      async update({ data }) { Object.assign(legacyOrder.report, data); return legacyOrder.report; }
    },
    auditTrail: { async create({ data }) { legacyOrder.audits.push(data); return data; } }
  };
  prisma.$transaction = async (fn) => fn(legacyTx);
  const legacyToken = ownerAccess.createOwnerToken(legacyOrder, 'report').token;
  const legacy = await ownerService.signReport(legacyToken, { confirmed: true }, { buffer: Buffer.from('old-signature') });
  assert.equal(legacy.report.ownerConfirmed, true);
  assert.equal(legacy.report.ownerSignatureUrl, '');
  assert.equal(saves, 0);
});

test('车主确认 HTTP 支持普通 JSON，旧 multipart 签名入口也不再要求图片', async (t) => {
  const express = require('express');
  const { once } = require('node:events');
  const ownerServiceForRoute = require('../src/services/owner-service');
  const ownerRouter = require('../src/routes/owner');
  const { errorHandler } = require('../src/middleware/error');
  const original = ownerServiceForRoute.confirmOwnerReport;
  const calls = [];
  ownerServiceForRoute.confirmOwnerReport = async (token, body) => {
    calls.push({ token, confirmed: body.confirmed });
    return { confirmed: true };
  };
  const app = express();
  app.use(express.json());
  app.use('/api/v1/owner', ownerRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    ownerServiceForRoute.confirmOwnerReport = original;
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/v1/owner`;

  const jsonResponse = await fetch(`${base}/report/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-owner-token': 'token-json' },
    body: JSON.stringify({ confirmed: true })
  });
  assert.equal(jsonResponse.status, 200, await jsonResponse.text());

  const form = new FormData();
  form.append('confirmed', 'true');
  form.append('name', '车主');
  form.append('signature', new Blob([Buffer.from('fake-png')], { type: 'image/png' }), 'signature.png');
  const legacyResponse = await fetch(`${base}/report/sign`, {
    method: 'POST',
    headers: { 'x-owner-token': 'token-legacy' },
    body: form
  });
  assert.equal(legacyResponse.status, 200, await legacyResponse.text());
  assert.deepEqual(calls, [
    { token: 'token-json', confirmed: true },
    { token: 'token-legacy', confirmed: 'true' }
  ]);
});

test('历史手写签名地址继续只读展示，不被新确认逻辑删除', () => {
  const historical = signableOrder({
    report: {
      id: 'r1', ownerConfirmed: true, ownerSignedAt: new Date('2026-12-09T03:00:00Z'),
      ownerSignatureUrl: 'storage://merchant-photos/s1/delivery/old-signature.png',
      ownerSignName: '王车主'
    }
  });
  const facts = ownerService.reportFacts(historical);
  assert.ok(facts.ownerSignedAt instanceof Date);
  assert.match(facts.ownerSignatureUrl, /^https?:|^\/api\/|signature=/);
  assert.equal(facts.canConfirm, false);
});
