const test = require('node:test')
const assert = require('node:assert/strict')
const { buildStandardFlowNodes, requiresOwnerConfirm } = require('../constants/service-flow-nodes')
const { buildFlowProgressView, isFlowNodeDone } = require('./service-flow-progress')
const { presentMerchantTimeline } = require('./merchant-flow-steps')
const { applyAddonInsert, healAddonWorkLocks } = require('./service-flow-addon-insert')
const {
  collectInspectionReportGaps,
  collectQuoteConfirmGaps,
  collectDeliveryPhotoDraftGaps,
  collectWorkPhotoDraftGaps,
  buildRepairReportPayload,
  parseAmount,
} = require('./service-flow-docs')

function activeKind(nodes) {
  const view = buildFlowProgressView(nodes)
  return view.activeNode ? view.activeNode.kind : ''
}

function unlockNext(nodes, index) {
  const next = nodes[index + 1]
  if (next && (next.status === 'locked' || next.status === 'pending')) next.status = 'in_progress'
}

function completePhoto(nodes, kind) {
  const index = nodes.findIndex((n) => n.kind === kind && n.status !== 'completed')
  assert.ok(index >= 0, `找不到未完成的${kind}`)
  nodes[index].status = 'completed'
  unlockNext(nodes, index)
  return index
}

function confirmQuote(nodes, node) {
  node.status = 'completed'
  node.document = { ...node.document, status: 'confirmed' }
  unlockNext(nodes, nodes.findIndex((n) => n.id === node.id))
}

function quoteTotal(nodes) {
  return nodes
    .filter(
      (n) =>
        (n.kind === 'quote_confirm' || n.kind === 'addon_quote_confirm') &&
        String((n.document && n.document.status) || '') === 'confirmed',
    )
    .reduce((sum, n) => {
      const lines = (n.content && n.content.lines) || []
      return sum + lines.reduce((s, line) => s + (Number(line && line.amount) || 0), 0)
    }, 0)
}

function declaredWorkAmounts(nodes) {
  const out = []
  nodes
    .filter((n) => n.kind === 'work')
    .forEach((n) => {
      const findings = (n.content && n.content.findings) || []
      findings.forEach((row) => {
        const amount = parseAmount(row && row.amount)
        if (amount != null) out.push(amount)
      })
    })
  return out
}

function deliveryAmountBlocked(nodes) {
  const declared = declaredWorkAmounts(nodes)
  if (!declared.length) return false
  const sheet = declared.reduce((s, v) => s + v, 0)
  return Math.abs(sheet - quoteTotal(nodes)) > 0.01
}

function workItemNames(nodes) {
  return nodes
    .filter((n) => n.kind === 'work')
    .flatMap((n) => ((n.content && n.content.findings) || []).map((row) => row.partName))
    .filter(Boolean)
}

test('从接车到交车，施工中可以连续报两次新故障', () => {
  const nodes = buildStandardFlowNodes()
  assert.equal(activeKind(nodes), 'intake')
  assert.equal(requiresOwnerConfirm({ kind: 'intake', document: { docType: 'intake_confirm' } }), false)

  completePhoto(nodes, 'intake')
  nodes[0].content = { photos: ['p1'], mileageKm: '12000' }
  nodes[0].document = {
    docType: 'intake_confirm',
    status: 'delivered',
  }
  assert.equal(isFlowNodeDone(nodes[0]), true)
  assert.equal(activeKind(nodes), 'inquiry')

  const inquiry = nodes.find((n) => n.kind === 'inquiry')
  inquiry.content = { chiefComplaint: '底盘异响', symptoms: ['转向异响'], assessment: '先查底盘', nextPath: 'inspect' }
  completePhoto(nodes, 'inquiry')
  assert.equal(activeKind(nodes), 'inspection')

  const inspect = nodes.find((n) => n.kind === 'inspection')
  inspect.content = {
    findings: [{ id: 'f-arm', partName: '下摆臂', result: '需处理', advice: '胶套开裂', images: [{ url: 'arm.jpg' }] }],
  }
  completePhoto(nodes, 'inspection')
  const report = nodes.find((n) => n.kind === 'inspection_report')
  report.status = 'in_progress'
  report.content = {
    chiefComplaint: '底盘异响',
    findings: inspect.content.findings,
  }
  report.document = {
    docType: 'inspection_report',
    status: 'draft',
  }
  assert.equal(collectInspectionReportGaps(report.content).length, 0)
  assert.equal(activeKind(nodes), 'inspection_report')

  report.document.status = 'delivered'
  const firstQuote = nodes.find((n) => n.kind === 'quote_confirm' && !n.insertedReason)
  assert.equal(firstQuote.status, 'locked')
  firstQuote.status = 'in_progress'
  firstQuote.content = {
    lines: [{ name: '更换机油', amount: 260, note: '全合成' }],
  }
  firstQuote.document = {
    ...firstQuote.document,
    status: 'draft',
  }
  assert.equal(activeKind(nodes), 'quote_confirm')
  assert.equal(collectQuoteConfirmGaps(firstQuote.content).length, 0)
  firstQuote.document.status = 'pending_confirm'
  assert.equal(isFlowNodeDone(firstQuote), false)
  assert.equal(nodes.find((n) => n.kind === 'work').status, 'locked')
  assert.equal(requiresOwnerConfirm(firstQuote), true)

  confirmQuote(nodes, firstQuote)
  const work = nodes.find((n) => n.kind === 'work')
  assert.equal(work.status, 'in_progress')
  work.content = {
    findings: [
      { id: 'w-oil', partName: '更换机油', caption: '放旧油，换机滤，加注 4L', outsideQuote: false, images: [{ url: 'oil.jpg' }], amount: '' },
      {
        id: 'w-arm',
        partName: '下摆臂胶套',
        caption: '衬套开裂',
        outsideQuote: true,
        images: [{ url: 'arm.jpg' }],
        amount: '',
      },
    ],
  }

  const firstAddon = applyAddonInsert(nodes, { now: 101 })
  assert.equal(firstAddon.error, '')
  assert.equal(firstAddon.seeded, true)
  const afterFirst = firstAddon.nodes
  const kept = afterFirst.find((n) => n.id === work.id)
  assert.equal(kept.status, 'in_progress')
  assert.deepEqual(
    kept.content.findings.map((row) => row.partName),
    ['更换机油', '下摆臂胶套'],
  )
  const addon = afterFirst.find((n) => n.id === 'fn_addon_q_101')
  assert.equal(addon.title, '补充报价')
  assert.equal(addon.parentNodeId, '')
  assert.equal(addon.content.lines.length, 1)
  assert.equal(addon.content.lines[0].name, '下摆臂胶套')
  assert.equal(addon.content.lines[0].amount, '')
  assert.equal(addon.content.discovery.images[0], 'arm.jpg')
  // 施工还没完结：只插补充报价，不新增施工节点
  assert.equal(afterFirst.some((n) => n.id === 'fn_addon_w_101'), false)
  assert.equal(afterFirst.some((n) => n.kind === 'work' && n.insertedReason === 'addon'), false)
  assert.equal(activeKind(afterFirst), 'work')
  assert.equal(afterFirst.find((n) => n.kind === 'delivery_photos').status, 'locked')

  const blocked = collectQuoteConfirmGaps(addon.content, { requireDiscovery: true })
  assert.ok(blocked.some((line) => line.includes('金额')))
  addon.content.lines[0].amount = 180
  assert.equal(collectQuoteConfirmGaps(addon.content, { requireDiscovery: true }).length, 0)
  confirmQuote(afterFirst, addon)
  assert.equal(kept.status, 'in_progress')
  assert.equal(activeKind(afterFirst), 'work')
  const arm = kept.content.findings.find((row) => row.id === 'w-arm')
  arm.outsideQuote = false
  kept.content.findings.push({
    id: 'w-disc',
    partName: '制动盘',
    caption: '盘面起槽',
    outsideQuote: true,
    images: [{ url: 'disc.jpg' }],
    amount: '',
  })
  const secondAddon = applyAddonInsert(afterFirst, { now: 202 })
  assert.equal(secondAddon.seeded, true)
  const afterSecond = secondAddon.nodes
  const again = afterSecond.find((n) => n.id === 'fn_addon_q_202')
  assert.deepEqual(
    again.content.lines.map((line) => line.name),
    ['制动盘'],
  )
  assert.equal(afterSecond.filter((n) => n.insertedReason === 'addon' && n.kind === 'quote_confirm').length, 2)
  again.content.lines[0].amount = 90
  confirmQuote(afterSecond, again)
  const sameWork = afterSecond.find((n) => n.id === work.id)
  assert.equal(sameWork.status, 'in_progress')
  sameWork.content.findings.push({
    id: 'w-disc-new',
    partName: '换新制动盘',
    caption: '拆旧盘，装新盘并路试',
    outsideQuote: false,
    images: [{ url: 'disc-new.jpg' }],
    amount: '',
  })
  assert.equal(collectWorkPhotoDraftGaps(sameWork.content).length, 0)
  completePhoto(afterSecond, 'work')
  assert.equal(activeKind(afterSecond), 'delivery_photos')
  assert.equal(quoteTotal(afterSecond), 260 + 180 + 90)
  assert.equal(deliveryAmountBlocked(afterSecond), false)
  assert.deepEqual(workItemNames(afterSecond), ['更换机油', '下摆臂胶套', '制动盘', '换新制动盘'])

  const delivery = afterSecond.find((n) => n.kind === 'delivery_photos')
  delivery.content = {
    warrantyPeriod: '6个月或1万公里',
    delivererName: '李店长',
    deliveredAt: '2026-11-13 17:30',
    deliveryMileage: '36800',
    workDurationMinutes: 120,
    acceptanceItems: [
      { id: 'a1', kind: 'work', name: '故障现象', note: '路试底盘异响已消除', result: 'pass' },
      { id: 'a2', kind: 'work', name: '渗漏检查', note: '举升目视无油液渗漏', result: 'pass' },
      { id: 'a3', kind: 'work', name: '仪表故障灯', note: '仪表无新增故障灯', result: 'pass' },
      { id: 'exterior', kind: 'exterior', name: '外观', note: '整车外观正常', result: 'pass', images: [{ url: 'out.jpg' }] },
    ],
  }
  assert.equal(collectDeliveryPhotoDraftGaps(delivery.content).length, 0)
  completePhoto(afterSecond, 'delivery_photos')
  const repair = afterSecond.find((n) => n.kind === 'repair_report')
  const reportPayload = buildRepairReportPayload({
    chiefComplaint: '底盘异响',
    workItems: workItemNames(afterSecond).map((name) => ({ name })),
    totalAmount: quoteTotal(afterSecond),
    content: delivery.content,
  })
  repair.content = reportPayload
  repair.document = { docType: 'repair_report', status: 'pending_confirm' }
  assert.equal(reportPayload.totalAmount, 530)
  assert.equal(isFlowNodeDone(repair), false)
  assert.equal(requiresOwnerConfirm(repair), true)
  confirmQuote(afterSecond, repair)
  assert.equal(buildFlowProgressView(afterSecond).allDone, true)

  const timeline = presentMerchantTimeline(afterSecond, null)
  const titles = timeline.completed.map((row) => row.title)
  assert.ok(titles.filter((title) => title.includes('报价')).length >= 2)
  assert.ok(titles.filter((title) => title.includes('施工')).length >= 1)
  assert.equal(nodes.find((n) => n.kind === 'quote_confirm' && !n.insertedReason).title, '方案确认')
})

test('简单问题问诊后直接报价，跳过检测仍可进入施工', () => {
  const nodes = buildStandardFlowNodes()
  completePhoto(nodes, 'intake')
  nodes[0].content = { photos: ['scratch.jpg'] }
  nodes[0].document = { docType: 'intake_confirm', status: 'delivered' }

  const inquiry = nodes.find((n) => n.kind === 'inquiry')
  inquiry.content = { chiefComplaint: '左前门划痕', assessment: '局部补漆即可', nextPath: 'quote' }
  completePhoto(nodes, 'inquiry')
  nodes.find((n) => n.kind === 'inspection').status = 'skipped'
  nodes.find((n) => n.kind === 'inspection_report').status = 'skipped'
  const quote = nodes.find((n) => n.kind === 'quote_confirm')
  quote.status = 'in_progress'
  quote.content = { lines: [{ name: '左前门局部补漆', amount: 500 }] }
  assert.equal(activeKind(nodes), 'quote_confirm')

  confirmQuote(nodes, quote)
  assert.equal(activeKind(nodes), 'work')
})

test('施工已完结时补充报价后新增补充施工节点，确认后才解锁；未完结则不新增', () => {
  const base = [
    {
      id: 'w1',
      kind: 'work',
      sortOrder: 0,
      status: 'completed',
      content: { findings: [{ id: 'f1', partName: '拆检', images: [{ url: 'a.jpg' }] }] },
    },
    { id: 'd1', kind: 'delivery_photos', sortOrder: 1, status: 'locked', content: {} },
  ]
  const inserted = applyAddonInsert(base, {
    now: 401,
    discovery: { note: '右后轮扎钉', images: ['tire.jpg'] },
  })
  assert.equal(inserted.error, '')
  assert.equal(inserted.workStageFinished, true)
  assert.equal(inserted.nodes[1].id, 'fn_addon_q_401')
  assert.equal(inserted.nodes[1].title, '补充报价')
  assert.deepEqual(inserted.nodes[1].content.discovery.images, ['tire.jpg'])
  // 施工已完结：旧施工里的「报价没有这项」不再重复报
  assert.equal(
    inserted.nodes[1].content.lines.filter((line) => line.name).length,
    0,
  )
  const addonWork = inserted.nodes[2]
  assert.equal(addonWork.id, 'fn_addon_w_401')
  assert.equal(addonWork.title, '补充施工')
  assert.equal(addonWork.status, 'locked')
  assert.equal(addonWork.parentNodeId, 'fn_addon_q_401')
  assert.equal(inserted.nodes[0].status, 'completed')

  // 补充报价未确认：补充施工保持锁定
  const locked = healAddonWorkLocks(inserted.nodes)
  assert.equal(locked.nodes.find((node) => node.id === 'fn_addon_w_401').status, 'locked')

  // 补充报价确认后解锁
  inserted.nodes[1].document.status = 'confirmed'
  const unlocked = healAddonWorkLocks(inserted.nodes)
  assert.equal(unlocked.changed, true)
  assert.equal(unlocked.nodes.find((node) => node.id === 'fn_addon_w_401').status, 'in_progress')
  assert.equal(unlocked.nodes.find((node) => node.id === 'w1').status, 'completed')
})

test('工单金额没把增项算进去时，交车对账会拦住', () => {
  const nodes = buildStandardFlowNodes()
  const quote = nodes.find((n) => n.kind === 'quote_confirm')
  quote.content = { lines: [{ name: '更换机油', amount: 260 }] }
  quote.document = { status: 'confirmed' }
  const work = nodes.find((n) => n.kind === 'work')
  work.content = { findings: [{ partName: '更换机油', amount: 260 }] }
  const inserted = applyAddonInsert(
    nodes.map((n) => (n.kind === 'work' ? { ...n, status: 'in_progress' } : n)),
    { now: 303 },
  )
  const addon = inserted.nodes.find((n) => n.id === 'fn_addon_q_303')
  addon.document.status = 'confirmed'
  addon.content.lines[0].amount = 180
  assert.equal(deliveryAmountBlocked(inserted.nodes), true)
})
