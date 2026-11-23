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

function fmtTime(value) {
  if (!value) return ''
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => (n < 10 ? `0${n}` : `${n}`)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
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
  const state = p.state
  return {
    id: p.id,
    name: p.name,
    priceText: p.amountText || money(p.amount),
    state: lineStateLabel(state),
    tone: lineStateTone(state),
    quoteCode: p.quoteCode || '',
  }
}

function issueCard(issue) {
  const label = issueLabel(issue.status)
  const projects = (issue.projects || []).map(projectCard)
  let sourceNote = ''
  if (issue.source === 'owner_request' && issue.ownerRequest) {
    sourceNote = issue.ownerRequest.length > 22 ? `${issue.ownerRequest.slice(0, 22)}…` : issue.ownerRequest
  } else {
    sourceNote = `${projects.length} 个项目`
  }
  return {
    id: issue.id,
    title: issue.title,
    source: issue.sourceLabel || issue.source,
    sourceNote,
    summary: issue.summary || '',
    status: label,
    tone: issue.tone || toneOfStatus(issue.status),
    actionLabel: issue.status === 'quoted' ? '查看报价 ›' : '查看问题 ›',
    projects,
  }
}

function eventRow(e) {
  return {
    time: fmtTime(e.createdAt),
    title: e.title || '',
    text: e.text || '',
    by: e.actorName || e.actorRole || '',
    note: e.note || '',
    issueId: e.issueId || '',
  }
}

function toOverview(view, activeTab) {
  const issues = (view.issues || []).map(issueCard)
  return {
    album: albumOf(view),
    todo: (view.overview && view.overview.todo) || { label: '当前无阻塞事项', desc: '' },
    approvedText: (view.overview && view.overview.approvedText) || '¥0',
    pendingText: (view.overview && view.overview.pendingText) || '¥0',
    approvedValue: (view.overview && view.overview.approved) || 0,
    pendingValue: (view.overview && view.overview.pending) || 0,
    tab: activeTab || 'project',
    issues,
    events: (view.events || []).map(eventRow),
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
    evidence: (issue.evidence || [])
      .map((e) => (typeof e === 'string' ? { url: e } : e))
      .filter((e) => e && e.url),
    projects: (issue.projects || []).map(projectCard),
    work: null,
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
    kind: q.kindLabel || q.kind,
    status: q.displayLabel || q.displayStatus || q.status,
    issued: !!q.issued,
    issuedAt: fmtTime(q.issuedAt),
    tone: toneOfStatus(q.displayStatus || q.status),
    totalText: q.totalText || money(q.total),
  }))
}

function quoteDetail(view, code) {
  const q = (view.quotes || []).find((x) => x.code === code)
  if (!q) return null
  const imap = issueMap(view)
  return {
    id: q.id,
    code: q.code,
    kind: q.kindLabel || q.kind,
    title: `${q.code} · ${q.kindLabel || QUOTE_KIND_LABEL[q.kind] || ''}`,
    status: q.displayLabel || q.displayStatus || q.status,
    tone: toneOfStatus(q.displayStatus || q.status),
    issued: !!q.issued,
    issuedAt: fmtTime(q.issuedAt),
    scope: q.scopeText || '',
    boundary: q.boundaryText || '',
    confirmNote: q.channelNote || (q.confirmedBy ? `${q.confirmedBy} · ${fmtTime(q.confirmedAt)}` : ''),
    discovery: q.discovery || '',
    impact: q.impact || '',
    totalText: q.totalText || money(q.total),
    lines: (q.lines || []).map((l) => {
      const issue = imap[l.issueId]
      return {
        id: l.id,
        name: l.name,
        issueTitle: issue ? issue.title : '',
        priceText: l.amountText || money(l.amount),
        decision: l.decision,
        state: lineStateLabel(l.decision),
        tone: lineStateTone(l.decision),
        decidedAt: fmtTime(l.decidedAt),
      }
    }),
  }
}

function toQuotePage(view, activeCode) {
  const versions = quoteVersions(view)
  const current = activeCode || (versions[0] && versions[0].code)
  return {
    approvedText: (view.overview && view.overview.approvedText) || '¥0',
    pendingText: (view.overview && view.overview.pendingText) || '¥0',
    approvedValue: (view.overview && view.overview.approved) || 0,
    pendingValue: (view.overview && view.overview.pending) || 0,
    versions,
    activeCode: current,
    detail: quoteDetail(view, current),
    canSendS1: !!(view.quotes || []).find((q) => q.kind === 'addon' && q.status === 'draft'),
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
        priceText: money(r.amount || 0),
        note: r.reason || '',
      })),
  }
}

function toWorkPage(view) {
  const all = view.work || []
  const actionable = all.filter(
    (w) => !w.isVirtual && ['pending', 'working', 'recheck', 'rework', 'done'].includes(w.status),
  )
  const blocked = all.filter(
    (w) => w.isVirtual || ['pending_auth', 'deferred', 'rejected'].includes(w.status),
  )
  const focus =
    actionable.find((w) => ['working', 'recheck', 'rework'].includes(w.status)) ||
    actionable[0] ||
    null
  const s1 = (view.quotes || []).find((q) => q.kind === 'addon')
  return {
    focus: focus ? { name: focus.name } : null,
    approvedText: (view.overview && view.overview.approvedText) || '¥0',
    work: actionable.map((w) => workCard(view, w)),
    blocked: blocked.map((w) => workCard(view, w)),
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
  const imap = issueMap(view)
  const groups = (view.issues || [])
    .map((issue) => {
      const rows = (issue.projects || [])
        .filter((p) => p.quoteCode)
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
          return {
            id: p.id,
            name: p.name,
            price: Number(p.amount) || 0,
            priceText: p.amountText || money(p.amount),
            decision: oldDecision,
            state: lineStateLabel(p.state),
            tone: lineStateTone(p.state),
            quoteCode: p.quoteCode,
            quoteAt: '',
            decidedAt: '',
            canDecide: decision === 'pending',
          }
        })
      return {
        id: issue.id,
        title: issue.title,
        summary: issue.summary || '',
        status: issueLabel(issue.status),
        tone: issue.tone || toneOfStatus(issue.status),
        rows,
        needCount: rows.filter((r) => r.canDecide).length,
      }
    })
    .filter((g) => g.rows.length)
  return {
    album: albumOf(view),
    approvedText: (view.overview && view.overview.approvedText) || '¥0',
    pendingText: (view.overview && view.overview.pendingText) || '¥0',
    pendingValue: (view.overview && view.overview.pending) || 0,
    approvedValue: (view.overview && view.overview.approved) || 0,
    groups,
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
      verify: '复检通过，未再发现异常',
    })),
    reworks: (d.reworks || []).map((r) => ({
      id: r.id,
      name: (r.itemNames && r.itemNames[0]) || '返工',
      priceText: money(r.amount || 0),
      note: r.reason || '',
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
