const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')

const DECISION_MAP = {
  agreed: 'agree',
  deferred: 'defer',
  rejected: 'reject',
}
const DECISION_LABEL = {
  agreed: '已同意',
  deferred: '已暂缓',
  rejected: '已拒绝',
}

Page({
  data: {
    d: null,
    albumId: '',
    compare: false,
  },

  onLoad(options) {
    this.setData({ albumId: (options && options.albumId) || '' })
  },

  onShow() {
    if (this.data.albumId) this.refresh()
  },

  async refresh() {
    if (!this.data.albumId) {
      this.setData({ d: null })
      return
    }
    wx.showLoading({ title: '加载中', mask: true })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      this._view = view
      this._lineQuote = {}
      ;(view.quotes || []).forEach((q) => {
        ;(q.lines || []).forEach((l) => {
          this._lineQuote[l.id] = q.id
        })
      })
      this.setData({ d: adapter.toOwner(view) })
    } catch (e) {
      this.setData({ d: null })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  onDecide(e) {
    const id = e.currentTarget.dataset.id
    const decision = e.currentTarget.dataset.decision
    this.submitDecision(id, decision)
  },

  onConfirm() {
    const quoteIds = (this.data.d && this.data.d.confirmQuoteIds) || []
    if (!quoteIds.length) return
    wx.showModal({
      title: '代车主确认报价',
      content: '请确认车主已同意本次报价，并授权商家代为操作。确认后将生成施工项。',
      confirmText: '已获授权',
      success: async (res) => {
        if (!res.confirm) return
        try {
          for (const quoteId of quoteIds) {
            await api.confirmRepairQuote(this.data.albumId, quoteId, {
              channel: 'merchant',
              channelNote: '车主已同意本次报价，并授权商家代为操作',
            })
          }
          await this.refresh()
          wx.showToast({ title: '报价已确认', icon: 'none' })
        } catch (e) {
          wx.showToast({ title: (e && e.message) || '确认失败', icon: 'none' })
        }
      },
    })
  },

  async submitDecision(id, decision) {
    if (!id || !decision) return
    const quoteId = this._lineQuote && this._lineQuote[id]
    if (!quoteId) {
      wx.showToast({ title: '未找到所属报价', icon: 'none' })
      return
    }
    const newDecision = DECISION_MAP[decision]
    if (!newDecision) {
      wx.showToast({ title: '无效决定', icon: 'none' })
      return
    }
    try {
      await api.decideRepairLines(
        this.data.albumId,
        quoteId,
        [{ lineId: id, decision: newDecision }],
        'merchant',
      )
      this.refresh()
      wx.showToast({ title: DECISION_LABEL[decision], icon: 'none' })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '提交失败', icon: 'none' })
    }
  },

  onToggleCompare() {
    this.setData({ compare: !this.data.compare })
  },

  onBack() {
    wx.navigateBack()
  },

  onQuote() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}`,
    })
  },
})
