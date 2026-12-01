const test = require('node:test')
const assert = require('node:assert/strict')
const {
  buildQuoteLineData,
  compareQuoteLines,
  shouldWaiveDismantleFee,
  nextQuoteVersionNo,
  normalizeProcessingFee,
} = require('./repair-order.service')

test('quote versions increment within their own V or S chain', () => {
  const existing = [
    { code: 'V1', versionNo: 1 },
    { code: 'V3', versionNo: 3 },
    { code: 'S8', versionNo: 8 },
  ]
  assert.equal(nextQuoteVersionNo(existing, 'formal'), 4)
  assert.equal(nextQuoteVersionNo(existing, 'addon'), 9)
})

test('dismantle fee stays chargeable before repair and never creates work', () => {
  const line = buildQuoteLineData(
    {
      name: '拆检费',
      amount: 200,
      lineType: 'fee',
      isDismantleFee: true,
      createsWork: true,
    },
    { orderId: 'ro_1', albumId: 'a_1', issueId: 'i_1' },
    0,
  )
  assert.equal(line.amount, 200)
  assert.equal(line.isFree, false)
  assert.equal(line.createsWork, false)
  assert.equal(line.lineType, 'fee')
})

test('dismantle fee is waived only when a real repair line is accepted', () => {
  const fee = { decision: 'agree', createsWork: false, isDismantleFee: true }
  assert.equal(shouldWaiveDismantleFee([fee]), false)
  assert.equal(
    shouldWaiveDismantleFee([fee, { decision: 'agree', createsWork: true, isDismantleFee: false }]),
    true,
  )
  assert.equal(
    shouldWaiveDismantleFee([fee, { decision: 'reject', createsWork: true, isDismantleFee: false }]),
    false,
  )
})

test('quote comparison reports added, changed, removed and freed lines by origin', () => {
  const previous = [
    { id: 'old_keep', name: '刹车油更换', amount: 260, isFree: false },
    { id: 'old_change', name: '刹车盘光盘', amount: 200, isFree: false },
    { id: 'old_remove', name: '四轮定位', amount: 120, isFree: false },
    { id: 'old_fee', name: '拆检费', amount: 200, isFree: false, isDismantleFee: true },
  ]
  const current = [
    { id: 'new_add', originLineId: '', name: '前刹车片更换', amount: 480, isFree: false },
    { id: 'new_keep', originLineId: 'old_keep', name: '刹车油更换', amount: 260, isFree: false },
    { id: 'new_change', originLineId: 'old_change', name: '刹车盘光盘', amount: 150, isFree: false },
    { id: 'new_fee', originLineId: 'old_fee', name: '拆检费', amount: 0, isFree: true, isDismantleFee: true },
  ]
  const diff = compareQuoteLines(previous, current)
  assert.equal(diff.added, 1)
  assert.equal(diff.changed, 1)
  assert.equal(diff.removed, 1)
  assert.equal(diff.free, 1)
  assert.equal(diff.previousTotal, 780)
  assert.equal(diff.currentTotal, 890)
  assert.deepEqual(
    diff.rows.map((row) => row.change),
    ['added', 'same', 'changed', 'free', 'removed'],
  )
})

test('quote overview accepts a single total without splitting labor and parts', () => {
  const line = buildQuoteLineData(
    { name: '前刹车片更换', amount: 480, plan: '换配件', lineType: 'part' },
    { orderId: 'ro_1', albumId: 'a_1', issueId: 'i_1' },
    0,
  )
  assert.equal(line.amount, 480)
  assert.equal(line.partFee, 0)
  assert.equal(line.laborFee, 0)
})

test('whole-order quote keeps line ownership on the source issue', () => {
  const line = buildQuoteLineData(
    { name: '左前下摆臂更换', amount: 650, partFee: 500, laborFee: 150, sourceIssueId: 'issue_1' },
    { orderId: 'ro_1', albumId: 'a_1', issueId: null },
    0,
  )
  assert.equal(line.issueId, 'issue_1')
  assert.equal(line.sourceIssueId, 'issue_1')
  assert.equal(line.amount, 650)
})

test('part type only accepts the three supported labels', () => {
  const kept = buildQuoteLineData(
    { name: '刹车片', amount: 300, partType: '原厂件' },
    { orderId: 'ro_1', albumId: 'a_1', issueId: 'i_1' },
    0,
  )
  const dropped = buildQuoteLineData(
    { name: '刹车片', amount: 300, partType: '未知件' },
    { orderId: 'ro_1', albumId: 'a_1', issueId: 'i_1' },
    0,
  )
  assert.equal(kept.partType, '原厂件')
  assert.equal(dropped.partType, '')
})

test('processing fee is a non-negative integer within range', () => {
  assert.equal(normalizeProcessingFee(undefined), 0)
  assert.equal(normalizeProcessingFee(''), 0)
  assert.equal(normalizeProcessingFee('120.4'), 120)
  assert.throws(() => normalizeProcessingFee(-1))
  assert.throws(() => normalizeProcessingFee(100000001))
})
