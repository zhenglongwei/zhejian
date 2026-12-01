const test = require('node:test')
const assert = require('node:assert/strict')
const { buildSettlementView } = require('./repair-order.service')

test('settlement counts only completed works and four fee groups', () => {
  const lines = [
    {
      id: 'line_1',
      quoteId: 'quote_1',
      name: '更换下摆臂',
      amount: 650,
      partFee: 500,
      laborFee: 150,
      decision: 'agree',
      createsWork: true,
      partType: '原厂件',
    },
    {
      id: 'line_2',
      quoteId: 'quote_1',
      name: '更换雨刷',
      amount: 120,
      partFee: 100,
      laborFee: 20,
      decision: 'reject',
      createsWork: true,
    },
  ]
  const works = [{ id: 'work_1', quoteLineId: 'line_1' }]
  const quotes = [{ id: 'quote_1', processingFee: 50 }]
  const view = buildSettlementView(lines, works, quotes, {
    status: 'authorized',
    feeAmount: 100,
    feeState: 'waived',
  })
  assert.equal(view.amounts.materialFee, 500)
  assert.equal(view.amounts.laborFee, 150)
  assert.equal(view.amounts.processingFee, 50)
  assert.equal(view.amounts.diagnosisFee, 100)
  assert.equal(view.amounts.diagnosisDeduct, 100)
  assert.equal(view.amounts.total, 700)
  assert.equal(view.completedLines.length, 1)
  assert.equal(view.unperformed.length, 1)
  assert.equal(view.unperformed[0].name, '更换雨刷')
  assert.equal(view.unperformed[0].reason, '车主拒绝，本次未施工')
})

test('settlement charges diagnosis fee when no repair work is accepted', () => {
  const lines = []
  const view = buildSettlementView([], [], [], {
    status: 'authorized',
    feeAmount: 100,
    feeState: 'chargeable',
  })
  assert.equal(view.amounts.diagnosisFee, 100)
  assert.equal(view.amounts.diagnosisDeduct, 0)
  assert.equal(view.amounts.total, 100)
  assert.equal(view.completedLines.length, 0)
})
