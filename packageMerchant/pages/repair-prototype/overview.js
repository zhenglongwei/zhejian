const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')

Page({
  data: {
    d: null,
    activeTab: 'project',
    albumId: '',
    orderForm: { mileage: '', advisor: '', eta: '' },
    savingOrder: false,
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
      this.setData({
        d: adapter.toOverview(view, this.data.activeTab),
        orderForm: {
          mileage: view.order && view.order.mileage ? String(view.order.mileage) : '',
          advisor: (view.order && view.order.advisor) || '',
          eta: (view.order && view.order.eta) || '',
        },
      })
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
    const issue = (this.data.d.issues || []).find((item) => item.id === id)
    if (issue && issue.status === '待授权') {
      wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}` })
      return
    }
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

  onOrderInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`orderForm.${field}`]: e.detail.value })
  },

  async onSaveOrder() {
    if (this.data.savingOrder) return
    const form = this.data.orderForm
    const mileage = Number(form.mileage)
    if (form.mileage && (Number.isNaN(mileage) || mileage < 0)) {
      wx.showToast({ title: '里程需为数字', icon: 'none' })
      return
    }
    this.setData({ savingOrder: true })
    try {
      await api.updateRepairOrder(this.data.albumId, {
        mileage: form.mileage === '' ? null : mileage,
        advisor: (form.advisor || '').trim(),
        eta: (form.eta || '').trim(),
      })
      this.refresh()
      wx.showToast({ title: '已保存接车信息', icon: 'none' })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ savingOrder: false })
    }
  },
})
