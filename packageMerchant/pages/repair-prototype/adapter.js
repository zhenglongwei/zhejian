/**
 * 维修主线 · 后端视图 → 页面展示模型（仅展示映射，不做业务推导）
 * 后端真源：services/merchant-repair.fetchRepairView 返回的 view。
 * 输出形状与原 store.js 保持一致，WXML 无需改动。
 */
const {
  ISSUE_STATUS_LABEL,
  WORK_STATUS_LABEL,
  QUOTE_DISPLAY_LABEL,
  QUOTE_KIND_LABEL,
  LINE_DECISION_LABEL,
  STATUS_TONE,
  money,
  toneOf,
} = require('../../../constants/repair-order')
const { resolveImageSrc } = require('../../../utils/desensitize-url')

function displayImageUrl(raw) {
  const url = typeof raw === 'string' ? raw : String((raw && (raw.url || raw.rawUrl || raw.src)) || '')
  return resolveImageSrc(url)
}

function fmtTime(value) {
  if (!value) return ''
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => (n < 10 ? `0${n}` : `${n}`)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function fmtDateTime(value) {
  if (!value) return ''
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => (n < 10 ? `0${n}` : `${n}`)
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function toneOfStatus(status) {
  return STATUS_TONE[status] || toneOf(status) || 'gray'
}

function issueLabel(status) {
  return ISSUE_STATUS_LABEL[status] || status || '处理中'
}

function workLabel(status) {
  return WORK_STATUS_LABEL[status] || status || ''
}

/** 项目行状态文案：施工项状态优先，其次决定（pending 显示“待授权”） */
function lineStateLabel(state) {
  if (WORK_STATUS_LABEL[state]) return WORK_STATUS_LABEL[state]
  if (state === 'pending') return '待授权'
  return LINE_DECISION_LABEL[state] || state || ''
}

function lineStateTone(state) {
  if (state === 'agree') return 'green'
  if (state === 'pending' || state === 'pending_auth') return 'orange'
  if (state === 'defer' || state === 'deferred' || state === 'reject' || state === 'rejected')
    return 'gray'
  return toneOfStatus(state)
}

function quoteLineDetailText(line) {
  return [
    line.plan ? `方案：${line.plan}` : '',
    line.partBrand ? `配件品牌：${line.partBrand}` : '',
    Number(line.laborFee) ? `工时费：${line.laborFeeText || money(line.laborFee)}` : '',
    Number(line.partFee) ? `配件费：${line.partFeeText || money(line.partFee)}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

/** 选择高亮与真实状态分离，正式确认前统一显示“待确认” */
const DECISION_LABEL = { pending: '待确认', agreed: '已同意', deferred: '已暂缓', rejected: '已拒绝' }
const DECISION_TONE = { pending: 'orange', agreed: 'green', deferred: 'gray', rejected: 'gray' }
const QUOTE_CHANGE_LABEL = {
  added: '新增',
  changed: '调价',
  removed: '已移除',
  free: '已免',
  same: '',
}

function quoteDiffText(comparison) {
  if (!comparison) return ''
  return [
    comparison.added ? `新增 ${comparison.added}` : '',
    comparison.changed ? `调价 ${comparison.changed}` : '',
    comparison.removed ? `移除 ${comparison.removed}` : '',
    comparison.free ? `已免 ${comparison.free}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

function albumOf(view) {
  const a = view.album || {}
  const o = view.order || {}
  return {
    plate: a.plate || '',
    model: a.modelLine || '',
    mileage: o.mileage ? `${Number(o.mileage).toLocaleString()} km` : '',
    status: o.status === 'delivered' ? '已交车' : '服务中',
    albumNo: a.albumNo || a.albumId || '',
    owner: a.owner || '',
    advisor: o.advisor || '',
    eta: o.eta || '',
    vin: a.vin || '',
    engineModel: a.engineModel || '',
    chassisCode: a.chassisCode || '',
    displacement: a.displacement || '',
    gearbox: a.gearbox || '',
    modelName: a.modelName || '',
  }
}

function issueMap(view) {
  const map = {}
  ;(view.issues || []).forEach((i) => {
    map[i.id] = i
  })
  return map
}

function projectCard(p) {
  // 报价未确认前，车主可随时改选，所有项目统一显示“待确认”
  const confirmed = p.quoteStatus === 'confirmed'
  const hasWork = !!p.workStatus
  if (hasWork) {
    return {
      id: p.id,
      name: p.name,
      priceText: p.amountText || money(p.amount),
      state: workLabel(p.workStatus),
      tone: lineStateTone(p.workStatus),
      decision: p.decision || '',
      quoteStatus: p.quoteStatus || '',
      quoteCode: p.quoteCode || '',
      isFree: !!p.isFree,
    }
  }
  const state = confirmed ? p.decision || p.state : 'pending'
  return {
    id: p.id,
    name: p.name,
    priceText: p.amountText || money(p.amount),
    state: confirmed ? LINE_DECISION_LABEL[state] || lineStateLabel(state) : '待确认',
    tone: lineStateTone(state),
    decision: p.decision || '',
    quoteStatus: p.quoteStatus || '',
    quoteCode: p.quoteCode || '',
    isFree: !!p.isFree,
  }
}

/** 问题状态按项目聚合，不直接用 issue.status 的笼统「处理中」 */
function issueStage(issue, raw) {
  if (issue.status === 'done') return { label: '已完成', tone: 'green' }
  if (issue.status === 'rejected') return { label: '已取消', tone: 'gray' }
  if (!raw.length) return { label: '待报价', tone: 'orange' }
  if (raw.some((p) => p.quoteStatus === 'draft')) return { label: '待发送', tone: 'orange' }
  if (raw.some((p) => !p.isFree && !(Number(p.amount) > 0))) return { label: '待报价', tone: 'orange' }
  if (raw.some((p) => p.quoteStatus === 'issued' && p.decision === 'pending'))
    return { label: '待确认', tone: 'blue' }
  if (raw.some((p) => ['pending', 'working', 'rework'].includes(p.workStatus)))
    return { label: '施工中', tone: 'blue' }
  if (raw.every((p) => p.workStatus === 'done')) return { label: '已完工', tone: 'green' }
  if (raw.every((p) => p.quoteStatus === 'confirmed')) return { label: '待施工', tone: 'blue' }
  return { label: '进行中', tone: 'blue' }
}

/** 每个问题各自的下一步，维修是多问题并行，不能用一个全局「下一步」概括 */
function issueAction(issue, projects) {
  if (['done', 'rejected'].includes(issue.status)) return { actionKey: 'view', actionLabel: '查看' }
  const raw = issue.projects || []
  // 待报价：没有项目，或有项目但存在未定价（未选免费且金额为空 / 0）的项
  const unpriced = !raw.length || raw.some((p) => !p.isFree && !(Number(p.amount) > 0))
  if (raw.some((p) => p.quoteStatus === 'draft')) return { actionKey: 'quote', actionLabel: '去发送' }
  if (unpriced) return { actionKey: 'quote', actionLabel: '去报价' }
  if (raw.some((p) => p.quoteStatus === 'issued' && p.decision === 'pending'))
    return { actionKey: 'owner', actionLabel: '请车主确认' }
  if (raw.some((p) => ['pending', 'working', 'rework'].includes(p.workStatus)))
    return { actionKey: 'work', actionLabel: '推进施工' }
  if (raw.every((p) => p.quoteStatus === 'confirmed')) return { actionKey: 'work', actionLabel: '去施工' }
  if (raw.every((p) => p.workStatus === 'done')) return { actionKey: 'view', actionLabel: '查看' }
  return { actionKey: 'view', actionLabel: '继续处理' }
}

function issueTimeline(issue) {
  const projects = issue.projects || []
  const closed = ['done', 'rejected'].includes(issue.status)
  const quoteDone = closed || (projects.length > 0 && projects.every((p) => p.quoteStatus === 'confirmed'))
  const workDone =
    closed ||
    (projects.some((p) => p.workStatus) &&
      projects.every((p) => !p.workStatus || ['done', 'deferred', 'rejected'].includes(p.workStatus)))
  const states = [
    'done',
    quoteDone ? 'done' : 'current',
    workDone ? 'done' : quoteDone ? 'current' : 'todo',
    issue.status === 'done' ? 'done' : workDone ? 'current' : 'todo',
  ]
  return ['检测', '报价', '施工', '交车'].map((label, index) => ({
    key: label,
    label,
    state: states[index],
  }))
}

function issueCard(issue, view = {}) {
  const projects = (issue.projects || []).map(projectCard)
  const stage = issueStage(issue, issue.projects || [])
  const next = issueAction(issue, projects)
  let sourceNote = ''
  if (issue.source === 'owner_request' && issue.ownerRequest) {
    sourceNote = issue.ownerRequest.length > 22 ? `${issue.ownerRequest.slice(0, 22)}…` : issue.ownerRequest
  } else if (projects.length) {
    sourceNote = `${projects.length} 个项目`
  }
  return {
    id: issue.id,
    title: issue.title,
    source: issue.sourceLabel || issue.source,
    sourceNote,
    summary: issue.summary || issue.diagnosis || issue.ownerRequest || '',
    status: stage.label,
    tone: stage.tone,
    actionKey: next.actionKey,
    actionLabel: next.actionLabel,
    projects,
    timeline: issueTimeline(issue),
    events: (view.events || []).filter((event) => event.issueId === issue.id).map(eventRow),
  }
}

function eventRow(e) {
  const by = e.actorName || ''
  const note = e.note || ''
  return {
    id: e.id || '',
    at: e.createdAt || '',
    time: fmtTime(e.createdAt),
    title: e.title || '',
    text: e.text || '',
    by,
    note,
    meta: [by, note].filter(Boolean).join(' · '),
    issueId: e.issueId || '',
  }
}

/** 接车作为时间线起点，与事件一起按时间倒序排列 */
function intakeRow(view) {
  const order = view.order || {}
  const initial = order.initialState || {}
  if (!initial.intakeSaved) return null
  const at = initial.intakeSavedAt || order.openedAt
  if (!at) return null
  const photoCount = Object.keys(initial.photos || {}).reduce(
    (total, key) => total + ((initial.photos[key] || []).length || 0),
    0,
  )
  const facts = [
    order.mileage ? `${order.mileage} km` : '未填里程',
    order.advisor || '未填顾问',
    photoCount ? `${photoCount} 张照片` : '',
  ].filter(Boolean)
  return {
    id: 'intake',
    at,
    time: fmtDateTime(at),
    title: '接车',
    text: facts.join(' · '),
    meta: '',
    issueId: '',
  }
}

function overviewEvents(view) {
  const rows = (view.events || []).map(eventRow)
  const intake = intakeRow(view)
  if (intake) rows.push(intake)
  return rows.sort((a, b) => {
    const ta = a.at ? new Date(a.at).getTime() : 0
    const tb = b.at ? new Date(b.at).getTime() : 0
    return tb - ta
  })
}

/** 施工节点只承接已确认或已开工的项目，报价待确认留在报价节点 */
function workIssueCards(view) {
  return (view.issues || [])
    .map((issue) => {
      const projects = (issue.projects || []).filter(
        (project) => project.quoteStatus === 'confirmed' || project.workStatus || project.decision === 'agree',
      )
      if (!projects.length) return null
      return issueCard({ ...issue, projects }, view)
    })
    .filter(Boolean)
}

function workSummaryOf(view) {
  const projects = (view.issues || [])
    .reduce((list, issue) => list.concat(issue.projects || []), [])
    .filter((project) => project.quoteStatus === 'confirmed' || project.workStatus || project.decision === 'agree')
  const waiting = projects.filter((project) => !project.workStatus).length
  const working = projects.filter((project) => ['pending', 'working', 'rework'].includes(project.workStatus)).length
  const done = projects.filter((project) => project.workStatus === 'done').length
  const parts = []
  if (waiting) parts.push(`${waiting} 项待施工`)
  if (working) parts.push(`${working} 项施工中`)
  if (done) parts.push(`${done} 项已完工`)
  return parts.join(' · ')
}

function toOverview(view, activeTab) {
  const issues = (view.issues || []).map((issue) => issueCard(issue, view))
  return {
    album: albumOf(view),
    todo: (view.overview && view.overview.todo) || { label: '当前无阻塞事项', desc: '' },
    approvedText: (view.overview && view.overview.approvedText) || '¥0',
    pendingText: (view.overview && view.overview.pendingText) || '¥0',
    approvedValue: (view.overview && view.overview.approved) || 0,
    pendingValue: (view.overview && view.overview.pending) || 0,
    tab: activeTab || 'project',
    issues,
    workIssues: workIssueCards(view),
    workSummary: workSummaryOf(view),
    quotes: quoteVersions(view).filter((quote) => quote.rawStatus !== 'cancelled'),
    events: overviewEvents(view),
    issueCount: issues.length,
  }
}

function toIssueDetail(view, issueId) {
  const issue = (view.issues || []).find((i) => i.id === issueId)
  if (!issue) return null
  const label = issueLabel(issue.status)
  return {
    id: issue.id,
    title: issue.title,
    source: issue.sourceLabel || issue.source,
    status: label,
    tone: issue.tone || toneOfStatus(issue.status),
    ownerRequest: issue.ownerRequest || '',
    rawSummary: issue.summary || '',
    diagnosis: issue.diagnosis || '',
    plan: issue.plan || '',
    evidence: (issue.evidence || [])
      .map((entry) => {
        const url = displayImageUrl(entry)
        return url ? { ...(typeof entry === 'object' ? entry : {}), url } : null
      })
      .filter(Boolean),
    projects: (issue.projects || []).map(projectCard),
    works: (view.work || [])
      .filter((w) => w.issueId === issue.id && !w.isVirtual)
      .map((w) => ({
        id: w.id,
        name: w.name,
        status: w.status,
        statusLabel: workLabel(w.status),
        tone: toneOfStatus(w.status),
        images: (w.images || []).map(displayImageUrl).filter(Boolean),
      })),
    rework: (view.reworks || []).filter((r) => r.issueId === issue.id),
    events: (view.events || []).filter((e) => e.issueId === issue.id).map(eventRow),
    approvedText: (view.overview && view.overview.approvedText) || '¥0',
    pendingText: (view.overview && view.overview.pendingText) || '¥0',
  }
}

function quoteVersions(view) {
  return (view.quotes || []).map((q) => ({
    id: q.id,
    code: q.code,
    issueId: q.issueId || '',
    issueTitle: q.issueTitle || '',
    kind: q.kindLabel || q.kind,
    kindRaw: q.kind,
    status: q.displayLabel || q.displayStatus || q.status,
    rawStatus: q.status,
    issued: !!q.issued,
    issuedAt: fmtTime(q.issuedAt),
    tone: toneOfStatus(q.displayStatus || q.status),
    totalText: q.totalText || money(q.total),
  }))
}

function quoteDetail(view, quoteId) {
  const q = (view.quotes || []).find((x) => x.id === quoteId)
  if (!q) return null
  const imap = issueMap(view)
  const isDraft = q.status === 'draft'
  const hasConfirmed = q.status === 'confirmed' || !!q.confirmedAt
  return {
    id: q.id,
    code: q.code,
    issueId: q.issueId || '',
    issueTitle: q.issueTitle || '',
    kind: q.kindLabel || q.kind,
    title: `${q.code} · ${q.kindLabel || QUOTE_KIND_LABEL[q.kind] || ''}`,
    status: q.displayLabel || q.displayStatus || q.status,
    rawStatus: q.status,
    tone: toneOfStatus(q.displayStatus || q.status),
    issued: !!q.issued,
    issuedAt: fmtTime(q.issuedAt),
    scope: q.scopeText || '',
    boundary: q.boundaryText || '',
    confirmNote: q.channelNote || (q.confirmedBy ? `${q.confirmedBy} · ${fmtTime(q.confirmedAt)}` : ''),
    discovery: q.discovery || '',
    impact: q.impact || '',
    totalText: q.totalText || money(q.total),
    pendingCount: isDraft ? 0 : (q.lines || []).filter((l) => l.decision === 'pending').length,
    lines: (q.lines || []).map((l) => {
      const issue = imap[l.issueId]
      return {
        id: l.id,
        name: l.name,
        issueId: l.issueId || '',
        originLineId: l.originLineId || '',
        amount: Number(l.amount) || 0,
        plan: l.plan || '',
        partBrand: l.partBrand || '',
        partFee: Number(l.partFee) || 0,
        laborFee: Number(l.laborFee) || 0,
        detailText: quoteLineDetailText(l),
        issueTitle: issue ? issue.title : '',
        priceText: l.amountText || money(l.amount),
        decision: l.decision,
        state: isDraft ? '未发送' : hasConfirmed ? lineStateLabel(l.decision) : '待确认',
        tone: isDraft ? 'gray' : hasConfirmed ? lineStateTone(l.decision) : 'orange',
        decidedAt: fmtTime(l.decidedAt),
      }
    }),
  }
}

/** 各问题当前车主可见报价：新版替换旧版，草稿不遮蔽已发出版本；无问题的保养报价也纳入。 */
function currentIssueQuotes(view) {
  const latestByIssue = {}
  // getRepairView 按 sortOrder 升序返回；同问题后出现的报价覆盖旧版。
  ;((view && view.quotes) || []).forEach((q) => {
    if (!['issued', 'confirmed'].includes(q.status)) return
    latestByIssue[q.issueId || ''] = q
  })
  return Object.keys(latestByIssue).map((issueId) => latestByIssue[issueId])
}

function toQuotePage(view, activeQuoteId, issueId) {
  const quotes = view.quotes || []
  const issues = (view.issues || []).map((i) => ({
    id: i.id,
    title: i.title,
    label: i.title,
  }))
  // 顶部 tab 为行项目，每个行项目各自拥有 V1/V2/V3 报价版本
  const issueTabs = issues.map((i) => {
    const list = quotes.filter((q) => q.issueId === i.id)
    return {
      id: i.id,
      title: i.title,
      label: i.label,
      count: list.length,
      hasDraft: list.some((q) => q.status === 'draft'),
    }
  })
  const quoteIssueId = (quotes.find((q) => q.id === activeQuoteId) || {}).issueId || ''
  const preferred = [issueId, quoteIssueId].find(
    (id) => id && issueTabs.some((t) => t.id === id),
  )
  const activeIssueId =
    preferred ||
    (issueTabs.find((t) => t.count) || issueTabs[0] || {}).id ||
    ''
  const scopedView = {
    ...view,
    quotes: quotes.filter((q) => (q.issueId || '') === activeIssueId),
  }
  const versions = quoteVersions(scopedView)
  const fallback =
    [...versions].reverse().find((v) => v.rawStatus !== 'cancelled') ||
    versions[versions.length - 1]
  const current = versions.some((v) => v.id === activeQuoteId)
    ? activeQuoteId
    : (fallback && fallback.id) || ''
  const currentQuote =
    [...scopedView.quotes]
      .reverse()
      .find((q) => ['issued', 'confirmed'].includes(q.status)) || null
  const currentLines = (currentQuote && currentQuote.lines) || []
  const approved =
    currentQuote && currentQuote.status === 'confirmed'
      ? currentLines
          .filter((l) => l.decision === 'agree')
          .reduce((sum, l) => sum + (Number(l.amount) || 0), 0)
      : 0
  const pending = currentLines
    .filter((l) => currentQuote.status === 'issued' || l.decision === 'pending')
    .reduce((sum, l) => sum + (Number(l.amount) || 0), 0)
  // 已报价未通知：所有草稿态报价，供「发送给车主」勾选确认
  const unsentDrafts = (view.quotes || [])
    .filter((q) => q.status === 'draft')
    .map((q) => ({
      id: q.id,
      code: q.code,
      issueId: q.issueId || '',
      issueTitle: q.issueTitle || '常规保养',
      amount:
        Number(q.total) ||
        (q.lines || []).reduce((s, l) => s + (Number(l.amount) || 0), 0),
      lineCount: (q.lines || []).length,
    }))
  // 下一个还没报价的行项目（跳过当前），全部报完则为空
  const activeIndex = issues.findIndex((i) => i.id === activeIssueId)
  let nextIssueToQuoteId = ''
  for (let k = 1; k <= issues.length; k++) {
    const idx = (activeIndex + k) % issues.length
    if (idx === activeIndex) break
    if (issueTabs[idx] && issueTabs[idx].count === 0) {
      nextIssueToQuoteId = issues[idx].id
      break
    }
  }
  return {
    approvedText: money(approved),
    pendingText: money(pending),
    approvedValue: approved,
    pendingValue: pending,
    issueTabs,
    activeIssueId,
    activeIssueLabel: (issues.find((i) => i.id === activeIssueId) || {}).title || '',
    versions,
    activeQuoteId: current,
    detail: quoteDetail(scopedView, current),
    issues,
    issueOptions: issues,
    unsentDrafts,
    unsentCount: unsentDrafts.length,
    nextIssueToQuoteId,
  }
}

function workCard(view, w) {
  const imap = issueMap(view)
  const issue = imap[w.issueId]
  return {
    id: w.id,
    name: w.name,
    issueId: w.issueId,
    issueTitle: issue ? issue.title : '',
    quoteCode: w.quoteCode || '',
    parentWorkId: w.parentWorkId || '',
    priceText: money(w.amount),
    status: workLabel(w.status),
    tone: toneOfStatus(w.status),
    auth: w.authNote || '',
    evidence: w.evidenceNote || '',
    images: (w.images || []).map(displayImageUrl).filter(Boolean),
    reworks: (view.reworks || [])
      .filter((r) => r.workId === w.id)
      .map((r) => ({
        id: r.id,
        status: r.status,
        priceText: money(r.amount || 0),
        note: r.note || r.reason || '',
      })),
  }
}

function toWorkPage(view) {
  const quoteByLine = {}
  currentIssueQuotes(view).forEach((quote) => {
    ;(quote.lines || []).forEach((line) => {
      quoteByLine[line.id] = quote
    })
  })
  const all = (view.work || [])
    .filter((work) => !work.isVirtual || quoteByLine[work.quoteLineId])
    .map((work) => {
      const quote = quoteByLine[work.quoteLineId]
      if (work.isVirtual && quote && quote.status !== 'confirmed') {
        return { ...work, status: 'pending_auth' }
      }
      return work
    })
  const topLevel = all.filter(
    (w) => !w.parentWorkId || !all.some((parent) => parent.id === w.parentWorkId),
  )
  const actionable = topLevel.filter(
    (w) => !w.isVirtual && ['pending', 'working', 'rework', 'done'].includes(w.status),
  )
  const blocked = topLevel.filter(
    (w) => w.isVirtual || ['pending_auth', 'deferred', 'rejected'].includes(w.status),
  )
  const withChildren = (w) => {
    const card = workCard(view, w)
    card.children = all
      .filter((child) => child.parentWorkId === w.id)
      .map((child) => workCard(view, child))
    card.hasChildren = card.children.length > 0
    return card
  }
  const focus =
    actionable.find((w) => ['working', 'rework'].includes(w.status)) ||
    actionable[0] ||
    null
  const s1 = (view.quotes || []).find((q) => q.kind === 'addon')
  return {
    focus: focus ? { name: focus.name } : null,
    approvedText: (view.overview && view.overview.approvedText) || '¥0',
    work: actionable.map(withChildren),
    blocked: blocked.map(withChildren),
    s1: s1
      ? {
          code: s1.code,
          totalText: s1.totalText || money(s1.total),
          tone: toneOfStatus(s1.displayStatus || s1.status),
          status: s1.displayLabel || s1.displayStatus || s1.status,
          discovery: s1.discovery || '',
        }
      : null,
  }
}

function toOwner(view) {
  const latestQuotes = currentIssueQuotes(view)
  const latestLineIds = new Set(
    latestQuotes.flatMap((q) => (q.lines || []).map((line) => line.id)),
  )
  const issuedQuotes = latestQuotes.filter((q) => q.status === 'issued')
  const issuedLineIds = new Set(
    issuedQuotes.flatMap((q) => (q.lines || []).map((line) => line.id)),
  )
  const quoteByIssue = {}
  latestQuotes.forEach((quote) => {
    quoteByIssue[quote.issueId || ''] = quote
  })
  const combinedComparison = latestQuotes.reduce(
    (total, quote) => {
      const diff = quote.comparison
      if (!diff) return total
      total.added += diff.added || 0
      total.changed += diff.changed || 0
      total.removed += diff.removed || 0
      total.free += diff.free || 0
      return total
    },
    { added: 0, changed: 0, removed: 0, free: 0 },
  )
  const approvedValue = latestQuotes
    .filter((q) => q.status === 'confirmed')
    .flatMap((q) => q.lines || [])
    .filter((line) => line.decision === 'agree')
    .reduce((sum, line) => sum + (Number(line.amount) || 0), 0)
  const pendingValue = latestQuotes
    .flatMap((q) =>
      (q.lines || []).filter((line) => q.status === 'issued' || line.decision === 'pending'),
    )
    .reduce((sum, line) => sum + (Number(line.amount) || 0), 0)
  const groups = (view.issues || [])
    .map((issue) => {
      const quote = quoteByIssue[issue.id] || null
      const comparison = (quote && quote.comparison) || null
      const rows = (issue.projects || [])
        .filter((p) => p.quoteCode && latestLineIds.has(p.id))
        .map((p) => {
          const decision = p.decision
          const oldDecision =
            decision === 'agree'
              ? 'agreed'
              : decision === 'defer'
                ? 'deferred'
                : decision === 'reject'
                  ? 'rejected'
                  : 'pending'
          const diffRow = comparison
            ? (comparison.rows || []).find((row) => row.currentLineId === p.id)
            : null
          return {
            id: p.id,
            name: p.name,
            price: Number(p.amount) || 0,
            priceText: p.amountText || money(p.amount),
            change: (diffRow && diffRow.change) || '',
            changeLabel: QUOTE_CHANGE_LABEL[(diffRow && diffRow.change) || ''] || '',
            oldPriceText:
              diffRow && ['changed', 'free'].includes(diffRow.change) ? diffRow.previousAmountText : '',
            isDismantleFee: !!p.isDismantleFee,
            isFree: !!p.isFree,
            detailText: quoteLineDetailText(p),
            decision: oldDecision,
            state: p.quoteStatus === 'confirmed' ? DECISION_LABEL[oldDecision] : '待确认',
            tone: p.quoteStatus === 'confirmed' ? DECISION_TONE[oldDecision] : 'orange',
            quoteCode: p.quoteCode,
            quoteAt: '',
            decidedAt: '',
            pending: oldDecision === 'pending',
            canDecide: issuedLineIds.has(p.id),
          }
        })
      const comparisonView = comparison
        ? {
            ...comparison,
            rows: (comparison.rows || []).map((row) => ({
              ...row,
              changeLabel: QUOTE_CHANGE_LABEL[row.change] || '',
            })),
            previousTotalText: money(comparison.previousTotal),
            currentTotalText: money(comparison.currentTotal),
          }
        : null
      const removedRows = comparisonView
        ? comparisonView.rows.filter((row) => row.change === 'removed')
        : []
      return {
        id: issue.id,
        title: issue.title,
        summary: issue.diagnosis || issue.summary || issue.ownerRequest || '',
        plan: issue.plan || '',
        status: issueLabel(issue.status),
        tone: issue.tone || toneOfStatus(issue.status),
        rows,
        removedRows,
        quoteId: (quote && quote.id) || '',
        quoteCode: (quote && quote.code) || '',
        stageLabel: (quote && quote.stageLabel) || '',
        comparison: comparisonView,
        diffText: quoteDiffText(comparison),
        needCount: rows.filter((r) => r.pending).length,
      }
    })
    .filter((g) => g.rows.length)
  return {
    album: albumOf(view),
    approvedText: money(approvedValue),
    pendingText: money(pendingValue),
    pendingValue,
    approvedValue,
    groups,
    hasDiff: !!quoteDiffText(combinedComparison),
    diffText: quoteDiffText(combinedComparison),
    confirmQuoteIds: issuedQuotes.map((q) => q.id),
    hasIssued: issuedLineIds.size > 0,
    needTotal: groups.reduce((s, g) => s + g.needCount, 0),
  }
}

function toDelivery(view) {
  const d = view.delivery || {}
  const imap = issueMap(view)
  return {
    generated: !!d.generated,
    reportStatus: d.reportStatus || '',
    reportNo: d.reportNo || '',
    reportAt: fmtTime(d.reportAt),
    album: albumOf(view),
    finalText: d.finalText || money(d.finalAmount || 0),
    completed: (d.completed || []).map((c) => ({
      name: c.name,
      priceText: money(c.amount),
      verify: c.verify || '已完工',
    })),
    reworks: (d.reworks || []).map((r) => ({
      id: r.id,
      name: (r.itemNames && r.itemNames[0]) || '返工',
      priceText: money(r.amount || 0),
      note: r.note || r.reason || '',
    })),
    unprocessed: (d.unprocessed || []).map((u) => {
      const issue = imap[u.issueId]
      return {
        id: u.id,
        name: u.name,
        priceText: u.amountText || money(u.amount),
        issueTitle: issue ? issue.title : '',
        state: LINE_DECISION_LABEL[u.decision] || u.decision,
        tone: lineStateTone(u.decision),
        reason: u.reason || '',
      }
    }),
    incomplete: (d.incomplete || []).map((i) => i.name),
    warranty: [
      d.warranty && d.warranty.conclusion ? `结论：${d.warranty.conclusion}` : '',
      d.warranty && d.warranty.period ? `质保：${d.warranty.period}` : '',
      d.warranty && d.warranty.notes ? d.warranty.notes : '',
    ]
      .filter(Boolean)
      .join('；'),
  }
}

module.exports = {
  fmtTime,
  money,
  toOverview,
  toIssueDetail,
  toQuotePage,
  toWorkPage,
  toOwner,
  toDelivery,
}
