const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildRepairIssues, buildOwnerIssues } = require('./album-issue-view')

function node(id, kind, content, extra = {}) {
  return {
    id,
    kind,
    sortOrder: extra.sortOrder || 0,
    insertedReason: extra.insertedReason || '',
    subKind: extra.subKind || '',
    content,
    document: extra.document || null,
  }
}

function baseNodes() {
  return [
    node('n_intake', 'intake', { chiefComplaint: '冷车启动异响，停车后地面有油迹' }),
    node('n_inspection', 'inspection_report', {
      findings: [
        { id: 'f1', partName: '气门室盖垫渗油', result: '需处理', advice: '建议更换' },
        { id: 'f2', partName: '前制动片余量偏低', result: '需关注' },
      ],
    }),
    node(
      'n_quote',
      'quote_confirm',
      {
        lines: [
          { id: 'q1', name: '更换气门室盖垫', amount: '2860' },
          { id: 'q2', name: '更换前制动片', amount: '1240' },
        ],
      },
      { document: { status: 'confirmed' } }
    ),
    node('n_work', 'work', {
      findings: [{ id: 'w1', partName: '更换气门室盖垫', quoteLineId: 'q1' }],
    }),
    node('n_report', 'repair_report', {
      acceptanceItems: [{ id: 'a1', name: '更换气门室盖垫', result: '合格' }],
    }),
  ]
}

test('按维修项目归并检测、报价、施工与验收', () => {
  const view = buildRepairIssues(baseNodes())
  assert.equal(view.complaint, '冷车启动异响，停车后地面有油迹')
  assert.equal(view.issues.length, 2)

  const valve = view.issues.find((issue) => issue.title === '更换气门室盖垫')
  assert.ok(valve)
  assert.equal(valve.status, '已完成')
  assert.equal(valve.approved, 2860)
  assert.equal(valve.amountText, '¥2,860')
  assert.equal(valve.source, '检测发现')

  const brake = view.issues.find((issue) => issue.title === '更换前制动片')
  assert.ok(brake)
  assert.equal(brake.status, '待施工')

  assert.equal(view.totals.approved, 4100)
  assert.equal(view.totals.pending, 0)
  assert.equal(view.counts.done, 1)
})

test('补充报价待确认进入待确认金额，不影响已批准金额', () => {
  const nodes = baseNodes()
  nodes.push(
    node(
      'n_addon',
      'quote_confirm',
      { lines: [{ id: 'q3', name: '节温器座渗漏检修', amount: '680' }] },
      { subKind: 'add_on_quote', document: { status: 'pending_confirm' }, sortOrder: 5 }
    )
  )
  const view = buildRepairIssues(nodes)
  const thermostat = view.issues.find((issue) => issue.title === '节温器座渗漏检修')
  assert.equal(thermostat.status, '待车主确认')
  assert.equal(thermostat.needsOwner, true)
  assert.equal(thermostat.pendingText, '¥680')
  assert.equal(view.totals.approved, 4100)
  assert.equal(view.totals.pending, 680)
  assert.equal(view.headline, '1 项待车主确认')
})

test('施工中新发现没有报价时归为施工发现并保持施工中', () => {
  const nodes = [
    node('n_intake', 'intake', { chiefComplaint: '常规保养' }),
    node('n_work', 'work', {
      findings: [{ id: 'w9', partName: '轮胎内侧异响', outsideQuote: true }],
    }),
  ]
  const view = buildRepairIssues(nodes)
  assert.equal(view.issues.length, 1)
  assert.equal(view.issues[0].source, '施工发现')
  assert.equal(view.issues[0].status, '施工中')
})

test('未完成返工优先显示为返工中', () => {
  const nodes = baseNodes()
  nodes.push(
    node('n_report2', 'repair_report', {
      reworkRecords: [{ id: 'r1', itemNames: ['更换气门室盖垫'], reason: '复检仍渗油' }],
    })
  )
  const view = buildRepairIssues(nodes)
  const valve = view.issues.find((issue) => issue.title === '更换气门室盖垫')
  assert.equal(valve.status, '返工中')
  assert.equal(valve.reworkCount, 1)
})

test('作废报价不进入金额；草稿报价不对车主展示', () => {
  const nodes = [
    node('n_quote', 'quote_confirm', {
      lines: [{ id: 'q1', name: '更换节温器', amount: '680' }],
    }, { document: { status: 'cancelled' } }),
    node('n_quote2', 'quote_confirm', {
      lines: [{ id: 'q2', name: '更换水泵', amount: '900' }],
    }, { document: { status: 'draft' }, sortOrder: 2 }),
  ]
  const view = buildRepairIssues(nodes)
  assert.equal(view.totals.approved, 0)
  assert.equal(view.totals.pending, 0)
  assert.equal(view.issues.length, 1)
  assert.equal(view.issues[0].status, '报价草稿')

  const ownerView = buildOwnerIssues(nodes)
  assert.equal(ownerView.issues.length, 0)
})

test('逐项暂缓 / 拒绝不进已批准金额，项目状态如实反映', () => {
  const nodes = [
    node('n_quote', 'quote_confirm', {
      lines: [
        { id: 'q1', name: '更换气门室盖垫', amount: '2860', decision: 'agree' },
        { id: 'q2', name: '更换前制动片', amount: '1240', decision: 'defer', decisionNote: '先观察' },
        { id: 'q3', name: '更换火花塞', amount: '480', decision: 'reject' },
      ],
    }, { document: { status: 'confirmed' } }),
  ]
  const view = buildRepairIssues(nodes)

  const valve = view.issues.find((issue) => issue.title === '更换气门室盖垫')
  assert.equal(valve.status, '待施工')
  assert.equal(valve.amountText, '¥2,860')

  const brake = view.issues.find((issue) => issue.title === '更换前制动片')
  assert.equal(brake.status, '车主已暂缓')
  assert.equal(brake.approved, 0)
  assert.equal(brake.deferredCount, 1)
  assert.match(brake.meta, /1 项已暂缓/)

  const plug = view.issues.find((issue) => issue.title === '更换火花塞')
  assert.equal(plug.status, '车主已拒绝')
  assert.equal(plug.rejectedCount, 1)

  assert.equal(view.totals.approved, 2860)
  assert.equal(view.totals.pending, 0)
})

test('全部暂缓时项目不进入待施工', () => {
  const nodes = [
    node('n_quote', 'quote_confirm', {
      lines: [
        { id: 'q1', name: '更换气门室盖垫', amount: '2860', decision: 'defer' },
        { id: 'q2', name: '更换前制动片', amount: '1240', decision: 'defer' },
      ],
    }, { document: { status: 'confirmed' } }),
  ]
  const view = buildRepairIssues(nodes)
  assert.equal(view.totals.approved, 0)
  assert.ok(view.issues.every((issue) => issue.status === '车主已暂缓'))
  assert.equal(view.headline, '2 项已按车主选择处理')
})
