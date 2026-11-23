/**
 * 发给车主前的预览：字段与车主单据同一张，不另做摘要。
 */
const {
  ownerFindingResultLabel,
  REPAIR_CONFIRM_COPY,
} = require('../constants/service-flow-nodes')
const { quoteFace, resolveQuoteConfirmCopy } = require('./service-flow-quote-draft')
const { formatWorkDurationText, quoteLineAgreed } = require('./service-flow-docs')

function photoRows(list) {
  const rows = []
  ;(Array.isArray(list) ? list : []).forEach((item) => {
    const url = typeof item === 'string' ? item : item && (item.url || item.src)
    const text = String(url || '').trim()
    if (!text || rows.some((row) => row.url === text)) return
    rows.push({ url: text })
  })
  return rows
}

function moneySum(lines) {
  return (lines || []).reduce((sum, line) => {
    const n = Number(line && line.amount)
    return sum + (Number.isFinite(n) ? n : 0)
  }, 0)
}

/** 交车报告「本次维修相关报告」入口标题 */
const FINISH_REPORT_LINK_TITLES = {
  intake: '接车报告',
  intake_inspection: '接车报告',
  inspection_report: '检测报告',
  quote_confirm: '报价单',
  addon_quote_confirm: '补充报价单',
  work: '维修工单',
}

/**
 * 交车报告入口：只纳入交车之前的可读单据，供车主确认前回看。
 * 输入可以是车主端 doc 卡片，也可以是商家端流程节点。
 */
function buildFinishReportLinks(rows = []) {
  const list = Array.isArray(rows) ? rows : []
  const links = []
  const seen = {}
  list.forEach((row) => {
    if (!row || typeof row !== 'object') return
    const nodeId = String(row.id || row.nodeId || '').trim()
    if (!nodeId || seen[nodeId]) return
    if (row.locked === true || row.cancelled === true) return
    if (row.status === 'locked') return
    const doc = row.document && typeof row.document === 'object' ? row.document : {}
    if (String(doc.status || '') === 'cancelled') return
    const kind = String(row.kind || '').trim()
    const baseTitle = FINISH_REPORT_LINK_TITLES[kind]
    if (!baseTitle) return
    const isAddon =
      row.isAddon === true ||
      kind === 'addon_quote_confirm' ||
      String(row.insertedReason || '') === 'addon'
    let title = baseTitle
    if (isAddon) {
      if (kind === 'work') title = '补充施工'
      else if (kind === 'quote_confirm' || kind === 'addon_quote_confirm') title = '补充报价单'
    }
    seen[nodeId] = true
    links.push({ nodeId, kind, title })
  })
  return links
}

function quoteRows(lines) {
  return (Array.isArray(lines) ? lines : [])
    .map((line) => {
      const evidenceUrls = []
      const list = Array.isArray(line && line.evidenceUrls) ? line.evidenceUrls : []
      list.concat(line && line.evidenceUrl ? [line.evidenceUrl] : []).forEach((item) => {
        const url = String((typeof item === 'string' ? item : item && item.url) || '').trim()
        if (url && evidenceUrls.indexOf(url) < 0) evidenceUrls.push(url)
      })
      return {
        id: String((line && line.id) || '').trim(),
        name: String((line && line.name) || '').trim(),
        brand: String((line && line.brand) || '').trim(),
        note: String((line && line.note) || '').trim(),
        amount: line && line.amount != null ? line.amount : '',
        evidenceUrls,
        // 车主逐项授权结果：单据重绘时保留，不因快照重建丢答复
        decision: String((line && line.decision) || '').trim(),
        decisionNote: String((line && line.decisionNote) || '').trim(),
      }
    })
    .filter((line) => line.name)
}

function findingRows(findings) {
  return (Array.isArray(findings) ? findings : [])
    .map((row) => ({
      partName: String((row && row.partName) || '').trim(),
      result: ownerFindingResultLabel((row && row.result) || ''),
      advice: String((row && (row.advice || row.caption)) || '').trim(),
      images: photoRows((row && row.images) || (row && row.url ? [row.url] : [])),
    }))
    .filter((row) => row.partName || row.advice || row.images.length)
}

function looksMaskedPlate(plate) {
  return /\*{2,}/.test(String(plate || ''))
}

function previewAlbumOf(album = {}) {
  const vehicle = (album && (album.vehicle || album.vehicleJson)) || {}
  const store = (album && album.store) || {}
  return {
    storeName: String((album && (album.storeName || store.name)) || '').trim(),
    templateId: String((album && album.templateId) || '').trim(),
    serviceName: String((album && album.serviceName) || '').trim(),
    vehicle,
  }
}

function workItemsFromFindings(findings = []) {
  return (Array.isArray(findings) ? findings : [])
    .map((row) => ({
      name: String((row && (row.partName || row.name)) || '').trim(),
      brand: String((row && row.brand) || '').trim(),
      material: String((row && row.material) || '').trim(),
      qty: String((row && row.qty) || '').trim(),
      note: String((row && (row.caption || row.note)) || '').trim(),
      images: photoRows((row && row.images) || (row && row.url ? [row.url] : [])),
      amount: row && row.amount != null ? row.amount : '',
      quoteLineId: String((row && row.quoteLineId) || '').trim(),
      rework: Boolean(row && row.rework),
    }))
    .filter((row) => row.name)
}

/** 报价行真源在节点 content；历次报价一起取 */
function quoteLinesOfNode(node) {
  const content = (node && node.content) || {}
  return Array.isArray(content.lines) ? content.lines : []
}

function quoteTotalsFromNodes(nodes = []) {
  const quoteByName = {}
  let quoteTotal = 0
  ;(nodes || []).forEach((node) => {
    if (!node || (node.kind !== 'quote_confirm' && node.kind !== 'addon_quote_confirm')) return
    const status = String((node.document && node.document.status) || '')
    if (status === 'cancelled') return
    quoteLinesOfNode(node).forEach((line) => {
      if (!quoteLineAgreed(line)) return
      const name = String((line && line.name) || '').trim()
      const amount = Number(line && line.amount)
      if (!name || !Number.isFinite(amount)) return
      quoteByName[name] = (quoteByName[name] || 0) + amount
      quoteTotal += amount
    })
  })
  return { quoteByName, quoteTotal }
}

function finishWorkItemsFromFindingsList(findingsList = [], quoteByName = {}) {
  const workItems = []
  ;(Array.isArray(findingsList) ? findingsList : []).forEach((findings) => {
    workItemsFromFindings(findings).forEach((item) => {
      const own = Number(item.amount)
      const fromQuote = quoteByName[item.name]
      workItems.push({
        name: item.name,
        brand: item.brand,
        note: item.note,
        amount: Number.isFinite(own) && own > 0 ? own : fromQuote != null ? fromQuote : '',
        rework: item.rework === true,
      })
    })
  })
  return workItems
}

function formatClerkAtForDoc(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/)
  if (iso) {
    return `${Number(iso[2])}月${Number(iso[3])}日 ${iso[4] || '00'}:${iso[5] || '00'}`
  }
  const cn = raw.match(/^(\d{1,2})月(\d{1,2})日(?:\s+(\d{1,2}):(\d{2}))?/)
  if (cn) {
    const time = cn[3] != null ? `${String(Number(cn[3])).padStart(2, '0')}:${cn[4] || '00'}` : ''
    return `${Number(cn[1])}月${Number(cn[2])}日${time ? ` ${time}` : ''}`
  }
  return raw
}

/** 交给车主的单据用完整车牌。展示号是打码后的，只在没有明文时才用。 */
function albumMetaLine(album, mileageText) {
  const vehicle = (album && album.vehicle) || {}
  const full = String(vehicle.plate || vehicle.plateNumber || '').trim()
  const display = String(vehicle.plateDisplay || '').trim()
  const plate =
    (full && !looksMaskedPlate(full) && full) ||
    (display && !looksMaskedPlate(display) && display) ||
    full ||
    display
  const name = [vehicle.brand, vehicle.series, vehicle.model]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' ')
  // 报告正文没带里程时用相册建档里程兜底（接车报告）
  const explicit = String(mileageText || '').trim()
  const albumMileage = Number(vehicle.mileage)
  const mileage =
    explicit ||
    (Number.isFinite(albumMileage) && albumMileage > 0
      ? `里程 ${albumMileage.toLocaleString('zh-CN')} km`
      : '')
  return [plate, name, mileage].filter(Boolean).join(' · ')
}

/**
 * 接车报告入店照片：未发出跟留证；已发出只认定稿 photos。
 * 旧册缺定稿时由库侧一次收回，读侧不再用编辑底稿补洞。
 */
function intakePhotoRowsFromContent(content = {}, options = {}) {
  const issued = Boolean(options.issued)
  const sealed = photoRows(content && content.photos)
  if (issued) return sealed
  const pending = photoRows(content && content.pendingImages)
  return pending.length ? pending : sealed
}

/** 商家预览与车主打开共用：从节点内容拼接车报告 */
function buildIntakePreviewFromContent(content = {}, album = {}, options = {}) {
  const bag = content && typeof content === 'object' ? content : {}
  const issued = Boolean(options.issued)
  const mileageText = String(options.mileageText || '').trim()
  return buildOwnerPreviewDoc({
    family: 'intake',
    album: previewAlbumOf(album),
    chiefComplaint: String(bag.chiefComplaint || '').trim(),
    photos: intakePhotoRowsFromContent(bag, { issued }),
    mileageText,
    belongings: String(bag.belongings || '').trim(),
    fuelReading: String(bag.fuelReading || '').trim(),
    signName: String(options.signName != null ? options.signName : bag.receiverName || '').trim(),
    signAt: formatClerkAtForDoc(
      options.signAt != null ? options.signAt : bag.receivedAt || '',
    ),
  })
}

function buildOwnerPreviewDoc(input = {}) {
  const family = String(input.family || '')
  const album = input.album || {}
  const storeName = String(album.storeName || '').trim()
  const signName = String(input.signName || '').trim()
  const signAt = String(input.signAt || '').trim()
  const signLabel = String(input.signLabel || '').trim()
  const signAtLabel = String(input.signAtLabel || '').trim()
  const metaLine = albumMetaLine(album, input.mileageText)
  const face = quoteFace({
    templateId: album.templateId,
    serviceName: album.serviceName || '',
  })
  if (family === 'intake') {
    const photos = photoRows(input.photos)
    const chiefComplaint = String(input.chiefComplaint || '').trim()
    const doc = {
      kind: 'intake',
      title: '接车报告',
      styleVariant: 'document',
      storeName,
      chiefComplaint,
      // 里程只在 metaLine，正文不再重复 mileageText
      mileageText: '',
      fuelReading: String(input.fuelReading || '').trim(),
      belongings: String(input.belongings || '').trim(),
      photos,
      needsConfirm: false,
      metaLine,
      signLabel: signLabel || '接车人',
      signName,
      signAtLabel: signAtLabel || '时间',
      signAt,
    }
    return {
      doc,
      quoteLines: [],
      hasBody: Boolean(
        chiefComplaint ||
          photos.length ||
          String(input.mileageText || '').trim() ||
          doc.fuelReading ||
          doc.belongings,
      ),
    }
  }
  if (family === 'inspect') {
    const findings = findingRows(input.findings)
    const chiefComplaint = String(input.chiefComplaint || '').trim()
    return {
      doc: {
        kind: 'inspection_report',
        title: '检测报告',
        styleVariant: 'evidence',
        storeName,
        chiefComplaint,
        findings,
        conclusion: '',
        needsConfirm: false,
        metaLine,
        signLabel: signLabel || '检测人',
        signName,
        signAtLabel: signAtLabel || '时间',
        signAt,
      },
      quoteLines: quoteRows(input.quoteLines),
      hasBody: Boolean(findings.length || chiefComplaint),
    }
  }
  if (family === 'quote') {
    const lines = quoteRows(input.lines)
    const discoveryImages = photoRows(input.discoveryImages).map((row) => row.url)
    const discoveryNote = String(input.discoveryNote || '').trim()
    const isAddon = Boolean(input.isAddon)
    const total = moneySum(lines)
    return {
      doc: {
        kind: isAddon ? 'addon_quote_confirm' : 'quote_confirm',
        title: isAddon ? face.addonTitle : '报价单',
        styleVariant: 'document',
        storeName,
        isAddon,
        lines,
        discoveryNote,
        discoveryImages,
        totalAmountLabel: lines.length ? `合计 ¥${total.toFixed(2)}` : '',
        confirmCopy: resolveQuoteConfirmCopy({
          templateId: album.templateId,
          serviceName: album.serviceName || '',
        }),
        needsConfirm: false,
        metaLine,
      },
      quoteLines: [],
      hasBody: Boolean(lines.length || discoveryNote || discoveryImages.length),
    }
  }
  if (family === 'work') {
    const items = (Array.isArray(input.workItems) ? input.workItems : [])
      .map((row) => ({
        name: String((row && row.name) || '').trim(),
        brand: String((row && row.brand) || '').trim(),
        material: String((row && row.material) || '').trim(),
        qty: String((row && row.qty) || '').trim(),
        note: String((row && row.note) || '').trim(),
        images: photoRows((row && row.images) || []),
      }))
      .filter((row) => row.name)
    return {
      doc: {
        kind: 'work',
        title: input.addon ? '补充施工' : '维修工单',
        styleVariant: 'document',
        storeName,
        items,
        needsConfirm: false,
        metaLine,
        signLabel: signLabel || '施工人',
        signName,
        signAtLabel: signAtLabel || '完工时间',
        signAt,
      },
      quoteLines: [],
      hasBody: Boolean(items.length || signName || signAt),
    }
  }
  if (family === 'finish') {
    const workItems = (Array.isArray(input.workItems) ? input.workItems : [])
      .map((row) => ({
        name: String((row && (row.name || row.partName)) || '').trim(),
        brand: String((row && row.brand) || '').trim(),
        material: String((row && row.material) || '').trim(),
        qty: String((row && row.qty) || '').trim(),
        note: String((row && (row.note || row.caption)) || '').trim(),
        amount: row && row.amount != null ? row.amount : '',
        // 返工重新施工的记录如实保留，报告上标「返工」
        rework: Boolean(row && row.rework),
        // 施工说明 + 图片即验收：报告项目清单直接带施工图
        images: photoRows((row && row.images) || []),
      }))
      .filter((row) => row.name)
    const warrantyPeriod = String(input.warrantyPeriod || '').trim()
    const warrantyNotes = String(input.warrantyNotes || '').trim()
    const acceptanceItems = (Array.isArray(input.acceptanceItems) ? input.acceptanceItems : [])
      .map((row, index) => {
        const obj = row && typeof row === 'object' ? row : {}
        const name = String(obj.name || '').trim()
        if (!name) return null
        const result = obj.rework
          ? 'rework'
          : ['pass', 'observe', 'rework'].includes(obj.result)
            ? obj.result
            : ''
        const images = photoRows(obj.images || [])
        return {
          id: String(obj.id || '').trim() || `acc_${index + 1}`,
          kind: obj.kind === 'exterior' ? 'exterior' : 'work',
          name,
          note: String(obj.note || '').trim(),
          result,
          resultLabel: result
            ? { pass: '合格', observe: '建议观察', rework: '需返工' }[result]
            : '',
          resultTone: result || 'observe',
          images,
          missingPhoto: Boolean(obj.kind === 'exterior' && !images.length),
          // 未施工交代（施工节点写入）：数据保留，交车凭证不再展示
          unbuiltReason: String(obj.unbuiltReason || '').trim(),
          unbuiltNote: String(obj.unbuiltNote || '').trim(),
        }
      })
      .filter(Boolean)
    // 整车外观照：交车节点验收清单里的「外观」行
    const exteriorRow = acceptanceItems.find((row) => row.kind === 'exterior') || null
    const exteriorImages = exteriorRow ? exteriorRow.images : []
    const exteriorMissing = Boolean(exteriorRow && !exteriorImages.length)
    const workDurationText = formatWorkDurationText(input.workDurationMinutes)
    // 交车凭证只写交车里程
    const finishMetaLine = albumMetaLine(album, String(input.mileageText || '').trim())
    return {
      doc: {
        kind: 'repair_report',
        title: '交车报告',
        styleVariant: 'document',
        storeName,
        // 兼容字段：公开章与商家回填仍读 content 派生值，交车凭证不渲染
        workItems,
        acceptanceItems,
        exteriorImages,
        exteriorMissing,
        exteriorPhotoWaived: input.exteriorPhotoWaived === true,
        workDurationText,
        reportLinks: Array.isArray(input.reportLinks) ? input.reportLinks : [],
        warrantyPeriod,
        warrantyNotes,
        confirmCopy: REPAIR_CONFIRM_COPY,
        needsConfirm: false,
        metaLine: finishMetaLine,
        signLabel: signLabel || '交付人',
        signName,
        signAt,
        signAtLabel: signAtLabel || '交车时间',
      },
      quoteLines: [],
      hasBody: Boolean(
        workItems.length ||
          acceptanceItems.length ||
          warrantyPeriod ||
          warrantyNotes ||
          exteriorImages.length ||
          workDurationText,
      ),
    }
  }
  return { doc: null, quoteLines: [], hasBody: false }
}

module.exports = {
  buildOwnerPreviewDoc,
  buildFinishReportLinks,
  buildIntakePreviewFromContent,
  intakePhotoRowsFromContent,
  previewAlbumOf,
  workItemsFromFindings,
  quoteTotalsFromNodes,
  finishWorkItemsFromFindingsList,
  formatClerkAtForDoc,
}
