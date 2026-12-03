/**
 * 维修主线 v4 状态机。
 * 口径真源：.trae/prototypes/repair-flow-v4.html（门店 S1–S7）。
 * 输入 fetchRepairView 的真实视图，输出节点状态、当前节点与可走路径。
 * v4 去掉独立的诊断授权 / 拆检 / 可行性 / 复原节点：授权在报价单里按单走，
 * 复原从施工页进入子流程，不占主节点。
 */

const NODE_DEFINITIONS = [
  {
    key: 'intake',
    no: '1',
    label: '接车 · 环车检查',
    shortLabel: '接车',
    evidence: ['环车照片 5 张', '进店里程', '随车物品', '接车完成'],
  },
  {
    key: 'interview',
    no: '2',
    label: '问诊 · 初判',
    shortLabel: '问诊',
    evidence: ['问诊记录', '初判意见', '问诊完成'],
  },
  {
    key: 'quote',
    no: '3',
    label: '报价单 · 授权',
    shortLabel: '报价',
    evidence: ['报价单', '三档价格', '车主确认', '委托书'],
  },
  {
    key: 'work',
    no: '4',
    label: '派工 · 施工',
    shortLabel: '施工',
    evidence: ['旧件对比', '完工扭矩', '施工完成'],
  },
  {
    key: 'completion',
    no: '5',
    label: '竣工检验',
    shortLabel: '竣工',
    evidence: ['3 项完工自检', '路试记录', '合格证有 / 无声明'],
  },
  {
    key: 'settlement',
    no: '6',
    label: '结算清单',
    shortLabel: '结算',
    evidence: ['分项金额', '门店收款'],
  },
  {
    key: 'delivery',
    no: '7',
    label: '交车 · 回访',
    shortLabel: '交车',
    evidence: ['验收签字', '质保告知', '未施工清单', '回访'],
  },
]

const STATE_LABEL = {
  done: '已完成',
  current: '进行中',
  todo: '待办理',
}

function objectOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function normalizeRoute(value) {
  if (['direct', 'simple', 'maintenance'].includes(value)) return 'direct'
  if (['diagnosis', 'complex', 'dismantle'].includes(value)) return 'diagnosis'
  return ''
}

function isConfirmedQuote(quote) {
  return quote && quote.status === 'confirmed'
}

function quoteDoneOf(issues, quotes, realWorks, hasDeliveryReport) {
  if (realWorks.length || hasDeliveryReport) return true
  const activeIssues = issues.filter((issue) => issue.status !== 'rejected')
  if (!activeIssues.length) return quotes.some(isConfirmedQuote)
  const confirmed = quotes.filter(isConfirmedQuote)
  if (!confirmed.length) return false
  const covered = new Set()
  confirmed.forEach((quote) => {
    ;(quote.lines || []).forEach((line) => {
      if (line.sourceIssueId) covered.add(line.sourceIssueId)
      if (line.issueId) covered.add(line.issueId)
    })
  })
  return activeIssues.every((issue) => covered.has(issue.id))
}

function deriveCurrentKey(flags) {
  if (flags.delivery) return 'delivery'
  if (flags.settlement) return 'delivery'
  if (flags.completion) return 'settlement'
  if (flags.work) return 'completion'
  if (flags.quote) return 'work'
  if (flags.interview) return 'quote'
  return flags.intake ? 'interview' : 'intake'
}

function nextKeysOf(currentKey) {
  if (currentKey === 'intake') return ['interview']
  if (currentKey === 'interview') return ['quote']
  if (currentKey === 'quote') return ['work']
  if (currentKey === 'work') return ['completion']
  if (currentKey === 'completion') return ['settlement']
  if (currentKey === 'settlement') return ['delivery']
  return []
}

function evidencePhotoCount(initialState, issues, realWorks, restoration) {
  const intakePhotos = objectOf(initialState.photos)
  const intakeCount = Object.keys(intakePhotos).reduce((total, key) => {
    return total + (Array.isArray(intakePhotos[key]) ? intakePhotos[key].length : 0)
  }, 0)
  const issueCount = issues.reduce((total, issue) => {
    return total + (Array.isArray(issue.evidence) ? issue.evidence.length : 0)
  }, 0)
  const workCount = realWorks.reduce((total, work) => {
    const legacy = Array.isArray(work.images) ? work.images.length : 0
    const evidence = objectOf(work.evidence)
    const categorized = Object.keys(evidence).reduce((sum, key) => {
      return sum + (Array.isArray(evidence[key]) ? evidence[key].length : 0)
    }, 0)
    return total + legacy + categorized
  }, 0)
  const restorationCount = Array.isArray(restoration.photos)
    ? restoration.photos.length
    : Array.isArray(restoration.images)
      ? restoration.images.length
      : 0
  return intakeCount + issueCount + workCount + restorationCount
}

function evidenceStatesOf(key, order, issues, quotes, works, settlement, delivery) {
  const initialState = objectOf(order.initialState)
  if (key === 'intake') {
    const intake = objectOf(initialState.intake)
    const photos = objectOf(initialState.photos)
    const belongings = Array.isArray(intake.belongings) ? intake.belongings : []
    const dashboard = Array.isArray(photos.dashboard) && photos.dashboard.length
      ? photos.dashboard
      : (Array.isArray(photos.odometer) ? photos.odometer : []).concat(
          Array.isArray(photos.fuelGauge) ? photos.fuelGauge : [],
        )
    return [
      (Array.isArray(photos.exterior) ? photos.exterior.length : 0) >= 4 && dashboard.length >= 1,
      order.mileage !== null && order.mileage !== undefined,
      belongings.length > 0 && belongings.every((item) => item && typeof item.present === 'boolean'),
      !!intake.completedAt,
    ]
  }
  if (key === 'interview') {
    const interview = objectOf(initialState.interview)
    return [
      !!String(interview.description || '').trim(),
      !!String(interview.preliminary || '').trim(),
      !!interview.completedAt,
    ]
  }
  if (key === 'quote') {
    const formal = (Array.isArray(quotes) ? quotes : []).filter(
      (quote) => quote.kind === 'formal' && quote.status !== 'cancelled',
    )
    const quote = formal.length ? formal[formal.length - 1] : null
    const lines = quote && Array.isArray(quote.lines) ? quote.lines : []
    const partLines = lines.filter((line) => line.partType || Number(line.partFee) > 0)
    return [
      !!quote,
      partLines.length > 0 && partLines.every((line) => !!line.partType),
      !!quote && quote.status === 'confirmed',
      !!quote && quote.entrustConfirmed === true,
    ]
  }
  if (key === 'work') {
    const workList = Array.isArray(works) ? works : []
    const hasGroup = (group) =>
      workList.length > 0 &&
      workList.every((work) => {
        const evidence = objectOf(work.evidence)
        return group.every((name) => Array.isArray(evidence[name]) && evidence[name].length > 0)
      })
    const addonPending = (Array.isArray(quotes) ? quotes : []).some(
      (quote) => quote.kind === 'addon' && quote.status === 'issued',
    )
    return [
      hasGroup(['oldPart']),
      hasGroup(['torque']),
      workList.length > 0 && workList.every((work) => work.status === 'done') && !addonPending,
    ]
  }
  if (key === 'completion') {
    const inspection = Object.keys(objectOf(initialState.completion)).length
      ? objectOf(initialState.completion)
      : objectOf(initialState.finalInspection)
    const checks = objectOf(inspection.checks)
    const roadTest = objectOf(inspection.roadTest)
    return [
      ['torque', 'roadTest', 'cleaning'].every((check) => checks[check] === true),
      !!String(roadTest.result || '').trim() &&
        roadTest.distanceKm !== undefined &&
        roadTest.distanceKm !== null,
      inspection.certificateIssued === true || inspection.certificateIssued === false,
    ]
  }
  if (key === 'settlement') {
    const paid = !!settlement.paidAt || settlement.status === 'paid'
    return [paid, paid]
  }
  if (key === 'delivery') {
    const delivered = !!(delivery.deliveredAt || delivery.reportStatus === 'confirmed')
    return [delivered, delivered, delivered, delivered]
  }
  return null
}

function buildFlow(view = {}) {
  const order = objectOf(view.order)
  const initialState = objectOf(order.initialState)
  const interview = objectOf(initialState.interview)
  const authorization = objectOf(initialState.diagnosisAuthorization)
  const restoration = objectOf(initialState.restoration)
  const completion = objectOf(Object.keys(objectOf(initialState.completion)).length
    ? initialState.completion
    : initialState.finalInspection)
  const settlement = objectOf(initialState.settlement)

  const issues = Array.isArray(view.issues) ? view.issues : []
  const allQuotes = (Array.isArray(view.quotes) ? view.quotes : []).filter((quote) => quote.status !== 'cancelled')
  const quotes = allQuotes.filter((quote) => quote.kind !== 'authorization')
  const realWorks = (Array.isArray(view.work) ? view.work : []).filter((work) => !work.isVirtual)
  const delivery = objectOf(view.delivery)
  const hasDeliveryReport = !!delivery.generated
  const deliveryDone = order.status === 'delivered' || !!order.deliveredAt || delivery.reportStatus === 'confirmed'
  const hasDomainProgress = !!(
    issues.length ||
    allQuotes.length ||
    realWorks.length ||
    hasDeliveryReport ||
    deliveryDone
  )

  const route = normalizeRoute(interview.route || authorization.route) || 'direct'
  const interviewDone = !!(interview.completedAt || hasDomainProgress)

  const completionDone = !!(completion.inspectedAt || completion.declaredAt || hasDeliveryReport || deliveryDone)
  const workDone = !!(
    (realWorks.length && realWorks.every((work) => work.status === 'done')) || completionDone || deliveryDone
  )
  const settlementDone = !!(settlement.paidAt || settlement.status === 'paid' || deliveryDone)

  const flags = {
    intake: !!objectOf(initialState.intake).completedAt || hasDomainProgress,
    interview: interviewDone,
    quote: quoteDoneOf(issues, quotes, realWorks, hasDeliveryReport || deliveryDone),
    work: workDone,
    completion: completionDone,
    settlement: settlementDone,
    delivery: deliveryDone,
  }

  const currentKey = deriveCurrentKey(flags)
  const nodes = NODE_DEFINITIONS.map((definition) => {
    const state = flags[definition.key] ? 'done' : definition.key === currentKey ? 'current' : 'todo'
    const evidenceStates = evidenceStatesOf(
      definition.key,
      order,
      issues,
      quotes,
      realWorks,
      settlement,
      delivery,
    )
    return {
      ...definition,
      evidence: definition.evidence.map((label, index) => {
        const done = evidenceStates ? evidenceStates[index] : null
        return {
          key: `${definition.key}_${index}`,
          label,
          done,
          stateLabel: done === null ? '' : done ? '已留证' : '待留证',
        }
      }),
      state,
      stateLabel: STATE_LABEL[state],
    }
  })

  const decision = restoration.required === true || restoration.completedAt
    ? 'restore'
    : realWorks.length || hasDeliveryReport || deliveryDone
      ? 'work'
      : ''

  return {
    currentKey,
    currentNode: nodes.find((node) => node.key === currentKey),
    nextKeys: nextKeysOf(currentKey),
    route,
    decision,
    nodes,
    summary: {
      issueCount: issues.length,
      quoteCount: quotes.length,
      workCount: realWorks.length,
      evidencePhotoCount: evidencePhotoCount(initialState, issues, realWorks, restoration),
    },
  }
}

module.exports = { buildFlow }
