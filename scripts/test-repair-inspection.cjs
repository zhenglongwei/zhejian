/**
 * 维修检测清单 v1 · 规则层测试（纯函数，无 DB / 无网络）
 * 覆盖：关键词单类命中、多类合并去重、未命中回落、AI 归类白名单、清单结构
 * 运行：node scripts/test-repair-inspection.cjs
 */
const assert = require('assert')
const path = require('path')

const rules = require(path.resolve(__dirname, '..', 'backend', 'src', 'utils', 'repair-inspection-rules'))
const C = require(path.resolve(__dirname, '..', 'constants', 'repair-inspection'))

let passed = 0
function test(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (e) {
    console.error(`  FAIL ${name}`)
    throw e
  }
}

console.log('[repair-inspection] rules')

test('单类关键词命中：刹车', () => {
  const r = rules.classifyByKeyword('刹车有点软，踩不住')
  assert(r, '应有结果')
  assert.deepStrictEqual(r.categoryKeys, ['brake'])
  assert.strictEqual(r.matchedBy, C.REPAIR_INSPECTION_MATCH.KEYWORD)
  assert(r.items.some((i) => i.key === 'brake_pad'))
})

test('多类命中合并：刹车异响 + 高速抖', () => {
  const r = rules.classifyByKeyword('刹车有异响，开快了还抖')
  assert(r)
  const keys = r.categoryKeys
  assert(keys.includes('brake'), '应含刹车')
  assert(keys.includes('noise'), '应含异响')
  assert(keys.includes('vibration'), '应含抖动')
  // 合并后 key 唯一
  const itemKeys = r.items.map((i) => i.key)
  assert.strictEqual(new Set(itemKeys).size, itemKeys.length)
})

test('重复类别不会重复出检查项', () => {
  const once = rules.resolveItems(['brake'])
  const twice = rules.resolveItems(['brake', 'brake'])
  assert.strictEqual(twice.length, once.length)
})

test('关键词未命中返回 null', () => {
  assert.strictEqual(rules.classifyByKeyword('帮我看一下'), null)
  assert.strictEqual(rules.classifyByKeyword(''), null)
})

test('未命中回落通用检查', () => {
  const r = rules.buildInspection({ text: '随便看看' })
  assert.strictEqual(r.matchedBy, C.REPAIR_INSPECTION_MATCH.FALLBACK)
  assert.deepStrictEqual(r.categoryKeys, ['general'])
  assert(r.items.length > 0)
})

test('清单项结构含判定与照片字段', () => {
  const r = rules.classifyByKeyword('空调不凉')
  assert(r)
  assert.strictEqual(r.categories[0].label, '空调系统')
  r.items.forEach((item) => {
    assert(item.key && item.label, 'key/label 必填')
    assert.strictEqual(item.result, '', '初始未判定')
    assert.strictEqual(item.note, '')
    assert(Array.isArray(item.photos))
  })
})

test('AI 归类只保留白名单 key 并去重', () => {
  const keys = rules.parseAiCategoryKeys('{"categories":["brake","brake","made_up","noise"]}')
  assert.deepStrictEqual(keys, ['brake', 'noise'])
})

test('AI 归类自造 key 全部丢弃', () => {
  assert.deepStrictEqual(rules.parseAiCategoryKeys('{"categories":["a","b"]}'), [])
  assert.deepStrictEqual(rules.parseAiCategoryKeys('not json'), [])
})

test('AI 归类最多取 3 个类别', () => {
  const keys = rules.parseAiCategoryKeys('{"categories":["brake","noise","ac","leak"]}')
  assert.strictEqual(keys.length, C.REPAIR_INSPECTION_MAX_AI_CATEGORIES)
})

test('知识库：类别与检查项 key 全局唯一', () => {
  const categories = C.REPAIR_INSPECTION_CATEGORIES
  assert(categories.length >= 8, '至少覆盖 8 类诉求')
  const keys = categories
    .reduce((all, c) => all.concat((c.items || []).map((i) => i.key)), [])
    .concat(C.REPAIR_INSPECTION_FALLBACK.items.map((i) => i.key))
  assert.strictEqual(new Set(keys).size, keys.length, '存在重复 item key')
  categories.forEach((c) => {
    assert(c.key && c.label, '类别 key/label 必填')
    assert(Array.isArray(c.keywords) && c.keywords.length, `类别 ${c.key} 缺少关键词`)
    assert(Array.isArray(c.items) && c.items.length, `类别 ${c.key} 缺少检查项`)
  })
})

test('判定常量齐全', () => {
  const results = Object.values(C.REPAIR_INSPECTION_RESULT)
  assert.strictEqual(results.length, 3)
  results.forEach((r) => {
    assert(C.REPAIR_INSPECTION_RESULT_LABEL[r], `缺少 ${r} 文案`)
    assert(C.REPAIR_INSPECTION_RESULT_TONE[r], `缺少 ${r} 色调`)
  })
})

console.log(`\n[repair-inspection] ${passed} 项通过`)
