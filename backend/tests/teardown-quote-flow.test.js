const test = require('node:test');
const assert = require('node:assert/strict');
const workflow = require('../src/domain/workflow');
const quotes = require('../src/services/quote-service');
const teardownDomain = require('../src/domain/teardown');
const ownerService = require('../src/services/owner-service');
const prisma = require('../src/lib/prisma');

function inspectionLine(overrides = {}) {
  return {
    id: 'l_da', kind: 'inspection', name: '深度诊断/拆检费', qty: 1,
    priceCents: 20000, feeTerms: '拆检费 200 元，维修时抵扣', decision: '', ...overrides
  };
}

function repairLine(id, name, overrides = {}) {
  return { id, kind: 'repair', name, qty: 1, priceCents: 30000, decision: '', ...overrides };
}

function disassembly(overrides = {}) {
  return {
    id: 'da_q', orderId: 'o1', kind: 'disassembly', amountCents: 20000,
    feeTerms: '拆检费 200 元，维修时抵扣', status: 'confirmed', confirmChannel: 'owner_link',
    confirmedAt: new Date(), confirmedByName: '车主本人（专属链接）', scopeReason: '', risks: '',
    createdByName: '', ...overrides
  };
}

function baseOrder(overrides = {}) {
  return Object.assign({
    id: 'o1', storeId: 's1', plateNumber: '浙GTESTE1',
    vehicle: { brand: '大众', model: '朗逸', vin: 'VIN1' },
    store: { name: '测试店', phone: '0571-88888888' },
    ownerRequest: '刹车异响', intakeMileage: 68000,
    precheckCompletedAt: new Date(), precheckMode: 'quick',
    inspectionItems: [], quotes: [], photos: [], intakeConfirmations: [], repairWorks: [],
    cases: [], audits: [], diagnosticAuthorizations: [], teardownItems: [], teardownReports: [],
    precheckReports: [], settlement: null, report: null,
    deliveredAt: null, cancelledAt: null, startedAt: null, repairCompletedAt: null,
    qualityStatus: '', assignedToId: '', createdAt: new Date(), updatedAt: new Date()
  }, overrides);
}

function confirmedMain(lines) {
  return {
    id: 'q1', kind: 'main', status: 'confirmed', version: 1,
    confirmedAt: new Date(), issuedAt: new Date(), diagnosticAuthorizationId: '', lines
  };
}

test('车主同意报价后流程停在待拆检；结果记全后不再卡报告发布，回到派工/开工', () => {
  const order = baseOrder({
    quotes: [confirmedMain([inspectionLine({ decision: 'agree' }), repairLine('r1', '更换前刹车片', { decision: 'agree' })])],
    diagnosticAuthorizations: [disassembly()]
  });
  assert.equal(workflow.teardownPending(order), true);
  assert.deepEqual(workflow.workflowOf(order), { status: 'teardown_pending', label: '待拆检', stage: 'teardown' });

  // 登记部位但没记结果：仍待拆检。
  order.teardownItems = [{ id: 'ti1', orderId: 'o1', part: '前刹车分泵', authorizationId: 'da_q', result: '' }];
  assert.equal(workflow.workflowOf(order).status, 'teardown_pending');

  // 结果记全后即可回到施工前置节点（拆检报告由系统在记全结果时自动生成，不再单独卡报告发布）。
  order.teardownItems[0].result = 'normal';
  assert.equal(workflow.teardownPending(order), false);
  assert.equal(workflow.workflowOf(order).status, 'assignment_pending');
  order.assignedToId = 'u_chen';
  assert.equal(workflow.workflowOf(order).status, 'ready_to_start');

  // 已开工的旧单不被新门槛倒拦。
  order.startedAt = new Date();
  order.teardownReports = [];
  assert.equal(workflow.workflowOf(order).status, 'repairing');
});

test('主报价只确认拆检费时，拆检结果记全后回到待报价；补充报价确认维修项目后才进入施工', () => {
  const order = baseOrder({
    startedAt: new Date(),
    assignedToId: 'u_chen',
    quotes: [confirmedMain([inspectionLine({ decision: 'agree' })])],
    diagnosticAuthorizations: [disassembly()],
    teardownItems: [{ id: 'ti1', orderId: 'o1', part: '发动机', authorizationId: 'da_q', result: 'abnormal' }]
  });
  assert.deepEqual(workflow.workflowOf(order), { status: 'supplement_ready', label: '待报价', stage: 'quote' });

  // 发出的补充报价待车主确认时，流程停在报价待确认。
  order.quotes.push({
    id: 'q2', kind: 'supplement', status: 'sent', version: 1,
    lines: [repairLine('r2', '更换火花塞', { decision: '' })]
  });
  assert.equal(workflow.workflowOf(order).status, 'supplement_pending');

  // 车主同意真正的维修项目后，才回到施工中。
  order.quotes[1].status = 'confirmed';
  order.quotes[1].lines[0].decision = 'agree';
  assert.equal(workflow.workflowOf(order).status, 'repairing');
});

test('已开工后又新增拆检授权时，结果未记全仍停在待拆检', () => {
  const order = baseOrder({
    startedAt: new Date(),
    assignedToId: 'u_chen',
    quotes: [confirmedMain([repairLine('r1', '更换前刹车片', { decision: 'agree' })])],
    diagnosticAuthorizations: [disassembly({ id: 'da_new' })],
    teardownItems: []
  });
  assert.equal(workflow.teardownPending(order), true);
  assert.equal(workflow.workflowOf(order).status, 'teardown_pending');
  order.teardownItems = [{ id: 'ti_new', orderId: 'o1', part: '前刹车分泵', authorizationId: 'da_new', result: 'normal' }];
  assert.equal(workflow.workflowOf(order).status, 'repairing');
});

test('只有拆检费报价、没有已同意维修项目时，后端拦截派工和开工', async (t) => {
  const order = baseOrder({
    assignedToId: 'u2',
    quotes: [confirmedMain([inspectionLine({ decision: 'agree' })])],
    diagnosticAuthorizations: [disassembly()],
    teardownItems: [{ id: 'ti1', orderId: 'o1', part: '发动机', authorizationId: 'da_q', result: 'abnormal' }]
  });
  mockPersistence(t, order);
  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    repairOrder: prisma.repairOrder,
    auditTrail: { create: async ({ data }) => data }
  });
  const workflowService = require('../src/services/workflow-service');
  const auth = { storeId: 's1', employeeId: 'u1', name: '店员' };
  await assert.rejects(() => workflowService.assign('o1', { assignedToId: 'u2' }, auth), /还没有车主已同意的维修项目/);
  await assert.rejects(() => workflowService.start('o1', auth), /还没有车主已同意的维修项目/);
});

test('没有拆检授权或只有深度诊断授权时，流程不出现待拆检', () => {
  const order = baseOrder({
    quotes: [confirmedMain([repairLine('r1', '更换前刹车片', { decision: 'agree' })])]
  });
  assert.equal(workflow.teardownPending(order), false);
  assert.equal(workflow.workflowOf(order).status, 'assignment_pending');
  order.diagnosticAuthorizations = [disassembly({ kind: 'deep_diagnosis' })];
  assert.equal(workflow.teardownPending(order), false);
});

function mockPersistence(t, order) {
  const originalTransaction = prisma.$transaction;
  const originalFindFirst = prisma.repairOrder.findFirst;
  t.after(() => {
    prisma.$transaction = originalTransaction;
    prisma.repairOrder.findFirst = originalFindFirst;
  });
  prisma.repairOrder.findFirst = async () => order;
  return prisma;
}

test('车主逐项同意报价中的拆检费：自动生成等额已确认拆检授权并只绑定快照列明部位', async (t) => {
  const order = baseOrder({
    quotes: [{
      id: 'q1', kind: 'main', status: 'sent', version: 1, issuedAt: new Date(), diagnosticAuthorizationId: '',
      lines: [inspectionLine({
        itemIds: ['ti1'],
        proposedScopeSnapshot: {
          items: [{ itemId: 'ti1', part: '前刹车分泵', partKey: 'brake_caliper', side: '', inspectTarget: '分泵活塞是否卡滞' }],
          amountCents: 20000,
          feeTerms: '拆检费 200 元，维修时抵扣',
          risks: '可能损坏卡钳螺丝'
        }
      }), repairLine('r1', '更换前刹车片')]
    }],
    teardownItems: [
      { id: 'ti1', orderId: 'o1', part: '前刹车分泵', inspectTarget: '分泵活塞是否卡滞', authorizationId: '', result: '' },
      { id: 'ti2', orderId: 'o1', part: '前刹车盘', inspectTarget: '盘面厚度', authorizationId: '', result: '' }
    ]
  });
  const quote = order.quotes[0];
  const audits = [];
  mockPersistence(t, order);
  const tx = {
    $queryRaw: async () => [],
    repairOrder: prisma.repairOrder,
    quoteLine: {
      async update({ where, data }) {
        const line = quote.lines.find((item) => item.id === where.id);
        Object.assign(line, data);
        return line;
      }
    },
    diagnosticAuthorization: {
      async create({ data }) {
        order.diagnosticAuthorizations.unshift(data);
        return data;
      }
    },
    teardownItem: {
      async updateMany({ where, data }) {
        order.teardownItems.forEach((item) => {
          if (where.id.in.includes(item.id)) Object.assign(item, data);
        });
        return { count: where.id.in.length };
      }
    },
    repairQuote: {
      async update({ where, data }) {
        Object.assign(quote, data);
        return quote;
      }
    },
    auditTrail: { async create({ data }) { audits.push(data); return data; } }
  };
  prisma.$transaction = async (callback) => callback(tx);

  await quotes.confirmQuoteById('o1', 'q1', { storeId: 's1', name: '车主' }, {
    channel: 'owner_link',
    decisions: [
      { lineId: 'l_da', decision: 'agree' },
      { lineId: 'r1', decision: 'agree' }
    ]
  });

  assert.equal(order.diagnosticAuthorizations.length, 1);
  const created = order.diagnosticAuthorizations[0];
  assert.equal(created.kind, 'disassembly');
  assert.equal(created.status, 'confirmed');
  assert.equal(created.amountCents, 20000);
  assert.equal(created.feeTerms, '拆检费 200 元，维修时抵扣');
  assert.equal(created.confirmChannel, 'owner_link');
  assert.equal(quote.diagnosticAuthorizationId, created.id);
  assert.equal(quote.status, 'confirmed');
  assert.equal(order.teardownItems[0].authorizationId, created.id);
  assert.equal(order.teardownItems[1].authorizationId, '', '未列入快照的其他部位不自动并入旧授权');
  assert.equal(created.risks, '可能损坏卡钳螺丝');
  const authAudit = audits.find((audit) => audit.action === 'teardown.authorization_from_quote');
  assert.ok(authAudit, '留下车主同意拆检费视同授权的审计');
  assert.equal(authAudit.channel, 'owner_link');
  assert.match(authAudit.text, /视同拆检授权/);
  assert.match(authAudit.text, /授权范围仅限报价展示部位：前刹车分泵/);
});

test('车主只同意维修项、拒绝拆检费时不生成拆检授权', async (t) => {
  const order = baseOrder({
    quotes: [{
      id: 'q1', kind: 'main', status: 'sent', version: 1, issuedAt: new Date(), diagnosticAuthorizationId: '',
      lines: [inspectionLine(), repairLine('r1', '更换前刹车片')]
    }]
  });
  const quote = order.quotes[0];
  mockPersistence(t, order);
  const tx = {
    $queryRaw: async () => [],
    repairOrder: prisma.repairOrder,
    quoteLine: {
      async update({ where, data }) {
        const line = quote.lines.find((item) => item.id === where.id);
        Object.assign(line, data);
        return line;
      }
    },
    diagnosticAuthorization: {
      async create({ data }) {
        order.diagnosticAuthorizations.unshift(data);
        return data;
      }
    },
    repairQuote: {
      async update({ where, data }) {
        Object.assign(quote, data);
        return quote;
      }
    },
    auditTrail: { async create({ data }) { return data; } }
  };
  prisma.$transaction = async (callback) => callback(tx);

  await quotes.confirmQuoteById('o1', 'q1', { storeId: 's1', name: '车主' }, {
    channel: 'owner_link',
    decisions: [
      { lineId: 'l_da', decision: 'reject' },
      { lineId: 'r1', decision: 'agree' }
    ]
  });
  assert.equal(order.diagnosticAuthorizations.length, 0);
  assert.equal(quote.diagnosticAuthorizationId, '');
  assert.equal(workflow.workflowOf(order).status, 'assignment_pending');
});

test('已授权拆检没记全结果前补充报价不许发出；记全后自动生成拆检报告随报价发并放行', async (t) => {
  const order = baseOrder({
    qualityStatus: 'repairing',
    quotes: [{ id: 'q_main', kind: 'main', version: 1, status: 'confirmed', issuedAt: new Date() }],
    diagnosticAuthorizations: [disassembly()],
    teardownItems: [{ id: 'ti1', orderId: 'o1', part: '前刹车分泵', authorizationId: 'da_q', result: '' }]
  });
  mockPersistence(t, order);
  const createdReports = [];
  const audits = [];
  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    repairOrder: prisma.repairOrder,
    teardownReport: {
      create: async ({ data }) => {
        const row = Object.assign({ publishedAt: new Date() }, data);
        createdReports.push(row);
        order.teardownReports.unshift(row);
        return row;
      }
    },
    auditTrail: { create: async ({ data }) => { audits.push(data); return data; } }
  });
  const payload = {
    kind: 'supplement', changeReason: '拆检发现分泵卡滞',
    lines: [{ kind: 'repair', name: '更换分泵', qty: 1, price: 40000, supplyType: 'service', evidence: { photoId: 'p1', note: '依据' } }]
  };

  await assert.rejects(() => quotes.saveAndIssue('o1', payload, { storeId: 's1' }),
    (error) => error.code === 'TEARDOWN_RESULTS_REQUIRED' && /拆检结果/.test(error.message));
  assert.equal(createdReports.length, 0);

  // 结果记全（未单独发布报告）：不再卡报告，自动生成拆检报告快照随报价一起发，随后按原有照片证据校验继续。
  order.teardownItems[0].result = 'abnormal';
  await assert.rejects(() => quotes.saveAndIssue('o1', payload, { storeId: 's1' }), /照片|依据|不存在/);
  assert.equal(createdReports.length, 1, '发补充报价时自动生成拆检报告快照');
  assert.equal(order.teardownReports.length, 1);
  assert.ok(audits.some((audit) => audit.action === 'teardown.report_published' && /自动生成/.test(audit.text)));

  // 没有已授权部位时不受该门槛影响。
  order.teardownItems = [];
  await assert.rejects(() => quotes.saveAndIssue('o1', payload, { storeId: 's1' }), /照片|依据|不存在/);
});

test('车主同意拆检费但报价没勾选部位：按报价备注生成拆检项并写入授权范围', async (t) => {
  const order = baseOrder({
    quotes: [{
      id: 'q1', kind: 'main', status: 'sent', version: 1, issuedAt: new Date(), diagnosticAuthorizationId: '',
      lines: [inspectionLine({
        evidenceNote: '发动机内有异响，必须拆开查看。',
        feeTerms: '检测费可抵扣后续维修费'
      }), repairLine('r1', '更换机油')]
    }]
  });
  const quote = order.quotes[0];
  const audits = [];
  mockPersistence(t, order);
  const tx = {
    $queryRaw: async () => [],
    repairOrder: prisma.repairOrder,
    quoteLine: {
      async update({ where, data }) {
        const line = quote.lines.find((item) => item.id === where.id);
        Object.assign(line, data);
        return line;
      }
    },
    diagnosticAuthorization: {
      async create({ data }) {
        order.diagnosticAuthorizations.unshift(data);
        return data;
      }
    },
    teardownItem: {
      async aggregate() { return { _max: { sortOrder: null } }; },
      async updateMany() { return { count: 0 }; },
      async create({ data }) {
        order.teardownItems.push(data);
        return data;
      }
    },
    repairQuote: {
      async update({ where, data }) {
        Object.assign(quote, data);
        return quote;
      }
    },
    auditTrail: { async create({ data }) { audits.push(data); return data; } }
  };
  prisma.$transaction = async (callback) => callback(tx);

  await quotes.confirmQuoteById('o1', 'q1', { storeId: 's1', name: '车主' }, {
    channel: 'owner_link',
    decisions: [{ lineId: 'l_da', decision: 'agree' }, { lineId: 'r1', decision: 'agree' }]
  });

  const created = order.diagnosticAuthorizations[0];
  assert.equal(created.scopeReason, '发动机内有异响，必须拆开查看。', '授权范围要保留报价备注，不能退化成项目名');
  assert.equal(order.teardownItems.length, 1);
  const item = order.teardownItems[0];
  assert.equal(item.part, '发动机');
  assert.equal(item.reason, '发动机内有异响，必须拆开查看。');
  assert.equal(item.source, 'quote');
  assert.equal(item.sourceItemName, '深度诊断/拆检费');
  assert.equal(item.authorizationId, created.id);
  assert.equal(item.orderId, 'o1');
  const audit = audits.find((entry) => entry.action === 'teardown.authorization_from_quote');
  assert.match(audit.text, /按报价说明生成拆检项：发动机/);
});

test('车主同意拆检费时优先使用商家填写的拆检部位，旧备注视从实际拆检目标提取', async (t) => {
  const note = '外表和仪器检测都没有查到问题，需对发动机机舱、底盘等进行必要拆检。';
  // 新报价：报价行快照带商家单独填写的拆检部位，直接用该部位，不再从备注猜测。
  const order = baseOrder({
    quotes: [{
      id: 'q1', kind: 'main', status: 'sent', version: 1, issuedAt: new Date(), diagnosticAuthorizationId: '',
      lines: [inspectionLine({
        evidenceNote: note,
        feeTerms: '检测费可抵扣后续维修费',
        proposedScopeSnapshot: {
          items: [], amountCents: 20000, feeTerms: '检测费可抵扣后续维修费',
          risks: '拆装风险', scopePart: '发动机机舱、底盘'
        }
      }), repairLine('r1', '更换机油')]
    }]
  });
  const quote = order.quotes[0];
  mockPersistence(t, order);
  const tx = {
    $queryRaw: async () => [],
    repairOrder: prisma.repairOrder,
    quoteLine: {
      async update({ where, data }) {
        const line = quote.lines.find((item) => item.id === where.id);
        Object.assign(line, data);
        return line;
      }
    },
    diagnosticAuthorization: {
      async create({ data }) {
        order.diagnosticAuthorizations.unshift(data);
        return data;
      }
    },
    teardownItem: {
      async aggregate() { return { _max: { sortOrder: null } }; },
      async updateMany() { return { count: 0 }; },
      async create({ data }) {
        order.teardownItems.push(data);
        return data;
      }
    },
    repairQuote: {
      async update({ where, data }) {
        Object.assign(quote, data);
        return quote;
      }
    },
    auditTrail: { async create() { return {}; } }
  };
  prisma.$transaction = async (callback) => callback(tx);

  await quotes.confirmQuoteById('o1', 'q1', { storeId: 's1', name: '车主' }, {
    channel: 'owner_link',
    decisions: [{ lineId: 'l_da', decision: 'agree' }, { lineId: 'r1', decision: 'agree' }]
  });

  assert.equal(order.teardownItems.length, 1);
  assert.equal(order.teardownItems[0].part, '发动机机舱、底盘');
  assert.equal(order.teardownItems[0].reason, note, '备注原文仍作为拆检原因保留');
  assert.equal(order.diagnosticAuthorizations[0].scopeReason, note);

  // 旧报价没有单独的拆检部位字段时兜底：从“需对……进行拆检”提取，不把“都没有”截成部位。
  const legacy = teardownDomain.scopeItemDraftFromQuote(inspectionLine({ evidenceNote: note }));
  assert.equal(legacy.part, '发动机机舱、底盘');
  assert.equal(legacy.reason, note);
});

test('车主进度：施工项只列维修项目，拆检节点优先，结算明细随进度同步', () => {
  const order = baseOrder({
    quotes: [
      confirmedMain([
        inspectionLine({ decision: 'agree' }),
        repairLine('r1', '更换前刹车片', { decision: 'agree', partsFeeCents: 20000, laborFeeCents: 10000 })
      ]),
      {
        id: 'q2', kind: 'supplement', status: 'confirmed', version: 1, confirmedAt: new Date(), issuedAt: new Date(),
        lines: [repairLine('r2', '更换刹车盘', { decision: 'agree', priceCents: 15000 })]
      }
    ],
    diagnosticAuthorizations: [disassembly()],
    teardownItems: [{ id: 'ti1', orderId: 'o1', part: '前刹车分泵', authorizationId: 'da_q', result: '' }],
    repairWorks: [{ id: 'w1', quoteLineId: 'r1', name: '更换前刹车片', station: '', completedAt: new Date(), note: '' }],
    settlement: { status: 'pending', quoteTotalCents: 65000, paymentMethod: '', settledAt: null }
  });
  const facts = ownerService.progressFacts(order);
  assert.deepEqual(facts.items.map((item) => item.name), ['更换前刹车片', '更换刹车盘']);
  assert.equal(facts.items.some((item) => item.name === '深度诊断/拆检费'), false);
  const teardownNode = facts.nodes.find((node) => node.key === 'teardown');
  assert.ok(teardownNode, '拆检节点出现在报价确认之后、开始施工之前');
  assert.equal(facts.nodes.indexOf(teardownNode), 1);
  assert.equal(teardownNode.active, true);
  assert.equal(facts.teardownPending, true);
  assert.equal(facts.teardownReport, null);
  assert.ok(facts.settlement, '结算明细随进度同步');
  const billed = facts.settlement.items.find((item) => item.id === 'r1');
  assert.deepEqual(billed.feeSplit, { partsFee: 20000, laborFee: 10000, otherFee: 0 });
  assert.ok(facts.settlement.feeGroups.length > 0);
});

test('车主交车报告：费用明细与结算单同口径，逐项金额与分组汇总都带上', () => {
  const order = baseOrder({
    quotes: [confirmedMain([
      inspectionLine({ decision: 'agree' }),
      repairLine('r1', '更换前刹车片', { decision: 'agree', partsFeeCents: 20000, laborFeeCents: 10000 })
    ])],
    repairWorks: [{ id: 'w1', quoteLineId: 'r1', name: '更换前刹车片', station: '', completedAt: new Date(), note: '' }],
    settlement: { status: 'settled', quoteTotalCents: 50000, paymentMethod: 'wechat', settledAt: new Date() },
    report: {
      id: 'rep1', deliveredAt: new Date(), oldParts: 'keep', cleaned: true, finalMileage: 68010,
      fuelLevel: 'half', warrantyNote: '', note: '', completedItems: '已更换刹车片', reworkQuality: '',
      unprocessed: '', settlementNote: '', ownerConfirmed: false, ownerSignatureUrl: '',
      ownerSignedAt: null, ownerSignName: ''
    }
  });
  const facts = ownerService.reportFacts(order);
  assert.ok(Array.isArray(facts.feeItems) && facts.feeItems.length === 2);
  const repair = facts.feeItems.find((item) => item.id === 'r1');
  assert.deepEqual(repair.feeSplit, { partsFee: 20000, laborFee: 10000, otherFee: 0 });
  assert.ok(facts.feeItems.some((item) => item.kind === 'inspection'));
  assert.ok(facts.feeGroups.some((group) => group.key === 'inspection'));
  assert.ok(facts.feeGroups.some((group) => group.key === 'main'));
});
test('车主进度每个节点带具体内容：报价明细、竣工检验与交车摘要随进度返回', () => {
  const order = baseOrder({
    quotes: [confirmedMain([
      inspectionLine({ decision: 'agree' }),
      repairLine('r1', '更换前刹车片', { decision: 'agree' })
    ])],
    qualityStatus: 'passed',
    qualityCheckedAt: new Date(),
    completionDeclaredAt: new Date(),
    completionInspector: '陈师傅',
    qualityNote: '路试无异响',
    qualityChecks: {
      projectResults: [{ name: '更换前刹车片', result: 'passed', note: '制动正常' }],
      function: { result: 'passed', note: '' },
      safety: { result: 'passed', note: '' },
      leak: { result: 'na', note: '' }
    },
    finalChecks: { mode: 'projects', projects: [{ name: '更换前刹车片', checked: true }], roadTest: true },
    roadTestResult: '制动正常，无异响',
    roadTestDistanceKm: 6,
    report: {
      id: 'rep1', finalMileage: 68010, fuelLevel: 'half', warrantyNote: '配件质保 12 个月',
      unprocessed: '雨刷建议下次更换', oldParts: '车主带走', note: ''
    },
    deliveredAt: new Date()
  });
  const facts = ownerService.progressFacts(order);
  assert.ok(facts.mainQuote, '报价节点带报价单内容');
  assert.equal(facts.mainQuote.lines.length, 2);
  const inspection = facts.mainQuote.lines.find((line) => line.kind === 'inspection');
  assert.equal(inspection.feeTerms, '拆检费 200 元，维修时抵扣');
  assert.equal(inspection.decision, 'agree');
  assert.ok(facts.quality, '竣工检验节点带检验内容');
  assert.equal(facts.quality.projectResults[0].resultLabel, '检验正常');
  assert.equal(facts.quality.checks.find((check) => check.key === 'leak').resultLabel, '不适用');
  // 项目制单竣工核验只剩路试一项（扭矩复紧、车容/物品核对均已移出竣工节点）。
  assert.equal(facts.quality.finalChecks.items.length, 1);
  assert.equal(facts.quality.finalChecks.items.some((item) => item.key === 'torque'), false);
  assert.equal(facts.quality.finalChecks.items[0].key, 'roadTest');
  assert.equal(facts.quality.roadTestDistanceKm, 6);
  assert.ok(facts.quality.declaredAt);
  assert.ok(facts.delivery, '交车节点带交车摘要');
  assert.equal(facts.delivery.finalMileage, 68010);
  assert.equal(facts.delivery.warrantyNote, '配件质保 12 个月');
  assert.equal(facts.delivery.unprocessed, '雨刷建议下次更换');

  const bare = ownerService.progressFacts(baseOrder());
  assert.equal(bare.mainQuote, null);
  assert.equal(bare.quality, null);
  assert.equal(bare.delivery, null);
});
