const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const { uploadImagesBatch } = require('../../../utils/media-upload')

const MAX_WORK_IMAGES = 6

Page({
  data: {
    d: null,
    albumId: '',
    workImages: {},
    uploadingId: '',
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
      const page = adapter.toWorkPage(view)
      const workImages = {}
      ;(page.work || []).concat(page.blocked || []).forEach((w) => {
        workImages[w.id] = (w.images || []).slice()
      })
      this.setData({ d: page, workImages })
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
    const images = (this.data.workImages && this.data.workImages[id]) || []
    try {
      await api.completeRepairWork(this.data.albumId, id, images)
      this.refresh()
      wx.showToast({ title: '已进入待复检', icon: 'none' })
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
    }
  },

  async onPickWorkImage(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    const current = (this.data.workImages && this.data.workImages[id]) || []
    const remain = MAX_WORK_IMAGES - current.length
    if (remain <= 0) {
      wx.showToast({ title: `最多 ${MAX_WORK_IMAGES} 张`, icon: 'none' })
      return
    }
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((f) => f.tempFilePath)
        if (!paths.length) return
        this.setData({ uploadingId: id })
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.filter(Boolean).map((x) => x.url)
          if (!urls.length) throw new Error('上传失败')
          this.setData({ [`workImages.${id}`]: current.concat(urls) })
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploadingId: '' })
        }
      },
    })
  },

  onRemoveWorkImage(e) {
    const id = e.currentTarget.dataset.id
    const index = Number(e.currentTarget.dataset.index)
    if (!id) return
    const list = ((this.data.workImages && this.data.workImages[id]) || []).slice()
    if (Number.isNaN(index) || index < 0 || index >= list.length) return
    list.splice(index, 1)
    this.setData({ [`workImages.${id}`]: list })
  },

  onRecheckPass(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    this.applyAccept(id, 'pass')
  },

  onRecheckFail(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    this.applyAccept(id, 'rework')
  },

  onIssue(e) {
    const issueId = e.currentTarget.dataset.id
    if (!issueId) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&id=${issueId}`,
    })
  },

  onQuote() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}` })
  },

  onS1() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}` })
  },

  onAccept(e) {
    const id = e.currentTarget.dataset.id
    const result = e.currentTarget.dataset.result
    if (!id || !result) return
    this.applyAccept(id, result)
  },

  applyAccept(id, result) {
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
