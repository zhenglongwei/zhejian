/**
 * 维修主线领域服务（真源：repair_* 表；不读写 flowNodes）
 *
 * 入口：
 *   ensureOrder / getRepairView         （读）
 *   updateOrder / createIssue / updateIssue
 *   createQuote / updateQuoteDraft / sendQuote / cancelQuote
 *   decideLines / confirmQuote
 *   startWork / completeWork / acceptWork
 *   createRework / finishRework
 *   generateReport / deliverReport / confirmReport
 *   createFollowUp
 */
const { prisma } = require('../lib/prisma')
const { resolveClientReadableMediaDeep } = require('../lib/media-storage')
const { stripMediaAccessQueryDeep } = require('../lib/media-signed-url')
const { loadAlbum, assertMerchantAlbum } = require('./service-album.service')
const {
  REPAIR_ORDER_STATUS,
  REPAIR_INTERVIEW_ROUTE,
  REPAIR_INTERVIEW_ROUTE_LABEL,
  REPAIR_ISSUE_SOURCE,
  REPAIR_ISSUE_STATUS,
  REPAIR_QUOTE_STATUS,
  REPAIR_QUOTE_KIND,
  REPAIR_DIAGNOSIS_TRIGGER,
  REPAIR_DIAGNOSIS_TRIGGER_LABEL,
  REPAIR_AUTHORIZATION_STATUS,
  REPAIR_DIAGNOSIS_FEE_STATE,
  REPAIR_DIAGNOSIS_CONFIRM_COPY,
  REPAIR_QUOTE_STAGE,
  QUOTE_STAGE_LABEL,
  REPAIR_QUOTE_LINE_TYPE,
  QUOTE_LINE_TYPE_LABEL,
  REPAIR_LINE_DECISION,
  REPAIR_QUOTE_PART_TYPE_OPTIONS,
  REPAIR_ENTRUST_COPY,
  REPAIR_FEASIBILITY_QUESTIONS,
  REPAIR_FEASIBILITY_DECISION,
  REPAIR_RESTORATION_RISK_COPY,
  REPAIR_RESTORATION_PHOTO_MIN,
  REPAIR_RESTORATION_PHOTO_MAX,
  REPAIR_WORK_STATUS,
  REPAIR_WORK_EVIDENCE,
  REPAIR_WORK_EVIDENCE_MAX,
  REPAIR_CHANGE_REASONS,
  REPAIR_OVERNIGHT_REASONS,
  REPAIR_REPORT_STATUS,
  REPAIR_BUSINESS_TYPE,
  BUSINESS_TYPE_LABEL,
  money,
  toneOf,
  deriveQuoteDisplayStatus,
  ISSUE_SOURCE_LABEL,
  QUOTE_DISPLAY_LABEL,
  QUOTE_KIND_LABEL,
  LINE_DECISION_LABEL,
  WORK_STATUS_LABEL,
} = require('../../../constants/repair-order')

/** 车主“维修范围授权”有效期天数（原型 O0：12-01 至 12-08，7 天窗口）。 */
const OWNER_SCOPE_AUTH_DAYS = 7

/** 接车页允许店员修正的车辆字段（写入 album.vehicleJson） */
const VEHICLE_EDITABLE_FIELDS = [
  'plate',
  'modelName',
  'vin',
  'engineModel',
  'chassisCode',
  'displacement',
  'gearbox',
]

function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

function fail(message, status = 400, code = 400) {
  const e = new Error(message)
  e.status = status
  e.code = code
  throw e
}

function ensureArray(v) {
  return Array.isArray(v) ? v : []
}

function nowDate() {
  return new Date()
}

function actorOf(opts = {}) {
  return {
    actorRole: opts.actorRole || 'merchant',
    actorName: opts.actorName || '',
  }
}

/** 重新报价时判断报价行相对来源行是否被修改。 */
function isSameQuoteLine(line, origin) {
  if (!line || !origin) return false
  const sameText = (a, b) => String(a || '').trim() === String(b || '').trim()
  return (
    sameText(line.name, origin.name) &&
    sameText(line.plan, origin.plan) &&
    sameText(line.partBrand, origin.partBrand) &&
    sameText(line.priceMode, origin.priceMode) &&
    (Number(line.partFee) || 0) === (Number(origin.partFee) || 0) &&
    (Number(line.laborFee) || 0) === (Number(origin.laborFee) || 0) &&
    (Number(line.amount) || 0) === (Number(origin.amount) || 0) &&
    (Number(line.amountMax) || 0) === (Number(origin.amountMax) || 0)
  )
}

/** 业务类型归一化：非法值归空串（前端按「其他」展示） */
function normalizeBusinessType(value) {
  const key = String(value || '').trim()
  return BUSINESS_TYPE_LABEL[key] ? key : ''
}

/** 鉴权 + 取维修单（不存在则自动创建） */
async function loadRepairContext(
  albumId,
  { storeId = '', merchantId = '', skipMerchantAccess = false } = {},
) {
  const album = await loadAlbum(albumId)
  // 车主确认报价等内部调用已单独校验车主身份，不再走商家档案鉴权
  if (!skipMerchantAccess) assertMerchantAlbum(album, storeId, merchantId)
  const order = await ensureOrder(albumId, {
    storeId: album.storeId || storeId,
    storeName: album.storeName || '',
  })
  return { album, order }
}

async function ensureOrder(albumId, { storeId = '', storeName = '' } = {}) {
  const existing = await prisma.repairOrder.findUnique({ where: { albumId } })
  if (existing) return existing
  return prisma.repairOrder.create({
    data: {
      id: genId('ro'),
      albumId,
      storeId,
      advisorName: storeName,
      initialStateJson: {},
    },
  })
}

/** 追加事件（在事务内用 tx，无事务用 prisma） */
async function appendEvent(db, payload) {
  const client = db || prisma
  return client.repairEvent.create({
    data: {
      id: genId('rev'),
      orderId: payload.orderId,
      albumId: payload.albumId,
      issueId: payload.issueId || null,
      kind: payload.kind || '',
      title: payload.title || '',
      text: payload.text || '',
      note: payload.note || '',
      actorRole: payload.actorRole || 'merchant',
      actorName: payload.actorName || '',
    },
  })
}

/* ----------------------------- 读视图 ----------------------------- */

function computeIssueStatus(activeLines, works) {
  if (works.some((w) => w.status === REPAIR_WORK_STATUS.REWORK)) return 'rework'
  if (works.some((w) => w.status === REPAIR_WORK_STATUS.WORKING)) return 'working'
  if (activeLines.some((l) => l.decision === REPAIR_LINE_DECISION.PENDING)) return 'quoted'
  // 报价未确认前，车主仍可改选逐项决定，问题保持「待确认」，
  // 不能因为单项都选了拒绝/暂缓就提前判为已拒绝/已暂缓
  if (activeLines.some((l) => l.quoteStatus !== REPAIR_QUOTE_STATUS.CONFIRMED)) return 'quoted'
  const decided = activeLines.filter((l) => l.decision !== REPAIR_LINE_DECISION.PENDING)
  if (decided.length && decided.every((l) => l.decision === REPAIR_LINE_DECISION.DEFER))
    return 'deferred'
  if (decided.length && decided.every((l) => l.decision === REPAIR_LINE_DECISION.REJECT))
    return 'rejected'
  if (works.length && works.every((w) => w.status === REPAIR_WORK_STATUS.DONE)) return 'done'
  if (activeLines.some((l) => l.decision === REPAIR_LINE_DECISION.AGREE)) return 'approved'
  return 'open'
}

function buildSettlementView(currentLines, doneWorks, quotes, authorization = {}) {
  const quoteById = {}
  ensureArray(quotes).forEach((quote) => {
    quoteById[quote.id] = quote
  })
  const doneLineIds = new Set(
    ensureArray(doneWorks)
      .map((work) => work.quoteLineId)
      .filter(Boolean),
  )
  const completedLines = ensureArray(currentLines).filter((line) => doneLineIds.has(line.id))
  const completedLineIds = new Set(completedLines.map((line) => line.id))
  let materialFee = 0
  let laborFee = 0
  const quoteIds = new Set()
  completedLines.forEach((line) => {
    const partFee = Number(line.partFee) || 0
    const labor = Number(line.laborFee) || 0
    const amount = Number(line.amount) || 0
    materialFee += partFee
    laborFee += labor
    if (!partFee && !labor && amount > 0) {
      if (line.lineType === REPAIR_QUOTE_LINE_TYPE.PART) materialFee += amount
      else laborFee += amount
    }
    if (line.quoteId) quoteIds.add(line.quoteId)
  })
  let processingFee = 0
  quoteIds.forEach((quoteId) => {
    processingFee += Number((quoteById[quoteId] || {}).processingFee) || 0
  })
  const authorized = authorization.status === REPAIR_AUTHORIZATION_STATUS.AUTHORIZED
  const diagnosisFee = authorized ? Number(authorization.feeAmount) || 0 : 0
  const diagnosisDeduct =
    authorized && authorization.feeState !== REPAIR_DIAGNOSIS_FEE_STATE.CHARGEABLE
      ? diagnosisFee
      : 0
  const total = materialFee + laborFee + processingFee + diagnosisFee - diagnosisDeduct
  const unperformed = ensureArray(currentLines)
    .filter((line) => line.createsWork !== false && !line.isDismantleFee && !completedLineIds.has(line.id))
    .map((line) => ({
      lineId: line.id,
      name: line.name,
      amount: Number(line.amount) || 0,
      amountText: money(line.amount),
      decisionLabel: LINE_DECISION_LABEL[line.decision] || line.decision || '未施工',
      reason:
        line.decision === REPAIR_LINE_DECISION.DEFER
          ? '车主暂缓，本次未施工'
          : line.decision === REPAIR_LINE_DECISION.REJECT
            ? '车主拒绝，本次未施工'
            : line.decision === REPAIR_LINE_DECISION.PENDING
              ? '等待车主确认'
              : '已确认但未施工',
    }))
  return {
    amounts: {
      materialFee,
      materialFeeText: money(materialFee),
      laborFee,
      laborFeeText: money(laborFee),
      processingFee,
      processingFeeText: money(processingFee),
      diagnosisFee,
      diagnosisFeeText: money(diagnosisFee),
      diagnosisDeduct,
      diagnosisDeductText: money(diagnosisDeduct),
      total,
      totalText: money(total),
    },
    completedLines: completedLines.map((line) => ({
      lineId: line.id,
      name: line.name,
      amount: Number(line.amount) || 0,
      amountText: money(line.amount),
      partType: line.partType || '',
      // 增项单独成单：所属报价是 addon 时，O5 里标「增项：」
      isAddon: (quoteById[line.quoteId] || {}).kind === REPAIR_QUOTE_KIND.ADDON,
    })),
    unperformed,
  }
}

async function getRepairView(albumId, opts = {}) {  const { album, order } = await loadRepairContext(albumId, opts)

  const full = await prisma.repairOrder.findUnique({
    where: { id: order.id },
    include: {
      issues: { orderBy: { sortOrder: 'asc' } },
      quotes: {
        orderBy: { sortOrder: 'asc' },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      },
      works: { orderBy: { sortOrder: 'asc' } },
      reworks: { orderBy: { createdAt: 'desc' } },
      events: { orderBy: { createdAt: 'desc' } },
      report: true,
    },
  })

  const issues = full.issues
  const quotes = full.quotes
  const works = full.works
  const activeWorks = works.filter((w) => w.status !== REPAIR_WORK_STATUS.CANCELLED)
  const reworks = full.reworks
  const events = full.events
  const report = full.report

  const issuedQuotes = quotes.filter((q) =>
    [REPAIR_QUOTE_STATUS.ISSUED, REPAIR_QUOTE_STATUS.CONFIRMED].includes(q.status),
  )
  const quoteByLineId = {}
  const quoteById = {}
  const quoteLineById = {}
  quotes.forEach((quote) => {
    quoteById[quote.id] = quote
    quote.lines.forEach((line) => {
      quoteByLineId[line.id] = quote
      quoteLineById[line.id] = line
    })
  })
  const formalIssuedQuotes = issuedQuotes.filter((q) => q.kind === REPAIR_QUOTE_KIND.FORMAL)
  const formalLines = formalIssuedQuotes.flatMap((q) =>
    q.lines.map((l) => ({ ...l, quoteCode: q.code, quoteStatus: q.status, quoteKind: q.kind })),
  )
  // 增项是增量单据，不替换基础报价；只把已确认的增项行并入当前视图。
  const addonLines = quotes
    .filter((q) => q.kind === REPAIR_QUOTE_KIND.ADDON && q.status === REPAIR_QUOTE_STATUS.CONFIRMED)
    .flatMap((q) =>
      q.lines.map((l) => ({ ...l, quoteCode: q.code, quoteStatus: q.status, quoteKind: q.kind })),
    )
  const allLines = formalLines.concat(addonLines)
  // 以（问题 or 工单）为键取最新车主可见版本：工单级报价 issueId 为空，统一归到 '' 键。
  const latestQuoteIdByIssue = {}
  formalIssuedQuotes.forEach((q) => {
    latestQuoteIdByIssue[q.issueId || ''] = q.id
  })
  // 同一分组只以最新基础报价版本参与当前业务视图，历史报价仍完整保留在 quotes 中。
  // 整单报价的 quote.issueId 为空，但报价行会回退携带来源检测项，必须按所属报价分组。
  const currentFormalLines = formalLines.filter((l) => {
    const quote = quoteById[l.quoteId]
    const groupKey = quote ? quote.issueId || '' : l.issueId || ''
    return latestQuoteIdByIssue[groupKey] === l.quoteId
  })
  const currentLines = currentFormalLines.concat(addonLines)

  // 确认前选择不影响真实状态：已发出金额全部待确认；确认后仅 agree 计入批准。
  const approved = currentLines
    .filter(
      (l) =>
        l.quoteStatus === REPAIR_QUOTE_STATUS.CONFIRMED &&
        l.decision === REPAIR_LINE_DECISION.AGREE,
    )
    .reduce((s, l) => s + (Number(l.amount) || 0), 0)
  const pendingLines = currentLines.filter(
    (l) =>
      l.quoteStatus === REPAIR_QUOTE_STATUS.ISSUED ||
      l.decision === REPAIR_LINE_DECISION.PENDING,
  )
  const pending = pendingLines.reduce((s, l) => s + (Number(l.amount) || 0), 0)

  const pendingCount = pendingLines.length
  const todo =
    pendingCount > 0
      ? {
          label: `${pendingLines[0].name} 报价待确认`,
          desc: `${order.advisorName || '顾问'} · ${order.etaText || '待更新预计交车'}`,
          amountText: money(pending),
          count: pendingCount,
        }
      : {
          label: '当前无阻塞事项',
          desc: `${order.advisorName || '顾问'} 正在推进已批准项目`,
        }

  const activeWorkIds = new Set(activeWorks.map((w) => w.id))
  const workIdSet = new Set(activeWorks.map((w) => w.quoteLineId).filter(Boolean))
  const hasWork = (line) =>
    workIdSet.has(line.id) || (!!line.workId && activeWorkIds.has(line.workId))
  const virtualWorks = currentLines
    .filter((l) => !hasWork(l))
    .map((l) => {
      let status = REPAIR_WORK_STATUS.PENDING_AUTH
      if (l.quoteStatus === REPAIR_QUOTE_STATUS.CONFIRMED) {
        if (l.decision === REPAIR_LINE_DECISION.AGREE) status = REPAIR_WORK_STATUS.PENDING
        else if (l.decision === REPAIR_LINE_DECISION.DEFER) status = REPAIR_WORK_STATUS.DEFERRED
        else if (l.decision === REPAIR_LINE_DECISION.REJECT) status = REPAIR_WORK_STATUS.REJECTED
      }
      return {
        id: `virtual_${l.id}`,
        issueId: l.issueId,
        quoteLineId: l.id,
        quoteCode: l.quoteCode,
        quoteKind: l.quoteKind || '',
        quoteKindLabel: QUOTE_KIND_LABEL[l.quoteKind] || '',
        name: l.name,
        amount: Number(l.amount) || 0,
        partType: l.partType || '',
        partFee: Number(l.partFee) || 0,
        status,
        isVirtual: true,
        assignee: '',
        assigneeGroup: '',
        stall: '',
        plannedHours: 0,
        startedAt: null,
        completedAt: null,
        evidence: workEvidenceOf({}),
        torque: [],
        evidenceNote: '',
        evidencePhotoCount: 0,
        evidenceMissing: workEvidenceMissing({}),
      }
    })

  const workView = activeWorks
    .map((w) => {
      const quote = quoteByLineId[w.quoteLineId]
      const line = w.quoteLineId ? quoteLineById[w.quoteLineId] : null
      const evidence = workEvidenceOf(w.evidenceJson)
      return {
        id: w.id,
        issueId: w.issueId,
        quoteLineId: w.quoteLineId,
        quoteCode: quote ? quote.code : '',
        quoteKind: quote ? quote.kind : '',
        quoteKindLabel: quote ? QUOTE_KIND_LABEL[quote.kind] || '' : '',
        parentWorkId: w.parentWorkId || '',
        name: w.name,
        amount: Number(w.amount) || 0,
        partType: line ? line.partType || '' : '',
        partFee: line ? Number(line.partFee) || 0 : 0,
        status: w.status,
        authNote: w.authNote,
        evidenceNote: w.evidenceNote,
        images: ensureArray(w.imagesJson),
        assignee: w.assignee || '',
        assigneeGroup: w.assigneeGroup || '',
        stall: w.stall || '',
        plannedHours: Number(w.plannedHours) || 0,
        startedAt: w.startedAt || null,
        completedAt: w.completedAt || null,
        evidence,
        torque: ensureArray(w.torqueJson),
        evidencePhotoCount: workEvidencePhotoCount(evidence),
        evidenceMissing: workEvidenceMissing(evidence),
        isVirtual: false,
      }
    })
    .concat(virtualWorks)

  const issuesView = issues.map((issue) => {
    const issueLines = currentLines.filter((l) => l.issueId === issue.id)
    const issueWorks = activeWorks.filter((w) => w.issueId === issue.id)
    const status = computeIssueStatus(issueLines, issueWorks)
    const projects = issueLines.map((l) => {
      const work = activeWorks.find((x) => x.id === l.workId || x.quoteLineId === l.id)
      return {
        id: l.id,
        name: l.name,
        amount: Number(l.amount) || 0,
        amountText: money(l.amount),
        plan: l.plan || '',
        partBrand: l.partBrand || '',
        partFee: Number(l.partFee) || 0,
        partFeeText: money(l.partFee),
        laborFee: Number(l.laborFee) || 0,
        laborFeeText: money(l.laborFee),
        isFree: !!l.isFree,
        isDismantleFee: !!l.isDismantleFee,
        lineType: l.lineType || REPAIR_QUOTE_LINE_TYPE.REPAIR,
        sourceIssueId: l.sourceIssueId || '',
        originLineId: l.originLineId || '',
        decision: l.decision,
        decisionLabel: LINE_DECISION_LABEL[l.decision] || l.decision,
        workStatus: work ? work.status : '',
        quoteStatus: l.quoteStatus,
        state: (function lineState() {
          if (work) return work.status
          if (l.decision === REPAIR_LINE_DECISION.AGREE) return REPAIR_WORK_STATUS.PENDING
          return l.decision
        })(),
        quoteCode: l.quoteCode,
      }
    })
    return {
      id: issue.id,
      title: issue.title,
      summary: issue.summary,
      source: issue.source,
      sourceLabel: ISSUE_SOURCE_LABEL[issue.source] || issue.source,
      ownerRequest: issue.ownerRequest,
      diagnosis: issue.diagnosis,
      plan: issue.plan || '',
      evidence: ensureArray(issue.evidenceJson),
      measured: ensureArray(issue.measuredJson),
      status,
      tone: toneOf(status),
      projects,
    }
  })

  const changeOrdersState = stateObject(stateObject(full.initialStateJson).changeOrders)
  const quotesView = quotes.map((q) => {
    const total = q.lines.reduce((s, l) => s + (Number(l.amount) || 0), 0)
    const displayStatus = deriveQuoteDisplayStatus(q, q.lines)
    const baseVersion = q.baseVersionId
      ? quotes.find((item) => item.id === q.baseVersionId)
      : [...quotes]
          .reverse()
          .find(
            (item) =>
              (item.issueId || '') === (q.issueId || '') &&
              item.sortOrder < q.sortOrder &&
              item.issuedAt,
          )
    const comparison = baseVersion
      ? {
          ...compareQuoteLines(baseVersion.lines, q.lines),
          previousId: baseVersion.id,
          previousCode: baseVersion.code,
          previousVersionNo: baseVersion.versionNo || 0,
        }
      : null
    return {
      id: q.id,
      code: q.code,
      versionNo: q.versionNo || Number((q.code || '').replace(/^[VS]/, '')) || 1,
      stage: q.stage || REPAIR_QUOTE_STAGE.PREQUOTE,
      stageLabel: QUOTE_STAGE_LABEL[q.stage] || QUOTE_STAGE_LABEL.prequote,
      baseVersionId: q.baseVersionId || '',
      comparison,
      issueId: q.issueId || '',
      issueTitle: (issues.find((issue) => issue.id === q.issueId) || {}).title || '',
      kind: q.kind,
      kindLabel: QUOTE_KIND_LABEL[q.kind] || q.kind,
      status: q.status,
      displayStatus,
      displayLabel: QUOTE_DISPLAY_LABEL[displayStatus] || displayStatus,
      issued: [REPAIR_QUOTE_STATUS.ISSUED, REPAIR_QUOTE_STATUS.CONFIRMED].includes(q.status),
      issuedAt: q.issuedAt,
      confirmedAt: q.confirmedAt,
      confirmedBy: q.confirmedBy,
      channelNote: q.channelNote,
      changeNo: Number(stateObject(changeOrdersState[q.id]).changeNo) || 0,
      changeReason: stateObject(changeOrdersState[q.id]).reason || '',
      changeEvidence: ensureArray(stateObject(changeOrdersState[q.id]).photos),
      processingFee: Number(q.processingFee) || 0,
      processingFeeText: money(q.processingFee),
      entrustConfirmed: !!q.entrustConfirmed,
      entrustConfirmedAt: q.entrustConfirmedAt,
      scopeText: q.scopeText,
      boundaryText: q.boundaryText,
      discovery: q.discovery,
      impact: q.impact,
      total,
      totalText: money(total),
      lines: q.lines.map((l) => ({
        id: l.id,
        issueId: l.issueId,
        sourceIssueId: l.sourceIssueId || '',
        originLineId: l.originLineId || '',
        lineType: l.lineType || REPAIR_QUOTE_LINE_TYPE.REPAIR,
        lineTypeLabel: QUOTE_LINE_TYPE_LABEL[l.lineType] || QUOTE_LINE_TYPE_LABEL.repair,
        isDismantleFee: !!l.isDismantleFee,
        businessType: l.businessType || '',
        businessTypeLabel: BUSINESS_TYPE_LABEL[l.businessType] || BUSINESS_TYPE_LABEL.other,
        name: l.name,
        note: l.note,
        amount: Number(l.amount) || 0,
        amountText: money(l.amount),
        priceMode: l.priceMode || 'fixed',
        amountMax: Number(l.amountMax) || 0,
        amountMaxText: Number(l.amountMax) > 0 ? money(l.amountMax) : '',
        priceNote: l.priceNote || '',
        plan: l.plan || '',
        partBrand: l.partBrand || '',
        partType: l.partType || '',
        partFee: Number(l.partFee) || 0,
        partFeeText: money(l.partFee),
        laborFee: Number(l.laborFee) || 0,
        laborFeeText: money(l.laborFee),
        createsWork: l.createsWork,
        isFree: !!l.isFree,
        decision: l.decision,
        decisionLabel: LINE_DECISION_LABEL[l.decision] || l.decision,
        decisionNote: l.decisionNote,
        decidedAt: l.decidedAt,
        decidedBy: l.decidedBy,
        workId: l.workId,
      })),
    }
  })

  // 交车汇总
  const doneWorks = works.filter((w) => w.status === REPAIR_WORK_STATUS.DONE)
  const incompleteWorks = works.filter((w) =>
    [
      REPAIR_WORK_STATUS.PENDING,
      REPAIR_WORK_STATUS.WORKING,
      REPAIR_WORK_STATUS.RECHECK,
      REPAIR_WORK_STATUS.REWORK,
    ].includes(w.status),
  )
  const unprocessed = currentLines
    .filter((l) => l.decision !== REPAIR_LINE_DECISION.AGREE)
    .map((l) => ({
      id: l.id,
      issueId: l.issueId,
      name: l.name,
      quoteCode: l.quoteCode,
      amount: Number(l.amount) || 0,
      amountText: money(l.amount),
      decision: l.decision,
      decisionLabel: LINE_DECISION_LABEL[l.decision] || l.decision,
      reason:
        l.decision === REPAIR_LINE_DECISION.PENDING
          ? '等待车主确认'
          : l.decision === REPAIR_LINE_DECISION.DEFER
            ? '车主暂缓，建议下次进店复查'
            : l.decision === REPAIR_LINE_DECISION.REJECT
              ? '车主拒绝，本次不处理'
              : '',
    }))

  const delivery = {
    generated:
      !!report &&
      [
        REPAIR_REPORT_STATUS.GENERATED,
        REPAIR_REPORT_STATUS.DELIVERED,
        REPAIR_REPORT_STATUS.CONFIRMED,
      ].includes(report.status),
    reportNo: report ? report.reportNo : '',
    reportStatus: report ? report.status : '',
    reportAt: report ? report.generatedAt || report.deliveredAt || report.confirmedAt : null,
    finalAmount: approved,
    finalText: money(approved),
    completed: doneWorks.map((w) => ({
      id: w.id,
      name: w.name,
      amount: Number(w.amount) || 0,
      verify: w.evidenceNote || '',
    })),
    unprocessed,
    reworks: reworks.map((r) => ({
      id: r.id,
      workId: r.workId,
      issueId: r.issueId,
      reason: r.reason,
      note: r.note || '',
      itemNames: ensureArray(r.itemNames),
      status: r.status,
      doneAt: r.doneAt,
      createdAt: r.createdAt,
    })),
    incomplete: incompleteWorks.map((w) => ({
      id: w.id,
      name: w.name,
      status: w.status,
      statusLabel: WORK_STATUS_LABEL[w.status] || w.status,
    })),
    warranty: report
      ? {
          period: report.warrantyPeriod,
          notes: report.warrantyNotes,
          conclusion: report.conclusion,
        }
      : { period: '', notes: '', conclusion: '' },
  }

  const state = stateObject(order.initialStateJson)
  // S3 授权委托书：只看当前整单报价，旧版本报价的授权自动失效（一单只授权本单金额）。
  const latestFormalQuote =
    [...quotes].reverse().find(
      (q) => q.kind === REPAIR_QUOTE_KIND.FORMAL && q.status !== REPAIR_QUOTE_STATUS.CANCELLED,
    ) || null
  const quoteAuthRecord = stateObject(state.quoteAuthorization)
  const authorizationStateForQuote = authorizationOfState(state)
  const quoteDiagnosisDeduct =
    authorizationStateForQuote.status === REPAIR_AUTHORIZATION_STATUS.AUTHORIZED &&
    authorizationStateForQuote.feeState !== REPAIR_DIAGNOSIS_FEE_STATE.CHARGEABLE
      ? Number(authorizationStateForQuote.feeAmount) || 0
      : 0
  const quoteAmountOf = (line) =>
    line.isFree || line.priceMode === 'tbd' ? 0 : Number(line.amount) || 0
  const quoteUpperOf = (line) =>
    line.isFree || line.priceMode === 'tbd'
      ? 0
      : Math.max(Number(line.amount) || 0, Number(line.amountMax) || 0)
  const quoteLinesForAuth = ensureArray(latestFormalQuote && latestFormalQuote.lines)
  const quoteProcessingFee = Number(latestFormalQuote && latestFormalQuote.processingFee) || 0
  const quoteAuthAmount = Math.max(
    0,
    quoteLinesForAuth.reduce((s, l) => s + quoteAmountOf(l), 0) +
      quoteProcessingFee -
      quoteDiagnosisDeduct,
  )
  const quoteAuthUpper = Math.max(
    0,
    quoteLinesForAuth.reduce((s, l) => s + quoteUpperOf(l), 0) +
      quoteProcessingFee -
      quoteDiagnosisDeduct,
  )
  const quoteAuthorization = (() => {
    const base = {
      status: 'none',
      label: '未授权',
      tone: 'gray',
      quoteId: '',
      quoteCode: '',
      amount: quoteAuthAmount,
      amountText: money(quoteAuthAmount),
      upper: quoteAuthUpper,
      upperText: money(quoteAuthUpper),
      paperUrl: '',
      authorizedAt: '',
      authorizedBy: '',
    }
    if (!latestFormalQuote) return base
    const recordForQuote =
      quoteAuthRecord.quoteId === latestFormalQuote.id ? quoteAuthRecord : {}
    const shared = {
      ...base,
      quoteId: latestFormalQuote.id,
      quoteCode: latestFormalQuote.code,
      paperUrl: recordForQuote.paperUrl || '',
      authorizedAt: recordForQuote.authorizedAt || latestFormalQuote.confirmedAt || '',
      authorizedBy: recordForQuote.authorizedBy || '',
    }
    if (latestFormalQuote.status === REPAIR_QUOTE_STATUS.CONFIRMED) {
      if (
        latestFormalQuote.confirmedBy === 'merchant_proxy' ||
        recordForQuote.channel === 'merchant_proxy'
      ) {
        return { ...shared, status: 'proxy', label: '店员代确认', tone: 'orange' }
      }
      if (latestFormalQuote.confirmedBy === 'owner') {
        return { ...shared, status: 'owner', label: '车主已逐项确认', tone: 'green' }
      }
      return { ...shared, status: 'owner', label: '已确认', tone: 'green' }
    }
    if (latestFormalQuote.status === REPAIR_QUOTE_STATUS.ISSUED) {
      return { ...shared, status: 'pending', label: '待车主确认', tone: 'orange' }
    }
    return shared
  })()
  const feasibilityState = stateObject(state.feasibility)
  const restorationState = stateObject(state.restoration)
  const authorizationState = authorizationOfState(state)
  const diagnosisFee =
    authorizationState.status === REPAIR_AUTHORIZATION_STATUS.AUTHORIZED
      ? Number(authorizationState.feeAmount) || 0
      : 0
  const unperformedLines = currentLines.filter(
    (line) => line.createsWork !== false && line.decision !== REPAIR_LINE_DECISION.AGREE,
  )
  const unperformedView = (lines) =>
    lines.map((line) => ({
      lineId: line.id,
      name: line.name,
      decision: line.decision,
      decisionLabel: LINE_DECISION_LABEL[line.decision] || line.decision,
      reason:
        line.decision === REPAIR_LINE_DECISION.PENDING
          ? '等待车主确认'
          : line.decision === REPAIR_LINE_DECISION.DEFER
            ? '车主暂缓，本次未施工'
            : line.decision === REPAIR_LINE_DECISION.REJECT
              ? '车主拒绝，本次未施工'
              : '已确认但未施工',
    }))
  const settlementLive = buildSettlementView(currentLines, doneWorks, quotes, authorizationState)
  const settlementState = stateObject(state.settlement)
  const settlement = {
    ...settlementLive,
    paidAt: settlementState.paidAt || '',
    invoiceNo: settlementState.invoiceNo || '',
    invoiceNote: settlementState.invoiceNote || '',
  }
  const deliveryState = stateObject(state.delivery)
  delivery.signedAt = deliveryState.signedAt || ''
  delivery.deliveredAt = deliveryState.deliveredAt || ''
  delivery.acceptance = stateObject(deliveryState.acceptance)
  delivery.warrantyCard = stateObject(deliveryState.warranty)
  delivery.ownerSignature = deliveryState.ownerSignature || ''
  delivery.ownerSignedAt = deliveryState.ownerSignedAt || ''
  delivery.oldPartsDelivered = !!deliveryState.oldPartsDelivered
  delivery.unperformedSigned = !!deliveryState.unperformedSigned
  delivery.followUp = stateObject(deliveryState.followUp)
  const feasibility = {
    decision: feasibilityState.decision || '',
    conclusion: feasibilityState.conclusion || '',
    answers: ensureArray(feasibilityState.answers),
    decidedAt: feasibilityState.decidedAt || '',
    decidedBy: feasibilityState.decidedBy || '',
    unperformed: unperformedView(unperformedLines),
  }
  // 复原两级计费：只拆检收诊断费；已装件材料照收 + 拆装工时 50%。
  const restorationLevel =
    feasibilityState.decision === REPAIR_FEASIBILITY_DECISION.RESTORE &&
    Number(feasibilityState.level) === 1
      ? 1
      : 0
  const installedWorkIds = new Set(
    works
      .filter((work) =>
        [
          REPAIR_WORK_STATUS.WORKING,
          REPAIR_WORK_STATUS.RECHECK,
          REPAIR_WORK_STATUS.REWORK,
          REPAIR_WORK_STATUS.DONE,
        ].includes(work.status),
      )
      .map((work) => work.id),
  )
  let restorationParts = 0
  let restorationLabor = 0
  currentLines.forEach((line) => {
    if (!line.workId || !installedWorkIds.has(line.workId)) return
    const partFee = Number(line.partFee) || 0
    const laborFee = Number(line.laborFee) || 0
    if (!partFee && !laborFee && Number(line.amount) > 0) {
      if (line.lineType === REPAIR_QUOTE_LINE_TYPE.PART) restorationParts += Number(line.amount)
      else restorationLabor += Number(line.amount)
    } else {
      restorationParts += partFee
      restorationLabor += laborFee
    }
  })
  const restorationLaborHalf = Math.round(restorationLabor * 0.5)
  const restorationPayable =
    diagnosisFee + (restorationLevel === 1 ? restorationParts + restorationLaborHalf : 0)
  const restoration = {
    level: restorationLevel,
    partsFee: restorationParts,
    partsFeeText: money(restorationParts),
    laborFee: restorationLaborHalf,
    laborFeeText: money(restorationLaborHalf),
    payable: restorationPayable,
    payableText: money(restorationPayable),
    completedAt: restorationState.completedAt || '',
    photos: ensureArray(restorationState.photos),
    torque: ensureArray(restorationState.torque),
    roadTest: stateObject(restorationState.roadTest),
    riskNotice: stateObject(restorationState.riskNotice),
    diagnosisFeeCollected: !!restorationState.diagnosisFeeCollected,
    feeCollectedAt: restorationState.feeCollectedAt || '',
    feeAmount: diagnosisFee,
    feeText: money(diagnosisFee),
    unperformed:
      feasibilityState.decision === REPAIR_FEASIBILITY_DECISION.RESTORE
        ? unperformedView(currentLines.filter((line) => line.createsWork !== false))
        : unperformedView(unperformedLines),
  }
  const inspectionState = stateObject(state.finalInspection)
  const certificateState = stateObject(state.certificate)
  const declared = !!inspectionState.inspectedAt
  const finalInspection = {
    checks: stateObject(inspectionState.checks),
    roadTest: stateObject(inspectionState.roadTest),
    inspector: inspectionState.inspector || '',
    inspectedAt: inspectionState.inspectedAt || '',
    declared,
    certificateIssued:
      inspectionState.certificateIssued === true || !!inspectionState.certificateNo,
    certificateNote: inspectionState.certificateNote || '',
    certificatePhoto: inspectionState.certificatePhoto || '',
    certificateIssuedAt: inspectionState.certificateIssuedAt || '',
    certificateNo: inspectionState.certificateNo || '',
  }
  const certificate = certificateState.no ? certificateState : null

  const vehicle = album.vehicleJson && typeof album.vehicleJson === 'object' ? album.vehicleJson : {}
  const modelLine = [vehicle.brand, vehicle.series, vehicle.modelYear]
    .filter(Boolean)
    .join(' ')

  return resolveClientReadableMediaDeep({
    order: {
      id: order.id,
      albumId: order.albumId,
      status: order.status,
      mileage: order.mileageKm,
      advisor: order.advisorName,
      eta: order.etaText,
      initialState: order.initialStateJson || {},
      openedAt: order.openedAt,
      deliveredAt: order.deliveredAt,
    },
    album: {
      albumId: album.id,
      albumNo: album.id,
      plate: vehicle.plate || vehicle.plateNumber || '',
      modelLine: modelLine || vehicle.modelName || '',
      owner: album.userPhone || '',
      storeName: album.storeName || '',
      status: album.status,
      completedAt: album.completedAt,
      vin: vehicle.vin || '',
      engineModel: vehicle.engineModel || '',
      chassisCode: vehicle.chassisCode || '',
      displacement: vehicle.displacement || '',
      gearbox: vehicle.gearbox || '',
      modelName: vehicle.modelName || '',
    },
    overview: {
      approved,
      approvedText: money(approved),
      pending,
      pendingText: money(pending),
      todo,
      counts: {
        total: issues.length,
        working: issuesView.filter((i) => i.status === 'working').length,
        pending: pendingCount,
        done: issuesView.filter((i) => i.status === 'done').length,
      },
    },
    issues: issuesView,
    quotes: quotesView,
    quoteAuthorization,
    work: workView,
    feasibility,
    restoration,
    finalInspection,
    certificate,
    overnight: stateObject(state.overnight),
    settlement,
    reworks: delivery.reworks,
    events: events.map((e) => ({
      id: e.id,
      kind: e.kind,
      title: e.title,
      text: e.text,
      note: e.note,
      issueId: e.issueId,
      actorRole: e.actorRole,
      actorName: e.actorName,
      createdAt: e.createdAt,
    })),
    delivery,
  })
}

/* ----------------------------- 写：维修单头 ----------------------------- */

const INTAKE_PHOTO_RULES = {
  exterior: { min: 4, max: 9, label: '外观照片' },
  dashboard: { min: 1, max: 1, label: '仪表盘照片' },
}

function stateObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function requiredText(value, label, maxLength) {
  const text = String(value || '').trim()
  if (!text) fail(`请填写${label}`)
  if (text.length > maxLength) fail(`${label}最多 ${maxLength} 字`)
  return text
}

function optionalText(value, label, maxLength) {
  const text = String(value || '').trim()
  if (text.length > maxLength) fail(`${label}最多 ${maxLength} 字`)
  return text
}

function persistedImageUrl(value, label) {
  const raw = typeof value === 'string' ? value : value && value.url
  const url = String(raw || '').trim()
  if (!url) fail(`请上传${label}`)
  if (/^(wxfile|blob):|:\/\/tmp\/|\/__tmp__\//.test(url)) fail(`${label}尚未上传完成`)
  return url
}

function normalizeIntakePhotos(photos) {
  const source = { ...stateObject(photos) }
  // v3 的里程表 + 油量表两张照片，在 v4 合并为一张仪表盘照片。
  if (!ensureArray(source.dashboard).length) {
    const legacy = ensureArray(source.odometer).concat(ensureArray(source.fuelGauge))
    if (legacy.length) source.dashboard = legacy.slice(0, 1)
  }
  const result = {}
  Object.keys(INTAKE_PHOTO_RULES).forEach((group) => {
    const rule = INTAKE_PHOTO_RULES[group]
    const list = ensureArray(source[group]).map((item) => persistedImageUrl(item, rule.label))
    if (list.length < rule.min || list.length > rule.max) {
      const requirement = rule.min === rule.max ? `${rule.min} 张` : `${rule.min}–${rule.max} 张`
      fail(`${rule.label}需 ${requirement}`)
    }
    result[group] = list
  })
  return result
}

function normalizeBelongings(value) {
  const rows = ensureArray(value).map((item, index) => ({
    key: String((item && item.key) || `item_${index + 1}`).trim().slice(0, 40),
    label: requiredText(item && item.label, '随车物品名称', 30),
    // v4：随车物品默认全在，缺了才点成 false。
    present: item && typeof item.present === 'boolean' ? item.present : true,
  }))
  if (!rows.length) fail('请清点随车物品')
  return rows
}

function completionTime(opts) {
  const value = opts.now ? new Date(opts.now) : nowDate()
  return value.toISOString()
}

function normalizeEntrustDoc(value) {
  const doc = stateObject(value)
  const url = String(doc.url || '').trim()
  if (!url) return null
  return {
    url: persistedImageUrl(url, '维修委托书'),
    ownerName: optionalText(doc.ownerName, '授权人', 40),
    amount: Math.max(0, Number(doc.amount) || 0),
    validFrom: optionalText(doc.validFrom, '有效期起', 20),
    validTo: optionalText(doc.validTo, '有效期止', 20),
    recognizedAt: String(doc.recognizedAt || '').trim().slice(0, 40),
  }
}

/** v4 接车：5 张照片、随车物品默认全在、委托书可选、本车 AI 开关；不再要求接车双方签字。 */
function buildIntakePatch(currentState, input, opts = {}) {
  const current = stateObject(currentState)
  const mileage = Number(input.mileage)
  if (input.mileage === '' || input.mileage === null || input.mileage === undefined || !Number.isInteger(mileage) || mileage < 0) {
    fail('进店里程需为非负整数')
  }
  const completedAt = completionTime(opts)
  const intake = {
    fuelLevel: optionalText(input.fuelLevel, '油量读数', 30),
    exteriorNote: optionalText(input.exteriorNote, '外观记录', 500),
    belongings: normalizeBelongings(input.belongings),
    entrustDoc: normalizeEntrustDoc(input.entrustDoc),
    aiEnabled: input.aiEnabled !== false,
    completedAt,
  }
  const initialState = {
    ...current,
    photos: normalizeIntakePhotos(input.photos),
    intake,
    intakeSaved: true,
    intakeSavedAt: completedAt,
  }
  return {
    data: {
      mileageKm: mileage,
      advisorName: optionalText(input.advisor, '服务顾问', 40),
      initialStateJson: stripMediaAccessQueryDeep(initialState),
    },
  }
}

/** 问诊必须有已签交接单；路由只允许直达报价或诊断授权。 */
function buildInterviewPatch(currentState, input, opts = {}) {
  const current = stateObject(currentState)
  if (!stateObject(current.intake).completedAt) fail('请先完成接车交接单', 409)
  const route = String(input.route || '').trim()
  if (!Object.values(REPAIR_INTERVIEW_ROUTE).includes(route)) fail('请选择问诊分流')
  const interview = {
    ...stateObject(current.interview),
    description: requiredText(input.description, '问诊记录', 1000),
    preliminary: requiredText(input.preliminary, '初判意见', 1000),
    route,
    completedAt: completionTime(opts),
  }
  const initialState = { ...current, interview }
  if (route === REPAIR_INTERVIEW_ROUTE.DIRECT) delete initialState.diagnosisAuthorization
  return { data: { initialStateJson: stripMediaAccessQueryDeep(initialState) } }
}

/** 旧接口仍可维护检测清单等字段，但不能覆盖已签交接单与问诊。 */
function protectLegacyInitialState(currentState, incomingState) {
  const current = stateObject(currentState)
  const next = stripMediaAccessQueryDeep(stateObject(incomingState))
  if (stateObject(current.intake).completedAt) {
    next.intake = current.intake
    next.photos = current.photos
    next.intakeSaved = current.intakeSaved
    next.intakeSavedAt = current.intakeSavedAt
  }
  if (stateObject(current.interview).completedAt) next.interview = current.interview
  if (stateObject(current.diagnosisAuthorization).status) {
    next.diagnosisAuthorization = current.diagnosisAuthorization
  }
  if (stateObject(current.feasibility).decidedAt) next.feasibility = current.feasibility
  if (stateObject(current.restoration).completedAt) next.restoration = current.restoration
  return next
}

async function assertIntakeNotLocked(db, orderId) {
  const formalQuote = await db.repairQuote.findFirst({
    where: {
      orderId,
      kind: REPAIR_QUOTE_KIND.FORMAL,
      status: { in: [REPAIR_QUOTE_STATUS.ISSUED, REPAIR_QUOTE_STATUS.CONFIRMED] },
    },
    select: { id: true },
  })
  if (formalQuote) fail('报价已发出，接车信息已锁定', 409, 40901)
}

async function updateIntake(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  return prisma.$transaction(async (tx) => {
    const current = await tx.repairOrder.findUnique({ where: { id: order.id } })
    await assertIntakeNotLocked(tx, current.id)
    const patch = buildIntakePatch(current.initialStateJson, input, opts)
    const result = await tx.repairOrder.updateMany({
      where: { id: current.id, updatedAt: current.updatedAt },
      data: patch.data,
    })
    if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: current.id,
      albumId,
      kind: 'intake',
      title: '确认进厂交接单',
      text: '环车 5 张照片与随车物品已记录，等待车主扫码确认',
      ...actorOf(opts),
    })
    return tx.repairOrder.findUnique({ where: { id: current.id } })
  })
}

async function updateInterview(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  return prisma.$transaction(async (tx) => {
    const current = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const [issueCount, quoteCount, workCount] = await Promise.all([
      tx.repairIssue.count({ where: { orderId: current.id } }),
      tx.repairQuote.count({ where: { orderId: current.id, status: { not: REPAIR_QUOTE_STATUS.CANCELLED } } }),
      tx.repairWork.count({ where: { orderId: current.id, status: { not: REPAIR_WORK_STATUS.CANCELLED } } }),
    ])
    const authorization = stateObject(stateObject(current.initialStateJson).diagnosisAuthorization)
    if (issueCount || quoteCount || workCount || authorization.requestedAt || authorization.authorizedAt) {
      fail('已有下游记录，问诊信息已锁定', 409, 40902)
    }
    const patch = buildInterviewPatch(current.initialStateJson, input, opts)
    const result = await tx.repairOrder.updateMany({
      where: { id: current.id, updatedAt: current.updatedAt },
      data: patch.data,
    })
    if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: current.id,
      albumId,
      kind: 'interview',
      title: '保存问诊与初判',
      text: REPAIR_INTERVIEW_ROUTE_LABEL[patch.data.initialStateJson.interview.route],
      ...actorOf(opts),
    })
    return tx.repairOrder.findUnique({ where: { id: current.id } })
  })
}

/* --------------------------- 写：诊断授权与拆检 --------------------------- */

const DIAGNOSIS_FEE_LINE_NAME = '检测诊断费'

function routeOfState(state) {
  return String(stateObject(stateObject(state).interview).route || '').trim()
}

function authorizationOfState(state) {
  return stateObject(stateObject(state).diagnosisAuthorization)
}

/** 三方校验：只有已获授权的诊断分流才允许拆检。 */
function assertDismantleAllowed(state) {
  if (routeOfState(state) !== REPAIR_INTERVIEW_ROUTE.DIAGNOSIS) return
  const authorization = authorizationOfState(state)
  if (authorization.status !== REPAIR_AUTHORIZATION_STATUS.AUTHORIZED) {
    fail('未获车主授权，不能拆检', 409, 40903)
  }
}

function buildAuthorizationRecord(input, opts = {}) {
  const trigger = String((input && input.trigger) || '').trim()
  if (!Object.values(REPAIR_DIAGNOSIS_TRIGGER).includes(trigger)) fail('请选择诊断授权的触发场景')
  const feeAmount = Number(input && input.feeAmount)
  if (!Number.isFinite(feeAmount) || feeAmount < 0 || feeAmount > 1000000) {
    fail('诊断费需为不小于 0 的金额')
  }
  const scope = requiredText(input && input.scope, '拆检范围', 200)
  const riskNote = optionalText(input && input.riskNote, '风险告知', 300)
  const rawMinutes = input && input.estimateMinutes
  const estimateMinutes = rawMinutes === '' || rawMinutes === null || rawMinutes === undefined ? 0 : Number(rawMinutes)
  if (!Number.isInteger(estimateMinutes) || estimateMinutes < 0 || estimateMinutes > 1440) {
    fail('预计用时需为 0–1440 的整数分钟')
  }
  return {
    status: REPAIR_AUTHORIZATION_STATUS.PENDING,
    trigger,
    feeAmount,
    scope,
    riskNote,
    estimateMinutes,
    quoteId: '',
    quoteCode: '',
    requestedAt: completionTime(opts),
    requestedBy: String((opts && opts.actorName) || '').trim(),
    feeState: '',
  }
}

function normalizeInspectionItems(items) {
  const rows = ensureArray(items)
  if (!rows.length) fail('请填写拆检项')
  if (rows.length > 50) fail('拆检项最多 50 条')
  return rows.map((item, index) => {
    const measured = ensureArray(item && item.measured)
      .filter((row) => row && (String(row.label || '').trim() || String(row.value || '').trim()))
      .map((row) => ({
        label: requiredText(row.label, `第 ${index + 1} 项实测名称`, 30),
        value: requiredText(row.value, `第 ${index + 1} 项实测值`, 30),
        unit: optionalText(row.unit, `第 ${index + 1} 项单位`, 10),
      }))
    if (measured.length > 20) fail(`第 ${index + 1} 项实测值最多 20 条`)
    const photos = ensureArray(item && item.photos).map((photo) =>
      persistedImageUrl(photo, `第 ${index + 1} 项故障件照片`),
    )
    if (photos.length > 9) fail(`第 ${index + 1} 项照片最多 9 张`)
    return {
      id: String((item && item.id) || '').trim(),
      title: requiredText(item && item.title, `第 ${index + 1} 项检测项`, 100),
      summary: optionalText(item && item.summary, `第 ${index + 1} 项结论`, 500),
      diagnosis: optionalText(item && item.diagnosis, `第 ${index + 1} 项诊断说明`, 2000),
      measured,
      photos,
    }
  })
}

/**
 * 发起诊断授权：写授权记录 + 发一张仅含诊断费的 authorization 报价。
 * 授权费在正式报价确认时结算去向（抵扣 / 收取）。
 */
async function requestAuthorization(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  return prisma.$transaction(async (tx) => {
    const current = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const state = stateObject(current.initialStateJson)
    if (routeOfState(state) !== REPAIR_INTERVIEW_ROUTE.DIAGNOSIS) {
      fail('只有诊断分流可以发起授权', 400)
    }
    const existing = authorizationOfState(state)
    if (existing.status === REPAIR_AUTHORIZATION_STATUS.PENDING) fail('授权已发出，等待车主确认', 409)
    if (existing.status === REPAIR_AUTHORIZATION_STATUS.AUTHORIZED) fail('车主已授权，无需重复发起', 409)
    const issueCount = await tx.repairIssue.count({ where: { orderId: current.id } })
    if (issueCount) fail('已开始拆检，不能再发起授权', 409)

    const record = buildAuthorizationRecord(input, opts)
    const sameIssueQuotes = await tx.repairQuote.findMany({
      where: { orderId: current.id, issueId: null },
      select: { id: true, code: true, sortOrder: true, versionNo: true, status: true },
    })
    const quoteId = genId('rq')
    const code = nextQuoteCode(sameIssueQuotes.map((q) => q.code), REPAIR_QUOTE_KIND.AUTHORIZATION)
    const sortOrder = sameIssueQuotes.reduce((max, q) => Math.max(max, q.sortOrder || 0), 0) + 1
    const versionNo = nextQuoteVersionNo(sameIssueQuotes, REPAIR_QUOTE_KIND.AUTHORIZATION)
    const now = completionTime(opts)
    await tx.repairQuote.create({
      data: {
        id: quoteId,
        orderId: current.id,
        albumId,
        issueId: null,
        code,
        versionNo,
        stage: REPAIR_QUOTE_STAGE.PREQUOTE,
        kind: REPAIR_QUOTE_KIND.AUTHORIZATION,
        status: REPAIR_QUOTE_STATUS.ISSUED,
        issuedAt: new Date(now),
        scopeText: record.scope,
        boundaryText: record.riskNote,
        confirmCopy: REPAIR_DIAGNOSIS_CONFIRM_COPY,
        sortOrder,
        lines: {
          create: [
            buildQuoteLineData(
              {
                name: DIAGNOSIS_FEE_LINE_NAME,
                note: record.scope,
                amount: record.feeAmount,
                lineType: REPAIR_QUOTE_LINE_TYPE.FEE,
                isDismantleFee: true,
                createsWork: false,
              },
              { orderId: current.id, albumId, issueId: null },
              0,
            ),
          ],
        },
      },
    })

    const nextAuthorization = { ...record, quoteId, quoteCode: code }
    const initialState = { ...state, diagnosisAuthorization: nextAuthorization }
    const result = await tx.repairOrder.updateMany({
      where: { id: current.id, updatedAt: current.updatedAt },
      data: { initialStateJson: stripMediaAccessQueryDeep(initialState) },
    })
    if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: current.id,
      albumId,
      kind: 'authorization_requested',
      title: '发起诊断授权',
      text: `${REPAIR_DIAGNOSIS_TRIGGER_LABEL[record.trigger]} · ${money(record.feeAmount)}`,
      ...actorOf(opts),
    })
    return tx.repairOrder.findUnique({ where: { id: current.id } })
  })
}

async function cancelAuthorization(albumId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  return prisma.$transaction(async (tx) => {
    const current = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const state = stateObject(current.initialStateJson)
    const authorization = authorizationOfState(state)
    if (authorization.status !== REPAIR_AUTHORIZATION_STATUS.PENDING) {
      fail('只有待确认的授权可以撤回', 409)
    }
    const now = completionTime(opts)
    if (authorization.quoteId) {
      await tx.repairQuote.updateMany({
        where: { id: authorization.quoteId, orderId: current.id, status: REPAIR_QUOTE_STATUS.ISSUED },
        data: { status: REPAIR_QUOTE_STATUS.CANCELLED },
      })
    }
    const nextAuthorization = {
      ...authorization,
      status: REPAIR_AUTHORIZATION_STATUS.CANCELLED,
      cancelledAt: now,
    }
    const result = await tx.repairOrder.updateMany({
      where: { id: current.id, updatedAt: current.updatedAt },
      data: {
        initialStateJson: stripMediaAccessQueryDeep({ ...state, diagnosisAuthorization: nextAuthorization }),
      },
    })
    if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: current.id,
      albumId,
      kind: 'authorization_cancelled',
      title: '撤回诊断授权',
      text: '等待车主确认期间撤回',
      ...actorOf(opts),
    })
    return tx.repairOrder.findUnique({ where: { id: current.id } })
  })
}

async function assertAlbumOwner(album, userId) {
  if (!album || !userId) fail('相册不存在或已被删除', 404)
  if (album.userId === userId) return
  const user = await prisma.user.findUnique({ where: { id: userId } })
  if (user && user.phone && album.userPhone === user.phone) return
  fail('手机号与门店登记不一致，请联系门店核对', 403)
}

/** 车主端读取待确认的授权（含展示文案）。 */
async function getOwnerAuthorization(albumId, userId) {
  const album = await loadAlbum(albumId)
  await assertAlbumOwner(album, userId)
  const order = await prisma.repairOrder.findUnique({ where: { albumId } })
  if (!order) fail('维修单还没有建立', 404)
  const authorization = authorizationOfState(order.initialStateJson)
  if (!authorization.status) fail('门店还没有发起诊断授权', 404)
  const vehicle = album.vehicleJson && typeof album.vehicleJson === 'object' ? album.vehicleJson : {}
  return {
    albumId,
    plate: String(vehicle.plateDisplay || vehicle.plate || ''),
    vehicleName: [vehicle.brand, vehicle.series, vehicle.modelYear].filter(Boolean).join(' '),
    storeName: album.storeName || '',
    status: authorization.status,
    trigger: authorization.trigger || '',
    triggerLabel: REPAIR_DIAGNOSIS_TRIGGER_LABEL[authorization.trigger] || '',
    feeAmount: Number(authorization.feeAmount) || 0,
    feeAmountText: money(Number(authorization.feeAmount) || 0),
    scope: authorization.scope || '',
    riskNote: authorization.riskNote || '',
    estimateMinutes: Number(authorization.estimateMinutes) || 0,
    requestedAt: authorization.requestedAt || '',
    authorizedAt: authorization.authorizedAt || '',
    declinedAt: authorization.declinedAt || '',
    declineReason: authorization.declineReason || '',
    confirmCopy: REPAIR_DIAGNOSIS_CONFIRM_COPY,
  }
}

/** 车主远程同意 / 不同意拆检。同意即确认授权报价，解锁拆检。 */
async function decideAuthorization(albumId, input = {}, opts = {}) {
  const album = await loadAlbum(albumId)
  await assertAlbumOwner(album, opts.userId)
  const decision = String(input.decision || '').trim()
  if (!['agree', 'decline'].includes(decision)) fail('请选择是否授权', 400)
  return prisma.$transaction(async (tx) => {
    const order = await tx.repairOrder.findUnique({ where: { albumId } })
    if (!order) fail('维修单不存在', 404)
    const state = stateObject(order.initialStateJson)
    const authorization = authorizationOfState(state)
    if (authorization.status !== REPAIR_AUTHORIZATION_STATUS.PENDING) fail('授权已处理，请刷新查看', 409)
    const quote = authorization.quoteId
      ? await tx.repairQuote.findFirst({ where: { id: authorization.quoteId, orderId: order.id } })
      : null
    if (!quote) fail('授权单不存在，请联系门店', 404)
    if (quote.status === REPAIR_QUOTE_STATUS.CANCELLED) fail('授权单已被门店撤回', 409)

    const now = completionTime(opts)
    let nextAuthorization
    if (decision === 'agree') {
      if (quote.status === REPAIR_QUOTE_STATUS.ISSUED) {
        await tx.repairQuoteLine.updateMany({
          where: { quoteId: quote.id },
          data: {
            decision: REPAIR_LINE_DECISION.AGREE,
            decidedAt: new Date(now),
            decidedBy: 'owner',
          },
        })
        await tx.repairQuote.update({
          where: { id: quote.id },
          data: {
            status: REPAIR_QUOTE_STATUS.CONFIRMED,
            confirmedAt: new Date(now),
            confirmedBy: 'owner',
            channelNote: '车主远程确认',
          },
        })
      }
      nextAuthorization = {
        ...authorization,
        status: REPAIR_AUTHORIZATION_STATUS.AUTHORIZED,
        authorizedAt: now,
        authorizedBy: 'owner',
        channel: 'owner_remote',
        feeState: REPAIR_DIAGNOSIS_FEE_STATE.PENDING,
      }
    } else {
      if (quote.status === REPAIR_QUOTE_STATUS.ISSUED) {
        await tx.repairQuote.update({
          where: { id: quote.id },
          data: { status: REPAIR_QUOTE_STATUS.CANCELLED },
        })
      }
      nextAuthorization = {
        ...authorization,
        status: REPAIR_AUTHORIZATION_STATUS.DECLINED,
        declinedAt: now,
        declineReason: optionalText(input.reason, '不同意原因', 200),
        feeState: '',
      }
    }
    const result = await tx.repairOrder.updateMany({
      where: { id: order.id, updatedAt: order.updatedAt },
      data: {
        initialStateJson: stripMediaAccessQueryDeep({ ...state, diagnosisAuthorization: nextAuthorization }),
      },
    })
    if (!result.count) fail('工单已被门店更新，请刷新查看', 409)
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: decision === 'agree' ? 'authorization_authorized' : 'authorization_declined',
      title: decision === 'agree' ? '车主授权拆检' : '车主暂不拆检',
      text:
        decision === 'agree'
          ? `${money(Number(authorization.feeAmount) || 0)} 诊断费，维修达成后抵扣工时`
          : nextAuthorization.declineReason || '按现状交车，不收取诊断费',
      actorRole: 'owner',
      actorName: '车主',
    })
    return {
      status: nextAuthorization.status,
      authorizedAt: nextAuthorization.authorizedAt || '',
      declinedAt: nextAuthorization.declinedAt || '',
      declineReason: nextAuthorization.declineReason || '',
    }
  })
}

/** 保存拆检项：只能覆盖检测来源的问题，保留车主诉求与实测值。 */
async function saveInspection(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  return prisma.$transaction(async (tx) => {
    const current = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const state = stateObject(current.initialStateJson)
    if (routeOfState(state) !== REPAIR_INTERVIEW_ROUTE.DIAGNOSIS) {
      fail('只有诊断分流需要拆检记录', 400)
    }
    assertDismantleAllowed(state)
    const formalCount = await tx.repairQuote.count({
      where: {
        orderId: current.id,
        kind: REPAIR_QUOTE_KIND.FORMAL,
        status: { not: REPAIR_QUOTE_STATUS.CANCELLED },
      },
    })
    if (formalCount) fail('报价已生成，拆检记录已锁定', 409, 40904)

    const items = normalizeInspectionItems(input && input.items)
    const existing = await tx.repairIssue.findMany({
      where: { orderId: current.id, source: REPAIR_ISSUE_SOURCE.DETECTION },
    })
    const existingById = new Map(existing.map((row) => [row.id, row]))
    const keepIds = new Set(items.map((item) => item.id).filter(Boolean))
    const removeIds = existing.filter((row) => !keepIds.has(row.id)).map((row) => row.id)
    if (removeIds.length) await tx.repairIssue.deleteMany({ where: { id: { in: removeIds } } })

    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      const base = {
        title: item.title,
        summary: item.summary,
        diagnosis: item.diagnosis,
        measuredJson: stripMediaAccessQueryDeep(item.measured),
        evidenceJson: stripMediaAccessQueryDeep(
          item.photos.map((url) => ({ url, label: item.title })),
        ),
        sortOrder: index + 1,
      }
      if (item.id && existingById.has(item.id)) {
        await tx.repairIssue.update({ where: { id: item.id }, data: base })
      } else {
        await tx.repairIssue.create({
          data: {
            id: genId('ri'),
            orderId: current.id,
            albumId,
            source: REPAIR_ISSUE_SOURCE.DETECTION,
            status: REPAIR_ISSUE_STATUS.OPEN,
            ...base,
          },
        })
      }
    }
    await appendEvent(tx, {
      orderId: current.id,
      albumId,
      kind: 'inspection',
      title: '保存拆检记录',
      text: `${items.length} 项检测结果`,
      ...actorOf(opts),
    })
    return tx.repairIssue.findMany({
      where: { orderId: current.id, source: REPAIR_ISSUE_SOURCE.DETECTION },
      orderBy: { sortOrder: 'asc' },
    })
  })
}

/* --------------------------- 写：可行性判断与复原 --------------------------- */

function feasibilityUnperformedOf(lines) {
  return ensureArray(lines)
    .filter((line) => line.createsWork !== false && line.decision !== REPAIR_LINE_DECISION.AGREE)
    .map((line) => ({
      lineId: line.id,
      name: line.name,
      decision: line.decision,
      decisionLabel: LINE_DECISION_LABEL[line.decision] || line.decision,
    }))
}

function normalizeFeasibilityAnswers(value) {
  const rows = ensureArray(value)
  if (rows.length !== REPAIR_FEASIBILITY_QUESTIONS.length) fail('请完成三问判断')
  const byKey = new Map()
  rows.forEach((row) => {
    const key = String((row && row.key) || '').trim()
    if (!REPAIR_FEASIBILITY_QUESTIONS.some((question) => question.key === key)) {
      fail('判断项不合法')
    }
    if (byKey.has(key)) fail('判断项重复')
    if (typeof (row && row.pass) !== 'boolean') fail('请选择每项判断结果')
    byKey.set(key, {
      key,
      pass: row.pass,
      note: optionalText(row.note, '判断说明', 200),
    })
  })
  if (byKey.size !== REPAIR_FEASIBILITY_QUESTIONS.length) fail('请完成三问判断')
  return REPAIR_FEASIBILITY_QUESTIONS.map((question) => ({
    ...byKey.get(question.key),
    label: question.label,
  }))
}

/** 三问全过才能继续施工；任一不过必须复原。 */
function deriveFeasibilityDecision(answers) {
  const rows = ensureArray(answers)
  const allPass =
    rows.length === REPAIR_FEASIBILITY_QUESTIONS.length &&
    rows.every((row) => row && row.pass === true)
  return allPass ? REPAIR_FEASIBILITY_DECISION.WORK : REPAIR_FEASIBILITY_DECISION.RESTORE
}

function buildFeasibilityRecord(currentState, input, opts = {}) {
  const answers = normalizeFeasibilityAnswers(input && input.answers)
  const decision = deriveFeasibilityDecision(answers)
  const fallback =
    decision === REPAIR_FEASIBILITY_DECISION.WORK
      ? '三问全部通过，可继续施工'
      : '存在未通过项，车辆须复原后交付'
  return {
    answers,
    decision,
    level: decision === REPAIR_FEASIBILITY_DECISION.RESTORE && Number(input && input.level) === 1 ? 1 : 0,
    conclusion: optionalText(input && input.conclusion, '判断依据', 500) || fallback,
    unperformed: feasibilityUnperformedOf(opts.lines),
    decidedAt: opts.decidedAt || '',
    decidedBy: String(opts.actorName || '').trim(),
  }
}

function normalizeRestorationTorque(value) {
  const rows = ensureArray(value).map((row) => ({
    label: requiredText(row && row.label, '扭矩部位', 40),
    value: requiredText(row && row.value, '扭矩读数', 40),
  }))
  if (!rows.length) fail('请填写扭矩记录')
  if (rows.length > 20) fail('扭矩记录最多 20 条')
  return rows
}

function buildRestorationRecord(input, opts = {}) {
  const photos = ensureArray(input && input.photos).map((url) =>
    persistedImageUrl(url, '复原照片'),
  )
  if (
    photos.length < REPAIR_RESTORATION_PHOTO_MIN ||
    photos.length > REPAIR_RESTORATION_PHOTO_MAX
  ) {
    fail(`复原照片需 ${REPAIR_RESTORATION_PHOTO_MIN}–${REPAIR_RESTORATION_PHOTO_MAX} 张`)
  }
  const torque = normalizeRestorationTorque(input && input.torque)
  const roadTest = stateObject(input && input.roadTest)
  const distanceKm = Number(roadTest.distanceKm)
  if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > 1000) {
    fail('路试里程需为 0–1000 公里')
  }
  const roadResult = requiredText(roadTest.result, '路试结论', 300)
  const riskNotice = stateObject(input && input.riskNotice)
  const riskText = requiredText(riskNotice.text, '风险告知书内容', 1000)
  const riskSignature = persistedImageUrl(riskNotice.signature, '车主签字')
  const feeAmount = Number(opts.feeAmount) || 0
  const feeCollected = !!(input && input.diagnosisFeeCollected === true)
  if (feeAmount > 0 && !feeCollected) fail('请确认诊断费已收款')
  return {
    photos,
    torque,
    roadTest: { distanceKm, result: roadResult },
    riskNotice: {
      text: riskText,
      signature: riskSignature,
      acknowledgedAt: opts.acknowledgedAt || opts.completedAt || '',
    },
    feeAmount,
    diagnosisFeeCollected: feeCollected,
    feeCollectedAt: feeCollected ? opts.completedAt || '' : '',
    completedAt: opts.completedAt || '',
    recordedBy: String(opts.actorName || '').trim(),
  }
}

async function saveFeasibility(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  return prisma.$transaction(async (tx) => {
    const current = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const state = stateObject(current.initialStateJson)
    const quote = await tx.repairQuote.findFirst({
      where: {
        orderId: current.id,
        kind: REPAIR_QUOTE_KIND.FORMAL,
        status: REPAIR_QUOTE_STATUS.CONFIRMED,
      },
      orderBy: { sortOrder: 'desc' },
      include: { lines: true },
    })
    if (!quote) fail('请先完成报价确认', 409, 40905)
    const works = await tx.repairWork.findMany({
      where: { orderId: current.id, status: { not: REPAIR_WORK_STATUS.CANCELLED } },
    })
    const started = works.some((work) => work.status !== REPAIR_WORK_STATUS.PENDING)
    const previousRestoration = stateObject(state.restoration)
    if (previousRestoration.completedAt) fail('复原记录已完成', 409, 40907)
    const previousFeasibility = stateObject(state.feasibility)
    const now = completionTime(opts)
    const record = buildFeasibilityRecord(state, input, {
      lines: quote.lines,
      decidedAt: now,
      actorName: opts.actorName,
    })
    // 施工中允许转复原（已装件按对应级别计费）；但已开工后不能改回继续施工。
    if (record.decision === REPAIR_FEASIBILITY_DECISION.WORK && started) {
      fail('已开始施工，不能改回继续施工', 409, 40906)
    }
    if (
      previousFeasibility.decision === REPAIR_FEASIBILITY_DECISION.RESTORE &&
      record.decision === REPAIR_FEASIBILITY_DECISION.WORK
    ) {
      fail('已按复原取消施工项，不能改回继续施工，请重新报价', 409, 40908)
    }
    const nextState = { ...state, feasibility: record }
    if (record.decision === REPAIR_FEASIBILITY_DECISION.RESTORE) {
      await tx.repairWork.updateMany({
        where: {
          orderId: current.id,
          status: { in: [REPAIR_WORK_STATUS.PENDING, REPAIR_WORK_STATUS.PENDING_AUTH] },
        },
        data: { status: REPAIR_WORK_STATUS.CANCELLED },
      })
      const authorization = authorizationOfState(state)
      if (authorization.status === REPAIR_AUTHORIZATION_STATUS.AUTHORIZED) {
        nextState.diagnosisAuthorization = {
          ...authorization,
          feeState: REPAIR_DIAGNOSIS_FEE_STATE.CHARGEABLE,
          feeSettledAt: now,
          feeSettledByQuoteId: quote.id,
          feeSettledByQuoteCode: quote.code,
        }
      }
    }
    const result = await tx.repairOrder.updateMany({
      where: { id: current.id, updatedAt: current.updatedAt },
      data: { initialStateJson: stripMediaAccessQueryDeep(nextState) },
    })
    if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: current.id,
      albumId,
      kind: 'feasibility',
      title: '保存可行性判断',
      text:
        record.decision === REPAIR_FEASIBILITY_DECISION.WORK
          ? '三问通过，继续施工'
          : '未通过，转复原交车',
      ...actorOf(opts),
    })
    return tx.repairOrder.findUnique({ where: { id: current.id } })
  })
}

async function saveRestoration(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  return prisma.$transaction(async (tx) => {
    const current = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const state = stateObject(current.initialStateJson)
    const feasibility = stateObject(state.feasibility)
    if (feasibility.decision !== REPAIR_FEASIBILITY_DECISION.RESTORE) {
      fail('可行性判断未转入复原', 409, 40909)
    }
    const authorization = authorizationOfState(state)
    const feeAmount =
      authorization.status === REPAIR_AUTHORIZATION_STATUS.AUTHORIZED
        ? Number(authorization.feeAmount) || 0
        : 0
    const previous = stateObject(state.restoration)
    const now = completionTime(opts)
    const completedAt = previous.completedAt || now
    const record = buildRestorationRecord(input, {
      completedAt,
      acknowledgedAt: stateObject(previous.riskNotice).acknowledgedAt || completedAt,
      actorName: opts.actorName,
      feeAmount,
    })
    const nextState = { ...state, restoration: record }
    if (feeAmount > 0 && record.diagnosisFeeCollected) {
      nextState.diagnosisAuthorization = {
        ...authorization,
        feeState: REPAIR_DIAGNOSIS_FEE_STATE.CHARGEABLE,
        feeCollectedAt: completedAt,
        feeCollectedBy: String(opts.actorName || '').trim(),
      }
    }
    const result = await tx.repairOrder.updateMany({
      where: { id: current.id, updatedAt: current.updatedAt },
      data: { initialStateJson: stripMediaAccessQueryDeep(nextState) },
    })
    if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: current.id,
      albumId,
      kind: 'restoration',
      title: '保存复原记录',
      text: `复原照片 ${record.photos.length} 张 · 诊断费 ${money(feeAmount)}`,
      ...actorOf(opts),
    })
    return tx.repairOrder.findUnique({ where: { id: current.id } })
  })
}

/** S4 过夜挂起：记清原因、钥匙、停车位和明天第一件事。 */
async function saveOvernight(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  assertNotDelivered(order)
  const reason = String(input.reason || '').trim()
  if (!REPAIR_OVERNIGHT_REASONS.includes(reason)) fail('请选择挂起原因')
  const record = {
    reason,
    keyLocation: requiredText(input.keyLocation, '钥匙位置', 80),
    parkingSpot: requiredText(input.parkingSpot, '停车位', 80),
    firstTask: requiredText(input.firstTask, '明天第一件事', 160),
    savedAt: completionTime(opts),
    savedBy: String(opts.actorName || '').trim(),
  }
  return prisma.$transaction(async (tx) => {
    const current = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const state = stateObject(current && current.initialStateJson)
    const result = await tx.repairOrder.updateMany({
      where: { id: order.id, updatedAt: current.updatedAt },
      data: { initialStateJson: stripMediaAccessQueryDeep({ ...state, overnight: record }) },
    })
    if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'overnight',
      title: '挂起过夜',
      text: `${record.reason} · 钥匙 ${record.keyLocation} · ${record.parkingSpot}`,
      ...actorOf(opts),
    })
    return record
  })
}

async function updateOrder(albumId, patch, opts = {}) {
  const { album, order } = await loadRepairContext(albumId, opts)
  const currentState = stateObject(order.initialStateJson)
  const hasSignedIntake = !!stateObject(currentState.intake).completedAt
  const touchesIntake = ['mileage', 'advisor', 'eta', 'initialState', 'vehicle'].some((key) => patch[key] !== undefined)
  if (touchesIntake) await assertIntakeNotLocked(prisma, order.id)
  if (hasSignedIntake && (patch.mileage !== undefined || patch.advisor !== undefined)) {
    fail('交接单已签字，请通过新流程修改并重新签字', 409, 40902)
  }
  const data = {}
  if (patch.mileage !== undefined) data.mileageKm = patch.mileage
  if (patch.advisor !== undefined) data.advisorName = patch.advisor
  if (patch.eta !== undefined) data.etaText = patch.eta
  if (patch.initialState !== undefined) data.initialStateJson = protectLegacyInitialState(currentState, patch.initialState)
  if (patch.status !== undefined) data.status = patch.status
  // 车辆信息可能来自 VIN 解析，也可能是店员手填，允许在接车页修正
  if (patch.vehicle && typeof patch.vehicle === 'object') {
    const current =
      album.vehicleJson && typeof album.vehicleJson === 'object' ? album.vehicleJson : {}
    const next = { ...current }
    VEHICLE_EDITABLE_FIELDS.forEach((key) => {
      if (patch.vehicle[key] !== undefined) next[key] = String(patch.vehicle[key] || '').trim()
    })
    await prisma.album.update({ where: { id: albumId }, data: { vehicleJson: next } })
  }
  return prisma.repairOrder.update({ where: { id: order.id }, data })
}

/* ----------------------------- 写：问题 ----------------------------- */

async function createIssue(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const source = input.source || REPAIR_ISSUE_SOURCE.DETECTION
  // 诊断分流的检测项必须先获车主授权，旧工单没有分流字段不受影响
  if (source === REPAIR_ISSUE_SOURCE.DETECTION) assertDismantleAllowed(order.initialStateJson)
  if (source === REPAIR_ISSUE_SOURCE.OWNER_REQUEST) {
    const exists = await prisma.repairIssue.findFirst({
      where: { orderId: order.id, source: REPAIR_ISSUE_SOURCE.OWNER_REQUEST },
    })
    if (exists) fail('每张维修单只能有一条车主诉求问题', 400)
  }
  const maxOrder = await prisma.repairIssue.aggregate({
    where: { orderId: order.id },
    _max: { sortOrder: true },
  })
  return prisma.$transaction(async (tx) => {
    const issue = await tx.repairIssue.create({
      data: {
        id: genId('ri'),
        orderId: order.id,
        albumId,
        title: String(input.title || '').trim() || '未命名问题',
        summary: input.summary || '',
        source,
        ownerRequest: source === REPAIR_ISSUE_SOURCE.OWNER_REQUEST ? input.ownerRequest || '' : '',
        diagnosis: input.diagnosis || '',
        plan: input.plan || '',
        evidenceJson: stripMediaAccessQueryDeep(ensureArray(input.evidence)),
        sortOrder: (maxOrder._max.sortOrder || 0) + 1,
      },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      issueId: issue.id,
      kind: 'issue',
      title: '新增问题',
      text: `${issue.title}（${ISSUE_SOURCE_LABEL[source] || source}）`,
      ...actorOf(opts),
    })
    return issue
  })
}

async function updateIssue(albumId, issueId, patch, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const issue = await prisma.repairIssue.findFirst({
    where: { id: issueId, orderId: order.id },
  })
  if (!issue) fail('问题不存在', 404)
  const data = {}
  for (const k of ['title', 'summary', 'diagnosis', 'plan', 'ownerRequest']) {
    if (patch[k] !== undefined) data[k] = patch[k]
  }
  if (patch.evidence !== undefined) data.evidenceJson = stripMediaAccessQueryDeep(ensureArray(patch.evidence))
  return prisma.repairIssue.update({ where: { id: issue.id }, data })
}

async function deleteIssue(albumId, issueId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const issue = await prisma.repairIssue.findFirst({
    where: { id: issueId, orderId: order.id },
  })
  if (!issue) fail('检测项目不存在', 404)
  const [quoteCount, workCount, reworkCount] = await Promise.all([
    prisma.repairQuote.count({ where: { orderId: order.id, issueId: issue.id } }),
    prisma.repairWork.count({ where: { orderId: order.id, issueId: issue.id } }),
    prisma.repairRework.count({ where: { orderId: order.id, issueId: issue.id } }),
  ])
  if (quoteCount || workCount || reworkCount) fail('已有报价或施工记录，不能删除', 409)
  return prisma.$transaction(async (tx) => {
    await tx.repairIssue.delete({ where: { id: issue.id } })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'issue_deleted',
      title: '删除检测项目',
      text: issue.title,
      ...actorOf(opts),
    })
    return { id: issue.id }
  })
}

/* ----------------------------- 写：报价 ----------------------------- */

function nextQuoteCode(existingCodes, kind) {
  const nums = existingCodes
    .map((c) => {
      const m = /^([VS])(\d+)$/.exec(String(c || ''))
      if (!m) return null
      return { prefix: m[1], n: Number(m[2]) }
    })
    .filter(Boolean)
  if (kind === REPAIR_QUOTE_KIND.ADDON) {
    const max = nums.filter((x) => x.prefix === 'S').reduce((m, x) => Math.max(m, x.n), 0)
    return `S${max + 1}`
  }
  const max = nums.filter((x) => x.prefix === 'V').reduce((m, x) => Math.max(m, x.n), 0)
  return `V${max + 1}`
}

function normalizeQuoteStage(value, fallback = REPAIR_QUOTE_STAGE.PREQUOTE) {
  const stage = String(value || '').trim()
  return QUOTE_STAGE_LABEL[stage] ? stage : fallback
}

function normalizeQuoteLineType(value, fallback = REPAIR_QUOTE_LINE_TYPE.REPAIR) {
  const type = String(value || '').trim()
  return QUOTE_LINE_TYPE_LABEL[type] ? type : fallback
}

/** 报价单级加工费：非负整数，上限 1 亿元。 */
function normalizeProcessingFee(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback
  const amount = Number(value)
  if (!Number.isFinite(amount) || amount < 0 || amount > 100000000) {
    fail('加工费超出范围', 400)
  }
  return Math.round(amount)
}

/** 至少同意一项真实维修，拆检费才转为维修抵扣；只同意拆检费不算维修。 */
function shouldWaiveDismantleFee(lines) {
  return ensureArray(lines).some(
    (line) =>
      line.decision === REPAIR_LINE_DECISION.AGREE &&
      line.createsWork &&
      !line.isDismantleFee,
  )
}

/** 两版报价行 diff：优先按来源行关联，历史数据回退到同名行。 */
function compareQuoteLines(previousLines, currentLines) {
  const previous = ensureArray(previousLines)
  const current = ensureArray(currentLines)
  const previousById = new Map(previous.map((line) => [line.id, line]))
  const usedPrevious = new Set()
  const rows = current.map((line) => {
    let origin = previousById.get(line.originLineId) || null
    if (!origin) {
      origin = previous.find((item) => !usedPrevious.has(item.id) && item.name === line.name) || null
    }
    if (origin) usedPrevious.add(origin.id)
    const amount = Number(line.amount) || 0
    const previousAmount = origin ? Number(origin.amount) || 0 : 0
    let change = 'added'
    if (origin) {
      const changedText = ['name', 'plan', 'partBrand'].some(
        (key) => String(line[key] || '') !== String(origin[key] || ''),
      )
      if (line.isFree && !origin.isFree) change = 'free'
      else if (amount !== previousAmount || changedText) change = 'changed'
      else change = 'same'
    }
    return {
      key: line.id || `new_${line.name}`,
      name: line.name,
      change,
      currentLineId: line.id || '',
      previousLineId: origin ? origin.id : '',
      currentAmount: amount,
      previousAmount,
      currentAmountText: money(amount),
      previousAmountText: origin ? money(previousAmount) : '—',
      isDismantleFee: !!line.isDismantleFee,
    }
  })
  previous.forEach((line) => {
    if (usedPrevious.has(line.id)) return
    rows.push({
      key: `removed_${line.id}`,
      name: line.name,
      change: 'removed',
      currentLineId: '',
      previousLineId: line.id || '',
      currentAmount: 0,
      previousAmount: Number(line.amount) || 0,
      currentAmountText: '—',
      previousAmountText: money(line.amount),
      isDismantleFee: !!line.isDismantleFee,
    })
  })
  const count = (type) => rows.filter((row) => row.change === type).length
  return {
    added: count('added'),
    changed: count('changed'),
    removed: count('removed'),
    free: count('free'),
    rows,
    previousTotal: previous.reduce((sum, line) => sum + (Number(line.amount) || 0), 0),
    currentTotal: current.reduce((sum, line) => sum + (Number(line.amount) || 0), 0),
  }
}

async function assertQuoteSourceIssues(orderId, lines) {
  const ids = [
    ...new Set(ensureArray(lines).map((line) => String(line.sourceIssueId || '').trim()).filter(Boolean)),
  ]
  if (!ids.length) return
  const sources = await prisma.repairIssue.findMany({
    where: { id: { in: ids }, orderId },
    select: { id: true },
  })
  if (sources.length !== ids.length) fail('检测发现来源不存在', 400)
}

function nextQuoteVersionNo(existing, kind) {
  const codePrefix = kind === REPAIR_QUOTE_KIND.ADDON ? 'S' : 'V'
  return ensureArray(existing).reduce((max, quote) => {
    const matched = /^[VS](\d+)$/.exec(quote.code || '')
    if (!matched || !String(quote.code || '').startsWith(codePrefix)) return max
    return Math.max(max, quote.versionNo || 0, Number(matched[1]))
  }, 0) + 1
}

function buildQuoteLineData(line, { orderId, albumId, issueId }, index) {
  const plan = String(line.plan || '').trim()
  const isFree = line.isFree === true
  const isDismantleFee = line.isDismantleFee === true
  const laborFee = isFree ? 0 : Number(line.laborFee) || 0
  const partFee = isFree ? 0 : Number(line.partFee) || 0
  const pricedByPlan = plan === '换配件' || plan === '修复'
  const hasSplitFees = line.partFee !== undefined || line.laborFee !== undefined
  const defaultLineType = plan === '换配件'
    ? REPAIR_QUOTE_LINE_TYPE.PART
    : plan === '修复'
      ? REPAIR_QUOTE_LINE_TYPE.LABOR
      : REPAIR_QUOTE_LINE_TYPE.REPAIR
  const lineType = isDismantleFee
    ? REPAIR_QUOTE_LINE_TYPE.FEE
    : normalizeQuoteLineType(line.lineType, defaultLineType)
  const sourceIssueId = String(line.sourceIssueId || '').trim()
  const partType = REPAIR_QUOTE_PART_TYPE_OPTIONS.includes(String(line.partType || '').trim())
    ? String(line.partType).trim()
    : ''
  // v4 三档价格：fixed 定值 / range 区间 / tbd 待拆检
  const priceMode = ['fixed', 'range', 'tbd'].includes(String(line.priceMode || '').trim())
    ? String(line.priceMode).trim()
    : 'fixed'
  const rawAmount = isFree ? 0 : pricedByPlan && hasSplitFees ? laborFee + partFee : Number(line.amount) || 0
  const amount = priceMode === 'tbd' ? 0 : rawAmount
  const amountMax = priceMode === 'range' ? Math.max(amount, Number(line.amountMax) || 0) : 0
  return {
    id: genId('rl'),
    orderId,
    albumId,
    // 整单报价（issueId 为空）时，行归属回退到来源检测项，保证确认后施工项仍带问题归属
    issueId: issueId || sourceIssueId || null,
    sourceIssueId,
    name: String(line.name || '').trim() || '未命名项目',
    note: line.note || '',
    amount,
    priceMode,
    amountMax,
    priceNote: optionalText(line.priceNote, '价格说明', 200),
    plan,
    partBrand: String(line.partBrand || '').trim(),
    partType,
    partFee,
    laborFee,
    lineType,
    isDismantleFee,
    isFree,
    createsWork: !isDismantleFee && lineType !== REPAIR_QUOTE_LINE_TYPE.FEE && line.createsWork !== false,
    businessType: normalizeBusinessType(line.businessType),
    originLineId: String(line.originLineId || '').trim(),
    sortOrder: index + 1,
  }
}

async function createQuote(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const kind = input.kind || REPAIR_QUOTE_KIND.FORMAL
  const issueId = String(input.issueId || '').trim()
  let changeReason = ''
  let changeEvidence = []
  if (kind === REPAIR_QUOTE_KIND.ADDON) {
    const state = stateObject(order.initialStateJson)
    if (stateObject(state.feasibility).decision === REPAIR_FEASIBILITY_DECISION.RESTORE) {
      fail('车辆已转入复原，不能开增项', 409)
    }
    const base = await prisma.repairQuote.findFirst({
      where: {
        orderId: order.id,
        kind: REPAIR_QUOTE_KIND.FORMAL,
        status: REPAIR_QUOTE_STATUS.CONFIRMED,
      },
      select: { id: true },
    })
    if (!base) fail('请先完成基础报价确认', 409)
    if (!ensureArray(input.lines).length) fail('请填写增项内容')
    // v4 变更单：必须选原因并附证据，车主会看到「第 N 次改价」。
    changeReason = String(input.changeReason || '').trim()
    if (!REPAIR_CHANGE_REASONS.includes(changeReason)) fail('请选择变更原因')
    changeEvidence = ensureArray(input.changeEvidence).map((url) =>
      persistedImageUrl(url, '变更证据照片'),
    )
    if (!changeEvidence.length) fail('请附变更证据照片')
  }
  // 允许无关联问题：常规保养没有检测异常时也可直接开报价
  if (issueId) {
    const issue = await prisma.repairIssue.findFirst({ where: { id: issueId, orderId: order.id } })
    if (!issue) fail('关联问题不存在', 404)
  }
  const issueKey = issueId || null
  // v4：一台车整单报价最多两次（进店初报 + 拆检后精确报价），之后只能开变更单。
  if (kind === REPAIR_QUOTE_KIND.FORMAL && !issueKey) {
    const roundCount = await prisma.repairQuote.count({
      where: {
        orderId: order.id,
        issueId: null,
        kind: REPAIR_QUOTE_KIND.FORMAL,
        status: { not: REPAIR_QUOTE_STATUS.CANCELLED },
      },
    })
    if (roundCount >= 2) fail('一台车最多两次报价，之后请开变更单', 409, 40908)
  }
  const lines = ensureArray(input.lines)
  await assertQuoteSourceIssues(order.id, lines)

  // 重新报价：未改动的来源行继承原决定（已同意保持已同意），改动/新增行重置为待确认
  const originIds = [
    ...new Set(lines.map((l) => String(l.originLineId || '').trim()).filter(Boolean)),
  ]
  const originLines = originIds.length
    ? await prisma.repairQuoteLine.findMany({ where: { id: { in: originIds }, orderId: order.id } })
    : []
  const originById = new Map(originLines.map((l) => [l.id, l]))

  const existing = await prisma.repairQuote.findMany({
    where: { orderId: order.id, issueId: issueKey },
    select: { id: true, code: true, sortOrder: true, versionNo: true, status: true },
  })
  const code = input.code || nextQuoteCode(existing.map((q) => q.code), kind)
  const sortOrder = existing.reduce((m, q) => Math.max(m, q.sortOrder || 0), 0) + 1
  const versionNo = nextQuoteVersionNo(existing, kind)
  const baseVersionId = String(input.baseVersionId || '').trim()
  if (baseVersionId && !existing.some((q) => q.id === baseVersionId)) {
    fail('基础报价版本不存在', 400)
  }
  const stage = normalizeQuoteStage(
    input.stage,
    kind === REPAIR_QUOTE_KIND.ADDON ? REPAIR_QUOTE_STAGE.ADDON : REPAIR_QUOTE_STAGE.PREQUOTE,
  )

  return prisma.$transaction(async (tx) => {
    const quote = await tx.repairQuote.create({
      data: {
        id: genId('rq'),
        orderId: order.id,
        albumId,
        issueId: issueKey,
        code,
        versionNo,
        stage,
        baseVersionId,
        kind,
        status: REPAIR_QUOTE_STATUS.DRAFT,
        processingFee: normalizeProcessingFee(input.processingFee),
        scopeText: input.scopeText || '',
        boundaryText: input.boundaryText || '',
        discovery: input.discovery || '',
        impact: input.impact || '',
        confirmCopy: input.confirmCopy || '',
        sortOrder,
        lines: {
          create: lines.map((line, index) => {
            const data = buildQuoteLineData(
              line,
              { orderId: order.id, albumId, issueId: issueKey },
              index,
            )
            // 重新报价：未改动的来源行继承原决定，改动/新增行重置为待确认
            const origin = originById.get(String(line.originLineId || '').trim())
            if (origin && origin.decision !== REPAIR_LINE_DECISION.PENDING && isSameQuoteLine(data, origin)) {
              data.decision = origin.decision
              data.decidedAt = origin.decidedAt
              data.decidedBy = origin.decidedBy
              data.decisionNote = origin.decisionNote || ''
            }
            return data
          }),
        },
      },
      include: { lines: true },
    })
    if (kind === REPAIR_QUOTE_KIND.ADDON) {
      const row = await tx.repairOrder.findUnique({ where: { id: order.id } })
      const state = stateObject(row && row.initialStateJson)
      const changeOrders = stateObject(state.changeOrders)
      const changeNo = await tx.repairQuote.count({
        where: { orderId: order.id, status: { not: REPAIR_QUOTE_STATUS.CANCELLED } },
      })
      const nextState = {
        ...state,
        changeOrders: {
          ...changeOrders,
          [quote.id]: {
            reason: changeReason,
            photos: changeEvidence,
            changeNo,
            createdAt: new Date().toISOString(),
          },
        },
        priceChangeCount: Math.max(Number(state.priceChangeCount) || 0, changeNo),
      }
      const result = await tx.repairOrder.updateMany({
        where: { id: order.id, updatedAt: row.updatedAt },
        data: { initialStateJson: stripMediaAccessQueryDeep(nextState) },
      })
      if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    }
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      issueId: issueKey,
      kind: 'quote_issued',
      title: `新建报价 ${code}`,
      text: `${QUOTE_KIND_LABEL[kind] || kind} · ${quote.lines.length} 项`,
      ...actorOf(opts),
    })
    return quote
  })
}

async function assertQuoteCurrent(db, orderId, quote) {
  if (quote.status === REPAIR_QUOTE_STATUS.CANCELLED) {
    fail(`报价 ${quote.code} 已作废，仅可查看`, 409)
  }
  const newer = await db.repairQuote.findFirst({
    where: {
      orderId,
      issueId: quote.issueId,
      kind: quote.kind,
      sortOrder: { gt: quote.sortOrder },
      status: { in: [REPAIR_QUOTE_STATUS.ISSUED, REPAIR_QUOTE_STATUS.CONFIRMED] },
    },
    orderBy: { sortOrder: 'desc' },
    select: { code: true },
  })
  if (newer) fail(`报价 ${quote.code} 已被 ${newer.code} 替换，仅可查看`, 409)
}

async function updateQuoteDraft(albumId, quoteId, patch, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const quote = await prisma.repairQuote.findFirst({ where: { id: quoteId, orderId: order.id } })
  if (!quote) fail('报价不存在', 404)
  await assertQuoteCurrent(prisma, order.id, quote)
  if (quote.status !== REPAIR_QUOTE_STATUS.DRAFT) fail('仅草稿可修改', 400)
  const data = {}
  for (const k of ['scopeText', 'boundaryText', 'discovery', 'impact', 'confirmCopy']) {
    if (patch[k] !== undefined) data[k] = patch[k]
  }
  if (patch.stage !== undefined) data.stage = normalizeQuoteStage(patch.stage, quote.stage)
  if (patch.processingFee !== undefined) {
    data.processingFee = normalizeProcessingFee(patch.processingFee, quote.processingFee || 0)
  }
  // 行整体替换（草稿态）
  if (Array.isArray(patch.lines)) {
    await assertQuoteSourceIssues(order.id, patch.lines)
    return prisma.$transaction(async (tx) => {
      await tx.repairQuoteLine.deleteMany({ where: { quoteId: quote.id } })
      await tx.repairQuote.update({
        where: { id: quote.id },
        data: {
          ...data,
          lines: {
            create: patch.lines.map((line, index) =>
              buildQuoteLineData(
                line,
                { orderId: order.id, albumId, issueId: quote.issueId },
                index,
              ),
            ),
          },
        },
      })
      return tx.repairQuote.findUnique({ where: { id: quote.id }, include: { lines: true } })
    })
  }
  return prisma.repairQuote.update({ where: { id: quote.id }, data })
}

/** 单张报价发出的事务内逻辑：断言当前有效、作废旧版本、置为已发出并写事件。单条与批量共用。 */
async function issueOneQuote(tx, order, albumId, quote, opts = {}) {
  await assertQuoteCurrent(tx, order.id, quote)
  // 增项是独立增量单据，不替换历史增项；只有基础报价/授权报价才作废旧版本。
  const previousQuotes =
    quote.kind === REPAIR_QUOTE_KIND.ADDON
      ? []
      : await tx.repairQuote.findMany({
          where: {
            orderId: order.id,
            issueId: quote.issueId,
            kind: quote.kind,
            sortOrder: { lt: quote.sortOrder },
            status: { not: REPAIR_QUOTE_STATUS.CANCELLED },
          },
        })
  if (previousQuotes.length) {
    await tx.repairQuote.updateMany({
      where: { id: { in: previousQuotes.map((item) => item.id) } },
      data: { status: REPAIR_QUOTE_STATUS.CANCELLED },
    })
  }
  const updated = await tx.repairQuote.update({
    where: { id: quote.id },
    data: { status: REPAIR_QUOTE_STATUS.ISSUED, issuedAt: nowDate() },
  })
  const replacementNotes = []
  if (previousQuotes.length) {
    replacementNotes.push(`已替换并作废 ${previousQuotes.map((item) => item.code).join('、')}`)
  }
  await appendEvent(tx, {
    orderId: order.id,
    albumId,
    issueId: quote.issueId,
    kind: 'quote_issued',
    title: `报价 ${quote.code} 已发出`,
    text: `${quote.lines.length} 项 · 合计 ${money(
      quote.lines.reduce((s, l) => s + (Number(l.amount) || 0), 0),
    )}`,
    note: replacementNotes.join('；'),
    ...actorOf(opts),
  })
  return updated
}

async function sendQuote(albumId, quoteId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const quote = await prisma.repairQuote.findFirst({
    where: { id: quoteId, orderId: order.id },
    include: { lines: true },
  })
  if (!quote) fail('报价不存在', 404)
  if (quote.status !== REPAIR_QUOTE_STATUS.DRAFT) fail('仅草稿可发出', 400)
  if (!quote.lines.length) fail('报价为空，无法发出', 400)
  return prisma.$transaction((tx) => issueOneQuote(tx, order, albumId, quote, opts))
}

/**
 * 批量发出报价：逐张校验草稿与非空，合法的在同一事务内发出，
 * 不合法的跳过并返回原因。用于门店把「已报价未通知」的草稿一次性发给车主。
 */
async function sendQuotesBatch(albumId, quoteIds, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const ids = Array.from(new Set((quoteIds || []).filter(Boolean).map(String)))
  if (!ids.length) fail('请选择要发送的报价', 400)
  const quotes = await prisma.repairQuote.findMany({
    where: { id: { in: ids }, orderId: order.id },
    include: { lines: true },
  })
  const byId = Object.fromEntries(quotes.map((q) => [String(q.id), q]))
  const toSend = []
  const skipped = []
  for (const id of ids) {
    const q = byId[id]
    if (!q) {
      skipped.push({ id, reason: '报价不存在' })
      continue
    }
    if (q.status !== REPAIR_QUOTE_STATUS.DRAFT) {
      skipped.push({ id, code: q.code, reason: '非草稿，不可发出' })
      continue
    }
    if (!q.lines.length) {
      skipped.push({ id, code: q.code, reason: '报价为空' })
      continue
    }
    toSend.push(q)
  }
  if (!toSend.length) fail('没有可发出的报价', 400)
  const sent = await prisma.$transaction(async (tx) => {
    const out = []
    for (const q of toSend) {
      out.push(await issueOneQuote(tx, order, albumId, q, opts))
    }
    return out
  })
  return {
    sent: sent.map((q) => ({ id: q.id, code: q.code })),
    skipped,
  }
}

async function cancelQuote(albumId, quoteId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const quote = await prisma.repairQuote.findFirst({ where: { id: quoteId, orderId: order.id } })
  if (!quote) fail('报价不存在', 404)
  if (quote.status === REPAIR_QUOTE_STATUS.CONFIRMED) fail('已确认报价不可作废', 400)
  return prisma.$transaction(async (tx) => {
    const updated = await tx.repairQuote.update({
      where: { id: quote.id },
      data: { status: REPAIR_QUOTE_STATUS.CANCELLED },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'quote_issued',
      title: `报价 ${quote.code} 已作废`,
      ...actorOf(opts),
    })
    return updated
  })
}

function decisionsToMap(decisions) {
  const map = {}
  ensureArray(decisions).forEach((d) => {
    if (d && d.lineId) map[String(d.lineId)] = d
  })
  return map
}

async function applyLineDecisions(tx, quote, decisionMap, channel, actorName) {
  const now = nowDate()
  const decidedBy = channel === 'owner' ? 'owner' : 'merchant_proxy'
  for (const line of quote.lines) {
    const d = decisionMap[line.id]
    if (!d) continue
    const decision = d.decision
    if (
      ![
        REPAIR_LINE_DECISION.PENDING,
        REPAIR_LINE_DECISION.AGREE,
        REPAIR_LINE_DECISION.DEFER,
        REPAIR_LINE_DECISION.REJECT,
      ].includes(decision)
    )
      continue
    await tx.repairQuoteLine.update({
      where: { id: line.id },
      data: {
        decision,
        decisionNote: d.note || '',
        decidedAt: decision === REPAIR_LINE_DECISION.PENDING ? null : now,
        decidedBy: decision === REPAIR_LINE_DECISION.PENDING ? '' : decidedBy,
      },
    })
  }
}

async function decideLines(albumId, quoteId, decisions, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const quote = await prisma.repairQuote.findFirst({
    where: { id: quoteId, orderId: order.id },
    include: { lines: true },
  })
  if (!quote) fail('报价不存在', 404)
  await assertQuoteCurrent(prisma, order.id, quote)
  if (quote.status !== REPAIR_QUOTE_STATUS.ISSUED) fail('仅已发出报价可逐行决定', 400)
  const decisionMap = decisionsToMap(decisions)
  return prisma.$transaction(async (tx) => {
    await applyLineDecisions(tx, quote, decisionMap, opts.channel, opts.actorName)
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'quote_confirmed',
      title: `报价 ${quote.code} 逐项决定`,
      text: `${Object.keys(decisionMap).length} 项已决定`,
      note: opts.channelNote || '',
      ...actorOf(opts),
    })
    return tx.repairQuote.findUnique({ where: { id: quote.id }, include: { lines: true } })
  })
}

/** 正式报价确认后结算诊断费去向：有可施工项则抵扣，全部不做则按约定收取。 */
async function settleDiagnosisFee(tx, orderId, quote, decidedLines, now) {
  const row = await tx.repairOrder.findUnique({ where: { id: orderId } })
  const state = stateObject(row && row.initialStateJson)
  const authorization = authorizationOfState(state)
  if (authorization.status !== REPAIR_AUTHORIZATION_STATUS.AUTHORIZED) return
  if (
    [REPAIR_DIAGNOSIS_FEE_STATE.WAIVED, REPAIR_DIAGNOSIS_FEE_STATE.CHARGEABLE].includes(
      authorization.feeState,
    )
  ) {
    return
  }
  const waived = shouldWaiveDismantleFee(decidedLines)
  const next = {
    ...authorization,
    feeState: waived ? REPAIR_DIAGNOSIS_FEE_STATE.WAIVED : REPAIR_DIAGNOSIS_FEE_STATE.CHARGEABLE,
    feeSettledAt: new Date(now).toISOString(),
    feeSettledByQuoteId: quote.id,
    feeSettledByQuoteCode: quote.code,
  }
  await tx.repairOrder.update({
    where: { id: orderId },
    data: { initialStateJson: stripMediaAccessQueryDeep({ ...state, diagnosisAuthorization: next }) },
  })
}

async function confirmQuote(albumId, quoteId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const quote = await prisma.repairQuote.findFirst({
    where: { id: quoteId, orderId: order.id },
    include: { lines: true },
  })
  if (!quote) fail('报价不存在', 404)
  await assertQuoteCurrent(prisma, order.id, quote)
  const isProxy = opts.channel === 'merchant_proxy'
  if (!isProxy && ![REPAIR_QUOTE_STATUS.ISSUED, REPAIR_QUOTE_STATUS.CONFIRMED].includes(quote.status))
    fail('仅当前已发出报价可确认', 400)
  if (
    isProxy &&
    ![REPAIR_QUOTE_STATUS.DRAFT, REPAIR_QUOTE_STATUS.ISSUED, REPAIR_QUOTE_STATUS.CONFIRMED].includes(
      quote.status,
    )
  )
    fail('仅当前有效报价可代确认', 400)
  if (opts.channel === 'owner' && opts.entrustConfirmed !== true) {
    fail('请先勾选维修委托书', 400)
  }
  // 店员代确认属于线下授权：必须上传纸质委托书存证。
  const proxyPaperUrl = isProxy ? persistedImageUrl(opts.paperUrl, '纸质委托书照片') : ''

  const decisionMap = decisionsToMap(opts.decisions)
  // 代确认即代表车主确认本单全部项目；未显式传逐项决定时默认全部同意。
  if (isProxy && !Object.keys(decisionMap).length) {
    quote.lines.forEach((line) => {
      decisionMap[line.id] = { decision: REPAIR_LINE_DECISION.AGREE }
    })
  }
  const now = nowDate()
  const decidedBy = opts.channel === 'owner' ? 'owner' : 'merchant_proxy'
  const alreadyConfirmed = quote.status === REPAIR_QUOTE_STATUS.CONFIRMED

  return prisma.$transaction(async (tx) => {
    if (Object.keys(decisionMap).length) {
      await applyLineDecisions(tx, quote, decisionMap, opts.channel, opts.actorName)
    }
    const decidedLines = await tx.repairQuoteLine.findMany({ where: { quoteId: quote.id } })
    if (shouldWaiveDismantleFee(decidedLines)) {
      await tx.repairQuoteLine.updateMany({
        where: { quoteId: quote.id, isDismantleFee: true },
        data: {
          amount: 0,
          partFee: 0,
          laborFee: 0,
          isFree: true,
          decision: REPAIR_LINE_DECISION.AGREE,
          decidedAt: now,
          decidedBy,
        },
      })
    }
    // 代确认直接确认草稿时，按「发出新版本」的规则作废旧版本，避免两张报价同时有效。
    if (isProxy && quote.status === REPAIR_QUOTE_STATUS.DRAFT) {
      await tx.repairQuote.updateMany({
        where: {
          orderId: order.id,
          issueId: quote.issueId,
          kind: quote.kind,
          sortOrder: { lt: quote.sortOrder },
          status: { not: REPAIR_QUOTE_STATUS.CANCELLED },
        },
        data: { status: REPAIR_QUOTE_STATUS.CANCELLED },
      })
    }
    const quoteUpdate = {
      status: REPAIR_QUOTE_STATUS.CONFIRMED,
      channelNote: opts.channelNote || quote.channelNote || '',
      issuedAt: quote.issuedAt || now,
    }
    // 已确认版本再次确认（增量补施工项）不覆盖原确认时间/确认方
    if (!alreadyConfirmed) {
      quoteUpdate.confirmedAt = now
      quoteUpdate.confirmedBy = decidedBy
    }
    if (opts.entrustConfirmed) {
      quoteUpdate.entrustConfirmed = true
      if (!quote.entrustConfirmed) quoteUpdate.entrustConfirmedAt = now
    }
    const refreshed = await tx.repairQuote.update({
      where: { id: quote.id },
      data: quoteUpdate,
      include: { lines: true },
    })

    // 店员代确认：把纸质委托书与本单授权金额记在工单状态里，供 S3 授权卡回显。
    if (isProxy) {
      const orderRow = await tx.repairOrder.findUnique({ where: { id: order.id } })
      const state = stateObject(orderRow && orderRow.initialStateJson)
      const authorization = authorizationOfState(state)
      const diagnosisDeduct =
        authorization.status === REPAIR_AUTHORIZATION_STATUS.AUTHORIZED &&
        authorization.feeState !== REPAIR_DIAGNOSIS_FEE_STATE.CHARGEABLE
          ? Number(authorization.feeAmount) || 0
          : 0
      const processingFee = Number(refreshed.processingFee) || 0
      const amountOf = (line) =>
        line.isFree || line.priceMode === 'tbd' ? 0 : Number(line.amount) || 0
      const upperOf = (line) =>
        line.isFree || line.priceMode === 'tbd'
          ? 0
          : Math.max(Number(line.amount) || 0, Number(line.amountMax) || 0)
      const next = {
        quoteId: quote.id,
        quoteCode: quote.code,
        channel: 'merchant_proxy',
        paperUrl: proxyPaperUrl,
        authorizedAt: now,
        authorizedBy: String(opts.actorName || '').trim(),
        amount: Math.max(0, refreshed.lines.reduce((s, l) => s + amountOf(l), 0) + processingFee - diagnosisDeduct),
        upper: Math.max(0, refreshed.lines.reduce((s, l) => s + upperOf(l), 0) + processingFee - diagnosisDeduct),
      }
      const result = await tx.repairOrder.updateMany({
        where: { id: order.id, updatedAt: orderRow.updatedAt },
        data: { initialStateJson: stripMediaAccessQueryDeep({ ...state, quoteAuthorization: next }) },
      })
      if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    }

    if (quote.kind === REPAIR_QUOTE_KIND.FORMAL) {
      await settleDiagnosisFee(tx, order.id, quote, decidedLines, now)
    }

    // 重新报价按来源行处理：未修改行沿用原施工项；已修改行未开工则原地更新，
    // 已开工或已完工则在原施工项下追加子施工项，不依赖名称匹配。
    const originIds = [...new Set(refreshed.lines.map((l) => l.originLineId).filter(Boolean))]
    const originLines = originIds.length
      ? await tx.repairQuoteLine.findMany({ where: { id: { in: originIds } } })
      : []
    const originById = new Map(originLines.map((line) => [line.id, line]))
    // 重新报价只处理同一单据链路的施工项：基础报价不碰增项施工项，增项互不影响。
    const scopeLineIds = new Set([...refreshed.lines.map((l) => l.id), ...originIds])
    if (quote.kind === REPAIR_QUOTE_KIND.FORMAL) {
      const formalQuotes = await tx.repairQuote.findMany({
        where: { orderId: order.id, kind: REPAIR_QUOTE_KIND.FORMAL },
        select: { id: true },
      })
      const formalLines = await tx.repairQuoteLine.findMany({
        where: { quoteId: { in: formalQuotes.map((item) => item.id) } },
        select: { id: true },
      })
      formalLines.forEach((line) => scopeLineIds.add(line.id))
    }
    const existingWorks = await tx.repairWork.findMany({
      where: { orderId: order.id, quoteLineId: { in: [...scopeLineIds] } },
    })
    const workById = new Map(existingWorks.map((w) => [w.id, w]))
    const allWorks = await tx.repairWork.findMany({
      where: { orderId: order.id },
      select: { sortOrder: true },
    })
    const maxSort = allWorks.reduce((m, w) => Math.max(m, w.sortOrder || 0), 0)
    let sortCursor = maxSort
    const createdWorks = []
    const addedChildren = []
    const boundWorkIds = new Set()
    const bindLine = async (lineId, workId) => {
      await tx.repairQuoteLine.update({ where: { id: lineId }, data: { workId } })
      boundWorkIds.add(workId)
    }
    const createWork = async (line, extra = {}) => {
      sortCursor += 1
      return tx.repairWork.create({
        data: {
          id: genId('rwk'),
          orderId: order.id,
          albumId,
          issueId: line.issueId || null,
          quoteLineId: line.id,
          name: line.name,
          amount: Number(line.amount) || 0,
          status: REPAIR_WORK_STATUS.PENDING,
          authNote: opts.authNote || '',
          sortOrder: sortCursor,
          ...extra,
        },
      })
    }
    for (const line of refreshed.lines) {
      if (line.decision !== REPAIR_LINE_DECISION.AGREE || !line.createsWork) continue
      if (line.workId) {
        boundWorkIds.add(line.workId)
        continue
      }
      const origin = originById.get(line.originLineId)
      const validOrigin =
        origin && origin.orderId === order.id && origin.issueId === line.issueId ? origin : null
      const originWork =
        validOrigin && validOrigin.workId ? workById.get(validOrigin.workId) : null
      if (!originWork || originWork.status === REPAIR_WORK_STATUS.CANCELLED) {
        const work = await createWork(line)
        createdWorks.push(work)
        await bindLine(line.id, work.id)
        continue
      }
      if (isSameQuoteLine(line, validOrigin)) {
        await bindLine(line.id, originWork.id)
        continue
      }
      if (originWork.status === REPAIR_WORK_STATUS.PENDING) {
        await tx.repairWork.update({
          where: { id: originWork.id },
          data: {
            name: line.name,
            amount: Number(line.amount) || 0,
            quoteLineId: line.id,
          },
        })
        await bindLine(line.id, originWork.id)
        continue
      }
      const child = await createWork(line, { parentWorkId: originWork.id })
      createdWorks.push(child)
      addedChildren.push(child)
      await bindLine(line.id, child.id)
    }

    // 新版未承接且尚未开工的施工准备失效；施工中/返工中/已完工记录一律保留。
    for (const work of existingWorks) {
      if (work.status !== REPAIR_WORK_STATUS.PENDING) continue
      if (boundWorkIds.has(work.id)) continue
      await tx.repairWork.update({
        where: { id: work.id },
        data: { status: REPAIR_WORK_STATUS.CANCELLED },
      })
    }

    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'quote_confirmed',
      title: `报价 ${quote.code} 已确认`,
      text: `生成 ${createdWorks.length} 个施工项${
        addedChildren.length ? `（其中 ${addedChildren.length} 个为重新报价追加）` : ''
      }`,
      note: opts.channelNote || '',
      ...actorOf(opts),
    })
    return refreshed
  })
}

/* ----------------------------- 车主：报价确认 ----------------------------- */

function quoteTotalsOf(quote, authorization) {
  const subtotal = ensureArray(quote.lines).reduce(
    (sum, line) => sum + (line.isFree ? 0 : Number(line.amount) || 0),
    0,
  )
  const processingFee = Number(quote.processingFee) || 0
  const isAddon = quote.kind === REPAIR_QUOTE_KIND.ADDON
  const diagnosisFee =
    !isAddon && authorization.status === REPAIR_AUTHORIZATION_STATUS.AUTHORIZED
      ? Number(authorization.feeAmount) || 0
      : 0
  const diagnosisDeduct =
    !isAddon &&
    authorization.status === REPAIR_AUTHORIZATION_STATUS.AUTHORIZED &&
    authorization.feeState !== REPAIR_DIAGNOSIS_FEE_STATE.CHARGEABLE
      ? diagnosisFee
      : 0
  return {
    subtotal,
    processingFee,
    diagnosisFee,
    diagnosisDeduct,
    total: subtotal + processingFee - diagnosisDeduct,
  }
}

/** 单行确定金额：免费 / 待拆检计 0，区间取下限。 */
function lineConfirmAmount(line) {
  if (line.isFree || line.priceMode === 'tbd') return 0
  return Number(line.amount) || 0
}

/** 单行上限金额：区间取上限，其余同确定金额。 */
function lineUpperAmount(line) {
  if (line.isFree || line.priceMode === 'tbd') return 0
  if (line.priceMode === 'range') return Math.max(Number(line.amount) || 0, Number(line.amountMax) || 0)
  return Number(line.amount) || 0
}

/** 车主端报价汇总：在 quoteTotalsOf 基础上补「确定金额」与「上限」两套口径。 */
function ownerQuoteTotals(quote, authorization) {
  const base = quoteTotalsOf(quote, authorization)
  const lines = ensureArray(quote && quote.lines)
  const confirmSubtotal = lines.reduce((sum, line) => sum + lineConfirmAmount(line), 0)
  const upperSubtotal = lines.reduce((sum, line) => sum + lineUpperAmount(line), 0)
  const confirmTotal = confirmSubtotal + base.processingFee - base.diagnosisDeduct
  const upperTotal = upperSubtotal + base.processingFee - base.diagnosisDeduct
  return {
    ...base,
    confirmSubtotal,
    confirmSubtotalText: money(confirmSubtotal),
    upperSubtotal,
    upperSubtotalText: money(upperSubtotal),
    confirmTotal,
    confirmTotalText: money(confirmTotal),
    upperTotal,
    upperTotalText: money(upperTotal),
  }
}

/** 车主端报价行展示：三档价格标签（定值 / 区间 / 待拆检）与金额文案。 */
function ownerQuoteLineOf(line) {
  const mode = ['fixed', 'range', 'tbd'].includes(line.priceMode) ? line.priceMode : 'fixed'
  const amount = Number(line.amount) || 0
  const amountMax = Number(line.amountMax) || 0
  const isFree = !!line.isFree
  let priceLabel
  let amountText
  if (isFree) {
    priceLabel = '免费'
    amountText = '¥0'
  } else if (mode === 'tbd') {
    priceLabel = '待拆检'
    amountText = '待定价'
  } else if (mode === 'range') {
    priceLabel = '区间'
    const lower = amount
    const upper = Math.max(amount, amountMax)
    amountText = lower === upper ? money(lower) : `${money(lower)}–${money(upper)}`
  } else {
    priceLabel = '定值'
    amountText = money(amount)
  }
  const upperAmount = lineUpperAmount(line)
  return {
    id: line.id,
    name: line.name,
    amount,
    amountText,
    amountMax: upperAmount,
    amountMaxText: money(upperAmount),
    priceMode: mode,
    priceLabel,
    partType: line.partType || '',
    partBrand: line.partBrand || '',
    partFee: Number(line.partFee) || 0,
    partFeeText: money(line.partFee),
    laborFee: Number(line.laborFee) || 0,
    laborFeeText: money(line.laborFee),
    isFree,
    decision: line.decision,
    decisionLabel: LINE_DECISION_LABEL[line.decision] || line.decision,
  }
}

/** 车主端优先展示待确认的增项报价，否则展示正式报价（整单一张）。 */
async function ownerVisibleQuoteOf(orderId) {
  const addon = await prisma.repairQuote.findFirst({
    where: {
      orderId,
      kind: REPAIR_QUOTE_KIND.ADDON,
      status: REPAIR_QUOTE_STATUS.ISSUED,
    },
    orderBy: { sortOrder: 'desc' },
    include: { lines: { orderBy: { sortOrder: 'asc' } } },
  })
  if (addon) return addon
  return prisma.repairQuote.findFirst({
    where: {
      orderId,
      kind: REPAIR_QUOTE_KIND.FORMAL,
      status: { in: [REPAIR_QUOTE_STATUS.ISSUED, REPAIR_QUOTE_STATUS.CONFIRMED] },
    },
    orderBy: { sortOrder: 'desc' },
    include: { lines: { orderBy: { sortOrder: 'asc' } } },
  })
}

async function getOwnerRepairView(albumId, userId) {
  const album = await loadAlbum(albumId)
  await assertAlbumOwner(album, userId)
  const view = await getRepairView(albumId, { skipMerchantAccess: true })
  const ownerUser = await prisma.user
    .findUnique({ where: { id: userId }, select: { nickname: true, phone: true } })
    .catch(() => null)
  const state = stateObject(view.order.initialState)
  const auth = authorizationOfState(state)
  const works = ensureArray(view.work).filter((work) => !work.isVirtual)
  const doneWorks = works.filter((work) => work.status === REPAIR_WORK_STATUS.DONE)
  const activeWorks = works.filter(
    (work) =>
      work.status !== REPAIR_WORK_STATUS.CANCELLED && work.status !== REPAIR_WORK_STATUS.REJECTED,
  )
  const delivery = view.delivery || {}
  const settlement = view.settlement || {}
  const restoreBranch = (view.feasibility || {}).decision === REPAIR_FEASIBILITY_DECISION.RESTORE
  const delivered = view.order.status === REPAIR_ORDER_STATUS.DELIVERED || !!view.order.deliveredAt
  const pendingQuote = await ownerVisibleQuoteOf(view.order.id)
  const quotePending =
    pendingQuote &&
    pendingQuote.status === REPAIR_QUOTE_STATUS.ISSUED &&
    pendingQuote.kind !== REPAIR_QUOTE_KIND.AUTHORIZATION
  const formalPending = quotePending && pendingQuote.kind !== REPAIR_QUOTE_KIND.ADDON
  const intakeState = stateObject(state.intake)
  const intakeDone = !!intakeState.completedAt
  const photosState = stateObject(state.photos)
  const intake = intakeDone
    ? {
        photos: {
          exterior: ensureArray(photosState.exterior)
            .slice(0, 4)
            .map((item) => persistedImageUrl(item, '外观照片')),
          dashboard: ensureArray(photosState.dashboard).map((item) =>
            persistedImageUrl(item, '仪表盘照片'),
          ),
        },
        mileageKm: view.order.mileage || 0,
        fuelLevel: intakeState.fuelLevel || '',
        exteriorNote: intakeState.exteriorNote || '',
        belongings: ensureArray(intakeState.belongings),
        completedAt: intakeState.completedAt || '',
      }
    : null
  const scopeAuth = stateObject(state.ownerRepairAuthorization)
  const scopeAuthConfirmed = !!scopeAuth.confirmedAt
  const scopeAuthLines = stateObject(scopeAuth.lines)
  const scopeAuthValidTo =
    scopeAuth.validTo ||
    (pendingQuote && pendingQuote.issuedAt
      ? new Date(
          new Date(pendingQuote.issuedAt).getTime() + OWNER_SCOPE_AUTH_DAYS * 24 * 60 * 60 * 1000,
        ).toISOString()
      : '')
  const pendingQuoteDetail = quotePending
    ? (() => {
        const totals = ownerQuoteTotals(pendingQuote, auth)
        const changeOrder = stateObject(stateObject(state.changeOrders)[pendingQuote.id])
        return {
          id: pendingQuote.id,
          code: pendingQuote.code,
          kind: pendingQuote.kind,
          kindLabel: pendingQuote.kind === REPAIR_QUOTE_KIND.ADDON ? '增项报价' : '维修报价',
          isAddon: pendingQuote.kind === REPAIR_QUOTE_KIND.ADDON,
          issuedAt: pendingQuote.issuedAt || '',
          changeNo: Number(changeOrder.changeNo) || 0,
          changeReason: changeOrder.reason || '',
          changeEvidence: ensureArray(changeOrder.photos),
          confirmTotalText: totals.confirmTotalText,
          upperTotalText: totals.upperTotalText,
          lines: pendingQuote.lines.map(ownerQuoteLineOf),
          // 维修范围授权（原型 O0）：确认前停在 O0，确认后才进 O1。
          authorization: {
            confirmed: scopeAuthConfirmed,
            confirmedAt: scopeAuth.confirmedAt || '',
            validFrom: scopeAuth.validFrom || pendingQuote.issuedAt || '',
            validTo: scopeAuthValidTo,
            days: OWNER_SCOPE_AUTH_DAYS,
            lines: pendingQuote.lines.map((line) => ({
              lineId: line.id,
              authorized: scopeAuthConfirmed
                ? scopeAuthLines[line.id] !== false
                : line.priceMode !== 'tbd', // 待拆检默认不授权（原型“拆开才知道，先不授权”）
            })),
          },
        }
      })()
    : null
  const inspectionDeclared = !!(view.finalInspection && view.finalInspection.declared)
  const paid = !!settlement.paidAt
  // settlement.amounts 始终被构造（未结算时为全 ¥0），不能作为“已结算”依据；
  // 以“已收款或有完工项”为准，避免把报价阶段误判成结算屏。
  const hasSettlement =
    paid || ensureArray(settlement.completedLines).length > 0
  const canSign =
    !delivered &&
    !delivery.ownerSignedAt &&
    (restoreBranch ? !!view.restoration.completedAt : inspectionDeclared && paid)
  const hasActiveWork = activeWorks.length > 0
  const hasConfirmedQuote = ensureArray(view.quotes).some(
    (quote) =>
      quote.kind === REPAIR_QUOTE_KIND.FORMAL &&
      quote.status === REPAIR_QUOTE_STATUS.CONFIRMED,
  )
  // 正式报价已发出但车主还没做“维修范围授权”时，停在 O0 授权卡（原型 O0 → O1 两步）。
  const scopeAuthPending = formalPending && !scopeAuthConfirmed
  // 屏序严格按 v4：交车 O5 → 已收款 O4 → 竣工检验 O3 → 待范围授权 O0 → 待确认报价 O1 → 施工 O2 → 接车 O0。
  let screen = 'o0'
  if (delivered || delivery.ownerSignedAt) screen = 'o5'
  else if (paid) screen = 'o4'
  else if (inspectionDeclared) screen = 'o3'
  else if (scopeAuthPending) screen = 'o0'
  else if (formalPending) screen = 'o1'
  else if (hasActiveWork || hasConfirmedQuote) screen = 'o2'
  else screen = 'o0'
  const progress = [
    { key: 'intake', label: '接车', done: intakeDone },
    { key: 'quote', label: '报价确认', done: hasConfirmedQuote },
    {
      key: 'work',
      label: restoreBranch ? '复原' : '施工',
      done: restoreBranch
        ? !!view.restoration.completedAt
        : !!works.length && doneWorks.length === works.length,
    },
    {
      key: 'completion',
      label: '竣工检验',
      done: restoreBranch ? !!view.restoration.completedAt : inspectionDeclared,
    },
    {
      key: 'settlement',
      label: '结算',
      done: restoreBranch ? !!view.restoration.completedAt : paid,
    },
    { key: 'delivery', label: '交车', done: delivered },
  ]
  return {
    status: 'ok',
    album: {
      albumId,
      plate: (view.album && view.album.plate) || '',
      modelLine: (view.album && view.album.modelLine) || '',
      storeName: (view.album && view.album.storeName) || '',
      owner: (view.album && view.album.owner) || '',
      ownerName: (ownerUser && ownerUser.nickname) || '',
      ownerPhone: (ownerUser && ownerUser.phone) || (view.album && view.album.owner) || '',
    },
    order: {
      status: view.order.status,
      deliveredAt: view.order.deliveredAt,
    },
    progress,
    screen,
    intake,
    canSign,
    hasSettlement,
    quotePending: quotePending
      ? {
          code: pendingQuote.code,
          kind: pendingQuote.kind,
          kindLabel: pendingQuote.kind === REPAIR_QUOTE_KIND.ADDON ? '增项报价' : '维修报价',
        }
      : null,
    pendingQuote: pendingQuoteDetail,
    work: {
      total: activeWorks.length,
      done: doneWorks.length,
      items: activeWorks.map((work) => ({
        name: work.name,
        amountText: work.amountText || money(work.amount),
        partType: work.partType || '',
        status: work.status,
        statusLabel: WORK_STATUS_LABEL[work.status] || work.status,
        assignee: work.assignee || '',
        stall: work.stall || '',
      })),
    },
    finalInspection: {
      declared: !!(view.finalInspection && view.finalInspection.declared),
      checks: stateObject(view.finalInspection && view.finalInspection.checks),
      roadTest: stateObject(view.finalInspection && view.finalInspection.roadTest),
      inspector: (view.finalInspection && view.finalInspection.inspector) || '',
      inspectedAt: (view.finalInspection && view.finalInspection.inspectedAt) || '',
      certificateIssued: !!(view.finalInspection && view.finalInspection.certificateIssued),
      certificateNo: (view.finalInspection && view.finalInspection.certificateNo) || '',
    },
    certificate: view.certificate
      ? {
          no: view.certificate.no,
          issuedAt: view.certificate.issuedAt,
          issuedBy: view.certificate.issuedBy,
          inspector: view.certificate.issuedBy,
          checks: stateObject(view.certificate.checks),
          roadTest: stateObject(view.certificate.roadTest),
          roadTestDistance: view.certificate.roadTestDistance || 0,
        }
      : null,
    settlement: {
      amounts: settlement.amounts || {},
      completedLines: ensureArray(settlement.completedLines),
      unperformed: ensureArray(settlement.unperformed),
      paidAt: settlement.paidAt || '',
      invoiceNo: settlement.invoiceNo || '',
      restoreBranch,
    },
    delivery: {
      delivered,
      signedAt: delivery.signedAt || '',
      deliveredAt: delivery.deliveredAt || view.order.deliveredAt || '',
      warrantyCard: stateObject(delivery.warrantyCard),
      followUp: stateObject(delivery.followUp),
      ownerSignedAt: delivery.ownerSignedAt || '',
      ownerSignature: delivery.ownerSignature || '',
      acceptance: stateObject(delivery.acceptance),
    },
  }
}

async function signOwnerDelivery(albumId, userId, input = {}, opts = {}) {
  const album = await loadAlbum(albumId)
  await assertAlbumOwner(album, userId)
  const view = await getRepairView(albumId, { skipMerchantAccess: true })
  if (view.order.status === REPAIR_ORDER_STATUS.DELIVERED || view.order.deliveredAt) {
    fail('已完成交车', 409)
  }
  const restoreBranch = (view.feasibility || {}).decision === REPAIR_FEASIBILITY_DECISION.RESTORE
  if (restoreBranch) {
    if (!view.restoration.completedAt) fail('复原完成后才能签字验收', 409)
  } else {
    if (!view.finalInspection || !view.finalInspection.declared) {
      fail('门店尚未完成竣工检验与合格证声明', 409)
    }
    if (!view.settlement.paidAt) fail('门店尚未确认收款', 409)
  }
  const signature = String(input.signature || '').trim()
  if (!signature) fail('请完成签字', 400)
  if (signature.length > 500) fail('签字地址过长', 400)
  const now = completionTime(opts)
  return prisma.$transaction(async (tx) => {
    const row = await tx.repairOrder.findUnique({ where: { id: view.order.id } })
    const state = stateObject(row && row.initialStateJson)
    const delivery = stateObject(state.delivery)
    const nextDelivery = { ...delivery, ownerSignature: signature, ownerSignedAt: now }
    const updated = await tx.repairOrder.updateMany({
      where: { id: view.order.id, updatedAt: row.updatedAt },
      data: {
        initialStateJson: stripMediaAccessQueryDeep({ ...state, delivery: nextDelivery }),
      },
    })
    if (!updated.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: view.order.id,
      albumId,
      kind: 'delivery-sign',
      title: '车主签字验收',
      ...actorOf({ actorRole: 'owner', actorName: '车主', ...opts }),
    })
    return { ownerSignedAt: now, ownerSignature: signature }
  })
}

/** 车主端读取当前待确认/已确认的正式报价（整单一张）。 */
async function getOwnerQuote(albumId, userId) {  const album = await loadAlbum(albumId)
  await assertAlbumOwner(album, userId)
  const order = await prisma.repairOrder.findUnique({ where: { albumId } })
  if (!order) fail('维修单还没有建立', 404)
  const quote = await ownerVisibleQuoteOf(order.id)
  if (!quote) return { status: 'empty' }
  const issues = await prisma.repairIssue.findMany({
    where: { orderId: order.id, status: { not: REPAIR_ISSUE_STATUS.REJECTED } },
    orderBy: { sortOrder: 'asc' },
  })
  const state = stateObject(order.initialStateJson)
  const authorization = authorizationOfState(state)
  const totals = ownerQuoteTotals(quote, authorization)
  const lineIssueIds = new Set(
    quote.lines.map((line) => line.sourceIssueId || line.issueId).filter(Boolean),
  )
  const vehicle = album.vehicleJson && typeof album.vehicleJson === 'object' ? album.vehicleJson : {}
  return resolveClientReadableMediaDeep({
    status: quote.status,
    albumId,
    plate: String(vehicle.plateDisplay || vehicle.plate || ''),
    vehicleName: [vehicle.brand, vehicle.series, vehicle.modelYear].filter(Boolean).join(' '),
    storeName: album.storeName || '',
    quote: {
      id: quote.id,
      code: quote.code,
      kind: quote.kind,
      kindLabel: QUOTE_KIND_LABEL[quote.kind] || '',
      stage: quote.stage,
      stageLabel: QUOTE_STAGE_LABEL[quote.stage] || QUOTE_STAGE_LABEL.prequote,
      issuedAt: quote.issuedAt,
      confirmedAt: quote.confirmedAt,
      confirmedBy: quote.confirmedBy || '',
      entrustConfirmed: !!quote.entrustConfirmed,
      entrustConfirmedAt: quote.entrustConfirmedAt,
      changeNo: Number(stateObject(stateObject(state.changeOrders)[quote.id]).changeNo) || 0,
      changeReason: stateObject(stateObject(state.changeOrders)[quote.id]).reason || '',
      changeEvidence: ensureArray(stateObject(stateObject(state.changeOrders)[quote.id]).photos),
      subtotal: totals.subtotal,
      subtotalText: money(totals.subtotal),
      processingFee: totals.processingFee,
      processingFeeText: money(totals.processingFee),
      diagnosisFee: totals.diagnosisFee,
      diagnosisFeeText: money(totals.diagnosisFee),
      diagnosisDeduct: totals.diagnosisDeduct,
      diagnosisDeductText: money(totals.diagnosisDeduct),
      total: totals.total,
      totalText: money(totals.total),
      confirmSubtotal: totals.confirmSubtotal,
      confirmSubtotalText: totals.confirmSubtotalText,
      confirmTotal: totals.confirmTotal,
      confirmTotalText: totals.confirmTotalText,
      upperTotal: totals.upperTotal,
      upperTotalText: totals.upperTotalText,
      lines: quote.lines.map(ownerQuoteLineOf),
    },
    issues: issues
      .filter(
        (issue) =>
          lineIssueIds.has(issue.id) || issue.source === REPAIR_ISSUE_SOURCE.DETECTION,
      )
      .map((issue) => ({
        id: issue.id,
        title: issue.title,
        diagnosis: issue.diagnosis || '',
        measured: ensureArray(issue.measuredJson),
        evidence: ensureArray(issue.evidenceJson),
      })),
    entrustCopy: REPAIR_ENTRUST_COPY,
  })
}

/** 车主远程确认整单报价：默认同意，逐项剔除，必须勾选维修委托书。 */
async function confirmOwnerQuote(albumId, input = {}, opts = {}) {
  const album = await loadAlbum(albumId)
  await assertAlbumOwner(album, opts.userId)
  const order = await prisma.repairOrder.findUnique({ where: { albumId } })
  if (!order) fail('维修单不存在', 404)
  const quote = await ownerVisibleQuoteOf(order.id)
  if (!quote) fail('没有待确认的报价', 404)
  if (quote.status === REPAIR_QUOTE_STATUS.CONFIRMED) {
    return { status: quote.status, confirmedAt: quote.confirmedAt }
  }
  if (input.entrustConfirmed !== true) fail('请先勾选维修委托书', 400)
  const decisions = ensureArray(input.decisions)
    .map((item) => ({
      lineId: String((item && item.lineId) || '').trim(),
      decision: item && item.decision,
      note: (item && item.note) || '',
    }))
    .filter((item) => item.lineId)
  if (
    quote.kind !== REPAIR_QUOTE_KIND.ADDON &&
    !decisions.some((item) => item.decision === REPAIR_LINE_DECISION.AGREE)
  ) {
    fail('请至少保留一项施工', 400)
  }
  await confirmQuote(albumId, quote.id, {
    ...opts,
    skipMerchantAccess: true,
    channel: 'owner',
    channelNote: '车主远程确认',
    entrustConfirmed: true,
    decisions,
  })
  const updated = await prisma.repairQuote.findUnique({ where: { id: quote.id } })
  return {
    status: updated.status,
    confirmedAt: updated.confirmedAt,
    entrustConfirmed: !!updated.entrustConfirmed,
  }
}

/**
 * 车主确认“维修范围授权”（原型 O0）：逐项确认做/不做，落库留痕后才进入报价确认。
 * payload.lines: [{ lineId, authorized }]，未传的行默认授权。
 */
async function confirmOwnerScopeAuthorization(albumId, input = {}, opts = {}) {
  const album = await loadAlbum(albumId)
  await assertAlbumOwner(album, opts.userId)
  return prisma.$transaction(async (tx) => {
    const order = await tx.repairOrder.findUnique({ where: { albumId } })
    if (!order) fail('维修单不存在', 404)
    const quote = await tx.repairQuote.findFirst({
      where: {
        orderId: order.id,
        kind: REPAIR_QUOTE_KIND.FORMAL,
        status: REPAIR_QUOTE_STATUS.ISSUED,
      },
      orderBy: { sortOrder: 'desc' },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    })
    if (!quote) fail('没有待授权的报价', 404)

    const decided = {}
    ensureArray(input.lines).forEach((row) => {
      const lineId = String((row && row.lineId) || '').trim()
      if (lineId) decided[lineId] = row.authorized !== false
    })
    const lines = {}
    let total = 0
    let upper = 0
    quote.lines.forEach((line) => {
      const authorized = decided[line.id] !== false
      lines[line.id] = authorized
      if (!authorized) return
      total += Number(line.amount) || 0
      upper += Number(line.amountMax) || Number(line.amount) || 0
    })
    if (!Object.keys(lines).some((id) => lines[id])) fail('请至少授权一项', 400)

    const now = completionTime(opts)
    const start = quote.issuedAt ? new Date(quote.issuedAt) : new Date(now)
    const end = new Date(start.getTime() + OWNER_SCOPE_AUTH_DAYS * 24 * 60 * 60 * 1000)
    const state = stateObject(order.initialStateJson)
    const nextState = {
      ...state,
      ownerRepairAuthorization: {
        quoteId: quote.id,
        confirmedAt: now,
        confirmedBy: 'owner',
        lines,
        total,
        upper,
        validFrom: start.toISOString(),
        validTo: end.toISOString(),
      },
    }
    await tx.repairOrder.update({
      where: { id: order.id },
      data: { initialStateJson: stripMediaAccessQueryDeep(nextState) },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'authorization',
      title: '车主确认维修授权',
      text: `授权 ${Object.keys(lines).filter((id) => lines[id]).length} 项，金额 ${money(total)}`,
      ...actorOf(opts),
    })
    return {
      confirmedAt: now,
      total,
      upper,
      validFrom: start.toISOString(),
      validTo: end.toISOString(),
      lines,
    }
  })
}

/* ----------------------------- 写：施工 ----------------------------- */

async function getWorkForOrder(orderId, workId) {
  const work = await prisma.repairWork.findFirst({ where: { id: workId, orderId } })
  if (!work) fail('施工项不存在', 404)
  return work
}

async function assertWorkFromCurrentQuote(orderId, work) {
  if (!work.quoteLineId || work.status !== REPAIR_WORK_STATUS.PENDING) return
  const line = await prisma.repairQuoteLine.findUnique({ where: { id: work.quoteLineId } })
  if (!line) return
  const quote = await prisma.repairQuote.findUnique({ where: { id: line.quoteId } })
  if (!quote || quote.kind !== REPAIR_QUOTE_KIND.FORMAL) return
  const newer = await prisma.repairQuote.findFirst({
    where: {
      orderId,
      issueId: quote.issueId,
      sortOrder: { gt: quote.sortOrder },
      status: { in: [REPAIR_QUOTE_STATUS.ISSUED, REPAIR_QUOTE_STATUS.CONFIRMED] },
    },
    orderBy: { sortOrder: 'desc' },
    select: { code: true },
  })
  if (newer) fail(`该施工项属于已被 ${newer.code} 替换的报价，请等待最新报价确认`, 409)
}

async function startWork(albumId, workId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const work = await getWorkForOrder(order.id, workId)
  await assertWorkFromCurrentQuote(order.id, work)
  if (![REPAIR_WORK_STATUS.PENDING, REPAIR_WORK_STATUS.REWORK].includes(work.status))
    fail('当前状态不可开工', 400)
  return prisma.$transaction(async (tx) => {
    const updated = await tx.repairWork.update({
      where: { id: work.id },
      data: {
        status: REPAIR_WORK_STATUS.WORKING,
        startedAt: work.startedAt || nowDate(),
      },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      issueId: work.issueId,
      kind: 'work',
      title: '开始施工',
      text: work.name,
      ...actorOf(opts),
    })
    return updated
  })
}

async function completeWork(albumId, workId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const work = await getWorkForOrder(order.id, workId)
  if (work.status !== REPAIR_WORK_STATUS.WORKING) fail('仅施工中可完工', 400)
  return prisma.$transaction(async (tx) => {
    const updated = await tx.repairWork.update({
      where: { id: work.id },
      data: {
        status: REPAIR_WORK_STATUS.DONE,
        completedAt: nowDate(),
        ...(Array.isArray(opts.images)
          ? { imagesJson: stripMediaAccessQueryDeep(ensureArray(opts.images)) }
          : {}),
      },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      issueId: work.issueId,
      kind: 'work',
      title: '施工完成',
      text: work.name,
      ...actorOf(opts),
    })
    return updated
  })
}

async function createRework(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const work = input.workId ? await getWorkForOrder(order.id, input.workId) : null
  if (work && work.status !== REPAIR_WORK_STATUS.DONE) fail('仅已完工项目可发起返工', 400)
  return prisma.$transaction(async (tx) => {
    if (work) {
      await tx.repairWork.update({
        where: { id: work.id },
        data: { status: REPAIR_WORK_STATUS.REWORK },
      })
    }
    const rework = await tx.repairRework.create({
      data: {
        id: genId('rwr'),
        orderId: order.id,
        albumId,
        workId: work ? work.id : '',
        issueId: (work && work.issueId) || input.issueId || null,
        itemNames: ensureArray(input.itemNames),
        reason: input.reason || '',
        amount: Number(input.amount) || 0,
        status: 'open',
      },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      issueId: rework.issueId,
      kind: 'rework',
      title: '转返工',
      text: work ? work.name : '返工',
      note: input.reason || '',
      ...actorOf(opts),
    })
    return rework
  })
}

async function finishRework(albumId, reworkId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const rework = await prisma.repairRework.findFirst({
    where: { id: reworkId, orderId: order.id },
  })
  if (!rework) fail('返工记录不存在', 404)
  return prisma.$transaction(async (tx) => {
    const updated = await tx.repairRework.update({
      where: { id: rework.id },
      data: { status: 'done', doneAt: nowDate() },
    })
    if (rework.workId) {
      await tx.repairWork.update({
        where: { id: rework.workId },
        data: { status: REPAIR_WORK_STATUS.DONE, completedAt: nowDate() },
      })
    }
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      issueId: rework.issueId,
      kind: 'rework',
      title: '返工完成',
      ...actorOf(opts),
    })
    return updated
  })
}

/* ----------------------------- 写：派工与六类留证 ----------------------------- */

function workEvidenceOf(value) {
  const source = stateObject(value)
  const result = {}
  REPAIR_WORK_EVIDENCE.forEach(({ key }) => {
    result[key] = ensureArray(source[key])
  })
  return result
}

function workEvidenceMissing(value) {
  const evidence = workEvidenceOf(value)
  return REPAIR_WORK_EVIDENCE.filter(({ key }) => !evidence[key].length).map(({ label }) => label)
}

function workEvidencePhotoCount(value) {
  const evidence = workEvidenceOf(value)
  return REPAIR_WORK_EVIDENCE.reduce((total, { key }) => total + evidence[key].length, 0)
}

function normalizeWorkEvidence(value, current) {
  const source = stateObject(value)
  const next = workEvidenceOf(current)
  Object.keys(source).forEach((key) => {
    if (!REPAIR_WORK_EVIDENCE.some((item) => item.key === key)) fail('留证类别不合法')
    const images = ensureArray(source[key]).map((url) => persistedImageUrl(url, '留证照片'))
    if (images.length > REPAIR_WORK_EVIDENCE_MAX) {
      fail(`每类留证最多 ${REPAIR_WORK_EVIDENCE_MAX} 张`)
    }
    next[key] = images
  })
  return next
}

function normalizeTorqueRows(value) {
  const rows = ensureArray(value).map((row) => ({
    label: requiredText(row && row.label, '扭矩部位', 40),
    value: requiredText(row && row.value, '扭矩读数', 40),
  }))
  if (rows.length > 20) fail('扭矩记录最多 20 条')
  return rows
}

function normalizePlannedHours(value) {
  if (value === '' || value === null || value === undefined) return 0
  const hours = Number(value)
  if (!Number.isFinite(hours) || hours < 0 || hours > 99) fail('预计工时需为 0–99')
  return Math.round(hours * 10) / 10
}

function normalizeDispatchInput(input = {}) {
  return {
    assignee: optionalText(input.assignee, '主修技师', 40),
    assigneeGroup: optionalText(input.assigneeGroup, '班组', 40),
    stall: optionalText(input.stall, '工位', 20),
    plannedHours: normalizePlannedHours(input.plannedHours),
  }
}

async function dispatchWorks(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  assertNotDelivered(order)
  const dispatch = normalizeDispatchInput(input)
  if (!dispatch.assignee) fail('请填写主修技师')
  return prisma.$transaction(async (tx) => {
    const works = await tx.repairWork.findMany({
      where: {
        orderId: order.id,
        status: {
          in: [
            REPAIR_WORK_STATUS.PENDING_AUTH,
            REPAIR_WORK_STATUS.PENDING,
            REPAIR_WORK_STATUS.WORKING,
            REPAIR_WORK_STATUS.REWORK,
          ],
        },
      },
      select: { id: true },
    })
    if (!works.length) fail('没有可派工的施工项', 409)
    await tx.repairWork.updateMany({
      where: { id: { in: works.map((work) => work.id) } },
      data: dispatch,
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'work',
      title: '派工',
      text: `${dispatch.assignee}${dispatch.assigneeGroup ? ' · ' + dispatch.assigneeGroup : ''}${dispatch.stall ? ' · ' + dispatch.stall : ''} · ${dispatch.plannedHours} 工时`,
      ...actorOf(opts),
    })
    return { ...dispatch, workCount: works.length }
  })
}

async function saveWorkEvidence(albumId, workId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  assertNotDelivered(order)
  const work = await getWorkForOrder(order.id, workId)
  await assertWorkFromCurrentQuote(order.id, work)
  if (
    ![
      REPAIR_WORK_STATUS.PENDING_AUTH,
      REPAIR_WORK_STATUS.PENDING,
      REPAIR_WORK_STATUS.WORKING,
      REPAIR_WORK_STATUS.REWORK,
    ].includes(work.status)
  ) {
    fail('当前状态不可留证')
  }
  const evidence = normalizeWorkEvidence(input && input.evidence, work.evidenceJson)
  const torque =
    input && input.torque !== undefined
      ? normalizeTorqueRows(input.torque)
      : ensureArray(work.torqueJson)
  const evidenceNote =
    input && input.evidenceNote !== undefined
      ? optionalText(input.evidenceNote, '施工说明', 500)
      : work.evidenceNote
  const now = completionTime(opts)
  const willStart = [REPAIR_WORK_STATUS.PENDING_AUTH, REPAIR_WORK_STATUS.PENDING].includes(
    work.status,
  )
  return prisma.$transaction(async (tx) => {
    const updated = await tx.repairWork.update({
      where: { id: work.id },
      data: {
        evidenceJson: stripMediaAccessQueryDeep(evidence),
        torqueJson: stripMediaAccessQueryDeep(torque),
        evidenceNote,
        ...(willStart
          ? { status: REPAIR_WORK_STATUS.WORKING, startedAt: work.startedAt || now }
          : {}),
      },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      issueId: work.issueId,
      kind: 'work',
      title: willStart ? '开始施工' : '保存施工留证',
      text: `${work.name} · 留证 ${workEvidencePhotoCount(evidence)} 张`,
      ...actorOf(opts),
    })
    return updated
  })
}

async function finishWork(albumId, workId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  assertNotDelivered(order)
  const work = await getWorkForOrder(order.id, workId)
  if (![REPAIR_WORK_STATUS.WORKING, REPAIR_WORK_STATUS.REWORK].includes(work.status)) {
    fail('仅施工中或返修中可完工', 400)
  }
  const evidence = normalizeWorkEvidence(input && input.evidence, work.evidenceJson)
  const missing = workEvidenceMissing(evidence)
  if (missing.length) fail(`还缺留证：${missing.join('、')}`, 400)
  const torque =
    input && input.torque !== undefined
      ? normalizeTorqueRows(input.torque)
      : ensureArray(work.torqueJson)
  const line = work.quoteLineId
    ? await prisma.repairQuoteLine.findUnique({ where: { id: work.quoteLineId } })
    : null
  const needsTorque = !!(line && (line.partType || Number(line.partFee) > 0))
  if (needsTorque && !torque.length) fail('请填写扭矩记录')
  const evidenceNote =
    input && input.evidenceNote !== undefined
      ? optionalText(input.evidenceNote, '施工说明', 500)
      : work.evidenceNote
  const now = nowDate()
  return prisma.$transaction(async (tx) => {
    const updated = await tx.repairWork.update({
      where: { id: work.id },
      data: {
        status: REPAIR_WORK_STATUS.DONE,
        completedAt: now,
        evidenceJson: stripMediaAccessQueryDeep(evidence),
        torqueJson: stripMediaAccessQueryDeep(torque),
        evidenceNote,
      },
    })
    if (work.status === REPAIR_WORK_STATUS.REWORK) {
      await tx.repairRework.updateMany({
        where: { orderId: order.id, workId: work.id, status: 'open' },
        data: { status: 'done', doneAt: now },
      })
    }
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      issueId: work.issueId,
      kind: 'work',
      title: '施工完成',
      text: `${work.name} · 六类留证齐全`,
      ...actorOf(opts),
    })
    return updated
  })
}

/* ----------------------------- 写：竣工检验与合格证 ----------------------------- */

const FINAL_CHECK_KEYS = ['torque', 'roadTest', 'cleaning']

function normalizeFinalChecks(value) {
  const source = stateObject(value)
  const checks = {}
  FINAL_CHECK_KEYS.forEach((key) => {
    checks[key] = source[key] === true
  })
  if (FINAL_CHECK_KEYS.some((key) => !checks[key])) fail('请完成 3 项完工自检')
  return checks
}

function buildFinalInspectionRecord(input, opts = {}) {
  const checks = normalizeFinalChecks(input && input.checks)
  const roadTest = stateObject(input && input.roadTest)
  const distanceKm = Number(roadTest.distanceKm)
  if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > 1000) {
    fail('路试里程需为 0–1000 公里')
  }
  const roadResult = requiredText(roadTest.result, '路试结论', 300)
  const declaration = stateObject(input && input.certificate)
  if (declaration.issued !== true && declaration.issued !== false) {
    fail('请声明本店是否签发竣工出厂合格证')
  }
  const issued = declaration.issued === true
  return {
    checks,
    roadTest: { distanceKm, result: roadResult },
    inspector: issued
      ? requiredText(input && input.inspector, '质检员', 40)
      : optionalText(input && input.inspector, '质检员', 40),
    certificateIssued: issued,
    certificateNote: issued ? '' : optionalText(declaration.note, '合格证说明', 200),
    certificatePhoto: issued ? optionalText(declaration.photo, '合格证照片', 500) : '',
    inspectedAt: opts.inspectedAt || '',
    allPass: true,
  }
}

function certificateNoOf(order, date) {
  const compact = String(date || nowDate().toISOString()).slice(0, 10).replace(/-/g, '')
  return `HG-${compact}-${String(order.id || '').slice(-4).toUpperCase()}`
}

async function saveFinalInspection(albumId, input, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  return prisma.$transaction(async (tx) => {
    const current = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const state = stateObject(current.initialStateJson)
    const previous = stateObject(state.finalInspection)
    const works = await tx.repairWork.findMany({
      where: { orderId: current.id, status: { not: REPAIR_WORK_STATUS.CANCELLED } },
      orderBy: { sortOrder: 'asc' },
    })
    if (!works.length) fail('没有可检验的施工项', 409)
    if (works.some((work) => work.status !== REPAIR_WORK_STATUS.DONE)) {
      fail('全部施工项完工后才能检验', 409)
    }
    const incomplete = works.filter((work) => workEvidenceMissing(work.evidenceJson).length)
    if (incomplete.length) fail('施工留证未齐全，不能检验', 409)
    const now = completionTime(opts)
    const record = buildFinalInspectionRecord(input, {
      inspectedAt: previous.inspectedAt || now,
    })
    const existingCertificate = stateObject(state.certificate)
    if (existingCertificate.no && !record.certificateIssued) {
      fail('合格证已签发，不能改为未签发', 409)
    }
    let certificate = existingCertificate.no ? existingCertificate : null
    let finalInspection = record
    if (record.certificateIssued) {
      if (!certificate) {
        certificate = {
          no: certificateNoOf(current, now),
          issuedAt: now,
          issuedBy: record.inspector || String(opts.actorName || '').trim(),
          workCount: works.length,
          roadTestDistance: record.roadTest.distanceKm,
          checks: record.checks,
          roadTest: record.roadTest,
          photo: record.certificatePhoto,
        }
      }
      finalInspection = {
        ...record,
        certificateNo: certificate.no,
        certificateIssuedAt: certificate.issuedAt || now,
      }
    }
    const nextState = {
      ...state,
      finalInspection,
      certificate: certificate || null,
    }
    const result = await tx.repairOrder.updateMany({
      where: { id: current.id, updatedAt: current.updatedAt },
      data: { initialStateJson: stripMediaAccessQueryDeep(nextState) },
    })
    if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: current.id,
      albumId,
      kind: finalInspection.certificateIssued ? 'certificate' : 'completion',
      title: finalInspection.certificateIssued ? '竣工检验通过 · 已签发合格证' : '竣工检验通过 · 声明未签发合格证',
      text: finalInspection.certificateIssued
        ? `${finalInspection.certificateNo} · ${finalInspection.inspector} · 路试 ${finalInspection.roadTest.distanceKm}km`
        : `3 项自检通过 · 路试 ${finalInspection.roadTest.distanceKm}km · 本店未签发合格证`,
      ...actorOf(opts),
    })
    return { inspection: finalInspection, certificate: certificate || null }
  })
}

/* ----------------------------- 写：结算与交车 ----------------------------- */

function assertNotDelivered(order) {
  if (
    order.status === REPAIR_ORDER_STATUS.DELIVERED ||
    order.deliveredAt
  ) {
    fail('已交车，不能再修改施工记录', 409)
  }
}

function requireCompletionForSettlement(view) {
  const works = ensureArray(view.work).filter((work) => !work.isVirtual)
  if (!works.length || works.some((work) => work.status !== REPAIR_WORK_STATUS.DONE)) {
    fail('全部施工项完工后才能结算', 409)
  }
  if (!view.finalInspection || !view.finalInspection.declared) {
    fail('请先完成竣工检验与合格证声明', 409)
  }
}

async function confirmSettlementPaid(albumId, input = {}, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  assertNotDelivered(order)
  const view = await getRepairView(albumId, opts)
  if (view.feasibility.decision === REPAIR_FEASIBILITY_DECISION.RESTORE) {
    fail('复原分支不生成维修结算', 400)
  }
  requireCompletionForSettlement(view)
  const settlement = view.settlement
  if (!settlement.completedLines.length) fail('没有可结算的完工项目', 400)
  const invoiceNo = String(input.invoiceNo || '').trim()
  if (invoiceNo.length > 60) fail('发票号最多 60 字')
  const invoiceNote = String(input.invoiceNote || '').trim()
  if (invoiceNote.length > 200) fail('发票备注最多 200 字')
  const now = completionTime(opts)
  return prisma.$transaction(async (tx) => {
    const row = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const state = stateObject(row && row.initialStateJson)
    const existing = stateObject(state.settlement)
    if (existing.paidAt) return existing
    const nextSettlement = {
      amounts: settlement.amounts,
      completedLines: settlement.completedLines,
      unperformed: settlement.unperformed,
      paidAt: now,
      invoiceNo,
      invoiceNote,
      confirmedBy: String(opts.actorName || '').trim(),
    }
    const result = await tx.repairOrder.updateMany({
      where: { id: order.id, updatedAt: row.updatedAt },
      data: { initialStateJson: stripMediaAccessQueryDeep({ ...state, settlement: nextSettlement }) },
    })
    if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'settlement',
      title: '门店确认已收款',
      text: `${settlement.amounts.totalText}${invoiceNo ? ` · 发票 ${invoiceNo}` : ''}`,
      ...actorOf(opts),
    })
    return nextSettlement
  })
}

function dateOnlyAfter(iso, days) {
  const date = new Date(iso)
  date.setDate(date.getDate() + days)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

async function saveDelivery(albumId, input = {}, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  if (order.status === REPAIR_ORDER_STATUS.DELIVERED || order.deliveredAt) {
    fail('已完成交车', 409)
  }
  const view = await getRepairView(albumId, opts)
  const restoreBranch = view.feasibility.decision === REPAIR_FEASIBILITY_DECISION.RESTORE
  if (restoreBranch) {
    if (!view.restoration.completedAt) fail('复原完成后才能交车', 409)
  } else {
    requireCompletionForSettlement(view)
    if (!view.settlement.paidAt) fail('请先确认门店已收款', 409)
  }
  const acceptance = stateObject(input.acceptance)
  const acceptanceKeys = ['exterior', 'belongings', 'oldParts', 'settlement']
  if (acceptanceKeys.some((key) => acceptance[key] !== true)) {
    fail('请逐项完成验收核对', 400)
  }
  if (input.oldPartsDelivered !== true) fail('请确认旧件已交付', 400)
  const unperformed =
    restoreBranch ? view.restoration.unperformed : view.settlement.unperformed
  if (ensureArray(unperformed).length && input.unperformedSigned !== true) {
    fail('请确认未施工清单已签字', 400)
  }
  const warranty = stateObject(input.warranty)
  const warrantyKm = Number(warranty.km)
  const warrantyDays = Number(warranty.days)
  if (!Number.isInteger(warrantyKm) || warrantyKm < 2000 || warrantyKm > 200000) {
    fail('质保里程需在 2,000–200,000 公里之间')
  }
  if (!Number.isInteger(warrantyDays) || warrantyDays < 10 || warrantyDays > 3650) {
    fail('质保天数需在 10–3,650 天之间')
  }
  const ownerSignatureInput = String(input.ownerSignature || '').trim()
  const now = completionTime(opts)
  return prisma.$transaction(async (tx) => {
    const row = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const state = stateObject(row && row.initialStateJson)
    const existingDelivery = stateObject(state.delivery)
    if (existingDelivery.deliveredAt) fail('已完成交车', 409)
    const ownerSignature =
      ownerSignatureInput || String(existingDelivery.ownerSignature || '').trim()
    if (!ownerSignature) fail('请完成车主签字', 400)
    const nextDelivery = {
      acceptance: {
        exterior: true,
        belongings: true,
        oldParts: true,
        settlement: true,
      },
      oldPartsDelivered: true,
      unperformedSigned: input.unperformedSigned === true,
      warranty: { km: warrantyKm, days: warrantyDays },
      ownerSignature,
      ownerSignedAt: existingDelivery.ownerSignedAt || now,
      signedAt: now,
      deliveredAt: now,
      followUp: {
        plannedAt: dateOnlyAfter(now, 3),
        method: '电话',
        status: 'scheduled',
      },
    }
    const nextState = { ...state, delivery: nextDelivery }
    const result = await tx.repairOrder.updateMany({
      where: { id: order.id, updatedAt: row.updatedAt },
      data: {
        initialStateJson: stripMediaAccessQueryDeep(nextState),
        status: REPAIR_ORDER_STATUS.DELIVERED,
        deliveredAt: new Date(now),
      },
    })
    if (!result.count) fail('工单已被他人更新，请刷新后重试', 409)
    await tx.album.update({
      where: { id: albumId },
      data: { status: 'completed', completedAt: new Date(now) },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'delivery',
      title: '完成交车',
      text: `质保 ${warrantyKm} 公里或 ${warrantyDays} 日 · 回访 ${nextDelivery.followUp.plannedAt}`,
      ...actorOf(opts),
    })
    return nextDelivery
  })
}

async function recordFollowUp(albumId, input = {}, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  if (order.status !== REPAIR_ORDER_STATUS.DELIVERED && !order.deliveredAt) {
    fail('交车后才能记录回访', 409)
  }
  const resultText = requiredText(input.result, '回访结果', 500)
  const now = completionTime(opts)
  return prisma.$transaction(async (tx) => {
    const row = await tx.repairOrder.findUnique({ where: { id: order.id } })
    const state = stateObject(row && row.initialStateJson)
    const delivery = stateObject(state.delivery)
    const followUp = {
      ...stateObject(delivery.followUp),
      status: 'done',
      completedAt: now,
      result: resultText,
    }
    const updated = await tx.repairOrder.updateMany({
      where: { id: order.id, updatedAt: row.updatedAt },
      data: {
        initialStateJson: stripMediaAccessQueryDeep({
          ...state,
          delivery: { ...delivery, followUp },
        }),
      },
    })
    if (!updated.count) fail('工单已被他人更新，请刷新后重试', 409)
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'follow-up',
      title: '完成交车回访',
      text: resultText,
      ...actorOf(opts),
    })
    return followUp
  })
}

/* ----------------------------- 写：报告 ----------------------------- */

async function upsertReport(tx, orderId, albumId) {
  const existing = await tx.repairReport.findUnique({ where: { orderId } })
  if (existing) return existing
  return tx.repairReport.create({
    data: {
      id: genId('rrp'),
      orderId,
      albumId,
      reportNo: `BG${Date.now().toString().slice(-8)}`,
    },
  })
}

async function generateReport(albumId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const view = await getRepairView(albumId, opts)
  const snapshot = {
    generatedAt: nowDate(),
    overview: view.overview,
    issues: view.issues,
    quotes: view.quotes,
    work: view.work,
    delivery: view.delivery,
  }
  return prisma.$transaction(async (tx) => {
    const report = await upsertReport(tx, order.id, albumId)
    const updated = await tx.repairReport.update({
      where: { id: report.id },
      data: {
        status: REPAIR_REPORT_STATUS.GENERATED,
        snapshotJson: snapshot,
        generatedAt: nowDate(),
        warrantyPeriod: opts.warrantyPeriod ?? report.warrantyPeriod,
        warrantyNotes: opts.warrantyNotes ?? report.warrantyNotes,
        conclusion: opts.conclusion ?? report.conclusion,
      },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'report',
      title: '交车报告已生成',
      ...actorOf(opts),
    })
    return updated
  })
}

async function deliverReport(albumId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const report = await prisma.repairReport.findUnique({ where: { orderId: order.id } })
  if (!report) fail('请先生成报告', 400)
  return prisma.$transaction(async (tx) => {
    const updated = await tx.repairReport.update({
      where: { id: report.id },
      data: { status: REPAIR_REPORT_STATUS.DELIVERED, deliveredAt: nowDate() },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'report',
      title: '交车报告已发送车主',
      ...actorOf(opts),
    })
    return updated
  })
}

async function confirmReport(albumId, opts = {}) {
  const { order } = await loadRepairContext(albumId, opts)
  const report = await prisma.repairReport.findUnique({ where: { orderId: order.id } })
  if (!report) fail('报告不存在', 400)
  if (report.status !== REPAIR_REPORT_STATUS.DELIVERED) fail('仅已发出报告可确认', 400)
  return prisma.$transaction(async (tx) => {
    const updated = await tx.repairReport.update({
      where: { id: report.id },
      data: { status: REPAIR_REPORT_STATUS.CONFIRMED, confirmedAt: nowDate() },
    })
    await tx.repairOrder.update({
      where: { id: order.id },
      data: { status: REPAIR_ORDER_STATUS.DELIVERED, deliveredAt: nowDate() },
    })
    await appendEvent(tx, {
      orderId: order.id,
      albumId,
      kind: 'report',
      title: '交车已确认',
      ...actorOf(opts),
    })
    return updated
  })
}

/* ----------------------------- 交车后返修 ----------------------------- */

async function createFollowUp(albumId, input, opts = {}) {
  const { createFollowUpAlbum } = require('./service-flow.service')
  const { storeId = '', merchantId = '' } = opts
  const created = await createFollowUpAlbum(albumId, storeId, merchantId, {
    note: input && input.reason ? String(input.reason).slice(0, 200) : '',
  })
  const followUpId = created && (created.albumId || created.id)
  if (!followUpId) fail('新建返修相册失败', 500)
  await ensureOrder(followUpId, { storeId, storeName: opts.storeName || '' })
  const { order } = await loadRepairContext(albumId, opts)
  await appendEvent(prisma, {
    orderId: order.id,
    albumId,
    kind: 'report',
    title: '发起交车后返修',
    text: `新相册 ${followUpId}`,
    note: (input && input.reason) || '',
    ...actorOf(opts),
  })
  return { followUpId }
}

module.exports = {
  ensureOrder,
  getRepairView,
  updateOrder,
  updateIntake,
  updateInterview,
  createIssue,
  updateIssue,
  deleteIssue,
  createQuote,
  updateQuoteDraft,
  sendQuote,
  sendQuotesBatch,
  cancelQuote,
  decideLines,
  confirmQuote,
  startWork,
  completeWork,
  createRework,
  finishRework,
  generateReport,
  deliverReport,
  confirmReport,
  confirmSettlementPaid,
  saveDelivery,
  recordFollowUp,
  buildSettlementView,
  createFollowUp,
  compareQuoteLines,
  shouldWaiveDismantleFee,
  nextQuoteVersionNo,
  buildQuoteLineData,
  buildIntakePatch,
  buildInterviewPatch,
  protectLegacyInitialState,
  requestAuthorization,
  cancelAuthorization,
  getOwnerAuthorization,
  decideAuthorization,
  getOwnerQuote,
  getOwnerRepairView,
  signOwnerDelivery,
  confirmOwnerQuote,
  confirmOwnerScopeAuthorization,
  normalizeProcessingFee,
  saveInspection,
  buildAuthorizationRecord,
  normalizeInspectionItems,
  assertDismantleAllowed,
  saveFeasibility,
  saveRestoration,
  saveOvernight,
  dispatchWorks,
  saveWorkEvidence,
  finishWork,
  saveFinalInspection,
  buildFinalInspectionRecord,
  normalizeWorkEvidence,
  workEvidenceMissing,
  workEvidencePhotoCount,
  normalizeTorqueRows,
  normalizePlannedHours,
  buildFeasibilityRecord,
  buildRestorationRecord,
  normalizeFeasibilityAnswers,
  deriveFeasibilityDecision,
}
