const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const ownerService = require('../src/services/owner-service');
const ownerAccess = require('../src/services/owner-access-service');

function baseOrder(overrides = {}) {
  return Object.assign({
    id: 'o1', storeId: 's1', plateNumber: '浙A12345',
    vehicle: { brand: '大众', model: '朗逸', vin: 'VIN1' },
    store: { name: '测试店', phone: '0571-88888888' },
    ownerRequest: '刹车异响', intakeMileage: 68000,
    precheckCompletedAt: new Date('2026-12-18T00:00:00Z'),
    inspectionItems: [{
      id: 'i1', name: '刹车片厚度', groupName: '制动系统', result: 'abnormal',
      handling: 'now', bodyPart: '前轮', note: '磨损接近极限', photoId: ''
    }],
    photos: [], quotes: [], intakeConfirmations: [], repairWorks: [], cases: [], audits: [],
    diagnosticAuthorizations: [], teardownItems: [], teardownReports: [], precheckReports: [],
    settlement: null, report: null, deliveredAt: null, cancelledAt: null, startedAt: null,
    repairCompletedAt: null, qualityStatus: '', createdAt: new Date(), updatedAt: new Date()
  }, overrides);
}

function publishedReport(id = 'r_pre', scope = 'precheck') {
  return {
    id, version: 1, scope, status: 'published', publishedAt: new Date('2026-12-18T01:00:00Z'),
    snapshot: {
      schemaVersion: 1, reportId: id, version: 1, scope, scopeLabel: '预检报告',
      store: { name: '测试店', phone: '0571-88888888' },
      vehicle: { plate: '浙A12345', brand: '大众', model: '朗逸', mileage: 68000 },
      demand: '刹车异响',
      summary: { total: 1, checked: 1, abnormal: 1, now: 1, suggest: 0, observe: 0, unchecked: 0 },
      groups: [{
        key: 'now', title: '现在必须做', description: '', tone: 'danger',
        items: [{
          id: 'i1', name: '刹车片厚度', groupName: '制动系统', handling: 'now',
          handlingLabel: '现在必须做', bodyPart: '前轮', note: '磨损接近极限', photos: []
        }]
      }],
      unchecked: [],
      notice: '本报告记录本次到店检查所能看到的情况。'
    }
  };
}

function authorization(overrides = {}) {
  return Object.assign({
    id: 'da1', orderId: 'o1', kind: 'disassembly', amountCents: 20000,
    feeTerms: '拆检费 200 元，维修时抵扣', scopeReason: '拆检部位：前刹车分泵',
    risks: '拆装可能损坏卡扣', status: 'pending', confirmedAt: null, confirmedByName: '',
    confirmChannel: 'pending', createdById: 'u1', createdByName: '陈师傅', createdAt: new Date()
  }, overrides);
}

function teardownItem(overrides = {}) {
  return Object.assign({
    id: 'ti1', orderId: 'o1', part: '前刹车分泵', reason: '预检发现刹车片磨损接近极限',
    inspectTarget: '分泵活塞是否卡滞、是否有渗漏', source: 'precheck', sourceItemName: '刹车片厚度',
    result: '', finding: '', photoId: '', authorizationId: 'da1', sortOrder: 0
  }, overrides);
}

function teardownReport() {
  return {
    id: 'tr1', version: 1, publishedAt: new Date('2026-12-18T03:00:00Z'),
    snapshot: {
      schemaVersion: 1, reportId: 'tr1', version: 1, publishedAt: '2026-12-18T03:00:00.000Z',
      store: { name: '测试店', phone: '0571-88888888' },
      vehicle: { plate: '浙A12345', brand: '大众', model: '朗逸', mileage: 68000 },
      demand: '刹车异响',
      authorizations: [{
        id: 'da1', amount: 20000, feeTerms: '拆检费 200 元，维修时抵扣', risks: '拆装可能损坏卡扣',
        confirmedAt: '2026-12-18T02:00:00.000Z', confirmChannel: 'owner_link', parts: ['前刹车分泵']
      }],
      findings: [{
        id: 'ti1', part: '前刹车分泵', reason: '预检发现刹车片磨损接近极限',
        inspectTarget: '分泵活塞是否卡滞', result: 'abnormal', resultLabel: '拆检发现异常',
        finding: '活塞卡滞', photos: [{ id: 'p1', stableKey: 'https://img/1.jpg', caption: '分泵活塞' }]
      }],
      unchecked: [],
      summary: { total: 1, abnormal: 1, normal: 0, unchecked: 0 },
      notice: '本报告只记录本次已授权拆检范围内实际看到的情况。'
    }
  };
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

function confirmTx(record, audits) {
  return {
    $queryRaw: async () => [],
    repairOrder: prisma.repairOrder,
    diagnosticAuthorization: {
      async updateMany({ where, data }) {
        assert.equal(where.id, record.id);
        assert.equal(where.status, 'pending');
        if (record.status !== 'pending') return { count: 0 };
        Object.assign(record, data);
        return { count: 1 };
      }
    },
    auditTrail: { async create({ data }) { audits.push(data); return data; } }
  };
}

test('package token 绑定拆检授权与预检报告，路径正确且与其他 scope 隔离', async () => {
  const link = ownerAccess.createOwnerToken({ id: 'o1', storeId: 's1' }, 'package', '', 'da1', 'r_pre');
  const payload = ownerAccess.verifyOwnerToken(link.token);
  assert.equal(payload.scope, 'package');
  assert.equal(payload.authorizationId, 'da1');
  assert.equal(payload.reportId, 'r_pre');
  assert.match(link.path, /^\/pages\/owner\/package\/index\?token=/);

  // 其他用途的链接不带报告编号，也不能打开合并包。
  const quoteLink = ownerAccess.createOwnerToken({ id: 'o1', storeId: 's1' }, 'quote', 'q1');
  assert.equal(ownerAccess.verifyOwnerToken(quoteLink.token).reportId, '');
  const diagnosisToken = ownerAccess.createOwnerToken({ id: 'o1', storeId: 's1' }, 'diagnosis', '', 'da1').token;
  await assert.rejects(() => ownerService.getPackage(diagnosisToken), (error) => error.status === 403);
});

test('合并包一次呈现预检报告、拆检方案与拆检报价', async () => {
  const facts = await ownerService.packageFacts(baseOrder({
    precheckReports: [publishedReport()],
    diagnosticAuthorizations: [authorization()],
    teardownItems: [teardownItem()]
  }), 'da1', 'r_pre');

  assert.equal(facts.authorization.kindLabel, '拆检授权');
  assert.equal(facts.authorization.amount, 20000);
  assert.equal(facts.authorization.feeTerms, '拆检费 200 元，维修时抵扣');
  assert.equal(facts.authorization.risks, '拆装可能损坏卡扣');
  assert.equal(facts.authorization.status, 'pending');
  assert.equal(facts.canConfirm, true);
  assert.deepEqual(facts.items, [{
    part: '前刹车分泵',
    reason: '预检发现刹车片磨损接近极限',
    inspectTarget: '分泵活塞是否卡滞、是否有渗漏',
    nonTeardownSummary: '门店认为需拆检进一步确认',
    sourceLabel: '预检异常项',
    sourceItemName: '刹车片厚度'
  }]);
  assert.equal(facts.precheckReport.id, 'r_pre');
  assert.equal(facts.precheckReport.scopeLabel, '预检报告');
  assert.match(facts.confirmationStatement, /检查报告、拆检方案与拆检费用/);
  assert.match(facts.confirmationStatement, /200\.00 元/);
  assert.match(facts.notice, /后续维修项目和费用仍会另行报价/);
});

test('合并包带出历史拆检结果与照片，只包含其他授权的记录供折叠查看', async () => {
  const facts = await ownerService.packageFacts(baseOrder({
    precheckReports: [publishedReport()],
    diagnosticAuthorizations: [
      authorization({ id: 'da0', status: 'confirmed', confirmedAt: new Date('2026-12-18T02:00:00Z'), confirmChannel: 'owner_link' }),
      authorization()
    ],
    teardownItems: [
      teardownItem({
        id: 'ti0', part: '发动机', authorizationId: 'da0', result: 'abnormal',
        finding: '皮带弹力不足老化', photoId: 'p_hist'
      }),
      teardownItem({ id: 'ti_cur', part: '前刹车分泵', authorizationId: 'da1', result: 'abnormal', finding: '当前授权不混入历史' })
    ],
    photos: [{
      id: 'p_hist', url: 'https://img/hist.jpg', teardownItemId: 'ti0', caption: '发动机皮带', pendingRef: ''
    }]
  }), 'da1', 'r_pre');

  assert.equal(facts.items.length, 1);
  assert.equal(facts.teardownHistory.length, 1);
  assert.deepEqual(facts.teardownHistory[0], {
    id: 'ti0',
    part: '发动机',
    result: 'abnormal',
    resultLabel: '发现异常',
    finding: '皮带弹力不足老化',
    photos: [{ id: 'p_hist', url: 'https://img/hist.jpg', caption: '发动机皮带' }]
  });
});

test('合并包只认拆检授权；报告不属于本单时不附带报告', async () => {
  await assert.rejects(
    () => ownerService.packageFacts(baseOrder({
      precheckReports: [publishedReport()],
      diagnosticAuthorizations: [authorization({ kind: 'deep_diagnosis' })],
      teardownItems: [teardownItem()]
    }), 'da1', 'r_pre'),
    /拆检授权不存在/
  );

  const facts = await ownerService.packageFacts(baseOrder({
    precheckReports: [publishedReport('r_other')],
    diagnosticAuthorizations: [authorization()],
    teardownItems: [teardownItem()]
  }), 'da1', 'r_missing');
  assert.equal(facts.precheckReport, null);
});

test('车主一次确认即完成拆检授权：写 owner_link 与审计；重复提交和未勾选被拒', async (t) => {
  const record = authorization();
  const order = baseOrder({
    precheckReports: [publishedReport()],
    diagnosticAuthorizations: [record],
    teardownItems: [teardownItem()]
  });
  const audits = [];
  mockOrderPersistence(t, order);
  prisma.$transaction = async (callback) => callback(confirmTx(record, audits));
  const token = ownerAccess.createOwnerToken(order, 'package', '', 'da1', 'r_pre').token;

  const confirmed = await ownerService.confirmPackage(token, { confirmed: true });
  assert.equal(confirmed.authorization.status, 'confirmed');
  assert.equal(record.confirmChannel, 'owner_link');
  assert.equal(record.confirmedByName, '车主本人（专属链接）');
  assert.ok(record.confirmedAt instanceof Date);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, 'teardown.package_owner_confirmed');
  assert.equal(audits[0].channel, 'owner_link');
  assert.match(audits[0].text, /一次确认检查报告、拆检方案与拆检费用/);
  assert.match(audits[0].text, /200\.00 元/);

  await assert.rejects(() => ownerService.confirmPackage(token, { confirmed: true }), /已确认/);
  assert.equal(audits.length, 1, '重复提交不得重复审计');
  await assert.rejects(() => ownerService.confirmPackage(token, { confirmed: false }), /明确勾选/);
});

test('合并包不能确认深度诊断告知', async (t) => {
  const record = authorization({ kind: 'deep_diagnosis' });
  const order = baseOrder({ precheckReports: [publishedReport()], diagnosticAuthorizations: [record] });
  const audits = [];
  mockOrderPersistence(t, order);
  prisma.$transaction = async (callback) => callback(confirmTx(record, audits));
  const token = ownerAccess.createOwnerToken(order, 'package', '', 'da1', 'r_pre').token;

  await assert.rejects(() => ownerService.confirmPackage(token, { confirmed: true }), /拆检授权不存在/);
  assert.equal(record.status, 'pending');
  assert.equal(audits.length, 0);
});

test('报价确认页同时带上拆检报告：报告、拆检记录、报价一次看清', async (t) => {
  const order = baseOrder({
    precheckReports: [publishedReport()],
    diagnosticAuthorizations: [authorization({ status: 'confirmed', confirmedAt: new Date(), confirmChannel: 'owner_link' })],
    teardownItems: [teardownItem({ result: 'abnormal', finding: '活塞卡滞' })],
    teardownReports: [teardownReport()],
    quotes: [{
      id: 'q1', kind: 'main', status: 'sent', version: 1, totalCents: 20000,
      precheckReportId: 'r_pre', issuedAt: new Date('2026-12-18T04:00:00Z'), createdAt: new Date('2026-12-18T04:00:00Z'),
      lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', qty: 1, priceCents: 20000 }]
    }]
  });
  mockOrderPersistence(t, order);
  const token = ownerAccess.createOwnerToken(order, 'quote', 'q1').token;

  const detail = await ownerService.getQuote(token, '');
  assert.equal(detail.precheckReport.id, 'r_pre');
  assert.equal(detail.teardownReport.id, 'tr1');
  assert.equal(detail.teardownReport.findings.length, 1);
  assert.equal(detail.teardownReport.findings[0].part, '前刹车分泵');
  assert.equal(detail.teardownReport.findings[0].resultLabel, '拆检发现异常');
  assert.equal(detail.teardownReport.findings[0].photos[0].url, 'https://img/1.jpg');
  assert.equal(detail.teardownReport.summary.abnormal, 1);

  // 没有发布过拆检报告的工单不带该字段内容。
  const plain = baseOrder({ quotes: order.quotes, precheckReports: [publishedReport()] });
  prisma.repairOrder.findFirst = async () => plain;
  const plainDetail = await ownerService.getQuote(ownerAccess.createOwnerToken(plain, 'quote', 'q1').token, '');
  assert.equal(plainDetail.teardownReport, null);
});

test('车主报价页带出本次未检查项目：没查过的项目如实列出，不和异常混在一起', async (t) => {
  const order = baseOrder({
    inspectionItems: [
      { id: 'i1', name: '刹车片厚度', groupName: '制动系统', result: 'abnormal', handling: 'now', note: '磨损接近极限' },
      { id: 'i2', name: '后备箱随车工具', groupName: '随车物品', result: 'unchecked', handling: '', note: '车主不在场，未开后备箱' },
      { id: 'i3', name: '底盘管路', groupName: '底盘', result: '', handling: '', note: '' }
    ],
    quotes: [{
      id: 'q1', kind: 'main', status: 'sent', version: 1, totalCents: 20000,
      issuedAt: new Date('2026-12-18T04:00:00Z'), createdAt: new Date('2026-12-18T04:00:00Z'),
      lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', qty: 1, priceCents: 20000 }]
    }]
  });
  mockOrderPersistence(t, order);
  const token = ownerAccess.createOwnerToken(order, 'quote', 'q1').token;

  const detail = await ownerService.getQuote(token, '');
  const names = detail.uncheckedItems.map((item) => item.name);
  const reasonOf = (name) => (detail.uncheckedItems.find((item) => item.name === name) || {}).reason;
  // 清单里必检、但这次没记录的项目要列出来，车主才知道哪些没查。
  assert.ok(names.includes('远近光'));
  assert.equal(reasonOf('远近光'), '本次未检查');
  // 明确记为未检查的项目带上店员写的原因。
  assert.ok(names.includes('后备箱随车工具'));
  assert.match(reasonOf('后备箱随车工具'), /未开后备箱/);
  // 清单外新增的项没有结论时也如实列出。
  assert.ok(names.includes('底盘管路'));
  // 已经记过结论的异常项不混进未检查清单。
  assert.ok(!names.includes('刹车片厚度'));
});

test('报价发出时已固化的未检查清单优先，预检之后补录不改动车主看到的那一份', async (t) => {
  const order = baseOrder({
    inspectionItems: [
      { id: 'i1', name: '刹车片厚度', groupName: '制动系统', result: 'normal', handling: '', note: '' },
      { id: 'i2', name: '远近光', groupName: '灯光', result: 'normal', handling: '', note: '' }
    ],
    quotes: [{
      id: 'q1', kind: 'main', status: 'sent', version: 1, totalCents: 20000,
      issuedAt: new Date('2026-12-18T04:00:00Z'), createdAt: new Date('2026-12-18T04:00:00Z'),
      // 发出时固化的清单：只列了当时没检查的远近光。
      uncheckedSnapshot: [{ name: '远近光', groupName: '灯光', reason: '本次未检查' }],
      lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', qty: 1, priceCents: 20000 }]
    }]
  });
  mockOrderPersistence(t, order);
  const token = ownerAccess.createOwnerToken(order, 'quote', 'q1').token;

  const detail = await ownerService.getQuote(token, '');
  assert.deepEqual(detail.uncheckedItems, [{ name: '远近光', groupName: '灯光', reason: '本次未检查' }]);
  assert.equal(detail.canAckUnchecked, true);
  assert.equal(detail.uncheckedAck, null);
});

test('车主可对未检查项回执：已知悉或要求补检，重复回执不重复留痕', async (t) => {
  const quote = {
    id: 'q1', kind: 'main', status: 'sent', version: 1, totalCents: 20000,
    issuedAt: new Date('2026-12-18T04:00:00Z'), createdAt: new Date('2026-12-18T04:00:00Z'),
    uncheckedSnapshot: [{ name: '远近光', groupName: '灯光', reason: '本次未检查' }],
    lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', qty: 1, priceCents: 20000 }]
  };
  const order = baseOrder({ quotes: [quote] });
  mockOrderPersistence(t, order);
  const updates = [];
  const audits = [];
  const originalTransaction = prisma.$transaction;
  t.after(() => { prisma.$transaction = originalTransaction; });
  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    repairOrder: { findFirst: async () => order, update: async () => ({}) },
    repairQuote: {
      async update({ where, data }) {
        updates.push({ where, data });
        Object.assign(quote, data);
        return quote;
      }
    },
    auditTrail: { async create({ data }) { audits.push(data); return data; } }
  });
  const token = ownerAccess.createOwnerToken(order, 'quote', 'q1').token;

  const first = await ownerService.ackUnchecked(token, 'q1', { action: 'acknowledge' });
  assert.equal(first.uncheckedAck.status, 'acknowledged');
  assert.equal(first.uncheckedAck.statusLabel, '车主已知悉未检查项目');
  assert.equal(first.uncheckedAck.itemCount, 1);
  assert.equal(updates.length, 1);
  assert.match(audits[0].text, /已知悉本次未检查的 1 项/);

  // 同一回执重复提交：幂等，不重复写库也不重复留痕。
  await ownerService.ackUnchecked(token, 'q1', { action: 'acknowledge' });
  assert.equal(updates.length, 1);
  assert.equal(audits.length, 1);

  // 车主改主意要求补检：记录说明，门店可看到。
  const changed = await ownerService.ackUnchecked(token, 'q1', { action: 'request_recheck', note: '希望补查底盘' });
  assert.equal(changed.uncheckedAck.status, 'requested');
  assert.equal(changed.uncheckedAck.statusLabel, '车主要求补检未检查项目');
  assert.equal(changed.uncheckedAck.note, '希望补查底盘');
  assert.equal(updates.length, 2);
  assert.match(audits[1].text, /要求补检本次未检查的 1 项/);
  assert.match(audits[1].text, /希望补查底盘/);

  // 回执动作不合法时明确拒绝。
  await assert.rejects(() => ownerService.ackUnchecked(token, 'q1', { action: 'unknown' }), /已知悉/);
});

