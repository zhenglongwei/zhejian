/**
 * 维修主线 v3 状态机。
 * 输入 fetchRepairView 的真实视图，输出节点状态、当前节点与可走路径。
 * 新节点字段尚未落库时，只用既有下游单据定位旧工单进度，不补写任何证据状态。
 */

const NODE_DEFINITIONS = [
  {
    key: 'intake',
    no: '1',
    label: '接车 · 环车检查',
    shortLabel: '接车',
    evidence: ['环车照片', '里程 / 油量读数', '随车物品', '进厂交接单双方签字'],
  },
  {
    key: 'interview',
    no: '2',
    label: '问诊 · 初判',
    shortLabel: '问诊',
    evidence: ['问诊记录', '初步判断', '简单 / 复杂分流'],
  },
  {
    key: 'authorization',
    no: '3',
    label: '诊断授权',
    shortLabel: '授权',
    evidence: ['诊断费与抵扣规则', '车主授权记录'],
  },
  {
    key: 'inspection',
    no: '4',
    label: '拆检 · 检测项',
    shortLabel: '拆检',
    evidence: ['检测项', '实测值', '故障部位照片'],
  },
  {
    key: 'quote',
    no: '5',
    label: '报价单 · 确认',
    shortLabel: '报价',
    evidence: ['报价单版本', '配件属性', '车主确认记录', '维修委托书'],
  },
  {
    key: 'feasibility',
    no: '6',
    label: '可行性判断',
    shortLabel: '可行性',
    evidence: ['判断结论与依据', '未施工清单', '车主确认记录'],
  },
  {
    key: 'restoration',
    no: '6b',
    label: '复原 · 风险告知',
    shortLabel: '复原',
    evidence: ['装复照片', '扭矩与路试记录', '风险告知书签字', '诊断费收款'],
  },
  {
    key: 'work',
    no: '7',
    label: '派工 · 施工',
    shortLabel: '施工',
    evidence: ['拆卸前 / 旧件 / 新件照片', '装配中 / 扭矩 / 完工照片', '增项确认记录'],
  },
  {
    key: 'completion',
    no: '8',
    label: '竣工检验',
    shortLabel: '竣工',
    evidence: ['竣工检验数据', '路试记录', '出厂合格证'],
  },
  {
    key: 'settlement',
    no: '9',
    label: '结算清单',
    shortLabel: '结算',
    evidence: ['材料 / 工时 / 加工 / 诊断四分项', '配件属性', '门店收款确认', '门店发票'],
  },
  {
    key: 'delivery',
    no: '10',
    label: '交车 · 回访',
    shortLabel: '交车',
    evidence: ['验收交接单签字', '质保告知', '未施工清单签字', '旧件交付记录', '回访记录'],
  },
]

const STATE_LABEL = {
  done: '已完成',
  current: '进行中',
  todo: '待办理',
  conditional: '条件节点',
  skipped: '不适用',
}

function objectOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function normalizeRoute(value) {
  if (['direct', 'simple', 'maintenance'].includes(value)) return 'direct'
  if (['diagnosis', 'complex', 'dismantle'].includes(value)) return 'diagnosis'
  return ''
}

function normalizeDecision(value) {
  if (['work', 'continue', 'repair'].includes(value)) return 'work'
  if (['restore', 'restoration'].includes(value)) return 'restore'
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
  // 整单报价（issueId 为空）与旧的分组报价统一按报价行覆盖的检测项判断
  const covered = new Set()
  confirmed.forEach((quote) => {
    ;(quote.lines || []).forEach((line) => {
      if (line.sourceIssueId) covered.add(line.sourceIssueId)
      if (line.issueId) covered.add(line.issueId)
    })
  })
  return activeIssues.every((issue) => covered.has(issue.id))
}

function deriveCurrentKey(flags, route, decision) {
  if (flags.delivery) return 'delivery'
  if (decision === 'restore') return flags.restoration ? 'delivery' : 'restoration'
  if (flags.settlement) return 'delivery'
  if (flags.completion) return 'settlement'
  if (flags.work) return 'completion'
  if (flags.feasibility) return 'work'
  if (flags.quote) return 'feasibility'
  if (route === 'direct' && flags.interview) return 'quote'
  if (route === 'diagnosis') {
    if (flags.inspection) return 'quote'
    if (flags.authorization) return 'inspection'
    if (flags.interview) return 'authorization'
  }
  return flags.intake ? 'interview' : 'intake'
}

function nextKeysOf(currentKey, route, decision) {
  if (currentKey === 'intake') return ['interview']
  if (currentKey === 'interview') {
    if (route === 'direct') return ['quote']
    if (route === 'diagnosis') return ['authorization']
    return ['authorization', 'quote']
  }
  if (currentKey === 'authorization') return ['inspection']
  if (currentKey === 'inspection' || currentKey === 'quote') {
    return currentKey === 'quote' ? ['feasibility'] : ['quote']
  }
  if (currentKey === 'feasibility') {
    if (decision === 'work') return ['work']
    if (decision === 'restore') return ['restoration']
    return ['work', 'restoration']
  }
  if (currentKey === 'restoration') return ['delivery']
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

function evidenceStatesOf(key, order, issues, quotes, works) {
  const initialState = objectOf(order.initialState)
  if (key === 'intake') {
    const intake = objectOf(initialState.intake)
    const photos = objectOf(initialState.photos)
    const signatures = objectOf(intake.signatures)
    const belongings = Array.isArray(intake.belongings) ? intake.belongings : []
    return [
      ['exterior', 'odometer', 'fuelGauge'].every((group) => {
        const count = Array.isArray(photos[group]) ? photos[group].length : 0
        return count >= (group === 'exterior' ? 4 : 1)
      }),
      order.mileage !== null && order.mileage !== undefined && !!intake.fuelLevel,
      belongings.length > 0 && belongings.every((item) => item && typeof item.present === 'boolean'),
      !!(intake.completedAt && ['merchant', 'owner'].every((role) => {
        const signature = signatures[role]
        return typeof signature === 'string' ? signature : signature && signature.url
      })),
    ]
  }
  if (key === 'interview') {
    const interview = objectOf(initialState.interview)
    return [
      !!String(interview.description || '').trim(),
      !!String(interview.preliminary || '').trim(),
      !!(interview.completedAt && normalizeRoute(interview.route)),
    ]
  }
  if (key === 'authorization') {
    const authorization = objectOf(initialState.diagnosisAuthorization)
    return [
      !!(authorization.trigger && authorization.feeAmount !== undefined && authorization.feeAmount !== null),
      !!authorization.authorizedAt || ['approved', 'authorized', 'confirmed'].includes(authorization.status),
    ]
  }
  if (key === 'inspection') {
    const detection = issues.filter((issue) => issue.source === 'detection' && issue.status !== 'rejected')
    return [
      detection.length > 0,
      detection.some((issue) => Array.isArray(issue.measured) && issue.measured.length > 0),
      detection.some((issue) => Array.isArray(issue.evidence) && issue.evidence.length > 0),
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
  if (key === 'feasibility') {
    const feasibility = objectOf(initialState.feasibility)
    const answers = Array.isArray(feasibility.answers) ? feasibility.answers : []
    const confirmed = (Array.isArray(quotes) ? quotes : []).some(
      (quote) => quote.kind === 'formal' && quote.status === 'confirmed',
    )
    return [
      answers.length === 3 && !!feasibility.decision && !!String(feasibility.conclusion || '').trim(),
      Array.isArray(feasibility.unperformed),
      confirmed,
    ]
  }
  if (key === 'restoration') {
    const restoration = objectOf(initialState.restoration)
    const photos = Array.isArray(restoration.photos) ? restoration.photos : []
    const torque = Array.isArray(restoration.torque) ? restoration.torque : []
    const roadTest = objectOf(restoration.roadTest)
    const riskNotice = objectOf(restoration.riskNotice)
    const authorization = objectOf(initialState.diagnosisAuthorization)
    const feeAmount = Number(authorization.feeAmount) || 0
    return [
      photos.length >= 3,
      torque.length > 0 &&
        !!String(roadTest.result || '').trim() &&
        roadTest.distanceKm !== undefined &&
        roadTest.distanceKm !== null,
      !!(riskNotice.signature && riskNotice.acknowledgedAt),
      feeAmount === 0 || !!restoration.feeCollectedAt,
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
      hasGroup(['before', 'oldPart', 'newPart']),
      hasGroup(['assembly', 'torque', 'finish']),
      !addonPending,
    ]
  }
  if (key === 'completion') {
    const inspection = Object.keys(objectOf(initialState.completion)).length
      ? objectOf(initialState.completion)
      : objectOf(initialState.finalInspection)
    const items = Array.isArray(inspection.items) ? inspection.items : []
    const workList = Array.isArray(works) ? works : []
    const allPass =
      workList.length > 0 &&
      items.length === workList.length &&
      items.every((item) => item.result === 'pass') &&
      workList.every((work) => items.some((item) => item.workId === work.id))
    const roadTest = objectOf(inspection.roadTest)
    return [
      allPass,
      !!String(roadTest.result || '').trim() &&
        roadTest.distanceKm !== undefined &&
        roadTest.distanceKm !== null,
      !!inspection.certificateIssuedAt,
    ]
  }
  return null
}

function buildFlow(view = {}) {
  const order = objectOf(view.order)
  const initialState = objectOf(order.initialState)
  const interview = objectOf(initialState.interview)
  const authorization = objectOf(initialState.diagnosisAuthorization)
  const feasibility = objectOf(initialState.feasibility)
  const restoration = objectOf(initialState.restoration)
  const completion = objectOf(Object.keys(objectOf(initialState.completion)).length
    ? initialState.completion
    : initialState.finalInspection)
  const settlement = objectOf(initialState.settlement)

  const issues = Array.isArray(view.issues) ? view.issues : []
  const allQuotes = (Array.isArray(view.quotes) ? view.quotes : []).filter((quote) => quote.status !== 'cancelled')
  // 诊断授权单只用于授权节点，不参与报价进度与金额口径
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

  const explicitRoute = normalizeRoute(interview.route || authorization.route)
  const route = explicitRoute ||
    (authorization.required === true ? 'diagnosis' : issues.length ? 'diagnosis' : quotes.length ? 'direct' : '')
  const interviewDone = !!(interview.completedAt || hasDomainProgress)
  const detectionIssues = issues.filter((issue) => issue.source === 'detection' && issue.status !== 'rejected')
  const inspectionDone = !!(
    detectionIssues.length ||
    quotes.length ||
    realWorks.length ||
    hasDeliveryReport ||
    deliveryDone
  )
  const authorizationDone = ['approved', 'authorized', 'confirmed'].includes(authorization.status) ||
    !!authorization.authorizedAt

  // 旧工单已有交车报告时只用于定位进度；新合格证仍以 completion 字段为准。
  const completionDone = !!(completion.certificateIssuedAt || completion.completedAt || hasDeliveryReport || deliveryDone)
  const explicitDecision = normalizeDecision(feasibility.decision || feasibility.outcome || feasibility.result)
  const decision = explicitDecision ||
    (restoration.required === true || restoration.completedAt
      ? 'restore'
      : realWorks.length || hasDeliveryReport || deliveryDone
        ? 'work'
        : '')
  const restorationDone = decision === 'restore' && !!(
    restoration.completedAt || ['done', 'completed'].includes(restoration.status) || deliveryDone
  )
  const workDone = decision !== 'restore' && !!(
    (realWorks.length && realWorks.every((work) => work.status === 'done')) || completionDone || deliveryDone
  )
  const settlementDone = decision !== 'restore' && !!(
    settlement.paidAt || settlement.status === 'paid' || deliveryDone
  )

  const flags = {
    intake: !!objectOf(initialState.intake).completedAt || hasDomainProgress,
    interview: interviewDone,
    authorization: route === 'diagnosis' && authorizationDone,
    inspection: route === 'diagnosis' && inspectionDone,
    quote: quoteDoneOf(issues, quotes, realWorks, hasDeliveryReport || deliveryDone),
    feasibility: !!decision,
    restoration: restorationDone,
    work: workDone,
    completion: completionDone,
    settlement: settlementDone,
    delivery: deliveryDone,
  }

  const currentKey = deriveCurrentKey(flags, route, decision)
  const nodes = NODE_DEFINITIONS.map((definition) => {
    let state = flags[definition.key] ? 'done' : definition.key === currentKey ? 'current' : 'todo'
    const skipped =
      (route === 'direct' && ['authorization', 'inspection'].includes(definition.key)) ||
      (decision === 'work' && definition.key === 'restoration') ||
      (decision === 'restore' && ['work', 'completion', 'settlement'].includes(definition.key))
    const conditional =
      (!route && ['authorization', 'inspection'].includes(definition.key) && definition.key !== currentKey) ||
      (!decision && definition.key === 'restoration' && definition.key !== currentKey)
    if (skipped) state = 'skipped'
    else if (conditional && !flags[definition.key]) state = 'conditional'
    const evidenceStates = evidenceStatesOf(definition.key, order, issues, quotes, realWorks)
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

  return {
    currentKey,
    currentNode: nodes.find((node) => node.key === currentKey),
    nextKeys: nextKeysOf(currentKey, route, decision),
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
