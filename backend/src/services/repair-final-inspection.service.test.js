const test = require('node:test')
const assert = require('node:assert/strict')
const { buildFinalInspectionRecord } = require('./repair-order.service')

const checks = { torque: true, roadTest: true, cleaning: true }
const roadTest = { distanceKm: 3.2, result: '无异响、不跑偏' }

test('final inspection requires the three checks and a road test', () => {
  const record = buildFinalInspectionRecord({
    checks,
    roadTest,
    inspector: '张伟',
    certificate: { issued: false },
  })
  assert.equal(record.checks.torque, true)
  assert.equal(record.roadTest.distanceKm, 3.2)
  assert.equal(record.certificateIssued, false)
  assert.equal(record.certificateNote, '')
})

test('issued certificate keeps inspector and photo', () => {
  const record = buildFinalInspectionRecord({
    checks,
    roadTest,
    inspector: '张伟',
    certificate: { issued: true, photo: 'https://cdn.example.com/cert.jpg' },
  })
  assert.equal(record.certificateIssued, true)
  assert.equal(record.inspector, '张伟')
  assert.equal(record.certificatePhoto, 'https://cdn.example.com/cert.jpg')
})

test('final inspection rejects missing checks, road result or declaration', () => {
  assert.throws(() =>
    buildFinalInspectionRecord({
      checks: { torque: true, roadTest: true },
      roadTest,
      certificate: { issued: false },
    }),
  )
  assert.throws(() =>
    buildFinalInspectionRecord({
      checks,
      roadTest: { distanceKm: 3.2 },
      certificate: { issued: false },
    }),
  )
  assert.throws(() =>
    buildFinalInspectionRecord({
      checks,
      roadTest,
      certificate: {},
    }),
  )
  assert.throws(() =>
    buildFinalInspectionRecord({
      checks,
      roadTest,
      inspector: '',
      certificate: { issued: true },
    }),
  )
})
