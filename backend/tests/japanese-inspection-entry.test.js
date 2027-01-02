const test = require('node:test');
const assert = require('node:assert/strict');
const { inspectionSchema } = require('../src/schemas/order');

test('预检检查项落库校验接受实测值与换修调紧清加六种建议动作', () => {
  for (const action of ['replace', 'repair', 'adjust', 'tighten', 'clean', 'refill', '']) {
    const parsed = inspectionSchema.parse({ items: [{ name: '制动片与制动盘厚度', result: 'abnormal', handling: 'now', action, measure: '2.5' }] });
    assert.equal(parsed.items[0].action, action);
    assert.equal(parsed.items[0].measure, '2.5');
  }
  assert.throws(() => inspectionSchema.parse({ items: [{ name: '制动片与制动盘厚度', action: 'further' }] }), '非六字建议动作被拒绝');
  assert.throws(() => inspectionSchema.parse({ items: [{ name: '制动片与制动盘厚度', measure: 'x'.repeat(41) }] }), '实测值限 40 字');
});

test('车主报告判定依据使用商家录入的实测值并命中本地规则表（运行时零模型）', () => {
  const { standardBasisOf } = require('../../constants/detection-standards');
  const basis = standardBasisOf({ brand: '丰田', name: '制动片与制动盘厚度', value: '0.8' });
  assert.ok(basis, '实测 0.8mm 低于厂家磨损极限应命中依据');
  assert.ok(/丰田|厂家标准/.test(JSON.stringify(basis)), '依据带品牌或厂家标准级别');
  assert.equal(standardBasisOf({ brand: '丰田', name: '制动片与制动盘厚度', value: '6' }), null, '实测充足时不算触发依据');
});
