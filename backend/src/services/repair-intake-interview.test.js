const test = require('node:test')
const assert = require('node:assert/strict')
const {
  buildIntakePatch,
  buildInterviewPatch,
  protectLegacyInitialState,
} = require('./repair-order.service')

const NOW = '2026-12-01T02:00:00.000Z'
const photos = {
  exterior: [
    'https://cdn.example.com/front-left.jpg',
    'https://cdn.example.com/front-right.jpg',
    'https://cdn.example.com/rear-left.jpg',
    'https://cdn.example.com/rear-right.jpg',
  ],
  dashboard: ['https://cdn.example.com/dashboard.jpg'],
}

function validIntake() {
  return {
    mileage: '21036',
    advisor: '李顾问',
    fuelLevel: '1/2 格',
    exteriorNote: '左后门旧划痕',
    belongings: [
      { key: 'spareTire', label: '备胎', present: true },
      { key: 'etc', label: 'ETC', present: false },
    ],
    entrustDoc: {
      url: 'https://cdn.example.com/entrust.jpg',
      ownerName: '王先生',
      amount: 1500,
      validFrom: '2026-12-01',
      validTo: '2026-12-08',
    },
    aiEnabled: true,
    photos,
  }
}

test('intake patch stores five photos, default belongings, entrust doc and no signatures', () => {
  const result = buildIntakePatch({ inspection: { items: [] } }, validIntake(), {
    actorName: '李顾问',
    now: NOW,
  })
  assert.equal(result.data.mileageKm, 21036)
  assert.equal(result.data.advisorName, '李顾问')
  assert.equal(result.data.initialStateJson.intakeSaved, true)
  assert.equal(result.data.initialStateJson.intake.completedAt, NOW)
  assert.equal(result.data.initialStateJson.intake.signatures, undefined)
  assert.equal(result.data.initialStateJson.intake.entrustDoc.ownerName, '王先生')
  assert.equal(result.data.initialStateJson.intake.entrustDoc.amount, 1500)
  assert.equal(result.data.initialStateJson.intake.aiEnabled, true)
  assert.deepEqual(result.data.initialStateJson.photos, photos)
  assert.deepEqual(result.data.initialStateJson.inspection, { items: [] })
})

test('intake requires four exterior photos and one dashboard photo', () => {
  const input = validIntake()
  input.photos = { ...photos, exterior: photos.exterior.slice(0, 3) }
  assert.throws(() => buildIntakePatch({}, input), /外观照片需 4–9 张/)
  input.photos = { ...photos, dashboard: [] }
  assert.throws(() => buildIntakePatch({}, input), /仪表盘照片需 1 张/)
})

test('intake merges legacy odometer and fuel gauge photos into dashboard', () => {
  const input = validIntake()
  delete input.photos
  input.photos = {
    exterior: photos.exterior,
    odometer: ['https://cdn.example.com/odometer.jpg'],
    fuelGauge: ['https://cdn.example.com/fuel.jpg'],
  }
  const result = buildIntakePatch({}, input, { now: NOW })
  assert.deepEqual(result.data.initialStateJson.photos.dashboard, [
    'https://cdn.example.com/odometer.jpg',
  ])
})

test('belongings default to present when the flag is missing', () => {
  const input = validIntake()
  input.belongings = [{ key: 'spareTire', label: '备胎' }]
  const result = buildIntakePatch({}, input, { now: NOW })
  assert.equal(result.data.initialStateJson.intake.belongings[0].present, true)
})

test('intake no longer requires signatures or owner name', () => {
  const input = validIntake()
  delete input.entrustDoc
  const result = buildIntakePatch({}, input, { now: NOW })
  assert.equal(result.data.initialStateJson.intake.entrustDoc, null)
  assert.equal(result.data.initialStateJson.intake.completedAt, NOW)
})

test('interview requires an intake and a valid branch', () => {
  assert.throws(
    () => buildInterviewPatch({}, { description: '异响', preliminary: '需检查', route: 'direct' }),
    /请先完成接车交接单/,
  )
  const current = { intake: { completedAt: NOW } }
  assert.throws(
    () => buildInterviewPatch(current, { description: '异响', preliminary: '需检查', route: 'unknown' }),
    /请选择问诊分流/,
  )
})

test('direct interview clears an unused authorization draft; diagnosis keeps it', () => {
  const current = {
    intake: { completedAt: NOW },
    diagnosisAuthorization: { fee: 120 },
  }
  const input = { description: '转向异响', preliminary: '需举升检查', route: 'diagnosis' }
  const diagnosis = buildInterviewPatch(current, input, { now: NOW })
  assert.equal(diagnosis.data.initialStateJson.interview.route, 'diagnosis')
  assert.deepEqual(diagnosis.data.initialStateJson.diagnosisAuthorization, { fee: 120 })
  const direct = buildInterviewPatch(current, { ...input, route: 'direct' }, { now: NOW })
  assert.equal(direct.data.initialStateJson.interview.route, 'direct')
  assert.equal('diagnosisAuthorization' in direct.data.initialStateJson, false)
})

test('legacy whole-state updates cannot overwrite signed intake, photos or interview', () => {
  const current = {
    intake: { completedAt: NOW },
    photos,
    intakeSaved: true,
    intakeSavedAt: NOW,
    interview: { description: '原始问诊', route: 'diagnosis', completedAt: NOW },
  }
  const result = protectLegacyInitialState(current, {
    intake: { completedAt: '' },
    photos: {},
    intakeSaved: false,
    interview: { description: '被覆盖', route: 'direct' },
    inspection: { items: [{ key: 'brake' }] },
  })
  assert.deepEqual(result.intake, current.intake)
  assert.deepEqual(result.photos, photos)
  assert.equal(result.intakeSaved, true)
  assert.deepEqual(result.interview, current.interview)
  assert.deepEqual(result.inspection, { items: [{ key: 'brake' }] })
})
