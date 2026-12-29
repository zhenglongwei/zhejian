const test = require('node:test');
const assert = require('node:assert/strict');
const { findBrandConflict, canonicalBrand } = require('../../constants/vehicle-brands');
const { isValidPartModel } = require('../../utils/quote-line');
const { assertQuoteLines } = require('../src/domain/rules');
const { meaningfulWorkNote, quoteFacts } = require('../src/services/case-generation-service');

test('品牌与车型一致性：品牌大众车型写宝马会被拦，同品牌别名和普通车系不受影响', () => {
  assert.equal(findBrandConflict('大众', '宝马'), '宝马');
  assert.equal(findBrandConflict('大众', '宝马3系'), '宝马');
  assert.equal(findBrandConflict('丰田', '本田雅阁'), '本田');
  assert.equal(findBrandConflict('大众', '朗逸'), '');
  assert.equal(findBrandConflict('宝马', '宝马3系'), '');
  assert.equal(findBrandConflict('华晨宝马', '3系'), '');
  assert.equal(findBrandConflict('上汽大众', '途观L'), '');
  assert.equal(findBrandConflict('一汽-大众', '速腾'), '');
  assert.equal(findBrandConflict('比亚迪', '宋PLUS'), '');
  assert.equal(findBrandConflict('长城', '哈弗H6'), '');
  assert.equal(findBrandConflict('', '宝马3系'), '');
  assert.equal(canonicalBrand('上汽大众'), '大众');
});

test('配件型号校验：ll、xx、无、纯符号一律拒收，正常型号和留空放行', () => {
  for (const bad of ['ll', 'xx', 'AA', '无', '暂无', '---', '.', '—', 'test', 'xxx', 'N/A']) {
    assert.equal(isValidPartModel(bad), false, `${bad} 应被拒收`);
  }
  for (const good of ['', '0W-20', 'EF-25', '5W-30', 'BOSCH F026', '曼牌 W712/95']) {
    assert.equal(isValidPartModel(good), true, `${good} 应放行`);
  }
  const line = { kind: 'repair', name: '更换机油', qty: 1, price: 40000, supplyType: 'parts', partSource: 'store', partModel: 'll' };
  assert.throws(() => assertQuoteLines([line], []), /看不出具体型号/);
  assert.doesNotThrow(() => assertQuoteLines([{ ...line, partModel: '0W-20' }], []));
  assert.doesNotThrow(() => assertQuoteLines([{ ...line, partModel: '' }], []));
  // 纯服务/工时行不校验配件型号（前端切换保留的残留值不会拦路）
  assert.doesNotThrow(() => assertQuoteLines([{ kind: 'repair', name: '更换机油', qty: 1, price: 40000, supplyType: 'service', partModel: 'll' }], []));
});

test('施工说明去重：只重复项目名或状态的不进正文，有实际内容的保留', () => {
  assert.equal(meaningfulWorkNote('更换机油', '更换机油'), '');
  assert.equal(meaningfulWorkNote('更换机油滤清器', '更换机滤'), '');
  assert.equal(meaningfulWorkNote('更换机油', '已更换'), '');
  assert.equal(meaningfulWorkNote('更换机油', '更换机油（美孚 0W-20）'), '');
  assert.equal(meaningfulWorkNote('更换前刹车片', '路试正常'), '路试正常');
  assert.equal(meaningfulWorkNote('更换机油', '加注 4.5 升 0W-20，扭矩 25N·m'), '加注 4.5 升 0W-20，扭矩 25N·m');
  assert.equal(meaningfulWorkNote('更换机油', ''), '');
});

test('案例报价：含配件行带品牌型号，费用构成里工时费单独带出，纯服务行不显示残留配件', () => {
  const order = {
    quotes: [{
      id: 'q1', status: 'confirmed', kind: 'main', version: 1,
      lines: [
        {
          id: 'l1', kind: 'repair', name: '更换机油', qty: 1, priceCents: 45000, decision: 'agree',
          supplyType: 'parts', partSource: 'store', partBrand: '美孚', partModel: '0W-20', warranty: '6 个月',
          partsFeeCents: 35000, laborFeeCents: 10000, otherFeeCents: 0
        },
        {
          id: 'l2', kind: 'repair', name: '更换机油滤清器', qty: 1, priceCents: 5000, decision: 'agree',
          supplyType: 'service', partBrand: '博世', partModel: '残值'
        }
      ]
    }],
    settlement: { paidCents: 50000, inspectionDiscountCents: 0, otherDiscountCents: 0 },
    inspectionItems: [], repairWorks: []
  };
  const facts = quoteFacts(order);
  assert.equal(facts.items[0].name, '更换机油（美孚 / 0W-20）');
  assert.equal(facts.items[0].partModel, '0W-20');
  assert.equal(facts.items[0].warranty, '6 个月');
  assert.deepEqual(facts.items[0].feeSplit, { partsFeeCents: 35000, laborFeeCents: 10000, otherFeeCents: 0, note: '' });
  assert.equal(facts.items[1].name, '更换机油滤清器');
  assert.equal(facts.items[1].partBrand, '');
  assert.equal(facts.items[1].partModel, '');
  assert.equal(facts.items[1].feeSplit, null);
});