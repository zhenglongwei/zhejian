const assert = require('node:assert/strict')
const { test } = require('node:test')
const { parseRecognitionOutput } = require('./repair-inspection.service')

test('recognition parser returns editable project fields and associated source photos', () => {
  const photos = ['https://cdn.example.com/1.jpg', 'https://cdn.example.com/2.jpg']
  const result = parseRecognitionOutput(
    JSON.stringify({
      items: [
        {
          title: '前轮制动',
          diagnosis: '前刹车片磨损',
          decision: 'repair',
          plan: '更换前刹车片',
          photoIndexes: [1, 2],
          amount: 480,
          partBrand: '不应透出',
        },
      ],
    }),
    photos,
  )
  assert.deepEqual(result, {
    items: [
      {
        title: '前轮制动',
        diagnosis: '前刹车片磨损',
        plan: '需处理：更换前刹车片',
        evidence: photos,
      },
    ],
    guidance: [],
  })
  assert.equal('amount' in result.items[0], false)
  assert.equal('partBrand' in result.items[0], false)
})

test('recognition parser accepts fenced json and drops invalid rows or photo indexes', () => {
  const result = parseRecognitionOutput(
    '```json\n{"items":[{"name":"制动液","description":"含水量高","decision":"repair","advice":"更换制动液","photo_indexes":[2,0,9]},{"title":""}]}\n```',
    ['https://cdn.example.com/1.jpg'],
  )
  assert.deepEqual(result, {
    items: [{ title: '制动液', diagnosis: '含水量高', plan: '需处理：更换制动液', evidence: [] }],
    guidance: [],
  })
})

test('recognition parser preserves concrete no-repair and more-evidence conclusions', () => {
  const result = parseRecognitionOutput(
    JSON.stringify({
      items: [
        {
          title: '前制动盘',
          diagnosis: '制动盘厚度实测 28.2 mm，高于 26 mm 下限',
          decision: 'monitor',
          plan: '本次不更换；每 1 万公里复测厚度',
        },
        {
          title: '机油滤芯',
          diagnosis: '照片仅见滤芯外观，无法确认内部堵塞程度',
          decision: 'inspect',
          plan: '补拍新旧滤芯剖面对比，或由店员手动描述换下的滤芯状态',
        },
      ],
    }),
    ['https://cdn.example.com/1.jpg'],
  )
  assert.deepEqual(result.items.map((row) => row.plan), [
    '暂不处理：本次不更换；每 1 万公里复测厚度',
    '需补充检测：补拍新旧滤芯剖面对比，或由店员手动描述换下的滤芯状态',
  ])
  assert.deepEqual(result.guidance, [])
})

test('recognition parser infers decision when model omits it', () => {
  const photos = ['1.jpg', '2.jpg', '3.jpg', '4.jpg']
  const result = parseRecognitionOutput(
    JSON.stringify({
      items: [
        {
          title: '底盘悬挂系统维修',
          diagnosis: '下摆臂胶套老化开裂，摆臂整体拆卸更换。',
          plan: '更换下摆臂总成。',
          photoIndexes: [1, 2, 3, 4],
        },
      ],
    }),
    photos,
  )
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].plan, '需处理：更换下摆臂总成。')
  assert.deepEqual(result.items[0].evidence, photos)
  assert.deepEqual(result.guidance, [])
})

test('recognition parser turns vague rows into actionable guidance instead of dropping them', () => {
  const result = parseRecognitionOutput(
    JSON.stringify({
      items: [
        {
          title: '制动系统',
          diagnosis: '拆卸轮胎后检查制动盘及悬挂部件状态。',
          decision: 'repair',
          plan: '根据实际磨损情况判断是否需要更换或维修。',
        },
        {
          title: '机油滤芯',
          diagnosis: '对比新旧机油滤芯，检查滤芯堵塞及脏污程度。',
          decision: 'repair',
          plan: '建议定期更换机油滤芯以保障润滑系统清洁。',
        },
      ],
    }),
    ['https://cdn.example.com/1.jpg'],
  )
  assert.deepEqual(result.items, [])
  assert.equal(result.guidance.length, 2)
  assert.match(result.guidance[0], /制动系统/)
  assert.match(result.guidance[0], /补拍清晰特写|描述实际现象/)
  assert.match(result.guidance[1], /机油滤芯/)
})

test('recognition parser reports unclear photos with reasons', () => {
  const photos = ['1.jpg', '2.jpg', '3.jpg', '4.jpg']
  const result = parseRecognitionOutput(
    JSON.stringify({
      items: [
        {
          title: '前制动片',
          diagnosis: '前刹车片剩余厚度约 2 mm',
          decision: 'repair',
          plan: '更换前刹车片',
          photoIndexes: [1, 2],
        },
      ],
      unclearPhotos: [
        { index: 3, reason: '画面过暗，无法确认漏油位置' },
        { index: 9, reason: '越界图片' },
      ],
    }),
    photos,
  )
  assert.equal(result.items.length, 1)
  assert.equal(result.guidance.length, 1)
  assert.match(result.guidance[0], /图 3/)
  assert.match(result.guidance[0], /画面过暗/)
  assert.doesNotMatch(result.guidance[0], /图 9/)
})

test('recognition parser returns empty result for invalid model output', () => {
  assert.deepEqual(parseRecognitionOutput('not json', ['https://cdn.example.com/1.jpg']), {
    items: [],
    guidance: [],
  })
  assert.deepEqual(parseRecognitionOutput('{"items":{}}', []), { items: [], guidance: [] })
})
