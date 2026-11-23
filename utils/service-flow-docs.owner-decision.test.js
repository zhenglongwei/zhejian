const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  quoteLineAgreed,
  collectConfirmedQuoteLines,
  buildQuoteLedger,
  normalizeQuoteLine,
} = require('./service-flow-docs')

function quoteNode(id, lines, extra = {}) {
  return {
    id,
    kind: 'quote_confirm',
    sortOrder: extra.sortOrder || 0,
    insertedReason: extra.insertedReason || '',
    content: { lines },
    document: { status: extra.status || 'confirmed' },
  }
}

test('逐项授权：未表态按同意，暂缓 / 拒绝不算同意', () => {
  assert.equal(quoteLineAgreed({}), true)
  assert.equal(quoteLineAgreed({ decision: 'agree' }), true)
  assert.equal(quoteLineAgreed({ decision: 'defer' }), false)
  assert.equal(quoteLineAgreed({ decision: 'reject' }), false)
  assert.equal(quoteLineAgreed({ ownerDecision: 'reject' }), false)
})

test('报价行标准化保留授权结果与原因', () => {
  const line = normalizeQuoteLine({
    id: 'q1',
    name: '更换前制动片',
    amount: '1240',
    decision: 'defer',
    decisionNote: '先观察一个保养周期',
    decidedAt: '2026-11-23T08:00:00.000Z',
  })
  assert.equal(line.decision, 'defer')
  assert.equal(line.decisionNote, '先观察一个保养周期')
  assert.equal(line.decidedAt, '2026-11-23T08:00:00.000Z')
})

test('已确认报价只把同意的行播种进施工', () => {
  const nodes = [
    quoteNode('n_quote', [
      { id: 'q1', name: '更换气门室盖垫', amount: '2860', decision: 'agree' },
      { id: 'q2', name: '更换前制动片', amount: '1240', decision: 'defer' },
      { id: 'q3', name: '更换火花塞', amount: '480', decision: 'reject' },
    ]),
  ]
  const lines = collectConfirmedQuoteLines(nodes)
  assert.equal(lines.length, 1)
  assert.equal(lines[0].name, '更换气门室盖垫')
  assert.equal(lines[0].decision, 'agree')
})

test('已确认报价账本：暂缓 / 拒绝不计入已确认金额', () => {
  const nodes = [
    quoteNode('n_quote', [
      { id: 'q1', name: '更换气门室盖垫', amount: '2860', decision: 'agree' },
      { id: 'q2', name: '更换前制动片', amount: '1240', decision: 'defer' },
      { id: 'q3', name: '更换火花塞', amount: '480', decision: 'reject' },
    ]),
  ]
  const ledger = buildQuoteLedger(nodes)
  assert.equal(ledger.lines.length, 3)
  assert.equal(ledger.confirmedLines.length, 1)
  assert.equal(ledger.total, 4580)
  assert.equal(ledger.confirmedTotal, 2860)

  const brake = ledger.lines.find((line) => line.name === '更换前制动片')
  assert.equal(brake.decision, 'defer')
  assert.equal(brake.agree, false)
  assert.equal(brake.confirmed, false)
})

test('历史报价没有授权字段时仍视为全部同意', () => {
  const nodes = [
    quoteNode('n_quote', [
      { id: 'q1', name: '更换气门室盖垫', amount: '2860' },
      { id: 'q2', name: '更换前制动片', amount: '1240' },
    ]),
  ]
  assert.equal(collectConfirmedQuoteLines(nodes).length, 2)
  assert.equal(buildQuoteLedger(nodes).confirmedTotal, 4100)
})
