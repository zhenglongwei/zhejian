const test = require('node:test')
const assert = require('node:assert/strict')
const {
  applyOwnerLineDecisions,
  annotateRenderDocDecisions,
} = require('./service-flow.service')

const LINES = [
  { id: 'q1', name: '更换气门室盖垫', amount: '2860' },
  { id: 'q2', name: '更换前制动片', amount: '1240' },
]

test('逐项授权按行名写回，未选中的行保持原样', () => {
  const lines = applyOwnerLineDecisions(LINES, [
    { name: '更换气门室盖垫', decision: 'agree' },
    { name: '更换前制动片', decision: 'defer', note: '先观察一个保养周期' },
  ])
  assert.equal(lines[0].decision, 'agree')
  assert.equal(lines[1].decision, 'defer')
  assert.equal(lines[1].decisionNote, '先观察一个保养周期')
  assert.ok(lines[1].decidedAt)
})

test('id 兜底匹配：行名对不上时按报价行 id 落地', () => {
  const lines = applyOwnerLineDecisions(LINES, [
    { id: 'q2', name: '前制动片', decision: 'reject' },
  ])
  assert.equal(lines[0].decision, undefined)
  assert.equal(lines[1].decision, 'reject')
})

test('非法授权选择直接报 400', () => {
  assert.throws(
    () => applyOwnerLineDecisions(LINES, [{ name: '更换前制动片', decision: 'maybe' }]),
    (err) => err.status === 400 && /授权选择无效/.test(err.message),
  )
})

test('未传逐项选择时报价行不做任何改动', () => {
  const lines = applyOwnerLineDecisions(LINES, [])
  assert.deepEqual(lines, LINES)
})

test('暂缓原因最长保留 200 字', () => {
  const note = '很'.repeat(260)
  const lines = applyOwnerLineDecisions(LINES, [
    { name: '更换前制动片', decision: 'defer', note },
  ])
  assert.equal(lines[1].decisionNote.length, 200)
})

test('已冻结快照按行补上车主答复，不动其他字段', () => {
  const doc = {
    status: 'confirmed',
    confirmedAt: '2026-11-23T09:00:00.000Z',
    renderDoc: {
      family: 'quote',
      revision: 2,
      frozenAt: '2026-11-23T08:00:00.000Z',
      doc: {
        kind: 'quote_confirm',
        totalAmountLabel: '合计 ¥4100.00',
        lines: [
          { name: '更换气门室盖垫', amount: '2860' },
          { name: '更换前制动片', amount: '1240' },
        ],
      },
      quoteLines: [],
      hasBody: true,
    },
  }
  const next = annotateRenderDocDecisions(doc, [
    { name: '更换气门室盖垫', decision: 'agree', decisionNote: '' },
    { name: '更换前制动片', decision: 'reject', decisionNote: '这次不做' },
  ])
  assert.equal(next.renderDoc.revision, 2)
  assert.equal(next.renderDoc.frozenAt, '2026-11-23T08:00:00.000Z')
  assert.equal(next.renderDoc.doc.totalAmountLabel, '合计 ¥4100.00')
  assert.equal(next.renderDoc.doc.lines[0].decision, 'agree')
  assert.equal(next.renderDoc.doc.lines[1].decision, 'reject')
  assert.equal(next.renderDoc.doc.lines[1].decisionNote, '这次不做')
  // 原对象不被修改
  assert.equal(doc.renderDoc.doc.lines[1].decision, undefined)
})

test('没有冻结快照或没有答复时不产生额外快照', () => {
  const doc = { status: 'confirmed' }
  assert.equal(annotateRenderDocDecisions(doc, [{ name: 'x', decision: 'agree' }]), doc)
  const withSnap = {
    renderDoc: { doc: { lines: [{ name: 'x' }] } },
  }
  assert.equal(annotateRenderDocDecisions(withSnap, []), withSnap)
})
