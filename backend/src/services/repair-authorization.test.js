const test = require('node:test')
const assert = require('node:assert/strict')
const {
  buildAuthorizationRecord,
  normalizeInspectionItems,
  assertDismantleAllowed,
  protectLegacyInitialState,
} = require('./repair-order.service')

const NOW = '2026-12-02T02:00:00.000Z'
const img = 'https://cdn.example.com/fault.jpg'

function validAuthorization() {
  return {
    trigger: 'uncertain_fault',
    feeAmount: 120,
    scope: '左前下摆臂、前制动系统',
    riskNote: '拆检可能影响四轮定位，需复测',
    estimateMinutes: 40,
  }
}

test('authorization record keeps trigger, fee, scope and pending state', () => {
  const record = buildAuthorizationRecord(validAuthorization(), { actorName: '李顾问', now: NOW })
  assert.equal(record.status, 'pending')
  assert.equal(record.trigger, 'uncertain_fault')
  assert.equal(record.feeAmount, 120)
  assert.equal(record.scope, '左前下摆臂、前制动系统')
  assert.equal(record.estimateMinutes, 40)
  assert.equal(record.requestedAt, NOW)
  assert.equal(record.requestedBy, '李顾问')
  assert.equal(record.feeState, '')
})

test('authorization accepts a zero diagnosis fee for insurance cases', () => {
  const record = buildAuthorizationRecord(
    { ...validAuthorization(), trigger: 'insurance_claim', feeAmount: 0 },
    { now: NOW },
  )
  assert.equal(record.feeAmount, 0)
})

test('authorization rejects unknown trigger, negative fee and missing scope', () => {
  assert.throws(
    () => buildAuthorizationRecord({ ...validAuthorization(), trigger: 'walk_in' }),
    /请选择诊断授权的触发场景/,
  )
  assert.throws(
    () => buildAuthorizationRecord({ ...validAuthorization(), feeAmount: -1 }),
    /诊断费需为不小于 0 的金额/,
  )
  assert.throws(
    () => buildAuthorizationRecord({ ...validAuthorization(), feeAmount: 1000001 }),
    /诊断费需为不小于 0 的金额/,
  )
  assert.throws(
    () => buildAuthorizationRecord({ ...validAuthorization(), scope: '  ' }),
    /拆检范围/,
  )
})

test('authorization rejects out-of-range estimate minutes', () => {
  assert.throws(
    () => buildAuthorizationRecord({ ...validAuthorization(), estimateMinutes: 1441 }),
    /预计用时/,
  )
  assert.throws(
    () => buildAuthorizationRecord({ ...validAuthorization(), estimateMinutes: 'abc' }),
    /预计用时/,
  )
})

test('inspection items keep measured values and photos, and trim empty rows', () => {
  const items = normalizeInspectionItems([
    {
      title: '左前下摆臂球头',
      summary: '旷量超标',
      diagnosis: '球头防尘套破裂，间隙 2.3mm',
      measured: [
        { label: '球头间隙', value: '2.3', unit: 'mm' },
        { label: '标准上限', value: '1.0', unit: 'mm' },
        { label: '', value: '' },
      ],
      photos: [img],
    },
  ])
  assert.equal(items.length, 1)
  assert.equal(items[0].title, '左前下摆臂球头')
  assert.deepEqual(items[0].measured, [
    { label: '球头间隙', value: '2.3', unit: 'mm' },
    { label: '标准上限', value: '1.0', unit: 'mm' },
  ])
  assert.deepEqual(items[0].photos, [img])
})

test('inspection rejects missing title, temporary photo and oversize lists', () => {
  assert.throws(() => normalizeInspectionItems([]), /请填写拆检项/)
  assert.throws(() => normalizeInspectionItems([{ title: ' ', photos: [] }]), /第 1 项检测项/)
  assert.throws(
    () => normalizeInspectionItems([{ title: '制动盘', photos: ['wxfile://tmp_1.jpg'] }]),
    /故障件照片/,
  )
  const many = Array.from({ length: 51 }, (_, i) => ({ title: '项' + i }))
  assert.throws(() => normalizeInspectionItems(many), /最多 50 条/)
  assert.throws(
    () => normalizeInspectionItems([{ title: '项', measured: [{ label: '值', value: '' }] }]),
    /实测值/,
  )
})

test('legacy whole-state update cannot wipe the authorization record', () => {
  const current = {
    interview: { completedAt: NOW, route: 'diagnosis' },
    diagnosisAuthorization: { status: 'authorized', feeAmount: 120, authorizedAt: NOW },
  }
  const next = protectLegacyInitialState(current, {})
  assert.equal(next.interview.route, 'diagnosis')
  assert.equal(next.diagnosisAuthorization.status, 'authorized')
  assert.equal(next.diagnosisAuthorization.feeAmount, 120)
})

test('dismantle gate blocks diagnosis before authorization and passes once authorized', () => {
  assert.doesNotThrow(() => assertDismantleAllowed({ interview: { route: 'direct' } }))
  assert.doesNotThrow(() => assertDismantleAllowed({}))

  let error = null
  try {
    assertDismantleAllowed({
      interview: { route: 'diagnosis' },
      diagnosisAuthorization: { status: 'pending' },
    })
  } catch (e) {
    error = e
  }
  assert.ok(error)
  assert.equal(error.code, 40903)
  assert.equal(error.status, 409)

  assert.doesNotThrow(() =>
    assertDismantleAllowed({
      interview: { route: 'diagnosis' },
      diagnosisAuthorization: { status: 'authorized' },
    }),
  )
})
