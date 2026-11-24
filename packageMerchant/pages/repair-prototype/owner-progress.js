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
    const issued = ((this._view && this._view.quotes) || []).filter((q) => q.status === 'issued')
    if (!issued.length) return
    wx.showModal({
      title: '代车主确认报价',
      content: '请确认已获得车主对本次报价及逐项选择的授权。确认后将生成施工项。',
      confirmText: '已获授权',
      success: async (res) => {
        if (!res.confirm) return
        try {
          for (const q of issued) {
            await api.confirmRepairQuote(this.data.albumId, q.id, {
              channel: 'merchant',
              channelNote: '商家代车主确认，已确认获得车主授权',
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

  onBack() {
    wx.navigateBack()
  },

  onContact() {
    wx.showModal({
      title: '联系门店',
      content: '请拨打门店服务电话与顾问确认；演示环境未接入实时通话。',
      showCancel: false,
    })
  },

  onQuote() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}`,
    })
  },
})
