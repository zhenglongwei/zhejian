const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const { uploadImagesBatch } = require('../../../utils/media-upload')
const { reasonText } = require('./ai-helper')
const {
  REPAIR_INSPECTION_RESULT,
  REPAIR_INSPECTION_RESULT_LABEL,
  REPAIR_INSPECTION_RESULT_TONE,
  REPAIR_INSPECTION_MATCH_LABEL,
} = require('../../../constants/repair-inspection')

const ORDER_PHOTO_LIMITS = { exterior: 9, odometer: 1, fuelGauge: 1 }
const DETECTION_PHOTO_LIMIT = 9
const INSPECTION_RESULTS = Object.values(REPAIR_INSPECTION_RESULT)

let detectionSeq = 0
function nextDetectionKey() {
  detectionSeq += 1
  return `detection_${Date.now()}_${detectionSeq}`
}

function emptyDetectionItem() {
  return { key: nextDetectionKey(), id: '', title: '', diagnosis: '', plan: '', evidence: [], ai: false }
}

function detectionItemsOf(view) {
  const items = ((view && view.issues) || []).map((issue) => ({
    key: issue.id || nextDetectionKey(),
    id: issue.id || '',
    title: issue.title || '',
    diagnosis: issue.diagnosis || '',
    plan: issue.plan || '',
    evidence: (issue.evidence || [])
      .map((item) => (typeof item === 'string' ? item : item && item.url))
      .filter(Boolean),
    ai: false,
  }))
  return items.length ? items : [emptyDetectionItem()]
}

function pendingQuoteCount(view) {
  return ((view && view.issues) || []).filter((issue) => {
    const projects = issue.projects || []
    return !projects.length || projects.some((p) => !p.isFree && !(Number(p.amount) > 0))
  }).length
}

function inspectionSummaryOf(inspection, items) {
  if (!inspection || !Array.isArray(inspection.items)) return ''
  const recorded = (items || []).map((item) => String(item.title || '').trim()).filter(Boolean).join('；')
  const pending = inspection.items.filter((item) => !item.label || !recorded.includes(item.label))
  const source = recorded && pending.length ? pending : inspection.items
  const labels = source.slice(0, 3).map((item) => item.label).filter(Boolean)
  if (!labels.length) return ''
  return `${recorded ? '建议补查' : '建议检测'}：${labels.join(' · ')}`
}

/** 后端返回的清单补上展示字段；非法结构视为无清单 */
function decorateInspection(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null
  const items = raw.items
    .filter((item) => item && item.key)
    .map((item) => {
      const result = INSPECTION_RESULTS.includes(item.result) ? item.result : ''
      return {
        key: item.key,
        label: item.label || '',
        hint: item.hint || '',
        categoryKey: item.categoryKey || '',
        note: item.note || '',
        photos: Array.isArray(item.photos) ? item.photos.filter(Boolean) : [],
        result,
        resultLabel: REPAIR_INSPECTION_RESULT_LABEL[result] || '',
        tone: REPAIR_INSPECTION_RESULT_TONE[result] || 'gray',
      }
    })
  if (!items.length) return null
  return {
    categoryKeys: Array.isArray(raw.categoryKeys) ? raw.categoryKeys : [],
    categories: Array.isArray(raw.categories) ? raw.categories : [],
    matchedBy: raw.matchedBy || '',
    matchedByLabel: REPAIR_INSPECTION_MATCH_LABEL[raw.matchedBy] || '',
    sourceText: raw.sourceText || '',
    generatedAt: raw.generatedAt || '',
    categoryText: (Array.isArray(raw.categories) ? raw.categories : [])
      .map((c) => (c && c.label) || '')
      .filter(Boolean)
      .join(' / '),
    items,
  }
}


function normalizeOrderForm(order = {}) {
  const initialState =
    order.initialState && typeof order.initialState === 'object' && !Array.isArray(order.initialState)
      ? order.initialState
      : {}
  const savedPhotos =
    initialState.photos && typeof initialState.photos === 'object' && !Array.isArray(initialState.photos)
      ? initialState.photos
      : {}
  const photos = {}
  Object.keys(ORDER_PHOTO_LIMITS).forEach((group) => {
    photos[group] = Array.isArray(savedPhotos[group]) ? savedPhotos[group].filter(Boolean) : []
  })
  return {
    mileage: order.mileage !== null && order.mileage !== undefined ? String(order.mileage) : '',
    advisor: order.advisor || '',
    eta: order.eta || '',
    ownerRequest: String(initialState.ownerRequest || ''),
    initialState,
    photos,
  }
}

/** 车辆信息可能来自 VIN 解析，也可能是店员手填，接车页允许修正 */
function emptyVehicleForm() {
  return {
    plate: '',
    modelName: '',
    vin: '',
    engineModel: '',
    chassisCode: '',
    displacement: '',
    gearbox: '',
  }
}

/** 多问题并行时，只统计能驱动全局按钮的两件事，不虚构单一「下一步」 */
function computeManageFlags(view = {}) {
  const issues = view.issues || []
  const pendingConfirm = issues.some((it) =>
    (it.projects || []).some((p) => p.quoteStatus === 'issued' && p.decision === 'pending'),
  )
  const allDone = issues.length > 0 && issues.every((it) => ['done', 'rejected'].includes(it.status))
  return { pendingConfirm, allDone }
}

/** 默认节点按业务进度选择：报价未确认留在报价，确认后才进施工 */
function deriveDefaultNode(view = {}) {
  const order = view.order || {}
  const initialState = order.initialState && typeof order.initialState === 'object' ? order.initialState : {}
  if (initialState.intakeSaved !== true) return 'intake'
  const issues = view.issues || []
  if (!issues.length) return 'issue'
  const projects = issues.reduce((list, issue) => list.concat(issue.projects || []), [])
  const hasWork = (view.work || []).some((item) => !item.isVirtual) || projects.some((item) => item.workStatus)
  const quotePending =
    !projects.length ||
    projects.some((item) => ['draft', 'issued'].includes(item.quoteStatus) && item.decision === 'pending') ||
    projects.some((item) => !item.isFree && !(Number(item.amount) > 0))
  if (quotePending) return 'quote'
  if (hasWork || projects.every((item) => item.quoteStatus === 'confirmed')) return 'work'
  if (issues.every((issue) => ['done', 'rejected'].includes(issue.status))) return 'work'
  return 'quote'
}

/** 报价节点按最新报价状态决定下一步：草稿继续报价、待确认查看、已确认进入施工 */
function deriveQuoteState(view = {}) {
  const issues = (view.issues || []).filter((issue) => issue.status !== 'rejected')
  if (!issues.length) return 'none'
  const quotes = (view.quotes || []).filter((quote) => quote.status !== 'cancelled')
  const currentQuotes = issues.map((issue) => {
    const chain = quotes.filter((quote) => (quote.issueId || '') === issue.id)
    return [...chain].reverse().find((quote) => quote.status !== 'cancelled') || null
  })
  if (currentQuotes.some((quote) => !quote || quote.status === 'draft')) return 'draft'
  if (currentQuotes.some((quote) => quote.status === 'issued')) return 'pending'
  if (currentQuotes.every((quote) => quote.status === 'confirmed')) {
    return (view.work || []).some((item) => !item.isVirtual) ? 'working' : 'confirmed'
  }
  return 'draft'
}

Page({
  data: {
    d: null,
    activeTab: 'project',
    albumId: '',
    activeNode: '',
    nodes: [
      { key: 'intake', label: '接车' },
      { key: 'issue', label: '检测' },
      { key: 'quote', label: '报价' },
      { key: 'work', label: '施工' },
    ],
    initialized: false,
    orderDirty: false,
    orderForm: normalizeOrderForm(),
    savingOrder: false,
    uploadingGroup: '',
    pendingConfirm: false,
    allDone: false,
    financeVisible: false,
    intakeLocked: false,
    inspection: null,
    inspectionExpanded: false,
    inspectionEditingIndex: -1,
    inspectionDirty: false,
    generatingInspection: false,
    savingInspection: false,
    uploadingInspection: false,
    detectionItems: [emptyDetectionItem()],
    detectionGuidance: [],
    detectionDirty: false,
    detectionSaving: false,
    detectionUploading: false,
    detectionUploadingIndex: -1,
    aiRecognizingIndex: -1,
    inspectionSummary: '',
    quoteLabel: '去报价',
    quoteState: '',
    quotePrimaryLabel: '去报价',
    avatarText: '',
    intakePercent: 0,
    primaryLabel: '',
    vehicleMeta: '',
    vehicleForm: emptyVehicleForm(),
    vehicleDirty: false,
    savingVehicle: false,
    vehicleSheet: false,
    etaColumns: [[], []],
    etaDateValues: [],
    etaTimeValues: [],
    etaPickerValue: [0, 0],
  },

  onLoad(options) {
    const albumId = (options && options.albumId) || ''
    this.setData({ albumId, activeNode: options && options.detect === '1' ? 'issue' : '' })
    this.initEtaOptions()
    if (!albumId) wx.showToast({ title: '缺少相册信息', icon: 'none' })
  },

  onShow() {
    if (this.data.albumId) this.refresh()
  },

  async refresh(options = {}) {
    if (!this.data.albumId) {
      this.setData({ d: null })
      return
    }
    wx.showLoading({ title: '加载中', mask: true })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      const d = adapter.toOverview(view, this.data.activeTab)
      const activeNode = options.node || this.data.activeNode || deriveDefaultNode(view)
      const canSyncOrder =
        options.forceOrder ||
        (!this.data.orderDirty && !this.data.savingOrder && !this.data.uploadingGroup)
      const canSyncVehicle =
        options.forceVehicle || (!this.data.vehicleDirty && !this.data.savingVehicle)
      const quoteCount = pendingQuoteCount(view)
      const quoteState = deriveQuoteState(view)
      const quotePrimaryLabel =
        quoteState === 'confirmed' || quoteState === 'working'
          ? '去施工'
          : quoteState === 'pending'
            ? '查看报价'
            : '去报价'
      const patch = {
        d,
        activeNode,
        initialized: true,
        quoteLabel: quoteCount ? `去报价 · ${quoteCount} 项待报价` : '去报价',
        quoteState,
        quotePrimaryLabel,
      }
      const intakeLocked =
        (view.quotes || []).some((q) => q.status === 'issued' || q.status === 'confirmed') ||
        !!(view.delivery && view.delivery.generated)
      patch.intakeLocked = intakeLocked
      const flags = computeManageFlags(view)
      patch.pendingConfirm = flags.pendingConfirm
      patch.allDone = flags.allDone
      patch.financeVisible = (d.approvedValue || 0) > 0 || (d.pendingValue || 0) > 0
      if (canSyncOrder) {
        patch.orderForm = normalizeOrderForm(view.order || {})
      }
      if (canSyncVehicle) {
        const album = d.album || {}
        patch.vehicleForm = {
          plate: album.plate || '',
          modelName: album.modelName || '',
          vin: album.vin || '',
          engineModel: album.engineModel || '',
          chassisCode: album.chassisCode || '',
          displacement: album.displacement || '',
          gearbox: album.gearbox || '',
        }
      }
      if (!this.data.inspectionDirty && !this.data.savingInspection && !this.data.uploadingInspection) {
        patch.inspection = decorateInspection(((view.order || {}).initialState || {}).inspection)
      }
      if (
        options.forceDetection ||
        (!this.data.detectionDirty && !this.data.detectionSaving && !this.data.detectionUploading && this.data.aiRecognizingIndex < 0)
      ) {
        patch.detectionItems = detectionItemsOf(view)
      }
      const nextInspection = patch.inspection !== undefined ? patch.inspection : this.data.inspection
      const nextItems = patch.detectionItems || this.data.detectionItems
      patch.inspectionSummary = inspectionSummaryOf(nextInspection, nextItems)
      this.setData(patch)
      wx.setNavigationBarTitle({ title: activeNode === 'issue' ? '检测' : '主线' })
      this.syncIntakeMeta()
    } catch (e) {
      this.setData({ d: null })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  onTab(e) {
    const tab = e.currentTarget.dataset.tab
    if (!tab || tab === this.data.activeTab) return
    this.setData({ activeTab: tab })
    this.refresh()
  },

  onNode(e) {
    const node = e.currentTarget.dataset.node
    if (!this.data.nodes.some((item) => item.key === node) || node === this.data.activeNode) return
    this.setData({ activeNode: node })
    wx.setNavigationBarTitle({ title: node === 'issue' ? '检测' : '主线' })
  },

  onWork() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/work?albumId=${this.data.albumId}` })
  },

  onOwner() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/owner-progress?albumId=${this.data.albumId}` })
  },

  onDelivery() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/delivery?albumId=${this.data.albumId}` })
  },

  onAddDetection() {
    if (this.data.detectionSaving || this.data.detectionUploading) return
    this.setData({
      detectionItems: this.data.detectionItems.concat(emptyDetectionItem()),
      detectionDirty: true,
    })
  },

  /** 检测建议入口：没有清单时生成，有清单时展开 / 收起 */
  onInspectionEntry() {
    if (!this.data.inspection) {
      this.onGenerateInspection()
      return
    }
    this.setData({
      inspectionExpanded: !this.data.inspectionExpanded,
      inspectionEditingIndex: -1,
    })
  },

  /** 接车主按钮只保存接车，不处理车辆档案 */
  onPrimaryTap() {
    if (this.data.activeNode === 'intake') this.onSaveOrder()
  },

  onIssueAction(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&id=${id}`,
    })
  },

  onDetectionInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    if (!['title', 'diagnosis', 'plan'].includes(field) || !this.data.detectionItems[index]) return
    const items = this.data.detectionItems.slice()
    items[index] = { ...items[index], [field]: e.detail.value }
    this.setData({
      [`detectionItems[${index}].${field}`]: e.detail.value,
      detectionDirty: true,
      inspectionSummary: inspectionSummaryOf(this.data.inspection, items),
    })
  },

  onClearDetectionField(e) {
    if (this.data.detectionSaving || this.data.detectionUploading || this.data.aiRecognizingIndex >= 0) return
    const index = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    if (!['diagnosis', 'plan'].includes(field) || !this.data.detectionItems[index]) return
    this.setData({ [`detectionItems[${index}].${field}`]: '', detectionDirty: true })
  },

  onPickDetectionImage(e) {
    if (this.data.detectionSaving || this.data.detectionUploading || this.data.aiRecognizingIndex >= 0) return
    const index = Number(e.currentTarget.dataset.index)
    const item = this.data.detectionItems[index]
    if (!item) return
    const remain = DETECTION_PHOTO_LIMIT - item.evidence.length
    if (remain <= 0) {
      wx.showToast({ title: `最多 ${DETECTION_PHOTO_LIMIT} 张`, icon: 'none' })
      return
    }
    const wasDirty = this.data.detectionDirty
    this.setData({ detectionUploading: true, detectionUploadingIndex: index, detectionDirty: true })
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) {
          this.setData({ detectionUploading: false, detectionUploadingIndex: -1, detectionDirty: wasDirty })
          return
        }
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.filter(Boolean).map((file) => file.url).filter(Boolean)
          if (!urls.length) throw new Error('上传失败')
          const latest = (this.data.detectionItems[index] || {}).evidence || []
          this.setData({
            [`detectionItems[${index}].evidence`]: latest.concat(urls).slice(0, DETECTION_PHOTO_LIMIT),
            detectionDirty: true,
          })
          if (urls.length < paths.length) {
            wx.showToast({ title: `已上传 ${urls.length}/${paths.length} 张`, icon: 'none' })
          }
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ detectionUploading: false, detectionUploadingIndex: -1 })
        }
      },
      fail: () => {
        this.setData({ detectionUploading: false, detectionUploadingIndex: -1, detectionDirty: wasDirty })
      },
    })
  },

  onRemoveDetectionImage(e) {
    if (this.data.detectionSaving || this.data.detectionUploading || this.data.aiRecognizingIndex >= 0) return
    const index = Number(e.currentTarget.dataset.index)
    const photoIndex = Number(e.currentTarget.dataset.photoIndex)
    const item = this.data.detectionItems[index]
    if (!item || !item.evidence[photoIndex]) return
    const evidence = item.evidence.slice()
    evidence.splice(photoIndex, 1)
    this.setData({ [`detectionItems[${index}].evidence`]: evidence, detectionDirty: true })
  },

  onDeleteDetection(e) {
    if (this.data.detectionSaving || this.data.detectionUploading || this.data.aiRecognizingIndex >= 0) return
    const index = Number(e.currentTarget.dataset.index)
    const item = this.data.detectionItems[index]
    if (!item) return
    const removeLocal = () => {
      const items = this.data.detectionItems.slice()
      items.splice(index, 1)
      const next = items.length ? items : [emptyDetectionItem()]
      this.setData({
        detectionItems: next,
        detectionDirty: true,
        inspectionSummary: inspectionSummaryOf(this.data.inspection, next),
      })
    }
    if (!item.id) {
      removeLocal()
      return
    }
    wx.showModal({
      title: '删除项目',
      content: item.title || '该项目',
      confirmText: '删除',
      success: async (res) => {
        if (!res.confirm) return
        this.setData({ detectionSaving: true })
        try {
          await api.deleteRepairIssue(this.data.albumId, item.id)
          const hadDirty = this.data.detectionDirty
          removeLocal()
          if (!hadDirty) {
            this.setData({ detectionDirty: false })
            await this.refresh({ forceDetection: true })
          }
          wx.showToast({ title: '已删除', icon: 'none' })
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '删除失败', icon: 'none' })
        } finally {
          this.setData({ detectionSaving: false })
        }
      },
    })
  },

  async onAiDetect(e) {
    const index = Number(e.currentTarget.dataset.index)
    const item = this.data.detectionItems[index]
    if (!item || this.data.aiRecognizingIndex >= 0 || this.data.detectionSaving || this.data.detectionUploading) return
    if (!item.evidence.length) {
      wx.showToast({ title: '请先上传检测照片', icon: 'none' })
      return
    }
    this.setData({ aiRecognizingIndex: index })
    try {
      const result = await api.recognizeRepairInspection(this.data.albumId, {
        images: item.evidence,
        ownerRequest: this.data.orderForm.ownerRequest,
        currentTitle: item.id ? item.title : '',
      })
      const rows = (result.items || []).map((row) => ({
        key: nextDetectionKey(),
        id: '',
        title: row.title || '',
        diagnosis: row.diagnosis || '',
        plan: row.plan || '',
        evidence: (row.evidence || []).map((entry) => (typeof entry === 'string' ? entry : entry && entry.url)).filter(Boolean),
        ai: true,
      }))
      const guidance = Array.isArray(result.guidance) ? result.guidance : []
      this.setData({ detectionGuidance: guidance })
      if (!rows.length) {
        wx.showToast({
          title: guidance.length
            ? '已给出补充检测建议'
            : result.reason
              ? reasonText(result.reason)
              : '未得到明确结论，请补充检测照片或手动填写',
          icon: 'none',
        })
        return
      }
      const items = this.data.detectionItems.slice()
      const first = {
        ...item,
        ...rows[0],
        key: item.key,
        id: item.id,
        evidence: rows[0].evidence.length ? rows[0].evidence : item.evidence,
      }
      items.splice(index, 1, first, ...rows.slice(1))
      this.setData({
        detectionItems: items,
        detectionDirty: true,
        inspectionSummary: inspectionSummaryOf(this.data.inspection, items),
      })
      wx.showToast({
        title: guidance.length
          ? '已填入，另有补充检测建议'
          : rows.length > 1
            ? `已拆成 ${rows.length} 个项目`
            : '已填入，可修改',
        icon: 'none',
      })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '识别失败，请重试', icon: 'none' })
    } finally {
      this.setData({ aiRecognizingIndex: -1 })
    }
  },

  async saveDetection() {
    if (this.data.detectionSaving) return false
    if (this.data.detectionUploading || this.data.aiRecognizingIndex >= 0) {
      wx.showToast({ title: '请等待当前操作完成', icon: 'none' })
      return false
    }
    const items = this.data.detectionItems || []
    if (items.some((item) => item.id && !String(item.title || '').trim())) {
      wx.showToast({ title: '项目名不能为空', icon: 'none' })
      return false
    }
    const rows = items.filter((item) => String(item.title || '').trim())
    if (!rows.length) {
      wx.showToast({ title: '请填写项目名', icon: 'none' })
      return false
    }
    this.setData({ detectionSaving: true })
    let done = 0
    try {
      for (const item of rows) {
        const payload = {
          title: item.title.trim(),
          diagnosis: String(item.diagnosis || '').trim(),
          plan: String(item.plan || '').trim(),
          evidence: item.evidence.map((url) => ({ url })),
        }
        if (item.id) {
          await api.updateRepairIssue(this.data.albumId, item.id, payload)
        } else {
          await api.createRepairIssue(this.data.albumId, { ...payload, source: 'detection' })
        }
        done += 1
      }
      this.setData({ detectionDirty: false })
      await this.refresh({ forceDetection: true })
      wx.showToast({ title: '已保存', icon: 'none' })
      return true
    } catch (error) {
      const prefix = done ? `已保存 ${done} 项，其余未保存：` : ''
      wx.showToast({ title: prefix + ((error && error.message) || '保存失败'), icon: 'none' })
      return false
    } finally {
      this.setData({ detectionSaving: false })
    }
  },

  async onSaveDetection() {
    await this.saveDetection()
  },

  async onGoQuote() {
    if (this.data.detectionDirty) {
      const saved = await this.saveDetection()
      if (!saved) return
    } else if (!this.data.detectionItems.some((item) => item.id)) {
      wx.showToast({ title: '请先填写并保存项目', icon: 'none' })
      return
    }
    this.onOpenQuote()
  },

  onOpenQuote(e) {
    const quoteId = (e && e.currentTarget.dataset.id) || ''
    const quote = quoteId ? (this.data.d.quotes || []).find((item) => item.id === quoteId) : null
    if (quote && quote.rawStatus === 'confirmed') {
      this.setData({ activeNode: 'work' })
      wx.setNavigationBarTitle({ title: '主线' })
      return
    }
    const editable = !quote || quote.rawStatus === 'draft'
    this.setData({ activeNode: 'quote' })
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}${editable && quoteId ? `&quoteId=${quoteId}` : ''}`,
    })
  },

  onQuotePrimary() {
    if (this.data.quoteState === 'confirmed' || this.data.quoteState === 'working') {
      this.setData({ activeNode: 'work' })
      wx.setNavigationBarTitle({ title: '主线' })
      return
    }
    if (this.data.quoteState === 'pending') {
      wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}` })
      return
    }
    this.onOpenQuote()
  },

  /** 车辆档案字段（车牌 / 车辆名称 / 车架号 / 发动机 / 底盘 / 排量 / 变速箱） */
  onVehicleInput(e) {
    if (this.data.intakeLocked) return
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`vehicleForm.${field}`]: e.detail.value, vehicleDirty: true })
  },

  onOrderInput(e) {
    if (this.data.intakeLocked) return
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`orderForm.${field}`]: e.detail.value, orderDirty: true })
    this.syncIntakeMeta()
  },

  onPickOrderImage(e) {
    if (this.data.intakeLocked || this.data.savingOrder || this.data.uploadingGroup) return
    const group = e.currentTarget.dataset.group
    const limit = ORDER_PHOTO_LIMITS[group]
    if (!limit) return
    const current = this.data.orderForm.photos[group] || []
    const remain = limit - current.length
    if (remain <= 0) {
      wx.showToast({ title: limit === 1 ? '请先删除原图再上传' : `最多 ${limit} 张`, icon: 'none' })
      return
    }
    const wasDirty = this.data.orderDirty
    this.setData({ orderDirty: true, uploadingGroup: group })
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) {
          this.setData({ uploadingGroup: '', orderDirty: wasDirty })
          return
        }
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.filter(Boolean).map((item) => item.url)
          if (!urls.length) throw new Error('上传失败')
          const latest = this.data.orderForm.photos[group] || []
          this.setData({
            [`orderForm.photos.${group}`]: latest.concat(urls).slice(0, limit),
            orderDirty: true,
          })
          this.syncIntakeMeta()
          if (urls.length < paths.length) {
            wx.showToast({ title: `已上传 ${urls.length}/${paths.length} 张`, icon: 'none' })
          }
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploadingGroup: '' })
        }
      },
      fail: () => {
        this.setData({ uploadingGroup: '', orderDirty: wasDirty })
      },
    })
  },

  onRemoveOrderImage(e) {
    if (this.data.intakeLocked || this.data.savingOrder || this.data.uploadingGroup) return
    const group = e.currentTarget.dataset.group
    const index = Number(e.currentTarget.dataset.index)
    if (!ORDER_PHOTO_LIMITS[group]) return
    const list = (this.data.orderForm.photos[group] || []).slice()
    if (Number.isNaN(index) || index < 0 || index >= list.length) return
    list.splice(index, 1)
    this.setData({ [`orderForm.photos.${group}`]: list, orderDirty: true })
    this.syncIntakeMeta()
  },

  /** 预计交车：日期（未来 14 天）+ 时间（08:00–20:00，每 30 分钟） */
  initEtaOptions() {
    const week = ['日', '一', '二', '三', '四', '五', '六']
    const pad = (n) => (n < 10 ? `0${n}` : `${n}`)
    const dateLabels = []
    const dateValues = []
    const base = new Date()
    for (let i = 0; i < 14; i += 1) {
      const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i)
      const value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
      dateValues.push(value)
      dateLabels.push(`${pad(d.getMonth() + 1)}-${pad(d.getDate())} 周${week[d.getDay()]}`)
    }
    const timeLabels = []
    const timeValues = []
    for (let h = 8; h <= 20; h += 1) {
      for (let m = 0; m < 60; m += 30) {
        if (h === 20 && m > 0) continue
        const t = `${pad(h)}:${pad(m)}`
        timeValues.push(t)
        timeLabels.push(t)
      }
    }
    this.setData({
      etaColumns: [dateLabels, timeLabels],
      etaDateValues: dateValues,
      etaTimeValues: timeValues,
    })
  },

  /** 已有交车时间时，把选择器定位到对应日期与时刻 */
  syncEtaPickerIndex() {
    const m = String(this.data.orderForm.eta || '').match(/^(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})$/)
    if (!m) return
    const month = Number(m[1])
    const day = Number(m[2])
    const dateIdx = (this.data.etaDateValues || []).findIndex((v) => {
      const parts = v.split('-')
      return Number(parts[1]) === month && Number(parts[2]) === day
    })
    const timeIdx = (this.data.etaTimeValues || []).indexOf(`${Number(m[3]) < 10 ? '0' : ''}${Number(m[3])}:${m[4]}`)
    if (dateIdx >= 0 && timeIdx >= 0) this.setData({ etaPickerValue: [dateIdx, timeIdx] })
  },

  onEtaChange(e) {
    if (this.data.intakeLocked) return
    const [dateIdx, timeIdx] = e.detail.value || []
    const date = (this.data.etaDateValues || [])[dateIdx]
    const time = (this.data.etaTimeValues || [])[timeIdx]
    if (!date || !time) return
    this.setData({
      'orderForm.eta': `${date.slice(5)} ${time}`,
      etaPickerValue: [dateIdx, timeIdx],
      orderDirty: true,
    })
    this.syncIntakeMeta()
  },

  /** 车辆标题区只编辑车辆档案 */
  onOpenVehicle() {
    this.setData({ vehicleSheet: true })
  },

  onCloseVehicleSheet() {
    if (this.data.savingVehicle) return
    this.setData({ vehicleSheet: false })
  },

  async onSaveVehicle() {
    if (this.data.savingVehicle || this.data.intakeLocked) return
    this.setData({ savingVehicle: true })
    try {
      await api.updateRepairOrder(this.data.albumId, { vehicle: this.data.vehicleForm || {} })
      this.setData({ vehicleDirty: false })
      await this.refresh({ forceVehicle: true })
      this.setData({ vehicleSheet: false })
      wx.showToast({ title: '已保存车辆信息', icon: 'none' })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ savingVehicle: false })
    }
  },

  noop() {},

  /** 计算接车完成度、车辆头像首字与底部主按钮文案 */
  syncIntakeMeta() {
    const album = (this.data.d && this.data.d.album) || {}
    const form = this.data.orderForm || {}
    const photos = form.photos || {}
    const checks = [
      !!String(form.mileage || '').trim(),
      !!String(form.advisor || '').trim(),
      !!String(form.eta || '').trim(),
      !!String(form.ownerRequest || '').trim(),
      !!(photos.exterior && photos.exterior.length),
      !!(photos.odometer && photos.odometer.length),
      !!(photos.fuelGauge && photos.fuelGauge.length),
    ]
    const filled = checks.filter(Boolean).length
    const intakePercent = Math.round((filled / checks.length) * 100)
    const model = String(album.model || '').trim()
    const plate = String(album.plate || '').trim()
    const avatarText = model ? model.slice(0, 2) : plate ? plate.slice(0, 1) : ''
    const vehicleMeta = model
    const primaryLabel = this.data.savingOrder ? '保存中…' : '保存并确认接车'
    this.setData({ intakePercent, avatarText, primaryLabel, vehicleMeta })
    this.syncEtaPickerIndex()
  },

  /* ----------------------------- 检测清单 ----------------------------- */

  /** 只写 initialState.inspection，不动接车字段，避免覆盖未保存的接车编辑 */
  async persistInspection(inspection) {
    const base = (this.data.orderForm && this.data.orderForm.initialState) || {}
    const nextState = { ...base, inspection }
    await api.updateRepairOrder(this.data.albumId, { initialState: nextState })
    this.setData({ 'orderForm.initialState': nextState })
  },

  async onGenerateInspection() {
    if (this.data.generatingInspection) return
    this.setData({ generatingInspection: true })
    wx.showLoading({ title: '生成清单中', mask: true })
    try {
      const res = await api.fetchRepairInspection(this.data.albumId, {
        ownerRequest: this.data.orderForm.ownerRequest,
      })
      const inspection = decorateInspection(res)
      if (!inspection) throw new Error('未能生成检测清单')
      this.setData({
        inspection,
        inspectionExpanded: true,
        inspectionEditingIndex: -1,
        inspectionDirty: true,
        inspectionSummary: inspectionSummaryOf(inspection, this.data.detectionItems),
      })
      wx.showLoading({ title: '保存中', mask: true })
      try {
        await this.persistInspection(inspection)
        this.setData({ inspectionDirty: false })
      } catch (_) {
        // 自动保存失败不阻断使用，店员可手动保存
      }
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '生成失败', icon: 'none' })
    } finally {
      wx.hideLoading()
      this.setData({ generatingInspection: false })
    }
  },

  onRegenerateInspection() {
    if (this.data.generatingInspection) return
    this.setData({ inspection: null, inspectionDirty: false, inspectionEditingIndex: -1, inspectionSummary: '' })
    this.onGenerateInspection()
  },

  /** 清单默认收起，只是参考，不要求逐项处理 */
  onToggleInspection() {
    this.setData({
      inspectionExpanded: !this.data.inspectionExpanded,
      inspectionEditingIndex: -1,
    })
  },

  onInspectionToItem(e) {
    const index = Number(e.currentTarget.dataset.index)
    const item = this.data.inspection && this.data.inspection.items[index]
    if (!item) return
    const items = this.data.detectionItems.slice()
    const emptyIndex = items.findIndex((row) => !row.id && !row.title && !row.diagnosis && !row.plan && !row.evidence.length)
    const next = {
      ...emptyDetectionItem(),
      title: item.label || '',
      diagnosis: '',
    }
    if (emptyIndex >= 0) items[emptyIndex] = next
    else items.push(next)
    this.setData({
      detectionItems: items,
      detectionDirty: true,
      inspectionExpanded: false,
      inspectionSummary: inspectionSummaryOf(this.data.inspection, items),
    })
  },

  async onSaveOrder() {
    if (this.data.savingOrder || this.data.intakeLocked) return false
    if (this.data.uploadingGroup) {
      wx.showToast({ title: '请等待图片上传完成', icon: 'none' })
      return false
    }
    const form = this.data.orderForm
    const mileage = Number(form.mileage)
    if (form.mileage && (Number.isNaN(mileage) || mileage < 0)) {
      wx.showToast({ title: '里程需为数字', icon: 'none' })
      return false
    }
    const initialState = form.initialState || {}
    const savedPhotos = initialState.photos || {}
    this.setData({ savingOrder: true })
    try {
      await api.updateRepairOrder(this.data.albumId, {
        mileage: form.mileage === '' ? null : mileage,
        advisor: (form.advisor || '').trim(),
        eta: (form.eta || '').trim(),
        initialState: {
          ...initialState,
          intakeSaved: true,
          intakeSavedAt: initialState.intakeSavedAt || new Date().toISOString(),
          ownerRequest: (form.ownerRequest || '').trim(),
          photos: {
            ...savedPhotos,
            exterior: (form.photos.exterior || []).slice(),
            odometer: (form.photos.odometer || []).slice(),
            fuelGauge: (form.photos.fuelGauge || []).slice(),
          },
        },
      })
      this.setData({ orderDirty: false })
      await this.refresh({ forceOrder: true, node: 'issue' })
      wx.showToast({ title: '已保存接车信息', icon: 'none' })
      return true
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '保存失败', icon: 'none' })
      return false
    } finally {
      this.setData({ savingOrder: false })
      this.syncIntakeMeta()
    }
  },
})
