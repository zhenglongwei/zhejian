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
  odometer: ['https://cdn.example.com/odometer.jpg'],
  fuelGauge: ['https://cdn.example.com/fuel.jpg'],
}

function validIntake() {
  return {
    mileage: '21036',
    advisor: '李顾问',
    fuelLevel: '1/2 格',
    exteriorNote: '左后门旧划痕',
    valuables: '无',
    ownerName: '张车主',
    belongings: [
      { key: 'spareTire', label: '备胎', present: true },
      { key: 'etc', label: 'ETC', present: false },
    ],
    merchantSignature: 'https://cdn.example.com/merchant-sign.png',
    ownerSignature: 'https://cdn.example.com/owner-sign.png',
    photos,
  }
}

test('intake patch stores structured handover, both signatures and legacy compatibility flags', () => {
  const result = buildIntakePatch({ inspection: { items: [] } }, validIntake(), {
    actorName: '李顾问',
    now: NOW,
  })
  assert.equal(result.data.mileageKm, 21036)
  assert.equal(result.data.advisorName, '李顾问')
  assert.equal(result.data.initialStateSaved, undefined)
  assert.equal(result.data.initialStateJson.intakeSaved, true)
  assert.equal(result.data.initialStateJson.intake.completedAt, NOW)
  assert.equal(result.data.initialStateJson.intake.signatures.merchant.signedBy, '李顾问')
  assert.equal(result.data.initialStateJson.intake.signatures.owner.signedBy, '张车主')
  assert.deepEqual(result.data.initialStateJson.photos, photos)
  assert.deepEqual(result.data.initialStateJson.inspection, { items: [] })
})

test('intake requires four exterior photos and dashboard evidence', () => {
  const input = validIntake()
  input.photos = { ...photos, exterior: photos.exterior.slice(0, 3) }
  assert.throws(() => buildIntakePatch({}, input), /外观照片需 4–9 张/)
  input.photos = { ...photos, fuelGauge: [] }
  assert.throws(() => buildIntakePatch({}, input), /油量表照片需 1 张/)
})

test('intake requires item-by-item belongings and both handwritten signatures', () => {
  let input = validIntake()
  input.belongings[0].present = null
  assert.throws(() => buildIntakePatch({}, input), /逐项确认随车物品/)
  input = validIntake()
  input.merchantSignature = ''
  assert.throws(() => buildIntakePatch({}, input), /门店签名/)
  input = validIntake()
  input.ownerSignature = 'wxfile://unsigned'
  assert.throws(() => buildIntakePatch({}, input), /车主签名尚未上传完成/)
})

test('interview requires a signed intake and a valid branch', () => {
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
    intake: { completedAt: NOW, ownerName: '张车主' },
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
