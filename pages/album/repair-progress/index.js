const { fetchRepairProgress } = require('../../../services/service-album')
const { confirmDelivery, rejectRepairQuote } = require('../../../services/service-quote')

function pad(n) {
  return n < 10 ? `0${n}` : `${n}`
}

function formatDateTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

function formatTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function computeBand(screen, info) {
  const delivery = (info && info.delivery) || {}
  const settlement = (info && info.settlement) || {}
  const work = (info && info.work) || {}
  const finalInspection = (info && info.finalInspection) || {}
  switch (screen) {
    case 'o0':
      return { text: '已进场 · 正在做车辆交接', meta: '', pill: '待签' }
    case 'o2':
      return {
        text: '施工中',
        meta: work.total ? `${work.done || 0}/${work.total} 项 · 进行中` : '门店正在施工',
        pill: '实时',
      }
    case 'o3':
      return {
        text: '车已完工',
        meta: finalInspection.declaredAt ? `自检通过 · ${formatTime(finalInspection.declaredAt)}` : '自检通过',
        pill: '可验收',
      }
    case 'o4':
      return { text: '结算已出', meta: '', pill: settlement.paidAt ? '已付' : '待付' }
    case 'o5':
      return {
        text: '交车报告',
        meta: delivery.ownerSignedAt ? formatDate(delivery.ownerSignedAt) : formatDate(delivery.deliveredAt),
        pill: delivery.ownerSignedAt ? '已验收' : '待验收',
      }
    default:
      return { text: '维修进度', meta: '', pill: '' }
  }
}

/** 后端未返回 screen 时的兜底推断。 */
function guessScreen(info) {
  const delivery = info.delivery || {}
  const settlement = info.settlement || {}
  const finalInspection = info.finalInspection || {}
  const work = info.work || {}
  const hasSettlement =
    !!settlement.amounts ||
    (settlement.completedLines || []).length > 0 ||
    (settlement.unperformed || []).length > 0 ||
    !!settlement.paidAt
  const inspectionDeclared = !!finalInspection.declared
  const paid = !!settlement.paidAt
  const canSign = !delivery.delivered && !delivery.ownerSignedAt && !!info.certificate && paid
  if (delivery.delivered || delivery.ownerSignedAt || canSign) return 'o5'
  if (hasSettlement) return 'o4'
  if (inspectionDeclared) return 'o3'
  if (info.quotePending) return 'o1'
  if ((work.items || []).length > 0) return 'o2'
  return 'o0'
}

Page({
  data: {
    albumId: '',
    info: null,
    screen: '',
    band: { text: '', meta: '', pill: '' },
    loading: true,
    error: '',
    signing: false,
    hasSignature: false,
    submitting: false,
    authorizedLineIds: {},
    ownerPaidAck: false,
    addonSubmitting: false,
  },

  onLoad(options) {
    this.setData({ albumId: options.albumId || '' })
    if (!this.data.albumId) {
      this.setData({ loading: false, error: '缺少档案参数' })
      return
    }
    this.load()
  },

  onShow() {
    if (this.data.albumId && !this.data.loading) this.load()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    try {
      const info = await fetchRepairProgress(this.data.albumId)
      const screen = info.screen || guessScreen(info)
      const band = computeBand(screen, info)
      const authorizedLineIds = {}
      if (info.pendingQuote && info.pendingQuote.lines) {
        info.pendingQuote.lines.forEach((line) => {
          authorizedLineIds[line.id] = true
        })
      }
      this.setData({
        info,
        screen,
        band,
        loading: false,
        error: '',
        authorizedLineIds,
        ownerPaidAck: this.data.ownerPaidAck,
      })
    } catch (err) {
      this.setData({
        loading: false,
        error: (err && err.message) || '加载失败，请稍后重试',
      })
    }
  },

  onPreviewImage(e) {
    const urls = e.currentTarget.dataset.urls || []
    const current = e.currentTarget.dataset.current
    if (!urls.length) return
    wx.previewImage({ urls, current })
  },

  onPreviewSign() {
    const url = this.data.info && this.data.info.delivery && this.data.info.delivery.ownerSignature
    if (!url) return
    wx.previewImage({ urls: [url] })
  },

  // ---- O0 接车确认 ----
  onToggleAuthLine(e) {
    const id = e.currentTarget.dataset.id
    const next = { ...this.data.authorizedLineIds }
    next[id] = !next[id]
    this.setData({ authorizedLineIds: next })
  },

  goQuoteConfirm() {
    const info = this.data.info
    if (!info || !info.quotePending) {
      wx.showToast({ title: '暂无待确认报价', icon: 'none' })
      return
    }
    // 把 O0 的授权勾选带给 O1（默认全选，O0 点掉的在 O1 保持不选）
    const selected = Object.keys(this.data.authorizedLineIds).filter(
      (id) => this.data.authorizedLineIds[id],
    )
    try {
      wx.setStorageSync(`repairAuthSelection_${this.data.albumId}`, selected)
    } catch (e) {
      // ignore
    }
    const url = `/pages/album/quote-confirm/index?albumId=${this.data.albumId}`
    wx.navigateTo({ url })
  },

  onConfirmAuth() {
    const selected = Object.keys(this.data.authorizedLineIds).filter(
      (id) => this.data.authorizedLineIds[id],
    )
    if (!selected.length) {
      wx.showToast({ title: '至少授权一项', icon: 'none' })
      return
    }
    this.goQuoteConfirm()
  },

  // ---- O2 增项确认 ----
  onAgreeAddon() {
    // 复用报价确认页，让车主逐项确认增项
    this.goQuoteConfirm()
  },

  async onRejectAddon() {
    const info = this.data.info
    const pending = info && info.pendingQuote
    if (!pending) return
    const modal = await new Promise((resolve) => {
      wx.showModal({
        title: '暂不处理这项增项？',
        content: '不做也不影响已确认的项目和金额',
        confirmText: '暂不处理',
        confirmColor: '#999',
        success: resolve,
      })
    })
    if (!modal.confirm) return
    this.setData({ addonSubmitting: true })
    try {
      await rejectRepairQuote(pending.id)
      wx.showToast({ title: '已告知门店暂不处理', icon: 'none' })
      this.load()
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
    } finally {
      this.setData({ addonSubmitting: false })
    }
  },

  // ---- O4 车主付款告知 ----
  onAckPaid() {
    this.setData({ ownerPaidAck: true })
    wx.showToast({ title: '已告知门店，核对后更新状态', icon: 'none' })
  },

  // ---- O5 签字 ----
  onSign() {
    this.setData({ signing: true, hasSignature: false })
  },

  onCloseSign() {
    this.setData({ signing: false })
  },

  onSignMove(e) {
    const { x, y } = e.touches[0]
    const ctx = this.ctx
    if (!this.lastPoint) {
      this.lastPoint = { x, y }
      ctx.beginPath()
      ctx.moveTo(x, y)
    } else {
      ctx.lineTo(x, y)
      ctx.stroke()
      this.lastPoint = { x, y }
    }
    this.setData({ hasSignature: true })
  },

  onSignEnd() {
    this.lastPoint = null
  },

  clearSignature() {
    if (!this.ctx) return
    this.ctx.clearRect(0, 0, 320, 160)
    this.ctx.beginPath()
    this.setData({ hasSignature: false })
  },

  async submitSignature() {
    if (!this.data.hasSignature) {
      wx.showToast({ title: '请先签名', icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    try {
      const res = await new Promise((resolve, reject) => {
        wx.canvasToTempFilePath(
          {
            canvasId: 'signCanvas',
            success: resolve,
            fail: reject,
          },
          this,
        )
      })
      await confirmDelivery(this.data.albumId, { ownerSignature: res.tempFilePath })
      this.setData({ signing: false })
      wx.showToast({ title: '已确认交车', icon: 'success' })
      this.load()
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '提交失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  onReady() {
    this.ctx = wx.createCanvasContext('signCanvas', this)
  },
})
