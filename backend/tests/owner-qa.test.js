const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildFacts,
  buildPrompt,
  parseAnswer,
  QUESTION_MAX,
  ANSWER_MAX,
  HANDOFF_TEXT,
  AI_UNAVAILABLE_TEXT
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
  assert.deepEqual(facts.settlement, { due: '500.00', paid: '500.00', method: 'wechat' });
});

test('提示词写死红线与转交规则，并只发送本单事实和车主问题', () => {
  const facts = buildFacts(makeOrder());
  const prompt = buildPrompt('这钱值不值？', facts);
  assert.match(prompt, /不给价格结论/);
  assert.match(prompt, /不下安全结论/);
  assert.match(prompt, /不替车主做决定/);
  assert.match(prompt, /handoff 填 true/);
  assert.match(prompt, /金额、质保、施工状态只能照抄本单事实/);
  assert.match(prompt, /不输出车牌、手机号、车架号或车主身份信息/);
  assert.match(prompt, /车主问题：这钱值不值？/);
  assert.doesNotMatch(prompt, /浙A|SECRET|13800000000|张三/);
});

test('模型答复解析：正常答复、转交、代码块包裹和无效内容都能识别', () => {
  assert.deepEqual(parseAnswer('{"answer":"本单已完成前刹车片更换。","handoff":false,"reason":""}'), {
    answer: '本单已完成前刹车片更换。',
    handoff: false,
    reason: ''
  });
  const handoff = parseAnswer('{"answer":"","handoff":true,"reason":"交车时间需要门店确认"}');
  assert.equal(handoff.handoff, true);
  assert.equal(handoff.reason, '交车时间需要门店确认');
  const fenced = parseAnswer('```json\n{"answer":"可以参考本单质检记录。","handoff":false}\n```');
  assert.equal(fenced.answer, '可以参考本单质检记录。');
  assert.equal(parseAnswer('not json'), null);
  assert.equal(parseAnswer(''), null);
  const tooLong = parseAnswer(JSON.stringify({ answer: '答'.repeat(ANSWER_MAX + 100), handoff: false }));
  assert.equal(tooLong.answer.length, ANSWER_MAX);
});

test('转交话术不含任何价格、安全或决定结论', () => {
  [HANDOFF_TEXT, AI_UNAVAILABLE_TEXT].forEach((text) => {
    assert.match(text, /转交门店/);
    assert.doesNotMatch(text, /值|安全|建议您|必须/);
  });
  assert.ok(QUESTION_MAX >= 100 && QUESTION_MAX <= 500);
});
