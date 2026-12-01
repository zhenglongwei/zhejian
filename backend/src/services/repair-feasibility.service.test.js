const test = require('node:test')
const assert = require('node:assert/strict')
const {
  buildFeasibilityRecord,
  buildRestorationRecord,
  normalizeFeasibilityAnswers,
  deriveFeasibilityDecision,
  protectLegacyInitialState,
} = require('./repair-order.service')

const PASS_ANSWERS = [
  { key: 'dependency', pass: true },
  { key: 'safety', pass: true },
  { key: 'restore', pass: true },
]

function failAnswers() {
  return PASS_ANSWERS.map((row) => (row.key === 'safety' ? { ...row, pass: false } : row))
}

function restoreInput(overrides = {}) {
  return {
    photos: [
      'https://cdn.example.com/restore-1.jpg',
      'https://cdn.example.com/restore-2.jpg',
      'https://cdn.example.com/restore-3.jpg',
    ],
    torque: [{ label: '下摆臂螺栓', value: '65 N·m' }],
    roadTest: { distanceKm: 2.8, result: '异响与进场时一致' },
    riskNotice: {
      text: '车辆带原故障交还，已告知风险',
      signature: 'https://cdn.example.com/owner-sign.jpg',
    },
    diagnosisFeeCollected: true,
    ...overrides,
  }
}

test('feasibility requires all three answers', () => {
  assert.equal(normalizeFeasibilityAnswers(PASS_ANSWERS).length, 3)
  assert.throws(() => normalizeFeasibilityAnswers(PASS_ANSWERS.slice(0, 2)))
  assert.throws(() => normalizeFeasibilityAnswers([...PASS_ANSWERS, { key: 'extra', pass: true }]))
  assert.throws(() => normalizeFeasibilityAnswers([{ key: 'dependency', pass: 'yes' }]))
})

test('feasibility decision is work only when every question passes', () => {
  assert.equal(deriveFeasibilityDecision(PASS_ANSWERS), 'work')
  assert.equal(deriveFeasibilityDecision(failAnswers()), 'restore')
})

test('feasibility record keeps unperformed lines and conclusion', () => {
  const record = buildFeasibilityRecord({}, { answers: failAnswers(), conclusion: '安全件被剔除' }, {
    lines: [
      { id: 'line_1', name: '下摆臂', decision: 'agree' },
      { id: 'line_2', name: '刹车片', decision: 'reject' },
    ],
    decidedAt: '2026-12-02T03:00:00.000Z',
    actorName: '李强',
  })
  assert.equal(record.decision, 'restore')
  assert.equal(record.conclusion, '安全件被剔除')
  assert.equal(record.unperformed.length, 1)
  assert.equal(record.unperformed[0].lineId, 'line_2')
  assert.equal(record.decidedAt, '2026-12-02T03:00:00.000Z')
})

test('restoration record requires photos, torque, road test and owner signature', () => {
  const record = buildRestorationRecord(restoreInput(), {
    completedAt: '2026-12-02T04:00:00.000Z',
    feeAmount: 120,
  })
  assert.equal(record.photos.length, 3)
  assert.equal(record.torque.length, 1)
  assert.equal(record.roadTest.distanceKm, 2.8)
  assert.equal(record.feeCollectedAt, '2026-12-02T04:00:00.000Z')
  assert.equal(record.completedAt, '2026-12-02T04:00:00.000Z')

  assert.throws(() =>
    buildRestorationRecord(restoreInput({ photos: ['https://cdn.example.com/only.jpg'] }), {
      completedAt: '2026-12-02T04:00:00.000Z',
      feeAmount: 120,
    }),
  )
  assert.throws(() =>
    buildRestorationRecord(restoreInput({ torque: [] }), {
      completedAt: '2026-12-02T04:00:00.000Z',
      feeAmount: 120,
    }),
  )
  assert.throws(() =>
    buildRestorationRecord(restoreInput({ riskNotice: { text: 'x' } }), {
      completedAt: '2026-12-02T04:00:00.000Z',
      feeAmount: 120,
    }),
  )
})

test('diagnosis fee must be collected when chargeable', () => {
  assert.throws(() =>
    buildRestorationRecord(restoreInput({ diagnosisFeeCollected: false }), {
      completedAt: '2026-12-02T04:00:00.000Z',
      feeAmount: 120,
    }),
  )
  const free = buildRestorationRecord(restoreInput({ diagnosisFeeCollected: false }), {
    completedAt: '2026-12-02T04:00:00.000Z',
    feeAmount: 0,
  })
  assert.equal(free.feeCollectedAt, '')
})

test('legacy initial state update cannot wipe feasibility or restoration evidence', () => {
  const current = {
    intake: { completedAt: '2026-12-01T01:00:00.000Z' },
    feasibility: { decidedAt: '2026-12-02T03:00:00.000Z', decision: 'restore' },
    restoration: { completedAt: '2026-12-02T04:00:00.000Z' },
  }
  const next = protectLegacyInitialState(current, { intake: {}, feasibility: {}, restoration: {} })
  assert.deepEqual(next.feasibility, current.feasibility)
  assert.deepEqual(next.restoration, current.restoration)
})
