/**
 * 维修主线 · 后端视图 → 页面展示模型（仅展示映射，不做业务推导）
 * 后端真源：services/merchant-repair.fetchRepairView 返回的 view。
 * 模型：一张工单一份当前报价（issueId 为空 = 工单级），项目按业务类型分组。
 */
const {
  ISSUE_STATUS_LABEL,
  WORK_STATUS_LABEL,
  QUOTE_DISPLAY_LABEL,
  QUOTE_KIND_LABEL,
  LINE_DECISION_LABEL,
  STATUS_TONE,
  BUSINESS_TYPE_LABEL,
  money,
  toneOf,
} = require('../../../constants/repair-order')

/** 业务类型展示顺序：保养 / 维修 / 钣喷 / 美容 / 其他 */
const BT_ORDER = ['maintenance', 'repair', 'body', 'beauty', 'other']

function btKey(line) {
  const k = (line && line.businessType) || ''
  return BUSINESS_TYPE_LABEL[k] ? k : 'other'
}
function btLabel(key) {
  return BUSINESS_TYPE_LABEL[key] || BUSINESS_TYPE_LABEL.other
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

function issueCard(issue) {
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

/* ----------------------- 工单级报价与业务类型分组 ----------------------- */

/** 工单级报价（issueId 为空）；若全是历史按问题报价，则回退全部展示，避免空页 */
function orderQuotes(view) {
  const all = view.quotes || []
  const orderLevel = all.filter((q) => !q.issueId)
  return orderLevel.length ? orderLevel : all
}

/** 当前车主可见版本：最新已发出 / 已确认（用于金额统计、分组、车主确认） */
function currentOrderQuote(view) {
  return (
    [...orderQuotes(view)]
      .reverse()
      .find((q) => ['issued', 'confirmed'].includes(q.status)) || null
  )
}

/** 按业务类型把行分组，保持 BT_ORDER 顺序 */
function groupByBusinessType(lines) {
  const buckets = {}
  BT_ORDER.forEach((k) => {
    buckets[k] = []
  })
  ;(lines || []).forEach((l) => {
    buckets[btKey(l)].push(l)
  })
  return BT_ORDER.filter((k) => buckets[k].length).map((k) => {
    const list = buckets[k]
    const total = list.reduce((s, l) => s + (Number(l.amount) || 0), 0)
    return {
      key: k,
      label: btLabel(k),
      lines: list,
      count: list.length,
      total,
      totalText: money(total),
      agreedCount: list.filter((l) => l.decision === 'agree').length,
      pendingCount: list.filter((l) => l.decision === 'pending').length,
    }
  })
}

/** 报价主行动作：按当前报价状态决定去哪 */
function quoteAction(view) {
  const cur = currentOrderQuote(view)
  const lines = (cur && cur.lines) || []
  if (!cur || !lines.length) return { label: '去报价', act: 'quote' }
  if (cur.status === 'draft') return { label: '完善报价', act: 'quote' }
  if (cur.status === 'issued') {
    if (lines.some((l) => l.decision === 'pending')) return { label: '请车主确认', act: 'owner' }
    return { label: '进入施工', act: 'work' }
  }
  if (cur.status === 'confirmed') return { label: '进入施工', act: 'work' }
  return { label: '查看报价', act: 'quote' }
}

function toOverview(view, activeTab) {
  const cur = currentOrderQuote(view)
  const curLines = (cur && cur.lines) || []
  const quoteGroups = groupByBusinessType(curLines)
  const quoteTotal = curLines.reduce((s, l) => s + (Number(l.amount) || 0), 0)
  const approvedValue =
    cur && cur.status === 'confirmed'
      ? curLines.filter((l) => l.decision === 'agree').reduce((s, l) => s + (Number(l.amount) || 0), 0)
      : 0
  const pendingValue =
    cur && cur.status === 'issued'
      ? curLines.filter((l) => l.decision === 'pending').reduce((s, l) => s + (Number(l.amount) || 0), 0)
      : 0
  // 检测发现回看列表：轻量展示，点进详情看照片与检查情况（报价仍为工单级，不以 issue 组织）
  const issues = (view.issues || []).map((i) => {
    const evidence = (i.evidence || [])
      .map((e) => (typeof e === 'string' ? e : (e && e.url) || ''))
      .filter(Boolean)
    return {
      id: i.id,
      title: i.title || '',
      source: i.sourceLabel || i.source || '',
      status: issueLabel(i.status),
      tone: i.tone || toneOfStatus(i.status),
      thumb: evidence[0] || '',
      photoCount: evidence.length,
    }
  })
  return {
    album: albumOf(view),
    todo: (view.overview && view.overview.todo) || { label: '当前无阻塞事项', desc: '' },
    approvedText: money(approvedValue),
    pendingText: money(pendingValue),
    approvedValue,
    pendingValue,
    tab: activeTab || 'project',
    quoteGroups,
    quoteTotal,
    quoteTotalText: money(quoteTotal),
    quoteAction: quoteAction(view),
    quoteExists: !!cur,
    events: overviewEvents(view),
    issues,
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
      .map((e) => (typeof e === 'string' ? { url: e } : e))
      .filter((e) => e && e.url),
    projects: (issue.projects || []).map(projectCard),
    works: (view.work || [])
      .filter((w) => w.issueId === issue.id && !w.isVirtual)
      .map((w) => ({
        id: w.id,
        name: w.name,
        status: w.status,
        statusLabel: workLabel(w.status),
        tone: toneOfStatus(w.status),
        images: w.images || [],
      })),
    rework: (view.reworks || []).filter((r) => r.issueId === issue.id),
    events: (view.events || []).filter((e) => e.issueId === issue.id).map(eventRow),
    approvedText: (view.overview && view.overview.approvedText) || '¥0',
    pendingText: (view.overview && view.overview.pendingText) || '¥0',
  }
}

function quoteVersions(list) {
  return list.map((q) => ({
    id: q.id,
    code: q.code,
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
  const isDraft = q.status === 'draft'
  const hasConfirmed = q.status === 'confirmed' || !!q.confirmedAt
  const lines = (q.lines || []).map((l) => ({
    id: l.id,
    name: l.name,
    businessType: btKey(l),
    businessTypeLabel: btLabel(btKey(l)),
    originLineId: l.originLineId || '',
    amount: Number(l.amount) || 0,
    plan: l.plan || '',
    partBrand: l.partBrand || '',
    partFee: Number(l.partFee) || 0,
    laborFee: Number(l.laborFee) || 0,
    isFree: !!l.isFree,
    detailText: quoteLineDetailText(l),
    priceText: l.amountText || money(l.amount),
    decision: l.decision,
    state: isDraft ? '未发送' : hasConfirmed ? lineStateLabel(l.decision) : '待确认',
    tone: isDraft ? 'gray' : hasConfirmed ? lineStateTone(l.decision) : 'orange',
    decidedAt: fmtTime(l.decidedAt),
  }))
  return {
    id: q.id,
    code: q.code,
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
    pendingCount: isDraft ? 0 : lines.filter((l) => l.decision === 'pending').length,
    lines,
    lineGroups: groupByBusinessType(lines),
  }
}

/** 各分组当前车主可见报价：新版替换旧版，草稿不遮蔽已发出版本 */
function currentIssueQuotes(view) {
  const latestByKey = {}
  ;((view && view.quotes) || []).forEach((q) => {
    if (!['issued', 'confirmed'].includes(q.status)) return
    latestByKey[q.issueId || ''] = q
  })
  return Object.keys(latestByKey).map((k) => latestByKey[k])
}

function toQuotePage(view, activeQuoteId) {
  const oq = orderQuotes(view)
  // 版本从新到旧展示
  const versions = quoteVersions(oq).reverse()
  let active = ''
  if (activeQuoteId && oq.some((q) => q.id === activeQuoteId)) {
    active = activeQuoteId
  } else {
    const cur = currentOrderQuote(view)
    active = cur ? cur.id : (oq.length ? oq[oq.length - 1].id : '')
  }
  const detail = active ? quoteDetail(view, active) : null
  const cur = currentOrderQuote(view)
  const curLines = (cur && cur.lines) || []
  const approvedValue =
    cur && cur.status === 'confirmed'
      ? curLines.filter((l) => l.decision === 'agree').reduce((s, l) => s + (Number(l.amount) || 0), 0)
      : 0
  const pendingValue =
    cur && cur.status === 'issued'
      ? curLines.filter((l) => l.decision === 'pending').reduce((s, l) => s + (Number(l.amount) || 0), 0)
      : 0
  const hasDraft = oq.some((q) => q.status === 'draft')
  return {
    approvedText: money(approvedValue),
    pendingText: money(pendingValue),
    approvedValue,
    pendingValue,
    versions,
    activeQuoteId: active,
    detail,
    hasDraft,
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
    images: w.images || [],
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

/** 车主确认：按业务类型分组，待确认项用勾选框，勾中即同意 */
function toOwner(view) {
  const cur = currentOrderQuote(view)
  const curLines = (cur && cur.lines) || []
  const approvedValue =
    cur && cur.status === 'confirmed'
      ? curLines.filter((l) => l.decision === 'agree').reduce((s, l) => s + (Number(l.amount) || 0), 0)
      : 0
  const pendingValue =
    cur && cur.status === 'issued'
      ? curLines.filter((l) => l.decision === 'pending').reduce((s, l) => s + (Number(l.amount) || 0), 0)
      : 0
  const canDecide = !!cur && cur.status === 'issued'
  const groups = groupByBusinessType(curLines).map((g) => ({
    id: g.key,
    title: g.label,
    summary: `${g.count} 项 · ${g.totalText}`,
    needCount: g.pendingCount,
    rows: g.lines.map((l) => {
      const decision = l.decision || 'pending'
      const checked = decision === 'agree'
      return {
        id: l.id,
        name: l.name,
        price: Number(l.amount) || 0,
        priceText: l.amountText || money(l.amount),
        detailText: quoteLineDetailText(l),
        decision,
        checked,
        state: LINE_DECISION_LABEL[decision] || decision,
        tone: lineStateTone(decision),
        quoteCode: cur ? cur.code : '',
        quoteAt: fmtTime(cur && cur.issuedAt),
        canDecide: canDecide && (decision === 'pending' || decision === 'agree'),
      }
    }),
  }))
  return {
    album: albumOf(view),
    approvedText: money(approvedValue),
    pendingText: money(pendingValue),
    pendingValue,
    approvedValue,
    groups,
    confirmQuoteIds: canDecide ? [cur.id] : [],
    hasIssued: canDecide,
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
  currentOrderQuote,
  toOverview,
  toIssueDetail,
  toQuotePage,
  toWorkPage,
  toOwner,
  toDelivery,
}
