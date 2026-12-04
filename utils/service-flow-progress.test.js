const test = require('node:test')
const assert = require('node:assert/strict')
const { isFlowNodeDone, deliveryReportSent } = require('./service-flow-progress')

test('接车发给车主即完成本步', () => {
  const draft = {
    id: 'fn_001',
    kind: 'intake',
    status: 'in_progress',
    document: { docType: 'intake_confirm', status: 'draft' },
  }
  const delivered = {
    ...draft,
    document: { docType: 'intake_confirm', status: 'delivered' },
  }
  const completed = { ...delivered, status: 'completed' }
  assert.equal(isFlowNodeDone(draft), false)
  assert.equal(isFlowNodeDone(delivered), true)
  assert.equal(isFlowNodeDone(completed), true)
})

test('交车发给车主之后，施工不再改', () => {
  const report = (status) => [{ kind: 'repair_report', document: { status } }]
  assert.equal(deliveryReportSent(report('draft')), false)
  assert.equal(deliveryReportSent([]), false)
  assert.equal(deliveryReportSent(report('pending_confirm')), true)
  assert.equal(deliveryReportSent(report('confirmed')), true)
  assert.equal(deliveryReportSent(report('delivered')), true)
})

test('问诊完成和跳过检测都能推动后续流程', () => {
  const inquiry = { id: 'fn_inquiry', kind: 'inquiry', status: 'completed' }
  const inspection = { id: 'fn_inspection', kind: 'inspection', status: 'skipped' }
  const report = { id: 'fn_report', kind: 'inspection_report', status: 'skipped' }
  assert.equal(isFlowNodeDone(inquiry), true)
  assert.equal(isFlowNodeDone(inspection), true)
  assert.equal(isFlowNodeDone(report), true)
  assert.equal(isFlowNodeDone({ ...inspection, status: 'in_progress' }), false)
})
