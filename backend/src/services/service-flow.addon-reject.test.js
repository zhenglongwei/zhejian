const test = require('node:test')
const assert = require('node:assert/strict')
const { applyAddonQuoteReject } = require('./service-flow.service')

function nodesAtFinish() {
  // 交车现场发现新故障：applyAddonInsert 在施工已完结时会在交车照片前插一张补充报价 + 锁定的补充施工
  return [
    { id: 'intake_1', kind: 'intake', title: '接车', sortOrder: 0, status: 'completed', document: { status: 'confirmed' } },
    { id: 'insp_1', kind: 'inspection_report', title: '检测', sortOrder: 1, status: 'completed', document: { status: 'delivered' } },
    { id: 'quote_1', kind: 'quote_confirm', title: '报价', sortOrder: 2, status: 'completed', document: { status: 'confirmed' } },
    { id: 'work_1', kind: 'work', title: '施工', sortOrder: 3, status: 'completed', content: { findings: [] } },
    {
      id: 'fn_addon_q_1',
      kind: 'quote_confirm',
      title: '补充报价',
      sortOrder: 4,
      status: 'in_progress',
      insertedReason: 'addon',
      parentNodeId: '',
      document: { status: 'pending_confirm' },
    },
    {
      id: 'fn_addon_w_1',
      kind: 'work',
      title: '补充施工',
      sortOrder: 5,
      status: 'locked',
      insertedReason: 'addon',
      parentNodeId: 'fn_addon_q_1',
    },
    { id: 'photo_1', kind: 'delivery_photos', title: '交车照片', sortOrder: 6, status: 'completed' },
    { id: 'repair_1', kind: 'repair_report', title: '交车报告', sortOrder: 7, status: 'in_progress', document: { status: 'pending_confirm' } },
  ]
}

test('交车时追加的补充报价被车主拒：不重开已完成的施工，回到交车', () => {
  const result = applyAddonQuoteReject(nodesAtFinish(), { quoteId: 'fn_addon_q_1', reason: '太贵了' })
  assert.equal(result.error, undefined)
  assert.equal(result.reopenedWork, false)

  const byId = (id) => result.nodes.find((n) => n.id === id)
  assert.equal(byId('work_1').status, 'completed', '原施工不能被改回进行中')
  assert.equal(byId('fn_addon_w_1'), undefined, '随单的补充施工一并撤掉')

  const cancelled = byId('fn_addon_q_1')
  assert.equal(cancelled.document.status, 'cancelled')
  assert.equal(cancelled.document.cancelledBy, 'owner')
  assert.equal(cancelled.document.cancelledFromStatus, 'pending_confirm')
  assert.equal(cancelled.document.statusLabel, '车主未同意')

  // 作废的那张单留在原位（交车照片之前），不能被搬到施工前面
  const order = result.nodes.map((n) => n.id)
  assert.ok(order.indexOf('fn_addon_q_1') < order.indexOf('photo_1'))
  assert.ok(order.indexOf('work_1') < order.indexOf('fn_addon_q_1'))
  assert.equal(order[order.length - 1], 'repair_1')
})

test('施工中追加的补充报价被车主拒：原施工恢复进行中（原行为不变）', () => {
  const nodes = nodesAtFinish().map((n) =>
    n.id === 'work_1' ? { ...n, status: 'in_progress' } : n,
  )
  const result = applyAddonQuoteReject(nodes, { quoteId: 'fn_addon_q_1', reason: '再想想' })
  assert.equal(result.reopenedWork, true)
  const byId = (id) => result.nodes.find((n) => n.id === id)
  assert.equal(byId('work_1').status, 'in_progress')
  assert.equal(byId('fn_addon_w_1'), undefined)
  // 作废单贴回施工之前，商家回到施工这一步看得见那张被拒的增项
  const order = result.nodes.map((n) => n.id)
  assert.ok(order.indexOf('fn_addon_q_1') < order.indexOf('work_1'))
})

test('找不到增项：报 404 而不是把流程改坏', () => {
  const result = applyAddonQuoteReject(nodesAtFinish(), { quoteId: 'fn_none', reason: '' })
  assert.equal(result.error, '未找到该增项')
  assert.equal(result.status, 404)
})
