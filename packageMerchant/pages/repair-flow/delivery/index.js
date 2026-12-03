const api = require('../../../../services/merchant-repair')
const { uploadImagesBatch } = require('../../../../utils/media-upload')

const ACCEPTANCE_ITEMS = [
  { key: 'exterior', label: '外观核对', hint: '沿用接车划痕记录' },
  { key: 'belongings', label: '随车物品', hint: '按接车清单清点' },
  { key: 'oldParts', label: '旧件交付', hint: '旧件装袋交还车主' },
  { key: 'settlement', label: '结算核对', hint: '金额与收款方式已确认' },
]

function imageUrl(value) {
  return typeof value === 'string' ? value : String((value && value.url) || '')
}

Page({
  data: {
    albumId: '',
    loading: true,
    error: '',
    plate: '',
    modelLine: '',
    restoreBranch: false,
    restorationCompleted: false,
    restorationFeeText: '',
    certificateNo: '',
    finalInspection: null,
    settlement: null,
    paid: false,
    delivered: false,
    deliveredAt: '',
    delivery: null,
    acceptanceItems: ACCEPTANCE_ITEMS,
    acceptance: { exterior: false, belongings: false, oldParts: false, settlement: false },
    oldPartsDelivered: false,
    unperformed: [],
    unperformedSigned: false,
    warranty: { km: '5000', days: '30' },
    invoiceNo: '',
    invoiceNote: '',
    signatureDirty: false,
    signatureUrl: '',
    followUpResult: '',
    saving: false,
    uploadingSignature: false,
  },

  onLoad(options = {}) {
    const albumId = String(options.albumId || '').trim()
    this.setData({
      albumId,
      loading: !!albumId,
      error: albumId ? '' : '缺少工单信息',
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
      const view = await api.fetchRepairView(this.data.albumId)
      const restoreBranch = (view.feasibility || {}).decision === 'restore'
      const settlement = view.settlement || null
      const delivery = view.delivery || {}
      const delivered = view.order.status === 'delivered' || !!view.order.deliveredAt
      const paid = !!(settlement && settlement.paidAt)
      const unperformed = restoreBranch
        ? (view.restoration || {}).unperformed || []
        : (settlement && settlement.unperformed) || []
      const signatureUrl = imageUrl(delivery.ownerSignature)
      this.setData({
        loading: false,
        plate: (view.album && view.album.plate) || '',
        modelLine: (view.album && view.album.modelLine) || '',
        restoreBranch,
        restorationCompleted: !!(view.restoration && view.restoration.completedAt),
        restorationFeeText: (view.restoration && view.restoration.feeText) || '',
        restorationLevel: (view.restoration && view.restoration.level) || 0,
        restorationPartsText: (view.restoration && view.restoration.partsFeeText) || '',
        restorationLaborText: (view.restoration && view.restoration.laborFeeText) || '',
        restorationPayableText: (view.restoration && view.restoration.payableText) || '',
        certificateNo: (view.certificate && view.certificate.no) || '',
        finalInspection: view.finalInspection || null,
        settlement,
        paid,
        delivered,
        deliveredAt: delivery.deliveredAt || view.order.deliveredAt || '',
        delivery,
        unperformed,
        signatureUrl,
        warranty: delivery.warrantyCard && delivery.warrantyCard.km
          ? {
              km: String(delivery.warrantyCard.km),
              days: String(delivery.warrantyCard.days),
            }
          : this.data.warranty,
        followUpResult: (delivery.followUp && delivery.followUp.result) || '',
      })
      if (!delivered && !signatureUrl) this.setupSignature()
    } catch (error) {
      this.setData({ loading: false, error: (error && error.message) || '加载失败' })
    } finally {
      this._busy = false
    }
  },

  onRetry() {
    this.load()
  },

  onInvoiceInput(event) {
    const field = event.currentTarget.dataset.field
    if (!['invoiceNo', 'invoiceNote'].includes(field)) return
    this.setData({ [field]: event.detail.value })
  },

  async onConfirmPaid() {
    if (this.data.saving || this.data.paid) return
    if (!this.data.settlement || !this.data.settlement.completedLines.length) {
      wx.showToast({ title: '没有可结算的完工项目', icon: 'none' })
      return
    }
    const confirm = await new Promise((resolve) => {
      wx.showModal({
        title: '确认门店已收款',
        content: '平台不代收代付，请确认门店前台已收到本次维修款。',
        success: (result) => resolve(!!result.confirm),
        fail: () => resolve(false),
      })
    })
    if (!confirm) return
    this.setData({ saving: true })
    try {
      await api.confirmRepairSettlementPaid(this.data.albumId, {
        invoiceNo: this.data.invoiceNo,
        invoiceNote: this.data.invoiceNote,
      })
      await this.load()
      wx.showToast({ title: '已确认收款', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '确认失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  },

  onToggleAcceptance(event) {
    if (this.data.saving || this.data.uploadingSignature || this.data.delivered) return
    const key = event.currentTarget.dataset.key
    if (!ACCEPTANCE_ITEMS.some((item) => item.key === key)) return
    const checked = !this.data.acceptance[key]
    this.setData({
      [`acceptance.${key}`]: checked,
      ...(key === 'oldParts' ? { oldPartsDelivered: checked } : {}),
    })
  },

  onToggleUnperformed() {
    if (this.data.saving || this.data.uploadingSignature || this.data.delivered) return
    this.setData({ unperformedSigned: !this.data.unperformedSigned })
  },

  onWarrantyInput(event) {
    if (this.data.saving || this.data.uploadingSignature || this.data.delivered) return
    const field = event.currentTarget.dataset.field
    if (!['km', 'days'].includes(field)) return
    this.setData({ [`warranty.${field}`]: event.detail.value })
  },

  onFollowUpInput(event) {
    if (this.data.saving) return
    this.setData({ followUpResult: event.detail.value })
  },

  /* ----------------------------- 车主签字 ----------------------------- */

  setupSignature() {
    if (this.signaturePad) return
    wx.createSelectorQuery()
      .select('#delivery-signature')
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
    if (this.data.saving || this.data.uploadingSignature || this.data.delivered) return
    const pad = this.signaturePad
    const touch = event.touches && event.touches[0]
    if (!pad || !touch) return
    pad.drawing = true
    pad.context.beginPath()
    pad.context.moveTo(touch.x, touch.y)
  },

  onSignatureMove(event) {
    if (this.data.saving || this.data.uploadingSignature || this.data.delivered) return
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
    if (this.data.saving || this.data.uploadingSignature || this.data.delivered) return
    this.resetSignature()
    this.setData({ signatureDirty: false })
  },

  exportSignature() {
    if (!this.signaturePad || !this.data.signatureDirty) {
      return Promise.reject(new Error('请完成车主签字'))
    }
    return new Promise((resolve, reject) => {
      wx.canvasToTempFilePath({
        canvas: this.signaturePad.canvas,
        success: (result) => resolve(result.tempFilePath),
        fail: () => reject(new Error('签名读取失败')),
      })
    })
  },

  async onCompleteDelivery() {
    if (this.data.saving || this.data.delivered) return
    const acceptance = this.data.acceptance
    if (ACCEPTANCE_ITEMS.some((item) => acceptance[item.key] !== true)) {
      wx.showToast({ title: '请逐项完成验收核对', icon: 'none' })
      return
    }
    if (!this.data.oldPartsDelivered) {
      wx.showToast({ title: '请确认旧件已交付', icon: 'none' })
      return
    }
    if (this.data.unperformed.length && !this.data.unperformedSigned) {
      wx.showToast({ title: '请确认未施工清单已签字', icon: 'none' })
      return
    }
    if (!this.data.signatureUrl && !this.data.signatureDirty) {
      wx.showToast({ title: '请完成车主签字', icon: 'none' })
      return
    }
    this.setData({ saving: true, uploadingSignature: true })
    try {
      let signature = ''
      if (!this.data.signatureUrl) {
        const signaturePath = await this.exportSignature()
        const uploaded = await uploadImagesBatch([signaturePath], { skipCompress: true })
        signature = uploaded && uploaded[0] && uploaded[0].url
        if (!signature) throw new Error('签名上传失败')
      }
      await api.saveRepairDelivery(this.data.albumId, {
        acceptance: { ...acceptance },
        oldPartsDelivered: true,
        unperformedSigned: this.data.unperformed.length ? true : false,
        warranty: {
          km: Number(this.data.warranty.km),
          days: Number(this.data.warranty.days),
        },
        ownerSignature: signature || undefined,
      })
      this.signaturePad = null
      await this.load()
      wx.showToast({ title: '已交车', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '交车失败', icon: 'none' })
    } finally {
      this.setData({ saving: false, uploadingSignature: false })
    }
  },

  async onRecordFollowUp() {
    if (this.data.saving) return
    if (!String(this.data.followUpResult || '').trim()) {
      wx.showToast({ title: '请填写回访结果', icon: 'none' })
      return
    }
    this.setData({ saving: true })
    try {
      await api.recordRepairFollowUp(this.data.albumId, {
        result: this.data.followUpResult,
      })
      await this.load()
      wx.showToast({ title: '回访已记录', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '记录失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  },
})
