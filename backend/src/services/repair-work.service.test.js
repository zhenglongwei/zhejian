const test = require('node:test')
const assert = require('node:assert/strict')
const {
  normalizeWorkEvidence,
  workEvidenceMissing,
  workEvidencePhotoCount,
  normalizeTorqueRows,
  normalizePlannedHours,
} = require('./repair-order.service')

const url = (name) => `https://cdn.example.com/${name}.jpg`

function fullEvidence() {
  return {
    oldPart: [url('old')],
    finish: [url('finish')],
  }
}

test('work evidence keeps two v4 categories and merges partial updates', () => {
  const existing = normalizeWorkEvidence(fullEvidence())
  assert.equal(workEvidenceMissing(existing).length, 0)
  assert.equal(workEvidencePhotoCount(existing), 2)

  const merged = normalizeWorkEvidence({ finish: [url('finish-2'), url('finish-3')] }, existing)
  assert.equal(merged.finish.length, 2)
  assert.equal(merged.oldPart.length, 1)
  assert.equal(workEvidencePhotoCount(merged), 3)

  assert.throws(() => normalizeWorkEvidence({ other: [url('x')] }, existing))
  assert.throws(() =>
    normalizeWorkEvidence({ oldPart: Array.from({ length: 10 }, (_, i) => url(`b${i}`)) }, existing),
  )
})

test('work evidence reports missing v4 categories in display order', () => {
  const missing = workEvidenceMissing({ oldPart: [url('old')] })
  assert.deepEqual(missing, ['完工扭矩'])
})

test('torque rows require label and value and stay within limit', () => {
  assert.deepEqual(normalizeTorqueRows([{ label: '下摆臂', value: '65 N·m' }]), [
    { label: '下摆臂', value: '65 N·m' },
  ])
  assert.deepEqual(normalizeTorqueRows([]), [])
  assert.throws(() => normalizeTorqueRows([{ label: '下摆臂' }]))
  assert.throws(() =>
    normalizeTorqueRows(Array.from({ length: 21 }, () => ({ label: 'x', value: 'y' }))),
  )
})

test('planned hours accept 0-99 and round to one decimal', () => {
  assert.equal(normalizePlannedHours(''), 0)
  assert.equal(normalizePlannedHours('3.14'), 3.1)
  assert.equal(normalizePlannedHours(0), 0)
  assert.throws(() => normalizePlannedHours(-1))
  assert.throws(() => normalizePlannedHours(100))
  assert.throws(() => normalizePlannedHours('abc'))
})
