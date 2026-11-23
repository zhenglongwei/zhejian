const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')

const SOURCE_LABELS = ['车主诉求', '检测发现', '施工新发现', '交车发现']
const SOURCE_CODES = ['owner_request', 'detection', 'work_finding', 'delivery_finding']

Page({
  data: {
    d: null,
    activeTab: 'project',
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
      this.setData({ d: adapter.toOverview(view, this.data.activeTab) })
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
    wx.showActionSheet({
      itemList: SOURCE_LABELS,
      success: async (res) => {
        const source = SOURCE_CODES[res.tapIndex]
        try {
          await api.createRepairIssue(this.data.albumId, {
            source,
            title: '新问题（待补充）',
            summary: '尚未形成诊断结论，未生成报价',
            ownerRequest: source === 'owner_request' ? '（待补充车主原话）' : '',
          })
          this.refresh()
          wx.showToast({ title: '已新增问题', icon: 'none' })
        } catch (e) {
          wx.showToast({ title: (e && e.message) || '新增失败', icon: 'none' })
        }
      },
    })
  },
})
