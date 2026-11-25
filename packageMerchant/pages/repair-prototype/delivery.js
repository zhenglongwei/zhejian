const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const aiHelper = require('./ai-helper')

Page({
  data: {
    d: null,
    albumId: '',
    aiLoading: false,
    aiSuggestions: [],
    aiReason: '',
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
      this.setData({ d: adapter.toDelivery(view) })
    } catch (e) {
      this.setData({ d: null })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  async onGenerate() {
    try {
      await api.generateRepairReport(this.data.albumId, {})
      this.refresh()
      wx.showToast({ title: '报告已生成', icon: 'none' })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '生成失败', icon: 'none' })
    }
  },

  onSend() {
    wx.showModal({
      title: '发送交车报告',
      content: '报告将发送给车主确认；确认后本次服务进入已交车状态。',
      success: async (res) => {
        if (!res.confirm) return
        try {
          await api.deliverRepairReport(this.data.albumId)
          this.refresh()
          wx.showToast({ title: '已发送车主', icon: 'none' })
        } catch (e) {
          wx.showToast({ title: (e && e.message) || '发送失败', icon: 'none' })
        }
      },
    })
  },

  onConfirm() {
    wx.showModal({
      title: '确认交车',
      content: '车主已确认报告，确认后维修单状态变为已交车。',
      success: async (res) => {
        if (!res.confirm) return
        try {
          await api.confirmRepairReport(this.data.albumId)
          this.refresh()
          wx.showToast({ title: '已交车', icon: 'none' })
        } catch (e) {
          wx.showToast({ title: (e && e.message) || '确认失败', icon: 'none' })
        }
      },
    })
  },

  onOwner() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/owner-progress?albumId=${this.data.albumId}`,
    })
  },

  onAiDelivery(e) {
    const kind = e.currentTarget.dataset.kind
    if (!kind) return
    aiHelper.generate(this, this.data.albumId, 'delivery', { kind })
  },

  onAiPanelTap(e) {
    const { action, id } = e.currentTarget.dataset
    if (!id) return
    if (action === 'accept') aiHelper.accept(this, this.data.albumId, id)
    else if (action === 'ignore') aiHelper.ignore(this, this.data.albumId, id)
  },

  onReturn() {
    wx.showModal({
      title: '发起交车后返修',
      editable: true,
      placeholderText: '请输入返修原因（可选）',
      success: async (res) => {
        if (!res.confirm) return
        try {
          const result = await api.createRepairFollowUp(
            this.data.albumId,
            (res.content || '').trim(),
          )
          wx.showToast({
            title: result && result.followUpId ? '已创建返修相册' : '已提交',
            icon: 'none',
          })
          this.refresh()
        } catch (e) {
          wx.showToast({ title: (e && e.message) || '操作失败', icon: 'none' })
        }
      },
    })
  },
})
