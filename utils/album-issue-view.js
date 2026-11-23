/**
 * DOC-FLOW · 维修问题主线（只读派生）
 * 一张服务相册 = 一张维修工单；以维修项目为主线，把检测发现、报价行、施工项、
 * 验收结果和返工记录按项目归并。全部由现有 flowNodes 派生，不新增持久化字段。
 */
const QUOTE_KINDS = {
  quote_confirm: true,
  addon_quote_confirm: true,
}

const FINDING_RESULT = {
  OK: '状态良好',
  WATCH: '需关注',
  ACTION: '需处理',
  RECORD: '仅记录',
}

const ACTION_PREFIX = /^(更换|换新|维修|修理|检修|拆装|拆检|检查|处理|清洗|保养|安装|调试)/
const SYMPTOM_SUFFIX = /(余量偏低|渗漏|渗油|漏油|漏水|异响|抖动|不制冷|不工作|老化|磨损|松动|开裂|故障|堵塞|失效|不足|偏低|过高|异常)$/

const STATUS = {
  REWORK: { key: 'rework', label: '返工中', tone: 'amber' },
  REWORK_PENDING: { key: 'rework_pending', label: '待返工', tone: 'amber' },
  WORKING: { key: 'working', label: '施工中', tone: 'blue' },
  OWNER_PENDING: { key: 'owner_pending', label: '待车主确认', tone: 'amber' },
  READY: { key: 'ready', label: '待施工', tone: 'blue' },
  DEFERRED: { key: 'deferred', label: '车主已暂缓', tone: 'gray' },
  REJECTED: { key: 'rejected', label: '车主已拒绝', tone: 'gray' },
  DRAFT: { key: 'draft', label: '报价草稿', tone: 'gray' },
  QUOTE_PENDING: { key: 'quote_pending', label: '待报价', tone: 'blue' },
  WATCH: { key: 'watch', label: '建议观察', tone: 'gray' },
  RECORDED: { key: 'recorded', label: '已留证', tone: 'gray' },
  OK: { key: 'ok', label: '状态良好', tone: 'green' },
  DONE: { key: 'done', label: '已完成', tone: 'green' },
  TODO: { key: 'todo', label: '待处理', tone: 'gray' },
}

function text(value) {
  return String(value == null ? '' : value).trim()
}

function parseMoney(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  const n = Number(String(value || '').replace(/[^\d.]/g, ''))
  return Number.isFinite(n) ? n : 0
}

function moneyText(value) {
  const n = Math.round(Number(value) * 100) / 100
  if (!Number.isFinite(n) || n <= 0) return ''
  const body = Number.isInteger(n)
    ? n.toLocaleString('zh-CN')
    : n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `¥${body}`
}

function keyOf(value) {
  return text(value)
    .toLowerCase()
    .replace(/[\s·、,，.。:：;；()（）\-—_/\\]/g, '')
}

/** 同一维修项目的名称归并：允许「更换前制动片 ↔ 前制动片」「前制动片余量偏低 ↔ 前制动片」 */
function stripAffixes(name) {
  return name.replace(ACTION_PREFIX, '').replace(SYMPTOM_SUFFIX, '')
}

function namesLink(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  const baseA = stripAffixes(a)
  const baseB = stripAffixes(b)
  if (baseA.length >= 2 && baseA === baseB) return true
  const short = a.length <= b.length ? a : b
  const long = a.length <= b.length ? b : a
  if (short.length < 2 || !long.includes(short)) return false
  const at = long.indexOf(short)
  const prefix = long.slice(0, at)
  const suffix = long.slice(at + short.length)
  if (suffix && !SYMPTOM_SUFFIX.test(suffix)) return false
  if (!prefix) return true
  return ACTION_PREFIX.test(prefix) || SYMPTOM_SUFFIX.test(prefix)
}

function contentOf(node) {
  const content = node && node.content
  return content && typeof content === 'object' ? content : {}
}

function listOf(value) {
  return Array.isArray(value) ? value : []
}

function imagesOf(row) {
  if (!row) return []
  if (Array.isArray(row.images) && row.images.length) return row.images
  return row.url ? [{ url: row.url }] : []
}

function sortedNodes(flowNodes) {
  return listOf(flowNodes)
    .filter((node) => node && node.id)
    .slice()
    .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
}

function collectQuoteEntries(nodes) {
  const entries = []
  let addonSeq = 0
  nodes.forEach((node) => {
    if (!node || !QUOTE_KINDS[node.kind]) return
    const status = text(node.document && node.document.status)
    if (status === 'cancelled') return
    const isAddon =
      text(node.insertedReason) === 'addon' ||
      text(node.subKind) === 'add_on_quote' ||
      node.kind === 'addon_quote_confirm'
    if (isAddon) addonSeq += 1
    const label = isAddon ? `补充报价${addonSeq}` : '首次报价'
    listOf(contentOf(node).lines).forEach((line) => {
      const name = text(line && (line.name || line.partName))
      if (!name) return
      const pending = status === 'pending_confirm' || status === 'delivered'
      entries.push({
        id: text(line && line.id),
        name,
        amount: parseMoney(line && line.amount),
        note: text(line && line.note),
        nodeId: text(node.id),
        label,
        status,
        confirmed: status === 'confirmed',
        pending,
        draft: !status || status === 'draft',
        decision: ['agree', 'defer', 'reject'].includes(text(line && line.decision))
          ? text(line && line.decision)
          : '',
        decisionNote: text(line && line.decisionNote),
        workFindingId: text(line && (line.workFindingId || line.findingId)),
      })
    })
  })
  return entries
}

function collectInspectionFindings(nodes) {
  const report = nodes.find((node) => node.kind === 'inspection_report')
  const inspection = nodes.find((node) => node.kind === 'inspection')
  const holder = report || inspection
  return listOf(contentOf(holder).findings)
    .map((row) => ({
      name: text(row && (row.partName || row.caption)),
      result: text(row && row.result),
      advice: text(row && row.advice),
      nodeId: text(holder && holder.id),
      photoCount: imagesOf(row).length,
    }))
    .filter((row) => row.name)
}

function collectWorkItems(nodes) {
  const rows = []
  nodes.forEach((node) => {
    if (!node || node.kind !== 'work') return
    listOf(contentOf(node).findings).forEach((row) => {
      const name = text(row && (row.partName || row.caption))
      if (!name) return
      rows.push({
        id: text(row && row.id),
        name,
        caption: text(row && row.caption),
        quoteLineId: text(row && row.quoteLineId),
        outsideQuote: Boolean(row && row.outsideQuote),
        nodeId: text(node.id),
        photoCount: imagesOf(row).length,
      })
    })
  })
  return rows
}

function collectAcceptance(nodes) {
  const rows = []
  nodes.forEach((node) => {
    if (!node || node.kind !== 'repair_report') return
    listOf(contentOf(node).acceptanceItems).forEach((row) => {
      if (!row || text(row.kind) === 'exterior') return
      const name = text(row.name)
      if (!name) return
      rows.push({
        name,
        result: text(row.result),
        note: text(row.note),
        nodeId: text(node.id),
      })
    })
  })
  return rows
}

function collectRework(nodes) {
  const rows = []
  nodes.forEach((node) => {
    if (!node) return
    if (node.kind !== 'work' && node.kind !== 'repair_report') return
    listOf(contentOf(node).reworkRecords).forEach((row) => {
      if (!row) return
      const itemNames = listOf(row.itemNames).map(text).filter(Boolean)
      rows.push({
        id: text(row.id),
        reason: text(row.reason),
        itemNames,
        doneAt: text(row.doneAt),
        nodeId: text(node.id),
      })
    })
  })
  return rows
}

function baseStatus(bucket) {
  const activeRework = bucket.rework.some((row) => !row.doneAt)
  if (activeRework) return STATUS.REWORK
  if (bucket.acceptance.some((row) => row.result === '需返工' || row.result === 'rework')) {
    return STATUS.REWORK_PENDING
  }
  if (bucket.work.length) {
    const judged = bucket.acceptance.filter((row) => row.result)
    if (judged.length && judged.every((row) => row.result === '合格' || row.result === 'pass')) {
      return STATUS.DONE
    }
    return STATUS.WORKING
  }
  if (bucket.quotes.some((row) => row.pending)) return STATUS.OWNER_PENDING
  const agreedQuote = bucket.quotes.some(
    (row) => row.confirmed && row.decision !== 'defer' && row.decision !== 'reject',
  )
  if (agreedQuote) return STATUS.READY
  const decidedQuotes = bucket.quotes.filter(
    (row) => row.confirmed && (row.decision === 'defer' || row.decision === 'reject'),
  )
  if (decidedQuotes.some((row) => row.decision === 'defer')) return STATUS.DEFERRED
  if (decidedQuotes.length) return STATUS.REJECTED
  if (bucket.quotes.some((row) => row.draft)) return STATUS.DRAFT
  if (bucket.findings.some((row) => row.result === FINDING_RESULT.ACTION)) return STATUS.QUOTE_PENDING
  if (bucket.findings.some((row) => row.result === FINDING_RESULT.WATCH)) return STATUS.WATCH
  if (bucket.findings.some((row) => row.result === FINDING_RESULT.RECORD)) return STATUS.RECORDED
  if (bucket.findings.some((row) => row.result === FINDING_RESULT.OK)) return STATUS.OK
  return STATUS.TODO
}

function titleOf(bucket) {
  const quote = bucket.quotes.find((row) => row.name) || null
  if (quote) return quote.name
  const work = bucket.work.find((row) => row.name) || null
  if (work) return work.name
  const finding = bucket.findings.find((row) => row.name) || null
  if (finding) return finding.name
  const acceptance = bucket.acceptance.find((row) => row.name) || null
  if (acceptance) return acceptance.name
  const reworkName = bucket.rework.map((row) => row.itemNames[0]).find(Boolean)
  return reworkName || '维修项目'
}

function sourceOf(bucket) {
  if (bucket.findings.length) return '检测发现'
  if (bucket.work.length) return '施工发现'
  if (bucket.quotes.length) return '报价项目'
  return '返工记录'
}

function nodeIdOf(bucket) {
  const pendingQuote = bucket.quotes.find((row) => row.pending)
  if (pendingQuote) return pendingQuote.nodeId
  const confirmedQuote = bucket.quotes.find((row) => row.confirmed)
  if (confirmedQuote) return confirmedQuote.nodeId
  if (bucket.work[0]) return bucket.work[0].nodeId
  if (bucket.acceptance[0]) return bucket.acceptance[0].nodeId
  if (bucket.findings[0]) return bucket.findings[0].nodeId
  if (bucket.rework[0]) return bucket.rework[0].nodeId
  return ''
}

function nodeIdsOf(bucket) {
  const ids = []
  ;[...bucket.findings, ...bucket.quotes, ...bucket.work, ...bucket.acceptance, ...bucket.rework].forEach(
    (row) => {
      const id = text(row && row.nodeId)
      if (id && !ids.includes(id)) ids.push(id)
    }
  )
  return ids
}

function metaOf(issue) {
  const parts = []
  if (issue.source && issue.statusKey !== 'draft') parts.push(issue.source)
  if (issue.photoCount) parts.push(`${issue.photoCount} 张留证`)
  if (issue.approved) parts.push(`已批准 ${issue.amountText}`)
  if (issue.pending) parts.push(`待确认 ${issue.pendingText}`)
  if (issue.deferredCount) parts.push(`${issue.deferredCount} 项已暂缓`)
  if (issue.rejectedCount) parts.push(`${issue.rejectedCount} 项已拒绝`)
  if (!issue.approved && !issue.pending && issue.quoteLabels.length) {
    parts.push(issue.quoteLabels.join(' / '))
  }
  return parts.join(' · ')
}

function present(bucket) {
  const status = baseStatus(bucket)
  const quotes = bucket.quotes
  const approved = quotes
    .filter((row) => row.confirmed && row.decision !== 'defer' && row.decision !== 'reject')
    .reduce((sum, row) => sum + row.amount, 0)
  const pending = quotes.filter((row) => row.pending).reduce((sum, row) => sum + row.amount, 0)
  const deferredCount = quotes.filter(
    (row) => row.confirmed && row.decision === 'defer',
  ).length
  const rejectedCount = quotes.filter(
    (row) => row.confirmed && row.decision === 'reject',
  ).length
  const photoCount = bucket.findings.reduce((sum, row) => sum + row.photoCount, 0) +
    bucket.work.reduce((sum, row) => sum + row.photoCount, 0)
  const quoteLabels = []
  quotes.forEach((row) => {
    if (row.label && !quoteLabels.includes(row.label)) quoteLabels.push(row.label)
  })
  const issue = {
    key: bucket.key,
    title: titleOf(bucket),
    source: sourceOf(bucket),
    statusKey: status.key,
    status: status.label,
    tone: status.tone,
    needsOwner: status.key === STATUS.OWNER_PENDING.key,
    approved,
    pending,
    amountText: moneyText(approved),
    pendingText: moneyText(pending),
    photoCount,
    deferredCount,
    rejectedCount,
    quoteLabels,
    nodeId: nodeIdOf(bucket),
    nodeIds: nodeIdsOf(bucket),
    visibleToOwner: status.key !== STATUS.DRAFT.key,
    reworkCount: bucket.rework.filter((row) => !row.doneAt).length,
  }
  issue.meta = metaOf(issue)
  return issue
}

/**
 * @param {Array} flowNodes 相册流程节点（content / document 原样）
 * @returns {{complaint:string, issues:Array, totals:Object, counts:Object, headline:string}}
 */
function buildRepairIssues(flowNodes = []) {
  const nodes = sortedNodes(flowNodes)
  const complaintHolder =
    nodes.find((node) => node.kind === 'intake' || node.kind === 'intake_inspection') ||
    nodes.find((node) => node.kind === 'inspection_report') ||
    nodes.find((node) => node.kind === 'inspection')
  const complaint = text(contentOf(complaintHolder).chiefComplaint)
  const buckets = []

  const findBucket = (name) => {
    const key = keyOf(name)
    if (!key) return null
    return buckets.find((bucket) => namesLink(bucket.key, key)) || null
  }

  const ensureBucket = (name) => {
    const hit = findBucket(name)
    if (hit) return hit
    const bucket = {
      key: keyOf(name),
      findings: [],
      quotes: [],
      work: [],
      acceptance: [],
      rework: [],
    }
    buckets.push(bucket)
    return bucket
  }

  collectInspectionFindings(nodes).forEach((row) => {
    ensureBucket(row.name).findings.push(row)
  })

  collectQuoteEntries(nodes).forEach((row) => {
    let bucket = findBucket(row.name)
    if (!bucket && row.workFindingId) {
      bucket = buckets.find((item) => item.work.some((work) => work.id === row.workFindingId)) || null
    }
    if (!bucket) bucket = ensureBucket(row.name)
    bucket.quotes.push(row)
  })

  collectWorkItems(nodes).forEach((row) => {
    let bucket = null
    if (row.quoteLineId) {
      bucket =
        buckets.find((item) => item.quotes.some((quote) => quote.id === row.quoteLineId)) || null
    }
    if (!bucket) bucket = findBucket(row.name)
    if (!bucket) bucket = ensureBucket(row.name)
    bucket.work.push(row)
  })

  collectAcceptance(nodes).forEach((row) => {
    ensureBucket(row.name).acceptance.push(row)
  })

  collectRework(nodes).forEach((row) => {
    const names = row.itemNames.length ? row.itemNames : [row.reason]
    const hit = names.map(findBucket).find(Boolean) || ensureBucket(names[0])
    hit.rework.push(row)
  })

  const issues = buckets.filter((bucket) => bucket.key).map(present)
  return summarizeIssues(complaint, issues)
}

function summarizeIssues(complaint, issues) {
  const list = Array.isArray(issues) ? issues : []
  const approved = list.reduce((sum, issue) => sum + issue.approved, 0)
  const pending = list.reduce((sum, issue) => sum + issue.pending, 0)
  const counts = {
    pending: list.filter((issue) => issue.needsOwner).length,
    rework: list.filter((issue) => issue.statusKey === 'rework' || issue.statusKey === 'rework_pending').length,
    working: list.filter((issue) => issue.statusKey === 'working').length,
    done: list.filter((issue) => issue.statusKey === 'done').length,
    deferred: list.filter((issue) => issue.statusKey === 'deferred').length,
    rejected: list.filter((issue) => issue.statusKey === 'rejected').length,
  }
  let headline = ''
  if (counts.rework) headline = `${counts.rework} 项待返工处理`
  else if (counts.pending) headline = `${counts.pending} 项待车主确认`
  else if (counts.working) headline = `${counts.working} 项施工中`
  else if (counts.deferred || counts.rejected) {
    headline = `${counts.deferred + counts.rejected} 项已按车主选择处理`
  } else if (list.length) headline = '维修项目已全部完成'

  return {
    complaint: text(complaint),
    issues: list,
    totals: {
      approved,
      pending,
      approvedText: moneyText(approved),
      pendingText: moneyText(pending),
    },
    counts,
    headline,
  }
}

/** 车主端只展示已解锁节点上的项目，默认隐藏商家报价草稿 */
function buildOwnerIssues(flowNodes = [], visibleNodeIds = null) {
  const view = buildRepairIssues(flowNodes)
  const allowed = Array.isArray(visibleNodeIds) ? new Set(visibleNodeIds.map(text)) : null
  const issues = view.issues.filter((issue) => {
    if (!issue.visibleToOwner) return false
    if (!allowed) return true
    return issue.nodeIds.some((id) => allowed.has(id))
  })
  return summarizeIssues(view.complaint, issues)
}

module.exports = {
  buildRepairIssues,
  buildOwnerIssues,
  summarizeIssues,
  moneyText,
}
