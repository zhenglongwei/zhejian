const test = require('node:test')
const assert = require('node:assert/strict')
const { normalizeFinalInspectionItems } = require('./repair-order.service')

const works = [
  { id: 'work_1', name: '更换下摆臂' },
  { id: 'work_2', name: '更换刹车片' },
]

test('final inspection covers every work exactly once', () => {
  const items = normalizeFinalInspectionItems(
    [
      { workId: 'work_1', result: 'pass', note: '65 N·m' },
      { workId: 'work_2', result: 'fail', note: '间隙超标' },
    ],
    works,
  )
  assert.equal(items.length, 2)
  assert.equal(items[0].name, '更换下摆臂')
  assert.equal(items[1].result, 'fail')
})

test('final inspection rejects missing, duplicate or invalid results', () => {
  assert.throws(() =>
    normalizeFinalInspectionItems([{ workId: 'work_1', result: 'pass' }], works),
  )
  assert.throws(() =>
    normalizeFinalInspectionItems(
      [
        { workId: 'work_1', result: 'pass' },
        { workId: 'work_1', result: 'pass' },
      ],
      works,
    ),
  )
  assert.throws(() =>
    normalizeFinalInspectionItems(
      [
        { workId: 'work_1', result: 'ok' },
        { workId: 'work_2', result: 'pass' },
      ],
      works,
    ),
  )
})
