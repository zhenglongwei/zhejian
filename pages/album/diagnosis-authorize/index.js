const {
  fetchRepairAuthorization,
  confirmRepairAuthorization,
} = require('../../../services/service-album')

Page({
  data: {
    albumId: '',
    status: 'loading',
    errorMessage: '',
    detail: null,
    submitting: false,
  },

  onLoad(options = {}) {
    const albumId = String(options.albumId || '').trim()
    this.setData({ albumId })
    if (!albumId) {
      this.setData({ status: 'error', errorMessage: '相册信息缺失' })
      return
    }
    this.load()
  },

  async load() {
    try {
      const detail = await fetchRepairAuthorization(this.data.albumId)
      if (!detail || !detail.status) {
        this.setData({ status: 'empty', detail: null })
        return
      }
      this.setData({ status: detail.status, detail, errorMessage: '' })
    } catch (error) {
      this.setData({
        status: 'error',
        errorMessage: (error && error.message) || '加载失败',
      })
    }
  },

  onRetry() {
    this.setData({ status: 'loading' })
    this.load()
  },

  onAgree() {
    if (this.data.submitting) return
    wx.showModal({
      title: '同意拆检',
      content: '同意后门店才会拆检，诊断费按约定结算。',
      success: (result) => {
        if (result.confirm) this.submit('agree')
      },
    })
  },

  onDecline() {
    if (this.data.submitting) return
    wx.showModal({
      title: '暂不拆检',
      content: '门店会按现状交车，不收取诊断费。',
      success: (result) => {
        if (result.confirm) this.submit('decline')
      },
    })
  },

  async submit(decision) {
    this.setData({ submitting: true })
    try {
      await confirmRepairAuthorization(this.data.albumId, { decision })
      wx.showToast({ title: decision === 'agree' ? '已授权门店拆检' : '已回复门店', icon: 'none' })
      await this.load()
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '提交失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },
})
