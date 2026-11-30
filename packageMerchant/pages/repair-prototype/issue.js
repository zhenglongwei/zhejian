const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const { reasonText } = require('./ai-helper')
const { uploadImagesBatch } = require('../../../utils/media-upload')

const MAX_EVIDENCE = 9

/** 行项目详情只承接查看与施工；报价统一从检测页底部进入。 */
function computeIssueAction(detail) {
  const projects = detail.projects || []
  const works = detail.works || []
  const confirmed = projects.some((p) => p.quoteStatus === 'confirmed')
  if (!confirmed) return null
  if (!works.length) return { label: '进入施工', action: 'work' }
  const activeWorks = works.filter((w) => ['pending', 'working', 'rework'].includes(w.status))
  if (activeWorks.length) return { label: '推进施工', action: 'work' }
  const doneWorks = works.filter((w) => w.status === 'done')
  if (works.length && doneWorks.length === works.length) return { label: '完工验证', action: 'work' }
  return null
}

Page({
  data: {
    d: null,
    primaryAction: null,
    issueId: '',
    albumId: '',
    mode: 'view',
    form: { title: '', diagnosis: '', plan: '', evidence: [] },
    dirty: false,
    saving: false,
    uploading: false,
    aiRecognizing: false,
    aiGuidance: [],
    failedImages: {},
  },

  onLoad(options) {
    const opts = options || {}
    const mode = opts.mode === 'create' ? 'create' : opts.mode === 'edit' ? 'edit' : 'view'
    // 从检测清单「转检测发现」带入时预填问题名称与检查情况
    const decoded = (v) => {
      if (!v) return ''
      try {
        return decodeURIComponent(v)
      } catch (_) {
        return String(v)
      }
    }
    this.setData({
      albumId: opts.albumId || '',
      issueId: opts.id || '',
      mode,
      form: {
        title: mode === 'create' ? decoded(opts.title) : '',
        diagnosis: mode === 'create' ? decoded(opts.diagnosis) : '',
        plan: mode === 'create' ? decoded(opts.plan) : '',
        evidence: [],
      },
      dirty: false,
    })
    const titleMap = { create: '记录检测发现', edit: '编辑行项目', view: '行项目详情' }
    wx.setNavigationBarTitle({ title: titleMap[mode] || '行项目详情' })
  },

  onShow() {
    if (!this.data.albumId || this.data.mode === 'create') return
    if (!this.data.dirty && !this.data.saving && !this.data.uploading) this.refresh()
  },

  async refresh(options = {}) {
    if (this.data.dirty && !options.force) return
    wx.showLoading({ title: '加载中', mask: true })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      const detail = adapter.toIssueDetail(view, this.data.issueId)
      if (!detail) {
        this.setData({ d: null, primaryAction: null })
      } else {
        this.setData({
          d: detail,
          primaryAction: computeIssueAction(detail),
          failedImages: {},
          form: {
            title: detail.title,
            diagnosis: detail.diagnosis || '',
            plan: detail.plan || '',
            evidence: (detail.evidence || []).map((e) => e.url).filter(Boolean),
          },
          dirty: false,
        })
      }
    } catch (e) {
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

  onPreviewEvidence(e) {
    const src = e.currentTarget.dataset.src
    if (!src || this.data.failedImages[src]) return
    const images =
      this.data.mode === 'view'
        ? ((this.data.d && this.data.d.evidence) || []).map((item) => item.url)
        : this.data.form.evidence || []
    const urls = images.filter((url) => url && !this.data.failedImages[url])
    if (!urls.length) return
    wx.previewImage({ current: src, urls })
  },

  onInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`form.${field}`]: e.detail.value, dirty: true })
  },

  onClearInput(e) {
    if (this.data.saving || this.data.uploading || this.data.aiRecognizing) return
    const field = e.currentTarget.dataset.field
    if (!['diagnosis', 'plan'].includes(field)) return
    this.setData({ [`form.${field}`]: '', dirty: true })
  },

  async onPickImage() {
    if (this.data.saving || this.data.uploading) return
    const current = this.data.form.evidence || []
    const remain = MAX_EVIDENCE - current.length
    if (remain <= 0) {
      wx.showToast({ title: `最多 ${MAX_EVIDENCE} 张`, icon: 'none' })
      return
    }
    const wasDirty = this.data.dirty
    this.setData({ dirty: true, uploading: true })
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((f) => f.tempFilePath)
        if (!paths.length) {
          this.setData({ uploading: false, dirty: wasDirty })
          return
        }
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.filter(Boolean).map((x) => x.url)
          if (!urls.length) throw new Error('上传失败')
          const latest = this.data.form.evidence || []
          this.setData({ 'form.evidence': latest.concat(urls).slice(0, MAX_EVIDENCE), dirty: true })
          if (urls.length < paths.length) {
            wx.showToast({ title: `已上传 ${urls.length}/${paths.length} 张`, icon: 'none' })
          }
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploading: false })
        }
      },
      fail: () => {
        this.setData({ uploading: false, dirty: wasDirty })
      },
    })
  },

  onRemoveImage(e) {
    if (this.data.saving || this.data.uploading) return
    const index = Number(e.currentTarget.dataset.index)
    const list = (this.data.form.evidence || []).slice()
    if (Number.isNaN(index) || index < 0 || index >= list.length) return
    list.splice(index, 1)
    this.setData({ 'form.evidence': list, dirty: true })
  },

  async onAiAnalyze() {
    if (this.data.aiRecognizing || this.data.saving || this.data.uploading) return
    const evidence = this.data.form.evidence || []
    if (!evidence.length) {
      wx.showToast({ title: '请先上传检测照片', icon: 'none' })
      return
    }
    this.setData({ aiRecognizing: true })
    try {
      const result = await api.recognizeRepairInspection(this.data.albumId, {
        images: evidence,
        currentTitle: this.data.issueId ? this.data.form.title : '',
      })
      const item = (result.items || [])[0]
      const guidance = Array.isArray(result.guidance) ? result.guidance : []
      this.setData({ aiGuidance: guidance })
      if (!item) {
        wx.showToast({
          title: guidance.length
            ? '已给出补充检测建议'
            : result.reason
              ? reasonText(result.reason)
              : '未得到明确结论，请补充检测照片或手动填写',
          icon: 'none',
        })
        return
      }
      this.setData({
        'form.title': item.title || '',
        'form.diagnosis': item.diagnosis || '',
        'form.plan': item.plan || '',
        dirty: true,
      })
      wx.showToast({
        title: guidance.length ? '已填入，另有补充检测建议' : '已填入，可修改',
        icon: 'none',
      })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '识别失败，请重试', icon: 'none' })
    } finally {
      this.setData({ aiRecognizing: false })
    }
  },

  async onSaveIssue() {
    if (this.data.saving) return
    if (this.data.uploading) {
      wx.showToast({ title: '请等待图片上传完成', icon: 'none' })
      return
    }
    const form = this.data.form
    const title = (form.title || '').trim()
    if (!title) {
      wx.showToast({ title: '请填写问题名称', icon: 'none' })
      return
    }
    this.setData({ saving: true })
    try {
      const payload = {
        title,
        diagnosis: (form.diagnosis || '').trim(),
        plan: (form.plan || '').trim(),
        evidence: (form.evidence || []).map((url) => ({ url })),
      }
      if (this.data.mode === 'create') {
        const created = await api.createRepairIssue(this.data.albumId, {
          ...payload,
          source: 'detection',
        })
        if (!created || !created.id) throw new Error('保存结果异常，请返回后刷新')
        this.setData({ dirty: false })
        wx.showToast({ title: '已新增问题', icon: 'none' })
        setTimeout(
          () =>
            wx.redirectTo({
              url: `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&id=${created.id}`,
            }),
          600,
        )
      } else {
        await api.updateRepairIssue(this.data.albumId, this.data.issueId, payload)
        this.setData({ dirty: false })
        wx.showToast({ title: '已保存', icon: 'none' })
        setTimeout(() => wx.navigateBack(), 600)
      }
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  },

  onEdit() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&id=${this.data.issueId}&mode=edit`,
    })
  },

  onPrimaryAction(e) {
    const action = e.currentTarget.dataset.action
    if (action === 'work') return this.onWork()
    this.onQuote()
  },

  onQuote() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}&issueId=${this.data.issueId}`,
    })
  },

  onWork() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/work?albumId=${this.data.albumId}` })
  },
})
