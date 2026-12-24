const test = require('node:test');
const assert = require('node:assert/strict');
const diagnostic = require('../src/domain/diagnostic-authorization');
const quotes = require('../src/services/quote-service');
const ownerService = require('../src/services/owner-service');
const ownerAccess = require('../src/services/owner-access-service');
const workflow = require('../src/services/workflow-service');
const prisma = require('../src/lib/prisma');

function inspectionLine(overrides = {}) {
  return {
    id: 'line_da', kind: 'inspection', name: '深度诊断/拆检费', qty: 1,
    priceCents: 10000, feeTerms: '后续抵扣维修费', decision: 'agree', ...overrides
  };
}

function authorization(overrides = {}) {
  return {
    id: 'da1', orderId: 'o1', kind: 'deep_diagnosis', amountCents: 10000,
    feeTerms: '后续抵扣维修费', status: 'confirmed', confirmChannel: 'owner_link',
    confirmedByName: '车主本人（专属链接）', scopeReason: '检查漏电原因', risks: '拆装内饰板可能产生卡扣损耗',
    createdByName: '陈师傅', ...overrides
  };
}

test('首次主报价未传授权时可直接发出；传了授权则必须有效、匹配且同单', () => {
  const order = { id: 'o1', diagnosticAuthorizations: [] };
  const lines = [{ kind: 'inspection', price: 10000, feeTerms: '后续抵扣维修费' }];
  assert.equal(quotes.resolveInspectionAuthorization(order, lines, ''), null);
  assert.equal(quotes.resolveInspectionAuthorization(order, lines, undefined), null);

  const confirmed = authorization();
  assert.equal(quotes.resolveInspectionAuthorization(
    { diagnosticAuthorizations: [confirmed] }, lines, 'da1'
  ).id, 'da1');
  assert.throws(() => quotes.resolveInspectionAuthorization(order, lines, 'da_missing'), /不存在或不属于本单/);
  assert.throws(() => quotes.resolveInspectionAuthorization(
    { diagnosticAuthorizations: [authorization({ status: 'pending', confirmChannel: 'pending', confirmedAt: null })] },
    lines, 'da1'
  ), /尚未经车主确认/);
  assert.throws(() => quotes.resolveInspectionAuthorization(
    { diagnosticAuthorizations: [confirmed] }, [{ ...lines[0], price: 12000 }], 'da1'
  ), /金额一致/);
  assert.throws(() => quotes.resolveInspectionAuthorization(
    { diagnosticAuthorizations: [confirmed] }, [{ ...lines[0], feeTerms: '不修也要付' }], 'da1'
  ), /条款必须与车主事前确认/);
});

test('匹配的有效事前授权不要求在报价中重复确认；无授权、待确认或不匹配时改选不做会被拦下', () => {
  const quote = {
    id: 'q1', kind: 'main', diagnosticAuthorizationId: 'da1',
    lines: [inspectionLine({ decision: '' })]
  };
  const decisions = quotes.normalizeDecisions(quote, [{ lineId: 'line_da', decision: 'defer' }]);
  const order = { diagnosticAuthorizations: [authorization()] };
  assert.doesNotThrow(() => quotes.assertCanConfirmDecisions(quote, decisions, order));
  assert.throws(() => quotes.assertCanConfirmDecisions(quote, decisions, { diagnosticAuthorizations: [] }), /诊断\/拆检费未同意/);
  assert.throws(() => quotes.assertCanConfirmDecisions(quote, decisions, {
    diagnosticAuthorizations: [authorization({ status: 'pending' })]
  }), /诊断\/拆检费未同意/);
  assert.throws(() => quotes.assertCanConfirmDecisions(quote, decisions, {
    diagnosticAuthorizations: [authorization({ amountCents: 12000 })]
  }), /诊断\/拆检费未同意/);

  const withoutLink = { ...quote, diagnosticAuthorizationId: '' };
  assert.throws(() => quotes.assertCanConfirmDecisions(withoutLink, decisions, order), /诊断\/拆检费未同意/);
});

test('车主可同意诊断费并暂缓/拒绝全部维修项目，也可改选暂缓/不做诊断费但整单至少同意一项', () => {
  const quote = {
    kind: 'main',
    lines: [inspectionLine(), { id: 'repair1', kind: 'repair', name: '维修项目', qty: 1, priceCents: 20000 }]
  };
  const decisions = new Map([
    ['line_da', { decision: 'agree' }],
    ['repair1', { decision: 'defer' }]
  ]);
  const order = { diagnosticAuthorizations: [] };
  assert.doesNotThrow(() => quotes.assertCanConfirmDecisions(quote, decisions, order));

  // 诊断费同意后又反悔：可改选暂缓或不做；只要还有同意的维修项目即可继续。
  decisions.set('repair1', { decision: 'agree' });
  decisions.set('line_da', { decision: 'defer' });
  assert.doesNotThrow(() => quotes.assertCanConfirmDecisions(quote, decisions, order));
  decisions.set('line_da', { decision: 'reject' });
  assert.doesNotThrow(() => quotes.assertCanConfirmDecisions(quote, decisions, order));

  // 整单没有任何同意项时，应走“不接受本次报价”。
  decisions.set('repair1', { decision: 'reject' });
  decisions.set('line_da', { decision: 'defer' });
  assert.throws(() => quotes.assertCanConfirmDecisions(quote, decisions, order), /请至少同意一个项目/);

  const inspectionOnly = { kind: 'main', lines: [inspectionLine()] };
  const rejectInspection = new Map([['line_da', { decision: 'reject' }]]);
  assert.throws(() => quotes.assertCanConfirmDecisions(inspectionOnly, rejectInspection, order), /只有诊断\/拆检费|诊断\/拆检费未同意/);

  const repairOnly = { lines: [{ id: 'r1', kind: 'repair' }] };
  assert.throws(() => quotes.assertCanConfirmDecisions(repairOnly, new Map([['r1', { decision: 'reject' }]]), order), /至少同意一个施工项目/);
  assert.throws(() => quotes.normalizeDecisions(quote, [
    { lineId: 'line_da', decision: 'agree' }
  ]), /还有报价项目未选择/);
});

test('车主确认入口缺少 decisions 直接拒绝，不进入整单同意兼容分支', async () => {
  await assert.rejects(() => quotes.confirmQuoteById('o1', 'q1', { storeId: 's1', name: '车主' }, {
    channel: 'owner_link', decisions: undefined
  }), (error) => error.status === 400 && /逐项确认/.test(error.message));
});

test('已确认增项存在时仍可发起新的增项；质检通过后仍禁止；拒绝后的增项仍允许重发', async (t) => {
  const originalTransaction = prisma.$transaction;
  const originalFindFirst = prisma.repairOrder.findFirst;
  t.after(() => { prisma.$transaction = originalTransaction; prisma.repairOrder.findFirst = originalFindFirst; });
  const order = {
    id: 'o1', storeId: 's1', cancelledAt: null, deliveredAt: null, report: null,
    precheckCompletedAt: new Date(), qualityStatus: 'repairing', quotes: [{
      id: 'q_main', kind: 'main', version: 1, status: 'confirmed', issuedAt: new Date()
    }, {
      id: 'q_sup', kind: 'supplement', version: 1, status: 'confirmed', issuedAt: new Date()
    }], photos: [], inspectionItems: []
  };
  prisma.repairOrder.findFirst = async () => order;
  prisma.$transaction = async (callback) => callback({ $queryRaw: async () => [], repairOrder: prisma.repairOrder });
  const payload = { kind: 'supplement', changeReason: '新的原因', lines: [{ kind: 'repair', name: '追加项目', qty: 1, price: 10000, supplyType: 'service', evidence: { photoId: 'p1', note: '依据' } }] };
  // 允许多次增项：不再被「已有车主确认的增项」拦下，继续走到后面的证据校验（照片不存在）。
  await assert.rejects(() => quotes.saveAndIssue('o1', payload, { storeId: 's1' }),
    (error) => !/已有车主确认的增项报价/.test(error.message));
  // 旧的已确认增项被更新的「暂不处理」版本遮蔽时，同样允许再发一版。
  order.quotes.push({ id: 'q_sup_v2', kind: 'supplement', version: 2, status: 'rejected', issuedAt: new Date() });
  await assert.rejects(() => quotes.saveAndIssue('o1', payload, { storeId: 's1' }),
    (error) => !/已有车主确认的增项报价/.test(error.message));
  // 竣工检验已通过仍禁止发起增项（防止完工后再加钱）。
  order.qualityStatus = 'passed';
  await assert.rejects(() => quotes.saveAndIssue('o1', payload, { storeId: 's1' }), /竣工检验已通过/);
  order.quotes = order.quotes.filter((quote) => quote.kind !== 'supplement');
  order.quotes.push({ id: 'q_sup', kind: 'supplement', version: 1, status: 'rejected', issuedAt: new Date() });
  order.qualityStatus = 'repairing';
  // 只有拒绝历史时同样不被拦；后续证据校验继续生效。
  await assert.rejects(() => quotes.saveAndIssue('o1', payload, { storeId: 's1' }), /照片|依据|不存在/);
});

test('报价内诊断费只有在已确认且车主同意时才能作为仅诊断结算依据', () => {
  const confirmedQuote = {
    id: 'q1', kind: 'main', status: 'confirmed', version: 1, confirmedAt: new Date('2026-12-09T01:00:00Z'),
    lines: [inspectionLine()]
  };
  const order = { quotes: [confirmedQuote], diagnosticAuthorizations: [] };
  const basis = diagnostic.diagnosisFeeBasis(order);
  assert.equal(basis.source, 'quote');
  assert.equal(basis.amountCents, 10000);
  assert.equal(basis.line.id, 'line_da');

  const deferred = {
    ...confirmedQuote,
    lines: [inspectionLine({ decision: 'defer' })]
  };
  assert.equal(diagnostic.diagnosisFeeBasis({ quotes: [deferred], diagnosticAuthorizations: [] }).error,
    '没有已确认的诊断/拆检费；请先取得车主确认，不能结算未确认费用');

  const sent = { ...confirmedQuote, status: 'sent' };
  assert.ok(diagnostic.diagnosisFeeBasis({ quotes: [sent], diagnosticAuthorizations: [] }).error);
  assert.ok(diagnostic.diagnosisFeeBasis({ quotes: [], diagnosticAuthorizations: [authorization({ status: 'pending' })] }).error);
});

test('仅诊断结算可明确绑定报价和行，多版本时不自动改选', () => {
  const q1 = { id: 'q1', kind: 'main', status: 'confirmed', version: 1, lines: [inspectionLine({ priceCents: 10000 })] };
  const q2 = { id: 'q2', kind: 'main', status: 'confirmed', version: 2, lines: [inspectionLine({ id: 'line2', priceCents: 20000 })] };
  const order = { quotes: [q1, q2], diagnosticAuthorizations: [] };
  const first = diagnostic.diagnosisFeeBasis(order, '', 'q1', 'line_da');
  assert.equal(first.source, 'quote');
  assert.equal(first.amountCents, 10000);
  assert.equal(diagnostic.diagnosisFeeBasis(order, '', 'q1', 'line2').error, '所选报价中的诊断/拆检费未确认或不属于本单');
  q1.lines[0].decision = 'defer';
  assert.ok(diagnostic.diagnosisFeeBasis(order, '', 'q1', 'line_da').error);
});

test('仅诊断结算选择授权时校验状态，多笔授权不擅自挑一笔', () => {
  const one = authorization();
  const pending = authorization({ status: 'pending', confirmChannel: 'pending' });
  assert.equal(diagnostic.diagnosisFeeBasis({ diagnosticAuthorizations: [one] }, 'da1').amountCents, 10000);
  assert.match(diagnostic.diagnosisFeeBasis({ diagnosticAuthorizations: [pending] }, 'da1').error, /已确认/);
  const second = authorization({ id: 'da2', amountCents: 20000 });
  assert.match(diagnostic.diagnosisFeeBasis({ diagnosticAuthorizations: [one, second] }).error, /请选择/);
  assert.equal(diagnostic.diagnosisFeeBasis({ diagnosticAuthorizations: [one, second] }, 'da2').amountCents, 20000);
});

test('历史 face 记录只标注待核，新渠道文案不虚构车主小程序操作', () => {
  assert.equal(diagnostic.authorizationChannelLabel(authorization({
    confirmChannel: 'face', confirmedByName: '车主本人'
  })), '历史线下代录/原始记录待核');
  assert.equal(diagnostic.authorizationChannelLabel(authorization({
    confirmChannel: 'staff_recorded', confirmedByName: '陈师傅'
  })), '店员已核对线下确认');
  assert.equal(diagnostic.authorizationChannelLabel(authorization({
    status: 'pending', confirmChannel: 'pending', confirmedByName: ''
  })), '待车主阅读确认');
  const view = diagnostic.authorizationView(authorization({ confirmChannel: 'face' }));
  assert.equal(view.historical, true);
  assert.match(view.historyLabel, /历史线下/);
});

test('diagnosis token 绑定具体告知，路径、verify 与 scope 隔离正确', async () => {
  const link = ownerAccess.createOwnerToken({ id: 'o1', storeId: 's1' }, 'diagnosis', '', 'da1');
  const payload = ownerAccess.verifyOwnerToken(link.token);
  assert.equal(payload.scope, 'diagnosis');
  assert.equal(payload.authorizationId, 'da1');
  assert.match(link.path, /^\/pages\/owner\/diagnosis\/index\?token=/);
  const order = {
    id: 'o1', storeId: 's1', plateNumber: '浙A12345', vehicle: { brand: '大众', model: '朗逸' },
    store: { name: '测试店', phone: '0571-88888888' }, deliveredAt: null, cancelledAt: null,
    diagnosticAuthorizations: [authorization()]
  };
  const facts = ownerService.diagnosisFacts(order, 'da1');
  assert.equal(facts.canConfirm, false);
  assert.equal(facts.authorization.scopeReason, '检查漏电原因');
  assert.equal(facts.authorization.risks, '拆装内饰板可能产生卡扣损耗');
  assert.equal(JSON.stringify(facts).includes('createdById'), false);
  await assert.rejects(() => ownerService.getQuote(link.token, 'q1'), (error) => error.status === 403);
});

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

function diagnosisOrder(authRecord) {
  return {
    id: 'o1', storeId: 's1', plateNumber: '浙A12345', vehicle: { brand: '大众', model: '朗逸', vin: 'VIN1' },
    store: { name: '测试店' }, quotes: [], photos: [], inspectionItems: [], intakeConfirmations: [],
    diagnosticAuthorizations: authRecord ? [authRecord] : [], repairWorks: [], cases: [], audits: [],
    settlement: null, report: null, deliveredAt: null, cancelledAt: null, startedAt: null,
    repairCompletedAt: null, qualityStatus: '', precheckCompletedAt: new Date(), createdAt: new Date(),
    updatedAt: new Date()
  };
}

test('车主链接确认写 owner_link、专属链接名称、时间和审计；重复提交被拒绝且不重复审计', async (t) => {
  const record = authorization({ status: 'pending', confirmChannel: 'pending', confirmedByName: '', confirmedAt: null });
  const order = diagnosisOrder(record);
  const audits = [];
  mockOrderPersistence(t, order);
  const tx = {
    $queryRaw: async () => [],
    repairOrder: prisma.repairOrder,
    diagnosticAuthorization: {
      async updateMany({ where, data }) {
        assert.equal(where.id, 'da1');
        assert.equal(where.status, 'pending');
        if (record.status !== 'pending') return { count: 0 };
        Object.assign(record, data);
        return { count: 1 };
      }
    },
    auditTrail: { async create({ data }) { audits.push(data); return data; } }
  };
  prisma.$transaction = async (callback) => callback(tx);
  const token = ownerAccess.createOwnerToken(order, 'diagnosis', '', 'da1').token;

  const confirmed = await ownerService.confirmDiagnosis(token, { confirmed: true });
  assert.equal(confirmed.authorization.status, 'confirmed');
  assert.equal(record.confirmChannel, 'owner_link');
  assert.equal(record.confirmedByName, '车主本人（专属链接）');
  assert.ok(record.confirmedAt instanceof Date);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].channel, 'owner_link');
  assert.match(audits[0].text, /车主通过专属链接阅读并明确勾选/);

  await assert.rejects(() => ownerService.confirmDiagnosis(token, { confirmed: true }), /已确认/);
  assert.equal(audits.length, 1);
  await assert.rejects(() => ownerService.confirmDiagnosis(token, { confirmed: false }), /明确勾选/);
});

test('店员代录忽略误导性车主姓名，保存实际操作人、staff_recorded 和如实审计', async (t) => {
  const order = diagnosisOrder(null);
  const created = [];
  const audits = [];
  mockOrderPersistence(t, order);
  const tx = {
    $queryRaw: async () => [],
    repairOrder: prisma.repairOrder,
    diagnosticAuthorization: {
      async create({ data }) {
        const record = { ...data };
        created.push(record);
        order.diagnosticAuthorizations.unshift(record);
        return record;
      }
    },
    auditTrail: { async create({ data }) { audits.push(data); return data; } }
  };
  prisma.$transaction = async (callback) => callback(tx);
  const auth = { storeId: 's1', employeeId: 'u_chen', actorName: '陈师傅', name: '陈师傅' };

  await workflow.authorizeDiagnostic('o1', {
    kind: 'deep_diagnosis', amount: 10000, feeTerms: '后续抵扣维修费',
    scopeReason: '检查间歇性漏电', risks: '需拆装部分内饰板',
    confirmChannel: 'face', confirmedByName: '车主本人'
  }, auth);

  assert.equal(created.length, 1);
  assert.equal(created[0].status, 'confirmed');
  assert.equal(created[0].confirmChannel, 'staff_recorded');
  assert.equal(created[0].confirmedByName, '陈师傅');
  assert.equal(created[0].createdById, 'u_chen');
  assert.equal(created[0].createdByName, '陈师傅');
  assert.equal(audits[0].channel, 'merchant_proxy');
  assert.match(audits[0].text, /店员陈师傅已核对线下确认/);
  assert.match(audits[0].text, /非车主小程序操作/);
  assert.doesNotMatch(audits[0].text, /车主通过专属链接/);

  // 拆检升格为正式环节后，通用告知入口不再接受拆检：授权必须绑定拆检清单，只能在拆检环节发起。
  await assert.rejects(() => workflow.authorizeDiagnostic('o1', {
    kind: 'disassembly', amount: 20000, feeTerms: '不修也要付',
    scopeReason: '拆解刹车分泵检查', risks: '', confirmChannel: 'pending'
  }, auth), (error) => error.code === 'TEARDOWN_AUTHORIZATION_SCOPE');
  assert.equal(created.length, 1, '拆检授权不会经通用入口落库');
});
