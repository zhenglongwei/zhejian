const test = require('node:test');
const assert = require('node:assert/strict');

const {
  sectionsFor,
  buildFullPrompt,
  draftReport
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
    roadTestDistanceKm: 0, roadTestResult: '本次未安排道路试验',
    inspectionItems: [{ id: 'i1', name: '轮胎', result: 'abnormal', handling: 'observe', note: '建议后续观察' }],
    quotes: [{ id: 'q1', status: 'confirmed', kind: 'main', totalCents: 50000, lines: [line] }],
    supplements: [],
    repairWorks: [{ quoteLineId: 'l1', name: line.name, note: '已更换前片', completedAt: new Date() }],
    settlement: {
      kind: 'repair', status: 'settled', quoteTotalCents: 50000,
      inspectionDiscountCents: 0, otherDiscountCents: 0, dueCents: 50000,
      paidCents: 50000, paymentMethod: 'wechat', differenceReason: '', note: ''
    },
    ...patch
  };
}

const auth = { storeId: 's_001' };

function aiConfig() {
  return { baseUrl: 'https://ai.test/v1', apiKey: 'x', model: 'test', timeoutMs: 1000 };
}

test('全文起草覆盖维修单全部段落，仅诊断单只起草费用说明', () => {
  assert.deepEqual(sectionsFor(makeOrder()), ['completed', 'quality', 'unprocessed', 'warranty', 'settlement']);
  const diagnosis = makeOrder({ settlement: { kind: 'diagnosis_only', status: 'settled' } });
  assert.deepEqual(sectionsFor(diagnosis), ['settlement']);
});

test('全文提示词一次覆盖各段事实，且不包含车牌、手机号、车架号和车主姓名', () => {
  const prompt = buildFullPrompt(makeOrder(), sectionsFor(makeOrder()));
  ['已完成项目', '返工与质量记录', '本次未处理', '质保与后续', '费用与结算说明'].forEach((title) => {
    assert.ok(prompt.includes(title), `缺少段落 ${title}`);
  });
  assert.doesNotMatch(prompt, /SECRET|13800000000|张三|浙A/);
  assert.match(prompt, /只能照抄/);
  assert.match(prompt, /不输出车牌、手机号、车架号或车主身份/);
  assert.match(prompt, /"sections":\{"completed"/);
});

test('未配置模型时全文按本单事实起草初稿，明确不是 AI 且仍需店员核对', async () => {
  const result = await draftReport('o1', auth, { order: makeOrder(), config: { baseUrl: '', apiKey: '' } });
  assert.equal(result.aiUsed, false);
  assert.equal(result.sections.length, 5);
  assert.equal(result.sections.every((section) => section.local === true), true);
  assert.match(result.notice, /核对/);
  const completed = result.sections.find((section) => section.section === 'completed');
  assert.match(completed.text, /前刹车片更换/);
  const settlement = result.sections.find((section) => section.section === 'settlement');
  assert.match(settlement.text, /500.00/);
});

test('配置模型时一次起草全文：AI 段落脱敏，模型漏掉的段落退回本单事实初稿', async () => {
  let body = null;
  const result = await draftReport('o1', auth, {
    order: makeOrder(),
    config: aiConfig(),
    fetchImpl: async (url, options) => {
      body = JSON.parse(options.body);
      return {
        ok: true,
        async json() {
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  sections: {
                    completed: '已更换前刹车片，车牌浙A12345，联系电话13800000000。',
                    quality: '',
                    unprocessed: '轮胎暂时不用管，建议后续观察。',
                    warranty: '前刹车片配件质保 12 个月。',
                    settlement: '应收 500.00 元，实收 500.00 元，微信支付。'
                  },
                  reason: '依据施工记录与结算单'
                })
              }
            }]
          };
        }
      };
    }
  });
  assert.equal(result.aiUsed, true);
  assert.equal(body.messages.length, 1, '全文只调用一次模型');
  const byKey = new Map(result.sections.map((section) => [section.section, section]));
  assert.equal(byKey.get('completed').local, false);
  assert.doesNotMatch(byKey.get('completed').text, /浙A12345|13800000000/);
  assert.match(byKey.get('completed').text, /\[车牌已隐藏\]|\*\*\*\*\*\*\*\*\*\*\*/);
  assert.equal(byKey.get('quality').local, true, '模型漏掉的段落退回本单事实初稿');
  assert.match(byKey.get('quality').text, /返工 1 次/);
  assert.equal(byKey.get('settlement').local, false);
  assert.equal(byKey.get('completed').reason, '依据施工记录与结算单');
});

test('模型不可用或返回不可解析时，全文退回本单事实初稿并写明原因', async () => {
  const failed = await draftReport('o1', auth, {
    order: makeOrder(),
    config: aiConfig(),
    fetchImpl: async () => ({ ok: false, status: 500, async json() { return {}; } })
  });
  assert.equal(failed.aiUsed, false);
  assert.equal(failed.sections.length, 5);
  assert.match(failed.fallbackReason, /AI 暂时不可用/);

  const garbage = await draftReport('o1', auth, {
    order: makeOrder(),
    config: aiConfig(),
    fetchImpl: async () => ({
      ok: true,
      async json() { return { choices: [{ message: { content: 'not json at all' } }] }; }
    })
  });
  assert.equal(garbage.aiUsed, false);
  assert.match(garbage.fallbackReason, /不完整/);
  assert.equal(garbage.sections.every((section) => section.local === true), true);
});

test('起草不写工单：未结算、已交车、已结束的工单不能起草全文', async () => {
  await assert.rejects(
    () => draftReport('o1', auth, { order: makeOrder({ settlement: { kind: 'repair', status: 'pending' } }), config: { baseUrl: '', apiKey: '' } }),
    /结算完成后才能起草/
  );
  await assert.rejects(
    () => draftReport('o1', auth, { order: makeOrder({ deliveredAt: new Date() }), config: { baseUrl: '', apiKey: '' } }),
    /已归档/
  );
  await assert.rejects(
    () => draftReport('o1', auth, { order: makeOrder({ cancelledAt: new Date() }), config: { baseUrl: '', apiKey: '' } }),
    /已结束/
  );
});

test('起草只读工单事实：不改施工、结算和交车记录', async () => {
  const order = makeOrder();
  const before = JSON.stringify({
    works: order.repairWorks,
    settlement: order.settlement,
    report: order.report,
    deliveredAt: order.deliveredAt
  });
  await draftReport('o1', auth, { order, config: { baseUrl: '', apiKey: '' } });
  assert.equal(JSON.stringify({
    works: order.repairWorks,
    settlement: order.settlement,
    report: order.report,
    deliveredAt: order.deliveredAt
  }), before);
});
