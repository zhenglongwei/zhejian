const test = require('node:test')
const assert = require('node:assert/strict')
const { parseRecognitionOutput } = require('./repair-inspection.service')

test('recognition parser returns editable project fields and associated source photos', () => {
  const photos = ['https://cdn.example.com/1.jpg', 'https://cdn.example.com/2.jpg']
  const rows = parseRecognitionOutput(
    JSON.stringify({
      items: [
        {
          title: '前轮制动',
          diagnosis: '前刹车片磨损',
          plan: '更换前刹车片',
          photoIndexes: [1, 2],
          amount: 480,
          partBrand: '不应透出',
        },
      ],
    }),
    photos,
  )
  assert.deepEqual(rows, [
    {
      title: '前轮制动',
      diagnosis: '前刹车片磨损',
      plan: '更换前刹车片',
      evidence: photos,
    },
  ])
  assert.equal('amount' in rows[0], false)
  assert.equal('partBrand' in rows[0], false)
})

test('recognition parser accepts fenced json and drops invalid rows or photo indexes', () => {
  const rows = parseRecognitionOutput(
    '```json\n{"items":[{"name":"制动液","description":"含水量高","advice":"更换制动液","photo_indexes":[2,0,9]},{"title":""}]}\n```',
    ['https://cdn.example.com/1.jpg'],
  )
  assert.deepEqual(rows, [{ title: '制动液', diagnosis: '含水量高', plan: '更换制动液', evidence: [] }])
})

test('recognition parser returns empty list for invalid model output', () => {
  assert.deepEqual(parseRecognitionOutput('not json', ['https://cdn.example.com/1.jpg']), [])
  assert.deepEqual(parseRecognitionOutput('{"items":{}}', []), [])
})
