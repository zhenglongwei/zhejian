const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const { uploadImagesBatch } = require('../../../utils/media-upload')
const aiHelper = require('./ai-helper')

const MAX_WORK_IMAGES = 6

Page({
  data: {
    d: null,
    albumId: '',
    workImages: {},
    uploadingId: '',
    failedImages: {},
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

  onDelivery() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/delivery?albumId=${this.data.albumId}`,
    })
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
      const collect = (list) => {
        ;(list || []).forEach((w) => {
          workImages[w.id] = (w.images || []).slice()
          collect(w.children)
        })
      }
      collect(page.work)
      collect(page.blocked)
      this.setData({ d: page, workImages, failedImages: {} })
    } catch (e) {
      this.setData({ d: null })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  onImageError(e) {
    const src = e.currentTarget.dataset.src
    if (!src) return
    this.setData({ failedImages: { ...this.data.failedImages, [src]: true } })
  },

  onPreviewWorkImage(e) {
    const { id, src } = e.currentTarget.dataset
    if (!src || this.data.failedImages[src]) return
    const images = (this.data.workImages && this.data.workImages[id]) || []
    const urls = images.filter((url) => url && !this.data.failedImages[url])
    if (!urls.length) return
    wx.previewImage({ current: src, urls })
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
      wx.showToast({ title: '已完工', icon: 'none' })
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

  onRework(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    wx.showModal({
      title: '发起返工',
      editable: true,
      placeholderText: '请输入返工原因（必填）',
      success: async (res) => {
        if (!res.confirm) return
        if (!res.content || !res.content.trim()) {
          wx.showToast({ title: '返工原因必填', icon: 'none' })
          return
        }
        try {
          await api.createRepairRework(this.data.albumId, {
            workId: id,
            reason: res.content.trim(),
          })
          this.refresh()
          wx.showToast({ title: '已转返工', icon: 'none' })
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' })
        }
      },
    })
  },

  async onFinishRework(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    const list = (this.data.d && this.data.d.work) || []
    let card = list.find((w) => w.id === id)
    if (!card) {
      list.some((w) => {
        card = (w.children || []).find((c) => c.id === id)
        return !!card
      })
    }
    const reworks = (card && card.reworks) || []
    const rework = reworks.find((r) => r.status === 'open') || reworks[0]
    if (!rework) {
      wx.showToast({ title: '未找到返工记录', icon: 'none' })
      return
    }
    try {
      await api.finishRepairRework(this.data.albumId, rework.id)
      this.refresh()
      wx.showToast({ title: '返工完成', icon: 'none' })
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

  onAiWork(e) {
    const { id, kind } = e.currentTarget.dataset
    if (!id || !kind) return
    aiHelper.generate(this, this.data.albumId, 'work', { workId: id, kind })
  },

  onAiPanelTap(e) {
    const { action, id } = e.currentTarget.dataset
    if (!id) return
    if (action === 'accept') aiHelper.accept(this, this.data.albumId, id)
    else if (action === 'ignore') aiHelper.ignore(this, this.data.albumId, id)
  },
})
