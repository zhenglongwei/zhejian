const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')

Page({
  data: {
    d: null,
    activeCode: '',
    albumId: '',
  },

  onLoad(options) {
    this.setData({
      albumId: (options && options.albumId) || '',
      activeCode: (options && options.code) || '',
    })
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
      const active =
        this.data.activeCode || ((view.quotes || [])[0] && (view.quotes || [])[0].code) || ''
      this.setData({ activeCode: active, d: adapter.toQuotePage(view, active) })
    } catch (e) {
      this.setData({ d: null })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  onSelectVersion(e) {
    const code = e.currentTarget.dataset.code
    if (!code || code === this.data.activeCode) return
    this.setData({ activeCode: code })
    if (this._view) {
      this.setData({ d: adapter.toQuotePage(this._view, code) })
    }
  },

  async onSendS1() {
    const quote = (this._view && (this._view.quotes || []).find((q) => q.kind === 'addon' && q.status === 'draft')) || null
    if (!quote) {
      wx.showToast({ title: '没有可发送的补充报价', icon: 'none' })
      return
    }
    wx.showModal({
      title: `发送 ${quote.code} 补充报价`,
      content: '发送后该版本冻结，等待车主逐项决定。原报价保持不变，不会因新发现改写。',
      confirmText: '确认发送',
      success: async (res) => {
        if (!res.confirm) return
        try {
          await api.sendRepairQuote(this.data.albumId, quote.id)
          this.refresh()
          wx.showToast({ title: `${quote.code} 已发送`, icon: 'none' })
        } catch (e) {
          wx.showToast({ title: (e && e.message) || '发送失败', icon: 'none' })
        }
      },
    })
  },

  onOwner() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/owner-progress?albumId=${this.data.albumId}` })
  },

  onFrozen() {
    wx.showModal({
      title: '为什么不能再编辑已发出版本',
      content: '已发出的版本是车主确认的依据。方案变化要通过新版本表达，不能覆盖旧版本，否则车主确认的范围会失去凭证。',
      showCancel: false,
    })
  },

  onWork() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/work?albumId=${this.data.albumId}` })
  },
})
