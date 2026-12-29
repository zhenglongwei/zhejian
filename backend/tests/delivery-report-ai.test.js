const test = require('node:test');
const assert = require('node:assert/strict');
const {
  completedFacts,
  unprocessedFacts,
  settlementFacts,
  assertCanDraft,
  buildPrompt,
  localDraft,
  parseResult,
  draftSection,
  assertSettlementTextConsistent
} = require('../src/services/delivery-report-ai-service');

function makeOrder(patch = {}) {
  const line = {
    id: 'l1', kind: 'repair', name: '前刹车片更换', qty: 1,
    supplyType: 'parts', partSource: 'store', partBrand: '博世', partModel: 'P1',
    warranty: '配件质保 12 个月', priceCents: 50000
  };
  return {
    id: 'o1', storeId: 's_001', plateNumber: '浙A·SECRET', ownerName: '张三', ownerPhone: '13800000000',
    ownerRequest: '刹车异响', deliveredAt: null, report: null, cancelledAt: null,
    vehicle: { brand: '大众', model: '朗逸', vin: 'SECRETVIN123456789' },
    qualityStatus: 'passed', qualityNote: '完成竣工检查', qualityChecks: { brake: 'ok' },
    reworkCount: 1, reworkReason: '装配复核',
    inspectionItems: [{ id: 'i1', name: '轮胎', result: 'abnormal', handling: 'observe', note: '建议后续观察' }],
    quotes: [{ id: 'q1', status: 'confirmed', kind: 'main', totalCents: 50000, lines: [line] }],
    supplements: [{ id: 'q2', status: 'rejected', kind: 'supplement', rejectionReason: '本次不处理', lines: [{ id: 'l2', name: '空调滤芯', kind: 'repair' }] }],
    repairWorks: [{ quoteLineId: 'l1', name: line.name, note: '已更换前片', completedAt: new Date() }],
    settlement: {
      kind: 'repair', status: 'settled', quoteTotalCents: 50000,
      inspectionDiscountCents: 0, otherDiscountCents: 0, dueCents: 50000,
      paidCents: 50000, paymentMethod: 'wechat', differenceReason: '', note: ''
    },
    ...patch
  };
}

test('已完成段只把有完工记录的项目列为完成，未完工项目进入待核对', () => {
  const order = makeOrder();
  assert.equal(completedFacts(order)[0].completed, true);
  order.repairWorks[0].completedAt = null;
  const draft = localDraft(order, 'completed');
  assert.match(draft, /暂无已登记完工/);
  assert.match(draft, /待人工核对：前刹车片更换/);
});

test('未处理段保留未检查、未完工、拒绝增项和遗留观察，不丢弃原因也不重复', () => {
  const facts = unprocessedFacts(makeOrder());
  assert.equal(facts.length, 2);
  assert.ok(facts.some((item) => item.name === '空调滤芯' && item.reason === '本次不处理'));
  assert.ok(facts.some((item) => item.name === '轮胎' && item.status === '暂时不用管'));

  const richer = makeOrder({
    inspectionItems: [
      { id: 'i1', name: '备胎气压', result: 'not_checked', note: '' },
      { id: 'i2', name: '刹车油含水率', result: 'abnormal', handling: 'observe', note: '略高于阈值' }
    ],
    repairWorks: [{ quoteLineId: 'l1', name: '前刹车片更换', completedAt: null }],
    supplements: [{ kind: 'supplement', status: 'rejected', reason: '车主觉得贵', lines: [{ name: '空调滤芯' }] }]
  });
  const richerFacts = unprocessedFacts(richer);
  assert.ok(richerFacts.some((item) => item.name === '备胎气压' && item.status === '本次未检查'));
  assert.ok(richerFacts.some((item) => item.name === '前刹车片更换' && item.status === '已确认但本次未施工'));
  assert.ok(richerFacts.some((item) => item.name === '刹车油含水率' && item.status === '暂时不用管'));
  assert.equal(new Set(richerFacts.map((item) => `${item.name}::${item.status}`)).size, richerFacts.length, '同一项同名状态不重复');

  const empty = localDraft(makeOrder({ inspectionItems: [], supplements: [] }), 'unprocessed');
  assert.match(empty, /本次无未检查、未施工或暂缓项目/);
});

test('报告提示词不包含车牌、手机号、车架号和车主姓名', () => {
  const prompt = buildPrompt(makeOrder(), 'completed', '');
  assert.doesNotMatch(prompt, /SECRET|13800000000|张三|浙A/);
  const withSensitiveNote = buildPrompt(makeOrder({ ownerRequest: '联系13800000000，车牌浙A12345' }), 'completed', 'VIN LSVAU2180N2123456');
  assert.doesNotMatch(withSensitiveNote, /13800000000|浙A12345|LSVAU2180N2123456/);
  assert.match(prompt, /大众 朗逸/);
  assert.match(prompt, /不编造/);
  assert.match(prompt, /不输出车牌、手机号、车架号或车主身份/);
});

test('已交车、未结算和已取消工单不能生成报告建议', () => {
  assert.throws(() => assertCanDraft(makeOrder({ deliveredAt: new Date() })), /已归档/);
  assert.throws(() => assertCanDraft(makeOrder({ report: {} })), /已归档/);
  assert.throws(() => assertCanDraft(makeOrder({ settlement: { status: 'pending' } })), /结算完成/);
  assert.throws(() => assertCanDraft(makeOrder({ cancelledAt: new Date() })), /已结束/);
});

test('无模型配置时提供事实初稿，但明确不是 AI 且不自动采用', async () => {
  const result = await draftSection('o1', { section: 'quality', draft: '' }, { storeId: 's_001' }, {
    order: makeOrder(), config: { baseUrl: '', apiKey: '' }
  });
  assert.equal(result.local, true);
  assert.match(result.text, /返工 1 次/);
  assert.match(result.text, /装配复核/);
  assert.match(result.reason, /未调用 AI/);
});

test('模型返回逐段正文和核对依据，空正文拒绝采用', () => {
  const result = parseResult('```json\n{"text":"已更换前刹车片，施工记录已归档。","reason":"依据施工记录"}\n```', 'completed', makeOrder());
  assert.equal(result.section, 'completed');
  assert.match(result.text, /前刹车片/);
  assert.equal(result.reason, '依据施工记录');
  assert.throws(() => parseResult('{"text":""}', 'completed', makeOrder()), /手工填写/);
});

test('模型起草不写工单、不改金额、不标记车主确认', async () => {
  const order = makeOrder();
  const before = JSON.stringify({ works: order.repairWorks, settlement: order.settlement, report: order.report });
  let body;
  const result = await draftSection('o1', { section: 'settlement', draft: '' }, { storeId: 's_001' }, {
    order,
    config: { baseUrl: 'https://ai.test/v1', apiKey: 'x', model: 'test', timeoutMs: 1000 },
    fetchImpl: async (url, options) => {
      body = JSON.parse(options.body);
      return { ok: true, async json() { return { choices: [{ message: { content: '{"text":"应收500.00元，实收500.00元，微信支付。"}' } }] }; } };
    }
  });
  assert.match(result.text, /500.00/);
  assert.match(body.messages[0].content, /只能照抄/);
  assert.equal(JSON.stringify({ works: order.repairWorks, settlement: order.settlement, report: order.report }), before);
});

test('结算说明允许与账单一致的金额，拒绝擅自增加总额', () => {
  const order = makeOrder();
  assert.doesNotThrow(() => assertSettlementTextConsistent(order, '应收500.00元，实收500元；质保12个月，里程42680km'));
  assert.throws(() => assertSettlementTextConsistent(order, '应收600.00元'), /金额必须/);
});

test('结算说明可写增项和暂缓项目明细，不误判为账单总额', () => {
  const order = makeOrder();
  assert.doesNotThrow(() => assertSettlementTextConsistent(order,
    '已确认报价合计500元，其中增项100元；实收500元。暂缓项目120元未计入本次结算。'));
  assert.throws(() => assertSettlementTextConsistent(order, '报价合计600元'), /金额必须/);
});

test('商户路由模块可完整加载，报告 schema 已注入，避免运行时未定义', () => {
  const router = require('../src/routes/merchant');
  assert.ok(router);
  assert.ok(require('../src/schemas/order').reportAiSchema);
});

test('结算金额来自已确认报价和已结算记录', () => {
  const facts = settlementFacts(makeOrder());
  assert.equal(facts.due, '500.00');
  assert.equal(facts.paid, '500.00');
  assert.equal(facts.paymentMethod, 'wechat');
});
