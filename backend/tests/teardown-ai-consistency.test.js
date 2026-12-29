const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const {
  validateBasisHard,
  verifiedDoneChecks,
  builtinInspectionForRepair,
  isBuiltInCovered
} = require('../src/domain/teardown-basis');
const quotes = require('../src/services/quote-service');
const teardown = require('../src/services/teardown-service');
const workflow = require('../src/services/workflow-service');
const agentService = require('../src/services/agent/agent-service');
const { signConfirmation, signManualSemanticToken } = require('../src/services/agent/confirmation');
const { createCaseService } = require('../src/services/case-service');
const ownerQa = require('../src/services/owner-qa-service');
const { settlementSchema } = require('../src/schemas/order');

const AUTH = { storeId: 's1', employeeId: 'u_boss', actorName: '王老板', name: '王老板', roles: ['owner'] };
const SECRET = 'consistency-test-secret';

function baseOrder(overrides = {}) {
  return Object.assign({
    id: 'o1', storeId: 's1', plateNumber: '浙A12345', ownerName: '李先生', ownerPhone: '13800000000',
    ownerRequest: '左前刹车异响', intakeMileage: 68000, inspectState: 'doing', intakeLocked: false,
    precheckCompletedAt: new Date('2026-12-26T08:00:00Z'), precheckMode: 'quick', liftDone: true,
    qualityStatus: '', cancelledAt: null, deliveredAt: null, report: null, settlement: null,
    assignedTo: null, assignedToId: '', startedAt: null, repairCompletedAt: null,
    createdAt: new Date('2026-12-26T08:00:00Z'), updatedAt: new Date('2026-12-26T08:00:00Z'),
    vehicle: { vin: '', brand: '大众', model: '朗逸', modelYear: '', engineModel: '', chassisCode: '', displacement: '', gearbox: '' },
    store: { name: '测试汽修店', phone: '0571-88888888' },
    quotes: [], photos: [], diagnosticAuthorizations: [], teardownItems: [], teardownReports: [],
    precheckReports: [{ id: 'pr1', version: 1, publishedAt: new Date() }],
    cases: [], audits: [], intakeConfirmations: [], repairWorks: [],
    qualityChecks: {}, finalChecks: {},
    inspectionItems: [
      { id: 'ic_done', name: '刹车片厚度目测', result: 'abnormal', note: '目测剩余约3mm', handling: 'now' },
      { id: 'ic_empty', name: '路试异响复现', result: '', note: '', handling: '' }
    ]
  }, overrides);
}

function teardownItem(id, part, overrides = {}) {
  return Object.assign({
    id, orderId: 'o1', part, inspectTarget: '内部活塞与导向销磨损形态',
    reason: '异响来源疑似分泵卡滞', nonTeardownBasis: null, basisConfirmedHash: '',
    authorizationId: '', result: '', finding: '', photoId: '', photos: [], editable: true
  }, overrides);
}

// 内存事务库：同时充当 teardown-service 的 options.client 与 quote-service 的全局 prisma stub 目标。
function makeFakeDb(order) {
  const audits = [];
  const tx = {
    $queryRaw: async () => [],
    repairOrder: {
      findFirst: async () => order,
      update: async ({ data }) => { Object.assign(order, data); return order; }
    },
    repairQuote: {
      async create({ data }) {
        const { lines, ...rest } = data;
        const quote = Object.assign({}, rest, {
          createdAt: new Date(),
          lines: (lines && lines.create || []).map((row) => Object.assign({ decision: '', decisionNote: '', decisionAt: null, evidence: null }, row))
        });
        order.quotes.unshift(quote);
        return quote;
      },
      async update({ where, data }) {
        const quote = order.quotes.find((item) => item.id === where.id);
        if (quote) Object.assign(quote, data);
        return quote || { id: where.id };
      }
    },
    quoteLine: {
      async update({ where, data }) {
        for (const quote of order.quotes) {
          const line = (quote.lines || []).find((item) => item.id === where.id);
          if (line) Object.assign(line, data);
        }
        return {};
      }
    },
    diagnosticAuthorization: {
      async create({ data }) {
        const row = Object.assign({ parts: [] }, data);
        order.diagnosticAuthorizations.unshift(row);
        return row;
      }
    },
    teardownItem: {
      async create({ data }) {
        const row = Object.assign({ photos: [] }, data);
        order.teardownItems.push(row);
        return row;
      },
      async delete({ where }) {
        order.teardownItems = order.teardownItems.filter((item) => item.id !== where.id);
        return {};
      },
      async update({ where, data }) {
        const item = order.teardownItems.find((entry) => entry.id === where.id);
        if (item) Object.assign(item, data);
        return item || {};
      },
      async updateMany({ where, data }) {
        const ids = where && where.id && where.id.in ? where.id.in : [];
        let count = 0;
        order.teardownItems.forEach((item) => {
          if (!ids.length || ids.includes(item.id)) { Object.assign(item, data); count += 1; }
        });
        return { count };
      }
    },
    storePart: { findFirst: async () => null, upsert: async () => ({}) },
    settlement: {
      async upsert({ where, create, update }) {
        order.settlement = order.settlement
          ? Object.assign({}, order.settlement, update)
          : Object.assign({}, create, { id: create.id || 's1', orderId: where.orderId });
        return order.settlement;
      }
    },
    aiJudgment: { findMany: async () => [] },
    auditTrail: { async create({ data }) { audits.push(data); return data; } },
    agentDraft: { findUnique: async () => order.__draftRow || null }
  };
  const client = Object.assign({}, tx, {
    $transaction: async (callback) => callback(tx)
  });
  return { client, audits };
}

function mockGlobalPrisma(t, fakeDb, order) {
  const origTx = prisma.$transaction;
  const origFindFirst = prisma.repairOrder.findFirst;
  t.after(() => {
    prisma.$transaction = origTx;
    prisma.repairOrder.findFirst = origFindFirst;
  });
  prisma.$transaction = fakeDb.client.$transaction;
  prisma.repairOrder.findFirst = async () => order;
}

function validBasis() {
  return {
    doubt: '刹车片外侧磨损快于内侧，怀疑分泵回位不良',
    checks: [
      { status: 'done', inspectionItemId: 'ic_done', result: 'normal' },
      { status: 'not_done', reasonCode: 'inconclusive_by_method', note: '店内暂不拆检比对卡钳行程' }
    ]
  };
}

test.after(async () => {
  await prisma.$disconnect();
});

test('非拆检硬校验：套话疑点、伪造或未完成检查引用均拒绝；已做结果只认工单真实记录', () => {
  const inspectionItems = baseOrder().inspectionItems;
  assert.throws(
    () => validateBasisHard({ doubt: '进一步检查', checks: [] }, inspectionItems),
    (err) => err.code === 'NON_TEARDOWN_BASIS_INCOMPLETE'
  );
  assert.throws(
    () => validateBasisHard({ doubt: '具体疑点：卡钳行程', checks: [{ status: 'done', inspectionItemId: 'fake_id' }] }, inspectionItems),
    (err) => err.code === 'NON_TEARDOWN_CHECK_NOT_FOUND'
  );
  assert.throws(
    () => validateBasisHard({ doubt: '具体疑点：路试现象', checks: [{ status: 'done', inspectionItemId: 'ic_empty' }] }, inspectionItems),
    (err) => err.code === 'NON_TEARDOWN_CHECK_NOT_FOUND'
  );
  assert.throws(
    () => validateBasisHard({ doubt: '具体疑点：分泵', checks: [{ status: 'not_done', reasonCode: 'guess' }] }, inspectionItems),
    (err) => err.code === 'NON_TEARDOWN_REASON_INVALID'
  );
  const done = verifiedDoneChecks(validBasis(), inspectionItems);
  assert.equal(done.length, 1, '模型在 done check 上自报 result 不影响只认工单真实记录');
  assert.equal(done[0].result, 'abnormal');
  assert.match(done[0].resultLabel, /异常/);

  assert.deepEqual(builtinInspectionForRepair('更换前刹车片'), ['制动片正反面磨损形态与贴合情况']);
  assert.equal(isBuiltInCovered('左前刹车片', [{ name: '更换前刹车片', kind: 'repair' }]), true);
  assert.equal(isBuiltInCovered('前减震器', [{ name: '更换前刹车片', kind: 'repair' }]), false);
});

test('手工拆检授权软确认闭环：首次409带token→带token重发成功写basisConfirmedHash→同依据不重复弹，0元免确认金额照走授权', async (t) => {
  // 仅列未做原因、未关联已做不拆检检查记录的部位，才需要触发软确认
  const pendingOnlyBasis = {
    doubt: '外侧刹车片偏磨，本店暂不能进一步无损量化分泵卡滞',
    checks: [{ status: 'not_done', reasonCode: 'inconclusive_by_method', note: '技师私有备注不外发' }]
  };
  const order = baseOrder({
    teardownItems: [teardownItem('ti1', '前刹车分泵', { nonTeardownBasis: pendingOnlyBasis })]
  });
  const fakeDb = makeFakeDb(order);
  const opts = { client: fakeDb.client, secret: SECRET };

  let token = '';
  await assert.rejects(
    () => teardown.createAuthorization('o1', {
      amount: 0, feeTerms: '本次免费拆检，不收取拆检费用', risks: '拆装可能损坏卡钳防尘套',
      itemIds: ['ti1'], confirmChannel: 'pending'
    }, AUTH, opts),
    (err) => {
      assert.equal(err.status || err.statusCode, 409);
      assert.equal(err.code, 'SOFT_BASIS_CONFIRM_REQUIRED');
      assert.ok(err.data && err.data.token);
      token = err.data.token;
      return true;
    }
  );
  assert.equal(order.diagnosticAuthorizations.length, 0, '软确认未通过前不落授权单');

  // 错 DTO 或错 token 不放行
  await assert.rejects(
    () => teardown.createAuthorization('o1', {
      amount: 10000, feeTerms: '本次免费拆检，不收取拆检费用', risks: '拆装可能损坏卡钳防尘套',
      itemIds: ['ti1'], confirmChannel: 'pending', semanticToken: token
    }, AUTH, opts),
    (err) => err.code === 'SOFT_BASIS_TOKEN_INVALID' || err.code === 'SOFT_BASIS_CONFIRM_REQUIRED'
  );

  const view = await teardown.createAuthorization('o1', {
    amount: 0, feeTerms: '本次免费拆检，不收取拆检费用', risks: '拆装可能损坏卡钳防尘套',
    itemIds: ['ti1'], confirmChannel: 'pending', semanticToken: token
  }, AUTH, opts);
  assert.equal(order.diagnosticAuthorizations.length, 1);
  assert.equal(order.diagnosticAuthorizations[0].amountCents, 0, '支持0元免费拆检授权');
  assert.ok(order.teardownItems[0].basisConfirmedHash, '软确认通过后写入basisConfirmedHash');
  assert.equal(order.teardownItems[0].authorizationId, order.diagnosticAuthorizations[0].id);
  assert.ok(view);

  // 解绑后同 basis 再次发起授权不再重复弹软确认
  order.teardownItems[0].authorizationId = '';
  await teardown.createAuthorization('o1', {
    amount: 0, feeTerms: '本次免费拆检，不收取拆检费用', risks: '拆装可能损坏卡钳防尘套',
    itemIds: ['ti1'], confirmChannel: 'pending'
  }, AUTH, opts);
  assert.equal(order.diagnosticAuthorizations.length, 2, '同 basis 已确认过，不重复弹软门');

  // 硬参数错误（缺费用约定）优先于软提醒直接报参数错
  order.teardownItems.push(teardownItem('ti_free2', '后刹车分泵', { nonTeardownBasis: pendingOnlyBasis }));
  await assert.rejects(
    () => teardown.createAuthorization('o1', { amount: 0, feeTerms: '', risks: '风险说明', itemIds: ['ti_free2'] }, AUTH, opts),
    (err) => err.code !== 'SOFT_BASIS_CONFIRM_REQUIRED'
  );
});

test('saveAndIssue→软确认→快照锁定防篡改/防抢绑→报价重发作废旧单→车主同意只绑快照部位', async (t) => {
  const order = baseOrder({
    teardownItems: [
      teardownItem('ti1', '前刹车分泵'),
      teardownItem('ti2', '后刹车分泵')
    ]
  });
  const fakeDb = makeFakeDb(order);
  mockGlobalPrisma(t, fakeDb, order);

  const quotePayload = () => ({
    kind: 'main',
    lines: [
      {
        kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 20000,
        feeTerms: '拆检费200元，维修时抵扣，未查出问题免收', itemIds: ['ti1'],
        risks: '拆装可能导致导向销防尘套破损', evidence: { photoId: '', note: '' }
      },
      { kind: 'repair', name: '更换前刹车片', qty: 1, price: 38000, supplyType: 'service', evidence: { photoId: '', note: '' } }
    ]
  });

  // 未关联已做不拆检检查的部位发出报价前触发软确认
  let token = '';
  await assert.rejects(
    () => quotes.saveAndIssue('o1', quotePayload(), AUTH, { secret: SECRET }),
    (err) => {
      assert.equal(err.code, 'SOFT_BASIS_CONFIRM_REQUIRED');
      token = err.data && err.data.token;
      assert.ok(token);
      return true;
    }
  );
  assert.equal(order.quotes.length, 0);

  // 草稿版本冲突拦截
  order.__draftRow = { revision: 3 };
  await assert.rejects(
    () => quotes.saveAndIssue('o1', quotePayload(), AUTH, { secret: SECRET, expectedDraftRevision: 2, semanticToken: token }),
    (err) => err.code === 'DRAFT_REVISION_CONFLICT'
  );

  // 带手工软确认 token 重发成功
  await quotes.saveAndIssue('o1', quotePayload(), AUTH, { secret: SECRET, semanticToken: token });
  assert.equal(order.quotes.length, 1);
  const q1 = order.quotes[0];
  const inspectionLine = q1.lines.find((line) => line.kind === 'inspection');
  assert.deepEqual(inspectionLine.proposedScopeSnapshot.items.map((item) => item.itemId), ['ti1']);
  assert.equal(inspectionLine.proposedScopeSnapshot.risks, '拆装可能导致导向销防尘套破损');
  assert.ok(inspectionLine.evidenceNote && inspectionLine.evidenceNote.length > 0, '服务端生成范围说明 evidenceNote');
  assert.ok(order.teardownItems[0].basisConfirmedHash, '报价软确认后写入 basisConfirmedHash');

  // 快照锁定期内：禁止删除/改名部位，也禁止对该部位绕开发报价单独发起授权
  await assert.rejects(
    () => teardown.saveItems('o1', { items: [], removeIds: ['ti1'] }, AUTH, { client: fakeDb.client }),
    (err) => err.code === 'SNAPSHOT_ITEM_LOCKED'
  );
  await assert.rejects(
    () => teardown.saveItems('o1', {
      items: [{ id: 'ti1', part: '前刹车总泵', reason: '改理由', inspectTarget: '改目标', nonTeardownBasis: validBasis() }]
    }, AUTH, { client: fakeDb.client }),
    (err) => err.code === 'SNAPSHOT_ITEM_LOCKED'
  );
  await assert.rejects(
    () => teardown.createAuthorization('o1', {
      amount: 20000, feeTerms: '拆检费200元', risks: '拆检风险', itemIds: ['ti1'], confirmChannel: 'pending'
    }, AUTH, { client: fakeDb.client, semanticGrant: undefined }),
    (err) => err.code === 'SNAPSHOT_ITEM_LOCKED'
  );

  // 报价发出后新增的部位不在快照中；同 kind 重发把旧单置 void
  order.teardownItems.push(teardownItem('ti3', '前轮轴承'));
  await quotes.saveAndIssue('o1', quotePayload(), AUTH, { client: fakeDb.client, secret: SECRET, semanticGrant: undefined, forceWithoutPrecheck: true });
  assert.equal(q1.status, 'void', '同类型重发后旧待确认报价作废');
  const activeQuote = order.quotes.find((quote) => quote.status === 'sent');
  assert.ok(activeQuote);
  const activeInspection = activeQuote.lines.find((line) => line.kind === 'inspection');

  // 车主同意拆检费：只绑定快照中的 ti1，ti2/ti3 均不并入
  await quotes.confirmQuoteById('o1', activeQuote.id, { storeId: 's1', name: '李先生' }, {
    channel: 'owner_link',
    decisions: [
      { lineId: activeInspection.id, decision: 'agree' },
      ...activeQuote.lines.filter((line) => line.kind !== 'inspection').map((line) => ({ lineId: line.id, decision: 'agree' }))
    ]
  });
  const byId = Object.fromEntries(order.teardownItems.map((item) => [item.id, item]));
  assert.ok(byId.ti1.authorizationId, '快照内部位绑定授权');
  assert.equal(byId.ti2.authorizationId, '', '未列入快照的存量部位不自动并入');
  assert.equal(byId.ti3.authorizationId, '', '报价后新增部位不自动并入旧授权');
  const createdAuth = order.diagnosticAuthorizations.find((auth) => auth.id === byId.ti1.authorizationId);
  assert.equal(createdAuth.risks, '拆装可能导致导向销防尘套破损');
});

test('confirmAgentTool 真实链路：店员确认卡 token 换 semanticGrant 直通软门，且同一 token 重放被拒', async (t) => {
  const order = baseOrder({
    teardownItems: [teardownItem('ti_agent', '前刹车分泵', { nonTeardownBasis: validBasis() })]
  });
  const fakeDb = makeFakeDb(order);
  // confirmAgentTool 内部 services.db 使用传入的 options.db
  const args = {
    amountYuan: 200, feeTerms: '拆检费200元，维修抵扣', risks: '可能损伤防尘套',
    itemIds: ['ti_agent'], confirmChannel: 'pending'
  };
  const token = signConfirmation({ orderId: 'o1', storeId: 's1', tool: 'create_teardown_authorization', args }, { secret: SECRET });
  const confirmOpts = {
    db: fakeDb.client,
    confirmSecret: SECRET,
    services: {
      orderService: { loadOrder: async () => order },
      precheckReports: { publish: async () => ({}) }
    }
  };

  const result = await agentService.confirmAgentTool(AUTH, { orderId: 'o1', token }, confirmOpts);
  assert.equal(result.ok, true, `确认后应执行成功，实际报错：${result.error || ''}`);
  assert.equal(order.diagnosticAuthorizations.length, 1);
  assert.equal(order.diagnosticAuthorizations[0].amountCents, 20000);
  assert.equal(order.teardownItems[0].authorizationId, order.diagnosticAuthorizations[0].id);

  await assert.rejects(
    () => agentService.confirmAgentTool(AUTH, { orderId: 'o1', token }, confirmOpts),
    (err) => Number(err.status || err.statusCode) === 409
  );
  assert.equal(order.diagnosticAuthorizations.length, 1, '重放失败不产生第二张授权');
});

test('0 元 diagnosis_only 结算免 paymentMethod 与放弃维修复原说明，自动记录免费说明', async (t) => {
  const order = baseOrder({
    diagnosticAuthorizations: [{
      id: 'da_free', orderId: 'o1', kind: 'disassembly', status: 'confirmed', amountCents: 0,
      feeTerms: '本次免费拆检', confirmChannel: 'owner_link', confirmedAt: new Date()
    }]
  });
  const fakeDb = makeFakeDb(order);
  mockGlobalPrisma(t, fakeDb, order);

  const payload = settlementSchema.parse({ kind: 'diagnosis_only', diagnosticAuthorizationId: 'da_free', paid: 0 });
  await workflow.settle('o1', payload, AUTH);
  assert.ok(order.settlement);
  assert.equal(order.settlement.dueCents, 0);
  assert.equal(order.settlement.paymentMethod, 'other');
  assert.match(order.settlement.note, /免费拆检/);
  assert.equal(order.settlement.status, 'settled');
});

test('案例草稿 ownerqa 读取清理：非 manual 段落不进草稿视图，manual 段落保留并提示复核；已发布案例不动', async (t) => {
  const order = baseOrder();
  const mkCase = (id, status, source) => ({
    id, orderId: 'o1', storeId: 's1', status, title: '刹车异响案例', order, summaryVersion: 3,
    sections: [
      { sectionKey: 'symptom', title: '故障现象', body: '左前异响', source: 'generated', sortOrder: 1 },
      { sectionKey: 'ownerqa', title: '车主关心的问题', body: source === 'manual' ? '店员手动整理的常见问题' : '报价存在不合理项（旧误判）', source, sortOrder: 5 }
    ]
  });
  const genDraftView = await createCaseService({
    publicCase: { findFirst: async () => mkCase('c_gen', 'draft', 'generated') }
  }).getCase('c_gen', 's1');
  assert.equal(genDraftView.sections.filter((section) => section.key === 'ownerqa').length, 0, '草稿中的自动 ownerqa 段被屏蔽');

  const manualDraftView = await createCaseService({
    publicCase: { findFirst: async () => mkCase('c_man', 'draft', 'manual') }
  }).getCase('c_man', 's1');
  const manualQa = manualDraftView.sections.filter((section) => section.key === 'ownerqa');
  assert.equal(manualQa.length, 1);
  assert.equal(manualQa[0].source, 'manual');
  assert.ok((manualDraftView.completenessTips || []).some((tip) => tip.includes('复核')), 'manual ownerqa 带公开前复核提示');

  const pubView = await createCaseService({
    publicCase: { findFirst: async () => mkCase('c_pub', 'published', 'generated') }
  }).getCase('c_pub', 's1');
  assert.equal(pubView.sections.filter((section) => section.key === 'ownerqa').length, 1, '已发布历史案例保持原样不裁剪');
});

test('车主问答事实与规则纠偏：待确认不误标违规、未绑部位不再叫“未发起授权”、拒绝报价不算拆检、历史按范围哈希筛选、换件自带工序与答案脱敏去重', () => {
  const baseInput = {
    id: 'o1', storeId: 's1', ownerRequest: '刹车异响', intakeMileage: 60000,
    vehicle: { brand: '大众', model: '朗逸' },
    inspectionItems: baseOrder().inspectionItems,
    diagnosticAuthorizations: [],
    teardownItems: [
      teardownItem('ti_unbound', '前刹车分泵', { authorizationId: '', nonTeardownBasis: validBasis(), reason: '门店怀疑分泵卡滞' })
    ],
    quotes: [{
      id: 'q_rej', kind: 'main', status: 'rejected', version: 1, diagnosticAuthorizationId: '',
      lines: [{ id: 'l_old', kind: 'inspection', name: '深度诊断/拆检费', qty: 1, priceCents: 20000, decision: 'reject' }]
    }],
    ownerQuestions: []
  };
  const facts0 = ownerQa.buildFacts(baseInput);
  baseInput.ownerQuestions = [
    { id: 'h1', question: '这个报价合理吗？', answer: '上一轮回答', status: 'answered', facts: facts0, askedAt: new Date('2026-12-26T09:00:00Z') },
    { id: 'h2', question: '别的问题', answer: '别的回答', status: 'answered', facts: { quotes: [{ id: 'q_other', status: 'sent', version: 99, lines: [] }] }, askedAt: new Date('2026-12-26T10:00:00Z') },
    { id: 'h3', question: '未答问题', answer: '', status: 'pending', facts: facts0, askedAt: new Date('2026-12-26T11:00:00Z') }
  ];

  const facts = ownerQa.buildFacts(baseInput);
  assert.equal(facts.teardownItems.length, 0, '不在有效报价/授权里的孤儿未绑部位不喂给车主问答作为当前拆检事项');

  // 同一未绑部位若被有效 sent 报价快照明确列明，则作为待确认范围展示且不标“未发起授权”
  const withScope = Object.assign({}, baseInput, {
    quotes: [{
      id: 'q_scope', kind: 'main', status: 'sent', version: 1, diagnosticAuthorizationId: '',
      lines: [{ id: 'l_s', kind: 'inspection', name: '拆检费', qty: 1, priceCents: 20000, decision: 'pending',
        proposedScopeSnapshot: { items: [{ itemId: 'ti_unbound', part: '前刹车分泵' }] } }]
    }]
  });
  const scopedFacts = ownerQa.buildFacts(withScope);
  const unboundItem = scopedFacts.teardownItems.find((item) => item.part === '前刹车分泵');
  assert.ok(unboundItem.authorizationStatusLabel.includes('尚未授权'));
  assert.doesNotMatch(unboundItem.authorizationStatusLabel, /未发起授权/);
  assert.ok(unboundItem.reasonNatureLabel && unboundItem.reasonNatureLabel.length > 0);
  assert.equal(unboundItem.verifiedNonTeardownChecks.length, 1);

  // rejected 报价带 inspection 行不触发拆检快捷问题
  const quickRejected = ownerQa.quickQuestionsFor(baseInput);
  assert.ok(!quickRejected.some((q) => q.includes('拆检范围和费用')));

  const history = ownerQa.selectHistoryMessages(baseInput, facts, 4);
  assert.equal(history.length, 2, '只带同 scopeHash 且已回答的历史，不含 pending 或其他 scope');
  assert.equal(history[0].content, '这个报价合理吗？');

  // 换件自带工序：车主同意后不再重复拆检收费，未同意前不借维修名义拆
  const withRepair = Object.assign({}, baseInput, {
    teardownItems: [teardownItem('ti_pad', '左前刹车片', { authorizationId: '', nonTeardownBasis: validBasis() })],
    quotes: [{
      id: 'q_sent', kind: 'main', status: 'sent', version: 2, diagnosticAuthorizationId: '',
      lines: [
        { id: 'l_r', kind: 'repair', name: '更换前刹车片', qty: 1, priceCents: 38000, decision: 'pending' },
        { id: 'l_i', kind: 'inspection', name: '深度诊断/拆检费', qty: 1, priceCents: 20000, decision: 'pending', feeTerms: '200元' }
      ]
    }]
  });
  const factsSent = ownerQa.buildFacts(withRepair);
  assert.match(factsSent.teardownItems[0].builtinRoutineInspectionLabel, /未同意前不能借维修名义拆检/);
  const rules = ownerQa.buildSystemRules(factsSent);
  assert.match(rules, /同意报价/);
  assert.match(rules, /换件自带常规拆装检查规则/);
  assert.doesNotMatch(rules, /feeTerms|proposedScopeSnapshot|inspectTarget/);

  // 车主同意后识别为已被维修自带常规检查覆盖
  withRepair.quotes[0].lines[0].decision = 'agree';
  withRepair.quotes[0].status = 'confirmed';
  const factsConfirmed = ownerQa.buildFacts(withRepair);
  assert.match(factsConfirmed.teardownItems[0].builtinRoutineInspectionLabel, /不应再作为收费拆检重复收取/);
  assert.equal(isBuiltInCovered('前刹车分泵', [{ name: '更换前刹车片', kind: 'repair' }]), false, '分泵内部拆检不属于换刹车片自带工序');

  // 答案脱敏与重复行去重
  const cleaned = ownerQa.parseAnswer(JSON.stringify({ answer: '根据 feeTerms 约定，这项 inspection 待确认。\n根据 feeTerms 约定，这项 inspection 待确认。\n拆检部位建议参考 proposedScopeSnapshot 范围。' })).answer;
  assert.doesNotMatch(cleaned, /feeTerms|proposedScopeSnapshot/);
  assert.equal(cleaned.split('待确认').length - 1, 1, '重复整行只保留一次');
});
