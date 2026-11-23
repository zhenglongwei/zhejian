/**
 * DOC-FLOW · 服务相册事件节点链
 */
const { prisma } = require('../lib/prisma')
const { resolveShared } = require('../utils/resolve-shared')
const {
  FLOW_VERSION,
  buildStandardFlowNodes,
  getFlowKindMeta,
  isPhotoFlowNode,
  requiresOwnerConfirm,
  emptyDocument,
  emptyNodeContent,
  NODE_CATEGORY,
  QUOTE_CONFIRM_COPY,
  REPAIR_CONFIRM_COPY,
  INTAKE_CONFIRM_COPY,
  ownerFindingResultLabel,
} = require('../../vendor/shared/constants/service-flow-nodes')

const {
  buildInspectionReportPayload,
  buildRepairReportPayload,
  collectInspectionReportGaps,
  collectDeliveryPhotoDraftGaps,
  collectQuoteConfirmGaps,
  normalizeNodeContent,
  mergeNodeContent,
  contentOfFlowNode,
  envelopeOnlyDocument,
  normalizeQuoteLine,
  buildAddonDraftFromWorkFindings,
  addonDraftStillBlank,
  listQuoteLineEvidenceUrls,
  resolveWarrantyNotes,
  resolveAcceptanceItems,
  normalizeReworkRecords,
  parseMileageKm,
  parseAmount,
  resolveQuoteConfirmCopy,
  computeUnstartedQuoteItems,
  quoteLineAgreed,
} = resolveShared('utils/service-flow-docs.js')
const {
  buildOwnerPreviewDoc,
  buildFinishReportLinks,
  buildIntakePreviewFromContent,
  previewAlbumOf,
  workItemsFromFindings,
  formatClerkAtForDoc,
} = resolveShared('utils/owner-preview-doc.js')
const { quoteFace } = resolveShared('utils/service-flow-quote-draft.js')
const {
  applyAddonInsert,
  healAddonWorkLocks,
  workStageFinished,
} = resolveShared('utils/service-flow-addon-insert.js')

const { buildFlowProgressView, isFlowNodeDone, buildVisibleFlowNodes } = resolveShared(
  'utils/service-flow-progress.js',
)
const { buildOwnerIssues } = resolveShared('utils/album-issue-view.js')
const { sanitizeAiReviewForView } = require('./node-ai-review.service')
const { ownerVisiblePlate } = require('../utils/plate-mask')

/** 接车定稿投影：报告 photos 派生自节点 content.pendingImages（非第二真源） */
function sealIntakePhotosPayload(node, payload = {}, options = {}) {
  const draft = contentOfFlowNode(node)
  const out = { ...(payload && typeof payload === 'object' ? payload : {}) }
  const existing = Array.isArray(out.photos) ? out.photos : []
  const hasPhotos = existing.some((row) => {
    const url = typeof row === 'string' ? row : row && (row.url || row.src || row.rawUrl)
    return Boolean(String(url || '').trim())
  })
  const fromNode = (Array.isArray(draft.pendingImages) ? draft.pendingImages : [])
    .map((img) => {
      const url = typeof img === 'string' ? img : img && (img.url || img.rawUrl)
      const clean = String(url || '').trim()
      if (!clean) return null
      const imageId =
        typeof img === 'object' && img ? String(img.imageId || img.id || '').trim() : ''
      const caption =
        typeof img === 'object' && img ? String(img.caption || '').trim() : ''
      return {
        url: clean,
        ...(imageId ? { imageId } : {}),
        ...(caption ? { caption } : {}),
      }
    })
    .filter(Boolean)
  if (fromNode.length) out.photos = fromNode
  else if (!hasPhotos) out.photos = []
  void options
  if (!String(out.chiefComplaint || '').trim()) {
    const complaint = String(draft.chiefComplaint || '').trim()
    if (complaint) out.chiefComplaint = complaint
  }
  if (!String(out.confirmCopy || '').trim()) {
    out.confirmCopy = INTAKE_CONFIRM_COPY
  }
  return out
}

/** 写入节点唯一内容袋 content */
function writeNodeContent(node, patch) {
  const prev = contentOfFlowNode(node)
  const incoming =  patch && typeof patch === 'object' && patch.content != null ? patch.content : (patch && typeof patch === 'object' ? patch : {})
  const content = mergeNodeContent(prev, incoming)
  return { ...node, content }
}

function finishReportStatusSent(doc) {
  const status = String((doc && doc.status) || '')
  return status === 'pending_confirm' || status === 'confirmed' || status === 'delivered'
}

/** 已冻结的报告快照；商家预览与车主端同读这一份 */
function renderDocOf(node) {
  const doc = (node && node.document) || {}
  const snap = doc.renderDoc
  if (!snap || !snap.doc || typeof snap.doc !== 'object') return null
  // 车主已明确不同意：那一版随之作废，单据一律由节点当前内容现生成。
  // 商家再次发送（pending_confirm）会清掉这两个标记，届时重新冻结新的一版。
  if (
    String(doc.ownerRejectReason || '').trim() ||
    String(doc.ownerRejectedAt || '').trim()
  ) {
    return null
  }
  return snap
}

/**
 * 只有「车主已经看过这一版」才归档：
 * 车主不同意（ownerRejectReason/rejectedAt）或已确认（confirmedAt）。
 * 商家自己从预览页撤回的 pending_confirm 不归档、不产生新版本。
 */
function shouldArchiveRenderDoc(doc = {}) {
  return Boolean(
    String(doc.ownerRejectReason || '').trim() ||
      String(doc.rejectedAt || '').trim() ||
      String(doc.confirmedAt || '').trim(),
  )
}

/** 从节点内容生成报告渲染模型（与车主端同形） */
function buildRenderDocForNode(node = {}, album = {}, allNodes = []) {
  const kind = String(node.kind || '')
  const content = contentOfFlowNode(node)
  const nodes = Array.isArray(allNodes) ? allNodes : []
  // 报告抬头里程：与商家端 reportPreviewFor 同口径，优先相册建档里程
  const albumVehicle = (album && (album.vehicle || album.vehicleJson)) || {}
  const albumMileage = Number(albumVehicle.mileage)
  const albumMileageText =
    Number.isFinite(albumMileage) && albumMileage > 0
      ? `里程 ${albumMileage.toLocaleString('zh-CN')} km`
      : ''
  if (kind === 'intake' || kind === 'intake_inspection') {
    const mileageKm = Number(parseMileageKm(content.mileageKm)) || 0
    const mileageText =
      mileageKm > 0 ? `里程 ${mileageKm.toLocaleString('zh-CN')} km` : ''
    const built = buildIntakePreviewFromContent(content, album, {
      issued: true,
      mileageText,
      signName: content.receiverName,
      signAt: content.receivedAt,
    })
    return {
      family: 'intake',
      doc: built.doc,
      quoteLines: [],
      hasBody: Boolean(built.hasBody),
    }
  }
  if (kind === 'inspection_report') {
    const built = buildOwnerPreviewDoc({
      family: 'inspect',
      album: previewAlbumOf(album),
      mileageText: albumMileageText,
      findings: Array.isArray(content.findings) ? content.findings : [],
      chiefComplaint: content.chiefComplaint,
      signName: content.inspectorName,
      signAt: formatClerkAtForDoc(content.inspectedAt || ''),
    })
    return {
      family: 'inspect',
      doc: built.doc,
      quoteLines: Array.isArray(built.quoteLines) ? built.quoteLines : [],
      hasBody: Boolean(built.hasBody),
    }
  }
  if (kind === 'quote_confirm' || kind === 'addon_quote_confirm') {
    const isAddon =
      kind === 'addon_quote_confirm' || String(node.insertedReason || '') === 'addon'
    const discovery =
      content.discovery && typeof content.discovery === 'object' ? content.discovery : {}
    const built = buildOwnerPreviewDoc({
      family: 'quote',
      album: previewAlbumOf(album),
      mileageText: albumMileageText,
      isAddon,
      lines: Array.isArray(content.lines) ? content.lines : [],
      discoveryNote: discovery.note,
      discoveryImages: Array.isArray(discovery.images) ? discovery.images : [],
    })
    return {
      family: 'quote',
      doc: built.doc,
      quoteLines: Array.isArray(built.quoteLines) ? built.quoteLines : [],
      hasBody: Boolean(built.hasBody),
    }
  }
  if (kind === 'repair_report') {
    const intakeNode = nodes.find(
      (row) => row && (row.kind === 'intake' || row.kind === 'intake_inspection'),
    )
    const intakeKm = Number(parseMileageKm(contentOfFlowNode(intakeNode).mileageKm)) || 0
    // 接车里程取建档里程；存量缺建档里程时才回落到接车节点填的里程
    const albumIntakeText =
      Number.isFinite(albumMileage) && albumMileage > 0
        ? `接车里程 ${albumMileage.toLocaleString('zh-CN')} km`
        : ''
    const intakeMileageText =
      String(content.intakeMileageText || '').trim() ||
      albumIntakeText ||
      (intakeKm > 0 ? `接车里程 ${intakeKm.toLocaleString('zh-CN')} km` : '')
    // 交车里程：优先用生成报告时写好的文案，缺失时由交付里程兜底
    const deliveryKm = Number(parseMileageKm(content.deliveryMileage)) || 0
    const mileageText =
      String(content.mileageText || '').trim() ||
      (deliveryKm > 0 ? `交车里程 ${deliveryKm.toLocaleString('zh-CN')} km` : '')
    const built = buildOwnerPreviewDoc({
      family: 'finish',
      album: previewAlbumOf(album),
      mileageText,
      intakeMileageText,
      workItems: Array.isArray(content.workItems) ? content.workItems : [],
      totalAmount: content.totalAmount,
      acceptanceItems: Array.isArray(content.acceptanceItems) ? content.acceptanceItems : [],
      warrantyPeriod: content.warrantyPeriod,
      warrantyNotes: resolveWarrantyNotes(content),
      reworkRecords: Array.isArray(content.reworkRecords) ? content.reworkRecords : [],
      signName: content.delivererName,
      signAt: formatClerkAtForDoc(content.finishedAt || ''),
    })
    return {
      family: 'finish',
      doc: built.doc,
      quoteLines: [],
      hasBody: Boolean(built.hasBody),
    }
  }
  return null
}

/** 把当前快照归档进 revisions[]（仅车主看过并拒绝/确认过的版本） */
function archiveRenderDocIfNeeded(doc = {}, content = {}) {
  const snap = doc.renderDoc
  if (!snap || !snap.doc || !shouldArchiveRenderDoc(doc)) return doc
  const revision = Number(snap.revision) || 0
  const revisions = (Array.isArray(doc.revisions) ? doc.revisions : [])
    .concat([
      {
        revision,
        generatedAt: String(snap.frozenAt || ''),
        payload: content || {},
        renderDoc: snap,
      },
    ])
    .slice(-10)
  return { ...doc, revisions, renderRevision: revision + 1, renderDoc: null }
}

/** 发送即冻结：写入 document.renderDoc，必要时归档旧版本 */
function freezeNodeRenderDoc(node = {}, album = {}, allNodes = []) {
  if (!node || !node.document) return node
  const built = buildRenderDocForNode(node, album, allNodes)
  if (!built || !built.doc) return node
  const prevDoc = archiveRenderDocIfNeeded(node.document, contentOfFlowNode(node))
  const prevSnap = prevDoc.renderDoc
  const revision =
    Number(prevSnap && prevSnap.revision) || Number(prevDoc.renderRevision) || 0
  const renderDoc = {
    family: built.family,
    revision,
    frozenAt: new Date().toISOString(),
    doc: built.doc,
    quoteLines: Array.isArray(built.quoteLines) ? built.quoteLines : [],
    hasBody: Boolean(built.hasBody),
  }
  return {
    ...node,
    document: {
      ...prevDoc,
      ...(prevDoc.revisions ? { revisions: prevDoc.revisions } : {}),
      renderDoc,
    },
  }
}

function textHasValue(value) {
  return Boolean(String(value || '').trim())
}

/** 验收项（acceptanceItems · 2026-11-10 二次收敛）有实质内容：有行名且有描述/结果/图片即算 */
function acceptanceItemsHaveBody(raw) {
  return (Array.isArray(raw) ? raw : []).some(
    (item) =>
      item &&
      typeof item === 'object' &&
      textHasValue(item.name) &&
      (['note', 'result'].some((key) => textHasValue(item[key])) ||
        (Array.isArray(item.images) && item.images.length > 0)),
  )
}

function finishReportHasDeliveryFields(payload = {}) {
  return Boolean(
    acceptanceItemsHaveBody(payload.acceptanceItems) ||
      textHasValue(payload.warrantyPeriod) ||
      textHasValue(payload.warrantyNotes),
  )
}

function frozenDeliveryHasBody(draft = {}) {
  return Boolean(
    acceptanceItemsHaveBody(draft.acceptanceItems) ||
      textHasValue(draft.warrantyPeriod) ||
      textHasValue(draft.warrantyNotes),
  )
}

function deliveryFieldsFromReport(payload = {}) {
  return {
    acceptanceItems: Array.isArray(payload.acceptanceItems) ? payload.acceptanceItems : [],
    warrantyPeriod: String(payload.warrantyPeriod || '').trim(),
    warrantyNotes: String(payload.warrantyNotes || '').trim(),
    delivererName: String(payload.delivererName || '').trim(),
    finishedAt: String(payload.finishedAt || '').trim(),
    confirmCopy: String(payload.confirmCopy || '').trim(),
  }
}

function keepFilledWorkPatch(prev = {}, incoming = {}) {
  const next = { ...(incoming && typeof incoming === 'object' ? incoming : {}) }
  const prevFindings = Array.isArray(prev.findings) ? prev.findings : []
  const nextFindings = Array.isArray(next.findings) ? next.findings : []
  if (!nextFindings.length && prevFindings.length) next.findings = prevFindings
  ;['workerName', 'finishedAt'].forEach((key) => {
    if (!textHasValue(next[key]) && textHasValue(prev[key])) next[key] = prev[key]
  })
  if (
    (!Array.isArray(next.pendingImages) || !next.pendingImages.length) &&
    Array.isArray(prev.pendingImages) &&
    prev.pendingImages.length
  ) {
    next.pendingImages = prev.pendingImages
  }
  return next
}

function keepFilledDeliveryPatch(prev = {}, incoming = {}) {
  const next = { ...incoming }
  ;[
    'warrantyPeriod',
    'warrantyNotes',
    'warrantyScope',
    'warrantyExclusions',
    'delivererName',
    'finishedAt',
    'confirmCopy',
  ].forEach((key) => {
    if (!textHasValue(next[key]) && textHasValue(prev[key])) next[key] = prev[key]
  })
  // 空验收项不得盖掉已填内容（acceptanceItems 为空数组/缺字段时回填）
  if (!acceptanceItemsHaveBody(next.acceptanceItems) && acceptanceItemsHaveBody(prev.acceptanceItems)) {
    next.acceptanceItems = prev.acceptanceItems
  }
  if (
    (!Array.isArray(next.pendingImages) || !next.pendingImages.length) &&
    Array.isArray(prev.pendingImages) &&
    prev.pendingImages.length
  ) {
    next.pendingImages = prev.pendingImages
  }
  // 施工时间：老客户端不带该字段时不得把已填的值清空
  if (!Number(next.workDurationMinutes) && Number(prev.workDurationMinutes)) {
    next.workDurationMinutes = prev.workDurationMinutes
  }
  return next
}

function buildFinishReportFromFrozenNodes(nodes = [], album = {}, options = {}) {
  const delivery = (nodes || []).find((row) => row && row.kind === 'delivery_photos')
  const draft = delivery ? contentOfFlowNode(delivery) : {}
  const inspectionReport = (nodes || []).find((row) => row && row.kind === 'inspection_report')
  const repair = (nodes || []).find((row) => row && row.kind === 'repair_report')
  const prevContent = repair ? contentOfFlowNode(repair) : {}
  // 修订号：已发送后重新生成 → revision+1；普通生成/修复沿用已有版本
  const explicit = Number(options && options.revision)
  const revision = Number.isFinite(explicit)
    ? Math.max(0, explicit)
    : Math.max(0, Number(prevContent.revision) || 0)
  // 公开图说：草稿里应用过的优先，其次交车 AI 意见里的（同一次看图产出）
  const adviceCaptions =
    delivery && delivery.deliveryAdvice && delivery.deliveryAdvice.publicCaptions &&
    typeof delivery.deliveryAdvice.publicCaptions === 'object'
      ? delivery.deliveryAdvice.publicCaptions
      : {}
  const draftCaptions =
    draft.publicCaptions && typeof draft.publicCaptions === 'object' ? draft.publicCaptions : {}
  const publicCaptions = { ...adviceCaptions, ...draftCaptions }
  // 接车里程取建档里程；交车里程只认交车节点填的值
  const albumVehicle = (album && (album.vehicle || album.vehicleJson)) || {}
  const albumKm = Number(albumVehicle.mileage) || 0
  const intakeMileageText =
    albumKm > 0 ? `接车里程 ${albumKm.toLocaleString('zh-CN')} km` : ''
  return buildRepairReportPayload({
    chiefComplaint:
      (inspectionReport && contentOfFlowNode(inspectionReport).chiefComplaint) || '',
    workItems: attachQuoteAmountsToWorkItems(collectAllWorkOrderItems(nodes), nodes),
    deliveryImages: [],
    content: { ...draft, publicCaptions },
    totalAmount: collectConfirmedQuoteTotal(nodes),
    confirmCopy: REPAIR_CONFIRM_COPY,
    intakeMileageText,
    revision,
  })
}

function exteriorRowOf(rows) {
  return (Array.isArray(rows) ? rows : []).find(
    (row) => row && row.kind === 'exterior',
  ) || null
}

function finishReportMissingFrozenFields(payload = {}, draft = {}, nodes = []) {
  // 外观已并入验收清单最后一行：报告缺外观图而草稿有，即视为漏搬
  const missingExteriorImages =
    !((exteriorRowOf(payload.acceptanceItems) || {}).images || []).length &&
    ((exteriorRowOf(resolveAcceptanceItems(draft)) || {}).images || []).length > 0
  const missingAcceptance =
    !acceptanceItemsHaveBody(payload.acceptanceItems) &&
    acceptanceItemsHaveBody(resolveAcceptanceItems(draft))
  const missingWarranty =
    !textHasValue(payload.warrantyPeriod) && textHasValue(draft.warrantyPeriod)
  const missingWork =
    !(Array.isArray(payload.workItems) && payload.workItems.length) &&
    collectAllWorkOrderItems(nodes).length > 0
  return (
    missingExteriorImages ||
    missingAcceptance ||
    missingWarranty ||
    missingWork
  )
}

function pendingImagesFromReportPhotos(payload = {}) {
  return (Array.isArray(payload.photos) ? payload.photos : [])
    .map((img) => {
      const url = typeof img === 'string' ? img : img && (img.url || img.src || img.rawUrl)
      const clean = String(url || '').trim()
      if (!clean) return null
      const imageId =
        typeof img === 'object' && img ? String(img.imageId || img.id || '').trim() : ''
      return imageId ? { url: clean, imageId } : { url: clean }
    })
    .filter(Boolean)
}

/** 旧册一次收口：空节点从已生成报告找回；薄报告从冻住节点重生成并落在报告上 */
function healFinishReportPackage(pkg = {}, album = {}) {
  const list = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
  let changed = false
  const intakeIdx = list.findIndex(
    (row) => row && (row.kind === 'intake' || row.kind === 'intake_inspection'),
  )
  if (intakeIdx >= 0) {
    const intake = list[intakeIdx]
    const draft = contentOfFlowNode(intake)
    const docStatus = String((list[intakeIdx].document && list[intakeIdx].document.status) || '')
    const issued =
      docStatus === 'delivered' ||
      docStatus === 'confirmed' ||
      docStatus === 'pending_confirm' ||
      String(list[intakeIdx].status || '') === 'completed'
    const sealedPhotos = pendingImagesFromReportPhotos({ photos: draft.photos })
    const pending = Array.isArray(draft.pendingImages) ? draft.pendingImages : []
    if (issued && !sealedPhotos.length && pending.length) {
      const sealed = sealIntakePhotosPayload(list[intakeIdx], draft)
      list[intakeIdx] = writeNodeContent(list[intakeIdx], {
        content: {
          photos: sealed.photos,
          ...(sealed.confirmCopy ? { confirmCopy: sealed.confirmCopy } : {}),
        },
      })
      changed = true
    }
  }
  const deliveryIdx = list.findIndex((row) => row && row.kind === 'delivery_photos')
  const repairIdx = list.findIndex((row) => row && row.kind === 'repair_report')
  if (deliveryIdx < 0 || repairIdx < 0) {
    if (!changed) return { pkg, changed: false }
    return { pkg: { ...pkg, flowVersion: FLOW_VERSION, flowNodes: list }, changed: true }
  }
  const delivery = list[deliveryIdx]
  const repair = list[repairIdx]
  const draft = contentOfFlowNode(delivery)
  const reportBody = contentOfFlowNode(repair)
  // 定稿后交车节点不得空着：整袋空，或只丢了验收/质保，都从交车报告收回
  if (String(delivery.status || '') === 'completed' && finishReportHasDeliveryFields(reportBody)) {
    const fromReport = deliveryFieldsFromReport(reportBody)
    const needFull = !frozenDeliveryHasBody(draft)
    const needAcceptance =
      !acceptanceItemsHaveBody(resolveAcceptanceItems(draft)) &&
      acceptanceItemsHaveBody(fromReport.acceptanceItems)
    if (needFull) {
      list[deliveryIdx] = writeNodeContent(delivery, { content: fromReport })
      changed = true
    } else if (needAcceptance) {
      list[deliveryIdx] = writeNodeContent(delivery, {
        content: {
          acceptanceItems: fromReport.acceptanceItems,
        },
      })
      changed = true
    }
  }
  const frozen = contentOfFlowNode(list[deliveryIdx])
  if (
    finishReportStatusSent(repair.document) &&
    finishReportMissingFrozenFields(reportBody, frozen, list)
  ) {
    // 历史缺陷：冻结报告时漏掉了验收清单，导致交车整车照没进报告。
    // 交车报告渲染已改为只读 content，这里只修补 content，不再重写冻结快照。
    const generated = buildFinishReportFromFrozenNodes(list, album)
    list[repairIdx] = {
      ...writeNodeContent(list[repairIdx], { content: generated }),
      document: envelopeOnlyDocument(repair.document || emptyDocument('repair_report')),
    }
    changed = true
  }
  if (!changed) return { pkg, changed: false }
  return { pkg: { ...pkg, flowVersion: FLOW_VERSION, flowNodes: list }, changed: true }
}

async function persistHealedFinishReport(albumId, album) {
  const raw =
    album && album.contentPackageJson && typeof album.contentPackageJson === 'object'
      ? album.contentPackageJson
      : {}
  const { pkg, changed } = healFinishReportPackage(raw, album)
  if (!changed) return album
  await writeFlowPackage(albumId, () => pkg)
  const { loadAlbum } = require('./service-album.service')
  return loadAlbum(albumId)
}

function albumQuoteOpts(album = {}) {
  return {
    templateId: album.templateId || '',
    serviceName: album.serviceName || '',
  }
}

function quoteCopyForAlbum(album, existingCopy = '') {
  const prev = String(existingCopy || '').trim()
  if (prev) return prev
  return resolveQuoteConfirmCopy(albumQuoteOpts(album))
}

function readRawContentPackage(album) {
  if (!album || !album.contentPackageJson || typeof album.contentPackageJson !== 'object') {
    return {}
  }
  return { ...album.contentPackageJson }
}

function readFlowVersion(album) {
  const pkg = readRawContentPackage(album)
  const v = Number(pkg.flowVersion)
  return Number.isFinite(v) ? v : 0
}

function readFlowNodesRaw(album) {
  const pkg = readRawContentPackage(album)
  return Array.isArray(pkg.flowNodes) ? pkg.flowNodes : []
}

function sortFlowNodes(nodes = []) {
  return nodes.slice().sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
}

function resolveDocumentStatusLabel(doc = {}) {
  if (!doc) return '待填写'
  const status = String(doc.status || 'draft')
  if (status === 'confirmed') {
    if (doc.confirmedBy === 'owner') return '车主已确认'
    if (doc.confirmedBy === 'merchant_proxy') return '商家代确认'
    return '已确认'
  }
  if (status === 'delivered') return '已送达'
  if (status === 'pending_confirm') return '待车主确认'
  if (status === 'cancelled') {
    return String(doc.cancelledBy || '') === 'owner' ? '车主未同意' : '门店已取消'
  }
  if (status === 'draft' && String(doc.ownerRejectReason || '').trim()) return '车主未同意'
  if (status === 'in_progress') return '施工中'
  if (status === 'sent') return '已发送车主'
  // draft：商家面不标「草稿」
  return ''
}

function mediaPathKey(url) {
  const bare = String(url || '')
    .trim()
    .split('?')[0]
    .split('#')[0]
  if (!bare) return ''
  const mark = '/uploads/'
  const at = bare.lastIndexOf(mark)
  if (at >= 0) return bare.slice(at + mark.length)
  return bare
}

function collectNodePhotoList(node, albumNodes = []) {
  const seen = {}
  const out = []
  const push = (raw, caption = '') => {
    const url = String(
      typeof raw === 'object' && raw ? raw.url || raw.rawUrl || '' : raw || '',
    ).trim()
    if (!url) return
    const key = mediaPathKey(url)
    if (!key || seen[key]) return
    seen[key] = true
    out.push({
      url,
      caption: String(
        (typeof raw === 'object' && raw && raw.caption) || caption || '',
      ).trim(),
    })
  }
  const draft = contentOfFlowNode(node)
  // 接车留证唯一真源：pendingImages
  if (node && node.kind === 'intake') {
    ;(Array.isArray(draft.pendingImages) ? draft.pendingImages : []).forEach((img) => push(img))
    return out
  }
  ;(Array.isArray(draft.pendingImages) ? draft.pendingImages : []).forEach((img) => push(img))
  ;(Array.isArray(draft.findings) ? draft.findings : []).forEach((item) => {
    const shots =
      Array.isArray(item && item.images) && item.images.length
        ? item.images
        : item && item.url
          ? [item]
          : []
    shots.forEach((img) => push(img, item && item.partName))
  })
  // 交车：验收清单逐行图片（含外观末行；只认节点 content，不读 album.nodes stage_*）
  if (node && node.kind === 'delivery_photos') {
    ;(Array.isArray(draft.acceptanceItems) ? draft.acceptanceItems : []).forEach((item) => {
      const label = item && item.kind === 'exterior' ? '整车外观' : item && item.name
      ;(Array.isArray(item && item.images) ? item.images : []).forEach((img) => push(img, label))
    })
  }
  return out
}

function countPhotosForFlowNode(node, albumNodes = []) {
  // 完工照：验收清单逐行图片（含外观行）都以 content 字段为准
  if (node && node.kind === 'delivery_photos') {
    const draft = contentOfFlowNode(node)
    const acceptance = (Array.isArray(draft.acceptanceItems) ? draft.acceptanceItems : []).reduce(
      (sum, item) => sum + (Array.isArray(item && item.images) ? item.images.length : 0),
      0,
    )
    if (acceptance > 0) return acceptance
  }
  return collectNodePhotoList(node, albumNodes).length
}

function collectPreviewImages(node, albumNodes = []) {
  return collectNodePhotoList(node, albumNodes)
}

/** 报价类节点（含旧数据的 addon_quote_confirm） */
function isQuoteNodeOf(node) {
  return Boolean(node && (node.kind === 'quote_confirm' || node.kind === 'addon_quote_confirm'))
}

function isAddonQuoteNode(node) {
  if (!isQuoteNodeOf(node)) return false
  return String(node.insertedReason || '') === 'addon' || node.kind === 'addon_quote_confirm'
}

function buildAdviceFingerprints(album) {
  if (!album) {
    return { quote: '', quotes: {}, intake: '', work: '', works: {}, inspect: '', delivery: '' }
  }
  let quote = ''
  let intake = ''
  let work = ''
  let inspect = ''
  let delivery = ''
  const quotes = {}
  const works = {}
  try {
    const { buildAssistFingerprint } = require('./quote-assist.service')
    // 每个报价节点（首次 + 补充报价）各自一份指纹，避免拿首次报价的指纹判 addon 是否过期
    const quoteNodes = sortFlowNodes(readFlowNodesRaw(album)).filter(isQuoteNodeOf)
    quoteNodes.forEach((node) => {
      quotes[node.id] = buildAssistFingerprint(album, node)
    })
    const firstQuote = quoteNodes.find((node) => !node.insertedReason)
    quote = (firstQuote && quotes[firstQuote.id]) || buildAssistFingerprint(album)
  } catch (_) {
    /* ignore */
  }
  try {
    const { buildFingerprint } = require('./intake-advice.service')
    intake = buildFingerprint(album)
  } catch (_) {
    /* ignore */
  }
  try {
    const { fingerprintFor, contextOf } = require('./step-advice.service')
    // 施工节点各自一份指纹：补充施工只看自己的报价单与本节点施工项
    sortFlowNodes(readFlowNodesRaw(album))
      .filter((node) => node && node.kind === 'work')
      .forEach((node) => {
        works[node.id] = fingerprintFor('work', contextOf(album, {}, { nodeId: node.id }))
      })
    const ctx = contextOf(album)
    work = fingerprintFor('work', ctx)
    inspect = fingerprintFor('inspect', ctx)
    delivery = fingerprintFor('delivery', ctx)
  } catch (_) {
    /* ignore */
  }
  return { quote, quotes, intake, work, works, inspect, delivery }
}

/** 读侧重签原图：小程序 <image> 无法带 Bearer；库内应是裸 URL */
function resignMediaUrlsForView(value, depth = 0) {
  const { resolveClientReadableMediaUrl } = require('../lib/media-storage')
  if (depth > 24 || value == null) return value
  if (typeof value === 'string') {
    if (/\/media\/files\/uploads\//i.test(value)) {
      return resolveClientReadableMediaUrl(value) || value
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => resignMediaUrlsForView(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out = Array.isArray(value) ? [] : { ...value }
    Object.keys(value).forEach((key) => {
      out[key] = resignMediaUrlsForView(value[key], depth + 1)
    })
    return out
  }
  return value
}

function resignPhotoDraftForView(draft) {
  if (!draft || typeof draft !== 'object') return draft || {}
  return resignMediaUrlsForView(draft)
}

function mapFlowNodeForView(node, albumNodes = [], adviceFingerprints = null) {
  const meta = getFlowKindMeta(node.kind) || {}
  const photo = isPhotoFlowNode(node)
  const needConfirm = requiresOwnerConfirm(node)
  const fps = adviceFingerprints || {}
  // 报价指纹按节点取：补充报价用自己的指纹判断是否过期
  const quoteContentFp = isAddonQuoteNode(node)
    ? String((fps.quotes && fps.quotes[node.id]) || '')
    : String(fps.quote || '')
  const intakeContentFp = String(fps.intake || '')
  const stepContentFp = (kind) => String(fps[kind] || '')

  return {
    id: node.id,
    kind: node.kind,
    nodeCategory: node.nodeCategory,
    sortOrder: node.sortOrder,
    title:
      String(node.insertedReason || '') === 'addon' &&
      (node.kind === 'quote_confirm' || node.kind === 'addon_quote_confirm')
        ? '施工中新发现'
        : node.title || meta.title || '',
    status: node.status || 'pending',
    note: node.note || '',
    content: resignPhotoDraftForView(normalizeNodeContent(contentOfFlowNode(node))),
    photoTips: meta.photoTips || '',
    captionPlaceholder: meta.captionPlaceholder || '',
    description: meta.description || '',
    photoCount: photo ? countPhotosForFlowNode(node, albumNodes) : 0,
    previewImages: photo ? collectPreviewImages(node, albumNodes) : [],
    aiReview: sanitizeAiReviewForView(node.aiReview),
    // 报告快照：商家预览与车主端同读（未发送时为空）
    renderDoc: renderDocOf(node),
    quoteAssist: (() => {
      try {
        const { sanitizeQuoteAssistForView } = require('./quote-assist.service')
        return sanitizeQuoteAssistForView(node.quoteAssist, {
          contentFingerprint: quoteContentFp,
        })
      } catch (_) {
        return null
      }
    })(),
    intakeAdvice: (() => {
      try {
        const { sanitizeIntakeAdviceForView } = require('./intake-advice.service')
        return sanitizeIntakeAdviceForView(node.intakeAdvice, {
          contentFingerprint: intakeContentFp,
        })
      } catch (_) {
        return null
      }
    })(),
    workAdvice: (() => {
      try {
        const { sanitizeStepAdviceForView } = require('./step-advice.service')
        // 施工建议按节点存：补充施工的指纹只算它自己的报价单与施工项
        const workFp = String((fps.works && fps.works[node.id]) || fps.work || '')
        return sanitizeStepAdviceForView(node.workAdvice, 'work', {
          contentFingerprint: workFp,
        })
      } catch (_) {
        return null
      }
    })(),
    inspectionAdvice: (() => {
      try {
        const { sanitizeStepAdviceForView } = require('./step-advice.service')
        return sanitizeStepAdviceForView(node.inspectionAdvice, 'inspect', {
          contentFingerprint: stepContentFp('inspect'),
        })
      } catch (_) {
        return null
      }
    })(),
    deliveryAdvice: (() => {
      try {
        const { sanitizeStepAdviceForView } = require('./step-advice.service')
        return sanitizeStepAdviceForView(node.deliveryAdvice, 'delivery', {
          contentFingerprint: stepContentFp('delivery'),
        })
      } catch (_) {
        return null
      }
    })(),
    summary: photo
      ? countPhotosForFlowNode(node, albumNodes) > 0
        ? `已拍 ${countPhotosForFlowNode(node, albumNodes)} 张`
        : '待上传照片'
      : resolveDocumentStatusLabel(node.document),
    // 拍照节点也可带定稿 document（接车发出、工单定稿等）；不得因 nodeCategory=photo 剥掉
    document: node.document
      ? {
          ...resignMediaUrlsForView(envelopeOnlyDocument(node.document)),
          statusLabel: resolveDocumentStatusLabel(node.document),
          requiresConfirm: needConfirm,
        }
      : null,
    segmentLabel: node.segmentLabel || '',
    insertedReason: node.insertedReason || '',
    parentNodeId: node.parentNodeId || '',
    isDone: isFlowNodeDone({
      ...node,
      document: node.document
        ? { ...node.document, requiresConfirm: needConfirm }
        : null,
    }),
  }
}

function deliveryReportSent(nodes) {
  const report = (nodes || []).find((node) => node && node.kind === 'repair_report')
  const status = String((report && report.document && report.document.status) || '')
  return status === 'pending_confirm' || status === 'confirmed' || status === 'delivered'
}

/** 报告已发后补充施工：保留已发版本，标记需出修订版 */
function markFinishReportNeedsRevision(nodes) {
  return (nodes || []).map((node) => {
    if (!node || node.kind !== 'repair_report') return node
    const document =
      node.document && typeof node.document === 'object'
        ? node.document
        : emptyDocument('repair_report')
    return {
      ...writeNodeContent(node, { content: { needsRevision: true } }),
      document,
    }
  })
}

function unlockNextNode(nodes, index) {
  const next = nodes[index + 1]
  if (next && (next.status === 'locked' || next.status === 'pending')) {
    next.status = 'in_progress'
  }
  return nodes
}

function unlockAfterWorkComplete(nodes, index) {
  for (let i = index + 1; i < nodes.length; i += 1) {
    const next = nodes[i]
    if (!next || next.status === 'completed') continue
    if (next.kind === 'quote_confirm' && String(next.insertedReason || '') === 'addon') continue
    if (next.kind === 'work' && String(next.insertedReason || '') === 'addon') continue
    if (next.status === 'locked' || next.status === 'pending') next.status = 'in_progress'
    return nodes
  }
  return nodes
}

// 已下线的节点类型：读侧滤除，库里的旧节点不动（可逆）
// - warranty：质保并入完工确认
// - work_order：工单不再由报价派生，改由 work 节点如实记录施工过程
const DROPPED_FLOW_KINDS = {
  warranty: true,
  work_order: true,
}

function migrateFlowPackage(pkg = {}, albumNodes = []) {
  const version = Number(pkg.flowVersion) || 0
  if (version >= FLOW_VERSION && Array.isArray(pkg.flowNodes) && pkg.flowNodes.length) {
    const cleaned = pkg.flowNodes
      .filter((n) => !DROPPED_FLOW_KINDS[n.kind])
      .map((n) => {
        const meta = getFlowKindMeta(n.kind)
        if (!meta) return n
        return {
          ...n,
          title: meta.title || n.title,
        }
      })
    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: cleaned }
  }

  if (version >= 3 && Array.isArray(pkg.flowNodes) && pkg.flowNodes.length) {
    const cleaned = pkg.flowNodes
      .filter((n) => !DROPPED_FLOW_KINDS[n.kind])
      .map((n) => {
        const meta = getFlowKindMeta(n.kind)
        return {
          ...n,
          title: (meta && meta.title) || n.title,
        }
      })
    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: cleaned }
  }

  const fresh = buildStandardFlowNodes()
  return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: fresh }
}

/** 已确认报价（含增项方案）的金额合计 */
function collectConfirmedQuoteTotal(nodes = []) {
  return (nodes || [])
    .filter(
      (n) =>
        (n.kind === 'quote_confirm' || n.kind === 'addon_quote_confirm') &&
        String((n.document && n.document.status) || '') === 'confirmed',
    )
    .reduce((sum, n) => {
      const lines = contentOfFlowNode(n).lines || []
      if (!Array.isArray(lines)) return sum
      // 车主暂缓 / 拒绝的行不计入交车合计
      return (
        sum +
        lines.reduce(
          (s, line) =>
            quoteLineAgreed(line) ? s + (Number(line && line.amount) || 0) : s,
          0,
        )
      )
    }, 0)
}

/** 交车报告行金额：按报价行挂上，不用工单存量 amount */
function attachQuoteAmountsToWorkItems(workItems = [], nodes = []) {
  const byId = new Map()
  const byName = new Map()
  ;(nodes || []).forEach((n) => {
    if (n.kind !== 'quote_confirm' && n.kind !== 'addon_quote_confirm') return
    if (String((n.document && n.document.status) || '') !== 'confirmed') return
    const lines = contentOfFlowNode(n).lines || []
    ;(Array.isArray(lines) ? lines : []).forEach((line) => {
      if (!quoteLineAgreed(line)) return
      const id = String((line && line.id) || '').trim()
      const name = String((line && line.name) || '').trim()
      const amount = parseAmount(line && line.amount)
      if (amount == null) return
      if (id && !byId.has(id)) byId.set(id, amount)
      if (name && !byName.has(name)) byName.set(name, amount)
    })
  })
  return (workItems || []).map((item) => {
    const id = String((item && item.quoteLineId) || '').trim()
    const name = String((item && item.name) || '').trim()
    let fromQuote = null
    if (id && byId.has(id)) fromQuote = byId.get(id)
    else if (name && byName.has(name)) fromQuote = byName.get(name)
    return {
      ...item,
      amount: fromQuote == null ? 0 : fromQuote,
    }
  })
}

/** 工单正文以施工记录为准 */
function workRecordsFromNode(n) {
  const findings =
    (Array.isArray(contentOfFlowNode(n).findings) && contentOfFlowNode(n).findings) || []
  return findings.map(mapWorkFindingToReportItem).filter(Boolean)
}

/** 完工报告的施工项：取自工单（work 节点）如实登记的施工记录，不再由报价派生 */
function collectAllWorkOrderItems(nodes = []) {
  // 返工是新开施工节点重新做一遍，报告如实记录两次，返工那一次打「返工」标记
  return (nodes || [])
    .filter((n) => n && n.kind === 'work')
    .flatMap((node) => {
      const rework = String(node.insertedReason || '') === 'rework'
      return workRecordsFromNode(node).map((row) => ({ ...row, rework }))
    })
}

/** 工单条目 → 完工报告施工项。金额不由工单带；交车时再按报价挂上。 */
function mapWorkFindingToReportItem(row = {}) {
  const name = String(row.partName || '').trim()
  const note = String(row.caption || '').trim()
  const material = String(row.material || '').trim()
  const brand = String(row.brand || '').trim()
  const qty = String(row.qty || '').trim()
  if (!name && !note && !material) return null
  const images = []
  const seen = new Set()
  const pushImg = (raw) => {
    const url = String(
      typeof raw === 'object' && raw ? raw.url || raw.src || raw.rawUrl || '' : raw || '',
    ).trim()
    if (!url || seen.has(url)) return
    seen.add(url)
    const imageId =
      typeof raw === 'object' && raw ? String(raw.imageId || raw.id || '').trim() : ''
    images.push(imageId ? { url, imageId } : { url })
  }
  ;(Array.isArray(row.images) ? row.images : []).forEach(pushImg)
  if (!images.length && row.url) pushImg(row)
  return {
    name,
    brand,
    material,
    qty,
    note,
    images,
    quoteLineId: String(row.quoteLineId || '').trim(),
    amount: 0,
  }
}

function renumberSortOrders(nodes = []) {
  nodes.forEach((n, i) => {
    n.sortOrder = i
  })
  return nodes
}

/** 从节点上收集挂图 URL（进行中 + 报告载荷） */
function collectMediaUrlsFromFlowNode(node) {
  const urls = []
  const walk = (value, depth = 0) => {
    if (depth > 20 || value == null) return
    if (typeof value === 'string') {
      if (/\/media\/files\/uploads\//i.test(value)) urls.push(value)
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, depth + 1))
      return
    }
    if (typeof value === 'object') {
      ;['url', 'src', 'rawUrl'].forEach((key) => {
        if (value[key]) walk(value[key], depth + 1)
      })
      Object.keys(value).forEach((key) => {
        if (key === 'url' || key === 'src' || key === 'rawUrl') return
        walk(value[key], depth + 1)
      })
    }
  }
  walk(node && node.content)
  return urls
}

async function syncFlowPackageAlbumOwnership(albumId, pkg) {
  const { ensureAlbumOwnsMediaUrls } = require('./service-album.service')
  const nodes = sortFlowNodes(Array.isArray(pkg && pkg.flowNodes) ? pkg.flowNodes : [])
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]
    const nodeId = String((node && node.id) || '').trim()
    if (!nodeId) continue
    const urls = collectMediaUrlsFromFlowNode(node)
    if (!urls.length) continue
    await ensureAlbumOwnsMediaUrls(albumId, nodeId, urls, {
      title: node.title || node.kind || nodeId,
      sortOrder: Number(node.sortOrder) || i,
    })
  }
}

async function writeFlowPackage(albumId, mutator) {
  const { stripMediaAccessQueryDeep } = require('../lib/media-signed-url')
  const { countAllFlowPhotos } = require('../utils/flow-public-media')
  const album = await prisma.album.findUnique({ where: { id: albumId } })
  if (!album) {
    const err = new Error('相册不存在')
    err.status = 404
    throw err
  }
  const pkg = readRawContentPackage(album)
  let next = mutator(pkg) || pkg
  next.flowVersion = FLOW_VERSION
  // 库内不存短期门票；读侧再签。禁止在此整理旧数据。
  next = stripMediaAccessQueryDeep(next)
  // 流程相册的图片数真源在节点袋里：每次落库同步回 imageCount 列，
  // 否则「我的」列表、待评价计数等仍按旧列过滤，流程相册会被当成没有图片。
  const imageCount = countAllFlowPhotos({ contentPackageJson: next })
  await prisma.album.update({
    where: { id: albumId },
    data: { contentPackageJson: next, imageCount },
  })
  try {
    await syncFlowPackageAlbumOwnership(albumId, next)
  } catch (e) {
    console.warn('[flow] album media ownership sync failed', albumId, e && e.message)
  }
  return next
}

async function persistIntakeVehicleFields(albumId, prevVehicle, draft) {
  const { normalizeVehicleJson } = require('./service-album.service')
  if (!draft || typeof draft !== 'object') return
  const brand = String(draft.vehicleBrand || '').trim()
  const series = String(draft.vehicleSeries || '').trim()
  const modelYear = String(draft.vehicleYear || '').trim()
  const next = normalizeVehicleJson({
    ...(prevVehicle || {}),
    ...(brand ? { brand } : {}),
    ...(series ? { series } : {}),
    ...(modelYear ? { modelYear } : {}),
  })
  await prisma.album.update({
    where: { id: albumId },
    data: { vehicleJson: next },
  })
}

async function initFlowOnAlbum(albumId) {
  return writeFlowPackage(albumId, (pkg) => migrateFlowPackage(pkg, []))
}

function buildFlowView(album, albumNodes = []) {
  const flowVersion = readFlowVersion(album)
  const rawNodes = sortFlowNodes(readFlowNodesRaw(album))
  const adviceFingerprints = buildAdviceFingerprints(album)
  const flowNodes = rawNodes.map((node) => mapFlowNodeForView(node, albumNodes, adviceFingerprints))
  const progress = buildFlowProgressView(flowNodes)
  const active = progress.activeNode
    ? {
        ...progress.activeNode,
        ctaText: isPhotoFlowNode(progress.activeNode)
          ? '上传照片并确认'
          : progress.activeNode.kind === 'inspection_report'
            ? '通知车主'
            : progress.activeNode.document?.requiresConfirm
              ? '填写并发送车主确认'
              : '查看并填写',
      }
    : null

  return {
    flowVersion,
    flowNodes,
    progress: {
      ...progress,
      activeNode: active,
    },
    usesFlowTimeline: flowVersion >= 1 && flowNodes.length > 0,
  }
}

async function ensureFlowPackage(albumId, album, albumNodes) {
  const flowVersion = readFlowVersion(album)
  if (flowVersion >= FLOW_VERSION) return album
  await writeFlowPackage(albumId, (pkg) => migrateFlowPackage(pkg, albumNodes))
  return prisma.album.findUnique({ where: { id: albumId } })
}

/** 报告送达后解锁报价节点；报价行只由店员手填，不再按检测结果预填 */
async function healQuoteUnlockAfterReport(albumId, album = null) {
  const { loadAlbum } = require('./service-album.service')
  const row = album || (await loadAlbum(albumId))
  await writeFlowPackage(albumId, (pkg) => {
    const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    const reportIdx = nodes.findIndex((n) => n.kind === 'inspection_report')
    const quoteIdx = nodes.findIndex((n) => n.kind === 'quote_confirm' && !n.insertedReason)
    if (reportIdx < 0 || quoteIdx < 0) return pkg

    const report = nodes[reportIdx]
    const quote = nodes[quoteIdx]
    const reportDoc = report.document || {}
    const delivered = reportDoc.status === 'delivered' || report.status === 'completed'
    const quoteLocked = quote.status === 'locked' || quote.status === 'pending'
    if (!delivered || !quoteLocked) return pkg

    const prevQuoteDoc = quote.document || emptyDocument('quote_confirm')
    const prevQuoteContent = contentOfFlowNode(quote)
    const quoteContent = mergeNodeContent(prevQuoteContent, {
      lines: prevQuoteContent.lines,
      confirmCopy: quoteCopyForAlbum(row, prevQuoteContent.confirmCopy),
    })
    nodes[quoteIdx] = {
      ...quote,
      status: 'in_progress',
      content: quoteContent,
      document: envelopeOnlyDocument({ ...prevQuoteDoc, status: 'draft' }),
    }

    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes }
  })
}

async function healOpenAddonBesideWork(albumId) {
  await writeFlowPackage(albumId, (pkg) => {
    const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    const healed = healAddonWorkLocks(nodes)
    if (!healed.changed) return pkg
    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: healed.nodes }
  })
}

/** 接车已发出但未 completed / 未解锁检测：打开进度时收口 */
async function healIntakeSentUnlock(albumId) {
  const { isDocSentToOwner } = require('../../vendor/shared/utils/flow-stage-locks')
  await writeFlowPackage(albumId, (pkg) => {
    const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    const idx = nodes.findIndex(
      (n) => n && (n.kind === 'intake' || n.kind === 'intake_inspection'),
    )
    if (idx < 0) return pkg
    const node = nodes[idx]
    if (!isDocSentToOwner(node.document)) return pkg
    let changed = false
    if (String(node.status || '') !== 'completed') {
      nodes[idx] = { ...node, status: 'completed' }
      changed = true
    }
    const next = nodes[idx + 1]
    if (next && (next.status === 'locked' || next.status === 'pending')) {
      nodes[idx + 1] = { ...next, status: 'in_progress' }
      changed = true
    }
    return changed ? { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes } : pkg
  })
}

async function getMerchantAlbumFlow(albumId, storeId, merchantId = '') {
  const { loadAlbum, assertMerchantAlbum, mapNodesForView } = require('./service-album.service')
  const { stripMediaAccessQueryDeep } = require('../lib/media-signed-url')
  let album = await loadAlbum(albumId)
  assertMerchantAlbum(album, storeId, merchantId)
  try {
    album = await persistHealedFinishReport(albumId, album)
  } catch (e) {
    console.warn('[flow] heal intake/finish on getFlow failed', albumId, e && e.message)
  }
  let nodes = mapNodesForView(album)
  if (readFlowVersion(album) < 1) {
    await initFlowOnAlbum(albumId)
  } else if (readFlowVersion(album) < FLOW_VERSION) {
    album = await ensureFlowPackage(albumId, album, nodes)
    nodes = mapNodesForView(album)
  }
  // 存量：剥库内签名 + 补相册挂图归属（编辑态不是第二媒体对象）
  try {
    const rawPkg = readRawContentPackage(album)
    const stripped = stripMediaAccessQueryDeep(rawPkg)
    const before = JSON.stringify(rawPkg)
    const after = JSON.stringify(stripped)
    if (before !== after) {
      const { countAllFlowPhotos } = require('../utils/flow-public-media')
      await prisma.album.update({
        where: { id: albumId },
        data: {
          contentPackageJson: { ...stripped, flowVersion: FLOW_VERSION },
          imageCount: countAllFlowPhotos({ contentPackageJson: stripped }),
        },
      })
      album = await loadAlbum(albumId)
    }
    await syncFlowPackageAlbumOwnership(albumId, stripped)
  } catch (e) {
    console.warn('[flow] heal media ownership on getFlow failed', albumId, e && e.message)
  }
  await healQuoteUnlockAfterReport(albumId, album)
  album = await loadAlbum(albumId)
  nodes = mapNodesForView(album)
  try {
    const { queueQuoteAssistGenerate } = require('./quote-assist.service')
    // 每个报价节点（首次 + 各补充报价）各自恢复未完成的分析
    sortFlowNodes(readFlowNodesRaw(album))
      .filter(isQuoteNodeOf)
      .forEach((item) => {
        const assistStatus = String((item.quoteAssist && item.quoteAssist.status) || '')
        if (assistStatus === 'queued' || assistStatus === 'running') {
          queueQuoteAssistGenerate({ albumId, merchantId, nodeId: item.id })
        }
      })
    const intakeRaw = sortFlowNodes(readFlowNodesRaw(album)).find(
      (item) => item && (item.kind === 'intake' || item.kind === 'intake_inspection'),
    )
    const adviceStatus = String(
      (intakeRaw && intakeRaw.intakeAdvice && intakeRaw.intakeAdvice.status) || '',
    )
    if (adviceStatus === 'queued' || adviceStatus === 'running') {
      const { runIntakeAdviceJob } = require('./intake-advice.service')
      runIntakeAdviceJob(album.id).catch(() => {})
    }
  } catch (_) {
    /* ignore */
  }
  await healOpenAddonBesideWork(albumId)
  await healIntakeSentUnlock(albumId)
  nodes = mapNodesForView(album)
  const {
    resolveCapabilityForMerchant,
    publicNodeAiReviewCapability,
  } = require('./node-ai-review.service')
  const capability = await resolveCapabilityForMerchant(merchantId)
  return {
    albumId,
    ...buildFlowView(album, nodes),
    editable: !album.completedAt,
    nodeAiReview: publicNodeAiReviewCapability(capability),
  }
}

async function updateFlowNode(albumId, storeId, nodeId, payload = {}, merchantId = '') {
  const { loadAlbum, assertMerchantAlbum, assertAlbumContentEditable, mapNodesForView } =
    require('./service-album.service')
  const album = await loadAlbum(albumId)
  assertMerchantAlbum(album, storeId, merchantId)
  assertAlbumContentEditable(album)

  const id = String(nodeId || '').trim()
  if (!id) {
    const err = new Error('缺少节点 ID')
    err.status = 400
    throw err
  }

  let unlockedNext = false
  let intakeDraft = null

  const previewNodes = sortFlowNodes(readFlowNodesRaw(album))
  const preview = previewNodes.find((n) => n && n.id === id)
  if (!preview) {
    const err = new Error('节点不存在')
    err.status = 404
    throw err
  }
  const previewDocStatus = String((preview.document && preview.document.status) || '')
  const {
    isNodeEditFrozen,
    familyOfKind,
    freezeMessage,
  } = require('../../vendor/shared/utils/flow-stage-locks')
  const editFamily = familyOfKind(preview.kind, preview)
  if (
    (payload.content != null || payload.document) &&
    isNodeEditFrozen(previewNodes, preview) &&
    !payload.startIntakeAdvice &&
    !payload.startWorkAdvice &&
    !payload.startInspectionAdvice &&
    !payload.startQuoteAssist &&
    !payload.startAiReview
  ) {
    const err = new Error(freezeMessage(editFamily === 'addon' ? 'addon' : editFamily))
    err.status = 409
    throw err
  }
  if (
    preview.status === 'completed' &&
    isPhotoFlowNode(preview) &&
    payload.content != null
  ) {
    if (isNodeEditFrozen(previewNodes, preview)) {
      const err = new Error(freezeMessage(editFamily))
      err.status = 409
      throw err
    }
  }
  if (
    payload.document &&
    (previewDocStatus === 'pending_confirm' ||
      previewDocStatus === 'confirmed' ||
      previewDocStatus === 'delivered' ||
      previewDocStatus === 'cancelled')
  ) {
    const err = new Error('已发给车主，不能再改')
    err.status = 409
    throw err
  }

  const forceAdviceRefresh = Boolean(payload.forceRefresh || payload.force_refresh)

  if (payload.startIntakeAdvice) {
    const { queueIntakeAdviceIfNeeded } = require('./intake-advice.service')
    const startAlbum = await loadAlbum(albumId)
    const queued = await queueIntakeAdviceIfNeeded(startAlbum, merchantId, {
      force: forceAdviceRefresh,
    })
    const fresh = await loadAlbum(albumId)
    const startNode = sortFlowNodes(readFlowNodesRaw(fresh)).find((n) => n && n.id === id)
    const viewNodes = mapNodesForView(fresh)
    const adviceFingerprints = buildAdviceFingerprints(fresh)
    return {
      queued: Boolean(queued && queued.queued),
      reuse: Boolean(queued && queued.reuse),
      stale: Boolean(queued && queued.stale),
      nextAction: 'intake_advice',
      unlockedNext: false,
      node: startNode ? mapFlowNodeForView(startNode, viewNodes, adviceFingerprints) : null,
    }
  }

  if (payload.startWorkAdvice || payload.startInspectionAdvice) {
    const kind = payload.startWorkAdvice ? 'work' : 'inspect'
    const {
      queueWorkAdviceIfNeeded,
      queueInspectionAdviceIfNeeded,
    } = require('./step-advice.service')
    const startAlbum = await loadAlbum(albumId)
    // 施工 AI 跟节点绑定：补充施工只分析自己的补充报价单与本节点施工项
    const queueOpts = { force: forceAdviceRefresh, nodeId: kind === 'work' ? id : '' }
    const queued = kind === 'work'
      ? await queueWorkAdviceIfNeeded(startAlbum, queueOpts)
      : await queueInspectionAdviceIfNeeded(startAlbum, queueOpts)
    const fresh = await loadAlbum(albumId)
    const startNode = sortFlowNodes(readFlowNodesRaw(fresh)).find((n) => n && n.id === id)
    const viewNodes = mapNodesForView(fresh)
    const adviceFingerprints = buildAdviceFingerprints(fresh)
    return {
      queued: Boolean(queued && queued.queued),
      reuse: Boolean(queued && queued.reuse),
      stale: Boolean(queued && queued.stale),
      nextAction: kind === 'work' ? 'work_advice' : 'inspection_advice',
      unlockedNext: false,
      node: startNode ? mapFlowNodeForView(startNode, viewNodes, adviceFingerprints) : null,
    }
  }

  if (payload.startQuoteAssist) {
    if (payload.content != null) {
      await writeFlowPackage(albumId, (pkg) => {
        const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
        const index = nodes.findIndex((n) => n.id === id)
        if (index < 0) return pkg
        const prev = nodes[index]
        if (prev.kind === 'quote_confirm' || prev.kind === 'inspection_report') {
          nodes[index] = {
            ...writeNodeContent(prev, { content: payload.content }),
            document: {
              ...(prev.document || {}),
              status: 'draft',
            },
          }
        }
        return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes }
      })
    }
    const { queueQuoteAssistIfNeeded } = require('./quote-assist.service')
    const startAlbum = await loadAlbum(albumId)
    const queued = await queueQuoteAssistIfNeeded(startAlbum, merchantId, {
      force: forceAdviceRefresh,
      // 报价 AI 跟节点绑定：首次报价与各补充报价各自生成、各自保存
      nodeId: id,
    })
    const fresh = await loadAlbum(albumId)
    const startNode = sortFlowNodes(readFlowNodesRaw(fresh)).find((n) => n && n.id === id)
    const viewNodes = mapNodesForView(fresh)
    const adviceFingerprints = buildAdviceFingerprints(fresh)
    return {
      queued: Boolean(queued && queued.queued),
      reuse: Boolean(queued && queued.reuse),
      stale: Boolean(queued && queued.stale),
      nextAction: 'quote_assist',
      unlockedNext: false,
      node: startNode ? mapFlowNodeForView(startNode, viewNodes, adviceFingerprints) : null,
    }
  }

  if (payload.startAiReview && String((payload.document && payload.document.status) || '') !== 'pending_confirm') {
    if (payload.content != null) {
      await writeFlowPackage(albumId, (pkg) => {
        const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
        const index = nodes.findIndex((n) => n.id === id)
        if (index < 0) return pkg
        const prev = nodes[index]
        nodes[index] = {
          ...writeNodeContent(prev, { content: payload.content }),
          document: {
            ...(prev.document || {}),
            status: 'draft',
          },
        }
        return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes }
      })
    }
    const { maybeStartAiReview } = require('./node-ai-review.service')
    const startAlbum = await loadAlbum(albumId)
    const startNode = sortFlowNodes(readFlowNodesRaw(startAlbum)).find((n) => n && n.id === id)
    const started = await maybeStartAiReview({
      album: startAlbum,
      node: startNode || preview,
      merchantId,
      payload,
    })
    if (started) {
      const viewNodes = mapNodesForView(startAlbum)
      return {
        ...started,
        unlockedNext: false,
        node: startNode ? mapFlowNodeForView(startNode, viewNodes) : null,
      }
    }
  }

  const notifying =
    payload.document &&
    String(payload.document.status || '') === 'pending_confirm' &&
    preview.kind !== 'intake' &&
    preview.kind !== 'intake_inspection'
  // 以「这次是不是发给车主看」为准：凡是发给车主的单据，发出前都过一遍检查。
  // 不按单据类型枚举，新增单据类型自动纳入；类型只决定发前必填校验与检查口径
  if (notifying) {
    const mergedPayload = {
      ...contentOfFlowNode(preview),
      ...((payload.content && typeof payload.content === 'object' && payload.content) || {}),
    }
    if (preview.kind === 'quote_confirm') {
      const isAddon = String(preview.insertedReason || '') === 'addon'
      const gaps = collectQuoteConfirmGaps(mergedPayload, isAddon ? { requireDiscovery: true } : {})
      if (gaps.length) {
        const err = new Error(gaps[0] || (isAddon ? '请先补全新发现和报价' : '请先填写方案金额'))
        err.status = 400
        throw err
      }
    }
    await writeFlowPackage(albumId, (pkg) => {
      const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
      const index = nodes.findIndex((n) => n.id === id)
      if (index < 0) return pkg
      const prev = nodes[index]
      nodes[index] = {
        ...writeNodeContent(prev, { content: mergedPayload }),
        document: {
          ...(prev.document || {}),
          status: 'draft',
        },
      }
      return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes }
    })
    const { maybeHoldNotifyForAiReview } = require('./node-ai-review.service')
    const holdAlbum = await loadAlbum(albumId)
    const holdNode = sortFlowNodes(readFlowNodesRaw(holdAlbum)).find((n) => n && n.id === id)
    const held = await maybeHoldNotifyForAiReview({
      album: holdAlbum,
      node: holdNode || preview,
      merchantId,
      payload,
    })
    if (held) {
      const viewNodes = mapNodesForView(holdAlbum)
      return {
        ...held,
        unlockedNext: false,
        node: holdNode ? mapFlowNodeForView(holdNode, viewNodes) : null,
      }
    }
  }

  let pendingConfirmNoticeKind = ''
  await writeFlowPackage(albumId, (pkg) => {
    const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    const index = nodes.findIndex((n) => n.id === id)
    if (index < 0) {
      const err = new Error('节点不存在')
      err.status = 404
      throw err
    }
    const prev = nodes[index]
    const nextNode = { ...prev }

    if (payload.note != null) {
      nextNode.note = String(payload.note || '').trim()
    }
    if (payload.content != null) {
      let incoming = payload.content
      const intakeLocked =
        (prev.kind === 'intake' || prev.kind === 'intake_inspection') &&
        (String(prev.status || '') === 'completed' ||
          ['delivered', 'pending_confirm', 'confirmed'].indexOf(
            String((prev.document && prev.document.status) || ''),
          ) >= 0)
      const workLocked = prev.kind === 'work' && String(prev.status || '') === 'completed'
      // 交车：任意时刻空简述/问答不得盖掉已有（定稿前后同一漏口）
      if (intakeLocked || prev.kind === 'delivery_photos') {
        incoming = keepFilledDeliveryPatch(contentOfFlowNode(prev), incoming)
      }
      if (workLocked) {
        incoming = keepFilledWorkPatch(contentOfFlowNode(prev), incoming)
      }
      Object.assign(
        nextNode,
        writeNodeContent(prev, {
          content: incoming,
        }),
      )
      if (prev.kind === 'intake' || prev.kind === 'intake_inspection') {
        intakeDraft = contentOfFlowNode(nextNode)
      }
    }
    if (payload.status != null) {
      nextNode.status = String(payload.status || '').trim() || prev.status
    }
    if (payload.document != null && (prev.document || prev.kind === 'intake' || prev.kind === 'intake_inspection')) {
      const prevDoc = nextNode.document || prev.document || emptyDocument('intake_confirm')
      let mergedPayload = {
        ...contentOfFlowNode(nextNode),
      }
      if (prev.kind === 'intake' || prev.kind === 'intake_inspection') {
        mergedPayload = sealIntakePhotosPayload(nextNode, mergedPayload)
      }
      Object.assign(nextNode, writeNodeContent(nextNode, { content: mergedPayload }))
      const nextDocStatus = String(payload.document.status || '')
      // envelopeOnlyDocument 会丢 payload 之外的快照字段，先保留再按规则处理
      const prevSnapState = {
        renderDoc: prevDoc.renderDoc || null,
        revisions: prevDoc.revisions,
        renderRevision: prevDoc.renderRevision,
        ownerRejectReason: prevDoc.ownerRejectReason,
        ownerRejectedAt: prevDoc.ownerRejectedAt,
        rejectedAt: prevDoc.rejectedAt,
        confirmedAt: prevDoc.confirmedAt,
      }
      nextNode.document = envelopeOnlyDocument({
        ...prevDoc,
        ...payload.document,
        docType: (payload.document && payload.document.docType) || prevDoc.docType || 'intake_confirm',
      })
      nextNode.document = { ...nextNode.document, ...prevSnapState }
      if (nextDocStatus === 'pending_confirm') {
        if (
          String((prev.document && prev.document.status) || '') !== 'pending_confirm' &&
          (prev.kind === 'quote_confirm' ||
            prev.kind === 'addon_quote_confirm' ||
            prev.kind === 'repair_report')
        ) {
          pendingConfirmNoticeKind = prev.kind
        }
        // 车主拒绝过上一版才归档；商家自己撤回/重发不产生新版本
        nextNode.document = archiveRenderDocIfNeeded(
          nextNode.document,
          contentOfFlowNode(nextNode),
        )
        nextNode.document.ownerRejectReason = ''
        nextNode.document.ownerRejectedAt = ''
        nextNode.document.rejectedAt = ''
        if (nextNode.document.statusLabel === '车主未同意') nextNode.document.statusLabel = ''
      } else if (nextDocStatus === 'draft' && !String(nextNode.document.ownerRejectReason || '').trim()) {
        // 撤回编辑：未发出过的快照直接丢弃
        nextNode.document.renderDoc = null
      }
    } else if (
      payload.content != null &&
      (prev.kind === 'intake' || prev.kind === 'intake_inspection') &&
      prev.document &&
      String(prev.document.status || '') !== 'confirmed'
    ) {
      // 只改留证时：未确认的接车报告 photos 跟着节点 content 走
      const prevDoc = nextNode.document || prev.document
      nextNode.document = envelopeOnlyDocument(prevDoc)
    }
    if (payload.markComplete) {
      nextNode.status = 'completed'
      unlockNextNode(nodes, index)
      unlockedNext = true
    } else if (
      (prev.kind === 'intake' || prev.kind === 'intake_inspection') &&
      ['delivered', 'pending_confirm', 'confirmed'].indexOf(
        String((payload.document && payload.document.status) || ''),
      ) >= 0
    ) {
      // 接车「发给车主」即本步完结动作：完结 + 解锁检测，同一笔写入（顺序：接车完结 → 解锁检测）
      nextNode.status = 'completed'
      unlockNextNode(nodes, index)
      unlockedNext = true
    }

    nodes[index] = nextNode
    // 发给车主即冻结：商家预览与车主端同读这份快照
    if (String((payload.document && payload.document.status) || '') === 'pending_confirm') {
      nodes[index] = freezeNodeRenderDoc(nodes[index], album, nodes)
    }
    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes }
  })

  if (intakeDraft) {
    await persistIntakeVehicleFields(albumId, album.vehicleJson, intakeDraft)
  }

  const contentTouched = payload.content != null || payload.document != null
  if (contentTouched) {
    const { syncMediaWithFlow } = require('./media.service')
    const { collectFlowImageRefs } = require('../utils/flow-photo-mask-writeback')
    const freshForSync = await loadAlbum(albumId)
    await syncMediaWithFlow(
      albumId,
      sortFlowNodes(readFlowNodesRaw(freshForSync)),
      collectFlowImageRefs(previewNodes),
    )
  }

  const refreshed = await loadAlbum(albumId)
  const nodes = mapNodesForView(refreshed)
  const flowNodes = sortFlowNodes(readFlowNodesRaw(refreshed))
  const node = flowNodes.find((n) => n.id === id)
  if (pendingConfirmNoticeKind) {
    const { notifyAlbumDocPendingConfirm } = require('./notification.service')
    notifyAlbumDocPendingConfirm(refreshed, pendingConfirmNoticeKind).catch((e) => {
      console.warn('[notification] flow doc pending confirm', e && e.message)
    })
  }
  return {
    node: node ? mapFlowNodeForView(node, nodes) : null,
    unlockedNext,
  }
}

async function completeFlowNode(albumId, storeId, nodeId, payload = {}, merchantId = '') {
  const { loadAlbum, assertMerchantAlbum, assertAlbumContentEditable, mapNodesForView } =
    require('./service-album.service')
  let album = await loadAlbum(albumId)
  assertMerchantAlbum(album, storeId, merchantId)
  assertAlbumContentEditable(album)
  const id = String(nodeId || '').trim()
  const nodes = mapNodesForView(album)
  const rawNodes = sortFlowNodes(readFlowNodesRaw(album))
  const index = rawNodes.findIndex((n) => n.id === id)
  if (index < 0) {
    const err = new Error('节点不存在')
    err.status = 404
    throw err
  }

  const node = rawNodes[index]
  if (!isPhotoFlowNode(node)) {
    const err = new Error('仅拍照节点可确认完成')
    err.status = 400
    throw err
  }

  {
    const { isNodeEditFrozen, familyOfKind, freezeMessage, isDocSentToOwner } = require('../../vendor/shared/utils/flow-stage-locks')
    if (isNodeEditFrozen(rawNodes, node)) {
      // 存量：接车已发出但未 completed / 未解锁检测时，允许本接口收口完成并解锁下一步
      const intakeHeal =
        (node.kind === 'intake' || node.kind === 'intake_inspection') &&
        isDocSentToOwner(node.document) &&
        String(node.status || '') !== 'completed'
      if (!intakeHeal) {
        const err = new Error(freezeMessage(familyOfKind(node.kind, node)))
        err.status = 409
        throw err
      }
    }
  }

  const vehicle = album.vehicleJson || {}
  let incomingDraft = mergeNodeContent(contentOfFlowNode(node), {
    ...((payload.content || {})),
    ...(payload.chiefComplaint != null ? { chiefComplaint: payload.chiefComplaint } : {}),
    ...(payload.findings != null ? { findings: payload.findings } : {}),
    ...(payload.conclusion != null ? { conclusion: payload.conclusion } : {}),
    ...(payload.warrantyPeriod != null ? { warrantyPeriod: payload.warrantyPeriod } : {}),
    ...(payload.warrantyNotes != null ? { warrantyNotes: payload.warrantyNotes } : {}),
    ...(payload.warrantyScope != null ? { warrantyScope: payload.warrantyScope } : {}),
    ...(payload.warrantyExclusions != null
      ? { warrantyExclusions: payload.warrantyExclusions }
      : {}),
    ...(payload.confirmCopy != null ? { confirmCopy: payload.confirmCopy } : {}),
    ...(payload.acceptanceItems != null ? { acceptanceItems: payload.acceptanceItems } : {}),
    ...(payload.workDurationMinutes != null
      ? { workDurationMinutes: payload.workDurationMinutes }
      : {}),
  })
  // 交车：空验收/质保不得盖掉节点里已有内容（定稿前后都适用）
  if (node.kind === 'delivery_photos') {
    incomingDraft = keepFilledDeliveryPatch(contentOfFlowNode(node), incomingDraft)
  }

  const photoCount = countPhotosForFlowNode(
    { ...node, content: incomingDraft },
    nodes,
  )
  if (node.kind === 'intake') {
    if (!String(incomingDraft.chiefComplaint || '').trim()) {
      const err = new Error('先写车主诉求')
      err.status = 400
      throw err
    }
    if (photoCount < 1) {
      const err = new Error('请先拍留证')
      err.status = 400
      throw err
    }
  } else if (node.kind !== 'delivery_photos' && photoCount < 1) {
    // 交车节点不强制上传照片：施工过程可能已有验收照，AI 会引用施工图观察做验收判断
    const err = new Error('请至少上传 1 张过程照片')
    err.status = 400
    throw err
  }

  if (node.kind === 'inspection' || node.kind === 'intake_inspection') {
    // 主诉记在接车节点（intake），检测节点跨节点取；存量合并节点自带 chiefComplaint
    const intakeNode = rawNodes.find((n) => n && n.kind === 'intake')
    const chiefComplaint =
      node.kind === 'intake_inspection'
        ? incomingDraft.chiefComplaint
        : String(
            (intakeNode && contentOfFlowNode(intakeNode).chiefComplaint) ||
              incomingDraft.chiefComplaint ||
              '',
          ).trim()
    const draftReport = buildInspectionReportPayload({
      vehicle,
      albumNodes: nodes,
      content: incomingDraft,
      chiefComplaint,
      findings: incomingDraft.findings,
      conclusion: incomingDraft.conclusion,
    })
    const gaps = collectInspectionReportGaps(draftReport)
    if (gaps.length) {
      const err = new Error(gaps[0] || '请先补全主诉与检测发现项')
      err.status = 400
      throw err
    }
  }

  if (node.kind === 'delivery_photos') {
    const gaps = collectDeliveryPhotoDraftGaps(incomingDraft)
    if (gaps.length) {
      const err = new Error(gaps[0] || '请先补全交车信息')
      err.status = 400
      throw err
    }
  }

  if (node.kind === 'delivery_photos') {
    const { maybeHoldDeliverForAiReview } = require('./node-ai-review.service')
    const heldDelivery = await maybeHoldDeliverForAiReview({
      album,
      node: { ...node, content: incomingDraft },
      merchantId,
      payload,
    })
    if (heldDelivery) {
      return {
        ...heldDelivery,
        node: mapFlowNodeForView(
          { ...node, content: incomingDraft, aiReview: heldDelivery.review },
          nodes,
        ),
      }
    }
  }

  let deliveryReportSentNow = false
  await writeFlowPackage(albumId, (pkg) => {
    const list = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    const idx = list.findIndex((n) => n.id === id)
    if (idx < 0) return pkg

    list[idx] = {
      ...writeNodeContent(list[idx], { content: incomingDraft }),
      status: 'completed',
    }
    if (list[idx].kind === 'intake' || list[idx].kind === 'intake_inspection') {
      const sealed = sealIntakePhotosPayload(list[idx], contentOfFlowNode(list[idx]))
      list[idx] = writeNodeContent(list[idx], {
        content: {
          photos: sealed.photos,
          ...(sealed.chiefComplaint ? { chiefComplaint: sealed.chiefComplaint } : {}),
          ...(sealed.confirmCopy ? { confirmCopy: sealed.confirmCopy } : {}),
        },
      })
      const prevDoc = list[idx].document || emptyDocument('intake_confirm')
      const prevStatus = String(prevDoc.status || '')
      list[idx] = {
        ...list[idx],
        document: envelopeOnlyDocument({
          ...prevDoc,
          docType: prevDoc.docType || 'intake_confirm',
          status:
            prevStatus === 'pending_confirm' ||
            prevStatus === 'confirmed' ||
            prevStatus === 'delivered'
              ? prevStatus
              : 'delivered',
          ...(prevStatus === 'delivered' || prevStatus === 'pending_confirm' || prevStatus === 'confirmed'
            ? {}
            : { deliveredAt: new Date().toISOString() }),
        }),
      }
      // 接车完成即发送：冻结报告快照
      list[idx] = freezeNodeRenderDoc(list[idx], album, list)
    }
    if (list[idx].kind === 'work') {
      // 返工项在本次施工完成时落完成时间，交车报告据此展示返工闭环
      const workDraft = contentOfFlowNode(list[idx])
      const workRecords = normalizeReworkRecords(workDraft.reworkRecords)
      const doneAt = new Date().toISOString()
      const patchContent = workRecords.some((row) => !row.doneAt)
        ? {
            reworkRecords: workRecords.map((row) =>
              row.doneAt ? row : { ...row, doneAt, status: 'done' },
            ),
          }
        : {}
      list[idx] = {
        ...writeNodeContent(list[idx], { content: patchContent }),
        document: envelopeOnlyDocument({
          ...(list[idx].document || emptyDocument('work')),
          status: 'completed',
        }),
      }
      // 返工完成时间同步回交车节点，交车报告的返工记录才能带上完成情况
      const completedRecords = contentOfFlowNode(list[idx]).reworkRecords
      if (Array.isArray(completedRecords) && completedRecords.length) {
        const deliveryIdx = list.findIndex((n) => n && n.kind === 'delivery_photos')
        if (deliveryIdx >= 0) {
          const doneById = new Map(
            completedRecords
              .filter((row) => row && row.doneAt)
              .map((row) => [String(row.id || ''), row.doneAt]),
          )
          const deliveryRecords = normalizeReworkRecords(
            contentOfFlowNode(list[deliveryIdx]).reworkRecords,
          )
          if (deliveryRecords.some((row) => doneById.has(String(row.id || '')) && !row.doneAt)) {
            list[deliveryIdx] = writeNodeContent(list[deliveryIdx], {
              content: {
                reworkRecords: deliveryRecords.map((row) => {
                  const done = doneById.get(String(row.id || ''))
                  return done && !row.doneAt ? { ...row, doneAt: done, status: 'done' } : row
                }),
              },
            })
          }
        }
      }
      unlockAfterWorkComplete(list, idx)
    } else unlockNextNode(list, idx)

    if (list[idx].kind === 'inspection' || list[idx].kind === 'intake_inspection') {
      const reportIdx = list.findIndex((n) => n.kind === 'inspection_report')
      const quoteIdx = list.findIndex((n) => n.kind === 'quote_confirm' && !n.insertedReason)
      if (reportIdx >= 0) {
        // 主诉记在接车节点（intake），检测跨节点取；存量合并节点自带
        const intakeNode = list.find((n) => n && n.kind === 'intake')
        const chiefComplaint =
          list[idx].kind === 'intake_inspection'
            ? incomingDraft.chiefComplaint
            : String(
                (intakeNode && contentOfFlowNode(intakeNode).chiefComplaint) ||
                  incomingDraft.chiefComplaint ||
                  '',
              ).trim()
        const draft = buildInspectionReportPayload({
          vehicle,
          albumNodes: nodes,
          content: incomingDraft,
          chiefComplaint,
          findings: incomingDraft.findings,
          conclusion: incomingDraft.conclusion,
        })
        // 检测报告正文仍由检测节点 content 派生；报告节点 payload 为投影副本（兼容读侧）
        Object.assign(list[idx], writeNodeContent(list[idx], {
          content: {
            ...contentOfFlowNode(list[idx]),
            chiefComplaint,
            findings: draft.findings,
            conclusion: draft.conclusion,
          },
        }))
        const reportId = list[reportIdx].id
        const reportContent = mergeNodeContent(contentOfFlowNode(list[reportIdx]), {
          chiefComplaint,
          findings: draft.findings,
          conclusion: draft.conclusion,
        })
        list[reportIdx] = {
          ...writeNodeContent(list[reportIdx], { content: { ...reportContent, ...draft } }),
          status: 'in_progress',
          document: envelopeOnlyDocument({
            ...(list[reportIdx].document || emptyDocument('inspection_report')),
            status: 'delivered',
            deliveredAt: new Date().toISOString(),
          }),
        }
        // 检测报告已发给车主：冻结
        list[reportIdx] = freezeNodeRenderDoc(list[reportIdx], album, list)
        if (quoteIdx >= 0) {
          const prevQuote = list[quoteIdx]
          const prevQuoteContent = contentOfFlowNode(prevQuote)
          const existingLines = prevQuoteContent.lines || []
          const quoteContent = mergeNodeContent(prevQuoteContent, {
            // 报价行只由店员手填，规则不再按检测结果预填
            lines: existingLines,
            confirmCopy: quoteCopyForAlbum(album, prevQuoteContent.confirmCopy),
          })
          list[quoteIdx] = {
            ...writeNodeContent(prevQuote, { content: quoteContent }),
            // 检测完结同笔解锁报价节点（顺序：检测完结 → 解锁报价）；不得停在 locked
            status:
              prevQuote.status === 'locked' || prevQuote.status === 'pending'
                ? 'in_progress'
                : prevQuote.status,
            document: envelopeOnlyDocument({
              ...(prevQuote.document || emptyDocument('quote_confirm')),
              status: 'draft',
            }),
          }
        }
      }
    }

    if (list[idx].kind === 'delivery_photos') {
      const repairIdx = list.findIndex((n) => n.kind === 'repair_report')
      if (repairIdx >= 0) {
        const repair = list[repairIdx]
        const prevDoc = repair.document && typeof repair.document === 'object' ? repair.document : {}
        const wasSent = finishReportStatusSent(prevDoc)
        const prevContent = contentOfFlowNode(repair)
        const prevRevision = Math.max(0, Number(prevContent.revision) || 0)
        const revision = wasSent ? prevRevision + 1 : prevRevision
        const draft = buildFinishReportFromFrozenNodes(list, album, { revision })
        // 已发报告重新生成：旧版本归档到 document.revisions[]，车主可追溯
        const revisions = wasSent
          ? (Array.isArray(prevDoc.revisions) ? prevDoc.revisions : [])
              .concat([
                {
                  revision: prevRevision,
                  generatedAt: String(prevContent.reportGeneratedAt || ''),
                  payload: prevContent,
                },
              ])
              .slice(-10)
          : prevDoc.revisions
        list[repairIdx] = {
          ...writeNodeContent(repair, { content: draft }),
          status: 'in_progress',
          document: envelopeOnlyDocument({
            ...(repair.document || emptyDocument('repair_report')),
            status: 'pending_confirm',
            revisions: revisions || [],
          }),
        }
        // 交车报告生成即发送：冻结（旧版本按规则归档）
        list[repairIdx] = freezeNodeRenderDoc(list[repairIdx], album, list)
        deliveryReportSentNow = !wasSent
      }
    }

    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: list }
  })

  // 车型/里程由接车节点登记（存量合并节点 intake_inspection 同口径）
  if (node.kind === 'intake' || node.kind === 'intake_inspection') {
    await persistIntakeVehicleFields(albumId, album.vehicleJson, incomingDraft)
  }

  const refreshed = await loadAlbum(albumId)
  const viewNodes = mapNodesForView(refreshed)
  const updated = sortFlowNodes(readFlowNodesRaw(refreshed)).find((n) => n.id === id)
  if (deliveryReportSentNow) {
    const { notifyAlbumDocPendingConfirm } = require('./notification.service')
    notifyAlbumDocPendingConfirm(refreshed, 'repair_report').catch((e) => {
      console.warn('[notification] delivery doc pending confirm', e && e.message)
    })
  }
  const messages = {
    intake: '接车留证已完成，下一步做检测',
    inspection: '检测报告已生成',
    intake_inspection: '检测报告已生成',
    delivery_photos: '请核对完工确认',
    work: '施工记录已确认',
  }
  // 完成施工时的非阻塞提醒：报价有、工单没有的项目（检查类也算）
  const warnings = []
  if (node.kind === 'work') {
    const unstarted = computeUnstartedQuoteItems(sortFlowNodes(readFlowNodesRaw(refreshed)))
    if (unstarted.total > 0) {
      warnings.push({
        code: 'QUOTE_ITEMS_NOT_STARTED',
        total: unstarted.total,
        items: unstarted.items.map((row) => row.name),
      })
    }
  }
  return {
    node: updated ? mapFlowNodeForView(updated, viewNodes) : null,
    message: messages[node.kind] || '本步已完成',
    ...(warnings.length ? { warnings } : {}),
  }
}

/**
 * 通知车主：检测报告送达 + 方案待确认（合发）
 * body.content = 报告正文；body.quote.content = 方案正文（可选，缺省用已存节点内容）
 */
async function deliverFlowDocument(albumId, storeId, nodeId, payload = {}, merchantId = '') {
  const { loadAlbum, assertMerchantAlbum, assertAlbumContentEditable, mapNodesForView } =
    require('./service-album.service')
  const album = await loadAlbum(albumId)
  assertMerchantAlbum(album, storeId, merchantId)
  assertAlbumContentEditable(album)

  const id = String(nodeId || '').trim()
  const incomingReport =
    payload && payload.content && typeof payload.content === 'object' ? payload.content : {}
  const incomingQuote =
    payload && payload.quote && payload.quote.content && typeof payload.quote.content === 'object'
      ? payload.quote.content
      : {}
  await writeFlowPackage(albumId, (pkg) => {
    const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    const index = nodes.findIndex((n) => n.id === id)
    if (index < 0) {
      const err = new Error('节点不存在')
      err.status = 404
      throw err
    }
    if (nodes[index].kind !== 'inspection_report') {
      const err = new Error('请从检测报告步骤通知车主')
      err.status = 400
      throw err
    }
    let mergedPayload = {
      ...contentOfFlowNode(nodes[index]),
      ...incomingReport,
    }
    // 通知车主前：若报告 findings 缺挂图，从检测节点草稿再定稿一次
    const findingsHaveShot = (Array.isArray(mergedPayload.findings) ? mergedPayload.findings : []).some(
      (row) =>
        row &&
        ((Array.isArray(row.images) && row.images.length) || String(row.url || '').trim()),
    )
    if (!findingsHaveShot) {
      const insp =
        nodes.find((n) => n && n.kind === 'inspection') ||
        nodes.find((n) => n && n.kind === 'intake_inspection')
      const inspDraft = contentOfFlowNode(insp)
      if (Array.isArray(inspDraft.findings) && inspDraft.findings.length) {
        const sealed = buildInspectionReportPayload({
          vehicle: album.vehicleJson || {},
          content: inspDraft,
          findings: inspDraft.findings,
          chiefComplaint: mergedPayload.chiefComplaint || inspDraft.chiefComplaint || '',
          conclusion: mergedPayload.conclusion || inspDraft.conclusion || '',
        })
        mergedPayload = {
          ...mergedPayload,
          ...sealed,
          chiefComplaint: mergedPayload.chiefComplaint || sealed.chiefComplaint,
        }
      }
    }
    const gaps = collectInspectionReportGaps(mergedPayload)
    if (gaps.length) {
      const err = new Error(gaps[0] || '检测报告未填完整')
      err.status = 400
      throw err
    }

    const quoteIdx = nodes.findIndex((n) => n.kind === 'quote_confirm' && !n.insertedReason)
    if (quoteIdx < 0) {
      const err = new Error('未找到方案确认节点')
      err.status = 400
      throw err
    }
    const prevQuoteContent = contentOfFlowNode(nodes[quoteIdx])
    const sentLines = Array.isArray(incomingQuote.lines) ? incomingQuote.lines : null
    // 报价行只由店员手填：未提交时沿用已有行，提交空数组则保持空表
    const quoteLines = sentLines === null ? prevQuoteContent.lines || [] : sentLines
    const quotePayload = {
      ...prevQuoteContent,
      ...incomingQuote,
      lines: quoteLines,
      confirmCopy:
        incomingQuote.confirmCopy ||
        quoteCopyForAlbum(album, prevQuoteContent.confirmCopy),
      evidenceRef: id,
    }
    const quoteGaps = collectQuoteConfirmGaps(quotePayload)
    if (quoteGaps.length) {
      const err = new Error(quoteGaps[0] || '请先填写方案金额')
      err.status = 400
      throw err
    }

    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes }
  })

  const { maybeHoldDeliverForAiReview } = require('./node-ai-review.service')
  const holdAlbum = await loadAlbum(albumId)
  const holdNode = sortFlowNodes(readFlowNodesRaw(holdAlbum)).find((n) => n.id === id)
  const held = await maybeHoldDeliverForAiReview({
    album: holdAlbum,
    node: holdNode || {},
    merchantId,
    payload,
  })
  if (held) {
    const viewNodes = mapNodesForView(holdAlbum)
    return {
      ...held,
      node: holdNode ? mapFlowNodeForView(holdNode, viewNodes) : null,
    }
  }

  await writeFlowPackage(albumId, (pkg) => {
    const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    const index = nodes.findIndex((n) => n.id === id)
    if (index < 0) return pkg
    const prevDoc = nodes[index].document || emptyDocument('inspection_report')
    const mergedPayload = {
      ...contentOfFlowNode(nodes[index]),
      ...incomingReport,
    }
    const quoteIdx = nodes.findIndex((n) => n.kind === 'quote_confirm' && !n.insertedReason)
    const prevQuoteDoc = nodes[quoteIdx].document || emptyDocument('quote_confirm')
    const prevQuoteContent = contentOfFlowNode(nodes[quoteIdx])
    const sentLines = Array.isArray(incomingQuote.lines) ? incomingQuote.lines : null
    // 报价行只由店员手填：未提交时沿用已有行，提交空数组则保持空表
    const quoteLines = sentLines === null ? prevQuoteContent.lines || [] : sentLines
    const quotePayload = {
      ...prevQuoteContent,
      ...incomingQuote,
      lines: quoteLines,
      confirmCopy:
        incomingQuote.confirmCopy ||
        quoteCopyForAlbum(album, prevQuoteContent.confirmCopy),
      evidenceRef: id,
    }

    nodes[index] = {
      ...writeNodeContent(nodes[index], { content: mergedPayload }),
      status: 'completed',
      document: {
        ...prevDoc,
        status: 'delivered',
        deliveredAt: new Date().toISOString(),
      },
    }

    nodes[quoteIdx] = {
      ...writeNodeContent(nodes[quoteIdx], { content: quotePayload }),
      status: 'in_progress',
      document: {
        ...prevQuoteDoc,
        status: 'pending_confirm',
        sentAt: new Date().toISOString(),
      },
    }
    // 报告与报价同时发给车主：分别冻结，商家预览与车主端同读
    nodes[index] = freezeNodeRenderDoc(nodes[index], album, nodes)
    nodes[quoteIdx] = freezeNodeRenderDoc(nodes[quoteIdx], album, nodes)

    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes }
  })

  const refreshed = await loadAlbum(albumId)
  const viewNodes = mapNodesForView(refreshed)
  const node = sortFlowNodes(readFlowNodesRaw(refreshed)).find((n) => n.id === id)
  const { notifyAlbumDocPendingConfirm } = require('./notification.service')
  notifyAlbumDocPendingConfirm(refreshed, 'quote_confirm').catch((e) => {
    console.warn('[notification] quote delivered', e && e.message)
  })
  return {
    node: node ? mapFlowNodeForView(node, viewNodes) : null,
    message: '已通知车主（检测报告与方案）',
  }
}

async function proxyConfirmFlowDocument(
  albumId,
  storeId,
  nodeId,
  payload = {},
  merchantId = '',
) {
  const { loadAlbum, assertMerchantAlbum, assertAlbumContentEditable, mapNodesForView } =
    require('./service-album.service')
  const album = await loadAlbum(albumId)
  assertMerchantAlbum(album, storeId, merchantId)
  assertAlbumContentEditable(album)

  const proofImages = Array.isArray(payload.proxyProofImages)
    ? payload.proxyProofImages.filter(Boolean).slice(0, 3)
    : []

  const id = String(nodeId || '').trim()
  let confirmedKind = ''
  await writeFlowPackage(albumId, (pkg) => {
    const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    const index = nodes.findIndex((n) => n.id === id)
    if (index < 0) {
      const err = new Error('节点不存在')
      err.status = 404
      throw err
    }
    const kind = nodes[index].kind
    confirmedKind = kind
    const intakeConfirm = kind === 'intake' || kind === 'intake_inspection'
    if (!intakeConfirm && kind !== 'quote_confirm' && kind !== 'repair_report' && kind !== 'addon_quote_confirm') {
      const err = new Error('该单据无需车主确认')
      err.status = 400
      throw err
    }
    const prevDoc = nodes[index].document || emptyDocument('')

    // 信封模式：同车主确认——方案内容在节点 content
    const mergedPayload = mergeConfirmPayload(nodes[index], payload.content)

    if (kind === 'quote_confirm' || kind === 'addon_quote_confirm') {
      const gaps = collectQuoteConfirmGaps(mergedPayload)
      if (gaps.length) {
        const err = new Error(gaps[0] || '方案未填完整')
        err.status = 400
        throw err
      }
    }

    nodes[index] = {
      ...nodes[index],
      status: intakeConfirm ? nodes[index].status : 'completed',
      document: envelopeOnlyDocument({
        ...prevDoc,
        docType: prevDoc.docType || (intakeConfirm ? 'intake_confirm' : prevDoc.docType),
        status: 'confirmed',
        confirmedAt: new Date().toISOString(),
        confirmedBy: 'merchant_proxy',
        proxyProofImages: proofImages,
      }),
    }

    if (kind === 'quote_confirm' || kind === 'addon_quote_confirm') {
      applyQuoteConfirmedSideEffects(nodes, index, id, mergedPayload)
    } else if (!intakeConfirm) {
      unlockNextNode(nodes, index)
    }

    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes }
  })

  let albumAutoCompleted = false
  if (confirmedKind === 'repair_report') {
    albumAutoCompleted = await tryCompleteAlbumAfterRepairConfirm(albumId, {
      storeId,
      merchantId,
      asSystem: false,
    })
  }

  const refreshed = await loadAlbum(albumId)
  const viewNodes = mapNodesForView(refreshed)
  const node = sortFlowNodes(readFlowNodesRaw(refreshed)).find((n) => n.id === id)
  return {
    node: node ? mapFlowNodeForView(node, viewNodes) : null,
    albumAutoCompleted,
  }
}

/** 施工中插入增项方案确认 + 工单 */
async function insertAddonPlan(albumId, storeId, merchantId = '', payload = {}) {
  const { loadAlbum, assertMerchantAlbum, assertAlbumContentEditable, mapNodesForView } =
    require('./service-album.service')
  const album = await loadAlbum(albumId)
  assertMerchantAlbum(album, storeId, merchantId)
  assertAlbumContentEditable(album)

  const existingNodes = sortFlowNodes(readFlowNodesRaw(album))
  const reportAlreadySent = deliveryReportSent(existingNodes)
  const workFinished = workStageFinished(existingNodes)
  const workForSeed =
    existingNodes.find((n) => n && n.kind === 'work' && n.status === 'in_progress') ||
    existingNodes.find((n) => n && n.kind === 'work' && n.status !== 'locked') ||
    existingNodes.find((n) => n && n.kind === 'work')
  const seedFindings = Array.isArray(workForSeed && contentOfFlowNode(workForSeed).findings)
    ? contentOfFlowNode(workForSeed).findings
    : []
  const addonDraft = buildAddonDraftFromWorkFindings(seedFindings)
  // 交车「发现问题 → 当场追加」：带上商家填写的新问题说明与照片
  const discoveryNote = String((payload && payload.discoveryNote) || '').trim().slice(0, 200)
  const discoveryImages = (Array.isArray(payload && payload.discoveryImages) ? payload.discoveryImages : [])
    .map((url) => String(url || '').trim())
    .filter(Boolean)
    .slice(0, 6)
  if (discoveryNote || discoveryImages.length) {
    const prev = addonDraft.discovery && typeof addonDraft.discovery === 'object' ? addonDraft.discovery : {}
    addonDraft.discovery = {
      ...prev,
      note: discoveryNote || String(prev.note || '').trim(),
      images: discoveryImages.length ? discoveryImages : Array.isArray(prev.images) ? prev.images : [],
    }
  }
  const openAddon = existingNodes.find((n) => {
    if (!n || n.kind !== 'quote_confirm' || String(n.insertedReason || '') !== 'addon') return false
    const status = String((n.document && n.document.status) || 'draft')
    return status === 'draft' || status === 'pending_confirm'
  })
  if (openAddon) {
    let seededIntoOpen = false
    const openStatus = String((openAddon.document && openAddon.document.status) || 'draft')
    const openPayload = contentOfFlowNode(openAddon)
    // 施工已完结时只合并现场新发现，不再把旧施工记录灌进这张单
    const canSeedLines =
      openStatus === 'draft' && addonDraft.seeded && !workFinished && addonDraftStillBlank(openPayload)
    const canMergeDiscovery =
      openStatus === 'draft' && Boolean(discoveryNote || discoveryImages.length)
    if (canSeedLines || canMergeDiscovery) {
      await writeFlowPackage(albumId, (pkg) => {
        const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
        const nextNodes = nodes.map((n) => {
          if (!n || n.id !== openAddon.id) return n
          const document = n.document && typeof n.document === 'object' ? n.document : emptyDocument('quote_confirm')
          const current = contentOfFlowNode(n)
          seededIntoOpen = true
          return {
            ...writeNodeContent(n, {
              content: {
                lines: canSeedLines ? addonDraft.lines : current.lines,
                discovery: canMergeDiscovery ? addonDraft.discovery : current.discovery,
                confirmCopy: current.confirmCopy || QUOTE_CONFIRM_COPY,
              },
            }),
            document,
          }
        })
        return {
          ...pkg,
          flowNodes: reportAlreadySent ? markFinishReportNeedsRevision(nextNodes) : nextNodes,
        }
      })
    }
    const refreshedOpen = await loadAlbum(albumId)
    const viewNodes = mapNodesForView(refreshedOpen)
    return {
      ...buildFlowView(refreshedOpen, viewNodes),
      addonAlreadyOpen: true,
      addonSeeded: Boolean(seededIntoOpen),
      needsRevision: reportAlreadySent,
    }
  }

  let inserted = null
  await writeFlowPackage(albumId, (pkg) => {
    const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    // 施工已完结：新发现只认交车现场填的说明和照片，不沿用施工里的旧记录
    const discovery = workFinished
      ? { note: discoveryNote, images: discoveryImages }
      : addonDraft.discovery
    inserted = applyAddonInsert(nodes, { discovery })
    if (inserted.error) {
      const err = new Error(inserted.error)
      err.status = 400
      throw err
    }
    return {
      ...pkg,
      flowVersion: FLOW_VERSION,
      flowNodes: reportAlreadySent ? markFinishReportNeedsRevision(inserted.nodes) : inserted.nodes,
    }
  })

  const refreshed = await loadAlbum(albumId)
  const viewNodes = mapNodesForView(refreshed)
  return {
    ...buildFlowView(refreshed, viewNodes),
    addonSeeded: Boolean(inserted && inserted.seeded),
    addonWorkCreated: Boolean(inserted && inserted.workNodeId),
    needsRevision: reportAlreadySent,
  }
}

/**
 * 交车发现新问题 → 返工（2026-11-13）
 * 记录返工项与原因，施工回到 in_progress，交付确认与报告回退；不产生费用。
 */
async function reopenWorkForRework(albumId, storeId, merchantId = '', payload = {}) {
  const { loadAlbum, assertMerchantAlbum, assertAlbumContentEditable, mapNodesForView } =
    require('./service-album.service')
  const album = await loadAlbum(albumId)
  assertMerchantAlbum(album, storeId, merchantId)
  assertAlbumContentEditable(album)

  const reason = String((payload && payload.reason) || '').trim()
  if (!reason) {
    const err = new Error('请填写返工原因')
    err.status = 400
    throw err
  }
  if (reason.length > 200) {
    const err = new Error('返工原因请控制在 200 字内')
    err.status = 400
    throw err
  }
  const itemIds = (Array.isArray(payload && payload.itemIds) ? payload.itemIds : [])
    .map((value) => String(value || '').trim())
    .filter(Boolean)
  if (!itemIds.length) {
    const err = new Error('请选择返工项目')
    err.status = 400
    throw err
  }

  const nodes = sortFlowNodes(readFlowNodesRaw(album))
  const delivery = nodes.find((n) => n && n.kind === 'delivery_photos')
  const liveRows = resolveAcceptanceItems(delivery ? contentOfFlowNode(delivery) : {})
  const workRows = nodes
    .filter((n) => n && n.kind === 'work')
    .reduce((acc, n) => acc.concat(resolveAcceptanceItems(contentOfFlowNode(n))), [])
  const nameById = new Map()
  ;(liveRows.length ? liveRows : workRows).forEach((row) => {
    const id = String((row && row.id) || '').trim()
    const name = String((row && row.name) || '').trim()
    if (id && name) nameById.set(id, name)
  })
  if (!liveRows.length) {
    // 交车表单没存验收行时，用施工项名称兜底，保证返工项目名不丢
    nodes
      .filter((n) => n && n.kind === 'work')
      .forEach((n) => {
        const findings = contentOfFlowNode(n).findings
        if (!Array.isArray(findings)) return
        findings.forEach((f) => {
          const id = String((f && f.id) || '').trim()
          const name = String((f && (f.partName || f.name)) || '').trim()
          if (id && name && !nameById.has(id)) nameById.set(id, name)
        })
      })
  }
  const idSet = new Set(itemIds)
  const names = itemIds.map((id) => nameById.get(id) || '').filter(Boolean)

  const reworkRecord = {
    id: `rw_${Date.now()}`,
    itemIds,
    itemNames: names,
    reason,
    status: 'open',
    createdAt: new Date().toISOString(),
  }

  await writeFlowPackage(albumId, (pkg) => {
    const list = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    let changed = false
    const originalWork =
      list.find(
        (node) => node && node.kind === 'work' && !String(node.insertedReason || '').trim(),
      ) || list.find((node) => node && node.kind === 'work')
    let next = list.map((node) => {
      if (!node) return node
      if (node.kind === 'delivery_photos') {
        changed = true
        const draft = contentOfFlowNode(node)
        const records = normalizeReworkRecords(draft.reworkRecords)
        const acceptanceItems = resolveAcceptanceItems(draft).map((row) =>
          idSet.has(String(row.id || '')) ? { ...row, result: '', rework: true } : row,
        )
        return {
          ...writeNodeContent(node, {
            content: {
              reworkRecords: records.concat([reworkRecord]),
              acceptanceItems,
            },
          }),
          status: 'in_progress',
        }
      }
      if (node.kind === 'repair_report') {
        const document = node.document && typeof node.document === 'object' ? node.document : {}
        if (!finishReportStatusSent(document)) return node
        changed = true
        const prevContent = contentOfFlowNode(node)
        const prevRevision = Math.max(0, Number(prevContent.revision) || 0)
        // 返工也要出修订版：提前归档旧版并递增 revision，重新生成时沿用该号
        const revisions = (Array.isArray(document.revisions) ? document.revisions : [])
          .concat([
            {
              revision: prevRevision,
              generatedAt: String(prevContent.reportGeneratedAt || ''),
              payload: prevContent,
              renderDoc: document.renderDoc || null,
            },
          ])
          .slice(-10)
        return {
          ...writeNodeContent(node, {
            content: { ...prevContent, needsRevision: true, revision: prevRevision + 1 },
          }),
          document: {
            ...document,
            status: 'draft',
            renderRevision: prevRevision + 1,
            renderDoc: null,
            revisions,
          },
        }
      }
      return node
    })
    // 原施工已完结，返工必须新开一张施工节点，如实记录维修顺序
    const deliveryIdx = next.findIndex((node) => node && node.kind === 'delivery_photos')
    const insertAt = deliveryIdx >= 0 ? deliveryIdx : next.length
    const reworkFindings = itemIds
      .map((id, index) => ({
        id: `wf_rework_${id}`,
        partName: nameById.get(id) || '',
        quoteLineId: '',
        caption: reason,
        images: [],
        index,
      }))
      .filter((row) => row.partName)
    const reworkWorkNode = {
      id: `fn_rework_w_${Date.now()}`,
      kind: 'work',
      nodeCategory: NODE_CATEGORY.PHOTO,
      sortOrder: insertAt,
      title: '返工施工',
      status: 'in_progress',
      photos: [],
      note: '',
      content: {
        ...emptyNodeContent(),
        findings: reworkFindings,
        reworkRecords: [reworkRecord],
      },
      document: null,
      insertedReason: 'rework',
      parentNodeId: originalWork ? originalWork.id : '',
      segmentLabel: '返工',
    }
    next = next.slice(0, insertAt).concat([reworkWorkNode], next.slice(insertAt))
    next.forEach((node, index) => {
      node.sortOrder = index
    })
    changed = true
    return changed ? { ...pkg, flowVersion: FLOW_VERSION, flowNodes: next } : pkg
  })

  const refreshed = await loadAlbum(albumId)
  return { ...buildFlowView(refreshed, mapNodesForView(refreshed)), rework: true }
}

/**
 * 交车发现新问题 → 转新单（2026-11-13）
 * 新建相册并继承车辆/客户/门店，与源单双向关联；源单报告标注遗留项。
 */
async function createFollowUpAlbum(albumId, storeId, merchantId = '', payload = {}) {
  const { loadAlbum, assertMerchantAlbum, createMerchantServiceAlbum, mapNodesForView } =
    require('./service-album.service')
  const album = await loadAlbum(albumId)
  assertMerchantAlbum(album, storeId, merchantId)

  const note = String((payload && payload.note) || '').trim().slice(0, 200)
  const created = await createMerchantServiceAlbum(merchantId, storeId, {
    serviceName: album.serviceName || '服务留档',
    serviceId: album.serviceId || '',
    userPhone: album.userPhone || '',
    storeName: album.storeName || '',
    vehicle: album.vehicleJson || {},
  })
  const followUpId = String((created && (created.albumId || created.id)) || '').trim()
  if (!followUpId) {
    const err = new Error('新建相册失败')
    err.status = 500
    throw err
  }

  const followUp = await prisma.album.findUnique({ where: { id: followUpId } })
  const followUpPkg =
    followUp && followUp.contentPackageJson && typeof followUp.contentPackageJson === 'object'
      ? followUp.contentPackageJson
      : {}
  await prisma.album.update({
    where: { id: followUpId },
    data: {
      contentPackageJson: {
        ...followUpPkg,
        relatedAlbumId: albumId,
        relatedAlbumNote: note,
      },
    },
  })

  await writeFlowPackage(albumId, (pkg) => ({
    ...pkg,
    followUpAlbumId: followUpId,
    followUpNote: note,
  }))

  const refreshed = await loadAlbum(albumId)
  return {
    ...buildFlowView(refreshed, mapNodesForView(refreshed)),
    followUpAlbumId: followUpId,
    followUpNote: note,
  }
}

/**
 * 作废补充报价（独立节点，与施工平级）：
 * - 未发送（draft）：无痕删除（当误点），不填原因、不通知车主
 * - 已发送待确认：必填原因并留痕，车主可见；紧跟的补充施工节点一并撤掉
 * - 原施工状态始终不动
 */
async function cancelAddonPlan(albumId, storeId, merchantId = '', payload = {}) {
  const { loadAlbum, assertMerchantAlbum, assertAlbumContentEditable, mapNodesForView } =
    require('./service-album.service')
  const album = await loadAlbum(albumId)
  assertMerchantAlbum(album, storeId, merchantId)
  assertAlbumContentEditable(album)

  const nodeId = String((payload && payload.nodeId) || '').trim()
  const cancelReason = String((payload && payload.cancelReason) || '').trim()
  if (!nodeId) {
    const err = new Error('缺少单据')
    err.status = 400
    throw err
  }

  const previewNodes = sortFlowNodes(readFlowNodesRaw(album))
  const previewQuote = previewNodes.find((n) => n && n.id === nodeId)
  if (!previewQuote) {
    const err = new Error('未找到该增项')
    err.status = 404
    throw err
  }
  const previewStatus = String((previewQuote.document && previewQuote.document.status) || 'draft')
  if (previewStatus === 'pending_confirm') {
    if (!cancelReason) {
      const err = new Error('请填写取消原因')
      err.status = 400
      throw err
    }
    if (cancelReason.length > 200) {
      const err = new Error('取消原因请控制在 200 字内')
      err.status = 400
      throw err
    }
  }

  await writeFlowPackage(albumId, (pkg) => {
    const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    const quoteIdx = nodes.findIndex((n) => n && n.id === nodeId)
    if (quoteIdx < 0) {
      const err = new Error('未找到该增项')
      err.status = 404
      throw err
    }
    const quote = nodes[quoteIdx]
    const isAddonQuote =
      (quote.kind === 'quote_confirm' && String(quote.insertedReason || '') === 'addon') ||
      quote.kind === 'addon_quote_confirm'
    if (!isAddonQuote) {
      const err = new Error('仅可取消施工中新发现')
      err.status = 400
      throw err
    }
    const doc = quote.document || {}
    const docStatus = String(doc.status || 'draft')
    if (docStatus === 'confirmed') {
      const err = new Error('车主已确认，不可取消')
      err.status = 409
      throw err
    }
    if (docStatus === 'cancelled') {
      const err = new Error('该项目已取消')
      err.status = 409
      throw err
    }
    if (docStatus !== 'draft' && docStatus !== 'pending_confirm') {
      const err = new Error('当前状态不可取消')
      err.status = 409
      throw err
    }

    const removeIds = new Set()
    const collectDescendants = (parentId) => {
      nodes.forEach((n) => {
        if (!n || !n.id || n.id === quote.id) return
        if (String(n.parentNodeId || '') === parentId && !removeIds.has(n.id)) {
          removeIds.add(n.id)
          collectDescendants(n.id)
        }
      })
    }
    collectDescendants(quote.id)
    // 补充报价后面紧跟的补充施工节点随单撤销（兼容没有 parentNodeId 的旧数据）
    nodes.forEach((n) => {
      if (n && n.id !== quote.id && String(n.parentNodeId || '') === quote.id) removeIds.add(n.id)
    })
    for (let i = quoteIdx + 1; i < nodes.length; i += 1) {
      const n = nodes[i]
      if (!n || String(n.insertedReason || '') !== 'addon') break
      if (n.kind === 'work') {
        removeIds.add(n.id)
      } else {
        break
      }
    }

    // 未发送：整段删除，不留作废记录；原施工状态不动
    if (docStatus === 'draft') {
      removeIds.add(quote.id)
      const rebuilt = renumberSortOrders(
        sortFlowNodes(nodes.filter((n) => n && !removeIds.has(n.id))),
      )
      return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: rebuilt }
    }

    // 已发送待确认：留痕 + 原因；补充施工节点一并撤掉
    const nextNodes = nodes
      .filter((n) => n && !removeIds.has(n.id))
      .map((n) => {
        if (n.id !== quote.id) return n
        return {
          ...n,
          status: 'completed',
          document: {
            ...doc,
            status: 'cancelled',
            cancelReason,
            cancelledBy: 'merchant',
            cancelledAt: new Date().toISOString(),
            cancelledFromStatus: docStatus,
            statusLabel: '门店已取消',
          },
        }
      })

    const rebuilt = renumberSortOrders(sortFlowNodes(nextNodes))
    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: rebuilt }
  })

  const refreshed = await loadAlbum(albumId)
  const viewNodes = mapNodesForView(refreshed)
  return buildFlowView(refreshed, viewNodes)
}

/** 车主时间线只含单据节点，不镜像商家拍照步 */
function isOwnerDocumentKind(kind) {
  return (
    kind === 'intake' ||
    kind === 'intake_inspection' ||
    kind === 'inspection_report' ||
    kind === 'quote_confirm' ||
    kind === 'addon_quote_confirm' ||
    kind === 'work' ||
    kind === 'repair_report'
  )
}

/** 单据正文是否已对车主下发（可展开阅读） */
function isOwnerDocContentReady(node = {}) {
  const status = String(node.status || '')
  const doc = node.document || {}
  const docStatus = String(doc.status || '')
  // 车主可见性只认单据送达状态：只要这张单已经发给车主，
  // 节点作业态（locked/pending）滞后也不拦车主——商家端发送只写单据信封，
  // 不保证同步推进节点状态（如接车从车主页发出、报价在检测完成的同一会话里发出）。
  if (
    docStatus === 'delivered' ||
    docStatus === 'pending_confirm' ||
    docStatus === 'confirmed'
  ) {
    return true
  }
  if (status === 'locked' || status === 'pending') return false
  switch (node.kind) {
    case 'intake':
    case 'intake_inspection': {
      if (status !== 'completed') return false
      const content = contentOfFlowNode(node)
      // 已完成只认报告 photos，不回落草稿
      return Array.isArray(content.photos) && content.photos.length > 0
    }
    case 'inspection_report':
      return docStatus === 'confirmed'
    case 'quote_confirm':
    case 'addon_quote_confirm':
      if (docStatus === 'cancelled') {
        return String(doc.cancelledFromStatus || '') === 'pending_confirm'
      }
      return false
    case 'repair_report':
      return false
    case 'work':
      // 工单＝如实记录施工过程：一旦开始登记（有条目）车主即可见
      return (
        status === 'in_progress' ||
        status === 'completed' ||
        Boolean(
          Array.isArray(contentOfFlowNode(node).findings) &&
            contentOfFlowNode(node).findings.length,
        )
      )
    default:
      return false
  }
}

function mapOwnerFriendlyLine(row = {}) {
  const normalized = normalizeQuoteLine(row)
  return {
    ...row,
    ...normalized,
    name: normalized.name,
    note: normalized.note,
    amount: normalized.amount === '' ? row.amount : normalized.amount,
  }
}

function signPreviewMedia(doc) {
  const { resolveClientReadableMediaUrl } = require('../lib/media-storage')
  const signUrl = (url) => resolveClientReadableMediaUrl(url) || String(url || '').trim()
  const signPhotos = (list) =>
    (Array.isArray(list) ? list : [])
      .map((photo) => {
        if (typeof photo === 'string') {
          const url = signUrl(photo)
          return url ? { url } : null
        }
        if (!photo || typeof photo !== 'object') return photo
        const url = signUrl(photo.url)
        return url ? { ...photo, url } : photo
      })
      .filter((item) => item && (typeof item === 'string' || item.url))
  if (!doc || typeof doc !== 'object') return doc
  const signItem = (row) =>
    row && typeof row === 'object' ? { ...row, images: signPhotos(row.images) } : row
  return {
    ...doc,
    items: Array.isArray(doc.items) ? doc.items.map(signItem) : doc.items,
    workItems: Array.isArray(doc.workItems) ? doc.workItems.map(signItem) : doc.workItems,
    photos: signPhotos(doc.photos),
    acceptanceItems: Array.isArray(doc.acceptanceItems)
      ? doc.acceptanceItems.map(signItem)
      : doc.acceptanceItems,
    // 交车报告单区展示行（项目名 + 图同住一行）
    rows: Array.isArray(doc.rows) ? doc.rows.map(signItem) : doc.rows,
  }
}

function workFindingsForPreview(node) {
  const draft = contentOfFlowNode(node)
  if (Array.isArray(draft.findings) && draft.findings.length) return draft.findings
  return workRecordsFromNode(node).map((row) => ({
    partName: row.name,
    caption: row.note,
    brand: row.brand,
    material: row.material,
    qty: row.qty,
    images: row.images,
  }))
}

/** 工单卡片：与商家「看车主看到的」同一套派生 */
function mapOwnerWorkSheetCard(node = {}, album = {}) {
  const draft = contentOfFlowNode(node)
  const doc =
    (node.document && typeof node.document === 'object' && node.document) || {}
  const records = workRecordsFromNode(node)
  const preview = buildOwnerPreviewDoc({
    family: 'work',
    addon: String(node.insertedReason || '') === 'addon',
    album: previewAlbumOf(album),
    workItems: records.length
      ? records.map((row) => ({
          name: row.name,
          brand: row.brand,
          material: row.material,
          qty: row.qty,
          note: row.note,
          images: row.images,
        }))
      : workItemsFromFindings(workFindingsForPreview(node)),
    signName: String(draft.workerName || '').trim(),
    signAt: formatClerkAtForDoc(draft.finishedAt || ''),
  })
  const body = signPreviewMedia(preview.doc || {})
  const items = Array.isArray(body.items) ? body.items : []
  const photos = []
  const seen = new Set()
  items.forEach((row) => {
    ;(row.images || []).forEach((img) => {
      if (!img.url || seen.has(img.url)) return
      seen.add(img.url)
      photos.push({ url: img.url, caption: String(row.note || '').trim() })
    })
  })
  const done = String(node.status || '') === 'completed'
  return {
    ...body,
    id: node.id,
    kind: 'work',
    title: body.title || node.title || '维修工单',
    segmentLabel: node.segmentLabel || '',
    isAddon: String(node.insertedReason || '') === 'addon',
    cancelled: false,
    cancelledBy: '',
    cancelReason: '',
    ownerRejectReason: '',
    discoveryNote: '',
    discoveryImages: [],
    statusLabel: done ? '已完工' : '施工中',
    needsConfirm: false,
    confirmCopy: '',
    styleVariant: 'document',
    items,
    workItems: items,
    totalAmount: 0,
    totalAmountLabel: '',
    photos,
    acceptanceItems: [],
    warrantyPeriod: '',
    warrantyNotes: '',
    warrantyScope: '',
    warrantyExclusions: '',
  }
}

function resolveOwnerDocStatusLabel(kind, doc = {}, fallback = '') {
  const status = String(doc.status || 'draft')
  const raw = String(doc.statusLabel || fallback || resolveDocumentStatusLabel(doc) || '').trim()
  return raw || resolveDocumentStatusLabel(doc)
}

function buildDocMetaLine({
  reportDate = '',
  vehicleBrand = '',
  vehicleSeries = '',
  vehicleDisplay = '',
  mileageText = '',
  plateDisplay = '',
} = {}) {
  const parts = []
  const dateText = String(reportDate || '').trim()
  if (dateText) parts.push(dateText.slice(0, 10))
  const vehicle =
    [vehicleBrand, vehicleSeries].filter(Boolean).join(' ').trim() ||
    String(vehicleDisplay || '').trim()
  if (vehicle) parts.push(vehicle)
  const plate = String(plateDisplay || '').trim()
  if (plate && (!vehicle || vehicle.indexOf(plate) === -1)) parts.push(plate)
  const mileage = String(mileageText || '').trim()
  if (mileage) parts.push(mileage)
  return parts.join(' · ')
}

function mapOwnerFlowDocCard(node = {}, album = {}, allNodes = []) {
  if (node.kind === 'work') return mapOwnerWorkSheetCard(node, album)
  const doc = node.document || {}
  const payload = contentOfFlowNode(node)
  const needsConfirm =
    requiresOwnerConfirm(node) &&
    String(doc.status || '') === 'pending_confirm'
  const kind = node.kind
  const intakeSheet = kind === 'intake' || kind === 'intake_inspection'
  const snapshot = renderDocOf(node)
  if (intakeSheet) {
    const vehicle = (album && album.vehicleJson) || (album && album.vehicle) || {}
    const mileageKm = String(payload.mileageKm || '').trim()
    const mileageText = String(
      payload.mileageText || (mileageKm ? `里程 ${mileageKm} km` : ''),
    ).trim()
    const docStatus = String(doc.status || '')
    const issued =
      docStatus === 'delivered' ||
      docStatus === 'confirmed' ||
      docStatus === 'pending_confirm' ||
      String(node.status || '') === 'completed'
    const preview = signPreviewMedia(
      (snapshot && snapshot.family === 'intake' && snapshot.doc) ||
        buildIntakePreviewFromContent(payload, album, {
          issued,
          mileageText,
        }).doc ||
        {},
    )
    const isCancelled = docStatus === 'cancelled'
    const cancelledBy = String(doc.cancelledBy || '')
    const ownerRejectReason = String(doc.ownerRejectReason || '').trim()
    return {
      ...preview,
      id: node.id,
      kind,
      title: '接车报告',
      segmentLabel: node.segmentLabel || '',
      isAddon: false,
      cancelledBy,
      ownerRejectReason,
      discoveryNote: '',
      discoveryImages: [],
      statusLabel: isCancelled
        ? cancelledBy === 'owner'
          ? '车主未同意'
          : '门店已取消'
        : ownerRejectReason && docStatus === 'draft'
          ? '车主未同意'
          : resolveOwnerDocStatusLabel(kind, doc, node.summary || ''),
      needsConfirm,
      cancelled: isCancelled,
      cancelReason: String(doc.cancelReason || '').trim(),
      sealed: docStatus === 'confirmed',
      vehicleBrand: String(payload.vehicleBrand || vehicle.brand || '').trim(),
      vehicleSeries: String(payload.vehicleSeries || vehicle.series || '').trim(),
      mileageText,
      reportDate: String(payload.reportDate || doc.confirmedAt || doc.deliveredAt || '').trim(),
      disclaimer: '',
      conclusion: '',
      findings: [],
      lines: [],
      items: [],
      workItems: [],
      totalAmount: 0,
      totalAmountLabel: '',
      acceptanceItems: [],
      warrantyPeriod: '',
      warrantyNotes: '',
      warrantyScope: '',
      warrantyExclusions: '',
      confirmCopy: '',
      photos: Array.isArray(preview.photos) ? preview.photos : [],
    }
  }
  // 已发送的报告只读快照：车主端与商家预览读同一份，不再从节点重新拼装
  const snapDoc = snapshot && snapshot.doc ? snapshot.doc : null
  const lines =
    snapDoc && Array.isArray(snapDoc.lines)
      ? snapDoc.lines
      : (Array.isArray(payload.lines) ? payload.lines : []).map(mapOwnerFriendlyLine)
  const items = (Array.isArray(payload.items) ? payload.items : []).map(mapOwnerFriendlyLine)
  const findings = (
    snapDoc && Array.isArray(snapDoc.findings)
      ? snapDoc.findings
      : Array.isArray(payload.findings)
        ? payload.findings
        : []
  ).map((row) => ({
    ...(row || {}),
    result: ownerFindingResultLabel((row && row.result) || ''),
  }))
  const workItemsRaw =
    kind === 'repair_report'
      ? Array.isArray(payload.workItems)
        ? payload.workItems
        : []
      : snapDoc && Array.isArray(snapDoc.workItems)
        ? snapDoc.workItems
        : Array.isArray(payload.workItems) && payload.workItems.length
          ? payload.workItems
          : items
  const workItems = workItemsRaw.map(mapOwnerFriendlyLine)
  const amountSource = lines.length ? lines : items.length ? items : workItems
  const totalAmount =
    payload.totalAmount != null && Number(payload.totalAmount) > 0
      ? payload.totalAmount
      : amountSource.reduce((sum, row) => sum + (Number(row.amount) || 0), 0)
  const vehicle = (album && album.vehicleJson) || (album && album.vehicle) || {}
  const storeName = String(
    (album && (album.storeName || (album.store && album.store.name))) || '',
  ).trim()
  const vehicleBrand = String(payload.vehicleBrand || vehicle.brand || '').trim()
  const vehicleSeries = String(payload.vehicleSeries || vehicle.series || '').trim()
  const mileageKm = String(payload.mileageKm || '').trim()
  const albumMileage = Number(vehicle.mileage)
  const deliveryKm = Number(parseMileageKm(payload.deliveryMileage)) || 0
  const mileageText = String(
    payload.mileageText ||
      (deliveryKm > 0 ? `交车里程 ${deliveryKm.toLocaleString('zh-CN')} km` : '') ||
      (mileageKm ? `里程 ${mileageKm} km` : '') ||
      (Number.isFinite(albumMileage) && albumMileage > 0
        ? `里程 ${albumMileage.toLocaleString('zh-CN')} km`
        : ''),
  ).trim()
  const reportDate = String(
    payload.reportDate || doc.confirmedAt || doc.deliveredAt || '',
  ).trim()
  const plateDisplay = ownerVisiblePlate(vehicle)
  const vehicleDisplay = String((album && album.vehicleDisplay) || '').trim()
  const displayItems = items.length ? items : workItems
  const isAddonQuote =
    (kind === 'quote_confirm' && String(node.insertedReason || '') === 'addon') ||
    kind === 'addon_quote_confirm'
  const cancelReason = String(doc.cancelReason || '').trim()
  const isCancelled = String(doc.status || '') === 'cancelled'
  const cancelledBy = String(doc.cancelledBy || '')
  const ownerRejectReason = String(doc.ownerRejectReason || '').trim()
  const discovery = payload.discovery && typeof payload.discovery === 'object' ? payload.discovery : {}
  const discoveryImages = (Array.isArray(discovery.images) ? discovery.images : [])
    .map((row) =>
      typeof row === 'string' ? row : row && (row.maskedUrl || row.url || row.rawUrl || row.src),
    )
    .map((url) => String(url || '').trim())
    .filter(Boolean)
  // 交车报告 = 交车凭证：一律从节点 content 现场构建，旧冻结快照不再参与渲染
  const finishDoc =
    kind === 'repair_report'
      ? signPreviewMedia(
          buildOwnerPreviewDoc({
            family: 'finish',
            album: previewAlbumOf(album),
            mileageText,
            workItems: Array.isArray(payload.workItems) ? payload.workItems : [],
            acceptanceItems: Array.isArray(payload.acceptanceItems) ? payload.acceptanceItems : [],
            warrantyPeriod: payload.warrantyPeriod,
            warrantyNotes: resolveWarrantyNotes(payload),
            workDurationMinutes: payload.workDurationMinutes,
            exteriorPhotoWaived: payload.exteriorPhotoWaived === true,
            signName: payload.delivererName,
            signAt: formatClerkAtForDoc(payload.finishedAt || ''),
          }).doc,
        )
      : null
  return {
    id: node.id,
    kind,
    title: intakeSheet
      ? '接车报告'
      : isAddonQuote
        ? quoteFace({ templateId: album.templateId, serviceName: album.serviceName }).addonTitle
        : kind === 'quote_confirm'
          ? '报价单'
          : (finishDoc && finishDoc.title) || node.title || '',
    segmentLabel: node.segmentLabel || '',
    isAddon: isAddonQuote || String(node.insertedReason || '') === 'addon',
    cancelledBy,
    ownerRejectReason,
    discoveryNote: String(discovery.note || ''),
    discoveryImages,
    statusLabel: isCancelled
      ? cancelledBy === 'owner'
        ? '车主未同意'
        : '门店已取消'
      : ownerRejectReason && String(doc.status || '') === 'draft'
        ? '车主未同意'
        : resolveOwnerDocStatusLabel(kind, doc, node.summary || ''),
    needsConfirm,
    cancelled: isCancelled,
    cancelReason,
    storeName: (finishDoc && finishDoc.storeName) || storeName,
    metaLine:
      (finishDoc && finishDoc.metaLine) ||
      (snapDoc && snapDoc.metaLine) ||
      buildDocMetaLine({
        reportDate,
        vehicleBrand,
        vehicleSeries,
        vehicleDisplay,
        mileageText,
        plateDisplay,
      }),
    confirmCopy: intakeSheet
      ? ''
      : kind === 'repair_report'
        ? REPAIR_CONFIRM_COPY
        : kind === 'quote_confirm' || kind === 'addon_quote_confirm'
          ? QUOTE_CONFIRM_COPY
          : String(payload.confirmCopy || ''),
    sealed: intakeSheet && String(doc.status || '') === 'confirmed',
    fuelReading: '',
    signLabel: intakeSheet
      ? '接车人'
      : kind === 'inspection_report'
        ? '检测人'
        : kind === 'work'
          ? '施工人'
          : kind === 'repair_report'
            ? '交付人'
            : '',
    signName: String(
      (intakeSheet && ((contentOfFlowNode(node).receiverName) || payload.receiverName)) ||
        (kind === 'inspection_report' && (payload.inspectorName || contentOfFlowNode(node).inspectorName)) ||
        (kind === 'work' && ((contentOfFlowNode(node).workerName) || payload.workerName)) ||
        (kind === 'repair_report' && (finishDoc && finishDoc.signName)) ||
        '',
    ).trim(),
    signAtLabel:
      (finishDoc && finishDoc.signAtLabel) ||
      (kind === 'work' || kind === 'repair_report' ? '完工时间' : '时间'),
    signAt: String(
      (intakeSheet && ((contentOfFlowNode(node).receivedAt) || payload.receivedAt)) ||
        (kind === 'inspection_report' && (payload.inspectedAt || contentOfFlowNode(node).inspectedAt)) ||
        (kind === 'work' && ((contentOfFlowNode(node).finishedAt) || payload.finishedAt)) ||
        (kind === 'repair_report' && finishDoc && finishDoc.signAt) ||
        '',
    ).trim(),
    belongings: String(payload.belongings || '').trim(),
    photos: [],
    styleVariant: kind === 'inspection_report' ? 'evidence' : 'document',
    chiefComplaint: String(
      payload.chiefComplaint || contentOfFlowNode(node).chiefComplaint || '',
    ).trim(),
    vehicleBrand,
    vehicleSeries,
    mileageText,
    reportDate,
    disclaimer: '',
    conclusion: String(payload.conclusion || ''),
    findings,
    lines,
    items: finishDoc ? finishDoc.workItems : displayItems,
    workItems: finishDoc ? finishDoc.workItems : workItems,
    totalAmount: finishDoc
      ? payload.totalAmount != null
        ? payload.totalAmount
        : totalAmount
      : totalAmount,
    totalAmountLabel:
      intakeSheet || kind === 'repair_report'
        ? ''
        : `合计 ¥${Number(totalAmount || 0).toFixed(2)}`,
    acceptanceItems: finishDoc
      ? finishDoc.acceptanceItems
      : Array.isArray(payload.acceptanceItems)
        ? payload.acceptanceItems
        : [],
    warrantyPeriod: finishDoc
      ? finishDoc.warrantyPeriod
      : String(payload.warrantyPeriod || ''),
    warrantyNotes: finishDoc ? finishDoc.warrantyNotes : resolveWarrantyNotes(payload),
    // 交车凭证：整车照 + 施工时长；相关报告入口由 buildOwnerFlowView 按顺序挂上
    exteriorImages: finishDoc && Array.isArray(finishDoc.exteriorImages) ? finishDoc.exteriorImages : [],
    exteriorMissing: Boolean(finishDoc && finishDoc.exteriorMissing),
    exteriorPhotoWaived: Boolean(finishDoc && finishDoc.exteriorPhotoWaived),
    workDurationText: (finishDoc && finishDoc.workDurationText) || '',
    reportLinks: [],
    warrantyScope: String(payload.warrantyScope || ''),
    warrantyExclusions: String(payload.warrantyExclusions || ''),
  }
}

/**
 * 托管公开前通读预览：按车主可见报告顺序展开全文全文图，不依赖「已通知车主」解锁。
 * @param {object} album
 * @param {object[]} albumNodes mapNodesForView 结果
 * @param {{ resolveImageUrl?: (url: string) => string }} [options]
 */
function buildHostContentReviewDocs(album, albumNodes = [], options = {}) {
  const resolveImageUrl =
    typeof options.resolveImageUrl === 'function'
      ? options.resolveImageUrl
      : (url) => String(url || '').trim()

  const remapUrl = (url) => {
    const raw = String(url || '').trim()
    if (!raw) return ''
    return resolveImageUrl(raw) || raw
  }

  const remapDoc = (doc) => {
    if (!doc || doc.locked) return doc
    const findings = Array.isArray(doc.findings)
      ? doc.findings.map((row) => {
          if (!row || typeof row !== 'object') return row
          const url = remapUrl(row.url)
          return url && url !== row.url ? { ...row, url } : row
        })
      : doc.findings
    const lines = Array.isArray(doc.lines)
      ? doc.lines.map((row) => {
          if (!row || typeof row !== 'object') return row
          const evidenceUrls = listQuoteLineEvidenceUrls(row)
            .map((url) => remapUrl(url))
            .filter(Boolean)
          return {
            ...row,
            evidenceUrl: evidenceUrls[0] || '',
            evidenceUrls,
          }
        })
      : doc.lines
    const remapItemImages = (row) => {
      if (!row || typeof row !== 'object' || !Array.isArray(row.images)) return row
      return {
        ...row,
        images: row.images.map((photo) => {
          if (typeof photo === 'string') {
            const url = remapUrl(photo)
            return url ? { url } : photo
          }
          if (!photo || typeof photo !== 'object') return photo
          const url = remapUrl(photo.url)
          return url && url !== photo.url ? { ...photo, url } : photo
        }),
      }
    }
    const items = Array.isArray(doc.items) ? doc.items.map(remapItemImages) : doc.items
    const workItems = Array.isArray(doc.workItems) ? doc.workItems.map(remapItemImages) : doc.workItems
    const photos = Array.isArray(doc.photos)
      ? doc.photos.map((photo) => {
          if (typeof photo === 'string') {
            const url = remapUrl(photo)
            return url || photo
          }
          if (!photo || typeof photo !== 'object') return photo
          const url = remapUrl(photo.url)
          return url && url !== photo.url ? { ...photo, url } : photo
        })
      : doc.photos
    const acceptanceItems = Array.isArray(doc.acceptanceItems)
      ? doc.acceptanceItems.map(remapItemImages)
      : doc.acceptanceItems
    return {
      ...doc,
      findings,
      lines,
      items,
      workItems,
      photos,
      acceptanceItems,
      needsConfirm: false,
      locked: false,
      stepState: 'done',
      statusLabel: '通读',
    }
  }

  const rawNodes = sortFlowNodes(readFlowNodesRaw(album))
  if (!rawNodes.length) return []

  const allMapped = rawNodes.map((node) => mapFlowNodeForView(node, albumNodes))
  return allMapped
    .filter((node) => isOwnerDocumentKind(node.kind))
    .filter((node) => {
      const doc = node.document || {}
      if (String(doc.status || '') !== 'cancelled') return true
      return String(doc.cancelledFromStatus || '') === 'pending_confirm'
    })
    .map((node) => {
      const doc = node.document || {}
      const content = node.content && typeof node.content === 'object' ? node.content : {}
      const hasSubstance =
        Boolean(String(content.chiefComplaint || '').trim()) ||
        (Array.isArray(content.findings) && content.findings.length > 0) ||
        (Array.isArray(content.lines) && content.lines.length > 0) ||
        (Array.isArray(content.items) && content.items.length > 0) ||
        (Array.isArray(content.workItems) && content.workItems.length > 0) ||
        (Array.isArray(content.photos) && content.photos.length > 0) ||
        (Array.isArray(content.acceptanceItems) && content.acceptanceItems.length > 0) ||
        Boolean(String(content.warrantyPeriod || '').trim()) ||
        Boolean(String(content.conclusion || '').trim())

      if (!hasSubstance && !isOwnerDocContentReady(node)) {
        return {
          id: node.id,
          kind: node.kind,
          title: node.title || '',
          segmentLabel: node.segmentLabel || '',
          statusLabel: '暂无内容',
          needsConfirm: false,
          locked: true,
          stepState: 'upcoming',
          styleVariant: node.kind === 'inspection_report' ? 'evidence' : 'document',
        }
      }

      return remapDoc(mapOwnerFlowDocCard(node, album, allMapped))
    })
}

function deriveOwnerProgressLabel(docs = [], album = {}) {
  const albumStatus = String((album && album.status) || '')
  if (
    albumStatus === 'completed' ||
    albumStatus === 'published' ||
    albumStatus === 'offline' ||
    albumStatus === 'review_passed' ||
    albumStatus === 'public_approved'
  ) {
    const pending = docs.find((row) => row.needsConfirm)
    if (!pending) return '已完工'
  }
  const pending = docs.find((row) => row.needsConfirm)
  if (pending) {
    if (pending.kind === 'repair_report') return '待确认完工'
    if (pending.kind === 'intake' || pending.kind === 'intake_inspection') return '待确认接车'
    return '待确认方案'
  }
  if (docs.length && docs.every((row) => row.stepState === 'done')) return '已完工'
  if (!docs.some((row) => !row.locked)) return '待门店通知'
  const workSheet = docs.find((row) => row.kind === 'work')
  if (workSheet && !workSheet.locked) return '施工中'
  return '进行中'
}

/** 车主端：单据整链（未到灰显）；不含商家拍照步 */
function buildOwnerFlowView(album, albumNodes = []) {
  const flowVersion = readFlowVersion(album)
  const rawPkg = {
    flowVersion,
    flowNodes: sortFlowNodes(readFlowNodesRaw(album)),
  }
  // 旧册缺接车定稿图：读前按冻住留证收回一次（仅内存；落库见 persistHealedFinishReport）
  const healed = healFinishReportPackage(rawPkg, album)
  const rawNodes = sortFlowNodes(
    Array.isArray(healed.pkg.flowNodes) ? healed.pkg.flowNodes : [],
  )
  if (!rawNodes.length) {
    return {
      flowVersion,
      usesFlowTimeline: false,
      docs: [],
      pendingConfirmCount: 0,
      progressLabel: '',
      focusNodeId: '',
      latestDocTitle: '',
      pendingConfirmKind: '',
      nodeUpdatedAt: latestFlowActivityAt(album),
      issues: [],
      issueSummary: {
        complaint: '',
        headline: '',
        totals: { approved: 0, pending: 0, approvedText: '', pendingText: '' },
        counts: { pending: 0, rework: 0, working: 0, done: 0 },
      },
    }
  }
  const allMapped = rawNodes.map((node) => mapFlowNodeForView(node, albumNodes))
  const mapped = allMapped
    .filter((node) => isOwnerDocumentKind(node.kind))
    .filter((node) => {
      const doc = node.document || {}
      if (String(doc.status || '') !== 'cancelled') return true
      // 未发出即作废：车主链不展示
      return String(doc.cancelledFromStatus || '') === 'pending_confirm'
    })

  const docs = mapped.map((node) => {
    const contentReady = isOwnerDocContentReady(node)
    if (!contentReady) {
      return {
        id: node.id,
        kind: node.kind,
        title: node.kind === 'intake' || node.kind === 'intake_inspection' ? '接车报告' : node.title || '',
        segmentLabel: node.segmentLabel || '',
        statusLabel: '待进行',
        needsConfirm: false,
        locked: true,
        stepState: 'upcoming',
        styleVariant: node.kind === 'inspection_report' ? 'evidence' : 'document',
      }
    }
    const card = mapOwnerFlowDocCard(node, album, allMapped)
    const done = isFlowNodeDone(node) && !card.needsConfirm
    return {
      ...card,
      locked: false,
      stepState: card.needsConfirm ? 'current' : done ? 'done' : 'current',
      statusLabel: card.needsConfirm
        ? '待确认'
        : done
          ? card.statusLabel || '已完成'
          : card.statusLabel || '进行中',
    }
  })

  const focusPending = docs.find((row) => row.needsConfirm)
  const focusCurrent =
    focusPending || docs.find((row) => !row.locked && row.stepState === 'current')
  const finalDocs = docs.map((row) => {
    if (row.locked) return row
    if (focusPending) {
      if (row.id === focusPending.id) return { ...row, stepState: 'current' }
      return { ...row, stepState: 'done', needsConfirm: false }
    }
    if (focusCurrent && row.id === focusCurrent.id) {
      return { ...row, stepState: 'current' }
    }
    if (!row.locked && row.stepState !== 'done') {
      // 多个可读未完成时：仅第一个标 current，其余 done
      const firstCurrentId = (docs.find((d) => !d.locked && d.stepState === 'current') || {}).id
      if (row.id !== firstCurrentId) return { ...row, stepState: 'done' }
    }
    return row
  })

  // 交车凭证：按流程顺序挂上「本次维修相关报告」入口（仅交车之前的可读单据）
  const repairIndex = finalDocs.findIndex(
    (row) => row && !row.locked && row.kind === 'repair_report',
  )
  if (repairIndex >= 0) {
    finalDocs[repairIndex] = {
      ...finalDocs[repairIndex],
      reportLinks: buildFinishReportLinks(finalDocs.slice(0, repairIndex)),
    }
  }

  const pendingConfirmCount = finalDocs.filter((row) => row.needsConfirm).length
  const focusNode =
    finalDocs.find((row) => row.needsConfirm) ||
    finalDocs.find((row) => row.stepState === 'current') ||
    null
  const latestUnlocked = [...finalDocs].reverse().find((row) => !row.locked)
  const visibleNodeIds = finalDocs
    .filter((row) => row && !row.locked)
    .map((row) => String(row.id || ''))
  const issueView = buildOwnerIssues(rawNodes, visibleNodeIds)

  return {
    flowVersion,
    usesFlowTimeline: true,
    docs: finalDocs,
    pendingConfirmCount,
    progressLabel: deriveOwnerProgressLabel(finalDocs, album),
    focusNodeId: focusNode ? focusNode.id : '',
    latestDocTitle: latestUnlocked ? latestUnlocked.title : '',
    pendingConfirmKind: focusPending ? String(focusPending.kind || '') : '',
    nodeUpdatedAt: latestFlowActivityAt(album),
    issues: issueView.issues,
    issueSummary: {
      complaint: issueView.complaint,
      headline: issueView.headline,
      totals: issueView.totals,
      counts: issueView.counts,
    },
  }
}

function stampMillis(value) {
  const t = new Date(value).getTime()
  return Number.isFinite(t) ? t : 0
}

/** 节点上最近一次写下的时间。不用相册创建时间。 */
function latestFlowActivityAt(album) {
  let best = 0
  const take = (value) => {
    const t = stampMillis(value)
    if (t > best) best = t
  }
  readFlowNodesRaw(album).forEach((node) => {
    const doc = (node && node.document) || {}
    take(doc.deliveredAt)
    take(doc.confirmedAt)
    take(doc.sentAt)
    take(node && node.updatedAt)
    const content = (node && node.content) || {}
    take(content.receivedAt)
    take(content.inspectedAt)
    take(content.finishedAt)
  })
  ;(Array.isArray(album && album.images) ? album.images : []).forEach((img) => {
    take(img && (img.updatedAt || img.createdAt))
  })
  take(album && album.updatedAt)
  return best ? new Date(best).toISOString() : ''
}

/** 报价确认后的连带动作：工单是施工过程的如实记录，不由报价派生，
 *  所以这里只放行后面的工单节点开工，不再塞一份items 给它 */
function applyQuoteConfirmedSideEffects(nodes, index) {
  const node = nodes[index]
  const isAddon =
    node &&
    ((node.kind === 'quote_confirm' && String(node.insertedReason || '') === 'addon') ||
      node.kind === 'addon_quote_confirm')
  if (!isAddon) {
    unlockNextNode(nodes, index)
    return
  }
  // 补充报价确认：只解锁紧跟它的补充施工节点。
  // 施工未完结时没有补充施工节点，新项目继续在原施工节点上做，不动原施工状态。
  const addonWork = (nodes || []).find(
    (item) => item && item.kind === 'work' && String(item.parentNodeId || '') === node.id,
  )
  if (addonWork && (addonWork.status === 'locked' || addonWork.status === 'pending')) {
    addonWork.status = 'in_progress'
  }
}

async function tryCompleteAlbumAfterRepairConfirm(
  albumId,
  { storeId = '', merchantId = '', asSystem = false } = {},
) {
  try {
    const { loadAlbum, completeMerchantServiceAlbum } = require('./service-album.service')
    const album = await loadAlbum(albumId)
    if (!album) return false
    const status = String(album.status || '')
    if (status === 'completed' || status === 'published') return true
    await completeMerchantServiceAlbum(
      albumId,
      storeId || album.storeId || '',
      merchantId || album.merchantId || '',
      { asSystem: Boolean(asSystem) || !merchantId },
    )
    return true
  } catch (err) {
    console.warn(
      '[service-flow] auto complete after repair confirm failed',
      albumId,
      err && err.message,
    )
    return false
  }
}

/**
 * 确认动作的单据内容合并口径（车主确认与商家代确认共用）。
 * 单据业务内容只在节点 content。
 * 确认不改方案内容：忽略传入内容里的 lines，防止前端空编辑行盖掉商家方案。
 */
function mergeConfirmPayload(node, incoming = {}) {
  const incomingPayload = { ...(incoming && typeof incoming === 'object' ? incoming : {}) }
  delete incomingPayload.lines
  return {
    ...contentOfFlowNode(node),
    ...incomingPayload,
  }
}

/**
 * 已冻结快照补上车主逐项答复：快照仍代表「车主看到的那一版」，
 * 只把 decision / decisionNote 贴回同名行。版本号与归档语义不变。
 */
function annotateRenderDocDecisions(doc = {}, lines = []) {
  const snap = doc && doc.renderDoc
  if (!snap || !snap.doc || !Array.isArray(snap.doc.lines)) return doc
  const picks = new Map()
  ;(Array.isArray(lines) ? lines : []).forEach((line) => {
    const name = String((line && line.name) || '').trim()
    if (!name || !line.decision) return
    picks.set(name, {
      decision: line.decision,
      decisionNote: String(line.decisionNote || ''),
    })
  })
  if (!picks.size) return doc
  return {
    ...doc,
    renderDoc: {
      ...snap,
      doc: {
        ...snap.doc,
        lines: snap.doc.lines.map((row) => {
          const pick = picks.get(String((row && row.name) || '').trim())
          return pick ? { ...row, ...pick } : row
        }),
      },
    },
  }
}

/** 车主逐项授权：只写报价行的决策字段，不碰商家方案 */
function applyOwnerLineDecisions(lines = [], decisions = []) {
  const list = Array.isArray(lines) ? lines : []
  const picks = Array.isArray(decisions) ? decisions : []
  if (!picks.length) return list
  const byName = new Map()
  const byId = new Map()
  picks.forEach((item) => {
    if (!item) return
    const name = String(item.name || '').trim()
    const id = String(item.id || item.lineId || '').trim()
    const decision = String(item.decision || '').trim()
    if (decision !== 'agree' && decision !== 'defer' && decision !== 'reject') {
      const err = new Error('授权选择无效，请重新确认')
      err.status = 400
      throw err
    }
    const pick = {
      decision,
      note: String(item.note || item.decisionNote || '').trim().slice(0, 200),
    }
    if (name) byName.set(name, pick)
    if (id) byId.set(id, pick)
  })
  if (!byName.size && !byId.size) return list
  const decidedAt = new Date().toISOString()
  return list.map((line) => {
    const name = String((line && line.name) || '').trim()
    const id = String((line && line.id) || '').trim()
    // 车主看到的是行名，id 可能因视图重算，只作兜底
    const pick = (name && byName.get(name)) || (id && byId.get(id)) || null
    if (!pick) return line
    return {
      ...line,
      decision: pick.decision,
      decisionNote: pick.note,
      decidedAt,
    }
  })
}

/** 车主确认方案 / 完工 */
async function ownerConfirmFlowDocument(albumId, userId, nodeId, payload = {}) {
  const { loadAlbum, mapNodesForView } = require('./service-album.service')
  const album = await loadAlbum(albumId)
  if (!album) {
    const err = new Error('相册不存在或已被删除')
    err.status = 404
    throw err
  }
  const user = await prisma.user.findUnique({ where: { id: userId } })
  const phone = (user && user.phone) || ''
  const allowed =
    album.userId === userId || (phone && album.userPhone === phone)
  if (!allowed) {
    const err = new Error('手机号与门店登记不一致，请联系门店核对。')
    err.status = 403
    throw err
  }

  const id = String(nodeId || '').trim()
  if (!id) {
    const err = new Error('缺少节点 ID')
    err.status = 400
    throw err
  }

  let confirmedKind = ''
  await writeFlowPackage(albumId, (pkg) => {
    const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
    const index = nodes.findIndex((n) => n.id === id)
    if (index < 0) {
      const err = new Error('单据不存在')
      err.status = 404
      throw err
    }
    const kind = nodes[index].kind
    confirmedKind = kind
    const intakeConfirm = kind === 'intake' || kind === 'intake_inspection'
    if (!intakeConfirm && kind !== 'quote_confirm' && kind !== 'repair_report' && kind !== 'addon_quote_confirm') {
      const err = new Error('该单据无需确认')
      err.status = 400
      throw err
    }
    const prevDoc = nodes[index].document || emptyDocument('')
    const docStatus = String(prevDoc.status || '')
    if (docStatus === 'confirmed') {
      const err = new Error('该单据已确认')
      err.status = 400
      throw err
    }
    if (docStatus !== 'pending_confirm') {
      const err = new Error('门店尚未发送确认')
      err.status = 400
      throw err
    }
    // 单据业务内容只在节点 content，document 只留信封字段。
    const mergedPayload = mergeConfirmPayload(nodes[index], payload.content)
    const isQuoteDoc = kind === 'quote_confirm' || kind === 'addon_quote_confirm'
    if (isQuoteDoc) {
      const gaps = collectQuoteConfirmGaps(mergedPayload)
      if (gaps.length) {
        const err = new Error(gaps[0] || '方案内容不完整')
        err.status = 400
        throw err
      }
    }
    // 逐项授权落回报价行：同意照常施工，暂缓/拒绝保留在车辆历史
    const nextContent =
      isQuoteDoc && Array.isArray(mergedPayload.lines)
        ? {
            ...mergedPayload,
            lines: applyOwnerLineDecisions(mergedPayload.lines, payload.decisions),
          }
        : mergedPayload
    const nextDoc = envelopeOnlyDocument({
      ...prevDoc,
      docType: prevDoc.docType || (intakeConfirm ? 'intake_confirm' : prevDoc.docType),
      status: 'confirmed',
      confirmedAt: new Date().toISOString(),
      confirmedBy: 'owner',
    })
    nodes[index] = {
      ...nodes[index],
      ...(isQuoteDoc ? { content: nextContent } : {}),
      status: intakeConfirm ? nodes[index].status : 'completed',
      document: isQuoteDoc ? annotateRenderDocDecisions(nextDoc, nextContent.lines) : nextDoc,
    }
    if (isQuoteDoc) {
      applyQuoteConfirmedSideEffects(nodes, index)
    } else if (!intakeConfirm) {
      unlockNextNode(nodes, index)
    }
    return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes }
  })

  let albumAutoCompleted = false
  if (confirmedKind === 'repair_report') {
    albumAutoCompleted = await tryCompleteAlbumAfterRepairConfirm(albumId, {
      storeId: album.storeId,
      merchantId: album.merchantId,
      asSystem: true,
    })
  }

  const refreshed = await loadAlbum(albumId)
  const viewNodes = mapNodesForView(refreshed)
  return {
    node: mapFlowNodeForView(
      sortFlowNodes(readFlowNodesRaw(refreshed)).find((n) => n.id === id) || {},
      viewNodes,
    ),
    ownerFlow: buildOwnerFlowView(refreshed, viewNodes),
    albumAutoCompleted,
  }
}

/**
 * 车主未同意补充报价：随单的补充施工一并撤掉，这张单留痕作废。
 * 只有原施工还没做完时才把施工恢复成进行中；交车过程中追加的被拒后回到交车，不重开施工。
 */
function applyAddonQuoteReject(nodes = [], options = {}) {
  const quoteId = String((options && options.quoteId) || '')
  const reason = String((options && options.reason) || '')
  const list = sortFlowNodes(Array.isArray(nodes) ? nodes : [])
  const quoteIdx = list.findIndex((n) => n && n.id === quoteId)
  if (quoteIdx < 0) return { error: '未找到该增项', status: 404, nodes: list }
  const quote = list[quoteIdx]
  const doc = quote.document || {}
  const removeIds = new Set()
  const collectDescendants = (parentId) => {
    list.forEach((n) => {
      if (!n || !n.id || n.id === quote.id) return
      if (String(n.parentNodeId || '') === parentId && !removeIds.has(n.id)) {
        removeIds.add(n.id)
        collectDescendants(n.id)
      }
    })
  }
  collectDescendants(quote.id)
  for (let k = quoteIdx + 1; k < list.length; k += 1) {
    const n = list[k]
    if (!n || String(n.insertedReason || '') !== 'addon') break
    if (n.kind === 'work') removeIds.add(n.id)
    else break
  }
  const reopenWork = !workStageFinished(list)
  let work = null
  if (reopenWork) {
    const workId = String(quote.parentNodeId || '').trim()
    work = workId ? list.find((n) => n && n.id === workId) : null
    if (!work || work.kind !== 'work') {
      for (let k = quoteIdx - 1; k >= 0; k -= 1) {
        if (list[k] && list[k].kind === 'work') {
          work = list[k]
          break
        }
      }
    }
    if (!work) return { error: '未找到可恢复的施工步骤', status: 400, nodes: list }
  }
  const nextNodes = list
    .filter((n) => n && !removeIds.has(n.id))
    .map((n) => {
      if (n.id === quote.id) {
        return {
          ...n,
          status: 'completed',
          document: {
            ...doc,
            status: 'cancelled',
            cancelReason: reason,
            cancelledBy: 'owner',
            cancelledAt: new Date().toISOString(),
            cancelledFromStatus: 'pending_confirm',
            statusLabel: '车主未同意',
          },
        }
      }
      if (work && n.id === work.id) return { ...n, status: 'in_progress' }
      return n
    })
  if (!reopenWork) {
    return { nodes: renumberSortOrders(sortFlowNodes(nextNodes)), reopenedWork: false }
  }
  const ordered = sortFlowNodes(nextNodes)
  const q = ordered.find((n) => n.id === quote.id)
  const w = ordered.find((n) => n.id === work.id)
  const beforeWork = ordered.filter(
    (n) => n.id !== quote.id && n.id !== work.id && Number(n.sortOrder) < Number(w.sortOrder),
  )
  const afterWork = ordered.filter(
    (n) => n.id !== quote.id && n.id !== work.id && Number(n.sortOrder) >= Number(w.sortOrder),
  )
  const rebuilt = beforeWork.concat([q, w], afterWork)
  renumberSortOrders(rebuilt)
  return { nodes: rebuilt, reopenedWork: true }
}

/** 车主不同意：增项等同取消本项并记车主拒绝；首次方案与完工退回门店修改 */
async function ownerRejectFlowDocument(albumId, userId, nodeId, payload = {}) {
  const { loadAlbum, mapNodesForView } = require('./service-album.service')
  const album = await loadAlbum(albumId)
  if (!album) {
    const err = new Error('相册不存在或已被删除')
    err.status = 404
    throw err
  }
  const user = await prisma.user.findUnique({ where: { id: userId } })
  const phone = (user && user.phone) || ''
  const allowed = album.userId === userId || (phone && album.userPhone === phone)
  if (!allowed) {
    const err = new Error('手机号与门店登记不一致，请联系门店核对。')
    err.status = 403
    throw err
  }

  const id = String(nodeId || '').trim()
  if (!id) {
    const err = new Error('缺少节点 ID')
    err.status = 400
    throw err
  }
  const reason = String((payload && payload.reason) || '').trim() || '车主拒绝'
  const previewNodes = sortFlowNodes(readFlowNodesRaw(album))
  const preview = previewNodes.find((n) => n && n.id === id)
  if (!preview) {
    const err = new Error('单据不存在')
    err.status = 404
    throw err
  }
  const kind = preview.kind
  const intakeConfirm = kind === 'intake' || kind === 'intake_inspection'
  if (!intakeConfirm && kind !== 'quote_confirm' && kind !== 'repair_report' && kind !== 'addon_quote_confirm') {
    const err = new Error('该单据无需确认')
    err.status = 400
    throw err
  }
  const docStatus = String((preview.document && preview.document.status) || '')
  if (docStatus !== 'pending_confirm') {
    const err = new Error('当前不能拒绝')
    err.status = 400
    throw err
  }

  const isAddon =
    (kind === 'quote_confirm' && String(preview.insertedReason || '') === 'addon') ||
    kind === 'addon_quote_confirm'

  if (isAddon) {
    await writeFlowPackage(albumId, (pkg) => {
      const result = applyAddonQuoteReject(pkg.flowNodes, { quoteId: id, reason })
      if (result.error) {
        const err = new Error(result.error)
        err.status = result.status
        throw err
      }
      return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: result.nodes }
    })

  } else {
    await writeFlowPackage(albumId, (pkg) => {
      const nodes = sortFlowNodes(Array.isArray(pkg.flowNodes) ? pkg.flowNodes : [])
      const index = nodes.findIndex((n) => n && n.id === id)
      if (index < 0) {
        const err = new Error('单据不存在')
        err.status = 404
        throw err
      }
      const prev = nodes[index]
      const prevDoc = prev.document || emptyDocument('')
      nodes[index] = {
        ...prev,
        status: intakeConfirm ? prev.status : 'in_progress',
        // 清掉上一次的检查结果：门店改完再提交时要重新查。
        // 否则内容指纹没变就复用旧结论，商家看不到模型介入、也不再等「正在检查」
        aiReview: null,
        document: {
          ...prevDoc,
          status: 'draft',
          ownerRejectReason: reason,
          ownerRejectedAt: new Date().toISOString(),
          statusLabel: '车主未同意',
        },
      }
      // 门店再次通知车主时是「检测报告 + 方案」一起发，检查挂在检测报告节点上。
      // 那份结论也要一并作废，否则第二次只会复用首次的结论、根本不再调用模型
      const isQuoteDoc =
        String(prev.kind || '') === 'quote_confirm' ||
        String(prev.kind || '') === 'addon_quote_confirm'
      if (isQuoteDoc) {
        for (let i = 0; i < nodes.length; i += 1) {
          const item = nodes[i]
          if (item && item.kind === 'inspection_report') nodes[i] = { ...item, aiReview: null }
        }
      }
      return { ...pkg, flowVersion: FLOW_VERSION, flowNodes: nodes }
    })
  }

  const refreshed = await loadAlbum(albumId)
  const viewNodes = mapNodesForView(refreshed)
  return {
    ownerFlow: buildOwnerFlowView(refreshed, viewNodes),
  }
}

/**
 * 商家确认「疑似纸质单据」的图：
 * - isDoc=false：不是单据，允许其进入公域（写 docConfirmed）
 * - isDoc=true：是单据，不上网（写 docKeepPrivate，停止提示；本就不进公域）
 * 只写标记，不改打码结论。
 */
async function confirmFlowPhotoDocLike(
  albumId,
  storeId,
  nodeId,
  rawUrl,
  merchantId = '',
  options = {},
) {
  const { loadAlbum, assertMerchantAlbum } = require('./service-album.service')
  const album = await loadAlbum(albumId)
  assertMerchantAlbum(album, storeId, merchantId)
  const target = String(rawUrl || '').trim()
  if (!target) {
    const err = new Error('缺少图片地址')
    err.status = 400
    throw err
  }
  const pkg =
    album.contentPackageJson && typeof album.contentPackageJson === 'object'
      ? album.contentPackageJson
      : {}
  const flowNodes = Array.isArray(pkg.flowNodes) ? pkg.flowNodes : []
  if (!flowNodes.length) return { changed: false }
  if (nodeId && !flowNodes.some((n) => n && n.id === nodeId)) {
    const err = new Error('节点不存在')
    err.status = 404
    throw err
  }
  const { writeMaskedPairsIntoFlowNodes } = require('../utils/flow-photo-mask-writeback')
  const isDoc = Boolean(options && options.isDoc)
  const { nodes, changed } = writeMaskedPairsIntoFlowNodes(flowNodes, [
    isDoc ? { rawUrl: target, docKeepPrivate: true } : { rawUrl: target, docConfirmed: true },
  ])
  if (!changed) return { changed: false }
  await prisma.album.update({
    where: { id: albumId },
    data: { contentPackageJson: { ...pkg, flowNodes: nodes } },
  })
  return { changed: true }
}

module.exports = {
  FLOW_VERSION,
  readFlowVersion,
  readFlowNodesRaw,
  buildFlowView,
  buildOwnerFlowView,
  latestFlowActivityAt,
  buildHostContentReviewDocs,
  initFlowOnAlbum,
  writeFlowPackage,
  getMerchantAlbumFlow,
  updateFlowNode,
  confirmFlowPhotoDocLike,
  completeFlowNode,
  deliverFlowDocument,
  proxyConfirmFlowDocument,
  ownerConfirmFlowDocument,
  mergeConfirmPayload,
  applyOwnerLineDecisions,
  annotateRenderDocDecisions,
  ownerRejectFlowDocument,
  applyAddonQuoteReject,
  insertAddonPlan,
  cancelAddonPlan,
  reopenWorkForRework,
  createFollowUpAlbum,
  mapFlowNodeForView,
  healFinishReportPackage,
  persistHealedFinishReport,

}
