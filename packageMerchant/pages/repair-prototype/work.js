const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')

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
      this.setData({ d: adapter.toWorkPage(view) })
    } catch (e) {
      this.setData({ d: null })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  async onStart(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    try {
      await api.startRepairWork(this.data.albumId, id)
      this.refresh()
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
    }
  },

  async onFinish(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    try {
      await api.completeRepairWork(this.data.albumId, id)
      this.refresh()
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
    }
  },

  onAccept(e) {
    const id = e.currentTarget.dataset.id
    const result = e.currentTarget.dataset.result
    if (!id || !result) return
    if (result === 'rework') {
      wx.showModal({
        title: '复检不通过，转返工',
        editable: true,
        placeholderText: '请输入返工原因（必填）',
        success: async (res) => {
          if (!res.confirm) return
          if (!res.content || !res.content.trim()) {
            wx.showToast({ title: '返工原因必填', icon: 'none' })
            return
          }
          try {
            await api.acceptRepairWork(this.data.albumId, id, {
              result: 'rework',
              reason: res.content.trim(),
            })
            this.refresh()
            wx.showToast({ title: '已转返工', icon: 'none' })
          } catch (err) {
            wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
          }
        },
      })
      return
    }
    wx.showModal({
      title: result === 'pass' ? '确认复检通过' : '标记为需观察',
      content: '将记录验收结论与复检图片，交车报告会引用本次验收结果。',
      success: async (res) => {
        if (!res.confirm) return
        try {
          await api.acceptRepairWork(this.data.albumId, id, { result })
          this.refresh()
          wx.showToast({ title: '已记录', icon: 'none' })
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
        }
      },
    })
  },

  async onFinishRework(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    try {
      await api.finishRepairRework(this.data.albumId, id)
      this.refresh()
      wx.showToast({ title: '返工完成，待复检', icon: 'none' })
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
    }
  },

  onFollowUp() {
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
          if (result && result.followUpId) {
            wx.showToast({ title: '已创建返修相册', icon: 'none' })
          }
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
        }
      },
    })
  },
})
