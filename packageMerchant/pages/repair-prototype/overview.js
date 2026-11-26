const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const { uploadImagesBatch } = require('../../../utils/media-upload')
const {
  REPAIR_INSPECTION_RESULT,
  REPAIR_INSPECTION_RESULT_LABEL,
  REPAIR_INSPECTION_RESULT_TONE,
  REPAIR_INSPECTION_MATCH_LABEL,
} = require('../../../constants/repair-inspection')

const ORDER_PHOTO_LIMITS = { exterior: 9, odometer: 1, fuelGauge: 1 }
const INSPECTION_PHOTO_LIMIT = 3
const INSPECTION_RESULTS = Object.values(REPAIR_INSPECTION_RESULT)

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

function orderPhotoCount(photos = {}) {
  return Object.keys(ORDER_PHOTO_LIMITS).reduce(
    (total, group) => total + ((photos[group] && photos[group].length) || 0),
    0,
  )
}

const ACTIVE_WORK_STATUS = ['pending', 'working', 'rework']

/** 按真实数据推导当前最该做的一步，避免引导与实际可用功能脱节 */
function computeNextStep(view = {}) {
  const issues = view.issues || []
  if (!issues.length) return null
  const quotes = (view.quotes || []).filter((q) => q.status !== 'cancelled')
  // 施工中新增诉求或新发现的问题没有报价时，优先回到报价，而不是继续推进施工
  const quotedIssueIds = new Set()
  quotes.forEach((q) => {
    if (q.issueId) quotedIssueIds.add(q.issueId)
    ;(q.lines || []).forEach((line) => {
      if (line.issueId) quotedIssueIds.add(line.issueId)
    })
  })
  const unquoted = issues.filter((it) => !quotedIssueIds.has(it.id))
  if (unquoted.length) {
    return {
      title: unquoted.length === 1 ? `${unquoted[0].title} 待报价` : `${unquoted.length} 个问题待报价`,
      action: 'quote',
      label: '去报价',
    }
  }
  const draft = quotes.find((q) => q.status === 'draft')
  if (draft) {
    return { title: '报价草稿待发送', action: 'quote', label: '去发送报价' }
  }
  if (!quotes.length) {
    return { title: '为问题创建报价', action: 'quote', label: '去创建报价' }
  }
  const issuedQuotes = quotes.filter((q) => q.issued)
  const pendingLines = issuedQuotes.reduce(
    (total, q) => total + (q.lines || []).filter((l) => l.decision === 'pending').length,
    0,
  )
  if (pendingLines) {
    return {
      title: '等待车主确认报价',
      action: 'owner',
      label: '请车主确认',
      alt: { action: 'quote', label: '代车主确认' },
    }
  }
  const works = (view.work || []).filter((w) => !w.isVirtual)
  const active = works.filter((w) => ACTIVE_WORK_STATUS.includes(w.status))
  if (active.length) {
    return { title: '推进施工', action: 'work', label: '去项目施工' }
  }
  const unconfirmed = issuedQuotes.find((q) => q.status === 'issued')
  if (unconfirmed) {
    return {
      title: '车主尚未确认报价',
      action: 'owner',
      label: '请车主确认',
      alt: { action: 'quote', label: '代车主确认' },
    }
  }
  if (quotes.some((q) => q.status === 'confirmed')) return null
  return { title: '继续检测并记录发现', action: 'record', label: '+ 记录检测发现' }
}

/** 维修单是多问题并行、可回退的，用问题状态汇总代替线性进度条 */
function buildSummary(view = {}) {
  const issues = view.issues || []
  const quotes = (view.quotes || []).filter((q) => q.status !== 'cancelled')
  const works = (view.work || []).filter((w) => !w.isVirtual)
  const pendingLines = quotes
    .filter((q) => q.issued)
    .reduce(
      (total, q) => total + (q.lines || []).filter((l) => l.decision === 'pending').length,
      0,
    )
  const working = works.filter((w) => ['pending', 'working', 'rework'].includes(w.status)).length
  const done = works.filter((w) => w.status === 'done').length
  const parts = []
  if (issues.length) parts.push(`${issues.length} 个问题`)
  if (pendingLines) parts.push(`${pendingLines} 项待确认`)
  if (working) parts.push(`${working} 项施工中`)
  if (done && !working) parts.push(`${done} 项已完工`)
  return parts.join(' · ')
}

function deriveStage(order = {}, issueCount = 0) {  const initialState = order.initialState && typeof order.initialState === 'object' ? order.initialState : {}
  const hasCompleteIntake =
    order.mileage !== null &&
    order.mileage !== undefined &&
    String(order.advisor || '').trim() &&
    String(order.eta || '').trim()
  if (!initialState.intakeSaved && !hasCompleteIntake && !issueCount) return 'intake'
  return issueCount ? 'manage' : 'issue'
}

Page({
  data: {
    d: null,
    activeTab: 'project',
    albumId: '',
    stage: 'intake',
    summary: '',
    initialized: false,
    orderEditing: true,
    orderDirty: false,
    orderPhotoCount: 0,
    orderPhotoList: [],
    orderForm: normalizeOrderForm(),
    savingOrder: false,
    uploadingGroup: '',
    nextStep: null,
    financeVisible: false,
    intakeLocked: false,
    inspection: null,
    inspectionExpanded: false,
    inspectionEditingIndex: -1,
    inspectionDirty: false,
    generatingInspection: false,
    savingInspection: false,
    uploadingInspection: false,
    avatarText: '',
    intakePercent: 0,
    primaryLabel: '',
    vehicleMeta: '',
    vehicleForm: emptyVehicleForm(),
    vehicleSheet: false,
    etaColumns: [[], []],
    etaDateValues: [],
    etaTimeValues: [],
    etaPickerValue: [0, 0],
  },

  onLoad(options) {
    const albumId = (options && options.albumId) || ''
    this.setData({ albumId })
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
      const stage = deriveStage(view.order || {}, d.issueCount)
      const canSyncOrder =
        options.forceOrder ||
        (!this.data.orderDirty && !this.data.savingOrder && !this.data.uploadingGroup)
      const patch = { d, stage, summary: buildSummary(view), initialized: true }
      const intakeLocked =
        (view.quotes || []).some((q) => q.status === 'issued' || q.status === 'confirmed') ||
        !!(view.delivery && view.delivery.generated)
      patch.intakeLocked = intakeLocked
      if (intakeLocked) patch.orderEditing = false
      // 接车阶段进页即打开车辆与接车信息弹窗
      if (stage === 'intake' && !intakeLocked && !this._intakeSheetOpened) {
        this._intakeSheetOpened = true
        patch.vehicleSheet = true
      }
      patch.nextStep = computeNextStep(view)
      patch.financeVisible = (d.approvedValue || 0) > 0 || (d.pendingValue || 0) > 0
      if (canSyncOrder) {
        const orderForm = normalizeOrderForm(view.order || {})
        patch.orderForm = orderForm
        patch.orderPhotoCount = orderPhotoCount(orderForm.photos)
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
        if (!this.data.initialized || options.forceOrder) {
          patch.orderEditing = options.forceOrder ? false : stage === 'intake'
        }
      }
      if (!this.data.inspectionDirty && !this.data.savingInspection && !this.data.uploadingInspection) {
        patch.inspection = decorateInspection(((view.order || {}).initialState || {}).inspection)
      }
      const photos = (patch.orderForm || this.data.orderForm).photos
      patch.orderPhotoList = [
        ...photos.exterior,
        ...photos.odometer,
        ...photos.fuelGauge,
      ]
      this.setData(patch)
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

  onIssue(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&id=${id}` })
  },

  onQuote() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}` })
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

  onRecord() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&mode=create`,
    })
  },

  onBatchInspect() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/issue-batch?albumId=${this.data.albumId}`,
    })
  },

  /** 常规保养无异常，跳过检测直接开报价 */
  onBareQuote() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}`,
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

  /** 底部主按钮：接车→保存并推进；检测→进入项目管理 */
  onPrimaryTap() {
    const stage = this.data.stage
    if (stage === 'intake') {
      this.onSaveOrder()
      return
    }
    if (stage === 'issue') {
      // 保存只在车辆弹窗内完成，这里只拦未保存改动
      if (this.data.orderDirty) {
        wx.showToast({ title: '请先保存接车信息', icon: 'none' })
        this.setData({ vehicleSheet: true })
        return
      }
      this.setData({ stage: 'manage' })
      this.syncIntakeMeta()
    }
  },

  onNextStep(e) {
    const action = e.currentTarget.dataset.action
    if (action === 'work') return this.onWork()
    if (action === 'owner') return this.onOwner()
    if (action === 'quote') return this.onQuote()
    return this.onRecord()
  },

  onEditOrder() {
    if (this.data.intakeLocked) {
      wx.showToast({ title: '报价已发出，接车信息已锁定', icon: 'none' })
      return
    }
    this.setData({ orderEditing: true })
  },

  /** 车辆档案字段（车牌 / 车辆名称 / 车架号 / 发动机 / 底盘 / 排量 / 变速箱） */
  onVehicleInput(e) {
    if (this.data.intakeLocked) return
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`vehicleForm.${field}`]: e.detail.value, orderDirty: true })
    this.syncIntakeMeta()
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
          this.syncPhotoCount()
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
    this.syncPhotoCount()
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

  /** 点车辆条打开弹窗，车辆档案与接车信息在弹窗内统一编辑保存 */
  onOpenVehicle() {
    this.setData({ vehicleSheet: true })
  },

  onCloseVehicleSheet() {
    if (this.data.savingOrder) return
    this.setData({ vehicleSheet: false })
  },

  /** 弹窗内保存：成功后再关闭，避免误以为已保存 */
  async onSaveSheet() {
    const ok = await this.onSaveOrder()
    if (ok) this.setData({ vehicleSheet: false })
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
    const vehicleMeta = [model, album.mileage].filter(Boolean).join(' · ')
    const stage = this.data.stage
    let primaryLabel = ''
    if (stage === 'intake') {
      primaryLabel = this.data.savingOrder ? '保存中…' : '保存，下一步'
    } else if (stage === 'issue') {
      primaryLabel = '完成检测，进入项目管理'
    }
    this.setData({ intakePercent, avatarText, primaryLabel, vehicleMeta })
    this.syncEtaPickerIndex()
  },

  /** 编辑接车时照片增删后同步计数与预览列表，避免等保存才刷新 */
  syncPhotoCount() {
    const photos = (this.data.orderForm && this.data.orderForm.photos) || {}
    const list = [
      ...(photos.exterior || []),
      ...(photos.odometer || []),
      ...(photos.fuelGauge || []),
    ]
    this.setData({ orderPhotoCount: orderPhotoCount(photos), orderPhotoList: list })
    this.syncIntakeMeta()
  },

  onPreviewOrderPhotos() {
    const urls = this.data.orderPhotoList || []
    if (!urls.length) return
    wx.previewImage({ current: urls[0], urls })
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
      this.setData({ inspection, inspectionExpanded: true, inspectionEditingIndex: -1, inspectionDirty: true })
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
    this.setData({ inspection: null, inspectionDirty: false, inspectionEditingIndex: -1 })
    this.onGenerateInspection()
  },

  /** 清单默认收起，只是参考，不要求逐项处理 */
  onToggleInspection() {
    this.setData({
      inspectionExpanded: !this.data.inspectionExpanded,
      inspectionEditingIndex: -1,
    })
  },

  /** 点某一项才展开判定，未点即视为未检查，不强制记录 */
  onInspectionEdit(e) {
    const index = Number(e.currentTarget.dataset.index)
    if (!this.data.inspection || !this.data.inspection.items[index]) return
    this.setData({ inspectionExpanded: true, inspectionEditingIndex: index })
  },

  onInspectionCloseEdit() {
    this.setData({ inspectionEditingIndex: -1 })
  },

  onInspectionClear(e) {
    const index = Number(e.currentTarget.dataset.index)
    if (!this.data.inspection || !this.data.inspection.items[index]) return
    this.setData({
      [`inspection.items[${index}].result`]: '',
      [`inspection.items[${index}].resultLabel`]: '',
      [`inspection.items[${index}].tone`]: 'gray',
      [`inspection.items[${index}].note`]: '',
      [`inspection.items[${index}].photos`]: [],
      inspectionDirty: true,
    })
  },

  onInspectionResult(e) {
    const index = Number(e.currentTarget.dataset.index)
    const result = e.currentTarget.dataset.result
    if (!INSPECTION_RESULTS.includes(result)) return
    const item = this.data.inspection && this.data.inspection.items[index]
    if (!item) return
    this.setData({
      [`inspection.items[${index}].result`]: result,
      [`inspection.items[${index}].resultLabel`]: REPAIR_INSPECTION_RESULT_LABEL[result] || '',
      [`inspection.items[${index}].tone`]: REPAIR_INSPECTION_RESULT_TONE[result] || 'gray',
      inspectionDirty: true,
    })
  },

  onInspectionNote(e) {
    const index = Number(e.currentTarget.dataset.index)
    if (!this.data.inspection || !this.data.inspection.items[index]) return
    this.setData({
      [`inspection.items[${index}].note`]: e.detail.value,
      inspectionDirty: true,
    })
  },

  onPickInspectionPhoto(e) {
    if (this.data.uploadingInspection || this.data.savingInspection) return
    const index = Number(e.currentTarget.dataset.index)
    const item = this.data.inspection && this.data.inspection.items[index]
    if (!item) return
    const current = item.photos || []
    const remain = INSPECTION_PHOTO_LIMIT - current.length
    if (remain <= 0) {
      wx.showToast({ title: `每项最多 ${INSPECTION_PHOTO_LIMIT} 张`, icon: 'none' })
      return
    }
    this.setData({ uploadingInspection: true })
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) {
          this.setData({ uploadingInspection: false })
          return
        }
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.filter(Boolean).map((it) => it.url)
          if (!urls.length) throw new Error('上传失败')
          const latest = (this.data.inspection.items[index] || {}).photos || []
          this.setData({
            [`inspection.items[${index}].photos`]: latest.concat(urls).slice(0, INSPECTION_PHOTO_LIMIT),
            inspectionDirty: true,
          })
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploadingInspection: false })
        }
      },
      fail: () => {
        this.setData({ uploadingInspection: false })
      },
    })
  },

  onRemoveInspectionPhoto(e) {
    if (this.data.uploadingInspection || this.data.savingInspection) return
    const index = Number(e.currentTarget.dataset.index)
    const photoIndex = Number(e.currentTarget.dataset.photoIndex)
    const item = this.data.inspection && this.data.inspection.items[index]
    if (!item || !Array.isArray(item.photos)) return
    if (Number.isNaN(photoIndex) || photoIndex < 0 || photoIndex >= item.photos.length) return
    const list = item.photos.slice()
    list.splice(photoIndex, 1)
    this.setData({ [`inspection.items[${index}].photos`]: list, inspectionDirty: true })
  },

  async onSaveInspection() {
    if (!this.data.inspection || this.data.savingInspection) return
    if (this.data.uploadingInspection) {
      wx.showToast({ title: '请等待图片上传完成', icon: 'none' })
      return
    }
    this.setData({ savingInspection: true })
    try {
      await this.persistInspection(this.data.inspection)
      this.setData({ inspectionDirty: false })
      wx.showToast({ title: '已保存检测清单', icon: 'none' })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ savingInspection: false })
    }
  },

  /** 异常项转检测发现：预填问题名称与检查情况，复用现有的记录问题流程 */
  onInspectionToIssue(e) {
    const index = Number(e.currentTarget.dataset.index)
    const item = this.data.inspection && this.data.inspection.items[index]
    if (!item) return
    const title = item.label || ''
    const diagnosis = [item.hint, item.note].filter(Boolean).join('；')
    wx.navigateTo({
      url:
        `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&mode=create` +
        `&title=${encodeURIComponent(title)}&diagnosis=${encodeURIComponent(diagnosis)}`,
    })
  },

  async onSaveOrder() {
    if (this.data.savingOrder) return false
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
        vehicle: this.data.vehicleForm || {},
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
      await this.refresh({ forceOrder: true })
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
