const test = require('node:test');
const assert = require('node:assert/strict');

const prisma = require('../src/lib/prisma');
const ownerAccess = require('../src/services/owner-access-service');
const {
  buildFacts,
  buildPrompt,
  parseAnswer,
  ask,
  listForOwner,
  quickQuestionsFor,
  QUICK_QUESTIONS,
  QUESTION_MAX,
  ANSWER_MAX
} = require('../src/services/owner-qa-service');

function makeOrder(patch = {}) {
  const line = {
    id: 'l1', kind: 'repair', name: '前刹车片更换', qty: 1,
    supplyType: 'parts', partSource: 'store', partBrand: '博世', partModel: 'P1',
    warranty: '配件质保 12 个月', priceCents: 50000, decision: 'agree'
  };
  return Object.assign({
    id: 'o1',
    storeId: 's_001',
    plateNumber: '浙A·SECRET',
    ownerName: '张三',
    ownerPhone: '13800000000',
    ownerRequest: '刹车异响，联系电话13800000000',
    intakeMileage: 52000,
    expectedDeliveryAt: null,
    startedAt: new Date('2026-12-19T01:00:00Z'),
    repairCompletedAt: null,
    qualityStatus: '',
    deliveredAt: null,
    cancelledAt: null,
    vehicle: { brand: '大众', model: '朗逸', vin: 'SECRETVIN123456789' },
    store: { id: 's_001', name: '辙见测试门店' },
    inspectionItems: [
      { id: 'i1', name: '轮胎', result: 'abnormal', handling: 'observe', note: '建议后续观察，门店电话13800000000' },
      { id: 'i2', name: '雨刷', result: 'normal', handling: '', note: '' }
    ],
    quotes: [{ id: 'q1', status: 'confirmed', kind: 'main', totalCents: 50000, lines: [line] }],
    supplements: [],
    repairWorks: [{ quoteLineId: 'l1', name: line.name, note: '已更换前片', completedAt: null }],
    photos: [],
    settlement: null
  }, patch);
}

test('本单事实只放结构化事实：含项目、金额、异常发现与进度，不含车牌、手机号、车架号和姓名', () => {
  const facts = buildFacts(makeOrder());
  assert.equal(facts.vehicle, '大众 朗逸');
  assert.equal(facts.mileageKm, 52000);
  assert.equal(facts.confirmedItems.length, 1);
  assert.deepEqual(facts.confirmedItems[0], {
    name: '前刹车片更换',
    qty: 1,
    amount: '500.00',
    type: '配件',
    warranty: '配件质保 12 个月',
    decision: 'agree'
  });
  assert.equal(facts.findings.length, 1, '只列异常发现');
  assert.equal(facts.findings[0].name, '轮胎');
  assert.equal(facts.works[0].completed, false);
  assert.equal(facts.settlement, null, '未结清不提供结算数字');
  const serialized = JSON.stringify(facts);
  assert.doesNotMatch(serialized, /浙A|SECRET|13800000000|张三/);
  assert.match(facts.ownerRequest, /138\*\*\*\*00/);
  assert.match(facts.findings[0].note, /138\*\*\*\*00/);
});

test('本单事实如实区分待确认与已拒绝的增项，结算只取已结清数字', () => {
  const pending = {
    id: 'q2', kind: 'supplement', status: 'sent', changeNo: 1,
    changeReason: '拆检发现刹车盘磨损', rejectionReason: '',
    lines: [{ id: 'l2', kind: 'repair', name: '更换刹车盘', qty: 2, supplyType: 'parts', priceCents: 30000, decision: 'pending' }]
  };
  const rejected = {
    id: 'q3', kind: 'supplement', status: 'rejected', changeNo: 2,
    changeReason: '四轮定位', rejectionReason: '车主暂不处理',
    lines: [{ id: 'l3', kind: 'repair', name: '四轮定位', qty: 1, supplyType: 'service', priceCents: 12000 }]
  };
  const facts = buildFacts(makeOrder({
    quotes: [makeOrder().quotes[0], pending, rejected],
    settlement: { kind: 'repair', status: 'settled', dueCents: 50000, paidCents: 50000, paymentMethod: 'wechat' }
  }));
  assert.equal(facts.pendingSupplements.length, 1);
  assert.equal(facts.pendingSupplements[0].reason, '拆检发现刹车盘磨损');
  assert.equal(facts.pendingSupplements[0].items[0].amount, '300.00');
  assert.equal(facts.rejectedSupplements.length, 1);
  assert.equal(facts.rejectedSupplements[0].reason, '车主暂不处理');
  assert.deepEqual(facts.settlement, {
    quoteTotal: '500.00', inspectionDiscount: '0.00', otherDiscount: '0.00', discountReason: '',
    due: '500.00', paid: '500.00', method: 'wechat'
  });
});

test('结算事实带总额与抵扣明细：检测费按约定免收后实收少于报价总额不是多收', () => {
  const base = makeOrder();
  const inspection = {
    id: 'l_da', kind: 'inspection', name: '深度诊断/拆检费', qty: 1, priceCents: 10000,
    feeTerms: '如果没有检测出问题，不收取检测费', decision: 'agree'
  };
  const repair = { ...base.quotes[0].lines[0], priceCents: 12000 };
  const facts = buildFacts(makeOrder({
    quotes: [{ ...base.quotes[0], totalCents: 22000, lines: [repair, inspection] }],
    settlement: {
      kind: 'repair', status: 'settled', dueCents: 12000, paidCents: 12000,
      inspectionDiscountCents: 10000, paymentMethod: 'wechat'
    }
  }));
  assert.equal(facts.settlement.quoteTotal, '220.00');
  assert.equal(facts.settlement.inspectionDiscount, '100.00');
  assert.equal(facts.settlement.due, '120.00');
  assert.equal(facts.settlement.paid, '120.00');
  const prompt = buildPrompt('交车时要核对什么？', facts);
  assert.match(prompt, /已被抵扣或免收的检测费就是最终没有收取/);
  assert.match(prompt, /不得判为多收、重复收费或要求退还/);
  assert.match(prompt, /以结算应收与实收金额为口径/);
  const rulesOnly = prompt.split('本单事实：')[0];
  assert.doesNotMatch(rulesOnly, /feeTerms|due\/paid|quoteTotal|inspectionDiscount/);
});

test('提示词写死中立底线与收费/施工实质判断，不转交门店，只发送本单事实和车主问题', () => {
  const facts = buildFacts(makeOrder());
  const prompt = buildPrompt('这个收费合理吗？', facts);
  assert.match(prompt, /中立性是底线/);
  assert.match(prompt, /即使分析结果对门店不利/);
  assert.match(prompt, /不得回避、淡化、为门店辩护/);
  assert.match(prompt, /收费合理性必须正面回答/);
  assert.match(prompt, /判断标准是大致合理，不苛求精确匹配市场行情/);
  assert.match(prompt, /价格对比必须口径准确/);
  assert.match(prompt, /不分品牌、型号、工艺与渠道的平均价/);
  assert.match(prompt, /先提醒车主不同品牌、档次的配件价格不一样/);
  assert.match(prompt, /属于哪个类别（如原厂件、知名品牌件、普通品牌件、副厂件）/);
  assert.match(prompt, /不因高于不分品牌的平均价而判偏高/);
  assert.match(prompt, /价格、要不要修、怎么修等敏感问题务必准确/);
  assert.match(prompt, /施工合理性也必须正面回答/);
  assert.match(prompt, /不下安全结论/);
  assert.match(prompt, /不替车主做决定/);
  assert.match(prompt, /不得表示会转交门店/);
  assert.match(prompt, /只输出 JSON：\{"answer":"给车主的回答"\}/);
  assert.doesNotMatch(prompt, /不给价格结论/);
  assert.doesNotMatch(prompt, /handoff|转交门店店员|留言给门店/);
  assert.match(prompt, /金额、质保、施工状态只能照抄本单事实/);
  assert.match(prompt, /不输出车牌、手机号、车架号或车主身份信息/);
  assert.match(prompt, /车主问题：这个收费合理吗？/);
  assert.doesNotMatch(prompt, /浙A|SECRET|13800000000|张三/);
});

test('模型答复解析：只取回答内容，忽略遗留的转交字段，代码块包裹和无效内容都能识别', () => {
  assert.deepEqual(parseAnswer('{"answer":"本单已完成前刹车片更换。"}'), {
    answer: '本单已完成前刹车片更换。'
  });
  assert.deepEqual(parseAnswer('{"answer":"从记录看收费有依据。","handoff":true,"reason":"需门店确认"}'), {
    answer: '从记录看收费有依据。'
  });
  const empty = parseAnswer('{"answer":"","handoff":true,"reason":"交车时间需要门店确认"}');
  assert.equal(empty.answer, '');
  assert.equal(empty.handoff, undefined);
  const fenced = parseAnswer('```json\n{"answer":"可以参考本单质检记录。"}\n```');
  assert.equal(fenced.answer, '可以参考本单质检记录。');
  assert.equal(parseAnswer('not json'), null);
  assert.equal(parseAnswer(''), null);
  const tooLong = parseAnswer(JSON.stringify({ answer: '答'.repeat(ANSWER_MAX + 100) }));
  assert.equal(tooLong.answer.length, ANSWER_MAX);
  assert.ok(QUESTION_MAX >= 100 && QUESTION_MAX <= 500);
});

test('车主提问只保存 AI 回答：成功落为 answered，AI 未配置或失败时直接报错且不落待答复记录', async (t) => {
  const order = makeOrder();
  const token = ownerAccess.createOwnerToken(order, 'progress').token;
  const created = [];
  const audits = [];
  const originalFindFirst = prisma.repairOrder.findFirst;
  const originalCreate = prisma.ownerQuestion.create;
  const originalAuditCreate = prisma.auditTrail.create;
  t.after(() => {
    prisma.repairOrder.findFirst = originalFindFirst;
    prisma.ownerQuestion.create = originalCreate;
    prisma.auditTrail.create = originalAuditCreate;
  });
  prisma.repairOrder.findFirst = async () => order;
  prisma.ownerQuestion.create = async ({ data }) => {
    const row = { id: 'oq1', ...data, askedAt: new Date() };
    created.push(row);
    return row;
  };
  prisma.auditTrail.create = async ({ data }) => {
    audits.push(data);
    return data;
  };

  const aiConfig = { baseUrl: 'http://ai.test', apiKey: 'k', model: 'm' };
  const okFetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify({ answer: '从本单记录看，前刹车片更换有检测异常依据，收费构成清楚；一般情况...' }) } }]
    })
  });
  const answer = await ask(token, { question: '这个收费合理吗？' }, { config: aiConfig, fetchImpl: okFetch });
  assert.equal(answer.status, 'answered');
  assert.equal(answer.statusLabel, 'AI 已答复');
  assert.equal(answer.handoff, false);
  assert.match(answer.answer, /前刹车片更换有检测异常依据/);
  assert.equal(created.length, 1);
  assert.equal(created[0].status, 'answered');
  assert.equal(created[0].handoff, false);
  assert.equal(audits.length, 1);
  assert.doesNotMatch(audits[0].text, /转交门店/);

  await assert.rejects(
    () => ask(token, { question: '这个收费合理吗？' }, {
      config: aiConfig,
      fetchImpl: async () => { throw new Error('upstream down'); }
    }),
    (error) => error.status === 502 && error.code === 'AI_UPSTREAM_ERROR'
  );
  await assert.rejects(
    () => ask(token, { question: '这个收费合理吗？' }, {
      config: aiConfig,
      fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"answer":""}' } }] }) })
    }),
    (error) => error.status === 502 && error.code === 'AI_INVALID_RESPONSE'
  );
  await assert.rejects(
    () => ask(token, { question: '这个收费合理吗？' }, {
      config: { baseUrl: '', apiKey: '' },
      fetchImpl: okFetch
    }),
    (error) => error.status === 503 && error.code === 'AI_NOT_CONFIGURED'
  );
  assert.equal(created.length, 1, 'AI 失败不落任何待答复占位记录');
});

test('车主问答列表只返回已回答记录，历史遗留的待答复占位不再展示', async (t) => {
  const order = makeOrder();
  const token = ownerAccess.createOwnerToken(order, 'progress').token;
  const originalFindFirst = prisma.repairOrder.findFirst;
  const originalFindMany = prisma.ownerQuestion.findMany;
  let query = null;
  t.after(() => {
    prisma.repairOrder.findFirst = originalFindFirst;
    prisma.ownerQuestion.findMany = originalFindMany;
  });
  prisma.repairOrder.findFirst = async () => order;
  prisma.ownerQuestion.findMany = async (args) => {
    query = args;
    return [
      { id: 'a1', question: '这个收费合理吗？', answer: '从记录看有依据。', status: 'answered', askedAt: new Date() },
      { id: 'a2', question: '什么时候能取车？', answer: '门店已答复内容', status: 'answered_by_staff', askedAt: new Date() }
    ];
  };
  const result = await listForOwner(token);
  assert.deepEqual(query.where.status, { in: ['answered', 'answered_by_staff'] });
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].statusLabel, 'AI 已答复');
  assert.equal(result.items[1].statusLabel, '门店已答复');
});

test('快捷问法随流程阶段切换：报价确认问检测匹配与拆检，不再问值不值；交车阶段问施工合理', () => {
  const prechecked = { precheckCompletedAt: new Date('2026-12-19T02:00:00Z') };
  const pendingMain = {
    id: 'q_pending', kind: 'main', status: 'sent', version: 1, totalCents: 70000,
    lines: [
      { id: 'l1', kind: 'repair', name: '前刹车片更换', qty: 1, supplyType: 'parts', priceCents: 50000, decision: 'pending' },
      { id: 'l2', kind: 'inspection', name: '深度诊断/拆检费', qty: 1, supplyType: 'service', priceCents: 20000, decision: 'pending', feeTerms: '拆检费 200 元' }
    ]
  };
  const quoteWithTeardown = quickQuestionsFor(makeOrder({
    ...prechecked,
    quotes: [pendingMain],
    inspectionItems: makeOrder().inspectionItems.concat([
      { id: 'i3', name: '刹车片', result: 'abnormal', handling: 'now', note: '厚度接近极限' }
    ])
  }));
  assert.deepEqual(quoteWithTeardown, QUICK_QUESTIONS.quoteWithTeardown);
  assert.ok(quoteWithTeardown.includes('这个拆检有必要、能不拆检查清吗？'));
  assert.ok(quoteWithTeardown.includes('拆检范围和费用约定清楚吗？'));
  assert.equal(new Set(quoteWithTeardown).size, 4);
  quoteWithTeardown.forEach((question) => assert.doesNotMatch(question, /值不值|能不能不做|只修不换/));

  const quotePlain = quickQuestionsFor(makeOrder({
    ...prechecked,
    quotes: [{
      id: 'q_plain', kind: 'main', status: 'sent', version: 1, totalCents: 50000,
      lines: [{ id: 'l1', kind: 'repair', name: '前刹车片更换', qty: 1, supplyType: 'parts', priceCents: 50000, decision: 'pending' }]
    }]
  }));
  assert.deepEqual(quotePlain, QUICK_QUESTIONS.quote);
  assert.ok(quotePlain.every((question) => !/拆检|值不值|能不能不做/.test(question)));

  const confirmedMain = makeOrder().quotes[0];
  const supplementPending = {
    id: 'q_supp', kind: 'supplement', status: 'sent', version: 2, totalCents: 30000,
    changeReason: '拆检发现刹车盘磨损',
    lines: [{ id: 'l9', kind: 'repair', name: '更换刹车盘', qty: 1, supplyType: 'parts', priceCents: 30000, decision: 'pending' }]
  };
  const supplementWithTeardown = quickQuestionsFor(makeOrder({
    ...prechecked,
    quotes: [confirmedMain, supplementPending],
    teardownItems: [{ id: 't1', part: '前刹车盘', reason: '异响', inspectTarget: '磨损深度', result: 'abnormal' }]
  }));
  assert.deepEqual(supplementWithTeardown, QUICK_QUESTIONS.supplementWithTeardown);
  assert.ok(supplementWithTeardown.includes('这个增项有必要吗？'));
  assert.ok(supplementWithTeardown.includes('增项里涉及拆检的话，不拆能查清吗？'));

  const supplementPlain = quickQuestionsFor(makeOrder({
    ...prechecked,
    quotes: [confirmedMain, supplementPending]
  }));
  assert.deepEqual(supplementPlain, QUICK_QUESTIONS.supplement);
  assert.ok(supplementPlain.includes('增项和已同意项目重复吗？'));

  const delivery = quickQuestionsFor(makeOrder({
    ...prechecked,
    deliveredAt: new Date('2026-12-20T08:00:00Z')
  }));
  assert.deepEqual(delivery, QUICK_QUESTIONS.delivery);
  assert.ok(delivery.includes('施工合不合理？'));
  delivery.forEach((question) => assert.doesNotMatch(question, /值不值|能不能不做|只修不换/));

  const done = quickQuestionsFor(makeOrder({
    ...prechecked,
    repairCompletedAt: new Date('2026-12-20T06:00:00Z'),
    qualityStatus: 'pending'
  }));
  assert.deepEqual(done, QUICK_QUESTIONS.delivery, '待竣工检验/待结算已属收尾，应问施工与交车');

  const repairing = quickQuestionsFor(makeOrder(prechecked));
  assert.deepEqual(repairing, QUICK_QUESTIONS.repair, '施工阶段保留值不值、能不能不做等问法');

  const intake = quickQuestionsFor(makeOrder({ quotes: [] }));
  assert.deepEqual(intake, QUICK_QUESTIONS.intake);
});

test('本单事实补齐报价逐项依据、拆检授权、施工与竣工记录，供各阶段实质分析', () => {
  const order = makeOrder({
    precheckCompletedAt: new Date('2026-12-19T02:00:00Z'),
    repairCompletedAt: new Date('2026-12-20T06:00:00Z'),
    qualityStatus: 'passed',
    qualityNote: '功能正常，路试无异响',
    roadTestResult: '路试刹车正常',
    roadTestDistanceKm: 3,
    qualityChecks: {
      function: { result: 'passed', note: '制动灵敏' },
      safety: { result: 'passed', note: '螺丝已复紧' },
      leak: { result: 'na', note: '本单不涉及油液' },
      projectResults: [{ name: '前刹车片更换', result: 'passed', note: '厚度正常' }]
    },
    finalChecks: { projects: [{ name: '前刹车片更换', checked: true }], torque: true, roadTest: true },
    report: {
      completedItems: '更换前刹车片', reworkQuality: '无返工', unprocessed: '无',
      warrantyNote: '配件质保 12 个月', note: '旧件随车', oldParts: '车主带走', finalMileage: 52010, fuelLevel: 'half'
    },
    inspectionItems: [
      { id: 'i1', name: '轮胎', result: 'abnormal', handling: 'observe', note: '建议后续观察，门店电话13800000000' },
      { id: 'i2', name: '雨刷', result: 'normal', handling: '', note: '' },
      { id: 'i3', name: '刹车片', result: 'abnormal', handling: 'now', note: '厚度接近极限' }
    ],
    diagnosticAuthorizations: [{
      id: 'a1', kind: 'disassembly', status: 'confirmed', amountCents: 20000,
      feeTerms: '拆检不修抵扣 200 元', scopeReason: '刹车片厚度异常，需拆检确认', risks: '拆装可能损坏卡钳导向销',
      confirmedAt: new Date('2026-12-19T03:00:00Z')
    }],
    teardownItems: [{
      id: 't1', part: '前刹车盘', authorizationId: 'a1', reason: '刹车异响', inspectTarget: '磨损深度与变形',
      source: 'manual', sourceItemName: '刹车片', result: 'abnormal', finding: '磨损接近极限'
    }],
    quotes: [{
      id: 'q1', kind: 'main', status: 'confirmed', version: 1, totalCents: 70000, confirmedAt: new Date('2026-12-19T04:00:00Z'),
      uncheckedSnapshot: [{ name: '空调滤芯', groupName: '滤芯', reason: '车主未授权拆检' }],
      lines: [
        {
          id: 'l1', kind: 'repair', name: '前刹车片更换', qty: 1, supplyType: 'parts', partSource: 'store',
          partBrand: '博世', partModel: 'P1', warranty: '配件质保 12 个月', priceCents: 50000, decision: 'agree',
          partsFeeCents: 35000, laborFeeCents: 15000, feeSplitNote: '含工时', evidenceNote: '检测发现厚度不足'
        },
        {
          id: 'l2', kind: 'inspection', name: '深度诊断/拆检费', qty: 1, supplyType: 'service', priceCents: 20000,
          decision: 'agree', feeTerms: '拆检不修抵扣 200 元'
        },
        {
          id: 'l3', kind: 'repair', name: '四轮定位', qty: 1, supplyType: 'service', priceCents: 12000, decision: 'defer',
          decisionNote: '下次保养再做'
        }
      ]
    }],
    repairWorks: [{
      quoteLineId: 'l1', name: '前刹车片更换', qty: 1, note: '更换前片并复紧', completedAt: new Date('2026-12-20T05:00:00Z'),
      actionBasis: 'confirmed_fault', actionBasisNote: '厚度不足已拍照', oldPartsStatus: 'take', oldPartsNote: '车主带走旧片'
    }]
  });
  const facts = buildFacts(order);
  assert.equal(facts.stageKey, 'done');
  assert.equal(facts.precheckCompleted, true);
  assert.equal(facts.quotes.length, 1);
  const quote = facts.quotes[0];
  assert.equal(quote.statusLabel, '已确认');
  assert.equal(quote.lines.length, 3);
  assert.equal(quote.lines[0].name, '前刹车片更换');
  assert.equal(quote.lines[0].amount, '500.00');
  assert.equal(quote.lines[0].partBrand, '博世');
  assert.equal(quote.lines[0].evidenceNote, '检测发现厚度不足');
  assert.deepEqual(quote.lines[0].feeSplit, { partsFee: '350.00', laborFee: '150.00', otherFee: '0.00' });
  assert.equal(quote.lines[1].name, '深度诊断/拆检费');
  assert.equal(quote.lines[1].kind, 'inspection');
  assert.equal(quote.lines[1].feeTermsText, '拆检不修抵扣 200 元');
  assert.equal(quote.lines[2].decision, 'defer');
  assert.equal(quote.lines[2].decisionNote, '下次保养再做');

  assert.equal(facts.inspectionItems.length, 3, '正常项也提供给 AI，才能判断报价有无检测依据');
  assert.equal(facts.inspectionItems[1].resultLabel, '正常');
  assert.equal(facts.inspectionItems[2].handlingLabel, '现在必须做');
  assert.deepEqual(facts.uncheckedItems, [{ name: '空调滤芯', reason: '车主未授权拆检' }]);
  assert.equal(facts.teardownInvolved, true);
  assert.equal(facts.diagnosticAuthorizations.length, 1);
  assert.equal(facts.diagnosticAuthorizations[0].kindLabel, '拆检');
  assert.equal(facts.diagnosticAuthorizations[0].amount, '200.00');
  assert.equal(facts.diagnosticAuthorizations[0].feeTermsText, '拆检不修抵扣 200 元');
  assert.deepEqual(facts.diagnosticAuthorizations[0].parts, ['前刹车盘']);
  assert.equal(facts.teardownItems.length, 1);
  assert.equal(facts.teardownItems[0].authorizationStatusLabel, '车主已确认');
  assert.equal(facts.teardownItems[0].inspectTarget, '磨损深度与变形');
  assert.equal('actionBasisLabel' in facts.works[0], false, '车主端施工判断不再依赖处理依据');
  assert.equal(facts.works[0].note, '更换前片并复紧');
  assert.equal(facts.works[0].oldPartsLabel, '车主带走');
  assert.equal(facts.works[0].completed, true);
  assert.equal(facts.quality.statusLabel, '竣工检验通过');
  assert.equal(facts.quality.projectResults[0].resultLabel, '检验正常');
  assert.equal(facts.quality.checks[0].resultLabel, '检验正常');
  assert.equal(facts.quality.checks[2].resultLabel, '不适用');
  assert.equal(facts.quality.finalChecks.torque, true);
  assert.equal(facts.quality.roadTestResult, '路试刹车正常');
  assert.equal(facts.quality.roadTestDistanceKm, 3);
  assert.equal(facts.deliveryReport.completedItems, '更换前刹车片');
  assert.equal(facts.deliveryReport.oldParts, '车主带走');
  assert.equal(facts.deliveryReport.finalMileage, 52010);

  const serialized = JSON.stringify(facts);
  assert.doesNotMatch(serialized, /浙A|SECRET|13800000000|张三/);
});

test('提示词按阶段给出实质分析口径：报价对照检测与拆检，交车判断施工合理性', () => {
  const prechecked = { precheckCompletedAt: new Date('2026-12-19T02:00:00Z') };
  const quotePrompt = buildPrompt('这个拆检有必要吗？', buildFacts(makeOrder({
    ...prechecked,
    quotes: [{ id: 'q1', kind: 'main', status: 'sent', version: 1, totalCents: 50000, lines: [] }]
  })));
  assert.match(quotePrompt, /正在确认报价单/);
  assert.match(quotePrompt, /检测项目、拆检授权\/拆检项与报价明细/);
  assert.match(quotePrompt, /是否有必要/);
  assert.match(quotePrompt, /拆检可能带来的费用、工时/);
  assert.match(quotePrompt, /本单未记录，无法确认/);
  assert.match(quotePrompt, /收费合理性必须正面回答/);
  assert.match(quotePrompt, /不得表示会转交门店/);
  assert.doesNotMatch(quotePrompt, /不给价格结论|handoff/);
  assert.match(quotePrompt, /不下安全结论/);
  assert.match(quotePrompt, /不替车主做决定/);

  const deliveryPrompt = buildPrompt('施工合不合理？', buildFacts(makeOrder({
    ...prechecked,
    deliveredAt: new Date('2026-12-20T08:00:00Z')
  })));
  assert.match(deliveryPrompt, /交车\/交付阶段/);
  assert.match(deliveryPrompt, /实际施工记录/);
  assert.match(deliveryPrompt, /竣工检验、路试和交车记录/);
  assert.match(deliveryPrompt, /施工范围与验证是否合理/);
  assert.match(deliveryPrompt, /报价单是施工的唯一依据/);
  assert.match(deliveryPrompt, /施工合理性也必须正面回答/);
  assert.match(deliveryPrompt, /质保约定/);
  assert.doesNotMatch(deliveryPrompt, /正在确认报价单/);

  const donePrompt = buildPrompt('实际施工和确认报价一致吗？', buildFacts(makeOrder({
    ...prechecked,
    repairCompletedAt: new Date('2026-12-20T06:00:00Z'),
    qualityStatus: 'pending'
  })));
  assert.match(donePrompt, /竣工检验、结算或待交车阶段/);

  const repairPrompt = buildPrompt('什么时候能取车？', buildFacts(makeOrder(prechecked)));
  assert.match(repairPrompt, /施工或收尾阶段/);

  const intakePrompt = buildPrompt('什么时候能出报价？', buildFacts(makeOrder({ quotes: [] })));
  assert.match(intakePrompt, /接车\/检查阶段/);
});
