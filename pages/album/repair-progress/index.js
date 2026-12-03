const { fetchRepairProgress, signRepairDelivery } = require('../../../services/service-album')
const { uploadImagesBatch } = require('../../../utils/media-upload')

function imageUrl(value) {
  return typeof value === 'string' ? value : String((value && value.url) || '')
}

function formatDateTime(value) {
  if (!value) return ''
  const text = String(value)
  if (!/^\d{4}-\d{2}-\d{2}T/.test(text)) return text
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

Page({
  data: {
    albumId: '',
    loading: true,
    error: '',
    info: null,
    steps: [],
    certificate: null,
    finalInspection: null,
    settlement: null,
    delivery: null,
    canSign: false,
    stageLabel: '服务中',
    hasSettlement: false,
    showDeliveryReport: false,
    signatureDirty: false,
    signing: false,
  },

  onLoad(options = {}) {
    const albumId = String(options.albumId || '').trim()
    this.setData({
      albumId,
      loading: !!albumId,
      error: albumId ? '' : '相册信息缺失',
    })
  },

  onShow() {
    if (this.data.albumId) this.load()
  },

  async onPullDownRefresh() {
    try {
      await this.load()
    } finally {
      wx.stopPullDownRefresh()
    }
  },

  async load() {
    if (!this.data.albumId || this._busy) return
    this._busy = true
    this.setData({ loading: true, error: '' })
    try {
      const info = await fetchRepairProgress(this.data.albumId)
      const delivery = (info && info.delivery) || {}
      const rawInspection = (info && info.finalInspection) || {}
      const inspectionChecks = rawInspection.checks || {}
      const inspectionRoad = rawInspection.roadTest || {}
      const finalInspection = rawInspection.declared
        ? {
            ...rawInspection,
            checkCount: ['torque', 'roadTest', 'cleaning'].filter(
              (key) => inspectionChecks[key] === true,
            ).length,
            roadText:
              inspectionRoad.distanceKm !== undefined && inspectionRoad.result
                ? `${inspectionRoad.distanceKm}km · ${inspectionRoad.result}`
                : '',
          }
        : null
      const restoreBranch = !!(info.settlement && info.settlement.restoreBranch)
      const paid = !!(info.settlement && info.settlement.paidAt)
      const ready = restoreBranch ? info.progress.find((step) => step.key === 'work').done : paid
      const canSign =
        !!info &&
        !delivery.delivered &&
        !delivery.ownerSignedAt &&
        !!(restoreBranch || (finalInspection && paid)) &&
        ready
      const certificate = info.certificate
        ? {
            ...info.certificate,
            issuedAt: formatDateTime(info.certificate.issuedAt),
          }
        : null
      const settlement = info.settlement
        ? { ...info.settlement, paidAt: formatDateTime(info.settlement.paidAt) }
        : null
      const hasSettlement = !!settlement && !restoreBranch && !!(
        paid ||
        (settlement.amounts && settlement.amounts.totalText) ||
        (settlement.completedLines || []).length ||
        (settlement.unperformed || []).length
      )
      const stageLabel = delivery.delivered
        ? '已交车'
        : delivery.ownerSignedAt
          ? '已签字'
          : canSign
            ? '待验收'
            : finalInspection
              ? '已完工'
              : info.quotePending
                ? '待确认报价'
                : (info.work && info.work.total)
                  ? '施工中'
                  : '服务中'
      if (!canSign) this.signaturePad = null
      this.setData({
        loading: false,
        info,
        steps: (info.progress || []).map((step) => ({
          ...step,
          state: step.done ? 'done' : 'pending',
        })),
        certificate,
        finalInspection,
        settlement,
        delivery: {
          ...delivery,
          deliveredAt: formatDateTime(delivery.deliveredAt),
          ownerSignedAt: formatDateTime(delivery.ownerSignedAt),
          followUp: delivery.followUp
            ? {
                ...delivery.followUp,
                plannedAt: formatDateTime(delivery.followUp.plannedAt),
                completedAt: formatDateTime(delivery.followUp.completedAt),
              }
            : delivery.followUp,
          ownerSignature: imageUrl(delivery.ownerSignature),
        },
        canSign,
        stageLabel,
        hasSettlement,
        showDeliveryReport: canSign || !!delivery.ownerSignedAt || !!delivery.delivered,
      }, () => {
        if (canSign) this.setupSignature()
      })
    } catch (error) {
      this.setData({ loading: false, error: (error && error.message) || '加载失败' })
    } finally {
      this._busy = false
    }
  },

  onRetry() {
    this.load()
  },

  onGoQuote() {
    if (!this.data.albumId) return
    wx.navigateTo({
      url: `/pages/album/quote-confirm/index?albumId=${encodeURIComponent(this.data.albumId)}`,
    })
  },

  onPreviewSignature() {
    const src = this.data.delivery && this.data.delivery.ownerSignature
    if (src) wx.previewImage({ current: src, urls: [src] })
  },

  setupSignature() {
    if (this.signaturePad) return
    wx.createSelectorQuery()
      .select('#owner-delivery-signature')
      .fields({ node: true, size: true })
      .exec((result) => {
        const info = result && result[0]
        if (!info || !info.node) return
        const canvas = info.node
        const context = canvas.getContext('2d')
        const windowInfo = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
        const ratio = windowInfo.pixelRatio || 1
        canvas.width = info.width * ratio
        canvas.height = info.height * ratio
        context.scale(ratio, ratio)
        this.signaturePad = {
          canvas,
          context,
          width: info.width,
          height: info.height,
          drawing: false,
        }
        this.resetSignature()
      })
  },

  resetSignature() {
    const pad = this.signaturePad
    if (!pad) return
    pad.context.clearRect(0, 0, pad.width, pad.height)
    pad.context.fillStyle = '#ffffff'
    pad.context.fillRect(0, 0, pad.width, pad.height)
    pad.context.strokeStyle = '#1b2433'
    pad.context.lineWidth = 2
    pad.context.lineCap = 'round'
    pad.context.lineJoin = 'round'
  },

  onSignatureStart(event) {
    if (this.data.signing || !this.data.canSign) return
    const pad = this.signaturePad
    const touch = event.touches && event.touches[0]
    if (!pad || !touch) return
    pad.drawing = true
    pad.context.beginPath()
    pad.context.moveTo(touch.x, touch.y)
  },

  onSignatureMove(event) {
    if (this.data.signing || !this.data.canSign) return
    const pad = this.signaturePad
    const touch = event.touches && event.touches[0]
    if (!pad || !pad.drawing || !touch) return
    pad.context.lineTo(touch.x, touch.y)
    pad.context.stroke()
    pad.context.beginPath()
    pad.context.moveTo(touch.x, touch.y)
    if (!this.data.signatureDirty) this.setData({ signatureDirty: true })
  },

  onSignatureEnd() {
    if (this.signaturePad) this.signaturePad.drawing = false
  },

  onClearSignature() {
    if (this.data.signing || !this.data.canSign) return
    this.resetSignature()
    this.setData({ signatureDirty: false })
  },

  exportSignature() {
    if (!this.signaturePad || !this.data.signatureDirty) {
      return Promise.reject(new Error('请完成签字'))
    }
    return new Promise((resolve, reject) => {
      wx.canvasToTempFilePath({
        canvas: this.signaturePad.canvas,
        success: (result) => resolve(result.tempFilePath),
        fail: () => reject(new Error('签字读取失败')),
      })
    })
  },

  async onSign() {
    if (this.data.signing || !this.data.canSign) return
    if (!this.data.signatureDirty) {
      wx.showToast({ title: '请完成签字', icon: 'none' })
      return
    }
    this.setData({ signing: true })
    try {
      const path = await this.exportSignature()
      const uploaded = await uploadImagesBatch([path], { skipCompress: true })
      const signature = uploaded && uploaded[0] && uploaded[0].url
      if (!signature) throw new Error('签字上传失败')
      await signRepairDelivery(this.data.albumId, { signature })
      this.signaturePad = null
      await this.load()
      wx.showToast({ title: '已签字验收', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '签字失败', icon: 'none' })
    } finally {
      this.setData({ signing: false })
    }
  },
})
